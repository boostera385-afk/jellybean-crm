import { describe, expect, it } from "vitest";
import {
  accountKey,
  compareVersions,
  heartbeatFromBody,
  jellyJarStatus,
  jellyJarSummary,
  LATEST_JELLYJAR_VERSION,
} from "./extension-heartbeat";

const NOW = new Date("2026-12-22T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

describe("heartbeatFromBody", () => {
  it("reads the client block a 7.5.0+ build sends", () => {
    expect(
      heartbeatFromBody({
        action: "append_rows",
        rows: [{}, {}, {}],
        client: {
          extensionVersion: "7.5.0",
          incogAccount: "  Austin   12 ",
          accountArea: "Austin, TX",
        },
      }),
    ).toEqual({
      incogAccount: "Austin 12",
      version: "7.5.0",
      accountArea: "Austin, TX",
      captures: 3,
    });
  });

  it("counts no captures for Test connection", () => {
    expect(
      heartbeatFromBody({
        action: "test_connection",
        client: { incogAccount: "A", extensionVersion: "7.5.0" },
      }),
    ).toMatchObject({ captures: 0 });
  });

  it("falls back to the most common profile name on the rows, version unknown", () => {
    expect(
      heartbeatFromBody({
        action: "append_rows",
        rows: [
          { incogAccount: "Dallas 3" },
          { incogAccount: "dallas 3" },
          { incogAccount: "Other" },
        ],
      }),
    ).toEqual({ incogAccount: "Dallas 3", version: null, accountArea: null, captures: 3 });
  });

  it("ignores a junk version and requests that name no profile", () => {
    expect(
      heartbeatFromBody({ client: { incogAccount: "A", extensionVersion: "7.5.0<script>" } })
        ?.version,
    ).toBeNull();
    expect(heartbeatFromBody({ action: "append_rows", rows: [{}] })).toBeNull();
    expect(heartbeatFromBody({ client: "nope" })).toBeNull();
  });
});

describe("versions and status", () => {
  it("compares versions numerically", () => {
    expect(compareVersions("7.10.0", "7.9.1")).toBe(1);
    expect(compareVersions("7.5", "7.5.0")).toBe(0);
    expect(compareVersions("7.4.0", "7.5.0")).toBe(-1);
  });

  it("reads the latest version from the repository manifest", () => {
    expect(LATEST_JELLYJAR_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("labels current, outdated, unknown-old and silent profiles", () => {
    expect(
      jellyJarStatus({ extension_version: "7.5.0", last_seen_at: hoursAgo(1) }, NOW, "7.5.0"),
    ).toEqual({
      status: "current",
      label: "v7.5.0",
    });
    expect(
      jellyJarStatus({ extension_version: "7.5.0", last_seen_at: hoursAgo(1) }, NOW, "7.6.0"),
    ).toEqual({
      status: "outdated",
      label: "v7.5.0 · update to v7.6.0",
    });
    expect(jellyJarStatus({ extension_version: null, last_seen_at: hoursAgo(1) }, NOW).label).toBe(
      "Older than 7.5.0",
    );
    expect(
      jellyJarStatus({ extension_version: "7.5.0", last_seen_at: hoursAgo(24 * 8) }, NOW).status,
    ).toBe("not_reporting");
    expect(jellyJarStatus(null, NOW).status).toBe("not_reporting");
  });

  it("matches names like the database does and counts the summary", () => {
    expect(accountKey("  Austin   12 ")).toBe("austin 12");
    expect(jellyJarSummary(["current", "outdated", "outdated", "not_reporting"])).toEqual({
      current: 1,
      outdated: 2,
      not_reporting: 1,
    });
  });
});
