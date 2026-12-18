// Handler for the batch-enricher Edge Function. The database is passed in
// (EnricherStore), so vitest covers the whole flow
// (src/lib/batch-enricher.test.ts); index.ts supplies the Supabase queries.
//
// Two callers:
// - pg_cron (lead-enrichment-batch): "Authorization: Bearer
//   <LEAD_ENRICHMENT_KEY>", empty body. Claims up to 20 queued leads.
// - a signed-in admin, sub_admin or maturing user (Look up / Retry):
//   "Authorization: Bearer <user JWT>", body { leadIds: string[] } (1-50).
//
// One Apify run is started per call, with a webhook back to apify-webhook.
// Nothing is claimed when Apify is not set up or the month's limit is used,
// so no retry is spent.

import {
  ALLOWED_ROLES,
  actorRunInput,
  apifyRunUrl,
  batchSize,
  buildActorInput,
  type ClaimedLead,
  isActorId,
  MAX_MANUAL_LEADS,
  monthlyLimit,
  monthStart,
  scraperMode,
  type SkippedLead,
  staleBefore,
  storeMaxChargeUsd,
  storeMaxResults,
} from "./lead-enrichment.ts";
import { sameSecret } from "./secret.ts";

export type EnricherStore = {
  /** The user's roles for a JWT, or null when the session is not valid. */
  userRoles(token: string): Promise<string[] | null>;
  claimBatch(size: number): Promise<ClaimedLead[]>;
  /** Claims the given leads unless a run for them started after staleBefore. */
  claimByIds(
    ids: string[],
    staleBefore: string,
  ): Promise<{ claimed: ClaimedLead[]; running: string[]; unknown: string[] }>;
  /** The admin switch in Settings: false when automatic lookup is paused. */
  autoEnabled(): Promise<boolean>;
  /** Queue rows claimed since the given time (this month's lookups). */
  claimedSince(iso: string): Promise<number>;
  skip(items: SkippedLead[]): Promise<void>;
  started(leadIds: string[], runId: string): Promise<void>;
  failed(leads: ClaimedLead[], error: string): Promise<void>;
};

export type EnricherDeps = {
  env: (name: string) => string | undefined;
  store: EnricherStore;
  fetch: typeof fetch;
  now: () => Date;
};

export const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY_BYTES = 8 * 1024;

/** The lead ids of a manual request, or an error message. */
export function parseLeadIds(body: unknown): string[] | string {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "Invalid request";
  const ids = (body as Record<string, unknown>).leadIds;
  if (!Array.isArray(ids) || ids.length === 0) return "leadIds must be a non-empty list";
  if (ids.length > MAX_MANUAL_LEADS) return `At most ${MAX_MANUAL_LEADS} leads at a time`;
  if (!ids.every((id) => typeof id === "string" && UUID.test(id))) return "Invalid lead id";
  return [...new Set((ids as string[]).map((id) => id.toLowerCase()))];
}

export function createBatchEnricherHandler(deps: EnricherDeps) {
  return async (req: Request): Promise<Response> => {
    if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const token = (req.headers.get("authorization") ?? "").match(/^Bearer\s+(.+)$/i)?.[1];
    if (!token) return json({ error: "Sign in required" }, 401);

    const cronKey = deps.env("LEAD_ENRICHMENT_KEY");
    const fromCron = !!cronKey && sameSecret(token, cronKey);

    let manualIds: string[] | null = null;
    if (!fromCron) {
      let roles: string[] | null;
      try {
        roles = await deps.store.userRoles(token);
      } catch {
        return json({ error: "Could not verify permissions" }, 503);
      }
      if (!roles) return json({ error: "Invalid or expired session" }, 401);
      if (!roles.some((r) => (ALLOWED_ROLES as readonly string[]).includes(r))) {
        return json({ error: "Lead lookup access required" }, 403);
      }
      const raw = await req.text();
      if (raw.length > MAX_BODY_BYTES) return json({ error: "Request too large" }, 413);
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        return json({ error: "Invalid JSON" }, 400);
      }
      const ids = parseLeadIds(body);
      if (typeof ids === "string") return json({ error: ids }, 400);
      manualIds = ids;
    }

    const supabaseUrl = deps.env("SUPABASE_URL");
    const apifyToken = deps.env("APIFY_TOKEN");
    const actorId = deps.env("APIFY_ACTOR_ID");
    const webhookSecret = deps.env("APIFY_WEBHOOK_SECRET");
    if (!supabaseUrl || !apifyToken || !isActorId(actorId) || !webhookSecret) {
      return json({ status: "not_configured" });
    }

    // The admin switch stops the cron only; a manual Look up still runs.
    // If the setting cannot be read, the cron pauses rather than spend.
    if (fromCron) {
      let enabled: boolean;
      try {
        enabled = await deps.store.autoEnabled();
      } catch {
        return json({ error: "Could not read the lookup settings" }, 503);
      }
      if (!enabled) return json({ status: "paused" });
    }

    const now = deps.now();
    try {
      const used = await deps.store.claimedSince(monthStart(now));
      const limit = monthlyLimit(deps.env("LEAD_ENRICHMENT_MONTHLY_LIMIT"));
      const left = limit - used;
      if (left <= 0) return json({ status: "limit_reached", used, limit });
      if (manualIds && manualIds.length > left) {
        return json({ status: "limit_reached", used, limit });
      }

      let claimed: ClaimedLead[];
      let running: string[] = [];
      let unknown: string[] = [];
      if (manualIds) {
        ({ claimed, running, unknown } = await deps.store.claimByIds(manualIds, staleBefore(now)));
      } else {
        claimed = await deps.store.claimBatch(
          Math.min(batchSize(deps.env("ENRICHMENT_BATCH_SIZE")), left),
        );
      }

      const { leads, skipped } = buildActorInput(claimed);
      if (skipped.length) await deps.store.skip(skipped);
      const summary = { skipped: skipped.length, running, unknown };
      if (!leads.length) return json({ status: "nothing_to_do", leads: 0, ...summary });

      const mode = scraperMode(deps.env("SCRAPER_MODE"));
      const searched = new Set(leads.map((l) => l.leadId));
      const searchedRows = claimed.filter((row) => searched.has(row.lead_id));
      let runId: string | null = null;
      let startError = "";
      try {
        const res = await deps.fetch(
          apifyRunUrl({
            actorId,
            supabaseUrl,
            webhookSecret,
            mode,
            maxChargeUsd: storeMaxChargeUsd(deps.env("APIFY_MAX_CHARGE_USD")),
          }),
          {
            method: "POST",
            headers: { Authorization: `Bearer ${apifyToken}`, "Content-Type": "application/json" },
            body: JSON.stringify(
              actorRunInput(mode, leads, {
                maxResults: storeMaxResults(deps.env("ENRICHMENT_MAX_RESULTS")),
              }),
            ),
          },
        );
        const data = res.ok ? ((await res.json()) as { data?: { id?: unknown } }) : null;
        if (typeof data?.data?.id === "string") runId = data.data.id;
        else startError = `Apify did not start the run (HTTP ${res.status})`;
      } catch {
        startError = "Could not reach Apify";
      }

      if (!runId) {
        await deps.store.failed(searchedRows, startError);
        return json({ status: "start_failed", error: startError, ...summary }, 502);
      }
      await deps.store.started([...searched], runId);
      return json({ status: "started", runId, mode, leads: leads.length, ...summary });
    } catch {
      return json({ error: "Lead lookup failed" }, 503);
    }
  };
}
