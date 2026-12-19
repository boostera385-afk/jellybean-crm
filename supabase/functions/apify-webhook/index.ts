// Receives Apify's "run finished" webhook for lead lookups and saves the
// results in public.lead_enrichments. The flow and the trust rules are in
// ../_shared/apify-webhook.ts; this file only talks to the database with the
// service role.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { createApifyWebhookHandler } from "../_shared/apify-webhook.ts";
import type { ClaimedLead } from "../_shared/lead-enrichment.ts";
import type { ActiveCheck } from "../_shared/ipqs.ts";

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

type LeadData = Record<string, unknown> | null;
const field = (data: LeadData, name: string) =>
  data && typeof data[name] === "string" ? (data[name] as string) : null;

Deno.serve(
  createApifyWebhookHandler({
    env: (name) => Deno.env.get(name),
    fetch: (input, init) => fetch(input, init),
    log: (entry) => console.log(JSON.stringify(entry)),
    store: {
      async rowsForRun(runId) {
        const queue = await need()
          .from("lead_enrichments")
          .select("raw_lead_cache_id, retry_count")
          .eq("apify_run_id", runId)
          .eq("status", "processing");
        if (queue.error) throw queue.error;
        const rows = queue.data ?? [];
        if (!rows.length) return [];
        const leads = await need()
          .from("raw_lead_cache")
          .select("id, data")
          .in(
            "id",
            rows.map((r) => r.raw_lead_cache_id),
          );
        if (leads.error) throw leads.error;
        const byId = new Map((leads.data ?? []).map((r) => [r.id as string, r.data as LeadData]));
        return rows.map((r): ClaimedLead => {
          const data = byId.get(r.raw_lead_cache_id as string) ?? null;
          return {
            lead_id: String(r.raw_lead_cache_id),
            full_name: field(data, "Account Name"),
            poster_city: field(data, "Poster City"),
            neighborhood: field(data, "Sub Area / Neighborhood"),
            account_area: field(data, "Account Area"),
            attempt: Number(r.retry_count ?? 0),
          };
        });
      },

      async save(runId, results, rows) {
        const now = new Date().toISOString();
        const attempt = new Map(rows.map((r) => [r.lead_id, r.attempt]));
        for (const r of results) {
          const update =
            r.status === "failed"
              ? {
                  status: "failed",
                  retry_count: (attempt.get(r.leadId) ?? 0) + 1,
                  last_error: r.error,
                }
              : {
                  status: r.status,
                  phones: r.phones,
                  emails: r.emails,
                  addresses: r.addresses,
                  candidates: r.candidates,
                  enriched_at: now,
                  last_error: null,
                  // A new lookup replaces the previous smart pick.
                  best_phone: null,
                  best_match: null,
                  best_score: null,
                  best_reasons: [],
                  line_check: null,
                  smart_checked_at: null,
                };
          const { error } = await need()
            .from("lead_enrichments")
            .update(update)
            .eq("raw_lead_cache_id", r.leadId)
            .eq("apify_run_id", runId)
            .eq("status", "processing");
          if (error) throw error;
        }
      },

      async badNumbers(digits) {
        if (!digits.length) return new Set();
        const { data, error } = await need().rpc("lead_lookup_bad_numbers", { p_digits: digits });
        if (error) throw error;
        return new Set(((data ?? []) as unknown[]).map((d) => String(d)));
      },

      checks: {
        async cached(digits) {
          const { data, error } = await need()
            .from("phone_active_checks")
            .select("digits, valid, active, active_status, line_type, carrier, checked_at")
            .eq("digits", digits)
            .maybeSingle();
          if (error) throw error;
          return (data as ActiveCheck | null) ?? null;
        },
        async countSince(iso) {
          const { count, error } = await need()
            .from("phone_active_checks")
            .select("digits", { count: "exact", head: true })
            .gte("checked_at", iso);
          if (error) throw error;
          return count ?? 0;
        },
        async save(check) {
          const { error } = await need()
            .from("phone_active_checks")
            .upsert({ ...check, checked_by: null }, { onConflict: "digits" });
          if (error) throw error;
        },
      },

      async saveSmart(runId, leadId, smart) {
        const { error } = await need()
          .from("lead_enrichments")
          .update({ ...smart, smart_checked_at: new Date().toISOString() })
          .eq("raw_lead_cache_id", leadId)
          .eq("apify_run_id", runId)
          .eq("status", "completed");
        if (error) throw error;
      },
    },
  }),
);
