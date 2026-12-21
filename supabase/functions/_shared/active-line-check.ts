// One IPQualityScore active-line check with the shared 30-day cache
// (public.phone_active_checks) and the monthly cap, for server code that has
// no signed-in user (the automatic lookup's smart pick). The ipqs-check Edge
// Function does the same for the Check line button. The database is passed
// in, so vitest covers it (src/lib/active-line-check.test.ts).

import {
  type ActiveCheck,
  ipqsMonthlyLimit,
  ipqsUrl,
  isActiveCheckFresh,
  parseIpqs,
} from "./ipqs.ts";

export type ActiveCheckStore = {
  /** The cached row for a number, or null. */
  cached(digits: string): Promise<ActiveCheck | null>;
  /** Checks saved since the given time (this month's use). */
  countSince(iso: string): Promise<number>;
  save(check: ActiveCheck): Promise<void>;
};

export type ActiveCheckDeps = {
  apiKey: string | undefined;
  monthlyLimit: string | undefined;
  store: ActiveCheckStore;
  fetch: typeof fetch;
  now: () => Date;
};

/** Why a check could not be answered. Stored on the lead so admins see it. */
export type ActiveCheckFailure =
  | "no_key"
  | "limit_reached"
  | "key_rejected"
  | "unavailable"
  | "invalid_number";

/** Words for a failure, for the dialog and the health card. */
export const ACTIVE_CHECK_FAILURE_TEXT: Record<ActiveCheckFailure, string> = {
  no_key: "IPQualityScore key is not set",
  limit_reached: "IPQualityScore monthly limit is used up",
  key_rejected: "IPQualityScore rejected the key",
  unavailable: "IPQualityScore did not answer",
  invalid_number: "not a valid number",
};

function monthStart(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

/**
 * The check for one number: from the cache when fresh, else from
 * IPQualityScore, or the reason it could not be answered (no key, limit used,
 * key rejected, service down), so the caller stops checking and spends nothing.
 */
export async function activeLineCheckResult(
  deps: ActiveCheckDeps,
  digits: string,
): Promise<{ check: ActiveCheck } | { failure: ActiveCheckFailure }> {
  if (!/^\d{10}$/.test(digits)) return { failure: "invalid_number" };
  const now = deps.now();
  const cached = await deps.store.cached(digits);
  if (cached && isActiveCheckFresh(cached.checked_at, now)) return { check: cached };
  if (!deps.apiKey) return { failure: "no_key" };
  const used = await deps.store.countSince(monthStart(now));
  if (used >= ipqsMonthlyLimit(deps.monthlyLimit)) return { failure: "limit_reached" };

  let response: Response;
  try {
    response = await deps.fetch(ipqsUrl(deps.apiKey, digits), {
      method: "GET",
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    return { failure: "unavailable" };
  }
  if (response.status === 401 || response.status === 403) return { failure: "key_rejected" };
  if (response.status === 402 || response.status === 429) return { failure: "limit_reached" };
  if (!response.ok) return { failure: "unavailable" };
  const parsed = parseIpqs(await response.json().catch(() => null), digits, now);
  if ("failure" in parsed) return { failure: parsed.failure };
  try {
    await deps.store.save(parsed.check);
  } catch {
    // The answer is still good for this pick; the next one asks again.
  }
  return { check: parsed.check };
}

/** The check for one number, or null when it cannot be answered. */
export async function activeLineCheck(
  deps: ActiveCheckDeps,
  digits: string,
): Promise<ActiveCheck | null> {
  const r = await activeLineCheckResult(deps, digits);
  return "check" in r ? r.check : null;
}
