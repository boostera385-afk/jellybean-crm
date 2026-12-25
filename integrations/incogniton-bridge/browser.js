/**
 * Talks to JellyJar inside the profiles of a run.
 *
 * JellyJar can't call the Bridge from a profile with a proxy: Incogniton sends
 * every request through the proxy, also those to this PC. So the Bridge calls
 * JellyJar. Incogniton opens each profile with a local debugging port and writes
 * it to DevToolsActivePort in the profile's folder. Only JellyJar's own
 * background script is ever connected to, never a page.
 */

const fs = require("fs");
const path = require("path");

const EVERY_MS = 5_000;
const ANSWER_MS = 15_000;
const PROFILE_ID = /^[A-Za-z0-9-]{8,80}$/;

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
    if (fs.statSync(file).mtimeMs < since - 5_000) return null;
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
    }, ANSWER_MS);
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
          socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params }));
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

/** Finds JellyJar's background script in the browser at `port`; null when it sleeps. */
async function findJellyJar(port, { fetchFn, WebSocketClass }) {
  const res = await fetchFn(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(5_000),
  });
  for (const t of await res.json()) {
    const isWorker = t.type === "service_worker" && /^chrome-extension:\/\//.test(t.url);
    if (!isWorker || !t.webSocketDebuggerUrl) continue;
    const { pathname } = new URL(t.webSocketDebuggerUrl);
    const target = await openTarget(`ws://127.0.0.1:${port}${pathname}`, WebSocketClass).catch(
      () => null,
    );
    if (!target) continue;
    if ((await target.run("typeof bridgeReport").catch(() => "")) === "function") return target;
    target.close();
  }
  return null;
}

function createBrowserLink({
  runner,
  log,
  folder = configFolder(),
  fetchFn = fetch,
  WebSocketClass = globalThis.WebSocket,
}) {
  const links = new Map(); // profile id → target
  const working = new Set();
  let timer = null;

  async function visit(item) {
    const { profileId } = item;
    let target = links.get(profileId);
    if (!target || target.closed) {
      links.delete(profileId);
      const port = readPort(folder, profileId, item.launchedAt || 0);
      target = port && (await findJellyJar(port, { fetchFn, WebSocketClass }));
      if (!target) return;
      links.set(profileId, target);
    }
    const report = await target.run("bridgeReport()");
    if (!report || typeof report !== "object") return;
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
    for (const [id, target] of links) {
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
          } catch {
            // Closing, reloading or asleep: the next round looks again, and the
            // runner opens the profile again when it stays silent.
            const target = links.get(item.profileId);
            if (target) target.close();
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
      for (const target of links.values()) target.close();
      links.clear();
    },
  };
}

module.exports = { configFolder, createBrowserLink, readPort };
