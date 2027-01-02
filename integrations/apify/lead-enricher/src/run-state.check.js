import assert from "node:assert/strict";
import { test } from "node:test";
import { createRunState, decide, REASONS, summarizeRun, toCrmStatus } from "./run-state.js";

const diag = (pageClass, rule, extra = {}) => ({
  kind: "search",
  pageClass,
  rule,
  httpStatus: 200,
  ms: 1000,
  bytes: 1024,
  ...extra,
});
const person = (phones = ["2128675309"]) => ({
  name: "A Person",
  age: null,
  places: [],
  phones: phones.map((d) => ({ digits: d, formatted: d, kind: null })),
  emails: [],
  addresses: [],
});
const leads = (n) => Array.from({ length: n }, (_, i) => ({ leadId: `l${i + 1}` }));

function outcomes(state, opts) {
  return Object.fromEntries(state.finalize(opts).map((r) => [r.leadId, [r.outcome, r.reason]]));
}

test("maps outcomes to the CRM contract", () => {
  assert.deepEqual(
    ["success", "not_found", "blocked", "failed", "not_attempted", "odd"].map(toCrmStatus),
    ["found", "not_found", "blocked", "error", "not_attempted", "error"],
  );
});

test("search results + a person read = success; no records = not_found", () => {
  const s = createRunState(leads(2));
  s.searchPage("l1", diag("results", "link:find-person"));
  s.detailsPlanned("l1", 1);
  s.detailPage("l1", diag("results", "link:find-person", { kind: "detail" }), person());
  s.searchPage("l2", diag("no_results", "text:no-records"));
  assert.deepEqual(outcomes(s), { l1: ["success", null], l2: ["not_found", null] });
});

test("a blocked search page is blocked, with the rule that fired", () => {
  const s = createRunState(leads(1));
  s.searchPage("l1", diag("blocked", "title:just-a-moment"));
  assert.deepEqual(outcomes(s), { l1: ["blocked", "title:just-a-moment"] });
  assert.equal(s.counters.pagesBlocked, 1);
  assert.deepEqual(s.counters.rules, { "title:just-a-moment": 1 });
});

test("timeouts and error pages are failed, unknown pages too", () => {
  const s = createRunState(leads(3));
  s.pageFailed("l1", "search", "timeout");
  s.searchPage("l2", diag("error", "status:404"));
  s.searchPage("l3", diag("unknown", "no-known-content"));
  assert.deepEqual(outcomes(s), {
    l1: ["failed", "timeout"],
    l2: ["failed", "status:404"],
    l3: ["failed", "no-known-content"],
  });
});

test("leads never loaded are not_attempted, not blocked", () => {
  const s = createRunState(leads(3));
  s.searchPage("l1", diag("blocked", "status:403"));
  s.pageNotAttempted("l2", "search", REASONS.noHealthyProxy);
  assert.deepEqual(outcomes(s, { stopped: true }), {
    l1: ["blocked", "status:403"],
    l2: ["not_attempted", "no_healthy_proxy"],
    l3: ["not_attempted", "stopped_before_search"],
  });
});

test("REGRESSION 18 Dec spike run: 14 untried leads are not_attempted, not blocked", () => {
  // The real run: 20 leads, 6 pages loaded (3 results, 3 blocked), then all
  // proxies rested and the run stopped. The spike reported 17 blocked (85%).
  const s = createRunState(leads(20));
  for (const id of ["l1", "l2", "l5"])
    s.searchPage(id, diag("blocked", "marker:challenge-platform"));
  for (const id of ["l3", "l4", "l6"]) {
    s.searchPage(id, diag("results", "link:find-person"));
    s.detailsPlanned(id, 1);
    s.pageNotAttempted(id, "detail", REASONS.stoppedBeforeDetails);
  }
  const final = s.finalize({ stopped: true });
  const count = (o) => final.filter((r) => r.outcome === o).length;
  assert.equal(count("blocked"), 3);
  assert.equal(count("not_attempted"), 17);
  assert.equal(count("failed"), 0);
  const summary = summarizeRun(final, s.counters);
  assert.equal(summary.blockedPctOfPages, 50);
  assert.equal(summary.attempted, 3);
  // Only the 3 truly blocked leads would use up a CRM retry.
  assert.equal(final.filter((r) => toCrmStatus(r.outcome) !== "not_attempted").length, 3);
});

test("search done but person pages cut off by the stop = not_attempted", () => {
  const s = createRunState(leads(1));
  s.searchPage("l1", diag("results", "link:find-person"));
  s.detailsPlanned("l1", 2);
  assert.deepEqual(outcomes(s, { stopped: true }), {
    l1: ["not_attempted", "stopped_before_details"],
  });
});

test("one person read is enough for success even if another page was blocked", () => {
  const s = createRunState(leads(1), { maxDetails: 2 });
  s.searchPage("l1", diag("results", "link:find-person"));
  s.detailsPlanned("l1", 2);
  s.detailPage("l1", diag("blocked", "status:429", { kind: "detail" }), null);
  s.detailPage("l1", diag("results", "x", { kind: "detail" }), person());
  assert.deepEqual(outcomes(s), { l1: ["success", null] });
});

test("all person pages blocked (or fake) = blocked; all failed = failed", () => {
  const s = createRunState(leads(2));
  s.searchPage("l1", diag("results", "x"));
  s.detailsPlanned("l1", 1);
  s.detailPage("l1", diag("blocked", "decoy:555-01xx", { kind: "detail" }), null);
  s.searchPage("l2", diag("results", "x"));
  s.detailsPlanned("l2", 1);
  s.pageFailed("l2", "detail", "timeout");
  assert.deepEqual(outcomes(s), {
    l1: ["blocked", "decoy:555-01xx"],
    l2: ["failed", "timeout"],
  });
});

test("results without person links, or details switched off, are failed", () => {
  assert.deepEqual(
    decide(
      {
        search: "results",
        candidates: [],
        details: { planned: 0, done: 0, blocked: 0, failed: 0, notAttempted: 0 },
        detailReasons: [],
      },
      { maxDetails: 1 },
    ),
    { outcome: "failed", reason: "no_candidates_read" },
  );
  assert.deepEqual(decide({ search: "results", candidates: [], details: {} }, { maxDetails: 0 }), {
    outcome: "failed",
    reason: "details_disabled",
  });
});

test("summary counts outcomes, data and rules, and nothing personal", () => {
  const s = createRunState(leads(2));
  s.searchPage("l1", diag("results", "link:find-person"));
  s.detailsPlanned("l1", 1);
  s.detailPage("l1", diag("results", "x", { kind: "detail" }), person());
  s.searchPage("l2", diag("blocked", "status:403"));
  s.retried();
  s.rotated();
  const summary = summarizeRun(s.finalize(), s.counters, { stoppedEarly: false });
  assert.deepEqual(
    {
      success: summary.success,
      blocked: summary.blocked,
      pagesLoaded: summary.pagesLoaded,
      blockedPctOfPages: summary.blockedPctOfPages,
      successPctOfAttempted: summary.successPctOfAttempted,
      withPhones: summary.withPhones,
      retries: summary.retries,
      proxyRotations: summary.proxyRotations,
      avgKBPerPage: summary.avgKBPerPage,
    },
    {
      success: 1,
      blocked: 1,
      pagesLoaded: 3,
      blockedPctOfPages: 33.3,
      successPctOfAttempted: 50,
      withPhones: 1,
      retries: 1,
      proxyRotations: 1,
      avgKBPerPage: 1,
    },
  );
  assert.doesNotMatch(JSON.stringify(summary), /A Person|2128675309/);
});

test("an unknown lead id is a programming error", () => {
  const s = createRunState(leads(1));
  assert.throws(() => s.searchPage("nope", diag("results", "x")), /Unknown lead/);
});
