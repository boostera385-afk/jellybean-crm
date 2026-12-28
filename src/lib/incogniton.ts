/**
 * Incogniton Bridge client
 *
 * Instead of calling Incogniton's localhost:35000 directly (which Chrome blocks
 * from HTTPS pages), we call the Incogniton Bridge running on localhost:27842.
 *
 * The Bridge is a tiny Node.js program installed on the marketing PC that:
 * - Runs silently in the background (auto-starts with Windows)
 * - Accepts commands ONLY from lead-flow-crm-by-accboost.lovable.app
 * - Forwards them to Incogniton on localhost:35000
 * - Returns the result back to the CRM
 *
 * Why port 27842 instead of 35000?
 * The bridge adds proper CORS headers that Chrome requires.
 * Incogniton itself doesn't add those headers, so Chrome blocks it.
 * The bridge acts as a middleman that speaks Chrome's language.
 */

const BRIDGE_URL = "http://127.0.0.1:27842";

export const INCOG_UNREACHABLE =
  "Could not reach the Incogniton Bridge. Make sure: (1) Incogniton is open, (2) the Bridge is installed and running on this PC.";

async function bridgeGet(path: string): Promise<Response> {
  try {
    const res = await fetch(`${BRIDGE_URL}${path}`, {
      method: "GET",
      headers: { "Content-Type": "application/json" },
    });
    return res;
  } catch (e) {
    throw new Error(INCOG_UNREACHABLE);
  }
}

const LAUNCH_PROBLEMS: Record<string, string> = {
  already_open: "This profile is already open.",
  incogniton_down: "Incogniton is not running on this PC. Open it, then try again.",
  open_elsewhere: "This profile is open on another PC. Close it there first.",
  not_found: "This profile is not in the Incogniton account that is signed in on this PC.",
  launch_failed: "Incogniton did not open this profile after 3 tries.",
};

/**
 * Opens a profile and resolves once it is really open (Bridge 2.0.0 checks it,
 * and tries up to 3 times). Bridge 1.x only passes the command on, so there
 * `confirmed` is false. From 2.4.0 the Bridge also brings the current JellyJar
 * and tells it the profile's name, so its posts never arrive without one.
 */
export async function launchIncognitonProfile(
  profileId: string,
  profile?: { name: string; area?: string | null },
): Promise<{ confirmed: boolean }> {
  const about = profile
    ? `?${new URLSearchParams({ name: profile.name, area: profile.area ?? "" })}`
    : "";
  const res = await bridgeGet(`/open/${encodeURIComponent(profileId)}${about}`);
  if (res.ok) {
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; code?: string };
    if (body.ok) return { confirmed: true };
    throw new Error(LAUNCH_PROBLEMS[body.code ?? ""] ?? "The profile did not open.");
  }
  if (res.status !== 404) throw new Error(`Launch failed (HTTP ${res.status})`);

  for (let attempt = 1; ; attempt++) {
    const old = await bridgeGet(`/launch/${encodeURIComponent(profileId)}`);
    if (old.ok) return { confirmed: false };
    if (attempt === 3) {
      const body = (await old.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error ?? `Launch failed (HTTP ${old.status})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}

export async function stopIncognitonProfile(profileId: string): Promise<void> {
  const res = await bridgeGet(`/stop/${encodeURIComponent(profileId)}`);
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `Stop failed (HTTP ${res.status})`);
  }
}

export async function getIncognitonProfileStatus(profileId: string): Promise<string | null> {
  const res = await bridgeGet(`/status/${encodeURIComponent(profileId)}`);
  if (!res.ok) return null;
  const json = (await res.json().catch(() => null)) as { status?: unknown } | null;
  return typeof json?.status === "string" ? json.status : null;
}

export async function pingIncogniton(): Promise<{
  ok: boolean;
  error?: string;
  endpoint?: string;
}> {
  try {
    const res = await bridgeGet("/ping");
    const json = (await res.json().catch(() => ({}))) as { ok?: boolean; incogniton?: string };
    if (json.ok) {
      return { ok: true, endpoint: `${BRIDGE_URL}/ping` };
    }
    return {
      ok: false,
      error:
        "Bridge is running but cannot reach Incogniton. Make sure Incogniton desktop app is open.",
      endpoint: `${BRIDGE_URL}/ping`,
    };
  } catch {
    return {
      ok: false,
      error:
        "Incogniton Bridge is not running on this PC. Please run install.bat from the bridge folder.",
    };
  }
}

/** A JellyJar folder on this PC; `version` is null when JellyJar isn't in it. */
export type BridgeFolder = { folder: string; version: string | null };
export type BridgeJellyJar =
  | { state: "ready"; bridge: string; folders: BridgeFolder[] }
  /** Bridge 1.0.0: it can launch profiles but not update JellyJar. */
  | { state: "old" }
  | { state: "missing" };

/** What this PC's Bridge knows about JellyJar. */
export async function getBridgeJellyJar(): Promise<BridgeJellyJar> {
  let res: Response;
  try {
    res = await bridgeGet("/jellyjar");
  } catch {
    return { state: "missing" };
  }
  if (res.status === 404) return { state: "old" };
  const body = (await res.json().catch(() => ({}))) as {
    bridge?: string;
    folders?: BridgeFolder[];
  };
  if (res.status === 403) {
    throw new Error("The Bridge only accepts updates from https://jellybean-crm.lovable.app.");
  }
  if (!res.ok || !body.bridge) throw new Error(`The Bridge did not answer (HTTP ${res.status}).`);
  return { state: "ready", bridge: body.bridge, folders: body.folders ?? [] };
}

export type JellyJarUpdateResult =
  | { folder: string; ok: true; from: string; version: string; changed: number }
  | { folder: string; ok: false; error: string };

/** Replaces JellyJar's files in every folder this PC's Bridge knows. */
export async function updateJellyJarFiles(
  files: Record<string, string>,
): Promise<JellyJarUpdateResult[]> {
  let res: Response;
  try {
    res = await fetch(`${BRIDGE_URL}/jellyjar`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ files }),
    });
  } catch {
    throw new Error("The Bridge stopped answering. Check it is running, then try again.");
  }
  const body = (await res.json().catch(() => ({}))) as {
    results?: JellyJarUpdateResult[];
    error?: string;
  };
  if (!res.ok || !body.results) {
    throw new Error(body.error ?? `Update failed (HTTP ${res.status})`);
  }
  return body.results;
}

export type BridgePcInfo = { bridge: string; pc: { id: string; name: string } | null };

async function readPc(res: Response): Promise<BridgePcInfo> {
  const body = (await res.json().catch(() => ({}))) as Partial<BridgePcInfo> & { error?: string };
  if (!res.ok || !body.bridge) throw new Error(body.error ?? `HTTP ${res.status}`);
  return { bridge: body.bridge, pc: body.pc ?? null };
}

/** This PC's Bridge: "missing", "old" (before 2.0.0), or who it is connected as. */
export async function getBridgePc(): Promise<BridgePcInfo | "missing" | "old"> {
  let res: Response;
  try {
    res = await bridgeGet("/pc");
  } catch {
    return "missing";
  }
  return res.status === 404 ? "old" : readPc(res);
}

/** Connects this PC to the CRM with a code from create_bridge_code. */
export async function connectBridgePc(code: string): Promise<BridgePcInfo> {
  return readPc(
    await fetch(`${BRIDGE_URL}/pc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    }),
  );
}

// Not needed anymore (bridge handles it) but kept for compatibility
export type IncognitonProbe = {
  base: string;
  path: string;
  ok: boolean;
  status?: number;
  error?: string;
};
