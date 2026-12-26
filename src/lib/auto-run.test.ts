import { describe, expect, it } from "vitest";
import {
  aboutTime,
  estimateMinutes,
  isOnline,
  itemShare,
  pickedOrder,
  problemOf,
  runAllOrder,
  runProgress,
  STATE_LABELS,
  talhaPc,
  limitedUntil,
  nextdoorNotice,
} from "./auto-run";

const T = Date.parse("2026-12-25T10:00:00Z");
const at = (minutes: number) => new Date(T + minutes * 60_000).toISOString();
const item = (state: string, minutes?: number) => ({
  state,
  posts: 2,
  started_at: minutes ? at(0) : null,
  finished_at: minutes ? at(minutes) : null,
});
const profile = (id: string, over = {}) => ({
  id,
  profile_name: id,
  group_name: null as string | null,
  profile_priority: "none",
  last_launched_at: null as string | null,
  is_active: true,
  ...over,
});

it("prefers Talha PC even when the testing PC is the only online one", () => {
  const testPc = { name: "Kashif PC", last_seen_at: at(0) };
  const dailyPc = { name: "Talha-PC", last_seen_at: null };
  expect(talhaPc([testPc, dailyPc], T)).toBe(dailyPc);
  expect(talhaPc([testPc], T)).toBeUndefined();
});

describe("progress", () => {
  it("counts, and guesses the time left from the profiles already done", () => {
    const items = [item("done", 10), item("done", 20), item("failed", 90), item("running")];
    expect(runProgress([...items, item("waiting"), item("waiting")], 2)).toMatchObject({
      total: 6,
      finished: 3,
      done: 2,
      failed: 1,
      active: 1,
      waiting: 2,
      posts: 12,
      percent: 50,
      minutesLeft: 30,
    });
    expect(runProgress([item("waiting")], 6).minutesLeft).toBe(26);
    expect(runProgress([], 6)).toMatchObject({ percent: 0, minutesLeft: 0 });
  });

  it("moves with every search, and is full only when all profiles are finished", () => {
    const running = { ...item("running"), progress: "9 of 12 · Search: Furniture assembly" };
    expect(runProgress([running], 6).percent).toBe(64);
    expect(runProgress([running], 6).minutesLeft).toBeCloseTo(9.4, 1);
    expect(runProgress([{ ...item("closing"), progress: null }], 6).percent).toBe(97);
    expect(itemShare({ state: "running", progress: "Waiting for JellyJar" })).toBe(0);
    expect(itemShare({ state: "waiting", progress: null })).toBe(0);
    expect(runProgress([item("done", 10), item("skipped")], 6).percent).toBe(100);
  });

  it("estimates a run before it starts", () => {
    expect(estimateMinutes(0, 6)).toBe(0);
    expect(estimateMinutes(6, 6)).toBe(26);
    expect(estimateMinutes(7, 6)).toBe(52);
  });

  it("writes times people read easily", () => {
    expect([2, 58, 60, 131].map(aboutTime)).toEqual([
      "about 5 min",
      "about 1 h",
      "about 1 h",
      "about 2 h 10 min",
    ]);
  });
});

describe("order", () => {
  const profiles = [
    profile("rest"),
    profile("second", { profile_priority: "second", group_name: "G2" }),
    profile("first-recent", {
      profile_priority: "first",
      last_launched_at: at(0),
      group_name: "G1",
    }),
    profile("first-old", {
      profile_priority: "first",
      last_launched_at: at(-99),
      group_name: "G1",
    }),
    profile("off", { is_active: false, group_name: "G1" }),
  ];
  const ids = (list: { id: string }[]) => list.map((p) => p.id);

  it("runs all by priority, longest unused first, without inactive profiles", () => {
    expect(ids(runAllOrder(profiles))).toEqual(["first-old", "first-recent", "second", "rest"]);
  });

  it("keeps the order groups were picked in, and each profile once", () => {
    expect(ids(pickedOrder(profiles, ["G2", "G1"], new Set(["first-old", "rest", "off"])))).toEqual(
      ["second", "first-old", "first-recent", "rest"],
    );
  });
});

it("knows a PC that stopped reporting, and explains every problem", () => {
  expect(isOnline({ last_seen_at: at(0) }, T + 60_000)).toBe(true);
  expect(isOnline({ last_seen_at: at(0) }, T + 120_000)).toBe(false);
  expect(isOnline({ last_seen_at: null }, T)).toBe(false);
  expect(problemOf(null)).toBeNull();
  expect(problemOf("new_code")?.fix).toBeTruthy();
  expect(STATE_LABELS.needs_help).toBe("Needs help");
});

describe("what a profile needs on Nextdoor", () => {
  const now = Date.parse("2026-12-25T12:00:00Z");
  const state = (page: string, limited_until: string | null = null) => ({
    page,
    limited_until,
    updated_at: "2026-12-25T11:00:00Z",
  });

  it("shows a login until posts arrive again, and a limit until it ends", () => {
    expect(nextdoorNotice(undefined, now)).toBeNull();
    expect(nextdoorNotice(state("ok"), now)).toBeNull();
    expect(nextdoorNotice(state("logged_out"), now)?.label).toBe("Login needed");
    expect(nextdoorNotice(state("verify"), now)?.label).toBe("Check needed");
    expect(nextdoorNotice(state("logged_out"), now, "2026-12-25T11:30:00Z")).toBeNull();
    expect(nextdoorNotice(state("limited", "2026-12-25T12:30:00Z"), now)?.kind).toBe("limited");
    expect(nextdoorNotice(state("limited", "2026-12-25T11:30:00Z"), now)).toBeNull();
  });

  it("says until when a limited profile stays closed", () => {
    const item = { finished_at: "2026-12-25T12:00:00Z", updated_at: "2026-12-25T12:00:00Z" };
    expect(limitedUntil({ ...item, problem: "limited", problem_detail: "3600" })).toBe(
      "2026-12-25T13:00:00.000Z",
    );
    expect(limitedUntil({ ...item, problem: null, problem_detail: null })).toBeNull();
  });
});
