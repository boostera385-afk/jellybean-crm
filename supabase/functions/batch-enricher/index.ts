// Starts automatic lead lookups. Called every 2 minutes by pg_cron
// (lead-enrichment-batch) and by the Look up / Retry button. The flow and the
// rules are in ../_shared/batch-enricher.ts; this file only talks to the
// database with the service role.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { createBatchEnricherHandler } from "../_shared/batch-enricher.ts";
import type { ClaimedLead, SkippedLead } from "../_shared/lead-enrichment.ts";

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

/** Lead fields for queue rows, from raw_lead_cache.data. */
async function withLeadFields(rows: { id: string; retry_count: number }[]) {
  if (!rows.length) return [];
  const { data, error } = await need()
    .from("raw_lead_cache")
    .select("id, data")
    .in(
      "id",
      rows.map((r) => r.id),
    );
  if (error) throw error;
  const byId = new Map((data ?? []).map((r) => [r.id as string, r.data as LeadData]));
  return rows.map(
    (r): ClaimedLead => ({
      lead_id: r.id,
      full_name: field(byId.get(r.id) ?? null, "Account Name"),
      poster_city: field(byId.get(r.id) ?? null, "Poster City"),
      neighborhood: field(byId.get(r.id) ?? null, "Sub Area / Neighborhood"),
      account_area: field(byId.get(r.id) ?? null, "Account Area"),
      attempt: r.retry_count,
    }),
  );
}

Deno.serve(
  createBatchEnricherHandler({
    env: (name) => Deno.env.get(name),
    fetch: (input, init) => fetch(input, init),
    now: () => new Date(),
    store: {
      async userRoles(token) {
        const { data, error } = await need().auth.getUser(token);
        if (error || !data.user) return null;
        const roles = await need().from("user_roles").select("role").eq("user_id", data.user.id);
        if (roles.error) throw roles.error;
        return (roles.data ?? []).map((r) => String(r.role));
      },

      async claimBatch(size) {
        const { data, error } = await need().rpc("claim_leads_for_enrichment", {
          batch_size: size,
        });
        if (error) throw error;
        return ((data ?? []) as Record<string, unknown>[]).map((r) => ({
          lead_id: String(r.lead_id),
          full_name: (r.full_name as string | null) ?? null,
          poster_city: (r.poster_city as string | null) ?? null,
          neighborhood: (r.neighborhood as string | null) ?? null,
          account_area: (r.account_area as string | null) ?? null,
          attempt: Number(r.attempt ?? 0),
        }));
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

        // Not while a run for the lead is still under way.
        const claimed = await need()
          .from("lead_enrichments")
          .update({
            status: "processing",
            claimed_at: new Date().toISOString(),
            apify_run_id: null,
            last_error: null,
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
        return { claimed: await withLeadFields(rows), running, unknown };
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
        for (const lead of leads) {
          const { error } = await need()
            .from("lead_enrichments")
            .update({ status: "failed", retry_count: lead.attempt + 1, last_error: message })
            .eq("raw_lead_cache_id", lead.lead_id)
            .eq("status", "processing");
          if (error) throw error;
        }
      },
    },
  }),
);
