import { describe, expect, it } from "vitest";
import {
  actorRunInput,
  apifyDatasetUrl,
  apifyRunInfoUrl,
  apifyRunUrl,
  buildActorInput,
  type ClaimedLead,
  cleanPhone,
  DEFAULT_MONTHLY_LIMIT,
  isActorId,
  mapCustomResults,
  mapStoreResults,
  monthlyLimit,
  monthStart,
  queryKey,
  scraperMode,
  staleBefore,
  storeMaxChargeUsd,
  storeMaxResults,
  storeQuery,
  textShape,
  webhookRunId,
} from "../../supabase/functions/_shared/lead-enrichment";

const lead = (id: string, over: Partial<ClaimedLead> = {}): ClaimedLead => ({
  lead_id: id,
  full_name: "Jane Doe",
  poster_city: null,
  neighborhood: "Austin, TX",
  account_area: "Dallas, TX",
  attempt: 0,
  ...over,
});

describe("settings", () => {
  it("uses our own Actor unless SCRAPER_MODE is store", () => {
    expect(scraperMode(undefined)).toBe("custom");
    expect(scraperMode("custom")).toBe("custom");
    expect(scraperMode(" Store ")).toBe("store");
    expect(scraperMode("stores")).toBe("custom");
  });

  it("defaults the monthly limit to 10,000", () => {
    expect(DEFAULT_MONTHLY_LIMIT).toBe(10_000);
    expect(monthlyLimit(undefined)).toBe(10_000);
    expect(monthlyLimit("2500")).toBe(2500);
    expect(monthlyLimit("0")).toBe(0);
    expect(monthlyLimit("-1")).toBe(10_000);
    expect(monthlyLimit("lots")).toBe(10_000);
  });

  it("bounds the store results per search and the charge per run", () => {
    expect(storeMaxResults(undefined)).toBe(5);
    expect(storeMaxResults("12")).toBe(12);
    expect(storeMaxResults("500")).toBe(5);
    expect(storeMaxChargeUsd(undefined)).toBe(1);
    expect(storeMaxChargeUsd("2.5")).toBe(2.5);
    expect(storeMaxChargeUsd("0")).toBe(1);
  });

  it("computes the month start and the stale cut-off in UTC", () => {
    const now = new Date("2026-12-18T11:40:00Z");
    expect(monthStart(now)).toBe("2026-12-01T00:00:00.000Z");
    expect(staleBefore(now)).toBe("2026-12-18T11:25:00.000Z");
  });
});

describe("buildActorInput (CRM -> Actor)", () => {
  it("sends the cleaned name and the best location", () => {
    const { leads, skipped } = buildActorInput([
      lead("a", { full_name: "Jane Doe · 2h ago" }),
      lead("b", {
        full_name: "Bob Smith",
        neighborhood: "Oak Hills",
        poster_city: "Round Rock, TX",
      }),
      lead("c", { full_name: "Ann Lee", neighborhood: "Oak Hills", account_area: "Plano, TX" }),
    ]);
    expect(skipped).toEqual([]);
    expect(leads).toEqual([
      { leadId: "a", name: "Jane Doe", location: "Austin, TX" },
      { leadId: "b", name: "Bob Smith", location: "Round Rock, TX" },
      // Only the state of the account area: its city is often not the poster's.
      { leadId: "c", name: "Ann Lee", location: "TX" },
    ]);
  });

  it("skips leads that cannot be searched, with the reason", () => {
    const { leads, skipped } = buildActorInput([
      lead("a", { full_name: "" }),
      lead("b", { full_name: "Jane D." }),
      lead("c", { full_name: "Acme Roofing LLC" }),
      lead("d", { full_name: "Madonna" }),
      lead("e", { neighborhood: "Oak Hills", account_area: null }),
    ]);
    expect(leads).toEqual([]);
    expect(skipped).toEqual([
      { leadId: "a", reason: "no_name" },
      { leadId: "b", reason: "initial_only" },
      { leadId: "c", reason: "business_name" },
      { leadId: "d", reason: "one_word_name" },
      { leadId: "e", reason: "no_location" },
    ]);
  });
});

describe("actorRunInput", () => {
  const leads = [
    { leadId: "a", name: "Jane Doe", location: "Austin, TX" },
    { leadId: "b", name: "Jane Doe", location: "Austin, TX" },
    { leadId: "c", name: "Bob Smith", location: "TX" },
  ];

  it("keeps the clean contract for our own Actor", () => {
    expect(actorRunInput("custom", leads)).toEqual({ leads });
  });

  it("maps to the store Actor's names list, one search per unique query", () => {
    expect(actorRunInput("store", leads, { maxResults: 3 })).toEqual({
      names: ["Jane Doe, Austin, TX", "Bob Smith, TX"],
      maxResultsPerSearch: 3,
      includeDetails: true,
      maxConcurrency: 2,
    });
  });
});

describe("Apify URLs", () => {
  const base = {
    actorId: "jellybean~lead-enricher",
    supabaseUrl: "https://ref.supabase.co/",
    webhookSecret: "s3cret",
  };

  it("starts a run with the webhook secret in a header template, not in a URL", () => {
    const url = new URL(apifyRunUrl({ ...base, mode: "custom" }));
    expect(url.origin + url.pathname).toBe(
      "https://api.apify.com/v2/acts/jellybean~lead-enricher/runs",
    );
    expect(url.searchParams.get("timeout")).toBe("600");
    expect(url.searchParams.has("maxTotalChargeUsd")).toBe(false);
    expect(url.searchParams.has("token")).toBe(false);
    const hooks = JSON.parse(atob(url.searchParams.get("webhooks") ?? ""));
    expect(hooks).toEqual([
      {
        eventTypes: [
          "ACTOR.RUN.SUCCEEDED",
          "ACTOR.RUN.FAILED",
          "ACTOR.RUN.TIMED_OUT",
          "ACTOR.RUN.ABORTED",
        ],
        requestUrl: "https://ref.supabase.co/functions/v1/apify-webhook",
        headersTemplate: JSON.stringify({ "X-Webhook-Secret": "s3cret" }),
      },
    ]);
    expect(hooks[0].requestUrl).not.toContain("s3cret");
  });

  it("caps the spend of a store run", () => {
    const url = new URL(
      apifyRunUrl({
        ...base,
        actorId: "scrapeunblocker~truepeoplesearch-scraper",
        mode: "store",
        maxChargeUsd: 2,
      }),
    );
    expect(url.pathname).toBe("/v2/acts/scrapeunblocker~truepeoplesearch-scraper/runs");
    expect(url.searchParams.get("maxTotalChargeUsd")).toBe("2");
  });

  it("rejects actor, run and dataset ids that could change the path", () => {
    expect(isActorId("user~actor")).toBe(true);
    expect(isActorId("9sKAwNUbrrGcQOXwH")).toBe(true);
    expect(isActorId("../users")).toBe(false);
    expect(isActorId("a~b/runs")).toBe(false);
    expect(() => apifyRunUrl({ ...base, actorId: "x/y", mode: "custom" })).toThrow();
    expect(apifyRunInfoUrl("AbC123")).toBe("https://api.apify.com/v2/actor-runs/AbC123");
    expect(() => apifyRunInfoUrl("../x")).toThrow();
    expect(apifyDatasetUrl("Ds1")).toContain("/datasets/Ds1/items?clean=true");
    expect(() => apifyDatasetUrl("")).toThrow();
  });

  it("takes only the run id from a webhook body", () => {
    expect(webhookRunId({ eventType: "ACTOR.RUN.SUCCEEDED", resource: { id: "Run1" } })).toBe(
      "Run1",
    );
    expect(webhookRunId({ resource: { id: "../x" } })).toBeNull();
    expect(webhookRunId({ resource: {} })).toBeNull();
    expect(webhookRunId(null)).toBeNull();
  });
});

describe("cleanPhone", () => {
  it("keeps real US numbers in the stored shape", () => {
    expect(cleanPhone("+1 (512) 867-5309", "Wireless")).toEqual({
      digits: "5128675309",
      formatted: "(512) 867-5309",
      kind: "Wireless",
    });
  });

  it("drops numbers that cannot be real", () => {
    expect(cleanPhone("123-456-7890")).toBeNull();
    expect(cleanPhone("(512) 555-0100")).toBeNull();
    expect(cleanPhone("5555555555")).toBeNull();
    expect(cleanPhone("512555")).toBeNull();
    expect(cleanPhone(null)).toBeNull();
  });
});

describe("mapCustomResults (our Actor -> CRM)", () => {
  const person = {
    name: "Jane A Doe",
    age: 52,
    places: ["Austin, TX", "Austin, TX", "Round Rock, TX"],
    phones: [
      { digits: "5128675309", formatted: "(512) 867-5309", kind: "Wireless" },
      { digits: "5128675309", kind: "Wireless" },
      { digits: "1234567890" },
    ],
    emails: ["Jane@Example.com", "not-an-email"],
    addresses: ["1 Main St, Austin, TX 78701"],
  };

  it("stores found people, de-duplicated, with invalid numbers dropped", () => {
    const [r] = mapCustomResults([{ leadId: "a", status: "found", candidates: [person] }], ["a"]);
    expect(r.status).toBe("completed");
    expect(r.candidates).toHaveLength(1);
    expect(r.candidates[0].places).toEqual(["Austin, TX", "Round Rock, TX"]);
    expect(r.phones).toEqual([
      { digits: "5128675309", formatted: "(512) 867-5309", kind: "Wireless" },
    ]);
    expect(r.emails).toEqual(["jane@example.com"]);
    expect(r.addresses).toEqual(["1 Main St, Austin, TX 78701"]);
    expect(r.error).toBeNull();
  });

  it("maps not_found, blocked, error and missing items", () => {
    const results = mapCustomResults(
      [
        { leadId: "a", status: "not_found" },
        { leadId: "b", status: "blocked", error: "captcha" },
        { leadId: "c", status: "error" },
        { leadId: "x", status: "found", candidates: [person] },
      ],
      ["a", "b", "c", "d"],
    );
    expect(results.map((r) => [r.leadId, r.status, r.error])).toEqual([
      ["a", "not_found", null],
      ["b", "failed", "Blocked by the site: captcha"],
      ["c", "failed", "Search failed"],
      ["d", "failed", "No result returned for this lead"],
    ]);
  });

  it("treats found with no usable person as not found", () => {
    const [r] = mapCustomResults([{ leadId: "a", status: "found", candidates: [{}] }], ["a"]);
    expect(r.status).toBe("not_found");
  });

  it("caps candidates at 10", () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ ...person, name: `P ${i}` }));
    const [r] = mapCustomResults([{ leadId: "a", status: "found", candidates: many }], ["a"]);
    expect(r.candidates).toHaveLength(10);
  });
});

describe("mapStoreResults (store Actor -> CRM)", () => {
  const leads = [
    { leadId: "a", name: "Jane Doe", location: "Austin, TX" },
    { leadId: "b", name: "Bob Smith", location: "TX" },
  ];
  const storePerson = {
    searchType: "name",
    searchInput: "jane doe,  austin , tx",
    name: "Jane A Doe",
    age: 52,
    currentAddress: { street: "1 Main St", city: "Austin", state: "TX", zip: "78701" },
    address: "1 Main St, Austin, TX 78701",
    phones: [
      { number: "(512) 867-5309", e164: "+15128675309", type: "Wireless", primary: true },
      { number: "(512) 555-0100", e164: "+15125550100", type: "Landline" },
    ],
    emails: ["jane@example.com"],
    previousAddresses: [{ street: "9 Elm St", city: "Round Rock", state: "TX", zip: "78664" }],
  };

  it("matches people to leads by the echoed search, ignoring case and spacing", () => {
    expect(queryKey(storeQuery(leads[0]))).toBe(queryKey("JANE DOE , Austin,TX"));
    const [a, b] = mapStoreResults([storePerson], leads).results;
    expect(a.status).toBe("completed");
    expect(a.candidates[0]).toEqual({
      name: "Jane A Doe",
      age: 52,
      places: ["Austin, TX", "Round Rock, TX"],
      phones: [{ digits: "5128675309", formatted: "(512) 867-5309", kind: "Wireless" }],
      emails: ["jane@example.com"],
      addresses: ["1 Main St, Austin, TX 78701", "9 Elm St, Round Rock, TX 78664"],
    });
    expect(b.status).toBe("not_found");
  });

  it("gives the same people to two leads with the same search", () => {
    const twin = [...leads, { leadId: "c", name: "Jane Doe", location: "Austin, TX" }];
    const results = mapStoreResults([storePerson], twin).results;
    expect(results.find((r) => r.leadId === "c")?.status).toBe("completed");
  });

  it("fails every lead when people came back but none match a search", () => {
    const { results } = mapStoreResults([{ ...storePerson, searchInput: "something else" }], leads);
    expect(results.every((r) => r.status === "failed")).toBe(true);
    expect(results[0].error).toBe("Results could not be matched to the searches");
  });

  it("marks every lead not found when the run returned nobody", () => {
    expect(mapStoreResults([], leads).results.map((r) => r.status)).toEqual([
      "not_found",
      "not_found",
    ]);
  });

  it("falls back to the flat phone list", () => {
    const flat = { ...storePerson, phones: [], phoneNumbers: ["512-442-0199"] };
    const [a] = mapStoreResults([flat], leads).results;
    expect(a.phones.map((p) => p.digits)).toEqual(["5124420199"]);
  });
});

describe("mapStoreResults with the run's ERRORS / NO_MATCHES records", () => {
  const leads = [
    { leadId: "a", name: "Jane Doe", location: "Austin, TX" },
    { leadId: "b", name: "Bob Smith", location: "Dallas, TX" },
  ];

  it("fails a search listed in ERRORS and keeps one listed in NO_MATCHES as not found", () => {
    const { results, stats } = mapStoreResults([], leads, {
      errors: [{ input: "Jane Doe, Austin, TX", reason: "Page failed to load" }],
      noMatches: ["Bob Smith, Dallas, TX"],
    });
    expect(results.map((r) => [r.leadId, r.status, r.error])).toEqual([
      ["a", "failed", "The search page could not be read"],
      ["b", "not_found", null],
    ]);
    expect(stats).toMatchObject({
      errorRecord: true,
      errorsMatched: 1,
      noMatchRecord: true,
      noMatchesMatched: 1,
    });
  });

  it("reads nested or object-shaped records, since their format is not documented", () => {
    const { results } = mapStoreResults([], leads, {
      errors: { items: [{ search: { name: "jane doe,austin,tx" } }] },
      noMatches: null,
    });
    expect(results[0].status).toBe("failed");
    expect(results[1].status).toBe("not_found");
  });

  it("fails empty leads when ERRORS exists but names no search", () => {
    const { results } = mapStoreResults([], leads, {
      errors: [{ url: "https://example.test/x", reason: "timeout" }],
      noMatches: null,
    });
    expect(results.every((r) => r.status === "failed")).toBe(true);
    expect(results[0].error).toBe("The Actor reported errors for this run");
  });

  it("keeps a lead with people completed even if ERRORS lists it too", () => {
    const person = { searchInput: "Jane Doe, Austin, TX", name: "Jane Doe" };
    const { results } = mapStoreResults([person], leads, {
      errors: ["Jane Doe, Austin, TX"],
      noMatches: null,
    });
    expect(results[0].status).toBe("completed");
  });

  it("reports the echo format without the name or place", () => {
    expect(textShape("Jane Doe, Austin, TX 78701")).toBe("aaaa aaa, aaaaaa, aa 99999");
    const { stats } = mapStoreResults(
      [{ searchInput: "Jane Doe, Austin, TX", name: "Jane Doe" }],
      leads,
    );
    expect(stats).toMatchObject({ people: 1, matched: 1, echoShapes: ["aaaa aaa, aaaaaa, aa"] });
    expect(JSON.stringify(stats)).not.toMatch(/Jane|Austin/);
  });
});
