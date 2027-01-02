// Pure helpers for the lead-enrichment pipeline (batch-enricher and
// apify-webhook Edge Functions). No Deno, network or database code here, so
// vitest covers it (src/lib/lead-enrichment.test.ts).
//
// Two Actor contracts are supported, chosen by the SCRAPER_MODE secret:
//
// - "custom" (default): our own Actor (Phase 4).
//     input   { leads: [{ leadId, name, location }] }
//     output  one dataset item per lead:
//             { leadId, status: "found" | "not_found" | "blocked" | "error",
//               candidates: [{ name, age, places, phones, emails, addresses }],
//               error? }
// - "store": the Apify Store Actor scrapeunblocker~truepeoplesearch-scraper,
//   as a fallback. Input { names: ["Jane Doe, Austin, TX"], ... }; output is
//   one item per PERSON, matched back to the lead by its `searchInput`.
//
// Candidates use the same shape as the paste helper's PastedPerson
// (src/lib/people-match.ts), so the app ranks them with rankPeople.

import { isBusinessName, isInitialOnlyName, lookupLocation, lookupName } from "./people-lookup.ts";
import { onlyStrangers } from "./people-match.ts";
import { usPhoneProblem } from "./phone-validity.ts";

export const APIFY_API = "https://api.apify.com/v2";
/** Leads per Apify run: one, so a slow or failed run never holds another lead back. */
export const DEFAULT_BATCH_SIZE = 1;
export const MAX_MANUAL_LEADS = 50;
export const DEFAULT_MONTHLY_LIMIT = 10_000;
/** Automatic lookups per UTC day, so a bad day can't use up the month's credit. */
export const DEFAULT_DAILY_LIMIT = 800;
export const STALE_AFTER_MINUTES = 15;
export const RUN_TIMEOUT_SECS = 600;
export const DEFAULT_STORE_MAX_RESULTS = 5;
export const DEFAULT_STORE_MAX_CHARGE_USD = 1;
/** Tries per lead before the lookup gives up (claim_leads_for_enrichment rule). */
export const MAX_TRIES = 3;
/** Wait after the 1st, 2nd and 3rd failed try. */
export const RETRY_DELAYS_MINUTES = [10, 30, 60] as const;
/** Wait when Apify or the site was busy and the run did not start (no try spent). */
export const BUSY_RETRY_MINUTES = 10;
/**
 * Runs under way at once, at most (ENRICHMENT_MAX_RUNS). A paid Apify plan runs
 * the Actor at full speed; the free plan loads about 3 pages a minute in all.
 */
export const DEFAULT_MAX_RUNS = 8;
/** Runs at once while many lookups fail (the site is blocking or slow). */
export const SLOW_MAX_RUNS = 2;
/** Lookups finished in this window decide whether to slow down. */
export const SLOW_WINDOW_MINUTES = 15;
/** Pages the store Actor loads at once: a one-lead run, and any other run. */
export const FAST_PAGES = 5;
export const SLOW_PAGES = 2;
/** A People Book answer with people is reused for this long. */
export const BOOK_FOUND_FRESH_DAYS = 90;
/** A People Book "nobody found" is reused for this long. */
export const BOOK_EMPTY_FRESH_DAYS = 14;
/** People came back, none with a phone: often a page the Actor could not read in full. */
export const NO_PHONE_ERROR = "People found, but no phone numbers came back";
export const ALLOWED_ROLES = ["admin", "sub_admin", "maturing"] as const;
export const WEBHOOK_EVENTS = [
  "ACTOR.RUN.SUCCEEDED",
  "ACTOR.RUN.FAILED",
  "ACTOR.RUN.TIMED_OUT",
  "ACTOR.RUN.ABORTED",
] as const;

const MAX_CANDIDATES = 10;
const MAX_PHONES_PER_PERSON = 5;
const MAX_LIST = 20;
const MAX_TEXT = 1000;

export type ScraperMode = "custom" | "store";

/** A claimed queue row with the lead fields the search needs. */
export type ClaimedLead = {
  lead_id: string;
  full_name: string | null;
  poster_city: string | null;
  neighborhood: string | null;
  account_area: string | null;
  /** retry_count of the queue row when it was claimed. */
  attempt: number;
};

export type ActorLead = { leadId: string; name: string; location: string };
export type SkipReason =
  | "no_name"
  | "one_word_name"
  | "business_name"
  | "initial_only"
  | "no_location";
export type SkippedLead = { leadId: string; reason: SkipReason };

export type EnrichedPhone = { digits: string; formatted: string; kind: string | null };
export type Candidate = {
  name: string;
  age: number | null;
  places: string[];
  phones: EnrichedPhone[];
  emails: string[];
  addresses: string[];
  /** The person's TruePeopleSearch profile page, to check a match by eye. */
  url?: string;
};
export type LeadResult = {
  leadId: string;
  status: "completed" | "not_found" | "failed";
  candidates: Candidate[];
  phones: EnrichedPhone[];
  emails: string[];
  addresses: string[];
  error: string | null;
  /** People the search returned (0 = nobody); null when the search did not finish. */
  peopleFound: number | null;
};

// ---------------------------------------------------------------- settings

/** "store" only when SCRAPER_MODE says so; anything else is our own Actor. */
export function scraperMode(raw: string | undefined | null): ScraperMode {
  return (raw ?? "").trim().toLowerCase() === "store" ? "store" : "custom";
}

function wholeNumber(raw: string | undefined | null, fallback: number, min: number, max: number) {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}

/** ENRICHMENT_BATCH_SIZE: leads per Apify run (1-50, default 1). */
export function batchSize(raw: string | undefined | null): number {
  return wholeNumber(raw, DEFAULT_BATCH_SIZE, 1, 50);
}

/** LEAD_ENRICHMENT_MONTHLY_LIMIT, default 10,000 lookups per UTC month. */
export function monthlyLimit(raw: string | undefined | null): number {
  return wholeNumber(raw, DEFAULT_MONTHLY_LIMIT, 0, 10_000_000);
}

/** LEAD_ENRICHMENT_DAILY_LIMIT, default 800 automatic lookups per UTC day. */
export function dailyLimit(raw: string | undefined | null): number {
  return wholeNumber(raw, DEFAULT_DAILY_LIMIT, 0, 10_000_000);
}

/** ENRICHMENT_MAX_RESULTS: people per search in store mode (1-20, default 5). */
export function storeMaxResults(raw: string | undefined | null): number {
  return wholeNumber(raw, DEFAULT_STORE_MAX_RESULTS, 1, 20);
}

/** APIFY_MAX_CHARGE_USD: spending cap per store-mode run (default $1). */
export function storeMaxChargeUsd(raw: string | undefined | null): number {
  const n = Number.parseFloat(raw ?? "");
  return Number.isFinite(n) && n > 0 && n <= 100 ? n : DEFAULT_STORE_MAX_CHARGE_USD;
}

/** ENRICHMENT_MAX_RUNS: Apify runs under way at once (1-10, default 8). */
export function maxRuns(raw: string | undefined | null): number {
  return wholeNumber(raw, DEFAULT_MAX_RUNS, 1, 10);
}

/** How the lookups are doing right now. */
export type RunState = {
  /** Apify runs under way. */
  active: number;
  /** Lookups that ended in the last SLOW_WINDOW_MINUTES, and how many failed. */
  finished: number;
  failed: number;
};

/** True when at least 3 recent lookups, and 3 in 10 of them, failed. */
export function shouldSlowDown(state: Pick<RunState, "finished" | "failed">): boolean {
  return state.failed >= 3 && state.failed / Math.max(state.finished, 1) >= 0.3;
}

export function slowWindowStart(now: Date): string {
  return new Date(now.getTime() - SLOW_WINDOW_MINUTES * 60_000).toISOString();
}

/** When a lead that has now failed `failedTries` times may be tried again. */
export function nextAttemptAt(now: Date, failedTries: number): string {
  const i = Math.min(Math.max(failedTries, 1), RETRY_DELAYS_MINUTES.length) - 1;
  return new Date(now.getTime() + RETRY_DELAYS_MINUTES[i] * 60_000).toISOString();
}

/** When a lead whose run could not start because of a busy service is tried again. */
export function busyRetryAt(now: Date): string {
  return new Date(now.getTime() + BUSY_RETRY_MINUTES * 60_000).toISOString();
}

/**
 * True when Apify did not start the run for a passing reason: no answer, our
 * plan's memory or rate limit (402, 429) or an Apify error (5xx). These do not
 * spend one of the lead's tries.
 */
export function isBusyStart(httpStatus: number | null): boolean {
  return httpStatus === null || httpStatus === 402 || httpStatus === 429 || httpStatus >= 500;
}

/** The error type in an Apify error reply, e.g. "actor-memory-limit-exceeded". */
export function apifyErrorType(body: unknown): string | null {
  const error = (body as { error?: { type?: unknown } } | null)?.error;
  return typeof error?.type === "string" ? error.type.slice(0, 80) : null;
}

/**
 * True when Apify refuses our account, not this lead: a bad token (401), no
 * credit or a blocked account (403), or a 402 about usage rather than memory.
 * Every lead would be refused, so no lead spends a try on it.
 */
export function isAccountRefusal(httpStatus: number | null, errorType: string | null): boolean {
  if (httpStatus === 401 || httpStatus === 403) return true;
  return httpStatus === 402 && /usage|credit|paid|billing/i.test(errorType ?? "");
}

export function dayStart(now: Date): string {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  ).toISOString();
}

export function monthStart(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

export function staleBefore(now: Date): string {
  return new Date(now.getTime() - STALE_AFTER_MINUTES * 60_000).toISOString();
}

// ------------------------------------------------------------ CRM -> Actor

/** Splits claimed leads into searchable ones and ones that are skipped, with why. */
export function buildActorInput(rows: ClaimedLead[]): {
  leads: ActorLead[];
  skipped: SkippedLead[];
} {
  const leads: ActorLead[] = [];
  const skipped: SkippedLead[] = [];
  for (const row of rows) {
    const name = lookupName(row.full_name);
    if (!name) {
      skipped.push({ leadId: row.lead_id, reason: "no_name" });
    } else if (isBusinessName(name.split(" "))) {
      skipped.push({ leadId: row.lead_id, reason: "business_name" });
    } else if (isInitialOnlyName(name)) {
      skipped.push({ leadId: row.lead_id, reason: "initial_only" });
    } else if (name.split(" ").length < 2) {
      skipped.push({ leadId: row.lead_id, reason: "one_word_name" });
    } else {
      const location = lookupLocation({
        neighborhood: row.neighborhood,
        posterCity: row.poster_city,
        accountArea: row.account_area,
      });
      if (!location) skipped.push({ leadId: row.lead_id, reason: "no_location" });
      else leads.push({ leadId: row.lead_id, name, location });
    }
  }
  return { leads, skipped };
}

/** The search text the store Actor receives, and echoes back as searchInput. */
export function storeQuery(lead: Pick<ActorLead, "name" | "location">): string {
  return `${lead.name}, ${lead.location}`;
}

/** Comparison key for a search text: case, spacing and comma spacing ignored. */
export function queryKey(value: unknown): string {
  return typeof value === "string"
    ? value
        .toLowerCase()
        .replace(/\s*,\s*/g, ",")
        .replace(/\s+/g, " ")
        .trim()
    : "";
}

/** The People Book key of a lead's search: the same text for the same name and place. */
export function searchKey(lead: Pick<ActorLead, "name" | "location">): string {
  return queryKey(storeQuery(lead));
}

/** The run input for the chosen Actor. */
export function actorRunInput(
  mode: ScraperMode,
  leads: ActorLead[],
  options: { maxResults?: number; pages?: number } = {},
): Record<string, unknown> {
  if (mode === "custom") return { leads };
  return {
    names: [...new Set(leads.map(storeQuery))],
    maxResultsPerSearch: options.maxResults ?? DEFAULT_STORE_MAX_RESULTS,
    includeDetails: true,
    maxConcurrency: options.pages ?? SLOW_PAGES,
  };
}

const ACTOR_ID = /^(?:[A-Za-z0-9_.-]+~[A-Za-z0-9_.-]+|[A-Za-z0-9]{17})$/;
const RUN_ID = /^[A-Za-z0-9]{1,40}$/;

export function isActorId(value: string | undefined | null): value is string {
  return !!value && ACTOR_ID.test(value);
}

/**
 * URL that starts one Actor run with a webhook back to apify-webhook. The
 * webhook secret travels in a header (headersTemplate), never in a URL. The
 * Apify token is sent by the caller as an Authorization header.
 */
export function apifyRunUrl(input: {
  actorId: string;
  supabaseUrl: string;
  webhookSecret: string;
  mode: ScraperMode;
  maxChargeUsd?: number;
}): string {
  if (!isActorId(input.actorId)) throw new Error("Invalid APIFY_ACTOR_ID");
  const webhooks = [
    {
      eventTypes: [...WEBHOOK_EVENTS],
      requestUrl: `${input.supabaseUrl.replace(/\/+$/, "")}/functions/v1/apify-webhook`,
      headersTemplate: JSON.stringify({ "X-Webhook-Secret": input.webhookSecret }),
    },
  ];
  const params = new URLSearchParams({
    timeout: String(RUN_TIMEOUT_SECS),
    webhooks: btoa(JSON.stringify(webhooks)),
  });
  if (input.mode === "store") {
    params.set("maxTotalChargeUsd", String(input.maxChargeUsd ?? DEFAULT_STORE_MAX_CHARGE_USD));
  }
  return `${APIFY_API}/acts/${encodeURIComponent(input.actorId)}/runs?${params}`;
}

export function apifyRunInfoUrl(runId: string): string {
  if (!RUN_ID.test(runId)) throw new Error("Invalid run id");
  return `${APIFY_API}/actor-runs/${runId}`;
}

/** One record of a run's key-value store (404 when the record is absent). */
export function apifyRecordUrl(storeId: string, key: "ERRORS" | "NO_MATCHES"): string {
  if (!RUN_ID.test(storeId)) throw new Error("Invalid key-value store id");
  return `${APIFY_API}/key-value-stores/${storeId}/records/${key}`;
}

export function apifyDatasetUrl(datasetId: string): string {
  if (!RUN_ID.test(datasetId)) throw new Error("Invalid dataset id");
  return `${APIFY_API}/datasets/${datasetId}/items?clean=true&format=json&limit=1000`;
}

/** The run id from an Apify webhook body, or null. Nothing else is trusted. */
export function webhookRunId(body: unknown): string | null {
  if (!body || typeof body !== "object") return null;
  const resource = (body as Record<string, unknown>).resource;
  if (!resource || typeof resource !== "object") return null;
  const id = (resource as Record<string, unknown>).id;
  return typeof id === "string" && RUN_ID.test(id) ? id : null;
}

export const FINISHED_RUN_STATUSES = ["SUCCEEDED", "FAILED", "TIMED-OUT", "ABORTED"];

// ------------------------------------------------------------ Actor -> CRM

function text(value: unknown, max = MAX_TEXT): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const t = String(value).replace(/\s+/g, " ").trim().slice(0, max);
  return t || null;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function uniqueText(values: unknown[], limit = MAX_LIST): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of values) {
    const t = text(v);
    if (!t || seen.has(t.toLowerCase())) continue;
    seen.add(t.toLowerCase());
    out.push(t);
    if (out.length >= limit) break;
  }
  return out;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function emails(values: unknown[]): string[] {
  return uniqueText(values.map((v) => (typeof v === "string" ? v.trim().toLowerCase() : null)))
    .filter((e) => EMAIL.test(e) && e.length <= 254)
    .slice(0, MAX_LIST);
}

/** A US phone in our stored shape, or null when it cannot be a real number. */
export function cleanPhone(value: unknown, kind: unknown = null): EnrichedPhone | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  let digits = String(value).replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) digits = digits.slice(1);
  if (digits.length !== 10 || usPhoneProblem(digits)) return null;
  return {
    digits,
    formatted: `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`,
    kind: text(kind, 40),
  };
}

function phones(values: unknown[]): EnrichedPhone[] {
  const out: EnrichedPhone[] = [];
  for (const v of values) {
    const raw = v && typeof v === "object" ? (v as Record<string, unknown>) : null;
    const phone = raw
      ? cleanPhone(raw.digits ?? raw.e164 ?? raw.number ?? raw.formatted, raw.kind ?? raw.type)
      : cleanPhone(v);
    if (phone && !out.some((p) => p.digits === phone.digits)) out.push(phone);
    if (out.length >= MAX_PHONES_PER_PERSON) break;
  }
  return out;
}

function age(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  return Number.isInteger(n) && n > 0 && n < 120 ? n : null;
}

function place(city: unknown, state: unknown): string | null {
  const c = text(city, 80);
  const s = text(state, 2);
  return c && s && /^[A-Za-z]{2}$/.test(s) ? `${c}, ${s.toUpperCase()}` : null;
}

const PROFILE_PATH = /^\/find\/person\/[A-Za-z0-9]{1,80}$/;

/** A TruePeopleSearch profile link as { url }, or {} for anything else. */
export function profileLink(value: unknown): { url?: string } {
  if (typeof value !== "string") return {};
  try {
    const u = new URL(value);
    const known = /^(www\.)?truepeoplesearch\.com$/.test(u.hostname);
    return u.protocol === "https:" && known && PROFILE_PATH.test(u.pathname)
      ? { url: `https://www.truepeoplesearch.com${u.pathname}` }
      : {};
  } catch {
    return {};
  }
}

/** A person from our own Actor's output, or null when it has no name. */
export function customCandidate(raw: unknown): Candidate | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  const name = text(p.name, 120);
  if (!name) return null;
  return {
    name,
    age: age(p.age),
    places: uniqueText(list(p.places)),
    phones: phones(list(p.phones)),
    emails: emails(list(p.emails)),
    addresses: uniqueText(list(p.addresses)),
    ...profileLink(p.url),
  };
}

function addressText(raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return text(raw);
  const a = raw as Record<string, unknown>;
  return text(
    [a.street, a.city, [a.state, a.zip].filter(Boolean).join(" ")].filter(Boolean).join(", "),
  );
}

/** A person from the store Actor's output, or null when it has no name. */
export function storeCandidate(raw: unknown): Candidate | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  const name = text(p.name, 120);
  if (!name) return null;
  const current =
    p.currentAddress && typeof p.currentAddress === "object"
      ? (p.currentAddress as Record<string, unknown>)
      : {};
  const previous = list(p.previousAddresses).filter(
    (a): a is Record<string, unknown> => !!a && typeof a === "object",
  );
  return {
    name,
    age: age(p.age),
    places: uniqueText([
      place(current.city ?? p.city, current.state ?? p.state),
      ...previous.map((a) => place(a.city, a.state)),
    ]),
    phones: phones(list(p.phones).length ? list(p.phones) : list(p.phoneNumbers)),
    emails: emails(list(p.emails)),
    addresses: uniqueText([
      p.address ?? addressText(p.currentAddress),
      ...previous.map(addressText),
    ]),
    ...profileLink(p.url),
  };
}

function result(
  leadId: string,
  candidates: Candidate[],
  peopleFound = candidates.length,
): LeadResult {
  const kept = candidates.slice(0, MAX_CANDIDATES);
  if (!kept.length) return failedOrEmpty(leadId, "not_found", null);
  const allPhones: EnrichedPhone[] = [];
  for (const c of kept) {
    for (const p of c.phones) if (!allPhones.some((x) => x.digits === p.digits)) allPhones.push(p);
  }
  return {
    leadId,
    status: "completed",
    candidates: kept,
    phones: allPhones.slice(0, MAX_LIST),
    emails: uniqueText(kept.flatMap((c) => c.emails)),
    addresses: uniqueText(kept.flatMap((c) => c.addresses)),
    error: null,
    peopleFound,
  };
}

function failedOrEmpty(
  leadId: string,
  status: "not_found" | "failed",
  error: string | null,
): LeadResult {
  return {
    leadId,
    status,
    candidates: [],
    phones: [],
    emails: [],
    addresses: [],
    error,
    peopleFound: status === "not_found" ? 0 : null,
  };
}

/** Every claimed lead as failed, e.g. when the run itself failed. */
export function failAll(leadIds: string[], error: string): LeadResult[] {
  return leadIds.map((id) => failedOrEmpty(id, "failed", text(error)));
}

/**
 * Our own Actor: one item per lead. Leads without an item fail (and retry),
 * with `missingError` as the reason (for a run that stopped early).
 */
export function mapCustomResults(
  items: unknown[],
  leadIds: string[],
  missingError = "No result returned for this lead",
): LeadResult[] {
  const byLead = new Map<string, Record<string, unknown>>();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const it = item as Record<string, unknown>;
    if (typeof it.leadId === "string" && !byLead.has(it.leadId)) byLead.set(it.leadId, it);
  }
  return leadIds.map((id) => {
    const it = byLead.get(id);
    if (!it) return failedOrEmpty(id, "failed", missingError);
    if (it.status === "found") {
      const people = list(it.candidates)
        .map(customCandidate)
        .filter((c): c is Candidate => !!c);
      return result(id, people);
    }
    if (it.status === "not_found") return failedOrEmpty(id, "not_found", null);
    const why = it.status === "blocked" ? "Blocked by the site" : "Search failed";
    return failedOrEmpty(id, "failed", text(it.error) ? `${why}: ${text(it.error)}` : why);
  });
}

/** Records the store Actor writes to the run's key-value store, when present. */
export type StoreRunRecords = { errors: unknown; noMatches: unknown };

/** Every string inside a record, a few levels deep (the format is not documented). */
function strings(value: unknown, depth = 0): string[] {
  if (typeof value === "string") return [value];
  if (depth > 3 || !value || typeof value !== "object") return [];
  const values = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
  return values.flatMap((v) => strings(v, depth + 1));
}

function hasEntries(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return !!value && typeof value === "object" && Object.keys(value).length > 0;
}

/**
 * Letters become "a" and digits "9", so the echoed search format can be
 * logged without logging the name or place ("aaaa aaa, aaaaaa, aa").
 */
export function textShape(value: unknown): string {
  return typeof value === "string"
    ? value.slice(0, 80).replace(/\p{L}/gu, "a").replace(/\d/g, "9")
    : typeof value;
}

/** Counts for the logs: nothing personal. */
export type StoreRunStats = {
  people: number;
  matched: number;
  echoShapes: string[];
  errorRecord: boolean;
  errorsMatched: number;
  noMatchRecord: boolean;
  noMatchesMatched: number;
};

/**
 * Store Actor: one item per person, matched to leads by searchInput.
 *
 * - A lead with matched people is completed.
 * - A lead whose search is listed in the run's ERRORS record failed (retried).
 * - A lead whose search is listed in NO_MATCHES is not found.
 * - Otherwise, with no people: not found, unless the run has an ERRORS
 *   record that names no search (format unknown), then failed to be safe.
 * - People came back but none match a search: the echo format changed, so
 *   every lead fails (and retries) rather than being marked not found.
 * - `unfinished` (the run timed out, failed or was aborted): people already
 *   found are kept; a lead with none that is not in NO_MATCHES may never have
 *   been searched, so it fails with this reason instead of "not found".
 */
export function mapStoreResults(
  items: unknown[],
  leads: ActorLead[],
  records: StoreRunRecords = { errors: null, noMatches: null },
  unfinished: string | null = null,
): { results: LeadResult[]; stats: StoreRunStats } {
  const leadsByQuery = new Map<string, string[]>();
  for (const lead of leads) {
    const key = queryKey(storeQuery(lead));
    leadsByQuery.set(key, [...(leadsByQuery.get(key) ?? []), lead.leadId]);
  }
  const people = new Map<string, Candidate[]>();
  const echoShapes = new Set<string>();
  let returned = 0;
  let matched = 0;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const candidate = storeCandidate(item);
    if (!candidate) continue;
    returned += 1;
    const echo = (item as Record<string, unknown>).searchInput;
    if (echoShapes.size < 5) echoShapes.add(textShape(echo));
    const ids = leadsByQuery.get(queryKey(echo));
    if (!ids) continue;
    matched += 1;
    for (const id of ids) people.set(id, [...(people.get(id) ?? []), candidate]);
  }

  const listed = (record: unknown) => {
    const ids = new Set<string>();
    for (const s of strings(record))
      for (const id of leadsByQuery.get(queryKey(s)) ?? []) ids.add(id);
    return ids;
  };
  const errored = listed(records.errors);
  const noMatch = listed(records.noMatches);
  const errorRecord = hasEntries(records.errors);
  const stats: StoreRunStats = {
    people: returned,
    matched,
    echoShapes: [...echoShapes],
    errorRecord,
    errorsMatched: errored.size,
    noMatchRecord: hasEntries(records.noMatches),
    noMatchesMatched: noMatch.size,
  };

  const ids = leads.map((l) => l.leadId);
  if (returned > 0 && matched === 0) {
    return { results: failAll(ids, "Results could not be matched to the searches"), stats };
  }
  const results = ids.map((id) => {
    const found = people.get(id) ?? [];
    if (found.length) return result(id, found);
    if (errored.has(id)) return failedOrEmpty(id, "failed", "The search page could not be read");
    if (noMatch.has(id)) return failedOrEmpty(id, "not_found", null);
    if (unfinished) return failedOrEmpty(id, "failed", unfinished);
    if (errorRecord && errored.size === 0) {
      return failedOrEmpty(id, "failed", "The Actor reported errors for this run");
    }
    return failedOrEmpty(id, "not_found", null);
  });
  return { results, stats };
}

const isPhoneless = (r: LeadResult) => r.status === "completed" && r.phones.length === 0;

/**
 * A first search that found people but no phone at all fails, so it is tried
 * once more. The second answer is kept as it is: some people have no phone listed.
 */
export function retryPhoneless(results: LeadResult[], rows: ClaimedLead[]): LeadResult[] {
  const attempt = new Map(rows.map((r) => [r.lead_id, r.attempt]));
  return results.map((r) =>
    isPhoneless(r) && (attempt.get(r.leadId) ?? 0) === 0
      ? failedOrEmpty(r.leadId, "failed", NO_PHONE_ERROR)
      : r,
  );
}

// ------------------------------------------------------------- People Book

/** A public.people_book row: the people one search returned. */
export type BookEntry = {
  search_key: string;
  people: unknown;
  people_count: number;
  searched_at: string;
};

/** A search's result, to save in the People Book (searched leads only). */
export type BookWrite = {
  search_key: string;
  people: Candidate[];
  people_count: number;
  source_run_id: string | null;
};

/**
 * True when a book entry can answer a new lead: people found in the last 90
 * days, or nobody found in the last 14 days (people move and listings change).
 * People without any phone are never reused: a new search may find the number.
 */
export function bookEntryUsable(
  entry: Pick<BookEntry, "people" | "people_count" | "searched_at">,
  now: Date,
) {
  if (entry.people_count > 0) {
    const withPhone = list(entry.people).some((p) => !!customCandidate(p)?.phones.length);
    if (!withPhone) return false;
  }
  const age = now.getTime() - new Date(entry.searched_at).getTime();
  if (!Number.isFinite(age) || age < 0) return false;
  const days = entry.people_count > 0 ? BOOK_FOUND_FRESH_DAYS : BOOK_EMPTY_FRESH_DAYS;
  return age < days * 24 * 60 * 60 * 1000;
}

/** True when a saved search holds only strangers (saved before such answers were left out). */
export function bookEntryStrangers(entry: Pick<BookEntry, "search_key" | "people">): boolean {
  const people = list(entry.people)
    .map(customCandidate)
    .filter((c): c is Candidate => !!c);
  return onlyStrangers(people, entry.search_key.split(",")[0]);
}

/** A lead's result from a book entry; the people are cleaned again as on the way in. */
export function bookResult(leadId: string, entry: Pick<BookEntry, "people" | "people_count">) {
  const people = list(entry.people)
    .map(customCandidate)
    .filter((c): c is Candidate => !!c);
  return people.length
    ? result(leadId, people, Math.max(entry.people_count, people.length))
    : failedOrEmpty(leadId, "not_found", null);
}

/**
 * Book writes for the searched leads of a run: found and "nobody found", never
 * failed, phoneless or only strangers.
 */
export function bookWrites(
  results: LeadResult[],
  keyByLead: ReadonlyMap<string, string>,
  runId: string | null,
): BookWrite[] {
  const out = new Map<string, BookWrite>();
  for (const r of results) {
    const key = keyByLead.get(r.leadId);
    if (!key || (r.status !== "completed" && r.status !== "not_found")) continue;
    if (isPhoneless(r) || onlyStrangers(r.candidates, key.split(",")[0])) continue;
    out.set(key, {
      search_key: key,
      people: r.candidates,
      people_count: r.peopleFound ?? r.candidates.length,
      source_run_id: runId,
    });
  }
  return [...out.values()];
}
