// Veriphone line type for the automatic lookup's smart pick, used only when
// IPQualityScore cannot answer. Veriphone says mobile, landline or VoIP and the
// carrier; it cannot say whether a line is active, so a Veriphone answer never
// makes a lead Ready. Shares the 180-day cache (public.phone_line_checks) with
// the Check line button, and stops at its own monthly cap (default 600) so the
// button keeps the rest of the free plan's 1,000 checks. vitest covers it
// (src/lib/line-type-check.test.ts).

import type { PhoneCheck } from "./lookup-pick.ts";
import { isFresh, type LineCheck, parseVeriphone, VERIPHONE_ENDPOINT } from "./veriphone.ts";

export const DEFAULT_AUTO_VERIPHONE_LIMIT = 600;

export type LineTypeStore = {
  cached(digits: string): Promise<LineCheck | null>;
  /** Checks saved since the given time (this month's use, button included). */
  countSince(iso: string): Promise<number>;
  save(check: LineCheck): Promise<void>;
};

export type LineTypeDeps = {
  apiKey: string | undefined;
  /** VERIPHONE_AUTO_MONTHLY_LIMIT */
  monthlyLimit: string | undefined;
  store: LineTypeStore;
  fetch: typeof fetch;
  now: () => Date;
};

function autoLimit(raw: string | undefined): number {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_AUTO_VERIPHONE_LIMIT;
}

function monthStart(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

/** Veriphone's answer for one number (cached when fresh), or null when unavailable. */
export async function veriphoneLineCheck(
  deps: LineTypeDeps,
  digits: string,
): Promise<LineCheck | null> {
  if (!/^\d{10}$/.test(digits)) return null;
  const now = deps.now();
  const cached = await deps.store.cached(digits);
  if (cached && isFresh(cached.checked_at, now)) return cached;
  if (!deps.apiKey) return null;
  if ((await deps.store.countSince(monthStart(now))) >= autoLimit(deps.monthlyLimit)) return null;
  let response: Response;
  try {
    const query = new URLSearchParams({ phone: `+1${digits}`, default_country: "US" });
    response = await deps.fetch(`${VERIPHONE_ENDPOINT}?${query}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${deps.apiKey}` },
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  const check = parseVeriphone(await response.json().catch(() => null), digits, now);
  if (!check) return null;
  try {
    await deps.store.save(check);
  } catch {
    // Still good for this pick.
  }
  return check;
}

// Line type words the people-match ranking understands: "Wireless" and "VoIP"
// are usable, anything else that is named (landline, toll-free, pager...) is not.
const LINE_TYPE: Record<string, string | null> = {
  mobile: "Wireless",
  voip: "VoIP",
  fixed_line_or_mobile: null,
  fixed_line: "Landline",
  toll_free: "Toll-free",
  premium_rate: "Premium rate",
  shared_cost: "Shared cost",
  personal_number: "Personal number",
  pager: "Pager",
  uan: "Company number",
  voicemail: "Voicemail only",
};

/** A Veriphone answer as a smart-pick check. It never says the line is active. */
export function phoneCheckFromLine(line: LineCheck): PhoneCheck {
  const t = line.phone_type;
  // "Landline or mobile" stays unknown (usable); an unlisted type is not used.
  const type = !t ? null : t in LINE_TYPE ? LINE_TYPE[t] : "Other line";
  return {
    digits: line.digits,
    valid: line.phone_valid,
    active: null,
    active_status: null,
    line_type: type,
    carrier: line.carrier,
    source: "veriphone",
  };
}
