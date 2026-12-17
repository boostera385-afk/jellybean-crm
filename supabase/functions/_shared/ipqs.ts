// Pure helpers for the IPQualityScore active-line check. No Deno or network
// code here, so vitest can cover them (src/lib/ipqs.test.ts).
//
// IPQualityScore answers whether a line is active ("active") and how sure it
// is ("active_status", for example "Active Line - High Confidence"). The app
// shows those answers as given and never invents a confidence.

export const IPQS_ENDPOINT = "https://www.ipqualityscore.com/api/json/phone";
export const DEFAULT_IPQS_MONTHLY_LIMIT = 1000;
// Whether a phone is in service changes, so answers are reused for 30 days only.
export const IPQS_RECHECK_AFTER_DAYS = 30;

export type ActiveCheck = {
  digits: string;
  valid: boolean;
  active: boolean | null;
  active_status: string | null;
  line_type: string | null;
  carrier: string | null;
  checked_at: string;
};

export type IpqsFailure = "key_rejected" | "limit_reached" | "unavailable";

/** The monthly limit from the optional IPQS_MONTHLY_LIMIT setting. */
export function ipqsMonthlyLimit(raw: string | undefined | null): number {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_IPQS_MONTHLY_LIMIT;
}

/** True when a cached answer is recent enough to reuse. */
export function isActiveCheckFresh(checkedAt: string, now: Date): boolean {
  const age = now.getTime() - new Date(checkedAt).getTime();
  return Number.isFinite(age) && age < IPQS_RECHECK_AFTER_DAYS * 24 * 60 * 60 * 1000;
}

/** Request URL. The key is part of the path, so this URL must never be logged. */
export function ipqsUrl(key: string, digits: string): string {
  const query = new URLSearchParams({ "country[]": "US" });
  return `${IPQS_ENDPOINT}/${encodeURIComponent(key)}/${encodeURIComponent(`1${digits}`)}?${query}`;
}

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().slice(0, 120);
  return trimmed || null;
}

/** Turns IPQualityScore's JSON into the row we cache, or the reason it failed. */
export function parseIpqs(
  body: unknown,
  digits: string,
  now: Date,
): { check: ActiveCheck } | { failure: IpqsFailure } {
  if (!body || typeof body !== "object") return { failure: "unavailable" };
  const b = body as Record<string, unknown>;
  if (b.success !== true) {
    const message = String(b.message ?? "").toLowerCase();
    if (/quota|credits|limit|exceeded/.test(message)) return { failure: "limit_reached" };
    if (/key|unauthori[sz]ed|invalid account/.test(message)) return { failure: "key_rejected" };
    return { failure: "unavailable" };
  }
  if (typeof b.valid !== "boolean") return { failure: "unavailable" };
  return {
    check: {
      digits,
      valid: b.valid,
      active: typeof b.active === "boolean" ? b.active : null,
      active_status: text(b.active_status),
      line_type: text(b.line_type),
      carrier: text(b.carrier),
      checked_at: now.toISOString(),
    },
  };
}

/**
 * One short line for the Lead Details dialog, such as "Active · high
 * confidence". The confidence words come only from IPQualityScore's
 * active_status; when it gives none, none is shown.
 */
export function describeActiveCheck(
  check: Pick<ActiveCheck, "valid" | "active" | "active_status">,
): { label: string; warn: boolean } {
  if (!check.valid) return { label: "IPQualityScore says this is not a valid number", warn: true };
  const confidence = check.active_status?.match(/\b(high|medium|low)\s+confidence\b/i)?.[1];
  const suffix = confidence ? ` · ${confidence.toLowerCase()} confidence` : "";
  if (check.active === true) return { label: `Active${suffix}`, warn: false };
  if (check.active === false) return { label: `Not active${suffix}`, warn: true };
  return { label: "IPQualityScore couldn't tell if the line is active", warn: true };
}
