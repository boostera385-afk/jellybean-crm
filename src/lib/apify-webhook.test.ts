import { describe, expect, it, vi } from "vitest";
import {
  createApifyWebhookHandler,
  type WebhookStore,
} from "../../supabase/functions/_shared/apify-webhook";
import type { ClaimedLead, LeadResult } from "../../supabase/functions/_shared/lead-enrichment";

const SECRET = "hook-secret";
const ID1 = "20000000-0000-4000-8000-000000000001";
const ID2 = "20000000-0000-4000-8000-000000000002";

const row = (id: string, over: Partial<ClaimedLead> = {}): ClaimedLead => ({
  lead_id: id,
  full_name: "Jane Doe",
  poster_city: null,
  neighborhood: "Austin, TX",
  account_area: null,
  attempt: 0,
  ...over,
});

const person = {
  name: "Jane A Doe",
  age: 52,
  places: ["Austin, TX"],
  phones: [{ digits: "5128675309", kind: "Wireless" }],
  emails: [],
  addresses: [],
};

function setup(
  options: {
    env?: Record<string, string | undefined>;
    rows?: ClaimedLead[];
    run?: { status: number; body?: unknown };
    items?: { status: number; body?: unknown };
  } = {},
) {
  const saved: LeadResult[][] = [];
  const store = {
    rowsForRun: vi.fn(async () => options.rows ?? [row(ID1), row(ID2)]),
    save: vi.fn(async (_runId: string, results: LeadResult[]) => {
      saved.push(results);
    }),
  } satisfies WebhookStore;
  const run = options.run ?? {
    status: 200,
    body: { data: { id: "Run1", status: "SUCCEEDED", defaultDatasetId: "Ds1" } },
  };
  const items = options.items ?? {
    status: 200,
    body: [
      { leadId: ID1, status: "found", candidates: [person] },
      { leadId: ID2, status: "not_found", candidates: [] },
    ],
  };
  const fetch = vi.fn(async (url: string) => {
    const r = url.includes("/actor-runs/") ? run : items;
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status });
  });
  const env: Record<string, string | undefined> = {
    APIFY_WEBHOOK_SECRET: SECRET,
    APIFY_TOKEN: "apify-token",
    ...options.env,
  };
  const handler = createApifyWebhookHandler({
    env: (name) => env[name],
    store,
    fetch: fetch as unknown as typeof globalThis.fetch,
  });
  const call = (body: unknown, secret: string | null = SECRET) =>
    handler(
      new Request("https://ref.supabase.co/functions/v1/apify-webhook", {
        method: "POST",
        headers: secret === null ? {} : { "X-Webhook-Secret": secret },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    );
  return { store, fetch, call, saved };
}

const event = { eventType: "ACTOR.RUN.SUCCEEDED", resource: { id: "Run1" } };

describe("apify-webhook", () => {
  it("rejects calls without the right secret, and does nothing when not set up", async () => {
    const a = setup();
    expect((await a.call(event, null)).status).toBe(401);
    expect((await a.call(event, "wrong")).status).toBe(401);
    expect(a.store.rowsForRun).not.toHaveBeenCalled();
    expect((await setup({ env: { APIFY_WEBHOOK_SECRET: undefined } }).call(event)).status).toBe(
      503,
    );
  });

  it("re-reads the run and its results from Apify with our token", async () => {
    const { fetch, call, saved, store } = setup();
    const res = await call(event);
    expect(await res.json()).toEqual({
      status: "saved",
      runId: "Run1",
      completed: 1,
      not_found: 1,
      failed: 0,
    });
    const urls = fetch.mock.calls.map((c) => c[0]);
    expect(urls[0]).toBe("https://api.apify.com/v2/actor-runs/Run1");
    expect(urls[1]).toContain("/datasets/Ds1/items");
    for (const c of fetch.mock.calls as unknown as [string, RequestInit][]) {
      expect((c[1].headers as Record<string, string>).Authorization).toBe("Bearer apify-token");
    }
    expect(store.save).toHaveBeenCalledWith("Run1", expect.any(Array), expect.any(Array));
    expect(saved[0][0]).toMatchObject({ leadId: ID1, status: "completed" });
    expect(saved[0][0].phones[0].digits).toBe("5128675309");
  });

  it("ignores data in the webhook body: a forged SUCCEEDED for a failed run fails the leads", async () => {
    const { call, saved } = setup({
      run: { status: 200, body: { data: { status: "FAILED", defaultDatasetId: "Ds1" } } },
    });
    await call({
      ...event,
      resource: { id: "Run1", status: "SUCCEEDED", defaultDatasetId: "Evil" },
    });
    expect(saved[0].map((r) => r.status)).toEqual(["failed", "failed"]);
    expect(saved[0][0].error).toBe("Apify run failed");
  });

  it("does nothing for an unknown or already saved run (repeat delivery)", async () => {
    const { fetch, call, store } = setup({ rows: [] });
    expect(await (await call(event)).json()).toEqual({ status: "ignored", runId: "Run1" });
    expect(fetch).not.toHaveBeenCalled();
    expect(store.save).not.toHaveBeenCalled();
  });

  it("asks Apify to retry while the run is not finished", async () => {
    const { call, store } = setup({
      run: { status: 200, body: { data: { status: "RUNNING" } } },
    });
    expect((await call(event)).status).toBe(409);
    expect(store.save).not.toHaveBeenCalled();
  });

  it("fails every lead of a timed-out or aborted run", async () => {
    for (const status of ["TIMED-OUT", "ABORTED"]) {
      const { call, saved } = setup({ run: { status: 200, body: { data: { status } } } });
      await call(event);
      expect(saved[0].every((r) => r.status === "failed")).toBe(true);
    }
  });

  it("does not save when Apify cannot be read, so the webhook is retried", async () => {
    const a = setup({ run: { status: 500 } });
    expect((await a.call(event)).status).toBe(502);
    const b = setup({ items: { status: 500 } });
    expect((await b.call(event)).status).toBe(502);
    expect(a.store.save).not.toHaveBeenCalled();
    expect(b.store.save).not.toHaveBeenCalled();
  });

  it("maps store-mode people back to the leads' searches", async () => {
    const { call, saved } = setup({
      env: { SCRAPER_MODE: "store" },
      rows: [row(ID1), row(ID2, { full_name: "Bob Smith" }), row("x", { full_name: "Jane D." })],
      items: {
        status: 200,
        body: [
          {
            searchType: "name",
            searchInput: "Jane Doe, Austin, TX",
            name: "Jane A Doe",
            phones: [{ e164: "+15128675309", type: "Wireless" }],
          },
        ],
      },
    });
    await call(event);
    expect(saved[0].map((r) => [r.leadId, r.status])).toEqual([
      [ID1, "completed"],
      [ID2, "not_found"],
      ["x", "failed"],
    ]);
  });

  it("rejects bodies without a valid run id", async () => {
    const { call } = setup();
    expect((await call({ resource: { id: "../x" } })).status).toBe(400);
    expect((await call("not json")).status).toBe(400);
  });
});
