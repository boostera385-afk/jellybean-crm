// Smart pick for the automatic lookup: which found person is the poster and
// which of their numbers to use. Shared by the apify-webhook Edge Function
// (which checks the numbers as soon as results arrive) and the Lead Details
// dialog (which fills the phone box). No Deno, network or database code here,
// so vitest covers it (src/lib/lookup-pick.test.ts).
//
// Rules:
// - Only a Strong match is picked. Possible and Weak stay a human choice.
// - Landlines and pagers are never used. Wireless first, then numbers of
//   unknown type, then VoIP, each in the order the site listed them.
// - Numbers CS already marked bad (wrong number, undeliverable...) are skipped.
// - A number CS reached the customer on before ("verified") is tried first and
//   needs no check.
// - Numbers are checked one by one (IPQualityScore). An invalid, inactive or
//   landline answer moves on to the next number. The first active number wins;
//   when none is known active, the first number not ruled out is used.

import { isUsablePhoneKind, phoneKindRank, type RankedPerson } from "./people-match.ts";

/** Numbers checked automatically per lead, at most. */
export const MAX_AUTO_CHECKS = 3;

/**
 * The automatic IPQualityScore active-line check, used by the smart pick in
 * apify-webhook / batch-enricher and when Lead Details opens. Off for now: the
 * free plan is used up. While off, a Strong match's best wireless number is
 * used as it is (Veriphone still gives the line type on the server, so a
 * landline is never picked) and counts as Ready. The Check line button still
 * asks IPQualityScore when someone presses it.
 */
export const AUTO_ACTIVE_CHECK = false;

/**
 * A picked number of wireless type, from the lookup or from Veriphone. The line
 * check wins when it says VoIP: the lookup site's own type can be out of date.
 */
export function isWirelessPick(
  kind: string | null | undefined,
  lineType: string | null | undefined,
): boolean {
  if (/voip/i.test(lineType ?? "")) return false;
  return /^wireless$/i.test(kind ?? "") || /^wireless$/i.test(lineType ?? "");
}

export type PickPhone = { digits: string; formatted: string; kind: string | null };

/** What the active-line check said about one number (phone_active_checks row). */
export type PhoneCheck = {
  digits: string;
  valid: boolean;
  active: boolean | null;
  active_status?: string | null;
  line_type: string | null;
  carrier?: string | null;
  /** Who answered: IPQualityScore (active and line type) or Veriphone (line type only). */
  source?: "ipqs" | "veriphone";
};

export type PickStatus =
  /** The picked number was checked and is active. */
  | "active"
  /** CS reached the customer on the picked number before. */
  | "verified"
  /** The picked number was checked, but the service could not tell. */
  | "unknown"
  /** The picked number was not checked (service off, limit used, or not yet). */
  | "unchecked"
  /** Every usable number was ruled out. */
  | "none_active"
  /** The best person has only landlines, or no numbers. */
  | "no_mobile";

export type SmartPick = {
  person: RankedPerson;
  /** Usable numbers in the order they are tried. */
  phones: PickPhone[];
};

export type PickResult = {
  phone: PickPhone | null;
  status: PickStatus;
  check: PhoneCheck | null;
  /** Numbers skipped because the check ruled them out. */
  skipped: PickPhone[];
};

/** The one Strong person to use, with their usable numbers (verified first), or null. */
export function smartPick(
  ranked: RankedPerson[],
  bad: ReadonlySet<string> = new Set(),
  verified: ReadonlySet<string> = new Set(),
) {
  const best = ranked[0];
  if (!best || best.label !== "Strong") return null;
  const phones = best.phones
    .filter((p) => isUsablePhoneKind(p.kind) && !bad.has(p.digits))
    .map((p, i) => ({ p, i }))
    .sort(
      (a, b) =>
        Number(verified.has(b.p.digits)) - Number(verified.has(a.p.digits)) ||
        phoneKindRank(a.p.kind) - phoneKindRank(b.p.kind) ||
        a.i - b.i,
    )
    .map(({ p }) => p);
  return { person: best, phones } satisfies SmartPick;
}

/** True when a check rules the number out: invalid, not active, or a landline. */
export function ruledOut(check: PhoneCheck | null | undefined): boolean {
  if (!check) return false;
  return !check.valid || check.active === false || !isUsablePhoneKind(check.line_type);
}

/** The next number worth checking, or null when done. */
export function nextToCheck(
  phones: PickPhone[],
  checks: ReadonlyMap<string, PhoneCheck>,
  maxChecks = MAX_AUTO_CHECKS,
): PickPhone | null {
  if (
    phones.some((p) => checks.get(p.digits)?.active === true && !ruledOut(checks.get(p.digits)))
  ) {
    return null;
  }
  const done = phones.filter((p) => checks.has(p.digits)).length;
  if (done >= maxChecks) return null;
  return phones.find((p) => !checks.has(p.digits)) ?? null;
}

/** The number to use, given the checks so far. */
export function choosePhone(
  phones: PickPhone[],
  checks: ReadonlyMap<string, PhoneCheck>,
): PickResult {
  if (!phones.length) return { phone: null, status: "no_mobile", check: null, skipped: [] };
  const skipped = phones.filter((p) => ruledOut(checks.get(p.digits)));
  const active = phones.find(
    (p) => checks.get(p.digits)?.active === true && !ruledOut(checks.get(p.digits)),
  );
  if (active) {
    return { phone: active, status: "active", check: checks.get(active.digits)!, skipped };
  }
  const open = phones.find((p) => !ruledOut(checks.get(p.digits)));
  if (!open) return { phone: null, status: "none_active", check: null, skipped };
  const check = checks.get(open.digits) ?? null;
  return { phone: open, status: check ? "unknown" : "unchecked", check, skipped };
}

/**
 * Checks numbers in order until one is active (at most maxChecks), then
 * chooses. `check` returns null when the service cannot answer (not set up,
 * limit used, down); checking stops there and the choice is made without it.
 * `stopWhen` ends the checks early on an answer that settles the pick (a
 * Veriphone "mobile", which can never say active, so checking on only spends).
 */
export async function pickWithChecks(
  phones: PickPhone[],
  check: (digits: string) => Promise<PhoneCheck | null>,
  maxChecks = MAX_AUTO_CHECKS,
  stopWhen?: (answer: PhoneCheck) => boolean,
): Promise<PickResult & { checks: PhoneCheck[] }> {
  const checks = new Map<string, PhoneCheck>();
  for (;;) {
    const next = nextToCheck(phones, checks, maxChecks);
    if (!next) break;
    const answer = await check(next.digits);
    if (!answer) break;
    checks.set(next.digits, answer);
    if (stopWhen?.(answer)) break;
  }
  return { ...choosePhone(phones, checks), checks: [...checks.values()] };
}

/** Short text for the dialog and the panel, e.g. "Wireless · Active". */
export function pickSummary(result: Pick<PickResult, "phone" | "status" | "check" | "skipped">) {
  const parts: string[] = [];
  if (result.phone?.kind) parts.push(result.phone.kind);
  if (result.status === "active") parts.push("Active");
  else if (result.status === "verified") parts.push("Verified: CS reached this customer before");
  else if (result.status === "unknown" && result.check?.source === "veriphone") {
    parts.push("Line type from Veriphone, active not checked");
  } else if (result.status === "unknown") parts.push("Couldn't tell if active");
  else if (result.status === "unchecked") parts.push("Not checked yet");
  else if (result.status === "none_active") parts.push("No active mobile number");
  else if (result.status === "no_mobile") parts.push("Landline only, not used");
  if (result.check?.carrier) parts.push(result.check.carrier);
  if (result.skipped.length) {
    parts.push(
      `skipped ${result.skipped.length} inactive number${result.skipped.length === 1 ? "" : "s"}`,
    );
  }
  return parts.join(" · ");
}
