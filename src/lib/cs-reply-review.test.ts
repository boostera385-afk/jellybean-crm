import { describe, expect, it } from "vitest";
import { replyChanges, replyTextMatches } from "./cs-reply-review";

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
