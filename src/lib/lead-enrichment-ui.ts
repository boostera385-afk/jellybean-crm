// Pure helpers for the automatic lookup UI on Raw Leads (Phase 5 of
// CLAUDE_BUILD_PLAN.md). The queue row comes from public.lead_enrichments;
// its candidates use the paste helper's person shape, so they are ranked with
// the same rankPeople.

import { rankPeople, type MatchLabel, type PastedPerson, type RankedPerson } from "./people-match";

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

/**
 * Short status for the badge, and its colour. A found person can be someone
 * else with the same name, so "found" shows the best match strength.
 */
export function enrichmentBadge(
  row: Pick<EnrichmentRow, "status" | "candidates" | "retry_count"> | null | undefined,
  lead: LeadFields = {},
): { label: string; tone: BadgeTone } | null {
  if (!row) return null;
  switch (row.status) {
    case "pending":
      return { label: "Lookup queued", tone: "muted" };
    case "processing":
      return { label: "Looking up…", tone: "info" };
    case "completed": {
      const best = bestMatchLabel(row, lead);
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
      return { label: "Not searched", tone: "warning" };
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
