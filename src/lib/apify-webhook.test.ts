import { describe, expect, it, vi } from "vitest";
import {
  createApifyWebhookHandler,
  type SmartColumns,
  type WebhookStore,
} from "../../supabase/functions/_shared/apify-webhook";
import type { ActiveCheck } from "../../supabase/functions/_shared/ipqs";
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
    records?: Partial<Record<"ERRORS" | "NO_MATCHES", { status: number; body?: unknown }>>;
    /** IPQualityScore answer per number (body of its JSON reply). */
    ipqs?: Record<string, unknown>;
    bad?: string[];
    smartFails?: boolean;
  } = {},
) {
  const saved: LeadResult[][] = [];
  const smart = new Map<string, SmartColumns>();
  const cache = new Map<string, ActiveCheck>();
  const store = {
    rowsForRun: vi.fn(async () => options.rows ?? [row(ID1), row(ID2)]),
    save: vi.fn(async (_runId: string, results: LeadResult[]) => {
      saved.push(results);
    }),
    badNumbers: vi.fn(async (digits: string[]) => {
      if (options.smartFails) throw new Error("db down");
      return new Set(digits.filter((d) => options.bad?.includes(d)));
    }),
    checks: {
      cached: vi.fn(async (digits: string) => cache.get(digits) ?? null),
      countSince: vi.fn(async () => cache.size),
      save: vi.fn(async (check: ActiveCheck) => {
        cache.set(check.digits, check);
      }),
    },
    saveSmart: vi.fn(async (_runId: string, leadId: string, value: SmartColumns) => {
      smart.set(leadId, value);
    }),
  } satisfies WebhookStore;
  const run = options.run ?? {
    status: 200,
    body: {
      data: {
        id: "Run1",
        status: "SUCCEEDED",
        defaultDatasetId: "Ds1",
        defaultKeyValueStoreId: "Kv1",
      },
    },
  };
  const items = options.items ?? {
    status: 200,
    body: [
      { leadId: ID1, status: "found", candidates: [person] },
      { leadId: ID2, status: "not_found", candidates: [] },
    ],
  };
  const fetch = vi.fn(async (url: string) => {
    const record = url.match(/\/key-value-stores\/Kv1\/records\/(ERRORS|NO_MATCHES)$/)?.[1] as
      | "ERRORS"
      | "NO_MATCHES"
      | undefined;
    const ipqs = url.match(/ipqualityscore\.com\/api\/json\/phone\/[^/]+\/1(\d{10})/)?.[1];
    if (ipqs) {
      const body = options.ipqs?.[ipqs] ?? { success: true, valid: true, active: null };
      return new Response(JSON.stringify(body), { status: 200 });
    }
    const r = record
      ? (options.records?.[record] ?? { status: 404 })
      : url.includes("/actor-runs/")
        ? run
        : items;
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status });
  });
  const env: Record<string, string | undefined> = {
    APIFY_WEBHOOK_SECRET: SECRET,
    APIFY_TOKEN: "apify-token",
    ...options.env,
  };
  const log = vi.fn();
  const handler = createApifyWebhookHandler({
    env: (name) => env[name],
    log,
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
  return { store, fetch, call, saved, log, smart };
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
      ready: 0,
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

describe("apify-webhook: store-mode run records", () => {
  const storeEnv = { SCRAPER_MODE: "store" };
  const rows = [row(ID1), row(ID2, { full_name: "Bob Smith" })];

  it("reads ERRORS and NO_MATCHES and logs counts without personal data", async () => {
    const { call, saved, log, fetch } = setup({
      env: storeEnv,
      rows,
      items: { status: 200, body: [] },
      records: {
        ERRORS: { status: 200, body: [{ input: "Jane Doe, Austin, TX", reason: "blocked" }] },
        NO_MATCHES: { status: 200, body: ["Bob Smith, Austin, TX"] },
      },
    });
    await call(event);
    expect(saved[0].map((r) => [r.leadId, r.status])).toEqual([
      [ID1, "failed"],
      [ID2, "not_found"],
    ]);
    const urls = fetch.mock.calls.map((c) => c[0]);
    expect(urls).toContain("https://api.apify.com/v2/key-value-stores/Kv1/records/ERRORS");
    expect(urls).toContain("https://api.apify.com/v2/key-value-stores/Kv1/records/NO_MATCHES");
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "Run1", errorsMatched: 1, noMatchesMatched: 1 }),
    );
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/Jane|Bob|Austin/);
  });

  it("treats missing records (404) as normal", async () => {
    const { call, saved } = setup({ env: storeEnv, rows, items: { status: 200, body: [] } });
    expect((await call(event)).status).toBe(200);
    expect(saved[0].every((r) => r.status === "not_found")).toBe(true);
  });

  it("does not save when a record cannot be read, so the webhook is retried", async () => {
    const { call, store } = setup({
      env: storeEnv,
      rows,
      items: { status: 200, body: [] },
      records: { ERRORS: { status: 500 } },
    });
    expect((await call(event)).status).toBe(502);
    expect(store.save).not.toHaveBeenCalled();
  });

  it("does not read the records for our own Actor", async () => {
    const { call, fetch } = setup();
    await call(event);
    expect(fetch.mock.calls.some((c) => String(c[0]).includes("key-value-stores"))).toBe(false);
  });
});

describe("apify-webhook: smart pick", () => {
  const ipqsEnv = { IPQS_API_KEY: "ipqs-key" };
  const ph = (digits: string, kind: string) => ({ digits, kind });
  const found = (phones: { digits: string; kind: string }[], over = {}) => ({
    status: 200,
    body: [{ leadId: ID1, status: "found", candidates: [{ ...person, phones, ...over }] }],
  });
  const active = {
    success: true,
    valid: true,
    active: true,
    line_type: "Wireless",
    carrier: "T-Mobile",
  };
  const inactive = { success: true, valid: true, active: false, line_type: "Wireless" };

  it("picks the wireless number of a Strong match, checks it and marks the lead ready", async () => {
    const { call, smart } = setup({
      env: ipqsEnv,
      rows: [row(ID1)],
      items: found([ph("5124420001", "Landline"), ph("5124420002", "Wireless")]),
      ipqs: { "5124420002": active },
    });
    expect(await (await call(event)).json()).toMatchObject({ ready: 1 });
    expect(smart.get(ID1)).toMatchObject({
      best_phone: "5124420002",
      best_match: "Strong",
      line_check: { status: "active", kind: "Wireless", carrier: "T-Mobile", checked: 1 },
    });
  });

  it("moves to the next mobile number when the first is not active", async () => {
    const { call, smart, fetch } = setup({
      env: ipqsEnv,
      rows: [row(ID1)],
      items: found([ph("5124420001", "Wireless"), ph("5124420002", "Wireless")]),
      ipqs: { "5124420001": inactive, "5124420002": active },
    });
    await call(event);
    expect(smart.get(ID1)).toMatchObject({
      best_phone: "5124420002",
      line_check: { status: "active", skipped: ["(512) 442-0001"], checked: 2 },
    });
    // The IPQualityScore key is never logged or sent to Apify.
    const apifyCalls = fetch.mock.calls.filter((c) => String(c[0]).includes("apify.com"));
    expect(JSON.stringify(apifyCalls)).not.toContain("ipqs-key");
  });

  it("never picks a landline", async () => {
    const { call, smart, fetch } = setup({
      env: ipqsEnv,
      rows: [row(ID1)],
      items: found([ph("5124420001", "Landline")]),
    });
    await call(event);
    expect(smart.get(ID1)).toMatchObject({
      best_phone: null,
      best_match: "Strong",
      line_check: { status: "no_mobile" },
    });
    expect(fetch.mock.calls.some((c) => String(c[0]).includes("ipqualityscore"))).toBe(false);
  });

  it("treats an IPQS landline answer as not usable", async () => {
    const { call, smart } = setup({
      env: ipqsEnv,
      rows: [row(ID1)],
      items: found([ph("5124420001", "Voip")]),
      ipqs: { "5124420001": { success: true, valid: true, active: true, line_type: "Landline" } },
    });
    await call(event);
    expect(smart.get(ID1)).toMatchObject({
      best_phone: null,
      line_check: { status: "none_active" },
    });
  });

  it("skips numbers CS marked bad", async () => {
    const { call, smart } = setup({
      env: ipqsEnv,
      rows: [row(ID1)],
      items: found([ph("5124420001", "Wireless"), ph("5124420002", "Wireless")]),
      bad: ["5124420001"],
      ipqs: { "5124420002": active },
    });
    await call(event);
    expect(smart.get(ID1)?.best_phone).toBe("5124420002");
  });

  it("picks without a check when IPQualityScore is not set up", async () => {
    const { call, smart } = setup({
      rows: [row(ID1)],
      items: found([ph("5124420002", "Wireless")]),
    });
    expect(await (await call(event)).json()).toMatchObject({ ready: 0 });
    expect(smart.get(ID1)).toMatchObject({
      best_phone: "5124420002",
      line_check: { status: "unchecked", checked: 0 },
    });
  });

  it("does not pick a number for a match that is not Strong", async () => {
    const { call, smart, fetch } = setup({
      env: ipqsEnv,
      rows: [row(ID1)],
      items: found([ph("5124420002", "Wireless")], { places: ["Dallas, TX"] }),
    });
    await call(event);
    expect(smart.get(ID1)).toMatchObject({
      best_phone: null,
      best_match: "Possible",
      line_check: null,
    });
    expect(fetch.mock.calls.some((c) => String(c[0]).includes("ipqualityscore"))).toBe(false);
  });

  it("still answers saved when the smart pick fails", async () => {
    const { call, saved, log } = setup({
      env: ipqsEnv,
      rows: [row(ID1)],
      items: found([ph("5124420002", "Wireless")]),
      smartFails: true,
    });
    const res = await call(event);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "saved", ready: 0 });
    expect(saved).toHaveLength(1);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ smartPick: "failed" }));
  });
});
