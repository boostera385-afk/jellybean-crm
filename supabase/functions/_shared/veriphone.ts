// Pure helpers for the Veriphone line check. No Deno or network code here, so
// vitest can cover them (src/lib/veriphone.test.ts).
//
// Veriphone checks a number against the numbering plan and reports its line
// type and carrier. It does NOT say whether the phone is switched on or in
// service; nothing here should claim that.

export const VERIPHONE_ENDPOINT = "https://api.veriphone.io/v3/verify";
export const DEFAULT_MONTHLY_LIMIT = 1000;
export const RECHECK_AFTER_DAYS = 180;

export type LineCheck = {
  digits: string;
  phone_valid: boolean;
  phone_type: string | null;
  carrier: string | null;
  phone_region: string | null;
  checked_at: string;
};

/** Ten US digits from any common format, or null. */
export function usDigits(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let digits = value.replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) digits = digits.slice(1);
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(digits) ? digits : null;
}

/** The monthly limit from the optional VERIPHONE_MONTHLY_LIMIT setting. */
export function monthlyLimit(raw: string | undefined | null): number {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_MONTHLY_LIMIT;
}

/** First instant of the current UTC month, as ISO text. */
export function monthStart(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

/** True when a cached result is recent enough to reuse. */
export function isFresh(checkedAt: string, now: Date): boolean {
  const age = now.getTime() - new Date(checkedAt).getTime();
  return Number.isFinite(age) && age < RECHECK_AFTER_DAYS * 24 * 60 * 60 * 1000;
}

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().slice(0, 120);
  return trimmed || null;
}

/** Turns Veriphone's JSON into the row we cache, or null if it is not a result. */
export function parseVeriphone(body: unknown, digits: string, now: Date): LineCheck | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  if (b.status !== "success" || typeof b.phone_valid !== "boolean") return null;
  return {
    digits,
    phone_valid: b.phone_valid,
    phone_type: text(b.phone_type),
    carrier: text(b.carrier),
    phone_region: text(b.phone_region),
    checked_at: now.toISOString(),
  };
}

const TYPE_LABELS: Record<string, string> = {
  mobile: "Mobile",
  fixed_line: "Landline",
  fixed_line_or_mobile: "Landline or mobile",
  voip: "Internet phone (VoIP)",
  toll_free: "Toll-free",
  premium_rate: "Premium rate",
  shared_cost: "Shared cost",
  personal_number: "Personal number",
  pager: "Pager",
  uan: "Company number",
  voicemail: "Voicemail only",
};

/** One line for the Forward dialog, and whether it deserves a warning. */
export function describeLineCheck(
  check: Pick<LineCheck, "phone_valid" | "phone_type" | "carrier">,
): {
  label: string;
  warn: boolean;
} {
  if (!check.phone_valid) return { label: "Veriphone says this is not a valid number", warn: true };
  const type = check.phone_type ? (TYPE_LABELS[check.phone_type] ?? null) : null;
  const parts = [type ?? "Line type unknown", check.carrier].filter(Boolean);
  const warn = check.phone_type !== "mobile" && check.phone_type !== "fixed_line_or_mobile";
  return { label: parts.join(" · "), warn };
}
