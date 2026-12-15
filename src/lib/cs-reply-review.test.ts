import { describe, expect, it } from "vitest";
import {
  REPLY_REASON_HINTS,
  REPLY_REASON_KEYS,
  REPLY_REASON_STAGES,
  reasonTotals,
  replyChanges,
  replyTextMatches,
} from "./cs-reply-review";

describe("reply edits", () => {
  it("highlights replacements without marking the unchanged words", () => {
    const original = "Hi Ana, can you share a picture of the room?";
    const final = "Hi Ana, can you share a picture of the window?";
    expect(replyChanges(original, final)).toEqual([
      { kind: "unchanged", text: "Hi Ana, can you share a picture of the " },
      { kind: "removed", text: "room" },
      { kind: "added", text: "window" },
      { kind: "unchanged", text: "?" },
    ]);
  });

  it("preserves the exact Unicode, whitespace and punctuation of both versions", () => {
    const original = "Hi Zoë,\n  Did you get it? ☺";
    const final = "Hi Zoë,\nDid you get this? 🙂";
    const diff = replyChanges(original, final);
    expect(
      diff
        .filter((part) => part.kind !== "added")
        .map((part) => part.text)
        .join(""),
    ).toBe(original);
    expect(
      diff
        .filter((part) => part.kind !== "removed")
        .map((part) => part.text)
        .join(""),
    ).toBe(final);
    expect(replyTextMatches(" Hi Zoë,\r\nThanks. ", "Hi Zoë,\nThanks.")).toBe(true);
    expect(replyTextMatches("Hi Zoë,\nThanks.", "Hi Zoë,\nThank you.")).toBe(false);
  });
});

describe("where to fix", () => {
  it("adds reasons across services, most common first, with the stage to change", () => {
    const totals = reasonTotals([
      { reasons: { wrong_question: 2, tone: 1 } },
      { reasons: { wrong_question: 1, already_answered: 2 } },
    ]);
    expect(totals.map((item) => [item.reason, item.count])).toEqual([
      ["wrong_question", 3],
      ["already_answered", 2],
      ["tone", 1],
    ]);
    expect(totals[0].stage).toBe("Question list and team rules for this job");
  });

  it("gives every reason a hint and a stage", () => {
    for (const reason of REPLY_REASON_KEYS) {
      expect(REPLY_REASON_HINTS[reason]).toBeTruthy();
      expect(REPLY_REASON_STAGES[reason]).toBeTruthy();
    }
  });
});
