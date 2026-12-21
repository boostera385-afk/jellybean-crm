// Smart pick for found leads, shared by apify-webhook (results of a run) and
// batch-enricher (answers from the People Book). The database is passed in,
// so vitest covers it through both handlers.
//
// For a Strong match: numbers CS marked bad are dropped, a number CS reached
// the customer on before is used as is ("verified"), else the mobile numbers
// are checked with IPQualityScore one by one. When IPQualityScore cannot
// answer, the reason is stored (check_error) and Veriphone gives the line type
// instead, so a landline is still never picked. Nothing is forwarded.

import {
  ACTIVE_CHECK_FAILURE_TEXT,
  type ActiveCheckFailure,
  type ActiveCheckStore,
  activeLineCheckResult,
} from "./active-line-check.ts";
import type { ClaimedLead, LeadResult } from "./lead-enrichment.ts";
import { type LineTypeStore, phoneCheckFromLine, veriphoneLineCheck } from "./line-type-check.ts";
import {
  AUTO_ACTIVE_CHECK,
  isWirelessPick,
  MAX_AUTO_CHECKS,
  type PhoneCheck,
  pickSummary,
  pickWithChecks,
  ruledOut,
  smartPick,
  type PickStatus,
} from "./lookup-pick.ts";
import { rankPeople, type MatchLabel, type PastedPerson } from "./people-match.ts";

export type NumberVerdict = "verified" | "blocked";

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
    /** Who settled the pick: IPQualityScore, Veriphone (line type only) or CS (verified). */
    check_source: "ipqs" | "veriphone" | "cs" | null;
    /** Why IPQualityScore did not answer (no_key, key_rejected, limit_reached...). */
    check_error: ActiveCheckFailure | null;
  } | null;
};

export type SmartStore = {
  /** CS verdicts for these numbers: verified (reached) or blocked (bad). */
  verdicts(digits: string[]): Promise<Map<string, NumberVerdict>>;
  /** The shared active-line cache (phone_active_checks). */
  checks: ActiveCheckStore;
  /** The shared line-type cache (phone_line_checks), for the Veriphone fallback. */
  lineTypes?: LineTypeStore;
  /** Writes the pick to a completed row: of this run, or answered from the book (null). */
  saveSmart(leadId: string, smart: SmartColumns, runId: string | null): Promise<void>;
};

export type SmartDeps = {
  env: (name: string) => string | undefined;
  store: SmartStore;
  fetch: typeof fetch;
  log?: (entry: Record<string, unknown>) => void;
  now?: () => Date;
  /** Ask IPQualityScore during the pick. Defaults to AUTO_ACTIVE_CHECK (off for now). */
  activeCheck?: boolean;
};

/** Ranks one lead's people, picks the number and checks it. */
export async function smartColumns(
  deps: SmartDeps,
  result: LeadResult,
  row: ClaimedLead,
  verdicts: ReadonlyMap<string, NumberVerdict>,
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
  const blocked = new Set([...verdicts].filter(([, v]) => v === "blocked").map(([d]) => d));
  const verified = new Set([...verdicts].filter(([, v]) => v === "verified").map(([d]) => d));
  const pick = smartPick(ranked, blocked, verified);
  if (!pick) return { ...base, best_phone: null, line_check: null };

  const first = pick.phones[0];
  if (first && verified.has(first.digits)) {
    const chosen = { phone: first, status: "verified" as const, check: null, skipped: [] };
    return {
      ...base,
      best_phone: first.digits,
      line_check: {
        status: "verified",
        summary: pickSummary(chosen),
        kind: first.kind,
        active: null,
        active_status: null,
        line_type: null,
        carrier: null,
        skipped: [],
        checked: 0,
        check_source: "cs",
        check_error: null,
      },
    };
  }

  const now = deps.now ?? (() => new Date());
  const ipqs = {
    apiKey: deps.env("IPQS_API_KEY"),
    monthlyLimit: deps.env("IPQS_MONTHLY_LIMIT"),
    store: deps.store.checks,
    fetch: deps.fetch,
    now,
  };
  const lineTypes = deps.store.lineTypes;
  const veriphone = lineTypes
    ? {
        apiKey: deps.env("VERIPHONE_API_KEY"),
        monthlyLimit: deps.env("VERIPHONE_AUTO_MONTHLY_LIMIT"),
        store: lineTypes,
        fetch: deps.fetch,
        now,
      }
    : null;
  let checkError: ActiveCheckFailure | null = null;
  const activeCheck = deps.activeCheck ?? AUTO_ACTIVE_CHECK;
  const check = async (digits: string): Promise<PhoneCheck | null> => {
    // IPQualityScore is skipped while the automatic check is off; Veriphone
    // still gives the line type, so a landline is never picked.
    if (activeCheck && !checkError) {
      const r = await activeLineCheckResult(ipqs, digits).catch(() => ({
        failure: "unavailable" as const,
      }));
      if ("check" in r) return { ...r.check, source: "ipqs" };
      checkError = r.failure;
    }
    if (!veriphone) return null;
    const line = await veriphoneLineCheck(veriphone, digits).catch(() => null);
    return line ? phoneCheckFromLine(line) : null;
  };
  const chosen = await pickWithChecks(
    pick.phones,
    check,
    MAX_AUTO_CHECKS,
    (answer) => answer.source === "veriphone" && !ruledOut(answer),
  );
  const error = checkError as ActiveCheckFailure | null;
  let summary = pickSummary(chosen);
  if (error && chosen.status !== "active") {
    summary += ` · Active check: ${ACTIVE_CHECK_FAILURE_TEXT[error]}`;
  }
  return {
    ...base,
    best_phone: chosen.phone?.digits ?? null,
    line_check: {
      status: chosen.status,
      summary,
      kind: chosen.phone?.kind ?? null,
      active: chosen.check?.active ?? null,
      active_status: chosen.check?.active_status ?? null,
      line_type: chosen.check?.line_type ?? null,
      carrier: chosen.check?.carrier ?? null,
      skipped: chosen.skipped.map((p) => p.formatted),
      checked: chosen.checks.length,
      check_source: chosen.check?.source ?? null,
      check_error: error,
    },
  };
}

/** Smart pick for every found lead; the number of ready leads. */
export async function smartPickRun(
  deps: SmartDeps,
  runId: string | null,
  results: LeadResult[],
  rows: ClaimedLead[],
): Promise<number> {
  const found = results.filter((r) => r.status === "completed");
  if (!found.length) return 0;
  const verdicts = await deps.store.verdicts([
    ...new Set(found.flatMap((r) => r.phones.map((p) => p.digits))),
  ]);
  const byId = new Map(rows.map((r) => [r.lead_id, r]));
  const picks = await Promise.all(
    found.map(async (r) => {
      const row = byId.get(r.leadId);
      if (!row) return null;
      const smart = await smartColumns(deps, r, row, verdicts);
      await deps.store.saveSmart(r.leadId, smart, runId);
      return smart;
    }),
  );
  const errors = picks.map((s) => s?.line_check?.check_error).filter(Boolean);
  if (errors.length) deps.log?.({ component: "smart-pick", runId, checkError: errors[0] });
  return picks.filter((s) => (s ? isReadyPick(s) : false)).length;
}

/**
 * Same rule as the lead_enrichments.ready column: a Strong match whose number
 * is active or CS-verified, or, while the automatic active check is off, a
 * wireless number the check did not rule out.
 */
export function isReadyPick(s: SmartColumns): boolean {
  if (s.best_match !== "Strong" || !s.best_phone) return false;
  const lc = s.line_check;
  if (lc?.status === "active" || lc?.status === "verified") return true;
  return (
    (lc?.status === "unknown" || lc?.status === "unchecked") &&
    lc.active !== false &&
    isWirelessPick(lc.kind, lc.line_type)
  );
}
