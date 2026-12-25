import { describe, expect, it } from "vitest";
import { earlierPostsSummary, isAlreadyForwarded, type EarlierPosts } from "./earlier-posts";
import { friendlyError } from "./error-messages";

const earlier = (over: Partial<EarlierPosts> = {}): EarlierPosts => ({
  raw_id: "a",
  earlier_posts: 1,
  last_posted_at: "2026-12-20T10:00:00Z",
  last_category: "forwarded",
  last_claimed: true,
  last_text: null,
  ...over,
});

describe("earlier posts by maybe the same customer", () => {
  it("says how many, and what happened to the latest", () => {
    expect(earlierPostsSummary(earlier())).toBe(
      "Maybe the same customer: 1 earlier post. Latest: Forwarded, Dec 20.",
    );
    expect(earlierPostsSummary(earlier({ earlier_posts: 3, last_category: null }))).toBe(
      "Maybe the same customer: 3 earlier posts. Latest: Assigned, Dec 20.",
    );
  });
});

describe("a lead forwarded twice", () => {
  const error = {
    code: "23505",
    message: 'duplicate key value violates unique constraint "uq_qualified_leads_one_per_raw_lead"',
  };
  it("is recognised, and other repeated records are not", () => {
    expect(isAlreadyForwarded(error)).toBe(true);
    expect(isAlreadyForwarded({ message: "duplicate key value (other)" })).toBe(false);
    expect(isAlreadyForwarded(null)).toBe(false);
  });
  it("reads clearly wherever the error is shown", () => {
    expect(friendlyError(error)).toBe("This lead was already forwarded to CS.");
  });
});
