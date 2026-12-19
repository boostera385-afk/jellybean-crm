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
// Smart pick: right after saving, each found lead is ranked; for a Strong
// match the best mobile number is checked with IPQualityScore (inactive ones
// are skipped for the next) and stored as best_phone with its line check, so
// Lead Details opens with the number filled in and already checked. A smart
// pick failure never fails the webhook; the people found are already saved.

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
import { activeLineCheck, type ActiveCheckStore } from "./active-line-check.ts";
import { pickSummary, pickWithChecks, smartPick, type PickStatus } from "./lookup-pick.ts";
import { rankPeople, type MatchLabel, type PastedPerson } from "./people-match.ts";

/** What the smart pick stores on lead_enrichments. */
export type SmartColumns = {
  best_phone: string | null;
  best_match: MatchLabel | null;
  best_score: number | null;
  best_reasons: string[];
  line_check: {
    status: PickStatus;
    summary: string;
    kind: string | null;
    active: boolean | null;
    active_status: string | null;
    line_type: string | null;
    carrier: string | null;
    skipped: string[];
    checked: number;
  } | null;
};

export type WebhookStore = {
  /** Queue rows still "processing" for this run, with their lead fields. */
  rowsForRun(runId: string): Promise<ClaimedLead[]>;
  /** Writes results to rows still "processing" for this run. */
  save(runId: string, results: LeadResult[], rows: ClaimedLead[]): Promise<void>;
  /** Of these numbers, the ones CS marked bad (wrong number, undeliverable...). */
  badNumbers(digits: string[]): Promise<Set<string>>;
  /** The shared active-line cache (phone_active_checks). */
  checks: ActiveCheckStore;
  /** Writes the smart pick to a completed row of this run. */
  saveSmart(runId: string, leadId: string, smart: SmartColumns): Promise<void>;
};

export type WebhookDeps = {
  env: (name: string) => string | undefined;
  store: WebhookStore;
  fetch: typeof fetch;
  /** Structured log line (counts only, nothing personal). */
  log?: (entry: Record<string, unknown>) => void;
  now?: () => Date;
};

/** Ranks one lead's people, picks the number and checks it. */
export async function smartColumns(
  deps: WebhookDeps,
  result: LeadResult,
  row: ClaimedLead,
  bad: ReadonlySet<string>,
): Promise<SmartColumns> {
  const ranked = rankPeople(result.candidates as PastedPerson[], {
    name: row.full_name,
    neighborhood: row.neighborhood,
    posterCity: row.poster_city,
    accountArea: row.account_area,
  });
  const top = ranked[0];
  const base = {
    best_match: top?.label ?? null,
    best_score: top?.score ?? null,
    best_reasons: top?.reasons ?? [],
  };
  const pick = smartPick(ranked, bad);
  if (!pick) return { ...base, best_phone: null, line_check: null };
  const checkDeps = {
    apiKey: deps.env("IPQS_API_KEY"),
    monthlyLimit: deps.env("IPQS_MONTHLY_LIMIT"),
    store: deps.store.checks,
    fetch: deps.fetch,
    now: deps.now ?? (() => new Date()),
  };
  const chosen = await pickWithChecks(pick.phones, (digits) =>
    activeLineCheck(checkDeps, digits).catch(() => null),
  );
  return {
    ...base,
    best_phone: chosen.phone?.digits ?? null,
    line_check: {
      status: chosen.status,
      summary: pickSummary(chosen),
      kind: chosen.phone?.kind ?? null,
      active: chosen.check?.active ?? null,
      active_status: chosen.check?.active_status ?? null,
      line_type: chosen.check?.line_type ?? null,
      carrier: chosen.check?.carrier ?? null,
      skipped: chosen.skipped.map((p) => p.formatted),
      checked: chosen.checks.length,
    },
  };
}

/** Smart pick for every found lead of a run; the number of ready leads. */
async function smartPickRun(
  deps: WebhookDeps,
  runId: string,
  results: LeadResult[],
  rows: ClaimedLead[],
): Promise<number> {
  const found = results.filter((r) => r.status === "completed");
  if (!found.length) return 0;
  const bad = await deps.store.badNumbers([
    ...new Set(found.flatMap((r) => r.phones.map((p) => p.digits))),
  ]);
  const byId = new Map(rows.map((r) => [r.lead_id, r]));
  const picks = await Promise.all(
    found.map(async (r) => {
      const row = byId.get(r.leadId);
      if (!row) return null;
      const smart = await smartColumns(deps, r, row, bad);
      await deps.store.saveSmart(runId, r.leadId, smart);
      return smart;
    }),
  );
  return picks.filter((s) => s?.best_match === "Strong" && s.line_check?.status === "active")
    .length;
}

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
