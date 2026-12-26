/**
 * Incogniton's local API, and opening and closing a profile for certain.
 *
 * Incogniton answers "ok" as soon as it accepts a command, so the answer alone
 * proves nothing: the profile's status is checked until it is really open.
 */

const OPEN = new Set(["launched", "running", "open", "opened", "active"]);
const BUSY = new Set([
  "launching",
  "checking proxy",
  "syncing",
  "uploading",
  "adding",
  "stopping",
  "closing",
  "saving",
]);
// "error" and "disabled" are not open either: a launch then says what is wrong.
const CLOSED = new Set(["ready", "synced", "stopped", "closed", "idle", "error", "disabled"]);
const ELSEWHERE = "launched on different device";

/** Refusals that a second try can't change. */
const NOT_HERE = /doesn'?t exist|no profile found/i;
const NOT_ALLOWED = /permission denied|usage limit/i;

const LIMITS = {
  busyMs: 180_000,
  openMs: 90_000,
  closeMs: 120_000,
  forceCloseMs: 30_000,
  pollMs: 2_000,
  tries: 3,
};

/** What a status word means: "open", "busy", "closed", "elsewhere" or "unknown". */
function readStatus(raw) {
  const word = String(raw || "")
    .trim()
    .toLowerCase();
  if (word === ELSEWHERE) return "elsewhere";
  if (OPEN.has(word)) return "open";
  if (BUSY.has(word)) return "busy";
  return CLOSED.has(word) ? "closed" : "unknown";
}

function debugPort(value) {
  try {
    const url = new URL(value);
    if (
      !["http:", "ws:"].includes(url.protocol) ||
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    )
      return null;
    return Number(url.port) || null;
  } catch {
    return null;
  }
}

function createIncogniton(base = "http://127.0.0.1:35000", fetchFn = fetch) {
  async function get(path, timeoutMs = 20_000, body = null) {
    let res;
    try {
      res = await fetchFn(`${base}${path}`, {
        signal: AbortSignal.timeout(timeoutMs),
        ...(body && {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
      });
    } catch (err) {
      const timedOut = err && err.name === "TimeoutError";
      return {
        ok: false,
        down: !timedOut,
        timedOut,
        body: {},
        answer: timedOut ? "No answer in time." : "The Incogniton local API is unreachable.",
      };
    }
    const text = await res.text().catch(() => "");
    let answer = {};
    try {
      answer = JSON.parse(text) || {};
    } catch {
      // Some answers are plain text.
    }
    const word = String(answer.status || "ok").toLowerCase();
    return {
      ok: res.ok && !answer.error && !["error", "fail", "failed", "nok"].includes(word),
      down: false,
      body: answer,
      statusCode: res.status,
      answer:
        `${res.status} ${text.replace(/(?:https?|wss?):\/\/[^\s"<>]+/gi, "[URL]").slice(0, 220)}`.trim(),
    };
  }
  const id = encodeURIComponent;
  return {
    get,
    alive: async () => (await get("/alive", 3_000)).ok,
    // The cloud copy is the newest one: every PC saves there when a profile closes.
    /**
     * `automation` opens it with a debugging port. `extension` is a JellyJar
     * folder to load as well; only the first command can do that. It takes the
     * cloud copy by itself, but refuses when both copies have changed.
     */
    async launch(p, { automation = false, extension = null } = {}) {
      if (automation && extension) {
        const folder = extension.includes(" ") ? `"${extension}"` : extension;
        const result = await get("/automation/launch/puppeteer/", 60_000, {
          profileID: p,
          customArgs: `--load-extension=${folder}`,
        });
        const final =
          result.ok || result.down || result.timedOut || permanentRefusal(result.answer);
        if (final) return { ...result, managed: true };
      }
      if (automation) {
        const result = await get(`/automation/launch/puppeteer/${id(p)}/cloud`, 60_000);
        if (![404, 405, 501].includes(result.statusCode)) return result;
      }
      return get(`/profile/launch/${id(p)}/force/cloud`, 60_000);
    },
    stop: (p) => get(`/profile/stop/${id(p)}`, 60_000),
    forceStop: (p) => get(`/profile/force-stop/${id(p)}`, 60_000),
    async status(p) {
      const res = await get(`/profile/status/${id(p)}`);
      return {
        state: readStatus(typeof res.body === "string" ? res.body : res.body.status),
        port: debugPort(res.body.puppeteerUrl),
        down: res.down,
        answer: res.answer,
      };
    },
  };
}

/** The problem code of a refusal that trying again can't change, or null. */
function permanentRefusal(answer) {
  if (NOT_HERE.test(answer)) return "not_found";
  return NOT_ALLOWED.test(answer) ? "launch_failed" : null;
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
 * { ok, port, managed } or { ok: false, code, detail }. `onTry` hears every
 * try's real answer. `managed` is true when `extension` was loaded with it.
 */
async function openProfile(inc, profileId, options = {}) {
  const { clock, onTry = () => {}, cancelled = () => false, automation = false } = options;
  let { extension = null } = options;
  const down = {
    ok: false,
    code: "incogniton_down",
    detail: "The Incogniton local API is unreachable.",
  };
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
  if (before.state === "elsewhere") {
    return { ok: false, code: "open_elsewhere", detail: "The profile is open on another PC." };
  }
  if (!before.met)
    return { ok: false, code: "launch_failed", detail: `Still saving: ${before.answer}` };

  let detail = "";
  for (let attempt = 1; attempt <= LIMITS.tries; attempt += 1) {
    const launch = await inc.launch(profileId, { automation, extension });
    if (launch.down) return down;
    const refusal = !launch.ok && permanentRefusal(launch.answer);
    if (refusal) {
      onTry({ attempt, open: false, detail: launch.answer });
      return { ok: false, code: refusal, detail: launch.answer };
    }
    // Something about that command didn't work here: go on with the plain one.
    extension = null;
    const opened = (status) => ({
      ok: true,
      attempt,
      port: debugPort(launch.body?.puppeteerUrl) || status.port || null,
      managed: !!launch.managed,
    });
    const refusedAt = clock.now();
    const after = await waitForStatus(
      inc,
      profileId,
      (s) =>
        s.state === "open" ||
        // A refused launch that isn't starting anyway needs no 90 second wait.
        (!launch.ok && s.state !== "busy" && clock.now() - refusedAt >= 3_000),
      LIMITS.openMs,
      clock,
      cancelled,
    );
    const open = after.state === "open";
    detail = `launch: ${launch.answer} | status: ${after.answer}`;
    if (open) {
      onTry({ attempt, open, detail });
      return opened(after);
    }
    if (after.down) return down;
    if (cancelled()) {
      if (launch.ok || after.state === "busy") await closeProfile(inc, profileId, { clock });
      return stopped;
    }
    if (after.state === "busy") {
      // Let a slow launch finish before sending another command for the same profile.
      const settled = await waitForStatus(
        inc,
        profileId,
        (s) => s.state !== "busy",
        20_000,
        clock,
        cancelled,
      );
      if (settled.state === "open") {
        onTry({
          attempt,
          open: true,
          detail: `launch: ${launch.answer} | status: ${settled.answer}`,
        });
        return opened(settled);
      }
      if (settled.down) return down;
      if (cancelled()) {
        await closeProfile(inc, profileId, { clock });
        return stopped;
      }
      if (!settled.met) {
        onTry({ attempt, open: false, detail });
        return { ok: false, code: "launch_failed", detail };
      }
    }
    onTry({ attempt, open: false, detail });
  }
  return { ok: false, code: "launch_failed", detail };
}

/** Closes a profile and waits until it is saved, so the next launch has everything. */
async function closeProfile(inc, profileId, { clock }) {
  // Closed twice in a row: right after the stop it can look closed before it starts saving.
  const settled = () => {
    let seen = 0;
    return (s) => (seen = ["closed", "elsewhere"].includes(s.state) ? seen + 1 : 0) >= 2;
  };
  const never = () => false;
  await inc.stop(profileId);
  const saved = await waitForStatus(inc, profileId, settled(), LIMITS.closeMs, clock, never);
  if (saved.met || saved.down) return { ok: saved.met, forced: false, detail: saved.answer };
  await inc.forceStop(profileId);
  const forced = await waitForStatus(inc, profileId, settled(), LIMITS.forceCloseMs, clock, never);
  return { ok: forced.met, forced: true, detail: forced.answer };
}

module.exports = { LIMITS, closeProfile, createIncogniton, openProfile, readStatus };
