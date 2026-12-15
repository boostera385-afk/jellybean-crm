import { describe, expect, it } from "vitest";
import {
  REPLY_REASON_HINTS,
  changeCounts,
  changedParts,
  partTotals,
  reviewLabel,
  REPLY_REASON_KEYS,
  REPLY_REASON_STAGES,
  reasonTotals,
  replyChanges,
  replyTextMatches,
} from "./cs-reply-review";

describe("reply edits", () => {
  it("counts the words added and removed for the edit summary", () => {
    const changes = replyChanges(
      "Hi Ana, can you share a picture of the room?",
      "Hi Ana, can you share two pictures of the back window?",
    );
    expect(changeCounts(changes)).toEqual({ added: 4, removed: 3 });
    expect(changeCounts(replyChanges("Same text", "Same text"))).toEqual({ added: 0, removed: 0 });
  });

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

describe("changed parts", () => {
  const draft =
    "Hi Casey, this is Alex. I saw that you are looking for a dryer repair service. Could you kindly let me know what issue you are facing with the dryer and your availability, so I can check the schedule for a visit?";
  const parts = (final: string) => changedParts(draft, replyChanges(draft, final));

  it("finds the part CS changed without asking CS", () => {
    expect(parts(draft)).toEqual([]);
    expect(parts(draft.replace("Casey", "Kasey"))).toEqual(["greeting"]);
    expect(parts(draft.replace("dryer repair", "washer repair"))).toEqual(["opening"]);
    expect(parts(draft.replace("your availability", "the brand of the dryer"))).toEqual([
      "questions",
    ]);
    expect(parts(draft.replace("a visit?", "a free estimate visit?"))).toEqual(["ending"]);
  });

  it("counts words added at a boundary in the part before it", () => {
    expect(parts(draft.replace("service. Could", "service that won't heat. Could"))).toEqual([
      "opening",
    ]);
    expect(parts(draft.replace("availability, so", "availability and address, so"))).toEqual([
      "questions",
    ]);
  });

  it("lists every part an edit touches, in reply order", () => {
    expect(
      parts(draft.replace("dryer repair", "washer repair").replace("a visit?", "a quick visit?")),
    ).toEqual(["opening", "ending"]);
  });

  it("calls an unusual draft 'other'", () => {
    expect(
      changedParts("Thanks, see you soon", replyChanges("Thanks, see you soon", "Thanks!")),
    ).toEqual(["other"]);
  });

  it("totals parts across services and labels saved replies", () => {
    expect(
      partTotals([{ parts: { questions: 2 } }, { parts: { questions: 1, ending: 2 } }]).map(
        (item) => [item.part, item.count],
      ),
    ).toEqual([
      ["questions", 3],
      ["ending", 2],
    ]);
    expect(reviewLabel({ outcome: "edited", score: null })).toBe("Approved with edits");
    expect(reviewLabel({ outcome: "as_is", score: 10 })).toBe("Approved as is · 10/10");
    expect(reviewLabel({ outcome: "manual", score: null })).toBe("Reply saved");
  });
});
