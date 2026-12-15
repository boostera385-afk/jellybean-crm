import type { ReplyReason } from "./cs-reply-review";

/** A fix CS made to an AI draft, as listed in "Teach the AI". */
export type ReplyExample = {
  review_id: string;
  lead_id: string;
  service: string | null;
  approved_at: string;
  draft: string;
  corrected: string;
  score: number | null;
  reasons: ReplyReason[];
  note: string | null;
  delivery: ReplyExampleDelivery;
  status: ReplyExampleStatus;
  decided_at: string | null;
};

export type ReplyExampleStatus = "pending" | "approved" | "skipped";
export type ReplyExampleDelivery = "exact" | "differs" | "not_delivered" | "not_linked";

/** Every fix teaches the AI unless a lead skips it, so there are two lists. */
export const EXAMPLE_TABS: { status: ReplyExampleStatus; label: string }[] = [
  { status: "pending", label: "Teaching the AI" },
  { status: "skipped", label: "Skipped" },
];

/** What the delivery state means for using the fix, in plain words. */
export const DELIVERY_LABELS: Record<ReplyExampleDelivery, { text: string; caution: boolean }> = {
  exact: { text: "Sent in Quo exactly as approved", caution: false },
  differs: { text: "Sent in Quo with different wording: check which is right", caution: true },
  not_delivered: { text: "Linked in Quo but not delivered yet", caution: true },
  not_linked: { text: "Not linked to a Quo message yet", caution: true },
};

/**
 * Whether a fix is safe to teach: the approved reply must still be a normal
 * first reply with no contact details, or the composer will ignore it anyway.
 * Mirrors usableCorrection in cs-compose-examples.ts, before names are masked.
 */
export function teachableProblem(example: Pick<ReplyExample, "draft" | "corrected">) {
  const text = example.corrected.trim();
  if (!text || text === example.draft.trim()) return "The reply is the same as the AI draft.";
  if (text.length > 600) return "The reply is too long to use as an example.";
  if (!/^Hi\b/.test(text) || !/\bCould you kindly\b/.test(text) || !/\?$/.test(text))
    return "The reply isn't in the usual first-reply form, so the AI won't use it.";
  if (/\d{3,}|@|https?:|www\./i.test(text))
    return "The reply holds a number, email or link, so the AI won't use it.";
  return null;
}
