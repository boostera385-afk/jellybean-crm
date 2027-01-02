import { describe, expect, it } from "vitest";
import { minutesText, parseAiMatureTest, TEST_ROWS } from "./ai-mature-ui";

describe("parseAiMatureTest", () => {
  it("is null when no test was started", () => {
    expect(parseAiMatureTest(null)).toBeNull();
    expect(parseAiMatureTest({})).toBeNull();
  });

  it("reads the groups and survives missing parts", () => {
    const t = parseAiMatureTest({
      startedAt: "2027-01-02T10:00:00Z",
      stoppedAt: null,
      bot: { leads: 100, costUsd: 0.34, lookupMinutes: 1.9, outcomes: { forwarded: 17 } },
    });
    expect(t).toMatchObject({ stoppedAt: null, team: { leads: 0, lookupMinutes: null } });
    const show = (label: string) => TEST_ROWS.find((r) => r.label === label)!.value(t!.bot);
    expect(show("Forwarded to CS")).toBe("17 of 100 (17%)");
    expect(show("Apify cost per forwarded lead (estimate)")).toBe("$0.020");
    expect(show("Yes to CS (typical)")).toBe("—");
  });
});

describe("minutesText", () => {
  it("uses hours from 90 minutes", () => {
    expect([null, 2.3, 90].map(minutesText)).toEqual(["—", "2.3 min", "1.5 h"]);
  });
});
