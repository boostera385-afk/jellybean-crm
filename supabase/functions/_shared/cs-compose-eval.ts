/**
 * Turns fixes a CS lead approved into evaluation cases, and splits them into
 * a tuning set and a held-out test set by lead, so the same customer never
 * informs both. Used by scripts/export-reply-examples.ts.
 *
 * No database, env or SDK imports.
 */
import type { AskIntent } from "./cs-ask-catalogue-types.ts";
import { intentOf } from "./cs-compose-review.ts";
import { maskNames, SEED_CORRECTIONS } from "./cs-compose-examples.ts";
import type { ComposerEvalCase, ComposerInput } from "./cs-composer.ts";

/** The asks of a first reply: "share X and let me know Y" -> [X, Y]. */
export function splitAsks(message: string): string[] {
  const body = /Could you kindly (.+?)(?:,\s*so I can check\b|\?\s*$)/i.exec(message)?.[1];
  if (!body) return [];
  return (
    body
      // The second verb is often left out: "... with your dryer and the brand
      // name of the dryer", "a picture of the door and your complete address".
      .split(
        /\s+and\s+(?=(?:share|let me know|send|tell|confirm|provide|upload|your (?:complete |full )?(?:address|availability)|the (?:complete pickup|brand|size|model))\b)/i,
      )
      .map((ask) => ask.trim())
      .filter(Boolean)
  );
}

/** The kinds of question CS settled on, or null when one can't be read. */
export function questionKeys(message: string): AskIntent[] | null {
  const asks = splitAsks(message);
  if (!asks.length) return null;
  const keys = asks.map(intentOf);
  return keys.every((key): key is AskIntent => key !== null) ? keys : null;
}

/** Phone numbers and emails out of text that leaves the database. */
export function redact(text: string): string {
  return text
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "[email]")
    .replace(/\+?\d[\d\s().-]{6,}\d/g, "[number]");
}

/** Stable split: about one lead in five is held out for testing. */
export function isHeldOut(leadId: string): boolean {
  let hash = 0;
  for (const char of leadId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash % 5 === 0;
}

export type ApprovedExport = {
  review_id: string;
  lead_id: string;
  service: string | null;
  draft: string;
  corrected: string;
  customer_name: string | null;
  input_snapshot: Record<string, unknown> | null;
};

const str = (value: unknown) => (typeof value === "string" ? redact(value) : null);

/** One approved fix as an evaluation case: the lead as the AI saw it, and
 *  the questions CS settled on. */
export function toEvalCase(row: ApprovedExport): ComposerEvalCase & { expected: string } {
  const snap = row.input_snapshot ?? {};
  const notes = Array.isArray(snap.notes) ? snap.notes.filter((n) => typeof n === "string") : [];
  const input: ComposerInput = {
    customerName: "Casey",
    service: row.service,
    postText: str(snap.postText),
    context: str(snap.context),
    reference: str(snap.reference),
    mainArea: str(snap.mainArea),
    subArea: str(snap.subArea),
    notes: notes.map((note) => redact(note as string)),
    imageCount: typeof snap.imageCount === "number" ? snap.imageCount : 0,
  };
  const expected = maskNames(row.corrected, row.customer_name);
  const keys = questionKeys(expected);
  return {
    name: `approved fix ${row.review_id.slice(0, 8)}: ${row.service ?? "service not set"}`,
    input,
    expected,
    holdOut: [expected],
    ...(keys ? { expectedKeys: keys } : {}),
  };
}

/** OpenAI chat fine-tuning format, for later: one line per approved fix. */
export function toFineTuneLine(row: ApprovedExport, system: string): string {
  const evalCase = toEvalCase(row);
  return JSON.stringify({
    messages: [
      { role: "system", content: system },
      { role: "user", content: JSON.stringify({ lead: evalCase.input }) },
      { role: "assistant", content: evalCase.expected },
    ],
  });
}

/**
 * Review options for one evaluation case. A case never sees its own answer among
 * the examples: "team correction N" hides seed correction N, other cases list
 * theirs in `holdOut`. "low" tries the cheaper review; the live one is medium.
 */
export function evalReview(test: ComposerEvalCase, effort?: unknown) {
  const seed = /^team correction (\d+):/.exec(test.name ?? "");
  const own = seed ? SEED_CORRECTIONS[Number(seed[1]) - 1]?.corrected : undefined;
  return {
    holdOut: [...(test.holdOut ?? []), ...(own ? [own] : [])],
    effort: effort === "low" ? ("low" as const) : ("medium" as const),
  };
}
