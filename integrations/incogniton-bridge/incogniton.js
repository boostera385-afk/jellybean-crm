/**
 * Incogniton's local API, and opening and closing a profile for certain.
 *
 * Incogniton answers "ok" as soon as it accepts a command, so the answer alone
 * proves nothing: the profile's status is checked until it is really open.
 */

const OPEN = new Set(["launched", "running", "open", "active"]);
const BUSY = new Set(["launching", "syncing", "stopping", "closing", "saving"]);
const CLOSED = new Set(["ready", "synced", "stopped", "closed", "idle"]);

const LIMITS = {
  busyMs: 180_000,
  openMs: 90_000,
  closeMs: 120_000,
  forceCloseMs: 30_000,
  pollMs: 2_000,
  tries: 3,
};

/** What a status word means: "open", "busy", "closed" or "unknown". */
function readStatus(raw) {
  const word = String(raw || "")
    .trim()
    .toLowerCase();
  if (OPEN.has(word)) return "open";
  if (BUSY.has(word)) return "busy";
  return CLOSED.has(word) ? "closed" : "unknown";
}

function createIncogniton(base = "http://127.0.0.1:35000", fetchFn = fetch) {
  async function get(path, timeoutMs = 20_000) {
    let res;
    try {
      res = await fetchFn(`${base}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      const timedOut = err && err.name === "TimeoutError";
      return {
        ok: false,
        down: !timedOut,
        body: {},
        answer: timedOut ? "No answer in time." : "Incogniton is not running.",
      };
    }
    const text = await res.text().catch(() => "");
    let body = {};
    try {
      body = JSON.parse(text) || {};
    } catch {
      // Some answers are plain text.
    }
    const word = String(body.status || "ok").toLowerCase();
    return {
      ok: res.ok && !body.error && !["error", "fail", "failed", "nok"].includes(word),
      down: false,
      body,
      answer: `${res.status} ${text.slice(0, 300)}`.trim(),
    };
  }
  const id = encodeURIComponent;
  return {
    get,
    alive: async () => !(await get("/alive", 5_000)).down,
    // The cloud copy is the newest one: every PC saves there when a profile closes.
    launch: (p) => get(`/profile/launch/${id(p)}/force/cloud`, 60_000),
    stop: (p) => get(`/profile/stop/${id(p)}`, 60_000),
    forceStop: (p) => get(`/profile/force-stop/${id(p)}`, 60_000),
    async status(p) {
      const res = await get(`/profile/status/${id(p)}`);
      return { state: readStatus(res.body.status), down: res.down, answer: res.answer };
    },
  };
}

/** Waits until `done(status)` is true. Returns the last status, with `met`. */
async function waitForStatus(inc, profileId, done, timeoutMs, clock, cancelled) {
  const until = clock.now() + timeoutMs;
  for (;;) {
    const status = await inc.status(profileId);
    if (done(status)) return { ...status, met: true };
    if (status.down || cancelled() || clock.now() >= until) return { ...status, met: false };
    await clock.sleep(LIMITS.pollMs);
  }
}

/**
 * Opens a profile and returns only when it is open, or says why it isn't:
 * { ok } or { ok: false, code, detail }. `onTry` hears every try's real answer.
 */
async function openProfile(inc, profileId, options = {}) {
  const { clock, onTry = () => {}, cancelled = () => false, connected = () => false } = options;
  const down = { ok: false, code: "incogniton_down", detail: "Incogniton is not running." };
  const stopped = { ok: false, code: "cancelled", detail: "" };

  const before = await waitForStatus(
    inc,
    profileId,
    (s) => s.state !== "busy",
    LIMITS.busyMs,
    clock,
    cancelled,
  );
  if (before.down) return down;
  if (cancelled()) return stopped;
  if (before.state === "open") {
    return { ok: false, code: "already_open", detail: "The profile was already open." };
  }

  let detail = "";
  for (let attempt = 1; attempt <= LIMITS.tries; attempt += 1) {
    const launch = await inc.launch(profileId);
    if (launch.down) return down;
    const refusedAt = clock.now();
    const after = await waitForStatus(
      inc,
      profileId,
      (s) =>
        s.state === "open" ||
        connected() ||
        // A refused launch that isn't starting anyway needs no 90 second wait.
        (!launch.ok && s.state === "closed" && clock.now() - refusedAt >= 5_000),
      LIMITS.openMs,
      clock,
      cancelled,
    );
    const open = after.state === "open" || connected();
    detail = `launch: ${launch.answer} | status: ${after.answer}`;
    onTry({ attempt, open, detail });
    if (open && !cancelled()) return { ok: true, attempt };
    if (after.down) return down;
    await inc.forceStop(profileId);
    if (cancelled()) return stopped;
    await waitForStatus(inc, profileId, (s) => s.state === "closed", 20_000, clock, cancelled);
  }
  return { ok: false, code: "launch_failed", detail };
}

/** Closes a profile and waits until it is saved, so the next launch has everything. */
async function closeProfile(inc, profileId, { clock }) {
  // Closed twice in a row: right after the stop it can look closed before it starts saving.
  const settled = () => {
    let seen = 0;
    return (s) => (seen = s.state === "closed" ? seen + 1 : 0) >= 2;
  };
  const never = () => false;
  await inc.stop(profileId);
  const saved = await waitForStatus(inc, profileId, settled(), LIMITS.closeMs, clock, never);
  if (saved.met || saved.down) return { ok: true, forced: false, detail: saved.answer };
  await inc.forceStop(profileId);
  const forced = await waitForStatus(inc, profileId, settled(), LIMITS.forceCloseMs, clock, never);
  return { ok: forced.met, forced: true, detail: forced.answer };
}

module.exports = { LIMITS, closeProfile, createIncogniton, openProfile, readStatus };
