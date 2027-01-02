import { describe, expect, it } from "vitest";
import {
  bestMatchLabel,
  canUseLookup,
  checkErrorText,
  enrichmentBadge,
  notFoundWarning,
  foundOnlyStrangers,
  lookupHealthWarnings,
  parseLookupHealth,
  peopleFoundText,
  strengthSummary,
  enrichmentDetail,
  lookupAction,
  lookupAutoEnabled,
  lookupReplyMessage,
  lookupSwitchMessage,
  matchLabelForNumber,
  numberSourceText,
  parseLeadLookupReport,
  shareText,
  rankedCandidates,
  smartPickPhones,
  smartPickReasons,
  utcMonthStartIso,
} from "./lead-enrichment-ui";

const phone = (digits: string) => ({
  digits,
  formatted: `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`,
  kind: "Wireless",
});

const lead = { name: "Brenda George", neighborhood: "Dover, NH" };
const same = {
  name: "Brenda H George",
  age: 72,
  places: ["Dover, NH"],
  phones: [phone("6034420199")],
  emails: ["b@example.com"],
  addresses: ["1 Main St, Dover, NH 03820"],
};
// The real test run: the only result for "Julie Snyder, Greensboro, NC".
const other = {
  name: "Jane H Snyder",
  age: 76,
  places: ["Lynchburg, VA"],
  phones: [phone("4342420199")],
};

const row = (status: string, candidates: unknown[] = [], extra = {}) => ({
  raw_lead_cache_id: "a",
  status: status as never,
  retry_count: 0,
  candidates,
  last_error: null,
  enriched_at: null,
  updated_at: null,
  ...extra,
});

describe("lookup roles", () => {
  it("allows only admin, sub_admin and maturing", () => {
    expect(["admin", "sub_admin", "maturing"].every(canUseLookup)).toBe(true);
    expect(["scraping", "acc_handler", "cs", null, undefined].some(canUseLookup)).toBe(false);
  });
});

describe("enrichmentBadge", () => {
  it("shows the best match strength, not just that people were found", () => {
    expect(enrichmentBadge(row("completed", [same]), lead)).toEqual({
      label: "Lookup: strong match",
      tone: "success",
    });
    expect(
      enrichmentBadge(row("completed", [other]), {
        name: "Julie Snyder",
        neighborhood: "Greensboro, NC",
      })?.label,
    ).toBe("Lookup: weak match only");
  });

  it("labels each queue status", () => {
    expect(enrichmentBadge(row("pending"))?.label).toBe("Lookup queued");
    expect(enrichmentBadge(row("processing"))?.label).toBe("Looking up…");
    expect(enrichmentBadge(row("not_found"))?.label).toBe("Lookup: no match");
    expect(
      enrichmentBadge(row("skipped", [], { last_error: "Not searched: initial_only" }))?.label,
    ).toBe("Not searched");
    expect(enrichmentBadge(row("failed"))?.label).toBe("Lookup failed, will retry");
    expect(enrichmentBadge(row("failed", [], { retry_count: 2 }))?.label).toBe(
      "Lookup failed, will retry",
    );
    expect(enrichmentBadge(row("failed", [], { retry_count: 3 }))?.label).toBe("Lookup failed");
    expect(enrichmentBadge(null)).toBeNull();
  });
});

describe("enrichmentDetail", () => {
  it("explains skipped rows from the stored reason", () => {
    expect(enrichmentDetail({ status: "skipped", last_error: "Not searched: initial_only" })).toBe(
      "Not searched: only a last initial.",
    );
    expect(enrichmentDetail({ status: "skipped", last_error: "Not searched: odd" })).toBe(
      "Not searched automatically.",
    );
  });

  it("shows the error of a failed row", () => {
    expect(
      enrichmentDetail({ status: "failed", last_error: "The search page could not be read" }),
    ).toBe("The search page could not be read");
    expect(enrichmentDetail({ status: "completed", last_error: null })).toBeNull();
  });
});

describe("lookupAction", () => {
  it("disables the button while a lookup runs", () => {
    expect(lookupAction({ status: "processing" }).disabled).toBe(true);
    expect(lookupAction(null)).toEqual({ label: "Look up", disabled: false });
    expect(lookupAction({ status: "not_found" }).label).toBe("Look up again");
  });
});

describe("rankedCandidates", () => {
  it("ranks the right person first and keeps emails and addresses", () => {
    const ranked = rankedCandidates(row("completed", [other, same]), lead);
    expect(ranked[0].name).toBe("Brenda H George");
    expect(ranked[0].emails).toEqual(["b@example.com"]);
    expect(bestMatchLabel(row("completed", [other, same]), lead)).toBe("Strong");
  });

  it("ignores malformed candidates", () => {
    expect(rankedCandidates(row("completed", [null, { age: 3 }, "x"]), lead)).toEqual([]);
    expect(rankedCandidates(row("completed", "nope" as never), lead)).toEqual([]);
  });
});

describe("lookupReplyMessage", () => {
  it("turns batch-enricher replies into plain messages", () => {
    expect(lookupReplyMessage(true, { status: "started", leads: 1 }).tone).toBe("success");
    expect(lookupReplyMessage(true, { status: "nothing_to_do", skipped: 1 }).text).toMatch(
      /can't be searched/,
    );
    expect(
      lookupReplyMessage(true, { status: "nothing_to_do", skipped: 0, running: ["a"] }).text,
    ).toMatch(/already running/);
    expect(lookupReplyMessage(true, { status: "limit_reached" }).tone).toBe("error");
    expect(lookupReplyMessage(true, { status: "not_configured" }).text).toMatch(/set up/);
    expect(lookupReplyMessage(false, { status: "start_failed" }).tone).toBe("error");
    expect(lookupReplyMessage(false, { error: "Lead lookup access required" }).text).toBe(
      "Lead lookup access required",
    );
    expect(lookupReplyMessage(false, null).text).toBe("Could not start the lookup.");
  });
});

describe("automatic lookup switch", () => {
  it("is on unless the setting says autoEnabled: false", () => {
    expect(lookupAutoEnabled(undefined)).toBe(true);
    expect(lookupAutoEnabled(null)).toBe(true);
    expect(lookupAutoEnabled({})).toBe(true);
    expect(lookupAutoEnabled({ autoEnabled: true })).toBe(true);
    expect(lookupAutoEnabled({ autoEnabled: false })).toBe(false);
    expect(lookupAutoEnabled([false])).toBe(true);
  });

  it("counts the month in UTC like batch-enricher", () => {
    expect(utcMonthStartIso(new Date("2026-12-01T03:00:00+05:00"))).toBe(
      "2026-11-01T00:00:00.000Z",
    );
    expect(utcMonthStartIso(new Date("2026-12-18T12:00:00Z"))).toBe("2026-12-01T00:00:00.000Z");
  });

  it("explains the switch, the stale skip and the paused cron", () => {
    expect(lookupSwitchMessage(false, 0)).toMatch(/paused/);
    expect(lookupSwitchMessage(true, 0)).toBe("Automatic lookup is on again.");
    expect(lookupSwitchMessage(true, 3)).toMatch(/3 leads queued over 48 hours ago were skipped/);
    expect(lookupReplyMessage(true, { status: "paused" }).text).toMatch(/paused/);
    expect(enrichmentDetail({ status: "skipped", last_error: "Not searched: stale" })).toMatch(
      /48 hours/,
    );
  });
});
describe("report helpers", () => {
  it("parses the report JSON and ignores junk", () => {
    const report = parseLeadLookupReport({
      lookups: { completed: 4, not_found: 2, failed: 1, pending: 1, processing: 2, skipped: 5 },
      forwarded: { auto_lookup: 3, other: "7" },
      outcomes: { auto_lookup: { delivered: 2 }, other: { delivered: 5, new: -1 } },
      by_user: [{ user_id: "u1", name: "Ali", auto_lookup: 3, other: 7 }, { name: "no id" }, 5],
    });
    expect(report.lookups).toEqual({ total: 15, found: 4, noMatch: 2, failed: 1, waiting: 3 });
    expect(report.forwarded).toEqual({ autoLookup: 3, other: 7 });
    expect(report.outcomes.other).toEqual({ delivered: 5, new: 0 });
    expect(report.byUser).toEqual([{ userId: "u1", name: "Ali", autoLookup: 3, other: 7 }]);
    expect(parseLeadLookupReport(null).byUser).toEqual([]);
  });

  it("formats shares", () => {
    expect(shareText(1, 4)).toBe("1 (25.0%)");
    expect(shareText(3, 0)).toBe("3");
  });

  it("labels number sources", () => {
    expect(numberSourceText("auto_lookup", "Strong")).toBe("Automatic lookup (Strong match)");
    expect(numberSourceText("manual", "Strong")).toBe("Found by hand");
    expect(numberSourceText(null, null)).toBeNull();
    expect(numberSourceText("weird", null)).toBeNull();
  });

  it("finds the match label of a number", () => {
    expect(matchLabelForNumber(row("completed", [same]), lead, "6034420199")).toBe("Strong");
    expect(matchLabelForNumber(row("completed", [same]), lead, "5129990000")).toBeNull();
  });

  it("hides the badge on leads handled before the lookup ran", () => {
    expect(enrichmentBadge(row("skipped"))).toBeNull();
    expect(enrichmentDetail({ status: "skipped", last_error: null })).toBe(
      "Handled before the lookup ran.",
    );
  });
});

describe("skipped leads that were handled", () => {
  it("treats an old error on a skipped row as handled, not as a search skip", () => {
    const handled = row("skipped", [], { last_error: "The search page could not be read" });
    expect(enrichmentBadge(handled)).toBeNull();
    expect(enrichmentDetail(handled)).toBe("Handled before the lookup ran.");
  });
});

describe("notFoundWarning", () => {
  it("shows a Strong number before the lead is closed", () => {
    const strong = row("completed", [same], {
      smart_checked_at: "2026-12-19T00:00:00Z",
      best_match: "Strong",
      best_phone: "6034420199",
    });
    expect(notFoundWarning(strong, lead)).toMatchObject({
      kind: "number",
      phone: { digits: "6034420199" },
    });
  });

  it("warns while the lookup is queued or running", () => {
    expect(notFoundWarning(row("pending", []), lead)).toEqual({ kind: "running" });
    expect(notFoundWarning(row("processing", []), lead)).toEqual({ kind: "running" });
  });

  it("says nothing for a weaker match, no match or no lookup", () => {
    const possible = row("completed", [same], {
      smart_checked_at: "2026-12-19T00:00:00Z",
      best_match: "Possible",
    });
    expect(notFoundWarning(possible, lead)).toBeNull();
    expect(notFoundWarning(row("not_found", []), lead)).toBeNull();
    expect(notFoundWarning(null, lead)).toBeNull();
  });
});

describe("smart pick in the UI", () => {
  it("shows Ready for a Strong match with an active mobile number", () => {
    const badge = (status: "active" | "unknown" | "unchecked") =>
      enrichmentBadge(row("completed", [same], { ready: true, line_check: { status } }), lead);
    expect(badge("active")).toEqual({ label: "Ready: strong + active", tone: "success" });
    // Not checked for activity: the badge must not claim it.
    expect(badge("unknown")?.label).toBe("Ready: strong + wireless");
    expect(badge("unchecked")?.label).toBe("Ready: strong + wireless");
  });

  it("warns when a Strong match has no active mobile number", () => {
    const r = row("completed", [same], {
      smart_checked_at: "2026-12-19T00:00:00Z",
      best_match: "Strong",
      line_check: { status: "none_active" },
    });
    expect(enrichmentBadge(r, lead)?.label).toBe("Strong, no active mobile");
  });

  it("uses the server's label once the smart pick ran", () => {
    const r = row("completed", [same], {
      smart_checked_at: "2026-12-19T00:00:00Z",
      best_match: "Possible",
    });
    expect(enrichmentBadge(r, lead)?.label).toBe("Lookup: possible match");
  });

  it("tries only the server's number when the server picked", () => {
    const pick = smartPickPhones(
      row("completed", [same], {
        smart_checked_at: "2026-12-19T00:00:00Z",
        best_match: "Strong",
        best_phone: "6034420199",
      }),
      lead,
    );
    expect(pick?.phones.map((p) => p.digits)).toEqual(["6034420199"]);
    expect(
      smartPickPhones(
        row("completed", [same], { smart_checked_at: "x", best_match: "Possible" }),
        lead,
      ),
    ).toBeNull();
  });

  it("runs the same rule in the browser for rows looked up before the smart pick", () => {
    expect(smartPickPhones(row("completed", [same]), lead)?.phones[0].digits).toBe("6034420199");
    expect(smartPickPhones(row("completed", [other]), lead)).toBeNull();
    expect(smartPickPhones(row("pending", [same]), lead)).toBeNull();
  });

  it("reads stored reasons safely", () => {
    expect(smartPickReasons(["Same last name", 3])).toEqual(["Same last name"]);
    expect(smartPickReasons(null)).toEqual([]);
  });
});

describe("people found and where from", () => {
  it("counts the people TruePeopleSearch returned, including none", () => {
    expect(peopleFoundText(row("completed", [same], { people_found: 3 }))).toBe(
      "TruePeopleSearch: 3 people found",
    );
    expect(peopleFoundText(row("completed", [same]))).toBe("TruePeopleSearch: 1 person found");
    expect(peopleFoundText(row("not_found", [], { people_found: 0 }))).toBe(
      "TruePeopleSearch: no one found for this name and place",
    );
    expect(peopleFoundText(row("pending"))).toBeNull();
    expect(peopleFoundText(null)).toBeNull();
  });

  it("says when the answer came from the People Book", () => {
    expect(
      peopleFoundText(row("completed", [same], { source: "people_book", people_found: 1 })),
    ).toMatch(/^People Book .*: 1 person found$/);
    expect(peopleFoundText(row("not_found", [], { source: "people_book" }))).toMatch(
      /^People Book .*no one found/,
    );
  });

  it("explains a lookup waiting after a busy service", () => {
    expect(
      enrichmentDetail({ status: "pending", last_error: "Apify did not start the run (HTTP 402)" }),
    ).toBe("Waiting to try again: Apify did not start the run (HTTP 402).");
    expect(enrichmentDetail({ status: "pending", last_error: null })).toBeNull();
  });

  it("labels a verified Ready lead and names the active-check problem", () => {
    expect(
      enrichmentBadge(row("completed", [same], { ready: true, line_check: { status: "verified" } }))
        ?.label,
    ).toBe("Ready: strong + verified");
    expect(checkErrorText({ check_error: "key_rejected" })).toBe("IPQualityScore rejected the key");
    expect(checkErrorText({ check_error: null })).toBeNull();
    expect(checkErrorText(null)).toBeNull();
  });
});

describe("lookup health", () => {
  const now = new Date("2026-12-21T12:00:00Z");
  const healthy = parseLookupHealth({
    finished_last_hour: 20,
    failed_last_hour: 2,
    active_runs: 1,
    waiting: 3,
    oldest_waiting_at: "2026-12-21T11:55:00Z",
    last_result_at: "2026-12-21T11:58:00Z",
    active_checks_24h: 40,
    check_errors_24h: {},
    auto_enabled: true,
  });

  it("has nothing to say when all is well, and survives junk", () => {
    expect(lookupHealthWarnings(healthy, now)).toEqual([]);
    expect(lookupHealthWarnings(parseLookupHealth(null), now)).toEqual([]);
  });

  it("warns on a high failure rate and a stuck queue, not on the active check (off for now)", () => {
    const warnings = lookupHealthWarnings(
      {
        ...healthy,
        failedLastHour: 8,
        oldestWaitingAt: "2026-12-21T11:00:00Z",
        lastResultAt: "2026-12-21T11:10:00Z",
        activeChecks24h: 0,
        checkErrors24h: { key_rejected: 12 },
      },
      now,
    );
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/^40% of automatic lookups failed/);
    expect(warnings[1]).toMatch(
      /No automatic lookup results for over 30 minutes while 3 leads wait/,
    );
  });

  it("does not call a paused lookup stuck", () => {
    const paused = { ...healthy, autoEnabled: false, oldestWaitingAt: "2026-12-21T08:00:00Z" };
    expect(lookupHealthWarnings({ ...paused, lastResultAt: null }, now)).toEqual([]);
  });
});

describe("credit stop and missing phones", () => {
  const now = new Date("2026-12-21T12:00:00Z");

  it("names a refusal instead of a stuck queue", () => {
    const warnings = lookupHealthWarnings(
      parseLookupHealth({
        refused_at: "2026-12-21T10:00:00Z",
        waiting: 9,
        oldest_waiting_at: "2026-12-21T10:00:00Z",
      }),
      now,
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^Apify refuses new lookups/);
  });

  it("warns when most found people have no phone", () => {
    const warn = (none: number) =>
      lookupHealthWarnings(
        parseLookupHealth({ found_last_hour: 20, no_phone_last_hour: none }),
        now,
      );
    expect(warn(19)[0]).toMatch(/^19 of 20 lookups/);
    expect(warn(8)).toEqual([]);
  });
});

describe("report by match strength", () => {
  it("counts good results and bad numbers per strength, Strong first", () => {
    const report = parseLeadLookupReport({
      from_book: 4,
      by_strength: {
        Weak: { wrong_number: 1, cx_didnt_replied: 5 },
        Strong: { cx_interested: 14, undeliver: 4, cx_didnt_replied: 38 },
        Possible: { need_follow_up: 3, undeliver: 3, cx_didnt_replied: 18 },
      },
    });
    expect(report.fromBook).toBe(4);
    expect(strengthSummary(report.byStrength)).toEqual([
      { label: "Strong", total: 56, good: 14, bad: 4 },
      { label: "Possible", total: 24, good: 3, bad: 3 },
      { label: "Weak", total: 6, good: 0, bad: 1 },
    ]);
  });
});

describe("wrong people", () => {
  const strangers = { candidates: [{ name: "Carl Jones", age: null, places: [], phones: [] }] };

  it("labels an answer where nobody has the lead's name", () => {
    expect(foundOnlyStrangers(strangers, "Jane Doe")).toBe(true);
    const row = { ...strangers, status: "completed" as const, retry_count: 0 };
    expect(enrichmentBadge(row, { name: "Jane Doe" })?.label).toBe("Lookup: wrong people");
    expect(enrichmentBadge(row, { name: "Carl Doe" })?.label).toBe("Lookup: weak match only");
  });

  it("warns admins above 25% of at least 20 searches", () => {
    const warn = (found_24h: number, strangers_24h: number) =>
      lookupHealthWarnings(parseLookupHealth({ found_24h, strangers_24h }), new Date());
    expect(warn(100, 60)[0]).toMatch(/^60% of searches/);
    expect(warn(100, 25)).toEqual([]);
    expect(warn(19, 19)).toEqual([]);
  });

  it("says when the answer came from saved people", () => {
    const row = { ...strangers, status: "completed" as const, source: "people_directory" as const };
    expect(peopleFoundText(row)).toMatch(/^Saved people .*1 person found$/);
  });
});
