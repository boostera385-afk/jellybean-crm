import { describe, expect, it, vi } from "vitest";
import {
  createBatchEnricherHandler,
  type EnricherStore,
  parseLeadIds,
} from "../../supabase/functions/_shared/batch-enricher";
import type { ClaimedLead } from "../../supabase/functions/_shared/lead-enrichment";

const CRON_KEY = "cron-key-123";
const USER_JWT = "user.jwt.token";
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

const ENV: Record<string, string> = {
  SUPABASE_URL: "https://ref.supabase.co",
  APIFY_TOKEN: "apify-token",
  APIFY_ACTOR_ID: "jellybean~lead-enricher",
  APIFY_WEBHOOK_SECRET: "hook-secret",
  LEAD_ENRICHMENT_KEY: CRON_KEY,
};

function setup(
  options: {
    env?: Record<string, string | undefined>;
    roles?: string[] | null;
    batch?: ClaimedLead[];
    used?: number;
    apify?: { status: number; body?: unknown } | "throw";
    auto?: boolean | "throw";
  } = {},
) {
  const store = {
    userRoles: vi.fn(async () => (options.roles === undefined ? ["maturing"] : options.roles)),
    claimBatch: vi.fn(async () => options.batch ?? [row(ID1)]),
    claimByIds: vi.fn(async (ids: string[]) => ({
      claimed: ids.map((id) => row(id)),
      running: [],
      unknown: [],
    })),
    autoEnabled: vi.fn(async () => {
      if (options.auto === "throw") throw new Error("db");
      return options.auto ?? true;
    }),
    claimedSince: vi.fn(async () => options.used ?? 0),
    skip: vi.fn(async () => {}),
    started: vi.fn(async () => {}),
    failed: vi.fn(async () => {}),
  } satisfies EnricherStore;
  const apify = options.apify ?? { status: 201, body: { data: { id: "Run1" } } };
  const fetch = vi.fn(async () => {
    if (apify === "throw") throw new Error("network");
    return new Response(JSON.stringify(apify.body ?? {}), { status: apify.status });
  });
  const env = { ...ENV, ...options.env };
  const handler = createBatchEnricherHandler({
    env: (name) => env[name],
    store,
    fetch: fetch as unknown as typeof globalThis.fetch,
    now: () => new Date("2026-12-18T12:00:00Z"),
  });
  const call = (token: string | null, body?: unknown, method = "POST") =>
    handler(
      new Request("https://ref.supabase.co/functions/v1/batch-enricher", {
        method,
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: method === "POST" && body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );
  return { store, fetch, call };
}

describe("parseLeadIds", () => {
  it("accepts 1 to 50 unique uuids", () => {
    expect(parseLeadIds({ leadIds: [ID1, ID1.toUpperCase(), ID2] })).toEqual([ID1, ID2]);
    expect(parseLeadIds({ leadIds: [] })).toMatch(/non-empty/);
    expect(parseLeadIds({ leadIds: ["x"] })).toBe("Invalid lead id");
    expect(parseLeadIds({ leadIds: Array(51).fill(ID1) })).toMatch(/At most 50/);
    expect(parseLeadIds([ID1])).toBe("Invalid request");
  });
});

describe("batch-enricher: cron", () => {
  it("claims a batch and starts one Apify run with the clean contract", async () => {
    const { store, fetch, call } = setup();
    const res = await call(CRON_KEY);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "started", runId: "Run1", leads: 1 });
    expect(store.userRoles).not.toHaveBeenCalled();
    expect(store.claimBatch).toHaveBeenCalledWith(5);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("/acts/jellybean~lead-enricher/runs?");
    expect(url).not.toContain("apify-token");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer apify-token");
    expect(JSON.parse(init.body as string)).toEqual({
      leads: [{ leadId: ID1, name: "Jane Doe", location: "Austin, TX" }],
    });
    expect(store.started).toHaveBeenCalledWith([ID1], "Run1");
  });

  it("sends the store Actor's input in store mode", async () => {
    const { fetch, call } = setup({
      env: { SCRAPER_MODE: "store", APIFY_ACTOR_ID: "scrapeunblocker~truepeoplesearch-scraper" },
    });
    await call(CRON_KEY);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("maxTotalChargeUsd=1");
    expect(JSON.parse(init.body as string)).toEqual({
      names: ["Jane Doe, Austin, TX"],
      maxResultsPerSearch: 5,
      includeDetails: true,
      maxConcurrency: 2,
    });
  });

  it("claims nothing when Apify is not set up", async () => {
    const { store, fetch, call } = setup({ env: { APIFY_TOKEN: undefined } });
    expect(await (await call(CRON_KEY)).json()).toEqual({ status: "not_configured" });
    expect(store.claimBatch).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("stops at the monthly limit and never claims past it", async () => {
    const full = setup({ used: 10_000 });
    expect(await (await full.call(CRON_KEY)).json()).toMatchObject({ status: "limit_reached" });
    expect(full.store.claimBatch).not.toHaveBeenCalled();

    const nearly = setup({ used: 9_995 });
    await nearly.call(CRON_KEY);
    expect(nearly.store.claimBatch).toHaveBeenCalledWith(5);
  });

  it("skips unsearchable leads and does not start a run for none", async () => {
    const { store, fetch, call } = setup({ batch: [row(ID1, { full_name: "Jane D." })] });
    expect(await (await call(CRON_KEY)).json()).toMatchObject({
      status: "nothing_to_do",
      skipped: 1,
    });
    expect(store.skip).toHaveBeenCalledWith([{ leadId: ID1, reason: "initial_only" }]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("fails the searched leads, spending a retry, when Apify does not start", async () => {
    for (const apify of [{ status: 402, body: {} }, "throw" as const]) {
      const { store, call } = setup({
        apify,
        batch: [row(ID1), row(ID2, { full_name: "" })],
      });
      const res = await call(CRON_KEY);
      expect(res.status).toBe(502);
      expect(store.failed).toHaveBeenCalledWith([row(ID1)], expect.any(String));
      expect(store.started).not.toHaveBeenCalled();
    }
  });
});

describe("batch-enricher: user Look up", () => {
  it("requires a session with an allowed role", async () => {
    expect((await setup().call(null)).status).toBe(401);
    expect((await setup({ roles: null }).call(USER_JWT, { leadIds: [ID1] })).status).toBe(401);
    expect((await setup({ roles: ["cs"] }).call(USER_JWT, { leadIds: [ID1] })).status).toBe(403);
    for (const role of ["admin", "sub_admin", "maturing"]) {
      const res = await setup({ roles: [role] }).call(USER_JWT, { leadIds: [ID1] });
      expect(res.status).toBe(200);
    }
  });

  it("a wrong cron key is treated as a user token, not as the cron", async () => {
    const { store, call } = setup({ roles: null });
    expect((await call("cron-key-12", { leadIds: [ID1] })).status).toBe(401);
    expect(store.claimBatch).not.toHaveBeenCalled();
  });

  it("claims exactly the requested leads", async () => {
    const { store, call } = setup();
    const res = await call(USER_JWT, { leadIds: [ID1, ID2] });
    expect(await res.json()).toMatchObject({ status: "started", leads: 2 });
    expect(store.claimByIds).toHaveBeenCalledWith([ID1, ID2], "2026-12-18T11:45:00.000Z");
    expect(store.claimBatch).not.toHaveBeenCalled();
  });

  it("rejects bad bodies and requests larger than what is left this month", async () => {
    expect((await setup().call(USER_JWT, { leadIds: ["nope"] })).status).toBe(400);
    expect((await setup().call(USER_JWT, "not json")).status).toBe(400);
    const nearly = setup({ used: 9_999 });
    expect(await (await nearly.call(USER_JWT, { leadIds: [ID1, ID2] })).json()).toMatchObject({
      status: "limit_reached",
    });
    expect(nearly.store.claimByIds).not.toHaveBeenCalled();
  });

  it("answers preflight and refuses other methods", async () => {
    const { call } = setup();
    expect((await call(null, undefined, "OPTIONS")).status).toBe(200);
    expect((await call(CRON_KEY, undefined, "GET")).status).toBe(405);
  });
});

describe("batch-enricher: admin switch and batch size", () => {
  it("pauses the cron without claiming when an admin turned it off", async () => {
    const { store, fetch, call } = setup({ auto: false });
    expect(await (await call(CRON_KEY)).json()).toEqual({ status: "paused" });
    expect(store.claimBatch).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("pauses (fails closed) when the setting cannot be read", async () => {
    const { store, call } = setup({ auto: "throw" });
    expect((await call(CRON_KEY)).status).toBe(503);
    expect(store.claimBatch).not.toHaveBeenCalled();
  });

  it("still runs a manual Look up while paused", async () => {
    const { store, call } = setup({ auto: false });
    const res = await call("user-jwt", { leadIds: [ID1] });
    expect(await res.json()).toMatchObject({ status: "started" });
    expect(store.autoEnabled).not.toHaveBeenCalled();
  });

  it("uses ENRICHMENT_BATCH_SIZE within 1 to 50", async () => {
    const ten = setup({ env: { ENRICHMENT_BATCH_SIZE: "10" } });
    await ten.call(CRON_KEY);
    expect(ten.store.claimBatch).toHaveBeenCalledWith(10);
    const bad = setup({ env: { ENRICHMENT_BATCH_SIZE: "500" } });
    await bad.call(CRON_KEY);
    expect(bad.store.claimBatch).toHaveBeenCalledWith(5);
  });
});
