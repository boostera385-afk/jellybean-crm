// JellyJar version tracking: what the Nextdoor webhook records per Incogniton
// profile (extension_heartbeats migration), and how Browser Profiles labels
// each profile. Pure helpers, covered by src/lib/extension-heartbeat.test.ts.
import jellyJarManifest from "../../integrations/chrome-extension/JellyJar/manifest.json";

/** The JellyJar version in this repository: the one the CRM download hands out. */
export const LATEST_JELLYJAR_VERSION: string = jellyJarManifest.version;

/** The first JellyJar that reports its version. */
export const FIRST_REPORTING_VERSION = "7.5.0";

/** A profile that has not reported for this long counts as not reporting. */
export const NOT_REPORTING_AFTER_DAYS = 7;

export type Heartbeat = {
  incogAccount: string;
  version: string | null;
  accountArea: string | null;
  captures: number;
};

const text = (value: unknown, max = 200) =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";

const VERSION = /^\d{1,4}(\.\d{1,4}){0,3}$/;

/** The profile name most rows carry, for builds that send no client block. */
function commonAccount(rows: unknown[]): string {
  const counts = new Map<string, { name: string; n: number }>();
  for (const row of rows) {
    const name = text(
      row && typeof row === "object" ? (row as Record<string, unknown>).incogAccount : "",
    );
    if (!name) continue;
    const key = name.toLowerCase();
    const c = counts.get(key) ?? { name, n: 0 };
    c.n += 1;
    counts.set(key, c);
  }
  return [...counts.values()].sort((a, b) => b.n - a.n)[0]?.name ?? "";
}

const clientOf = (body: Record<string, unknown>): Record<string, unknown> =>
  body.client && typeof body.client === "object" && !Array.isArray(body.client)
    ? (body.client as Record<string, unknown>)
    : {};

/** The version a client block names, or null when it is missing or junk. */
function clientVersion(client: Record<string, unknown>): string | null {
  const version = text(client.extensionVersion, 20);
  return VERSION.test(version) ? version : null;
}

/**
 * The report in one webhook request, or null when it names no profile. From
 * 7.5.0 the extension sends `client`; older builds only name the profile on
 * each row, and their version is unknown (null).
 */
export function heartbeatFromBody(body: Record<string, unknown>): Heartbeat | null {
  const rows = Array.isArray(body.rows) ? body.rows : [];
  const client = clientOf(body);
  const incogAccount = text(client.incogAccount) || commonAccount(rows);
  if (!incogAccount) return null;
  return {
    incogAccount,
    version: clientVersion(client),
    accountArea: text(client.accountArea) || null,
    captures: body.action === "append_rows" ? rows.length : 0,
  };
}

/**
 * Posts sent without any profile name, with the version that sent them (null
 * for builds before 7.5.0). Null when the request names a profile or has no posts.
 */
export function unnamedReportFromBody(
  body: Record<string, unknown>,
): { version: string | null; captures: number } | null {
  const captures = body.action === "append_rows" && Array.isArray(body.rows) ? body.rows.length : 0;
  if (!captures || heartbeatFromBody(body)) return null;
  return { version: clientVersion(clientOf(body)), captures };
}

/** -1, 0 or 1, comparing dotted versions numerically ("7.10.0" > "7.9.1"). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** A row of public.extension_heartbeats, as Browser Profiles reads it. */
export type HeartbeatRow = {
  account_key: string;
  incog_account: string;
  extension_version: string | null;
  account_area: string | null;
  last_seen_at: string;
  last_capture_at: string | null;
  captures_day: string | null;
  captures_today: number;
};

export type JellyJarStatus = "current" | "outdated" | "launched_silent" | "not_reporting";

/** A row of public.extension_unnamed_reports; `version` is "" before 7.5.0. */
export type UnnamedReportRow = { version: string; captures: number };

/** The posts without a profile name, and which versions sent them, newest first. */
export function unnamedSummary(rows: UnnamedReportRow[]) {
  const captures = rows.reduce((sum, r) => sum + r.captures, 0);
  if (!captures) return null;
  const versions = [...rows]
    .sort((a, b) => compareVersions(b.version, a.version))
    .map((r) => {
      const from = r.version ? `v${r.version}` : `older than ${FIRST_REPORTING_VERSION}`;
      return `${r.captures.toLocaleString("en-US")} from ${from}`;
    })
    .join(", ");
  return { captures, versions };
}

/** The key Browser Profiles matches a profile name on (same rule as the database). */
export function accountKey(name: string | null | undefined): string {
  return (name ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Where a profile's JellyJar stands, with a short label. A profile without a
 * recent report that was launched in that time is "launched_silent": it may be
 * capturing under no name or a different one.
 */
export function jellyJarStatus(
  row: Pick<HeartbeatRow, "extension_version" | "last_seen_at"> | null | undefined,
  now: Date,
  latest = LATEST_JELLYJAR_VERSION,
  lastLaunchedAt: string | null = null,
): { status: JellyJarStatus; label: string } {
  const recent = (at: string | null) =>
    !!at && now.getTime() - Date.parse(at) <= NOT_REPORTING_AFTER_DAYS * 86_400_000;
  if (!row || !recent(row.last_seen_at)) {
    return recent(lastLaunchedAt)
      ? { status: "launched_silent", label: "Launched, no report" }
      : { status: "not_reporting", label: "Not reporting" };
  }
  if (!row.extension_version) {
    return { status: "outdated", label: `Older than ${FIRST_REPORTING_VERSION}` };
  }
  if (compareVersions(row.extension_version, latest) < 0) {
    return { status: "outdated", label: `v${row.extension_version} · update to v${latest}` };
  }
  return { status: "current", label: `v${row.extension_version}` };
}

/** How many profiles are in each state, for the summary line. */
export function jellyJarSummary(statuses: JellyJarStatus[]) {
  const out = { current: 0, outdated: 0, launched_silent: 0, not_reporting: 0 };
  for (const s of statuses) out[s] += 1;
  return out;
}
