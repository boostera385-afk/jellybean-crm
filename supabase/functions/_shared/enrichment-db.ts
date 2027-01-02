// Supabase queries shared by the batch-enricher and apify-webhook Edge
// Functions (service role): the smart pick's caches and verdicts, and the
// queue writes both of them make. Deno only; the handlers they feed are
// covered by vitest with in-memory stores.
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import type { ActiveCheck } from "./ipqs.ts";
import {
  type BookWrite,
  type ClaimedLead,
  type LeadResult,
  nextAttemptAt,
} from "./lead-enrichment.ts";
import type { DirectoryWrite } from "./people-directory.ts";
import type { NumberVerdict, SmartColumns, SmartStore } from "./smart-pick-run.ts";
import type { LineCheck } from "./veriphone.ts";

type LeadData = Record<string, unknown> | null;
const field = (data: LeadData, name: string) =>
  data && typeof data[name] === "string" ? (data[name] as string) : null;

/** Claimed-lead fields for queue rows, from raw_lead_cache.data. */
export async function withLeadFields(
  db: SupabaseClient,
  rows: { id: string; retry_count: number }[],
): Promise<ClaimedLead[]> {
  if (!rows.length) return [];
  const { data, error } = await db
    .from("raw_lead_cache")
    .select("id, data")
    .in(
      "id",
      rows.map((r) => r.id),
    );
  if (error) throw error;
  const byId = new Map((data ?? []).map((r) => [r.id as string, r.data as LeadData]));
  return rows.map((r) => {
    const d = byId.get(r.id) ?? null;
    return {
      lead_id: r.id,
      full_name: field(d, "Account Name"),
      poster_city: field(d, "Poster City"),
      neighborhood: field(d, "Sub Area / Neighborhood"),
      account_area: field(d, "Account Area"),
      attempt: r.retry_count,
    };
  });
}

/** Columns a found or not-found result writes (a new lookup clears the old pick). */
export function resultColumns(
  r: LeadResult,
  key: string | undefined,
  source: "apify" | "people_book" | "people_directory",
  now: string,
) {
  return {
    status: r.status,
    phones: r.phones,
    emails: r.emails,
    addresses: r.addresses,
    candidates: r.candidates,
    people_found: r.peopleFound,
    search_key: key ?? null,
    source,
    enriched_at: now,
    last_error: null,
    next_attempt_at: null,
    best_phone: null,
    best_match: null,
    best_score: null,
    best_reasons: [],
    line_check: null,
    smart_checked_at: null,
  };
}

/** Columns a failed try writes: one more try spent, and the wait before the next. */
export function failedColumns(attempt: number, error: string | null, now: Date) {
  const tries = attempt + 1;
  return {
    status: "failed",
    retry_count: tries,
    last_error: error,
    claimed_at: null,
    next_attempt_at: nextAttemptAt(now, tries),
  };
}

export function smartStore(db: SupabaseClient): SmartStore {
  return {
    async verdicts(digits) {
      const out = new Map<string, NumberVerdict>();
      if (!digits.length) return out;
      const { data, error } = await db.rpc("lead_lookup_number_verdicts", { p_digits: digits });
      if (error) throw error;
      for (const r of (data ?? []) as { digits: string; verdict: string }[]) {
        if (r.verdict === "verified" || r.verdict === "blocked") out.set(r.digits, r.verdict);
      }
      return out;
    },

    checks: {
      async cached(digits) {
        const { data, error } = await db
          .from("phone_active_checks")
          .select("digits, valid, active, active_status, line_type, carrier, checked_at")
          .eq("digits", digits)
          .maybeSingle();
        if (error) throw error;
        return (data as ActiveCheck | null) ?? null;
      },
      async countSince(iso) {
        const { count, error } = await db
          .from("phone_active_checks")
          .select("digits", { count: "exact", head: true })
          .gte("checked_at", iso);
        if (error) throw error;
        return count ?? 0;
      },
      async save(check) {
        const { error } = await db
          .from("phone_active_checks")
          .upsert({ ...check, checked_by: null }, { onConflict: "digits" });
        if (error) throw error;
      },
    },

    lineTypes: {
      async cached(digits) {
        const { data, error } = await db
          .from("phone_line_checks")
          .select("digits, phone_valid, phone_type, carrier, phone_region, checked_at")
          .eq("digits", digits)
          .maybeSingle();
        if (error) throw error;
        return (data as LineCheck | null) ?? null;
      },
      async countSince(iso) {
        const { count, error } = await db
          .from("phone_line_checks")
          .select("digits", { count: "exact", head: true })
          .gte("checked_at", iso);
        if (error) throw error;
        return count ?? 0;
      },
      async save(check) {
        const { error } = await db
          .from("phone_line_checks")
          .upsert({ ...check, checked_by: null }, { onConflict: "digits" });
        if (error) throw error;
      },
    },

    async saveSmart(leadId: string, smart: SmartColumns, runId: string | null) {
      let q = db
        .from("lead_enrichments")
        .update({ ...smart, smart_checked_at: new Date().toISOString() })
        .eq("raw_lead_cache_id", leadId)
        .eq("status", "completed");
      q = runId ? q.eq("apify_run_id", runId) : q.neq("source", "apify");
      const { error } = await q;
      if (error) throw error;
    },
  };
}

/** Saves the people found; a person found again is refreshed. */
export async function saveDirectory(db: SupabaseClient, entries: DirectoryWrite[]) {
  const now = new Date().toISOString();
  const { error } = await db.from("people_directory").upsert(
    entries.map((e) => ({ ...e, found_at: now, last_used_at: now })),
    { onConflict: "name_key,place_key,person_key" },
  );
  if (error) throw error;
}

/** Saves searches in the People Book (the RPC keeps hits and created_at). */
export async function saveBook(db: SupabaseClient, entries: BookWrite[]) {
  for (let i = 0; i < entries.length; i += 50) {
    const { error } = await db.rpc("people_book_save", { p_entries: entries.slice(i, i + 50) });
    if (error) throw error;
  }
}
