// Handler for the apify-webhook Edge Function, called by Apify when a run
// started by batch-enricher finishes. The database is passed in
// (WebhookStore), so vitest covers it (src/lib/apify-webhook.test.ts).
//
// Trust: the X-Webhook-Secret header must match APIFY_WEBHOOK_SECRET. Even
// then only the run id is taken from the body: the run's status and dataset
// are read back from Apify with our own token, so a forged call cannot inject
// results. Only queue rows still "processing" for that run are written, so a
// repeated delivery changes nothing. Nothing here writes raw_lead_cache.

import {
  apifyDatasetUrl,
  apifyRecordUrl,
  apifyRunInfoUrl,
  buildActorInput,
  type ClaimedLead,
  failAll,
  FINISHED_RUN_STATUSES,
  type LeadResult,
  mapCustomResults,
  mapStoreResults,
  scraperMode,
  webhookRunId,
} from "./lead-enrichment.ts";
import { sameSecret } from "./secret.ts";

export type WebhookStore = {
  /** Queue rows still "processing" for this run, with their lead fields. */
  rowsForRun(runId: string): Promise<ClaimedLead[]>;
  /** Writes results to rows still "processing" for this run. */
  save(runId: string, results: LeadResult[], rows: ClaimedLead[]): Promise<void>;
};

export type WebhookDeps = {
  env: (name: string) => string | undefined;
  store: WebhookStore;
  fetch: typeof fetch;
  /** Structured log line (counts only, nothing personal). */
  log?: (entry: Record<string, unknown>) => void;
};

/** A record of the run's key-value store, null when absent; throws when unreadable. */
async function readRecord(
  deps: WebhookDeps,
  auth: RequestInit,
  storeId: unknown,
  key: "ERRORS" | "NO_MATCHES",
): Promise<unknown> {
  if (typeof storeId !== "string" || !storeId) return null;
  const res = await deps.fetch(apifyRecordUrl(storeId, key), auth);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`record ${key}: HTTP ${res.status}`);
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

const MAX_BODY_BYTES = 64 * 1024;

export function createApifyWebhookHandler(deps: WebhookDeps) {
  return async (req: Request): Promise<Response> => {
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const expected = deps.env("APIFY_WEBHOOK_SECRET");
    const apifyToken = deps.env("APIFY_TOKEN");
    if (!expected || !apifyToken) return json({ error: "Webhook is not configured" }, 503);
    if (!sameSecret(req.headers.get("x-webhook-secret") ?? "", expected)) {
      return json({ error: "Invalid webhook secret" }, 401);
    }

    const raw = await req.text();
    if (raw.length > MAX_BODY_BYTES) return json({ error: "Request too large" }, 413);
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return json({ error: "Invalid JSON" }, 400);
    }
    const runId = webhookRunId(body);
    if (!runId) return json({ error: "No run id" }, 400);

    try {
      const rows = await deps.store.rowsForRun(runId);
      if (!rows.length) return json({ status: "ignored", runId });

      const auth = { headers: { Authorization: `Bearer ${apifyToken}` } };
      const runRes = await deps.fetch(apifyRunInfoUrl(runId), auth);
      if (!runRes.ok) return json({ error: `Could not read the run (HTTP ${runRes.status})` }, 502);
      const run = ((await runRes.json()) as { data?: Record<string, unknown> }).data ?? {};
      const status = typeof run.status === "string" ? run.status : "";
      // Apify retries a webhook that does not get a 2xx answer.
      if (!FINISHED_RUN_STATUSES.includes(status))
        return json({ status: "not_finished", runId }, 409);

      const ids = rows.map((r) => r.lead_id);
      let results: LeadResult[];
      if (status !== "SUCCEEDED") {
        results = failAll(ids, `Apify run ${status.toLowerCase()}`);
      } else {
        const datasetId = typeof run.defaultDatasetId === "string" ? run.defaultDatasetId : "";
        const itemsRes = await deps.fetch(apifyDatasetUrl(datasetId), auth);
        if (!itemsRes.ok) {
          return json({ error: `Could not read the results (HTTP ${itemsRes.status})` }, 502);
        }
        const items = await itemsRes.json();
        const list = Array.isArray(items) ? items : [];
        if (scraperMode(deps.env("SCRAPER_MODE")) === "store") {
          const { leads } = buildActorInput(rows);
          const searched = new Set(leads.map((l) => l.leadId));
          let records;
          try {
            records = {
              errors: await readRecord(deps, auth, run.defaultKeyValueStoreId, "ERRORS"),
              noMatches: await readRecord(deps, auth, run.defaultKeyValueStoreId, "NO_MATCHES"),
            };
          } catch {
            return json({ error: "Could not read the run records" }, 502);
          }
          const mapped = mapStoreResults(list, leads, records);
          deps.log?.({ component: "apify-webhook", runId, mode: "store", ...mapped.stats });
          results = [
            ...mapped.results,
            ...failAll(
              ids.filter((id) => !searched.has(id)),
              "Lead could not be searched",
            ),
          ];
        } else {
          results = mapCustomResults(list, ids);
        }
      }

      await deps.store.save(runId, results, rows);
      const count = (s: LeadResult["status"]) => results.filter((r) => r.status === s).length;
      return json({
        status: "saved",
        runId,
        completed: count("completed"),
        not_found: count("not_found"),
        failed: count("failed"),
      });
    } catch {
      return json({ error: "Could not save the results" }, 500);
    }
  };
}
