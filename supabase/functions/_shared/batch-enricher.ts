// Handler for the batch-enricher Edge Function. The database is passed in
// (EnricherStore), so vitest covers the whole flow
// (src/lib/batch-enricher.test.ts); index.ts supplies the Supabase queries.
//
// Two callers:
// - pg_cron (lead-enrichment-batch): "Authorization: Bearer
//   <LEAD_ENRICHMENT_KEY>", empty body. Fills the free places up to
//   ENRICHMENT_MAX_RUNS runs, ENRICHMENT_BATCH_SIZE leads in each. While many
//   lookups fail it keeps to SLOW_MAX_RUNS runs and loads fewer pages at once.
// - a signed-in admin, sub_admin or maturing user (Look up / Retry):
//   "Authorization: Bearer <user JWT>", body { leadIds: string[] } (1-50).
//
// Cron leads whose search is in the People Book (same name and place, recent)
// are answered from it at once: no Apify run, no cost. A manual Look up always
// searches again. Next, a person we saved from somebody else's search answers the
// lead when they are the one Strong match (people-directory.ts). The rest are
// searched in Apify runs started together, each with a webhook back to
// apify-webhook. Nothing is claimed when Apify is not set up
// or the month's limit is used. A run that cannot start because Apify is busy
// (402, 429, 5xx, no answer) puts the leads back in the queue for 10 minutes
// without spending a try.
//
// When Apify refuses the account (no credit, bad token), that is remembered:
// admins see a warning, and each cron call tests with one lead only. The first
// run that starts clears it, so lookups resume by themselves. Leads the team
// closed during such a stop are searched once when the queue is empty.

import {
  ALLOWED_ROLES,
  type ActorLead,
  apifyErrorType,
  actorRunInput,
  apifyRunUrl,
  batchSize,
  bookEntryStrangers,
  type BookEntry,
  bookEntryUsable,
  bookResult,
  buildActorInput,
  type ClaimedLead,
  dailyLimit,
  dayStart,
  FAST_PAGES,
  isAccountRefusal,
  isActorId,
  isBusyStart,
  type LeadResult,
  MAX_MANUAL_LEADS,
  maxRuns,
  monthlyLimit,
  monthStart,
  type RunState,
  scraperMode,
  searchKey,
  shouldSlowDown,
  type SkippedLead,
  SLOW_MAX_RUNS,
  SLOW_PAGES,
  slowWindowStart,
  staleBefore,
  storeMaxChargeUsd,
  storeMaxResults,
} from "./lead-enrichment.ts";
import {
  type DirectoryEntry,
  type DirectoryKey,
  directoryKey,
  directoryPeople,
  directoryResult,
} from "./people-directory.ts";
import { sameSecret } from "./secret.ts";
import { type SmartStore, smartPickRun } from "./smart-pick-run.ts";

export type EnricherStore = {
  /** The user's roles for a JWT, or null when the session is not valid. */
  userRoles(token: string): Promise<string[] | null>;
  /** Claims up to `size` due leads; none while `maxRuns` runs are under way. */
  claimBatch(size: number, maxRuns: number): Promise<ClaimedLead[]>;
  /** Claims leads closed as "not found" while Apify refused us; each only once. */
  claimMissed(size: number, maxRuns: number): Promise<ClaimedLead[]>;
  /** True while Apify refuses our account (no credit, bad token). */
  accountRefused(): Promise<boolean>;
  /** Remembers a refusal (the reason), or clears it (null). */
  setAccountRefused(reason: string | null): Promise<void>;
  /** Runs under way (claimed after staleBefore) and recent results (since windowStart). */
  runState(staleBefore: string, windowStart: string): Promise<RunState>;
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
  /** The run failed to start: spends a try and waits (back-off). */
  failed(leads: ClaimedLead[], error: string): Promise<void>;
  /** The service was busy: back to the queue for a while, no try spent. */
  deferred(leads: ClaimedLead[], error: string): Promise<void>;
  /** People Book rows for these search keys. */
  bookFind(keys: string[]): Promise<BookEntry[]>;
  /** Counts a book answer for these keys. */
  bookUsed(keys: string[]): Promise<void>;
  /** Saved people with these names and places. */
  directoryFind(keys: DirectoryKey[]): Promise<DirectoryEntry[]>;
  /** Marks saved people as used, so the yearly clean-up keeps them. */
  directoryUsed(keys: DirectoryKey[]): Promise<void>;
  /** Writes unpaid answers to rows still "processing" without a run. */
  saveFromBook(
    results: LeadResult[],
    keys: ReadonlyMap<string, string>,
    source: "people_book" | "people_directory",
  ): Promise<void>;
  /** For the smart pick of book answers. */
  smart: SmartStore;
};

export type EnricherDeps = {
  env: (name: string) => string | undefined;
  store: EnricherStore;
  fetch: typeof fetch;
  now: () => Date;
  log?: (entry: Record<string, unknown>) => void;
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

const chunks = <T>(items: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
    items.slice(i * size, (i + 1) * size),
  );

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
  /**
   * Answers leads from the People Book and runs their smart pick. Returns the
   * ids answered. Any failure here only means the leads are searched instead.
   */
  async function answerFromBook(
    claimed: ClaimedLead[],
    keyByLead: Map<string, string>,
  ): Promise<Set<string>> {
    const now = deps.now();
    let entries: BookEntry[];
    try {
      entries = await deps.store.bookFind([...new Set(keyByLead.values())]);
    } catch {
      deps.log?.({ component: "batch-enricher", peopleBook: "read_failed" });
      return new Set();
    }
    const usable = new Map(
      entries
        .filter((e) => bookEntryUsable(e, now) && !bookEntryStrangers(e))
        .map((e) => [e.search_key, e]),
    );
    const results: LeadResult[] = [];
    for (const [leadId, key] of keyByLead) {
      const entry = usable.get(key);
      if (entry) results.push(bookResult(leadId, entry));
    }
    if (!results.length) return new Set();
    try {
      await deps.store.saveFromBook(results, keyByLead, "people_book");
    } catch {
      deps.log?.({ component: "batch-enricher", peopleBook: "save_failed" });
      return new Set();
    }
    try {
      await deps.store.bookUsed([...new Set(results.map((r) => keyByLead.get(r.leadId)!))]);
    } catch {
      // Only the hit counter.
    }
    try {
      await smartPickRun({ ...deps, store: deps.store.smart }, null, results, claimed);
    } catch {
      deps.log?.({ component: "batch-enricher", smartPick: "failed" });
    }
    return new Set(results.map((r) => r.leadId));
  }

  /**
   * Answers leads with a person saved from another search, and runs their smart
   * pick. Any failure here only means the leads are searched instead.
   */
  async function answerFromDirectory(
    claimed: ClaimedLead[],
    leads: ActorLead[],
    keyByLead: Map<string, string>,
  ): Promise<Set<string>> {
    const wanted = leads.flatMap((l) => {
      const key = directoryKey(l);
      const row = claimed.find((c) => c.lead_id === l.leadId);
      return key && row ? [{ key, row }] : [];
    });
    if (!wanted.length) return new Set();
    try {
      const entries = await deps.store.directoryFind(wanted.map((w) => w.key));
      const now = deps.now();
      const possible = wanted
        .map((w) => ({ ...w, people: directoryPeople(w.key, entries, now) }))
        .filter((w) => w.people.length);
      if (!possible.length) return new Set();
      const digits = possible.flatMap((w) =>
        w.people.flatMap((p) => p.phones.map((ph) => ph.digits)),
      );
      const verdicts = await deps.store.smart.verdicts([...new Set(digits)]);
      const blocked = new Set([...verdicts].filter(([, v]) => v === "blocked").map(([d]) => d));
      const answered = possible.flatMap((w) => {
        const result = directoryResult(w.row, w.people, blocked);
        return result ? [{ key: w.key, result }] : [];
      });
      if (!answered.length) return new Set();
      const results = answered.map((a) => a.result);
      await deps.store.saveFromBook(results, keyByLead, "people_directory");
      try {
        await deps.store.directoryUsed(answered.map((a) => a.key));
      } catch {
        // Only the clean-up date.
      }
      try {
        await smartPickRun({ ...deps, store: deps.store.smart }, null, results, claimed);
      } catch {
        deps.log?.({ component: "batch-enricher", smartPick: "failed" });
      }
      return new Set(results.map((r) => r.leadId));
    } catch {
      deps.log?.({ component: "batch-enricher", peopleDirectory: "failed" });
      return new Set();
    }
  }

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
      let room = left;
      if (fromCron) {
        const perDay = dailyLimit(deps.env("LEAD_ENRICHMENT_DAILY_LIMIT"));
        const today = await deps.store.claimedSince(dayStart(now));
        room = Math.min(left, perDay - today);
        if (room <= 0) {
          return json({ status: "limit_reached", period: "day", used: today, limit: perDay });
        }
      }
      const refused = await deps.store.accountRefused();

      let claimed: ClaimedLead[];
      let running: string[] = [];
      let unknown: string[] = [];
      let slow = false;
      let missed = false;
      const perRun = batchSize(deps.env("ENRICHMENT_BATCH_SIZE"));
      if (manualIds) {
        ({ claimed, running, unknown } = await deps.store.claimByIds(manualIds, staleBefore(now)));
      } else {
        const state = await deps.store.runState(staleBefore(now), slowWindowStart(now));
        slow = shouldSlowDown(state);
        const allowed = maxRuns(deps.env("ENRICHMENT_MAX_RUNS"));
        const runLimit = slow ? Math.min(allowed, SLOW_MAX_RUNS) : allowed;
        const free = runLimit - state.active;
        // The claim checks the run limit again, under its lock.
        const size = Math.min(free * perRun, room, 50);
        claimed = free > 0 ? await deps.store.claimBatch(size, runLimit) : [];
        if (!claimed.length && free > 0 && !slow && !refused) {
          claimed = await deps.store.claimMissed(size, runLimit);
          missed = true;
        }
      }

      const built = buildActorInput(claimed);
      if (built.skipped.length) await deps.store.skip(built.skipped);
      const keyByLead = new Map(built.leads.map((l) => [l.leadId, searchKey(l)]));

      // The cron answers repeat searches from the People Book; Look up searches again.
      const fromBook =
        !manualIds && built.leads.length ? await answerFromBook(claimed, keyByLead) : new Set();
      const open = built.leads.filter((l) => !fromBook.has(l.leadId));
      // Not for closed leads searched late: those go to the bot, which would send them.
      const fromDirectory =
        !manualIds && !missed ? await answerFromDirectory(claimed, open, keyByLead) : new Set();
      const leads = open.filter((l) => !fromDirectory.has(l.leadId));
      const summary = {
        skipped: built.skipped.length,
        fromBook: fromBook.size,
        fromDirectory: fromDirectory.size,
        running,
        unknown,
      };
      if (!leads.length) {
        return json({
          status: fromBook.size || fromDirectory.size ? "answered_from_book" : "nothing_to_do",
          leads: 0,
          ...summary,
        });
      }

      const mode = scraperMode(deps.env("SCRAPER_MODE"));
      const rowById = new Map(claimed.map((row) => [row.lead_id, row]));
      const startRun = async (group: ActorLead[]) => {
        let runId: string | null = null;
        let error = "";
        let httpStatus: number | null = null;
        let accountRefusal = false;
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
              headers: {
                Authorization: `Bearer ${apifyToken}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify(
                actorRunInput(mode, group, {
                  maxResults: storeMaxResults(deps.env("ENRICHMENT_MAX_RESULTS")),
                  pages: group.length === 1 && !slow ? FAST_PAGES : SLOW_PAGES,
                }),
              ),
            },
          );
          httpStatus = res.status;
          const data = (await res.json().catch(() => null)) as { data?: { id?: unknown } } | null;
          if (res.ok && typeof data?.data?.id === "string") runId = data.data.id;
          else {
            const type = apifyErrorType(data);
            accountRefusal = isAccountRefusal(res.status, type);
            error = accountRefusal
              ? `Apify refused the account (HTTP ${res.status})`
              : `Apify did not start the run (HTTP ${res.status})`;
            deps.log?.({ component: "batch-enricher", startFailed: res.status, type });
          }
        } catch {
          error = "Could not reach Apify";
        }
        if (runId) {
          await deps.store.started(
            group.map((l) => l.leadId),
            runId,
          );
          return { runId, busy: false, accountRefusal, error };
        }
        const rows = group.flatMap((l) => rowById.get(l.leadId) ?? []);
        const busy = accountRefusal || isBusyStart(httpStatus);
        if (busy) await deps.store.deferred(rows, error);
        else await deps.store.failed(rows, error);
        return { runId, busy, accountRefusal, error };
      };

      // A manual Look up stays one run; the cron starts one run per group. Every
      // run is settled before answering, so one failure never loses another.
      // While Apify refuses the account, one run tests it and the rest wait.
      const groups = manualIds ? [leads] : chunks(leads, perRun);
      const toStart = refused ? groups.slice(0, 1) : groups;
      const wait = groups.slice(toStart.length).flat();
      if (wait.length) {
        await deps.store.deferred(
          wait.flatMap((l) => rowById.get(l.leadId) ?? []),
          "Apify refused the account (waiting)",
        );
      }
      const settled = await Promise.allSettled(toStart.map(startRun));
      const runs = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
      if (runs.length < settled.length) throw new Error("A run could not be saved");
      const runIds = runs.flatMap((r) => r.runId ?? []);
      const refusal = runs.find((r) => r.accountRefusal);
      try {
        if (runIds.length && refused) await deps.store.setAccountRefused(null);
        else if (!runIds.length && refusal) await deps.store.setAccountRefused(refusal.error);
      } catch {
        // Only the warning and the test mode; the runs are saved.
        deps.log?.({ component: "batch-enricher", accountState: "save_failed" });
      }
      const problem = runs.find((r) => !r.runId);
      if (!runIds.length) {
        return json(
          {
            status: refusal ? "account_refused" : problem?.busy ? "deferred" : "start_failed",
            error: problem?.error ?? "",
            ...summary,
          },
          502,
        );
      }
      return json({
        status: "started",
        runId: runIds[0],
        runs: runIds.length,
        mode,
        leads: leads.length - wait.length,
        ...(slow ? { slowedDown: true } : {}),
        ...(problem ? { error: problem.error } : {}),
        ...summary,
      });
    } catch {
      return json({ error: "Lead lookup failed" }, 503);
    }
  };
}
