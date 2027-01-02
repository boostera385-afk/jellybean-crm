// Handler for the apify-webhook Edge Function, called by Apify when a run
// started by batch-enricher finishes. The database is passed in
// (WebhookStore), so vitest covers it (src/lib/apify-webhook.test.ts).
//
// Trust: the X-Webhook-Secret header must match APIFY_WEBHOOK_SECRET. Even
// then only the run id is taken from the body: the run's status and dataset
// are read back from Apify with our own token, so a forged call cannot inject
// results. Only queue rows still "processing" for that run are written, so a
// repeated delivery changes nothing. Nothing here writes raw_lead_cache.
//
// A run that timed out, failed or was aborted keeps the people it already
// found; only the leads it never answered fail (and are tried again later).
// People without a single phone are searched once more (retryPhoneless).
// Every searched lead (found or nobody found) is saved in the People Book, so
// the same name and place is answered at once next time.
//
// Smart pick (smart-pick-run.ts): right after saving, each found lead is
// ranked and, for a Strong match, its best mobile number is checked. A smart
// pick or People Book failure never fails the webhook; the people found are
// already saved.

import {
  apifyDatasetUrl,
  apifyRecordUrl,
  apifyRunInfoUrl,
  type BookWrite,
  bookWrites,
  buildActorInput,
  type ClaimedLead,
  failAll,
  FINISHED_RUN_STATUSES,
  type LeadResult,
  mapCustomResults,
  mapStoreResults,
  retryPhoneless,
  scraperMode,
  searchKey,
  webhookRunId,
} from "./lead-enrichment.ts";
import { type DirectoryWrite, directoryWrites } from "./people-directory.ts";
import { sameSecret } from "./secret.ts";
import { type SmartDeps, type SmartStore, smartPickRun } from "./smart-pick-run.ts";

export type { SmartColumns } from "./smart-pick-run.ts";

export type WebhookStore = SmartStore & {
  /** Queue rows still "processing" for this run, with their lead fields. */
  rowsForRun(runId: string): Promise<ClaimedLead[]>;
  /** Writes results to rows still "processing" for this run. */
  save(
    runId: string,
    results: LeadResult[],
    rows: ClaimedLead[],
    keys: ReadonlyMap<string, string>,
  ): Promise<void>;
  /** Saves searches in the People Book. */
  saveBook(entries: BookWrite[]): Promise<void>;
  /** Saves every person found, for other leads (people-directory.ts). */
  saveDirectory(entries: DirectoryWrite[]): Promise<void>;
};

export type WebhookDeps = Omit<SmartDeps, "store"> & { store: WebhookStore };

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

/** Thrown when Apify cannot be read; the webhook answers 502 so Apify retries. */
class ApifyReadError extends Error {}

export function createApifyWebhookHandler(deps: WebhookDeps) {
  /** Maps a run's dataset (and, in store mode, its records) to lead results. */
  async function readResults(
    run: Record<string, unknown>,
    rows: ClaimedLead[],
    auth: RequestInit,
    runId: string,
    unfinished: string | null,
  ): Promise<LeadResult[]> {
    const ids = rows.map((r) => r.lead_id);
    const datasetId = typeof run.defaultDatasetId === "string" ? run.defaultDatasetId : "";
    if (!datasetId) {
      if (unfinished) return failAll(ids, unfinished);
      throw new ApifyReadError("Could not read the results (no dataset)");
    }
    const itemsRes = await deps.fetch(apifyDatasetUrl(datasetId), auth);
    if (!itemsRes.ok)
      throw new ApifyReadError(`Could not read the results (HTTP ${itemsRes.status})`);
    const items = await itemsRes.json();
    const list = Array.isArray(items) ? items : [];
    if (scraperMode(deps.env("SCRAPER_MODE")) !== "store") {
      return mapCustomResults(list, ids, unfinished ?? undefined);
    }
    const { leads } = buildActorInput(rows);
    const searched = new Set(leads.map((l) => l.leadId));
    let records;
    try {
      records = {
        errors: await readRecord(deps, auth, run.defaultKeyValueStoreId, "ERRORS"),
        noMatches: await readRecord(deps, auth, run.defaultKeyValueStoreId, "NO_MATCHES"),
      };
    } catch {
      throw new ApifyReadError("Could not read the run records");
    }
    const mapped = mapStoreResults(list, leads, records, unfinished);
    deps.log?.({
      component: "apify-webhook",
      runId,
      mode: "store",
      unfinished: !!unfinished,
      ...mapped.stats,
    });
    return [
      ...mapped.results,
      ...failAll(
        ids.filter((id) => !searched.has(id)),
        "Lead could not be searched",
      ),
    ];
  }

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
      const unfinished = status === "SUCCEEDED" ? null : `Apify run ${status.toLowerCase()}`;
      let results: LeadResult[];
      try {
        results = await readResults(run, rows, auth, runId, unfinished);
      } catch (e) {
        if (!(e instanceof ApifyReadError)) throw e;
        // A finished run whose results cannot be read: retry the webhook,
        // unless the run itself did not succeed (then nothing more will come).
        if (!unfinished) return json({ error: e.message }, 502);
        results = failAll(ids, unfinished);
      }

      results = retryPhoneless(results, rows);

      const keys = new Map(buildActorInput(rows).leads.map((l) => [l.leadId, searchKey(l)]));
      await deps.store.save(runId, results, rows, keys);

      try {
        const entries = bookWrites(results, keys, runId);
        if (entries.length) await deps.store.saveBook(entries);
      } catch {
        deps.log?.({ component: "apify-webhook", runId, peopleBook: "failed" });
      }

      try {
        const people = directoryWrites(results, keys, runId);
        if (people.length) await deps.store.saveDirectory(people);
      } catch {
        deps.log?.({ component: "apify-webhook", runId, peopleDirectory: "failed" });
      }

      let ready = 0;
      try {
        ready = await smartPickRun(deps, runId, results, rows);
      } catch {
        deps.log?.({ component: "apify-webhook", runId, smartPick: "failed" });
      }
      const count = (s: LeadResult["status"]) => results.filter((r) => r.status === s).length;
      return json({
        status: "saved",
        runId,
        completed: count("completed"),
        not_found: count("not_found"),
        failed: count("failed"),
        ready,
      });
    } catch {
      return json({ error: "Could not save the results" }, 500);
    }
  };
}
