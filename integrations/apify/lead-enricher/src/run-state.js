// Per-lead bookkeeping for one enrichment run, and the final outcome of each
// lead. Pure: no browser, no network, no clock (times are passed in), so every
// rule here is covered by node --test (src/run-state.check.js).
//
// Outcomes (what happened to the lead):
//   success        a person page was read: at least one candidate
//   not_found      the site answered "no records"
//   blocked        the site refused us (bot check, denial, fake profile page)
//   failed         we tried and it went wrong (timeouts, errors, odd pages)
//   not_attempted  we never got an answer for this lead (no healthy proxy, the
//                  run stopped first, or its person pages were never opened).
//                  It must not use up a CRM retry.
//
// The CRM's custom contract (supabase/functions/_shared/lead-enrichment.ts)
// uses found / not_found / blocked / error; toCrmStatus() maps to it and passes
// not_attempted through (the CRM learns to requeue it in a later phase).

export const OUTCOMES = ["success", "not_found", "blocked", "failed", "not_attempted"];

const CRM_STATUS = {
  success: "found",
  not_found: "not_found",
  blocked: "blocked",
  failed: "error",
  not_attempted: "not_attempted",
};

export function toCrmStatus(outcome) {
  return CRM_STATUS[outcome] ?? "error";
}

/** Short, non-personal reasons used in output and summaries. */
export const REASONS = {
  noHealthyProxy: "no_healthy_proxy",
  stoppedBeforeSearch: "stopped_before_search",
  stoppedBeforeDetails: "stopped_before_details",
  detailsDisabled: "details_disabled",
  unrecognisedPage: "unrecognised_page",
  noCandidates: "no_candidates_read",
};

function newLead(leadId) {
  return {
    leadId,
    search: "pending", // pending | results | no_results | blocked | failed | unknown | not_attempted
    searchReason: null,
    httpStatus: null,
    details: { planned: 0, done: 0, blocked: 0, failed: 0, notAttempted: 0 },
    detailReasons: [],
    candidates: [],
    ms: 0,
    bytes: 0,
    pages: [], // safe diagnostics only (see search.js pageDiagnostic)
  };
}

/**
 * Creates the state for one run. `leads` are prepared leads ({ leadId }).
 * The crawler adapter (src/enrich.js) reports every page and failure here.
 */
export function createRunState(leads, { maxDetails = 1 } = {}) {
  const byId = new Map(leads.map((l) => [l.leadId, newLead(l.leadId)]));
  const counters = {
    pagesLoaded: 0,
    pagesBlocked: 0,
    retries: 0,
    proxyRotations: 0,
    bytes: 0,
    rules: {},
  };

  function lead(leadId) {
    const rec = byId.get(leadId);
    if (!rec) throw new Error(`Unknown lead ${leadId}`);
    return rec;
  }

  function countRule(rule) {
    if (rule) counters.rules[rule] = (counters.rules[rule] ?? 0) + 1;
  }

  return {
    maxDetails,
    counters,
    lead,

    /** A page was loaded and classified. diag = pageDiagnostic(...). */
    searchPage(leadId, diag) {
      const rec = lead(leadId);
      rec.pages.push(diag);
      rec.ms += diag.ms ?? 0;
      rec.bytes += diag.bytes ?? 0;
      rec.httpStatus = diag.httpStatus ?? null;
      counters.pagesLoaded += 1;
      counters.bytes += diag.bytes ?? 0;
      countRule(diag.rule);
      if (diag.pageClass === "blocked") counters.pagesBlocked += 1;
      // "error" pages (e.g. HTTP 404) count as a failed search.
      rec.search = diag.pageClass === "error" ? "failed" : diag.pageClass;
      rec.searchReason = diag.rule ?? null;
    },

    /** Person pages queued for a lead after a results page. */
    detailsPlanned(leadId, count) {
      lead(leadId).details.planned += count;
    },

    /** A person page was loaded. candidate is null when nothing usable was read. */
    detailPage(leadId, diag, candidate) {
      const rec = lead(leadId);
      rec.pages.push(diag);
      rec.ms += diag.ms ?? 0;
      rec.bytes += diag.bytes ?? 0;
      counters.pagesLoaded += 1;
      counters.bytes += diag.bytes ?? 0;
      countRule(diag.rule);
      if (diag.pageClass === "blocked") {
        counters.pagesBlocked += 1;
        rec.details.blocked += 1;
        rec.detailReasons.push(diag.rule);
        return;
      }
      if (candidate) {
        rec.details.done += 1;
        rec.candidates.push(candidate);
      } else {
        rec.details.failed += 1;
        rec.detailReasons.push(diag.rule ?? REASONS.noCandidates);
      }
    },

    /** A page could not be loaded after its retries (timeouts, errors). */
    pageFailed(leadId, kind, reason) {
      const rec = lead(leadId);
      if (kind === "search") {
        rec.search = "failed";
        rec.searchReason = reason;
      } else {
        rec.details.failed += 1;
        rec.detailReasons.push(reason);
      }
    },

    /** A page was never loaded on purpose (no healthy proxy, run stopping). */
    pageNotAttempted(leadId, kind, reason) {
      const rec = lead(leadId);
      if (kind === "search") {
        rec.search = "not_attempted";
        rec.searchReason = reason;
      } else {
        rec.details.notAttempted += 1;
        rec.detailReasons.push(reason);
      }
    },

    retried() {
      counters.retries += 1;
    },

    rotated() {
      counters.proxyRotations += 1;
    },

    /**
     * Final outcome per lead. `stopped` = the run ended early (all proxies
     * resting), so anything still pending was never attempted.
     */
    finalize({ stopped = false } = {}) {
      return [...byId.values()].map((rec) => ({ ...rec, ...decide(rec, { stopped, maxDetails }) }));
    },
  };
}

/** The outcome and reason for one lead record. Exported for tests. */
export function decide(rec, { stopped = false, maxDetails = 1 } = {}) {
  switch (rec.search) {
    case "pending":
      return {
        outcome: "not_attempted",
        reason: stopped ? REASONS.stoppedBeforeSearch : REASONS.noHealthyProxy,
      };
    case "not_attempted":
      return { outcome: "not_attempted", reason: rec.searchReason ?? REASONS.noHealthyProxy };
    case "blocked":
      return { outcome: "blocked", reason: rec.searchReason };
    case "no_results":
      return { outcome: "not_found", reason: null };
    case "failed":
      return { outcome: "failed", reason: rec.searchReason };
    case "unknown":
      return { outcome: "failed", reason: rec.searchReason ?? REASONS.unrecognisedPage };
    case "results":
      break;
    default:
      return { outcome: "failed", reason: REASONS.unrecognisedPage };
  }

  // Search page had people on it.
  if (rec.candidates.length > 0) return { outcome: "success", reason: null };
  if (maxDetails === 0) return { outcome: "failed", reason: REASONS.detailsDisabled };
  const d = rec.details;
  const settled = d.done + d.blocked + d.failed;
  // Person pages still waiting (or skipped on purpose) when the run ended:
  // nothing went wrong for this lead, it just was not finished.
  if (d.notAttempted > 0 || settled < d.planned) {
    return {
      outcome: "not_attempted",
      reason: stopped || d.notAttempted > 0 ? REASONS.stoppedBeforeDetails : REASONS.noHealthyProxy,
    };
  }
  if (d.blocked > 0) {
    return { outcome: "blocked", reason: rec.detailReasons.find(Boolean) ?? null };
  }
  return { outcome: "failed", reason: rec.detailReasons.find(Boolean) ?? REASONS.noCandidates };
}

/** Counts and averages only, nothing personal. */
export function summarizeRun(final, counters, extra = {}) {
  const n = final.length;
  const by = Object.fromEntries(OUTCOMES.map((o) => [o, 0]));
  const reasons = {};
  for (const r of final) {
    by[r.outcome] += 1;
    if (r.reason) reasons[r.reason] = (reasons[r.reason] ?? 0) + 1;
  }
  const attempted = n - by.not_attempted;
  const pct = (x, of) => (of ? Math.round((x / of) * 1000) / 10 : 0);
  return {
    leads: n,
    ...by,
    attempted,
    successPctOfAttempted: pct(by.success, attempted),
    pagesLoaded: counters.pagesLoaded,
    pagesBlocked: counters.pagesBlocked,
    blockedPctOfPages: pct(counters.pagesBlocked, counters.pagesLoaded),
    retries: counters.retries,
    proxyRotations: counters.proxyRotations,
    withPhones: final.filter((r) => r.candidates.some((c) => c.phones?.length)).length,
    totalMB: Math.round((counters.bytes / 1024 / 1024) * 100) / 100,
    avgKBPerPage: counters.pagesLoaded
      ? Math.round(counters.bytes / counters.pagesLoaded / 1024)
      : 0,
    rules: counters.rules,
    reasons,
    ...extra,
  };
}
