import { describe, expect, it } from "vitest";
import { autoCheckPauseMs, fullBatches, pickSweepRows } from "./raw-lead-ai-batch";

const NOW = Date.parse("2026-12-31T12:00:00Z");
const row = (key: string, ageSeconds: number) => ({
  row_key: key,
  waiting_since: new Date(NOW - ageSeconds * 1000).toISOString(),
});
const rows = (n: number, ageSeconds: number) =>
  Array.from({ length: n }, (_, i) => row(`k${i}`, ageSeconds - i));

describe("pickSweepRows", () => {
  it("waits while there are fewer than ten new posts", () => {
    expect(pickSweepRows(rows(6, 60), NOW)).toEqual([]);
  });

  it("sends a short batch once a post has waited five minutes", () => {
    expect(pickSweepRows([row("new", 30), row("old", 300)], NOW).sort()).toEqual(["new", "old"]);
  });

  it("sends full batches and leaves the newest posts waiting", () => {
    const picked = pickSweepRows(rows(23, 120), NOW);
    expect(picked).toHaveLength(20);
    expect(picked).not.toContain("k22");
    expect(picked).toContain("k0");
  });

  it("never sends more than fifty", () => {
    expect(pickSweepRows(rows(80, 900), NOW)).toHaveLength(50);
  });

  it("does not hold back a post whose time is unknown", () => {
    expect(pickSweepRows([{ row_key: "x", waiting_since: null }], NOW)).toEqual(["x"]);
  });
});

describe("fullBatches", () => {
  it("keeps only whole batches of ten", () => {
    expect(fullBatches(Array.from({ length: 27 }, (_, i) => i))).toHaveLength(20);
    expect(fullBatches([1, 2, 3])).toEqual([]);
  });
});

describe("autoCheckPauseMs", () => {
  it("rests longer when credits are out than after another failure", () => {
    expect(autoCheckPauseMs(new Error("OPENAI_NO_CREDITS"))).toBe(15 * 60_000);
    expect(autoCheckPauseMs(new Error("anything else"))).toBe(60_000);
  });
});
