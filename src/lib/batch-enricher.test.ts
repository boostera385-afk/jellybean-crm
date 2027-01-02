import { describe, expect, it, vi } from "vitest";
import {
  createBatchEnricherHandler,
  type EnricherStore,
  parseLeadIds,
} from "../../supabase/functions/_shared/batch-enricher";
import type {
  BookEntry,
  ClaimedLead,
  LeadResult,
} from "../../supabase/functions/_shared/lead-enrichment";
import type { DirectoryEntry } from "../../supabase/functions/_shared/people-directory";
import type { SmartColumns } from "../../supabase/functions/_shared/smart-pick-run";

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
    book?: BookEntry[] | "throw";
    directory?: DirectoryEntry[] | "throw";
    state?: { active: number; finished: number; failed: number };
    runs?: (n: number) => Response;
    usedToday?: number;
    refused?: boolean;
    missed?: ClaimedLead[];
  } = {},
) {
  const fromBook: LeadResult[][] = [];
  const smart = new Map<string, SmartColumns>();
  const store = {
    userRoles: vi.fn(async () => (options.roles === undefined ? ["maturing"] : options.roles)),
    runState: vi.fn(async () => options.state ?? { active: 0, finished: 0, failed: 0 }),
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
    claimedSince: vi.fn(async (iso: string) =>
      iso === "2026-12-18T00:00:00.000Z" ? (options.usedToday ?? 0) : (options.used ?? 0),
    ),
    claimMissed: vi.fn(async () => options.missed ?? []),
    accountRefused: vi.fn(async () => options.refused ?? false),
    setAccountRefused: vi.fn(async () => {}),
    skip: vi.fn(async () => {}),
    started: vi.fn(async () => {}),
    failed: vi.fn(async () => {}),
    deferred: vi.fn(async () => {}),
    bookFind: vi.fn(async (keys: string[]) => {
      if (options.book === "throw") throw new Error("db");
      return (options.book ?? []).filter((e) => keys.includes(e.search_key));
    }),
    bookUsed: vi.fn(async () => {}),
    saveFromBook: vi.fn(async (results: LeadResult[]) => {
      fromBook.push(results);
    }),
    directoryFind: vi.fn(async () => {
      if (options.directory === "throw") throw new Error("db");
      return options.directory ?? [];
    }),
    directoryUsed: vi.fn(async () => {}),
    smart: {
      verdicts: vi.fn(async () => new Map()),
      checks: {
        cached: vi.fn(async () => null),
        countSince: vi.fn(async () => 0),
        save: vi.fn(async () => {}),
      },
      saveSmart: vi.fn(async (leadId: string, value: SmartColumns) => {
        smart.set(leadId, value);
      }),
    },
  } satisfies EnricherStore;
  const apify = options.apify ?? { status: 201, body: { data: { id: "Run1" } } };
  let calls = 0;
  const fetch = vi.fn(async () => {
    calls++;
    if (options.runs) return options.runs(calls);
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
  return { store, fetch, call, fromBook, smart };
}

const NOW = new Date("2026-12-18T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();
const janeInBook = (over: Partial<BookEntry> = {}): BookEntry => ({
  search_key: "jane doe,austin,tx",
  people: [
    {
      name: "Jane A Doe",
      age: 52,
      places: ["Austin, TX"],
      phones: [{ digits: "5128675309", formatted: "(512) 867-5309", kind: "Wireless" }],
      emails: [],
      addresses: [],
    },
  ],
  people_count: 1,
  searched_at: daysAgo(3),
  ...over,
});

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
    expect(store.claimBatch).toHaveBeenCalledWith(8, 8);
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
      maxConcurrency: 5,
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

    const nearly = setup({ used: 9_998 });
    await nearly.call(CRON_KEY);
    expect(nearly.store.claimBatch).toHaveBeenCalledWith(2, 8);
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

  it("puts the leads back for later, without spending a try, when Apify is busy", async () => {
    for (const apify of [
      { status: 402, body: {} },
      { status: 429, body: {} },
      { status: 503, body: {} },
      "throw" as const,
    ]) {
      const { store, call } = setup({
        apify,
        batch: [row(ID1), row(ID2, { full_name: "" })],
      });
      const res = await call(CRON_KEY);
      expect(res.status).toBe(502);
      expect(await res.json()).toMatchObject({ status: "deferred" });
      expect(store.deferred).toHaveBeenCalledWith([row(ID1)], expect.any(String));
      expect(store.failed).not.toHaveBeenCalled();
      expect(store.started).not.toHaveBeenCalled();
    }
  });

  it("spends a try when Apify refuses the run for good", async () => {
    const { store, call } = setup({ apify: { status: 400, body: {} } });
    expect(await (await call(CRON_KEY)).json()).toMatchObject({ status: "start_failed" });
    expect(store.failed).toHaveBeenCalledWith([row(ID1)], "Apify did not start the run (HTTP 400)");
    expect(store.deferred).not.toHaveBeenCalled();
  });

  it("uses ENRICHMENT_MAX_RUNS within 1 to 10", async () => {
    const three = setup({ env: { ENRICHMENT_MAX_RUNS: "3" } });
    await three.call(CRON_KEY);
    expect(three.store.claimBatch).toHaveBeenCalledWith(3, 3);
    const bad = setup({ env: { ENRICHMENT_MAX_RUNS: "99" } });
    await bad.call(CRON_KEY);
    expect(bad.store.claimBatch).toHaveBeenCalledWith(8, 8);
  });
});

describe("batch-enricher: runs at once", () => {
  const ids = [1, 2, 3, 4].map((n) => `20000000-0000-4000-8000-00000000000${n}`);
  const four = ids.map((id, i) => row(id, { full_name: `Jane Doe${"abcd"[i]}` }));
  const created = (n: number) =>
    new Response(JSON.stringify({ data: { id: `Run${n}` } }), { status: 201 });
  const bodies = (fetch: ReturnType<typeof setup>["fetch"]) =>
    fetch.mock.calls.map((c) =>
      JSON.parse(String((c as unknown as [string, RequestInit])[1].body)),
    );

  it("starts one run per lead, and saves each lead's own run", async () => {
    const { store, fetch, call } = setup({ batch: four, runs: created });
    expect(await (await call(CRON_KEY)).json()).toMatchObject({
      status: "started",
      runs: 4,
      leads: 4,
    });
    expect(bodies(fetch).map((b) => b.leads.length)).toEqual([1, 1, 1, 1]);
    ids.forEach((id, i) => expect(store.started).toHaveBeenCalledWith([id], `Run${i + 1}`));
  });

  it("fills only the free places and claims nothing when all are taken", async () => {
    const some = setup({ state: { active: 7, finished: 0, failed: 0 } });
    await some.call(CRON_KEY);
    expect(some.store.claimBatch).toHaveBeenCalledWith(1, 8);
    const full = setup({ state: { active: 8, finished: 0, failed: 0 } });
    expect(await (await full.call(CRON_KEY)).json()).toMatchObject({ status: "nothing_to_do" });
    expect(full.store.claimBatch).not.toHaveBeenCalled();
    expect(full.fetch).not.toHaveBeenCalled();
  });

  it("slows down to 2 runs and fewer pages while lookups fail", async () => {
    const { store, fetch, call } = setup({
      state: { active: 0, finished: 10, failed: 3 },
      env: { SCRAPER_MODE: "store", APIFY_ACTOR_ID: "scrapeunblocker~truepeoplesearch-scraper" },
    });
    expect(await (await call(CRON_KEY)).json()).toMatchObject({ slowedDown: true });
    expect(store.claimBatch).toHaveBeenCalledWith(2, 2);
    expect(bodies(fetch)[0].maxConcurrency).toBe(2);
  });

  it("keeps its speed after a few failures among many lookups", async () => {
    for (const state of [
      { active: 0, finished: 2, failed: 2 },
      { active: 0, finished: 40, failed: 4 },
    ]) {
      const { store, call } = setup({ state });
      await call(CRON_KEY);
      expect(store.claimBatch).toHaveBeenCalledWith(8, 8);
    }
  });

  it("puts back only the lead whose run did not start", async () => {
    const { store, call } = setup({
      batch: four,
      runs: (n) => (n === 2 ? new Response("{}", { status: 402 }) : created(n)),
    });
    const res = await call(CRON_KEY);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "started", runs: 3 });
    expect(store.started).toHaveBeenCalledTimes(3);
    expect(store.deferred).toHaveBeenCalledTimes(1);
    expect(store.deferred).toHaveBeenCalledWith([four[1]], expect.stringContaining("402"));
    expect(store.failed).not.toHaveBeenCalled();
  });

  it("keeps a manual Look up of several leads in one run", async () => {
    const { store, fetch, call } = setup();
    await call(USER_JWT, { leadIds: [ID1, ID2] });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(store.runState).not.toHaveBeenCalled();
  });
});

describe("batch-enricher: Apify refuses the account", () => {
  const two = [row(ID1), row(ID2, { full_name: "Bob Smith" })];

  it("spends no try, remembers it and says so", async () => {
    for (const apify of [
      { status: 401, body: {} },
      { status: 403, body: {} },
      { status: 402, body: { error: { type: "not-enough-usage-to-run-paid-actor" } } },
    ]) {
      const { store, call } = setup({ apify });
      expect(await (await call(CRON_KEY)).json()).toMatchObject({ status: "account_refused" });
      expect(store.failed).not.toHaveBeenCalled();
      expect(store.deferred).toHaveBeenCalledWith(
        [row(ID1)],
        `Apify refused the account (HTTP ${apify.status})`,
      );
      expect(store.setAccountRefused).toHaveBeenCalledWith(expect.stringContaining("refused"));
    }
  });

  it("does not take a full memory (402) for a refusal", async () => {
    const { store, call } = setup({
      apify: { status: 402, body: { error: { type: "actor-memory-limit-exceeded" } } },
    });
    expect(await (await call(CRON_KEY)).json()).toMatchObject({ status: "deferred" });
    expect(store.setAccountRefused).not.toHaveBeenCalled();
  });

  it("tests with one run while refused, and clears the state when it starts", async () => {
    const { store, fetch, call } = setup({ refused: true, batch: two });
    expect(await (await call(CRON_KEY)).json()).toMatchObject({ status: "started", leads: 1 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(store.deferred).toHaveBeenCalledWith([two[1]], expect.stringContaining("waiting"));
    expect(store.setAccountRefused).toHaveBeenCalledWith(null);
  });
});

describe("batch-enricher: daily limit and missed leads", () => {
  it("stops the cron at the daily limit, but not a manual Look up", async () => {
    const { store, call } = setup({ usedToday: 800 });
    expect(await (await call(CRON_KEY)).json()).toMatchObject({
      status: "limit_reached",
      period: "day",
    });
    expect(store.claimBatch).not.toHaveBeenCalled();
    expect(await (await call(USER_JWT, { leadIds: [ID1] })).json()).toMatchObject({
      status: "started",
    });
    const nearly = setup({ usedToday: 798 });
    await nearly.call(CRON_KEY);
    expect(nearly.store.claimBatch).toHaveBeenCalledWith(2, 8);
  });

  it("searches missed leads only when the queue is empty and all is well", async () => {
    const idle = setup({ batch: [], missed: [row(ID2)] });
    expect(await (await idle.call(CRON_KEY)).json()).toMatchObject({ status: "started" });
    expect(idle.store.started).toHaveBeenCalledWith([ID2], "Run1");

    const failing = { active: 0, finished: 10, failed: 5 };
    for (const options of [{}, { batch: [], refused: true }, { batch: [], state: failing }]) {
      const { store, call } = setup(options);
      await call(CRON_KEY);
      expect(store.claimMissed).not.toHaveBeenCalled();
    }
  });
});

describe("batch-enricher: saved people", () => {
  const jane: DirectoryEntry = {
    name_key: "jane doe",
    place_key: "austin,tx",
    person_key: "5128675309",
    person: (janeInBook().people as unknown[])[0],
    found_at: daysAgo(3),
  };

  it("answers a lead with a person from another search: no Apify run, smart pick done", async () => {
    const { store, fetch, call, smart } = setup({ directory: [jane] });
    expect(await (await call(CRON_KEY)).json()).toMatchObject({
      status: "answered_from_book",
      fromBook: 0,
      fromDirectory: 1,
      leads: 0,
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(store.saveFromBook).toHaveBeenCalledWith(
      [expect.objectContaining({ leadId: ID1, status: "completed" })],
      expect.any(Map),
      "people_directory",
    );
    expect(store.directoryUsed).toHaveBeenCalledWith([
      { name_key: "jane doe", place_key: "austin,tx" },
    ]);
    expect(smart.get(ID1)).toMatchObject({ best_match: "Strong", best_phone: "5128675309" });
  });

  it("searches when nobody fits or the saved people cannot be read", async () => {
    for (const directory of [[], "throw"] as const) {
      const { fetch, call } = setup({ directory: directory === "throw" ? "throw" : [] });
      expect(await (await call(CRON_KEY)).json()).toMatchObject({
        status: "started",
        fromDirectory: 0,
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("is not used for a manual Look up, nor for closed leads searched late", async () => {
    const manual = setup({ directory: [jane] });
    await manual.call(USER_JWT, { leadIds: [ID1] });
    expect(manual.store.directoryFind).not.toHaveBeenCalled();
    const late = setup({ directory: [jane], batch: [], missed: [row(ID1, { attempt: 1 })] });
    await late.call(CRON_KEY);
    expect(late.store.directoryFind).not.toHaveBeenCalled();
    expect(late.fetch).toHaveBeenCalledTimes(1);
  });
});

describe("batch-enricher: People Book", () => {
  it("searches again when the book holds only strangers", async () => {
    const people = [{ ...(janeInBook().people as object[])[0], name: "Carl Jones" }];
    const { fetch, call } = setup({ book: [janeInBook({ people })] });
    expect(await (await call(CRON_KEY)).json()).toMatchObject({ status: "started", fromBook: 0 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("answers a repeat search from the book: no Apify run, smart pick done", async () => {
    const { store, fetch, call, fromBook, smart } = setup({ book: [janeInBook()] });
    expect(await (await call(CRON_KEY)).json()).toMatchObject({
      status: "answered_from_book",
      fromBook: 1,
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(fromBook[0]).toEqual([
      expect.objectContaining({ leadId: ID1, status: "completed", peopleFound: 1 }),
    ]);
    expect(store.bookUsed).toHaveBeenCalledWith(["jane doe,austin,tx"]);
    expect(smart.get(ID1)).toMatchObject({ best_match: "Strong", best_phone: "5128675309" });
    expect(store.smart.saveSmart).toHaveBeenCalledWith(ID1, expect.any(Object), null);
  });

  it("answers 'nobody found' from a recent empty search", async () => {
    const { fetch, call, fromBook } = setup({
      book: [janeInBook({ people: [], people_count: 0, searched_at: daysAgo(5) })],
    });
    await call(CRON_KEY);
    expect(fetch).not.toHaveBeenCalled();
    expect(fromBook[0][0]).toMatchObject({ status: "not_found", peopleFound: 0 });
  });

  it("searches again when the book entry is too old", async () => {
    for (const entry of [
      janeInBook({ searched_at: daysAgo(91) }),
      janeInBook({ people: [], people_count: 0, searched_at: daysAgo(15) }),
    ]) {
      const { fetch, call, fromBook } = setup({ book: [entry] });
      expect(await (await call(CRON_KEY)).json()).toMatchObject({ status: "started" });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fromBook).toHaveLength(0);
    }
  });

  it("searches only the leads the book can't answer", async () => {
    const { fetch, call } = setup({
      batch: [row(ID1), row(ID2, { full_name: "Bob Smith" })],
      book: [janeInBook()],
    });
    expect(await (await call(CRON_KEY)).json()).toMatchObject({
      status: "started",
      leads: 1,
      fromBook: 1,
    });
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string).leads).toEqual([
      { leadId: ID2, name: "Bob Smith", location: "Austin, TX" },
    ]);
  });

  it("searches as usual when the book cannot be read", async () => {
    const { call } = setup({ book: "throw" });
    expect(await (await call(CRON_KEY)).json()).toMatchObject({ status: "started", fromBook: 0 });
  });

  it("never uses the book for a manual Look up", async () => {
    const { store, call } = setup({ book: [janeInBook()] });
    expect(await (await call(USER_JWT, { leadIds: [ID1] })).json()).toMatchObject({
      status: "started",
    });
    expect(store.bookFind).not.toHaveBeenCalled();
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
    expect(ten.store.claimBatch).toHaveBeenCalledWith(50, 8);
    const bad = setup({ env: { ENRICHMENT_BATCH_SIZE: "500" } });
    await bad.call(CRON_KEY);
    expect(bad.store.claimBatch).toHaveBeenCalledWith(8, 8);
  });
});
