// Starts automatic lead lookups. Called every 2 minutes by pg_cron
// (lead-enrichment-batch) and by the Look up / Retry button. The flow and the
// rules are in ../_shared/batch-enricher.ts; this file only talks to the
// database with the service role.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { createBatchEnricherHandler } from "../_shared/batch-enricher.ts";
import {
  failedColumns,
  resultColumns,
  smartStore,
  withLeadFields,
} from "../_shared/enrichment-db.ts";
import {
  busyRetryAt,
  type BookEntry,
  NO_PHONE_ERROR,
  type SkippedLead,
} from "../_shared/lead-enrichment.ts";
import type { DirectoryEntry } from "../_shared/people-directory.ts";

const url = Deno.env.get("SUPABASE_URL");
const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const db =
  url && key
    ? createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
    : null;

function need() {
  if (!db) throw new Error("Backend configuration unavailable");
  return db;
}

const claimedRows = (data: unknown) =>
  ((data ?? []) as Record<string, unknown>[]).map((r) => ({
    lead_id: String(r.lead_id),
    full_name: (r.full_name as string | null) ?? null,
    poster_city: (r.poster_city as string | null) ?? null,
    neighborhood: (r.neighborhood as string | null) ?? null,
    account_area: (r.account_area as string | null) ?? null,
    attempt: Number(r.attempt ?? 0),
  }));

const ACCOUNT_KEY = "lead_lookup_account";

const smart = db ? smartStore(db) : null;

Deno.serve(
  createBatchEnricherHandler({
    env: (name) => Deno.env.get(name),
    fetch: (input, init) => fetch(input, init),
    now: () => new Date(),
    log: (entry) => console.log(JSON.stringify(entry)),
    store: {
      async userRoles(token) {
        const { data, error } = await need().auth.getUser(token);
        if (error || !data.user) return null;
        const roles = await need().from("user_roles").select("role").eq("user_id", data.user.id);
        if (roles.error) throw roles.error;
        return (roles.data ?? []).map((r) => String(r.role));
      },

      async runState(staleBefore, windowStart) {
        const [running, ended] = await Promise.all([
          need()
            .from("lead_enrichments")
            .select("apify_run_id")
            .eq("status", "processing")
            .gte("claimed_at", staleBefore),
          need()
            .from("lead_enrichments")
            .select("status, last_error")
            .in("status", ["completed", "not_found", "failed"])
            .eq("source", "apify")
            .gte("updated_at", windowStart),
        ]);
        if (running.error) throw running.error;
        if (ended.error) throw ended.error;
        const results = ended.data ?? [];
        return {
          active: new Set((running.data ?? []).map((r) => r.apify_run_id ?? "")).size,
          finished: results.length,
          failed: results.filter(
            // People without a phone is an answer, not a failing site.
            (r) => r.status === "failed" && r.last_error !== NO_PHONE_ERROR,
          ).length,
        };
      },
      async claimBatch(size, maxRuns) {
        const { data, error } = await need().rpc("claim_leads_for_enrichment", {
          batch_size: size,
          max_runs: maxRuns,
        });
        if (error) throw error;
        return claimedRows(data);
      },

      async claimMissed(size, maxRuns) {
        const { data, error } = await need().rpc("claim_missed_leads_for_enrichment", {
          batch_size: size,
          max_runs: maxRuns,
        });
        if (error) throw error;
        return claimedRows(data);
      },

      async accountRefused() {
        const { data, error } = await need()
          .from("shared_state")
          .select("value")
          .eq("key", ACCOUNT_KEY)
          .maybeSingle();
        if (error) throw error;
        return !!(data?.value as { refusedAt?: unknown } | null)?.refusedAt;
      },

      async setAccountRefused(reason) {
        const at = new Date().toISOString();
        const { error } = await need()
          .from("shared_state")
          .upsert(
            {
              key: ACCOUNT_KEY,
              value: reason ? { refusedAt: at, reason } : {},
              updated_at: at,
            },
            { onConflict: "key" },
          );
        if (error) throw error;
      },

      async claimByIds(ids, staleBefore) {
        const found = await need().from("raw_lead_cache").select("id").in("id", ids);
        if (found.error) throw found.error;
        const known = (found.data ?? []).map((r) => String(r.id));
        const unknown = ids.filter((id) => !known.includes(id));
        if (!known.length) return { claimed: [], running: [], unknown };

        const queued = await need()
          .from("lead_enrichments")
          .upsert(
            known.map((id) => ({ raw_lead_cache_id: id })),
            { onConflict: "raw_lead_cache_id", ignoreDuplicates: true },
          );
        if (queued.error) throw queued.error;

        // Not while a run for the lead is still under way. A manual Look up
        // starts over: the tries and the wait are reset.
        const claimed = await need()
          .from("lead_enrichments")
          .update({
            status: "processing",
            claimed_at: new Date().toISOString(),
            apify_run_id: null,
            last_error: null,
            next_attempt_at: null,
            retry_count: 0,
          })
          .in("raw_lead_cache_id", known)
          .or(`status.neq.processing,claimed_at.is.null,claimed_at.lt."${staleBefore}"`)
          .select("raw_lead_cache_id, retry_count");
        if (claimed.error) throw claimed.error;
        const rows = (claimed.data ?? []).map((r) => ({
          id: String(r.raw_lead_cache_id),
          retry_count: Number(r.retry_count ?? 0),
        }));
        const running = known.filter((id) => !rows.some((r) => r.id === id));
        return { claimed: await withLeadFields(need(), rows), running, unknown };
      },

      async autoEnabled() {
        const { data, error } = await need()
          .from("shared_state")
          .select("value")
          .eq("key", "lead_enrichment_settings")
          .maybeSingle();
        if (error) throw error;
        // No row yet: on by default.
        const value = (data?.value ?? {}) as { autoEnabled?: unknown };
        return value.autoEnabled !== false;
      },

      async claimedSince(iso) {
        const { count, error } = await need()
          .from("lead_enrichments")
          .select("raw_lead_cache_id", { count: "exact", head: true })
          .gte("claimed_at", iso);
        if (error) throw error;
        return count ?? 0;
      },

      async skip(items: SkippedLead[]) {
        const byReason = new Map<string, string[]>();
        for (const it of items)
          byReason.set(it.reason, [...(byReason.get(it.reason) ?? []), it.leadId]);
        for (const [reason, ids] of byReason) {
          const { error } = await need()
            .from("lead_enrichments")
            .update({ status: "skipped", last_error: `Not searched: ${reason}`, claimed_at: null })
            .in("raw_lead_cache_id", ids)
            .eq("status", "processing");
          if (error) throw error;
        }
      },

      async started(leadIds, runId) {
        const { error } = await need()
          .from("lead_enrichments")
          .update({ apify_run_id: runId })
          .in("raw_lead_cache_id", leadIds)
          .eq("status", "processing");
        if (error) throw error;
      },

      async failed(leads, message) {
        const now = new Date();
        for (const lead of leads) {
          const { error } = await need()
            .from("lead_enrichments")
            .update(failedColumns(lead.attempt, message, now))
            .eq("raw_lead_cache_id", lead.lead_id)
            .eq("status", "processing");
          if (error) throw error;
        }
      },

      async deferred(leads, message) {
        if (!leads.length) return;
        const { error } = await need()
          .from("lead_enrichments")
          .update({
            status: "pending",
            claimed_at: null,
            last_error: message,
            next_attempt_at: busyRetryAt(new Date()),
          })
          .in(
            "raw_lead_cache_id",
            leads.map((l) => l.lead_id),
          )
          .eq("status", "processing");
        if (error) throw error;
      },

      async bookFind(keys) {
        if (!keys.length) return [];
        const { data, error } = await need()
          .from("people_book")
          .select("search_key, people, people_count, searched_at")
          .in("search_key", keys);
        if (error) throw error;
        return (data ?? []) as BookEntry[];
      },

      async bookUsed(keys) {
        if (!keys.length) return;
        const { error } = await need().rpc("people_book_touch", { p_keys: keys });
        if (error) throw error;
      },

      async saveFromBook(results, keys, source) {
        const now = new Date().toISOString();
        for (const r of results) {
          const { error } = await need()
            .from("lead_enrichments")
            .update({
              ...resultColumns(r, keys.get(r.leadId), source, now),
              apify_run_id: null,
            })
            .eq("raw_lead_cache_id", r.leadId)
            .eq("status", "processing")
            .is("apify_run_id", null);
          if (error) throw error;
        }
      },

      async directoryFind(keys) {
        // Every name with every place; the rules keep the exact pairs.
        const { data, error } = await need()
          .from("people_directory")
          .select("name_key, place_key, person_key, person, found_at")
          .in("name_key", [...new Set(keys.map((k) => k.name_key))])
          .in("place_key", [...new Set(keys.map((k) => k.place_key))]);
        if (error) throw error;
        return (data ?? []) as DirectoryEntry[];
      },

      async directoryUsed(keys) {
        const now = new Date().toISOString();
        for (const k of keys) {
          const { error } = await need()
            .from("people_directory")
            .update({ last_used_at: now })
            .eq("name_key", k.name_key)
            .eq("place_key", k.place_key);
          if (error) throw error;
        }
      },

      get smart() {
        if (!smart) throw new Error("Backend configuration unavailable");
        return smart;
      },
    },
  }),
);
