import { describe, expect, it } from "vitest";
import { friendlyError } from "./error-messages";

describe("friendlyError for AI credits", () => {
  it("explains empty OpenAI credits in plain words", () => {
    expect(friendlyError(new Error("OPENAI_NO_CREDITS"))).toBe(
      "OpenAI credits have run out, so AI is paused. Ask an admin to add credits.",
    );
  });
});
