import { formatPKT } from "@/lib/timezone";

/** One row of raw_lead_earlier_posts(): other posts by maybe the same customer. */
export interface EarlierPosts {
  raw_id: string;
  earlier_posts: number;
  last_posted_at: string;
  last_category: string | null;
  last_claimed: boolean;
  /** Null when someone else is working on that lead. */
  last_text: string | null;
}

const STATUS: Record<string, string> = {
  forwarded: "Forwarded",
  not_found: "Number not found",
  wrong: "Wrong post",
  duplicate: "Duplicate",
  set_aside: "Set aside",
};

export function earlierPostStatus(earlier: EarlierPosts): string {
  if (earlier.last_category) return STATUS[earlier.last_category] ?? earlier.last_category;
  return earlier.last_claimed ? "Assigned" : "New";
}

/** "Maybe the same customer: 2 earlier posts. Latest: Forwarded, Dec 20." */
export function earlierPostsSummary(earlier: EarlierPosts): string {
  const n = earlier.earlier_posts;
  const day = formatPKT(earlier.last_posted_at, { month: "short", day: "numeric" });
  return `Maybe the same customer: ${n} earlier post${n === 1 ? "" : "s"}. Latest: ${earlierPostStatus(earlier)}, ${day}.`;
}

// Raised by uq_qualified_leads_one_per_raw_lead: someone forwarded this raw lead
// a moment ago, or the button was pressed twice.
export function isAlreadyForwarded(error: unknown): boolean {
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === "string" && message.includes("uq_qualified_leads_one_per_raw_lead");
}
