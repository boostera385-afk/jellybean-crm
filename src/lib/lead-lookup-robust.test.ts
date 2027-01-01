import { describe, expect, it, vi } from "vitest";
import {
  activeLineCheckResult,
  type ActiveCheckStore,
} from "../../supabase/functions/_shared/active-line-check";
import {
  bookEntryUsable,
  bookResult,
  bookWrites,
  busyRetryAt,
  isBusyStart,
  type LeadResult,
  mapStoreResults,
  maxRuns,
  nextAttemptAt,
  searchKey,
} from "../../supabase/functions/_shared/lead-enrichment";
import {
  phoneCheckFromLine,
  veriphoneLineCheck,
} from "../../supabase/functions/_shared/line-type-check";
import { pickWithChecks, smartPick } from "../../supabase/functions/_shared/lookup-pick";
import { rankPeople } from "../../supabase/functions/_shared/people-match";

/**
 * Reliability, People Book and verified-number rules of the automatic lookup
 * (lead_lookup_robust_people_book). The handlers are covered in
 * apify-webhook.test.ts and batch-enricher.test.ts.
 */

const NOW = new Date("2026-12-21T12:00:00Z");
const minutesLater = (iso: string) => (Date.parse(iso) - NOW.getTime()) / 60_000;

describe("retry timing", () => {
  it("waits 10, 30 then 60 minutes after each failed try", () => {
    expect(minutesLater(nextAttemptAt(NOW, 1))).toBe(10);
    expect(minutesLater(nextAttemptAt(NOW, 2))).toBe(30);
    expect(minutesLater(nextAttemptAt(NOW, 3))).toBe(60);
    expect(minutesLater(nextAttemptAt(NOW, 9))).toBe(60);
    expect(minutesLater(nextAttemptAt(NOW, 0))).toBe(10);
    expect(minutesLater(busyRetryAt(NOW))).toBe(10);
  });

  it("treats no answer, 402, 429 and 5xx as a busy service, not a failed lead", () => {
    for (const s of [null, 402, 429, 500, 503]) expect(isBusyStart(s)).toBe(true);
    for (const s of [400, 401, 403, 404]) expect(isBusyStart(s)).toBe(false);
  });

  it("reads ENRICHMENT_MAX_RUNS within 1 to 10", () => {
    expect(maxRuns(undefined)).toBe(8);
    expect(maxRuns("3")).toBe(3);
    expect(maxRuns("0")).toBe(8);
    expect(maxRuns("11")).toBe(8);
  });
});

describe("People Book rules", () => {
  const person = {
    name: "Jane A Doe",
    age: 52,
    places: ["Austin, TX"],
    phones: [{ digits: "5128675309", formatted: "(512) 867-5309", kind: "Wireless" }],
    emails: [],
    addresses: [],
  };
  const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

  it("keys a search by name and place, ignoring case and spacing", () => {
    expect(searchKey({ name: "Jane  Doe", location: "Austin ,  TX" })).toBe("jane doe,austin,tx");
    expect(searchKey({ name: "JANE DOE", location: "Austin, TX" })).toBe("jane doe,austin,tx");
  });

  it("reuses people for 90 days and 'nobody found' for 14", () => {
    const withPhone = [{ name: "Jane Doe", phones: [{ digits: "5128675309" }] }];
    const noPhone = [{ name: "Jane Doe", phones: [] }];
    expect(
      bookEntryUsable({ people: noPhone, people_count: 1, searched_at: daysAgo(1) }, NOW),
    ).toBe(false);
    expect(
      bookEntryUsable({ people: withPhone, people_count: 2, searched_at: daysAgo(89) }, NOW),
    ).toBe(true);
    expect(
      bookEntryUsable({ people: withPhone, people_count: 2, searched_at: daysAgo(91) }, NOW),
    ).toBe(false);
    expect(bookEntryUsable({ people: [], people_count: 0, searched_at: daysAgo(13) }, NOW)).toBe(
      true,
    );
    expect(bookEntryUsable({ people: [], people_count: 0, searched_at: daysAgo(15) }, NOW)).toBe(
      false,
    );
    expect(
      bookEntryUsable({ people: withPhone, people_count: 1, searched_at: "nonsense" }, NOW),
    ).toBe(false);
    expect(
      bookEntryUsable({ people: withPhone, people_count: 1, searched_at: daysAgo(-1) }, NOW),
    ).toBe(false);
  });

  it("turns a book entry into the same result a search gives, cleaning it again", () => {
    const r = bookResult("L1", {
      people: [person, { name: "" }, "junk", { ...person, phones: [{ digits: "0001112222" }] }],
      people_count: 4,
    });
    expect(r).toMatchObject({ leadId: "L1", status: "completed", peopleFound: 4 });
    expect(r.candidates).toHaveLength(2);
    expect(r.phones.map((p) => p.digits)).toEqual(["5128675309"]);
    expect(bookResult("L2", { people: [], people_count: 0 })).toMatchObject({
      status: "not_found",
      peopleFound: 0,
    });
  });

  it("writes only finished searches, once per key", () => {
    const res = (leadId: string, status: LeadResult["status"], n: number | null): LeadResult => ({
      leadId,
      status,
      candidates: [],
      phones: [],
      emails: [],
      addresses: [],
      error: null,
      peopleFound: n,
    });
    const keys = new Map([
      ["a", "k1"],
      ["b", "k1"],
      ["c", "k2"],
      ["d", "k3"],
    ]);
    const writes = bookWrites(
      [
        res("a", "not_found", 0),
        res("b", "not_found", 0),
        res("c", "failed", null),
        res("d", "not_found", 0),
      ],
      keys,
      "Run9",
    );
    expect(writes.map((w) => w.search_key)).toEqual(["k1", "k3"]);
    expect(writes[0]).toMatchObject({ people_count: 0, source_run_id: "Run9" });
  });
});

describe("unfinished store-mode runs", () => {
  const leads = [
    { leadId: "A", name: "Jane Doe", location: "Austin, TX" },
    { leadId: "B", name: "Bob Smith", location: "Austin, TX" },
    { leadId: "C", name: "Al Gore", location: "Austin, TX" },
  ];
  const items = [{ searchInput: "Jane Doe, Austin, TX", name: "Jane A Doe", phones: [] }];

  it("keeps found people, trusts NO_MATCHES, and fails the rest with the reason", () => {
    const { results } = mapStoreResults(
      items,
      leads,
      { errors: null, noMatches: ["Bob Smith, Austin, TX"] },
      "Apify run timed-out",
    );
    expect(results.map((r) => [r.leadId, r.status, r.error])).toEqual([
      ["A", "completed", null],
      ["B", "not_found", null],
      ["C", "failed", "Apify run timed-out"],
    ]);
  });

  it("still marks an unanswered search 'not found' when the run succeeded", () => {
    const { results } = mapStoreResults(items, leads);
    expect(results.map((r) => r.status)).toEqual(["completed", "not_found", "not_found"]);
  });
});

describe("smart pick with CS verdicts", () => {
  const lead = { name: "Jane Doe", neighborhood: "Austin, TX" };
  const ranked = rankPeople(
    [
      {
        name: "Jane A Doe",
        age: 52,
        places: ["Austin, TX"],
        phones: [
          { digits: "5124420001", formatted: "(512) 442-0001", kind: "Wireless" },
          { digits: "5124420002", formatted: "(512) 442-0002", kind: "Voip" },
          { digits: "5124420003", formatted: "(512) 442-0003", kind: "Wireless" },
        ],
      },
    ],
    lead,
  );

  it("tries a verified number first, even a VoIP one, and never a blocked one", () => {
    const pick = smartPick(ranked, new Set(["5124420003"]), new Set(["5124420002"]));
    expect(pick?.phones.map((p) => p.digits)).toEqual(["5124420002", "5124420001"]);
  });

  it("stops checking once an answer settles the pick", async () => {
    const pick = smartPick(ranked)!;
    const check = vi.fn(async (digits: string) => ({
      digits,
      valid: true,
      active: null,
      line_type: "Wireless",
      source: "veriphone" as const,
    }));
    const result = await pickWithChecks(pick.phones, check, 3, (a) => a.source === "veriphone");
    expect(check).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: "unknown", phone: { digits: "5124420001" } });
  });
});

describe("active-line check reasons", () => {
  const store = (count = 0): ActiveCheckStore => ({
    cached: vi.fn(async () => null),
    countSince: vi.fn(async () => count),
    save: vi.fn(async () => {}),
  });
  const deps = (over: Partial<Parameters<typeof activeLineCheckResult>[0]> = {}) => ({
    apiKey: "key",
    monthlyLimit: undefined,
    store: store(),
    fetch: vi.fn(async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
    now: () => NOW,
    ...over,
  });
  const answer = (status: number, body: unknown) =>
    vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

  it("names every reason a check could not be answered", async () => {
    expect(await activeLineCheckResult(deps({ apiKey: undefined }), "5124420001")).toEqual({
      failure: "no_key",
    });
    expect(await activeLineCheckResult(deps({ store: store(1000) }), "5124420001")).toEqual({
      failure: "limit_reached",
    });
    expect(await activeLineCheckResult(deps({ fetch: answer(403, {}) }), "5124420001")).toEqual({
      failure: "key_rejected",
    });
    expect(await activeLineCheckResult(deps({ fetch: answer(429, {}) }), "5124420001")).toEqual({
      failure: "limit_reached",
    });
    expect(
      await activeLineCheckResult(
        deps({ fetch: answer(200, { success: false, message: "Invalid key" }) }),
        "5124420001",
      ),
    ).toEqual({ failure: "key_rejected" });
    expect(await activeLineCheckResult(deps({ fetch: answer(500, {}) }), "5124420001")).toEqual({
      failure: "unavailable",
    });
    expect(await activeLineCheckResult(deps(), "123")).toEqual({ failure: "invalid_number" });
  });
});

describe("Veriphone fallback", () => {
  const line = {
    digits: "5124420001",
    phone_valid: true,
    phone_type: "mobile",
    carrier: "T-Mobile",
    phone_region: "TX",
    checked_at: NOW.toISOString(),
  };

  it("maps line types to words the ranking understands, never 'active'", () => {
    expect(phoneCheckFromLine(line)).toMatchObject({
      line_type: "Wireless",
      active: null,
      source: "veriphone",
    });
    expect(phoneCheckFromLine({ ...line, phone_type: "fixed_line" }).line_type).toBe("Landline");
    expect(
      phoneCheckFromLine({ ...line, phone_type: "fixed_line_or_mobile" }).line_type,
    ).toBeNull();
    expect(phoneCheckFromLine({ ...line, phone_type: "weird" }).line_type).toBe("Other line");
  });

  it("uses the cache, then stops at its own monthly cap", async () => {
    const fetch = vi.fn(async () => new Response("{}")) as unknown as typeof globalThis.fetch;
    const base = { apiKey: "k", monthlyLimit: undefined, fetch, now: () => NOW };
    const cached = await veriphoneLineCheck(
      {
        ...base,
        store: { cached: async () => line, countSince: async () => 0, save: async () => {} },
      },
      "5124420001",
    );
    expect(cached).toBe(line);
    const capped = await veriphoneLineCheck(
      {
        ...base,
        store: { cached: async () => null, countSince: async () => 600, save: async () => {} },
      },
      "5124420001",
    );
    expect(capped).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});
