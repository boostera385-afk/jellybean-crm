import { describe, expect, it } from "vitest";
import {
  evalReview,
  isHeldOut,
  questionKeys,
  redact,
  splitAsks,
  toEvalCase,
  toFineTuneLine,
} from "../../supabase/functions/_shared/cs-compose-eval";
import { SEED_CORRECTIONS } from "../../supabase/functions/_shared/cs-compose-examples";
import { scoreComposeReply } from "../../supabase/functions/_shared/cs-composer";

const corrected =
  "Hi Dana, this is Priya. I saw that you are looking for a moving service. Could you kindly share pictures of the items that need to be moved and the complete pickup and drop off addresses, so I can check the schedule for a visit?";
const dryer =
  "Hi Dana, this is Priya. I saw that you are looking for a dryer repair service. Could you kindly let me know what issue you are facing with the dryer and share the brand name of the dryer, so I can check the schedule for a visit?";

describe("approved fixes as evaluation cases", () => {
  it("splits asks on 'and' only before a new ask", () => {
    expect(splitAsks(corrected)).toEqual([
      "share pictures of the items that need to be moved",
      "the complete pickup and drop off addresses",
    ]);
    expect(questionKeys(corrected)).toEqual(["PHOTO", "ADDRESS"]);
    expect(splitAsks(dryer)).toEqual([
      "let me know what issue you are facing with the dryer",
      "share the brand name of the dryer",
    ]);
    expect(questionKeys(dryer)).toEqual(["PROBLEM", "BRAND/MODEL"]);
    expect(questionKeys("Thanks!")).toBeNull();
    // The team often leaves the second verb out.
    expect(questionKeys(dryer.replace("and share the brand", "and the brand"))).toEqual([
      "PROBLEM",
      "BRAND/MODEL",
    ]);
    expect(splitAsks("Could you kindly share the length and height of the fence?")).toHaveLength(1);
  });

  it("removes phone numbers and emails", () => {
    expect(redact("Call 555-123-4567 or mail a@b.com")).toBe("Call [number] or mail [email]");
  });

  it("splits by lead, so one customer is never in both sets", () => {
    const ids = Array.from({ length: 200 }, (_, i) => `lead-${i}`);
    const held = ids.filter(isHeldOut).length;
    expect(held).toBeGreaterThan(20);
    expect(held).toBeLessThan(80);
    expect(isHeldOut("lead-7")).toBe(isHeldOut("lead-7"));
  });

  it("builds a case that hides its own answer and checks CS's questions", () => {
    const row = {
      review_id: "40000000-0000-4000-8000-000000000001",
      lead_id: "lead-1",
      service: "Dryer Repair",
      draft: dryer,
      corrected: dryer,
      customer_name: "Dana Lee",
      input_snapshot: { postText: "Dryer won't heat, call 555 123 4567", notes: ["ok"] },
    };
    const evalCase = toEvalCase(row);
    expect(evalCase.input?.postText).toBe("Dryer won't heat, call [number]");
    expect(evalCase.expected).toMatch(/^Hi \{name\}, this is \{agent\}\./);
    expect(evalCase.holdOut).toEqual([evalCase.expected]);
    expect(evalCase.expectedKeys).toEqual(["PROBLEM", "BRAND/MODEL"]);
    expect(scoreComposeReply(evalCase, dryer, ["BRAND/MODEL", "PROBLEM"]).pass).toBe(true);
    expect(scoreComposeReply(evalCase, dryer, ["PROBLEM", "AVAILABILITY"])).toMatchObject({
      pass: false,
      questionsMatchCs: false,
    });
    const line = JSON.parse(toFineTuneLine(row, "system"));
    expect(line.messages.map((m: { role: string }) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
    ]);
  });
});

describe("review settings for an evaluation case", () => {
  it("hides the team's own answer from the case it belongs to", () => {
    expect(evalReview({ name: "team correction 2: Garage Door Repair" }).holdOut).toEqual([
      SEED_CORRECTIONS[1].corrected,
    ]);
    expect(evalReview({ name: "another case", holdOut: ["its answer"] }).holdOut).toEqual([
      "its answer",
    ]);
  });

  it("uses the live setting unless the low one is asked for", () => {
    expect(evalReview({}).effort).toBe("medium");
    expect(evalReview({}, "low").effort).toBe("low");
    expect(evalReview({}, "anything else").effort).toBe("medium");
  });
});
