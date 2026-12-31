// How raw leads are grouped for the AI. Every call carries the whole sorting
// prompt, so a call with two posts costs nearly as much as one with ten.
export const AI_BATCH_SIZE = 10;
const MAX_ROWS = 50;
/** A post never waits longer than this for its batch to fill up. */
const MAX_WAIT_MS = 5 * 60_000;

export type WaitingRow = { row_key: string; waiting_since: string | null };

/**
 * The rows one scheduled run sends, from a newest-first list: whole batches of
 * the longest-waiting posts, plus the rest once one of them has waited enough.
 */
export function pickSweepRows(rows: WaitingRow[], now: number): string[] {
  const since = (row: WaitingRow) => Date.parse(row.waiting_since ?? "") || 0;
  const oldestFirst = rows.slice(0, MAX_ROWS).sort((a, b) => since(a) - since(b));
  const full = fullBatches(oldestFirst);
  const rest = oldestFirst.slice(full.length);
  const send = rest.length && now - since(rest[0]) >= MAX_WAIT_MS ? oldestFirst : full;
  return send.map((row) => row.row_key);
}

export function fullBatches<T>(items: T[]): T[] {
  return items.slice(0, items.length - (items.length % AI_BATCH_SIZE));
}

/** Error text for an empty OpenAI balance; friendlyError explains it to people. */
export const NO_CREDITS = "OPENAI_NO_CREDITS";

/** How long an open Raw Leads page rests after its automatic check fails. */
export function autoCheckPauseMs(error: unknown): number {
  return error instanceof Error && error.message.includes(NO_CREDITS) ? 15 * 60_000 : 60_000;
}
