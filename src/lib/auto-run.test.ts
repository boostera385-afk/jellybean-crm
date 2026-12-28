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
  itemTime,
  minutesFor,
  newestJellyJar,
  pauseNote,
  planTimes,
  profilesAtOnce,
  REST_STEP,
  runSummary,
  shiftMinutes,
  usualTimes,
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

describe("time per profile", () => {
  const round = (profile_id: string, minutes: number) => ({
    profile_id,
    started_at: at(0),
    finished_at: at(minutes),
  });
  // Newest first: the 6th round of "a" is too old to count.
  const usual = usualTimes([
    ...[24, 25, 26, 25, 60].map((m) => round("a", m)),
    round("a", 5),
    round("b", 21),
  ]);

  it("takes the middle of the last 5 rounds, and that of all for a new profile", () => {
    expect(usual.of("a")).toBe(25);
    expect(usual.of("b")).toBe(21);
    expect(usual.of("new")).toBe(25);
    expect(usualTimes([]).of("a")).toBe(26);
  });

  it("says how long it has been, what is left, and what it took", () => {
    const row = (state: string, over = {}) => ({
      profile_id: "a",
      state,
      progress: null as string | null,
      started_at: at(0) as string | null,
      finished_at: null as string | null,
      ...over,
    });
    const time = (item: ReturnType<typeof row>) => itemTime(item, T + 9 * 60_000, usual);
    expect(time(row("running", { progress: "5 of 12 · Search: Painting" }))).toMatch(
      /^9 min so far · about \d+ min left$/,
    );
    expect(time(row("done", { finished_at: at(23) }))).toBe("took 23 min · usually 25 min");
    expect(time(row("waiting", { started_at: null }))).toBe("usually 25 min");
    expect(time(row("waiting", { started_at: null, profile_id: "new" }))).toBe("about 25 min");
    expect(time(row("needs_help"))).toBe("9 min so far");
    expect(time(row("skipped", { started_at: null }))).toBe("");
  });

  it("gives every profile the first free place", () => {
    expect(minutesFor([], 3)).toBe(0);
    expect(minutesFor([30, 10, 10, 10], 2)).toBe(30);
    expect(estimateMinutes([{ id: "a" }, { id: "b" }], 1, usual)).toBe(46);
  });

  it("adds up a plan, counting a profile in two steps once", () => {
    const profiles = [
      profile("a", { group_name: "A" }),
      profile("b"),
      profile("off", { is_active: false }),
    ];
    const steps = [{ key: "g:A", name: "A", group: "A" }, REST_STEP];
    const both = [...steps, { key: "p:x", name: "Picked", profiles: ["a"] }];
    const plan = planTimes(both, profiles, 1, usual);
    expect([...plan.steps]).toEqual([
      ["g:A", 25],
      ["rest", 21],
      ["p:x", 25],
    ]);
    expect(plan).toMatchObject({ round: 46, profiles: 2 });
    expect(shiftMinutes("12:00", "22:00:00")).toBe(600);
  });
});

describe("what a PC really has", () => {
  const pc = (status: object) => ({ start_capacity: 6, status: status as never });
  it("estimates with the profiles there is room for", () => {
    expect(profilesAtOnce(pc({ capacity: 6, room: 3, memory: 40 }))).toBe(3);
    expect(profilesAtOnce(pc({ capacity: 6, open: 1, memory: 4 }))).toBe(1); // an older Bridge
    expect(profilesAtOnce(pc({ open: 1, memory: 40 }))).toBe(6);
  });
  it("finds JellyJar also when old places are empty", () => {
    expect(newestJellyJar({ jellyjar: [null, "7.9.0", null, "7.10.0"] })).toBe("7.10.0");
    expect(newestJellyJar({ jellyjar: [null] })).toBeNull();
  });
});

describe("how a run ended", () => {
  it("doesn't call stopped profiles finished or skipped", () => {
    const p = runProgress([item("done", 10), item("cancelled"), item("cancelled")], 1);
    expect(runSummary(p, false, false)).toBe("1 of 3 done · 2 stopped · 6 posts");
  });
  it("says when a paused run goes on, and when a person has to press Resume", () => {
    const run = {
      status: "paused",
      alert: "x",
      resume_at: at(0) as string | null,
      auto_retries: 2,
    };
    expect(pauseNote(run, () => "3:15 PM")).toBe("It goes on by itself at 3:15 PM (try 2 of 3).");
    expect(pauseNote({ ...run, resume_at: null }, () => "")).toBe("Fix this, then press Resume.");
    expect(pauseNote({ ...run, alert: null }, () => "")).toBeNull();
  });
});
