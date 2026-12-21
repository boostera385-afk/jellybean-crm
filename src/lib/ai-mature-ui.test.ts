import { describe, expect, it } from "vitest";
import {
  parseAiMatureComparison,
  parseAiMatureStatus,
  rateText,
  sortedCounts,
} from "./ai-mature-ui";

describe("parseAiMatureComparison", () => {
  it("keeps counts as safe numbers and fills what is missing", () => {
    const r = parseAiMatureComparison({
      botName: "ND Ai mature 21 Dec",
      bot: { forwarded: "4", reached: 2, badNumber: -1, byStatus: { interested: "2", x: "bad" } },
      leftForTeam: { total: 3, byReason: { weak_match: 3 } },
    });
    expect(r.botName).toBe("ND Ai mature 21 Dec");
    expect(r.bot).toMatchObject({ forwarded: 4, reached: 2, badNumber: 0 });
    expect(r.bot.byStatus).toEqual({ interested: 2, x: 0 });
    expect(r.team.forwarded).toBe(0);
    expect(r.leftForTeam).toMatchObject({ total: 3, byReason: { weak_match: 3 }, teamResult: {} });
    expect(parseAiMatureComparison(null).bot.forwarded).toBe(0);
  });
});

describe("parseAiMatureStatus", () => {
  it("defaults to off with a limit of 100", () => {
    expect(parseAiMatureStatus(undefined)).toMatchObject({
      enabled: false,
      limit: 100,
      botFound: false,
    });
    expect(parseAiMatureStatus({ enabled: true, limit: 50, botFound: true })).toMatchObject({
      enabled: true,
      limit: 50,
      botFound: true,
    });
  });
});

describe("rateText and sortedCounts", () => {
  it("shows a share, or a dash with nothing to divide by", () => {
    expect(rateText(3, 12)).toBe("3 of 12 (25%)");
    expect(rateText(0, 0)).toBe("—");
  });

  it("drops zeros and sorts largest first", () => {
    expect(sortedCounts({ a: 1, b: 0, c: 5 })).toEqual([
      ["c", 5],
      ["a", 1],
    ]);
  });
});
