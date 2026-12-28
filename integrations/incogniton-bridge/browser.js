/**
 * Talks to JellyJar inside the profiles of a run.
 *
 * In a profile with a proxy, JellyJar's own requests to this PC may fail. So the
 * Bridge connects to the browser's local debugging port. Incogniton gives it in
 * the launch answer. When that answer came too late, the port is read from the
 * DevToolsActivePort file (5.x) or from the running browser itself (4.x, which
 * writes no file).
 *
 * A profile can hold several JellyJars, one for every folder it was ever loaded
 * from. Only one works for the run: the managed copy the Bridge loads.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const EVERY_MS = 1_000;
const REPORT_MS = 5_000;
const CONNECT_MS = 3_000;
const ANSWER_MS = 10_000;
/** How long the managed copy may take to start before another copy is used. */
const MANAGED_MS = 8_000;
const FIND_PORT_MS = 5_000;
const PROFILE_ID = /^[A-Za-z0-9-]{8,80}$/;
const SEND_AND_STOP = `void (async () => {
  const state = typeof getAutoState === "function" ? await getAutoState() : { running: true };
  if (state.running) await stopAllRunsNow();
  if (typeof flushSheetsQueue === "function") await flushSheetsQueue();
})()`;

/** How long a profile opened by hand is looked at to give its JellyJars their name. */
const NAMING_MS = 60_000;
const NAMING_EVERY_MS = 3_000;

/** Runs inside JellyJar, every version of it: saves which CRM profile this is. */
async function saveProfileName(name, area) {
  /* global chrome */
  if (chrome.runtime.getManifest().name !== "JellyJar") return "";
  const { ndConfig = {} } = await chrome.storage.local.get("ndConfig");
  const accountArea = area || ndConfig.accountArea || "";
  if (ndConfig.incogAccountName === name && ndConfig.accountArea === accountArea) return "kept";
  await chrome.storage.local.set({
    ndConfig: { ...ndConfig, incogAccountName: name, accountArea },
  });
  return "saved";
}

/** The ID the browser gives an extension loaded from this folder. */
function extensionId(folder, platform = process.platform) {
  const bytes = Buffer.from(folder, platform === "win32" ? "utf16le" : "utf8");
  const hash = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 32);
  return [...hash].map((h) => String.fromCharCode(97 + parseInt(h, 16))).join("");
}

/** An error with what it says about the profile: "no_port", "unreachable" or "missing". */
const problem = (state, message) => Object.assign(new Error(message), { state });

function configFolder(env = process.env) {
  if (env.INCOGNITON_CONFIG) return env.INCOGNITON_CONFIG;
  return path.join(env.APPDATA || "", "Incogniton", "Incogniton", "config");
}

/** The debugging port of a profile opened after `since`, or null. */
function readPort(folder, profileId, since = 0) {
  if (!PROFILE_ID.test(profileId)) return null;
  const file = path.join(folder, profileId, "DevToolsActivePort");
  try {
    // An older file is from an earlier launch: its port may be another profile's now.
    if (fs.statSync(file).mtimeMs < since) return null;
    const port = Number(fs.readFileSync(file, "utf8").split("\n")[0]);
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
  } catch {
    return null;
  }
}

/** A connection to one background script: `run` evaluates an expression in it. */
function openTarget(url, WebSocketClass) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocketClass(url);
    const waiting = new Map();
    let lastId = 0;
    let closed = false;
    const end = (message) => {
      closed = true;
      clearTimeout(timer);
      for (const { fail } of waiting.values()) fail(new Error(message));
      waiting.clear();
      reject(new Error(message));
    };
    const timer = setTimeout(() => {
      end("No connection in time.");
      socket.close();
    }, CONNECT_MS);
    const target = {
      get closed() {
        return closed;
      },
      close: () => socket.close(),
      run: (expression) =>
        new Promise((done, fail) => {
          if (closed) return fail(new Error("The profile was closed."));
          const id = (lastId += 1);
          const late = setTimeout(() => {
            waiting.delete(id);
            fail(new Error("JellyJar did not answer in time."));
          }, ANSWER_MS);
          waiting.set(id, {
            done: (value) => (clearTimeout(late), done(value)),
            fail: (err) => (clearTimeout(late), fail(err)),
          });
          const params = { expression, awaitPromise: true, returnByValue: true };
          try {
            socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params }));
          } catch (err) {
            waiting.delete(id);
            clearTimeout(late);
            fail(err);
          }
        }),
    };
    socket.onopen = () => {
      clearTimeout(timer);
      resolve(target);
    };
    socket.onerror = () => end("No connection.");
    socket.onclose = () => end("The profile was closed.");
    socket.onmessage = ({ data }) => {
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      const call = waiting.get(message.id);
      if (!call) return;
      waiting.delete(message.id);
      const { result, exceptionDetails } = message.result || {};
      if (message.error || exceptionDetails) call.fail(new Error("JellyJar had an error."));
      else call.done(result && result.value);
    };
  });
}

/** The awake background scripts of the browser at `port`. */
async function listWorkers(port, fetchFn) {
  let list;
  try {
    const res = await fetchFn(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(CONNECT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    list = await res.json();
  } catch (err) {
    throw problem("unreachable", `The profile's browser did not answer (${err.message}).`);
  }
  return list.filter(
    (t) =>
      t.type === "service_worker" && /^chrome-extension:\/\//.test(t.url) && t.webSocketDebuggerUrl,
  );
}

function openWorker(port, worker, WebSocketClass) {
  const { pathname } = new URL(worker.webSocketDebuggerUrl);
  return openTarget(`ws://127.0.0.1:${port}${pathname}`, WebSocketClass).catch(() => null);
}

/**
 * Gives every JellyJar in a profile opened by hand its CRM name, so its posts
 * are not sent without one. It starts and stops nothing. A new JellyJar writes
 * its first settings while it installs, so the name is looked at twice.
 * Returns true once it is there.
 */
async function nameJellyJars(
  port,
  { name, area = "" },
  { clock, fetchFn = fetch, WebSocketClass = globalThis.WebSocket },
) {
  const code = `(${saveProfileName})(${JSON.stringify(name)}, ${JSON.stringify(area)})`;
  const until = clock.now() + NAMING_MS;
  let kept = 0;
  while (clock.now() < until) {
    await clock.sleep(NAMING_EVERY_MS);
    const workers = await listWorkers(port, fetchFn).catch(() => []);
    const answers = await Promise.all(
      workers.map(async (worker) => {
        const target = await openWorker(port, worker, WebSocketClass);
        if (!target) return "";
        const answer = await target.run(code).catch(() => "");
        target.close();
        return answer;
      }),
    );
    if (answers.includes("saved")) kept = 0;
    else if (answers.includes("kept") && (kept += 1) >= 2) return true;
  }
  return false;
}

/** Every JellyJar that is awake in the browser at `port`: [{ id, target, auto }]. */
async function findJellyJars(port, { fetchFn, WebSocketClass }) {
  const workers = await listWorkers(port, fetchFn);
  const looked = await Promise.all(
    workers.map(async (t) => {
      const target = await openWorker(port, t, WebSocketClass);
      if (!target) return null;
      const kind = await target
        .run('typeof bridgeReport === "function" ? "auto" : typeof stopAllRunsNow')
        .catch(() => "");
      // Versions before 7.7.0 can't do Auto Run, but can be told to stop.
      if (kind === "auto" || kind === "function") {
        return { id: new URL(t.url).hostname, target, auto: kind === "auto" };
      }
      target.close();
      return null;
    }),
  );
  return looked.filter(Boolean);
}

function createBrowserLink({
  runner,
  log,
  folder = configFolder(),
  extension = () => null,
  findPort = async () => null,
  fetchFn = fetch,
  WebSocketClass = globalThis.WebSocket,
}) {
  const links = new Map(); // profile id → target
  const working = new Set();
  const portAsked = new Map(); // profile id → when the running browser was looked for
  let timer = null;

  async function portOf(item) {
    const { profileId } = item;
    const known =
      item.debugPort || (item.launchedAt && readPort(folder, profileId, item.launchedAt));
    if (known && item.linkState !== "unreachable") return known;
    if (Date.now() - (portAsked.get(profileId) || 0) < FIND_PORT_MS) return known;
    portAsked.set(profileId, Date.now());
    const found = PROFILE_ID.test(profileId) && (await findPort(profileId).catch(() => null));
    if (found) item.debugPort = found;
    return found || known;
  }

  /** The one JellyJar that works for the run. Every other copy sends its posts and stops. */
  async function choose(item, port) {
    const jars = await findJellyJars(port, { fetchFn, WebSocketClass });
    item.reachableAt ||= Date.now();
    const managed = extension();
    const own = managed && jars.find((j) => j.auto && j.id === extensionId(managed));
    const wait = item.managed && Date.now() - item.openedAt < MANAGED_MS;
    const best = own || (!wait && jars.find((j) => j.auto));
    for (const jar of jars) {
      if (jar === best) continue;
      if (best) await jar.target.run(SEND_AND_STOP).catch(() => {});
      jar.target.close();
    }
    if (!best) throw problem("missing", "The profile opened, but JellyJar is not running in it.");
    return best.target;
  }

  async function visit(item) {
    const { profileId } = item;
    const openedAt = item.openedAt;
    const stillOpen = () => item.open && item.openedAt === openedAt && !item.closingTo;
    let link = links.get(profileId);
    if (link && (link.target.closed || link.openedAt !== openedAt)) {
      link.target.close();
      links.delete(profileId);
      link = null;
    }
    if (!link) {
      const port = await portOf(item);
      if (!port)
        throw problem("no_port", "Incogniton did not provide a debugging port for this launch.");
      const target = await choose(item, port);
      if (!stillOpen()) return target.close();
      link = { target, openedAt, due: 0 };
      links.set(profileId, link);
    }
    if (link.due > Date.now() && !["opening", "connected"].includes(item.state)) return;
    const { target } = link;
    const report = await target.run("bridgeReport()");
    if (!stillOpen()) return;
    if (!report || typeof report !== "object") throw new Error("JellyJar returned no status.");
    item.linkProblem = null;
    item.linkState = null;
    link.due = Date.now() + REPORT_MS;
    const reply = runner.checkin(report, profileId);
    if (reply.command === "start") {
      const args = [reply.key, reply.profile].map((a) => JSON.stringify(a)).join(", ");
      await target.run(`void startBridgeRun(${args})`);
    }
    if (reply.command === "send") await target.run("void flushSheetsQueue()");
  }

  /** One round over the open profiles of the run. A slow one never holds up the others. */
  function round() {
    const open = runner.openItems().filter((i) => i.openedAt && !i.closingTo);
    const ids = new Set(open.map((i) => i.profileId));
    for (const [id, { target }] of links) {
      if (ids.has(id)) continue;
      target.close();
      links.delete(id);
    }
    return Promise.all(
      open
        .filter((i) => !working.has(i.profileId))
        .map(async (item) => {
          working.add(item.profileId);
          try {
            await visit(item);
          } catch (err) {
            // Closing, reloading or asleep: the next round looks again, and the
            // runner opens the profile again when it stays silent.
            item.linkProblem = err?.message || "Could not contact JellyJar.";
            item.linkState = err?.state || "unreachable";
            links.get(item.profileId)?.target.close();
            links.delete(item.profileId);
          } finally {
            working.delete(item.profileId);
          }
        }),
    );
  }

  return {
    round,
    start() {
      if (!WebSocketClass) return log("✗ Node.js on this PC is too old. Run install.bat again.");
      timer = setInterval(() => void round(), EVERY_MS);
    },
    stop() {
      clearInterval(timer);
      for (const { target } of links.values()) target.close();
      links.clear();
    },
  };
}

module.exports = { configFolder, createBrowserLink, extensionId, nameJellyJars, readPort };
