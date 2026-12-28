import { describe, expect, it } from "vitest";
import {
  parseAiMatureBotUser,
  parseAiMatureComparison,
  parseAiMatureDaily,
  parseAiMatureStatus,
  rateText,
  sortedCounts,
  withBotUser,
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

describe("bot user and day by day", () => {
  const bot = { userId: "b", name: "AI" };
  const row = {
    user_id: "u",
    user_name: "Ann",
    user_email: null,
    forwarded_count: 3,
    status_counts: {},
  };

  it("reads the bot user, or null", () => {
    expect(parseAiMatureBotUser({ userId: "b", name: "AI" })).toEqual(bot);
    expect(parseAiMatureBotUser(null)).toBeNull();
  });

  it("always lists the bot, once", () => {
    expect(withBotUser([row], bot)[1]).toMatchObject({ user_id: "b", forwarded_count: 0 });
    const own = [{ ...row, user_id: "b" }];
    expect(withBotUser(own, bot)).toBe(own);
    expect(withBotUser([row], null)).toHaveLength(1);
  });

  it("drops rows without a day and keeps counts safe", () => {
    expect(parseAiMatureDaily([{ day: "2026-12-28", strong: 5, sent: "x" }, {}])).toEqual([
      {
        day: "2026-12-28",
        strong: 5,
        sent: 0,
        leftForTeam: 0,
        reached: 0,
        interested: 0,
        badNumber: 0,
      },
    ]);
    expect(parseAiMatureDaily(null)).toEqual([]);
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
