// Receives Apify's "run finished" webhook for lead lookups and saves the
// results in public.lead_enrichments and the People Book. The flow and the
// trust rules are in ../_shared/apify-webhook.ts; this file only talks to the
// database with the service role.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { createApifyWebhookHandler } from "../_shared/apify-webhook.ts";
import {
  failedColumns,
  resultColumns,
  saveBook,
  saveDirectory,
  smartStore,
  withLeadFields,
} from "../_shared/enrichment-db.ts";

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

const smart = db ? smartStore(db) : null;
function needSmart() {
  if (!smart) throw new Error("Backend configuration unavailable");
  return smart;
}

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
        return withLeadFields(
          need(),
          (queue.data ?? []).map((r) => ({
            id: String(r.raw_lead_cache_id),
            retry_count: Number(r.retry_count ?? 0),
          })),
        );
      },

      async save(runId, results, rows, keys) {
        const now = new Date();
        const nowIso = now.toISOString();
        const attempt = new Map(rows.map((r) => [r.lead_id, r.attempt]));
        for (const r of results) {
          const update =
            r.status === "failed"
              ? failedColumns(attempt.get(r.leadId) ?? 0, r.error, now)
              : resultColumns(r, keys.get(r.leadId), "apify", nowIso);
          const { error } = await need()
            .from("lead_enrichments")
            .update(update)
            .eq("raw_lead_cache_id", r.leadId)
            .eq("apify_run_id", runId)
            .eq("status", "processing");
          if (error) throw error;
        }
      },

      async saveBook(entries) {
        await saveBook(need(), entries);
      },

      async saveDirectory(entries) {
        await saveDirectory(need(), entries);
      },

      verdicts: (digits) => needSmart().verdicts(digits),
      get checks() {
        return needSmart().checks;
      },
      get lineTypes() {
        return needSmart().lineTypes;
      },
      saveSmart: (leadId, value, runId) => needSmart().saveSmart(leadId, value, runId),
    },
  }),
);
