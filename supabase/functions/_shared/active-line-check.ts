// One IPQualityScore active-line check with the shared 30-day cache
// (public.phone_active_checks) and the monthly cap, for server code that has
// no signed-in user (the apify-webhook smart pick). The ipqs-check Edge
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

function monthStart(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

/**
 * The check for one number: from the cache when fresh, else from
 * IPQualityScore. Null when it cannot be answered (no key, limit used,
 * service down or refused), so the caller stops checking and spends nothing.
 */
export async function activeLineCheck(
  deps: ActiveCheckDeps,
  digits: string,
): Promise<ActiveCheck | null> {
  if (!/^\d{10}$/.test(digits)) return null;
  const now = deps.now();
  const cached = await deps.store.cached(digits);
  if (cached && isActiveCheckFresh(cached.checked_at, now)) return cached;
  if (!deps.apiKey) return null;
  const used = await deps.store.countSince(monthStart(now));
  if (used >= ipqsMonthlyLimit(deps.monthlyLimit)) return null;

  let response: Response;
  try {
    response = await deps.fetch(ipqsUrl(deps.apiKey, digits), {
      method: "GET",
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  const parsed = parseIpqs(await response.json().catch(() => null), digits, now);
  if ("failure" in parsed) return null;
  try {
    await deps.store.save(parsed.check);
  } catch {
    // The answer is still good for this pick; the next one asks again.
  }
  return parsed.check;
}
