import { describe, expect, it } from "vitest";
import {
  addSteps,
  groupStep,
  inShift,
  moveStep,
  planIsOffline,
  planToday,
  profilesStep,
} from "@/lib/auto-run";

const plan = { start_time: "12:00:00", end_time: "22:00:00", days_off: [0], status: "active" };
// 26 December 2026 is a Saturday; Pakistan is 5 hours ahead of UTC.
const at = (utc: string) => Date.parse(`2026-12-${utc}:00Z`);

describe("a plan's working hours", () => {
  it("are Pakistan time, without the end minute and the days off", () => {
    expect(inShift(plan, at("26T06:59"))).toBe(false);
    expect(inShift(plan, at("26T07:00"))).toBe(true);
    expect(inShift(plan, at("26T16:59"))).toBe(true);
    expect(inShift(plan, at("26T17:00"))).toBe(false);
    expect(inShift(plan, at("27T09:00"))).toBe(false);
  });

  it("report a PC that is away only while it should work", () => {
    const pc = { last_seen_at: new Date(at("26T06:00")).toISOString() };
    expect(planIsOffline(plan, pc, at("26T08:00"))).toBe(true);
    expect(planIsOffline(plan, pc, at("26T06:30"))).toBe(false);
    expect(planIsOffline({ ...plan, status: "paused" }, pc, at("26T08:00"))).toBe(false);
    expect(planIsOffline(plan, pc, at("27T08:00"))).toBe(false);
  });
});

describe("a plan's steps", () => {
  const [a, b] = [groupStep("A"), groupStep("B")];
  it("are added once and can be moved", () => {
    expect(addSteps([a], [b, a]).map((s) => s.name)).toEqual(["A", "B"]);
    expect(profilesStep(["2", "1"], "x").key).toBe(profilesStep(["1", "2"], "y").key);
    expect(moveStep([a, b], 1, -1)).toEqual([b, a]);
    expect(moveStep([a, b], 0, -1)).toEqual([a, b]);
  });

  it("count today's finished rounds and name the running one", () => {
    const run = (step_key: string, utc: string, status = "completed") => ({
      step_key,
      status,
      created_at: new Date(at(utc)).toISOString(),
    });
    const { times, current } = planToday(
      [run("g:A", "25T16:00"), run("g:A", "26T07:00"), run("g:B", "26T08:00", "running")],
      at("26T09:00"),
    );
    expect([...times]).toEqual([["g:A", 1]]);
    expect(current).toBe("g:B");
  });
});
