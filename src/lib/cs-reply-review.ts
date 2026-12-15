export const REPLY_LIMIT = 2000;

export const REPLY_REASONS = {
  wrong_service: "Wrong service",
  missed_detail: "Missed detail",
  already_answered: "Already answered",
  wrong_question: "Wrong question",
  tone: "Wording or tone",
  other: "Other",
} as const;

export type ReplyReason = keyof typeof REPLY_REASONS;
export const REPLY_REASON_KEYS = Object.keys(REPLY_REASONS) as ReplyReason[];

/** When CS should pick each reason, shown beside the checkbox. */
export const REPLY_REASON_HINTS: Record<ReplyReason, string> = {
  wrong_service: "The draft named the wrong job or item, e.g. a dryer instead of a washer.",
  missed_detail: "The post said something useful that the draft left out of the opening.",
  already_answered: "The draft asked for something the customer had already given.",
  wrong_question: "The questions weren't the ones the team asks for this kind of job.",
  tone: "Same meaning, better words: grammar, phrasing or tone.",
  other: "Anything else. Explain it in a few words.",
};

/** Which part of the composer a reason points at, for the weekly review. */
export const REPLY_REASON_STAGES: Record<ReplyReason, string> = {
  wrong_service: "Opening: the AI's description of the job",
  missed_detail: "Opening: the AI's description of the job",
  already_answered: "Answer check: what the post already says",
  wrong_question: "Question list and team rules for this job",
  tone: "Wording and polish",
  other: "Read the notes",
};

/** Reasons across summary rows, most common first, with where to fix them. */
export function reasonTotals(rows: Pick<ReplyReviewSummary, "reasons">[]) {
  return REPLY_REASON_KEYS.map((reason) => ({
    reason,
    label: REPLY_REASONS[reason],
    stage: REPLY_REASON_STAGES[reason],
    count: rows.reduce((sum, row) => sum + (row.reasons[reason] ?? 0), 0),
  }))
    .filter((item) => item.count > 0)
    .sort((a, b) => b.count - a.count);
}

/**
 * The parts of a composer reply. CS no longer tags its edits by hand: the
 * server works out which parts of the AI draft CS changed.
 */
export const REPLY_PARTS = {
  greeting: "Greeting and names",
  opening: "Job description",
  questions: "Questions",
  ending: "Visit wording",
  other: "Whole reply",
} as const;

export type ReplyPart = keyof typeof REPLY_PARTS;
export const REPLY_PART_KEYS = Object.keys(REPLY_PARTS) as ReplyPart[];

/** Which part of the composer to look at when CS keeps changing a part. */
export const REPLY_PART_STAGES: Record<ReplyPart, string> = {
  greeting: "Greeting: the customer's and sender's names",
  opening: "Opening: the AI's description of the job",
  questions: "Question list and team rules for this job",
  ending: "Ending: visit or free estimate wording",
  other: "Read the changes: the draft didn't follow the usual layout",
};

/** Where each part of a composer draft starts, or null if the layout differs. */
function partBounds(draft: string): [ReplyPart, number][] | null {
  const opening = draft.search(/\bI saw that\b/i);
  const questions = draft.search(/\bCould you kindly\b/i);
  const ending = draft.search(/,?\s*so I can check the schedule\b/i);
  if (opening <= 0 || questions <= opening || ending <= questions) return null;
  return [
    ["greeting", 0],
    ["opening", opening],
    ["questions", questions],
    ["ending", ending],
  ];
}

/**
 * Which parts of the AI draft an edit changed. Words removed count where they
 * were; words added count in the part they were added to (at a boundary, the
 * part before it). A draft without the usual layout counts as "other".
 */
export function changedParts(draft: string, changes: ReplyChange[]): ReplyPart[] {
  if (!changes.some((change) => change.kind !== "unchanged")) return [];
  const bounds = partBounds(draft);
  if (!bounds) return ["other"];
  const partAt = (offset: number) => {
    let part = bounds[0][0];
    for (const [name, start] of bounds) if (offset >= start) part = name;
    return part;
  };
  const found = new Set<ReplyPart>();
  let cursor = 0;
  for (const change of changes) {
    if (change.kind === "unchanged") {
      cursor += change.text.length;
    } else if (change.kind === "removed") {
      const end = cursor + change.text.length;
      for (const [name, start] of bounds) {
        const next = bounds.find(([, other]) => other > start)?.[1] ?? Infinity;
        if (start < end && next > cursor) found.add(name);
      }
      cursor = end;
    } else if (change.text.trim()) {
      found.add(partAt(Math.max(cursor - 1, 0)));
    }
  }
  if (!found.size) found.add(partAt(Math.max(cursor - 1, 0)));
  return REPLY_PART_KEYS.filter((part) => found.has(part));
}

/** Changed parts across summary rows, most common first, with where to fix them. */
export function partTotals(rows: Pick<ReplyReviewSummary, "parts">[]) {
  return REPLY_PART_KEYS.map((part) => ({
    part,
    label: REPLY_PARTS[part],
    stage: REPLY_PART_STAGES[part],
    count: rows.reduce((sum, row) => sum + (row.parts?.[part] ?? 0), 0),
  }))
    .filter((item) => item.count > 0)
    .sort((a, b) => b.count - a.count);
}

export type ReplyHistory = {
  id: string;
  outcome: "as_is" | "edited" | "manual";
  approved_at: string;
  score: number | null;
  reasons: ReplyReason[];
  changed_parts?: ReplyPart[];
  final_text: string;
  original_text: string | null;
  quo_message_id: string | null;
  quo_status: string | null;
  quo_text: string | null;
  quo_sent_at: string | null;
};

export type ReplyReviewState = {
  text: string;
  updatedAt: string;
  runId: string | null;
  original: string | null;
  lastReviewId: string | null;
  approvedId: string | null;
  history: ReplyHistory[];
};

export type ReplyReviewSummary = {
  service: string | null;
  version: string;
  total: number;
  as_is: number;
  edited: number;
  average: number;
  accuracy: number;
  questions: number;
  wording: number;
  delivered: number;
  delivered_exact: number;
  reasons: Partial<Record<ReplyReason, number>>;
  parts?: Partial<Record<ReplyPart, number>>;
};

export type ReplyChange = { kind: "unchanged" | "added" | "removed"; text: string };

// Keep punctuation and spaces so the diff can reconstruct either exact text.
const tokens = (text: string) =>
  text.match(/[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*|\s+|[^\s]/gu) ?? [];

export function replyChanges(original: string, edited: string): ReplyChange[] {
  if (original === edited) return [{ kind: "unchanged", text: original }];
  const before = tokens(original);
  const after = tokens(edited);
  const changes: ReplyChange[] = [];
  function append(kind: ReplyChange["kind"], text: string) {
    if (!text) return;
    const last = changes.at(-1);
    if (last?.kind === kind) last.text += text;
    else changes.push({ kind, text });
  }

  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) {
    start++;
  }
  let endBefore = before.length;
  let endAfter = after.length;
  while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
    endBefore--;
    endAfter--;
  }
  append("unchanged", before.slice(0, start).join(""));

  const rows = endBefore - start;
  const cols = endAfter - start;
  const stride = cols + 1;
  // Bound interactive work for unusually long, punctuation-heavy pasted text.
  if (rows * cols > 160_000 || rows === 0 || cols === 0) {
    append("removed", before.slice(start, endBefore).join(""));
    append("added", after.slice(start, endAfter).join(""));
  } else {
    const lengths = new Uint16Array((rows + 1) * stride);
    for (let i = rows - 1; i >= 0; i--) {
      for (let j = cols - 1; j >= 0; j--) {
        const at = i * stride + j;
        lengths[at] =
          before[start + i] === after[start + j]
            ? 1 + lengths[at + stride + 1]
            : Math.max(lengths[at + stride], lengths[at + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < rows || j < cols) {
      if (i < rows && j < cols && before[start + i] === after[start + j]) {
        append("unchanged", before[start + i++]);
        j++;
      } else if (
        i < rows &&
        (j === cols || lengths[(i + 1) * stride + j] >= lengths[i * stride + j + 1])
      ) {
        append("removed", before[start + i++]);
      } else {
        append("added", after[start + j++]);
      }
    }
  }
  append("unchanged", before.slice(endBefore).join(""));
  return changes;
}

/** Words added and removed, for the short summary under the reply box. */
export function changeCounts(changes: ReplyChange[]) {
  const words = (text: string) => text.match(/\S+/g)?.length ?? 0;
  let added = 0;
  let removed = 0;
  for (const part of changes) {
    if (part.kind === "added") added += words(part.text);
    else if (part.kind === "removed") removed += words(part.text);
  }
  return { added, removed };
}

/** How a saved reply reads in the editor and its history. */
export function reviewLabel(row: Pick<ReplyHistory, "outcome" | "score">) {
  if (row.outcome === "manual") return "Reply saved";
  const how = row.outcome === "as_is" ? "Approved as is" : "Approved with edits";
  return row.score === null ? how : `${how} · ${row.score}/10`;
}

export function replyTextMatches(approved: string, sent: string) {
  return approved.replace(/\r\n/g, "\n").trim() === sent.replace(/\r\n/g, "\n").trim();
}
