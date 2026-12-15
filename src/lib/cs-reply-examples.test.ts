import { describe, expect, it } from "vitest";
import { DELIVERY_LABELS, teachableProblem } from "./cs-reply-examples";

const draft =
  "Hi Dana, this is Priya. I saw that you are looking for a dryer repair service. Could you kindly let me know what issue you are facing with the dryer and your availability, so I can check the schedule for a visit?";

describe("teach the AI", () => {
  it("lets a normal first-reply fix be taught", () => {
    expect(
      teachableProblem({ draft, corrected: draft.replace("your availability", "the brand") }),
    ).toBeNull();
  });

  it("says plainly why a fix can't teach the AI", () => {
    expect(teachableProblem({ draft, corrected: draft })).toMatch(/same as the AI draft/);
    expect(teachableProblem({ draft, corrected: "Call me at 555 1234" })).toMatch(
      /usual first-reply form/,
    );
    expect(
      teachableProblem({
        draft,
        corrected: draft.replace("the brand", "").replace("?", " 5551234?"),
      }),
    ).toMatch(/number, email or link/);
  });

  it("flags delivery states that need a second look", () => {
    expect(DELIVERY_LABELS.exact.caution).toBe(false);
    expect(DELIVERY_LABELS.differs.caution).toBe(true);
  });
});
