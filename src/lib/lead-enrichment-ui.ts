// Pure helpers for the automatic lookup UI on Raw Leads (Phase 5 of
// CLAUDE_BUILD_PLAN.md). The queue row comes from public.lead_enrichments;
// its candidates use the paste helper's person shape, so they are ranked with
// the same rankPeople.

import {
  onlyStrangers,
  rankPeople,
  type MatchLabel,
  type PastedPerson,
  type RankedPerson,
} from "./people-match";
import { smartPick, type PickPhone, type PickStatus } from "./lookup-pick";
import {
  ACTIVE_CHECK_FAILURE_TEXT,
  type ActiveCheckFailure,
} from "../../supabase/functions/_shared/active-line-check";

export type EnrichmentStatus =
  | "pending"
  | "processing"
  | "completed"
  | "not_found"
  | "failed"
  | "skipped";

export type EnrichmentCandidate = PastedPerson & {
  emails?: string[];
  addresses?: string[];
  /** TruePeopleSearch profile page (lookups since January 2027). */
  url?: string;
};

export type EnrichmentRow = {
  raw_lead_cache_id: string;
  status: EnrichmentStatus;
  retry_count: number;
  candidates: unknown;
  last_error: string | null;
  enriched_at: string | null;
  updated_at: string | null;
} & Partial<SmartPickColumns> &
  Partial<LookupSourceColumns>;

/** Where the results came from (lead_lookup_robust_people_book migration). */
export type LookupSourceColumns = {
  source: "apify" | "people_book" | "people_directory";
  /** People TruePeopleSearch returned; 0 = nobody, null = not searched. */
  people_found: number | null;
  next_attempt_at: string | null;
};

/** The smart pick apify-webhook stores (lead_enrichment_smart_pick migration). */
export type SmartPickColumns = {
  best_phone: string | null;
  best_match: MatchLabel | null;
  best_score: number | null;
  best_reasons: unknown;
  line_check: LineCheckSummary | null;
  smart_checked_at: string | null;
  ready: boolean | null;
};

export type LineCheckSummary = {
  status?: PickStatus;
  summary?: string;
  kind?: string | null;
  active?: boolean | null;
  carrier?: string | null;
  skipped?: string[];
  check_source?: "ipqs" | "veriphone" | "cs" | null;
  check_error?: string | null;
};

/** The lookup gives up on a lead after this many failed tries (claim RPC rule). */
export const MAX_LOOKUP_TRIES = 3;

/** CS verdict on a found number (lead_lookup_phone_verdicts). */
export type PhoneVerdict = "verified" | "blocked";

/** Why the active-line check did not run, in words, or null. */
export function checkErrorText(lineCheck: LineCheckSummary | null | undefined): string | null {
  const code = lineCheck?.check_error;
  if (!code) return null;
  return ACTIVE_CHECK_FAILURE_TEXT[code as ActiveCheckFailure] ?? "the active-line check failed";
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * How many people the search returned, and from where: "TruePeopleSearch: 3
 * people found", "TruePeopleSearch: no one found", or the People Book
 * equivalents. Null while nothing was searched.
 */
export function peopleFoundText(
  row:
    | (Pick<EnrichmentRow, "status" | "candidates"> & Partial<LookupSourceColumns>)
    | null
    | undefined,
): string | null {
  if (!row) return null;
  const where =
    row.source === "people_directory"
      ? "Saved people (found in another search, nothing spent)"
      : row.source === "people_book"
        ? "People Book (an earlier search, nothing spent)"
        : "TruePeopleSearch";
  if (row.status === "completed") {
    const n = Math.max(row.people_found ?? 0, candidateCount(row));
    return `${where}: ${plural(n, "person", "people")} found`;
  }
  if (row.status === "not_found") return `${where}: no one found for this name and place`;
  return null;
}

/** Roles that can read the queue and start a lookup (RLS and batch-enricher). */
export const LOOKUP_ROLES = ["admin", "sub_admin", "maturing"] as const;

export function canUseLookup(role: string | null | undefined): boolean {
  return !!role && (LOOKUP_ROLES as readonly string[]).includes(role);
}

/** The value a looked-up number writes to data["Phone Source"]. */
export const AUTO_LOOKUP_PHONE_SOURCE = "Automatic lookup";

export type BadgeTone = "muted" | "info" | "success" | "warning" | "danger";

const SKIP_REASONS: Record<string, string> = {
  no_name: "no name on the post",
  one_word_name: "only one name on the post",
  business_name: "looks like a business",
  initial_only: "only a last initial",
  no_location: "no city or state",
  stale: "it waited over 48 hours while automatic lookup was paused",
};

function candidateList(value: unknown): EnrichmentCandidate[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (c): c is EnrichmentCandidate =>
      !!c && typeof c === "object" && typeof (c as { name?: unknown }).name === "string",
  );
}

export function candidateCount(row: Pick<EnrichmentRow, "candidates"> | null | undefined) {
  return candidateList(row?.candidates).length;
}

/** The search returned only people with another first and last name. */
export function foundOnlyStrangers(
  row: Pick<EnrichmentRow, "candidates"> | null | undefined,
  name: string | null | undefined,
): boolean {
  return onlyStrangers(candidateList(row?.candidates), name);
}

type LeadFields = {
  name?: string | null;
  neighborhood?: string | null;
  posterCity?: string | null;
  accountArea?: string | null;
};

/** The best match label among the found people, or null when none. */
export function bestMatchLabel(
  row: Pick<EnrichmentRow, "candidates"> | null | undefined,
  lead: LeadFields,
): MatchLabel | null {
  return rankPeople(candidateList(row?.candidates), lead)[0]?.label ?? null;
}

/** A skip with a search reason (batch-enricher), not one for an already handled lead. */
function isSearchSkip(lastError: string | null | undefined): boolean {
  return !!lastError && lastError.startsWith("Not searched:");
}

/**
 * Short status for the badge, and its colour. A found person can be someone
 * else with the same name, so "found" shows the best match strength.
 */
export function enrichmentBadge(
  row:
    | (Pick<EnrichmentRow, "status" | "candidates" | "retry_count"> &
        Partial<Pick<EnrichmentRow, "last_error">> &
        Partial<SmartPickColumns>)
    | null
    | undefined,
  lead: LeadFields = {},
): { label: string; tone: BadgeTone } | null {
  if (!row) return null;
  switch (row.status) {
    case "pending":
      return { label: "Lookup queued", tone: "muted" };
    case "processing":
      return { label: "Looking up…", tone: "info" };
    case "completed": {
      if (row.ready) {
        // "active" only when the active-line check really said so.
        const checked = row.line_check?.status;
        if (checked === "verified") return { label: "Ready: strong + verified", tone: "success" };
        if (checked === "active") return { label: "Ready: strong + active", tone: "success" };
        return { label: "Ready: strong + wireless", tone: "success" };
      }
      const status = row.smart_checked_at ? row.line_check?.status : undefined;
      if (row.best_match === "Strong" && (status === "none_active" || status === "no_mobile")) {
        return { label: "Strong, no active mobile", tone: "warning" };
      }
      const best = row.smart_checked_at ? (row.best_match ?? null) : bestMatchLabel(row, lead);
      if (best === "Strong") return { label: "Lookup: strong match", tone: "success" };
      if (best === "Possible") return { label: "Lookup: possible match", tone: "warning" };
      if (foundOnlyStrangers(row, lead.name)) {
        return { label: "Lookup: wrong people", tone: "warning" };
      }
      return { label: "Lookup: weak match only", tone: "muted" };
    }
    case "not_found":
      return { label: "Lookup: no match", tone: "muted" };
    case "failed":
      return {
        label: row.retry_count >= MAX_LOOKUP_TRIES ? "Lookup failed" : "Lookup failed, will retry",
        tone: "danger",
      };
    case "skipped":
      // Without a "Not searched:" reason the lead was forwarded, closed or given a
      // phone before the lookup ran (an old error may remain), so nothing to show.
      return isSearchSkip(row.last_error) ? { label: "Not searched", tone: "warning" } : null;
    default:
      return null;
  }
}

/** One line under the badge explaining failed or skipped rows. */
export function enrichmentDetail(
  row: Pick<EnrichmentRow, "status" | "last_error"> | null | undefined,
): string | null {
  if (!row) return null;
  if (row.status === "skipped") {
    if (!isSearchSkip(row.last_error)) return "Handled before the lookup ran.";
    const code = (row.last_error ?? "").replace(/^Not searched:\s*/, "").trim();
    const reason = SKIP_REASONS[code];
    return reason ? `Not searched: ${reason}.` : "Not searched automatically.";
  }
  if (row.status === "failed") return row.last_error || "The lookup did not finish.";
  if (row.status === "pending" && row.last_error) {
    return `Waiting to try again: ${row.last_error}.`;
  }
  return null;
}

/** Whether the Look up / Retry button should be offered, and its label. */
export function lookupAction(row: Pick<EnrichmentRow, "status"> | null | undefined): {
  label: string;
  disabled: boolean;
} {
  if (!row) return { label: "Look up", disabled: false };
  if (row.status === "processing") return { label: "Looking up…", disabled: true };
  if (row.status === "pending") return { label: "Look up now", disabled: false };
  return { label: "Look up again", disabled: false };
}

/** Found people ranked against the lead, best first. */
export function rankedCandidates(
  row: Pick<EnrichmentRow, "candidates"> | null | undefined,
  lead: LeadFields,
  limit = 5,
): (RankedPerson & Pick<EnrichmentCandidate, "emails" | "addresses" | "url">)[] {
  return rankPeople(candidateList(row?.candidates), lead).slice(0, limit) as (RankedPerson &
    Pick<EnrichmentCandidate, "emails" | "addresses" | "url">)[];
}

/**
 * The numbers the dialog should try, in order, for the Strong person. When
 * the server already made the pick it is the server's number (or none); for
 * rows looked up before the smart pick existed, the same rule runs here.
 */
export function smartPickPhones(
  row:
    | (Pick<EnrichmentRow, "status" | "candidates"> & Partial<SmartPickColumns>)
    | null
    | undefined,
  lead: LeadFields,
): { person: RankedPerson; phones: PickPhone[] } | null {
  if (!row || row.status !== "completed") return null;
  const ranked = rankPeople(candidateList(row.candidates), lead);
  if (row.smart_checked_at) {
    if (row.best_match !== "Strong") return null;
    const person =
      ranked.find((p) => p.phones.some((ph) => ph.digits === row.best_phone)) ?? ranked[0];
    if (!person) return null;
    const phone = person.phones.find((ph) => ph.digits === row.best_phone);
    return { person: { ...person, label: "Strong" }, phones: phone ? [phone] : [] };
  }
  return smartPick(ranked);
}

/** What to say before a lead is closed as "Number not found". */
export type NotFoundWarning = { kind: "number"; phone: PickPhone } | { kind: "running" };

/**
 * A usable Strong number, or a lookup still running, that the operator should
 * see before closing the lead as "Number not found". Null when there is neither.
 */
export function notFoundWarning(
  row:
    | (Pick<EnrichmentRow, "status" | "candidates"> & Partial<SmartPickColumns>)
    | null
    | undefined,
  lead: LeadFields,
): NotFoundWarning | null {
  if (row?.status === "pending" || row?.status === "processing") return { kind: "running" };
  const phone = smartPickPhones(row, lead)?.phones[0];
  return phone ? { kind: "number", phone } : null;
}

/** Reasons the smart pick stored, as text. */
export function smartPickReasons(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** batch-enricher's reply as a toast. */
export function lookupReplyMessage(
  ok: boolean,
  body: unknown,
): { tone: "success" | "info" | "error"; text: string } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const status = typeof b.status === "string" ? b.status : "";
  if (ok && status === "started") {
    const n = typeof b.leads === "number" ? b.leads : 0;
    return {
      tone: "success",
      text:
        n === 1
          ? "Lookup started. Results appear in about a minute."
          : `Lookup started for ${n} leads.`,
    };
  }
  if (status === "nothing_to_do") {
    const skipped = typeof b.skipped === "number" ? b.skipped : 0;
    const running = Array.isArray(b.running) ? b.running.length : 0;
    if (skipped > 0) {
      return {
        tone: "info",
        text: "This lead can't be searched automatically. Use the manual search.",
      };
    }
    if (running > 0) return { tone: "info", text: "A lookup is already running for this lead." };
    return {
      tone: "info",
      text: "Nothing to look up: the lead needs Lead = Yes, no phone and no category.",
    };
  }
  if (status === "paused") {
    return { tone: "info", text: "Automatic lookup is paused by an admin." };
  }
  if (status === "limit_reached") {
    return { tone: "error", text: "This month's automatic lookup limit is used up." };
  }
  if (status === "not_configured") {
    return { tone: "error", text: "Automatic lookup isn't set up yet. Ask an admin." };
  }
  if (status === "account_refused") {
    return {
      tone: "error",
      text: "The lookup service refused our account (credit or login). Ask an admin to check Apify.",
    };
  }
  if (status === "start_failed") {
    return { tone: "error", text: "The lookup service didn't start. Try again in a minute." };
  }
  if (status === "deferred") {
    return {
      tone: "info",
      text: "The lookup service is busy. The lead will be looked up in about 10 minutes.",
    };
  }
  const error = typeof b.error === "string" ? b.error : "";
  return { tone: "error", text: error || "Could not start the lookup." };
}

/** Settings > Automatic lookup. Stored in shared_state 'lead_enrichment_settings'. */
export const LOOKUP_SETTINGS_KEY = "lead_enrichment_settings";

/** Lookups a month before batch-enricher stops (LEAD_ENRICHMENT_MONTHLY_LIMIT default). */
export const DEFAULT_MONTHLY_LOOKUPS = 10_000;

/** Whether automatic lookup is on. A missing or unreadable value means on. */
export function lookupAutoEnabled(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return true;
  return (value as { autoEnabled?: unknown }).autoEnabled !== false;
}

/** Start of the current UTC month, the window batch-enricher counts lookups in. */
export function utcMonthStartIso(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

/** The toast after an admin flips the switch. */
export function lookupSwitchMessage(enabled: boolean, staleSkipped: number): string {
  if (!enabled) return "Automatic lookup paused. Operators can still use Look up on one lead.";
  if (staleSkipped > 0) {
    return `Automatic lookup is on again. ${staleSkipped} lead${staleSkipped === 1 ? "" : "s"} queued over 48 hours ago ${staleSkipped === 1 ? "was" : "were"} skipped.`;
  }
  return "Automatic lookup is on again.";
}

/** The match label of the found person who has this number, or null. */
export function matchLabelForNumber(
  row: Pick<EnrichmentRow, "candidates"> | null | undefined,
  lead: LeadFields,
  digits: string,
): MatchLabel | null {
  if (!digits) return null;
  const person = rankPeople(candidateList(row?.candidates), lead).find((p) =>
    p.phones.some((phone) => phone.digits === digits),
  );
  return person?.label ?? null;
}

// ------------------------------------------------- number source (Plan A)

export type NumberSource = "auto_lookup" | "post_text" | "earlier_lead" | "manual";

const NUMBER_SOURCE_LABELS: Record<NumberSource, string> = {
  auto_lookup: "Automatic lookup",
  post_text: "Post text",
  earlier_lead: "Earlier lead",
  manual: "Found by hand",
};

export function numberSourceLabel(source: string | null | undefined): string | null {
  return source && source in NUMBER_SOURCE_LABELS
    ? NUMBER_SOURCE_LABELS[source as NumberSource]
    : null;
}

/** "Automatic lookup (Strong match)", or the plain source label, or null. */
export function numberSourceText(
  source: string | null | undefined,
  match: string | null | undefined,
): string | null {
  const label = numberSourceLabel(source);
  if (!label) return null;
  return source === "auto_lookup" && match ? `${label} (${match} match)` : label;
}

/** Forwarded Leads filter: automatic lookup, or everything else. */
export const NUMBER_SOURCE_FILTERS = ["all", "auto_lookup", "other"] as const;
export type NumberSourceFilter = (typeof NUMBER_SOURCE_FILTERS)[number];

// ---------------------------------------------- Reports card (Plan A)

export type LeadLookupReport = {
  lookups: { total: number; found: number; noMatch: number; failed: number; waiting: number };
  /** Lookups answered from the People Book (no new search). */
  fromBook: number;
  /** Lookups answered with a person saved from another search. */
  fromDirectory: number;
  forwarded: { autoLookup: number; other: number };
  outcomes: { autoLookup: Record<string, number>; other: Record<string, number> };
  /** CS outcomes of looked-up numbers by match strength (Strong, Possible, Weak, Unknown). */
  byStrength: Record<string, Record<string, number>>;
  byUser: { userId: string; name: string; autoLookup: number; other: number }[];
};

const num = (value: unknown) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
};

const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function counts(value: unknown): Record<string, number> {
  return Object.fromEntries(Object.entries(obj(value)).map(([k, v]) => [k, num(v)]));
}

/** The report_lead_lookup JSON, with every count a safe number. */
export function parseLeadLookupReport(raw: unknown): LeadLookupReport {
  const r = obj(raw);
  const lookups = counts(r.lookups);
  const forwarded = counts(r.forwarded);
  const outcomes = obj(r.outcomes);
  return {
    lookups: {
      total: Object.values(lookups).reduce((a, b) => a + b, 0),
      found: lookups.completed ?? 0,
      noMatch: lookups.not_found ?? 0,
      failed: lookups.failed ?? 0,
      waiting: (lookups.pending ?? 0) + (lookups.processing ?? 0),
    },
    fromBook: num(r.from_book),
    fromDirectory: num(r.from_directory),
    forwarded: { autoLookup: forwarded.auto_lookup ?? 0, other: forwarded.other ?? 0 },
    outcomes: { autoLookup: counts(outcomes.auto_lookup), other: counts(outcomes.other) },
    byStrength: Object.fromEntries(
      Object.entries(obj(r.by_strength)).map(([label, statuses]) => [label, counts(statuses)]),
    ),
    byUser: (Array.isArray(r.by_user) ? r.by_user : [])
      .map(obj)
      .filter((u) => typeof u.user_id === "string")
      .map((u) => ({
        userId: u.user_id as string,
        name: typeof u.name === "string" && u.name ? u.name : "Unknown",
        autoLookup: num(u.auto_lookup),
        other: num(u.other),
      })),
  };
}

/** CS outcomes that mean a good contact (interested, converted, follow-up). */
export const GOOD_OUTCOMES = [
  "cx_interested",
  "interested",
  "converted",
  "closed_won",
  "need_follow_up",
  "follow_up",
] as const;
/** CS outcomes that mean the number was wrong (same list as the number verdicts). */
export const BAD_NUMBER_OUTCOMES = [
  "wrong_number",
  "undeliver",
  "wrong_person",
  "wrong_lead",
  "service_provider_himself",
] as const;

/** Forwarded, good and bad-number counts per match strength, Strong first. */
export function strengthSummary(byStrength: LeadLookupReport["byStrength"]) {
  const order = ["Strong", "Possible", "Weak", "Unknown"];
  const sum = (s: Record<string, number>, keys: readonly string[]) =>
    keys.reduce((n, k) => n + (s[k] ?? 0), 0);
  return Object.entries(byStrength)
    .map(([label, s]) => ({
      label,
      total: Object.values(s).reduce((a, b) => a + b, 0),
      good: sum(s, GOOD_OUTCOMES),
      bad: sum(s, BAD_NUMBER_OUTCOMES),
    }))
    .filter((r) => r.total > 0)
    .sort((a, b) => {
      const ia = order.indexOf(a.label);
      const ib = order.indexOf(b.label);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
}

/** "12 (34.5%)" style share, or "0" when the total is zero. */
export function shareText(value: number, total: number): string {
  if (!total) return String(value);
  return `${value.toLocaleString()} (${((value / total) * 100).toFixed(1)}%)`;
}

// ------------------------------------------------------------ health check

export type LookupHealth = {
  finishedLastHour: number;
  failedLastHour: number;
  /** Searches that found people, and those without a single phone. */
  foundLastHour: number;
  noPhoneLastHour: number;
  /** Searches that found people in 24 hours, and those with only strangers. */
  found24h: number;
  strangers24h: number;
  /** Since when Apify refuses our account; null when all is well. */
  refusedAt: string | null;
  activeRuns: number;
  waiting: number;
  oldestWaitingAt: string | null;
  lastResultAt: string | null;
  fromBook24h: number;
  fromDirectory24h: number;
  activeChecks24h: number;
  checkErrors24h: Record<string, number>;
  autoEnabled: boolean;
};

const isoOrNull = (value: unknown) =>
  typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : null;

/** The lead_lookup_health JSON, with every field safe. */
export function parseLookupHealth(raw: unknown): LookupHealth {
  const r = obj(raw);
  return {
    finishedLastHour: num(r.finished_last_hour),
    failedLastHour: num(r.failed_last_hour),
    foundLastHour: num(r.found_last_hour),
    noPhoneLastHour: num(r.no_phone_last_hour),
    found24h: num(r.found_24h),
    strangers24h: num(r.strangers_24h),
    refusedAt: isoOrNull(r.refused_at),
    activeRuns: num(r.active_runs),
    waiting: num(r.waiting),
    oldestWaitingAt: isoOrNull(r.oldest_waiting_at),
    lastResultAt: isoOrNull(r.last_result_at),
    fromBook24h: num(r.from_book_24h),
    fromDirectory24h: num(r.from_directory_24h),
    activeChecks24h: num(r.active_checks_24h),
    checkErrors24h: counts(r.check_errors_24h),
    autoEnabled: r.auto_enabled !== false,
  };
}

/** A failure rate above this in the last hour is worth a warning (with 5+ lookups). */
export const HEALTH_FAILURE_RATE = 0.2;
/** Found people without any phone above this share (with 10+ found) is worth a warning. */
export const HEALTH_NO_PHONE_RATE = 0.6;
/** Answers with only strangers above this share (20+ found in 24 hours) are worth a warning. */
export const HEALTH_STRANGERS_RATE = 0.25;
/** No result for this long while leads wait means the lookup is stuck. */
export const HEALTH_STUCK_MINUTES = 30;

/** Plain-language problems for the admin banner; empty when all is well. */
export function lookupHealthWarnings(h: LookupHealth, now: Date): string[] {
  const out: string[] = [];
  if (h.refusedAt) {
    out.push(
      "Apify refuses new lookups: the credit is probably used up, or the token is wrong. Check Billing in Apify. Leads wait and lookups resume by themselves.",
    );
  }
  if (h.foundLastHour >= 10 && h.noPhoneLastHour / h.foundLastHour > HEALTH_NO_PHONE_RATE) {
    out.push(
      `${h.noPhoneLastHour} of ${h.foundLastHour} lookups in the last hour found people but no phone number. The search site may be hiding numbers.`,
    );
  }
  if (h.found24h >= 20 && h.strangers24h / h.found24h > HEALTH_STRANGERS_RATE) {
    const pct = Math.round((h.strangers24h / h.found24h) * 100);
    out.push(
      `${pct}% of searches in the last 24 hours returned only people with another name (${h.strangers24h} of ${h.found24h}). The lookup service is giving wrong results, and they still cost money. Consider pausing automatic lookup in Settings.`,
    );
  }
  if (h.finishedLastHour >= 5 && h.failedLastHour / h.finishedLastHour > HEALTH_FAILURE_RATE) {
    const pct = Math.round((h.failedLastHour / h.finishedLastHour) * 100);
    out.push(
      `${pct}% of automatic lookups failed in the last hour (${h.failedLastHour} of ${h.finishedLastHour}). The search site may be busy; failed leads are tried again later.`,
    );
  }
  const waitingSince = h.oldestWaitingAt ? Date.parse(h.oldestWaitingAt) : null;
  const lastResult = h.lastResultAt ? Date.parse(h.lastResultAt) : null;
  const stuckMs = HEALTH_STUCK_MINUTES * 60_000;
  if (
    !h.refusedAt &&
    h.autoEnabled &&
    h.waiting > 0 &&
    waitingSince !== null &&
    now.getTime() - waitingSince > stuckMs &&
    (lastResult === null || now.getTime() - lastResult > stuckMs)
  ) {
    out.push(
      `No automatic lookup results for over ${HEALTH_STUCK_MINUTES} minutes while ${h.waiting} lead${h.waiting === 1 ? " waits" : "s wait"}.`,
    );
  }
  // The active-line (IPQualityScore) warning is switched off for now: its free
  // plan is used up and the AI mature trial forwards Strong matches without it.
  // The Settings summary still shows how many active-line checks ran.
  return out;
}
