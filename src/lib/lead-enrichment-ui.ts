// Pure helpers for the automatic lookup UI on Raw Leads (Phase 5 of
// CLAUDE_BUILD_PLAN.md). The queue row comes from public.lead_enrichments;
// its candidates use the paste helper's person shape, so they are ranked with
// the same rankPeople.

import { rankPeople, type MatchLabel, type PastedPerson, type RankedPerson } from "./people-match";
import { smartPick, type PickPhone, type PickStatus } from "./lookup-pick";

export type EnrichmentStatus =
  | "pending"
  | "processing"
  | "completed"
  | "not_found"
  | "failed"
  | "skipped";

export type EnrichmentCandidate = PastedPerson & { emails?: string[]; addresses?: string[] };

export type EnrichmentRow = {
  raw_lead_cache_id: string;
  status: EnrichmentStatus;
  retry_count: number;
  candidates: unknown;
  last_error: string | null;
  enriched_at: string | null;
  updated_at: string | null;
} & Partial<SmartPickColumns>;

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
};

/** The lookup gives up on a lead after this many failed tries (claim RPC rule). */
export const MAX_LOOKUP_TRIES = 2;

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
      if (row.ready) return { label: "Ready: strong + active", tone: "success" };
      const status = row.smart_checked_at ? row.line_check?.status : undefined;
      if (row.best_match === "Strong" && (status === "none_active" || status === "no_mobile")) {
        return { label: "Strong, no active mobile", tone: "warning" };
      }
      const best = row.smart_checked_at ? (row.best_match ?? null) : bestMatchLabel(row, lead);
      if (best === "Strong") return { label: "Lookup: strong match", tone: "success" };
      if (best === "Possible") return { label: "Lookup: possible match", tone: "warning" };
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
  if (row.status === "not_found")
    return "The automatic lookup found nobody for this name and place.";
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
): (RankedPerson & { emails?: string[]; addresses?: string[] })[] {
  return rankPeople(candidateList(row?.candidates), lead).slice(0, limit) as (RankedPerson & {
    emails?: string[];
    addresses?: string[];
  })[];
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
  if (status === "start_failed") {
    return { tone: "error", text: "The lookup service didn't start. Try again in a minute." };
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
  forwarded: { autoLookup: number; other: number };
  outcomes: { autoLookup: Record<string, number>; other: Record<string, number> };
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
    forwarded: { autoLookup: forwarded.auto_lookup ?? 0, other: forwarded.other ?? 0 },
    outcomes: { autoLookup: counts(outcomes.auto_lookup), other: counts(outcomes.other) },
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

/** "12 (34.5%)" style share, or "0" when the total is zero. */
export function shareText(value: number, total: number): string {
  if (!total) return String(value);
  return `${value.toLocaleString()} (${((value / total) * 100).toFixed(1)}%)`;
}
