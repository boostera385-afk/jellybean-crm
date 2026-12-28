/**
 * Incogniton Bridge — local proxy for jellybean-crm.lovable.app
 * Runs on the marketing PC, auto-starts with Windows.
 * Listens on http://localhost:27842 and forwards launch/stop commands to Incogniton.
 * Also replaces the JellyJar files on this PC when the CRM sends new ones, and
 * runs profiles by itself (Auto Run, runner.js) once the PC is connected.
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const { version: BRIDGE_VERSION } = require("./package.json");
const { createBrowserLink, nameJellyJars } = require("./browser");
const { memoryNeeds, memoryRoom } = require("./capacity");
const { CRM, createCloud } = require("./cloud");
const { DATA_DIR, readConfig, readJson: readFile, saveConfig, writeJson } = require("./config");
const { registerProfileFolders } = require("./discover");
const { createIncogniton, openProfile } = require("./incogniton");
const {
  compareVersions,
  jellyJarVersion,
  listFolders,
  managedFolder,
  updateAll,
} = require("./jellyjar");
const { Runner } = require("./runner");
const { createSystem } = require("./system");
const { createUpdates } = require("./updates");

const PORT = Number(process.env.BRIDGE_PORT) || 27842;
const INCOGNITON_BASE = process.env.INCOGNITON_URL || "http://127.0.0.1:35000";
const ALLOWED_ORIGINS = [
  "https://jellybean-crm.lovable.app",
  "https://lead-flow-crm-by-accboost.lovable.app",
];

function isOriginAllowed(origin) {
  if (!origin) return true;
  if (ALLOWED_ORIGINS.includes(origin)) return true;
  if (/^https:\/\/[a-z0-9-]+\.lovable\.app$/i.test(origin)) return true;
  return false;
}

// Updating JellyJar changes code that runs in every profile, so it is stricter
// than launching: only the CRM itself, never another lovable.app site.
const UPDATE_ORIGIN = "https://jellybean-crm.lovable.app";
const MAX_UPDATE_BYTES = 20 * 1024 * 1024;

// A web page can't claim another host: this stops sites that point theirs at this PC.
function isLocalHost(req) {
  return ["127.0.0.1", "localhost"].includes(String(req.headers.host || "").replace(/:\d+$/, ""));
}

function isFromCrm(req) {
  return req.headers.origin === UPDATE_ORIGIN && isLocalHost(req);
}

// JellyJar's own requests: no web page can send this origin.
function isFromExtension(req) {
  return /^chrome-extension:\/\/[a-p]{32}$/.test(req.headers.origin || "") && isLocalHost(req);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= MAX_UPDATE_BYTES) chunks.push(chunk);
    });
    req.on("end", () => {
      if (size > MAX_UPDATE_BYTES) return reject(new Error("The update is too large."));
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("The update could not be read."));
      }
    });
    req.on("error", reject);
  });
}

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  if (process.env.BRIDGE_SUPERVISED) {
    try {
      const file = path.join(DATA_DIR, "bridge.log");
      if ((fs.statSync(file, { throwIfNoEntry: false })?.size || 0) >= 1_000_000) {
        fs.renameSync(file, `${file}.old`);
      }
      fs.appendFileSync(file, `${line}\n`);
    } catch {
      // An unavailable log should never interrupt the run.
    }
  }
}

// ─── Auto Run ────────────────────────────────────────────────────────────────
const clock = { now: () => Date.now(), sleep: (ms) => new Promise((done) => setTimeout(done, ms)) };
const config = { read: () => readConfig(), save: (patch) => saveConfig(patch) };
const inc = createIncogniton(INCOGNITON_BASE);
const system = createSystem({ inc, clock, log });
const store = {
  load: () => readFile("run.json"),
  save: (state) => writeJson("run.json", state),
};
/** The JellyJar to load into every profile of a run: 7.7.0 is the first that can do it. */
const extension = () => {
  const folder = managedFolder();
  const version = folder && jellyJarVersion(folder);
  return version && compareVersions(version, "7.7.0") >= 0 ? folder : null;
};
const runner = new Runner({
  inc,
  clock,
  system,
  store,
  log,
  extension,
  onCanary: (works, version) => works || updates.undoJellyJar(version),
});
const cloud = createCloud({ url: process.env.BRIDGE_CRM || CRM, config, runner, info, log });
const browser = createBrowserLink({ runner, log, extension, findPort: system.findPort });
const updates = createUpdates({
  cloud,
  config,
  runner,
  clock,
  log,
  version: BRIDGE_VERSION,
  // Without the supervisor nothing would start the new version.
  restart: process.env.BRIDGE_SUPERVISED ? () => process.exit(0) : null,
});

/** This PC as the CRM shows it. */
async function info() {
  const load = system.load();
  const { free, reserve, each } = memoryNeeds(load);
  const open = runner.openItems().length;
  const { version, autostart } = system.installed();
  return {
    many_runs: true, // the next group may start while the last one ends
    bridge: BRIDGE_VERSION,
    jellyjar: listFolders().map((f) => f.version),
    incogniton: await inc.alive(),
    incogniton_version: version,
    autostart,
    open,
    capacity: runner.capacity.now || null,
    room: Math.min(runner.capacity.now || Infinity, memoryRoom(load, open)),
    memory: Math.round(load.memory * 100),
    memory_total: Math.round(load.totalGb),
    memory_low: free < reserve + each,
    profile_gb: load.profileGb && Math.round(load.profileGb * 10) / 10,
    cpu: Math.round(load.cpu * 100),
  };
}

function findFolder() {
  const added = registerProfileFolders();
  if (added.length) log(`✓ Found JellyJar: ${added.join(", ")}`);
}

async function autoRun() {
  try {
    if (config.read().key) {
      await updates.check();
      await runner.tick();
      const working = runner.openItems().filter((i) => i.state === "running");
      system.measure(working.map((i) => i.profileId));
    }
  } catch (err) {
    log(`✗ Auto Run: ${err.message}`);
  }
  setTimeout(autoRun, 2_000);
}

// Forward a GET request to Incogniton
function callIncogniton(path) {
  return new Promise((resolve, reject) => {
    const url = `${INCOGNITON_BASE}${path}`;
    log(`→ Incogniton: GET ${url}`);
    http
      .get(url, (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => {
          log(`← Incogniton: ${res.statusCode} ${body.slice(0, 120)}`);
          resolve({ status: res.statusCode, body });
        });
      })
      .on("error", (err) => {
        log(`✗ Incogniton error: ${err.message}`);
        reject(err);
      });
  });
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers["origin"] || "";
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const fromJellyJar = url.pathname === "/agent" && isFromExtension(req);
  const allowOrigin = ((fromJellyJar || isOriginAllowed(origin)) && origin) || ALLOWED_ORIGINS[0];

  // Set CORS headers
  res.setHeader("Access-Control-Allow-Origin", allowOrigin);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Max-Age", "86400");
  res.setHeader("Vary", "Origin");
  res.setHeader("Content-Type", "application/json");

  // Handle preflight
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  // Block requests not from your CRM (basic security). JellyJar may only use /agent.
  if (origin && !isOriginAllowed(origin) && !fromJellyJar) {
    log(`✗ Blocked request from: ${origin}`);
    res.writeHead(403);
    res.end(JSON.stringify({ error: "Forbidden" }));
    return;
  }

  if (url.pathname !== "/agent") log(`← CRM: ${req.method} ${url.pathname}`);

  try {
    // GET /launch/:profileId — only sends the command (used by CRM tabs opened before 2.0.0)
    if (url.pathname.startsWith("/launch/")) {
      const profileId = decodeURIComponent(url.pathname.replace("/launch/", ""));
      if (!profileId) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: "Missing profile ID" }));
        return;
      }
      const result = await callIncogniton(
        `/profile/launch/${encodeURIComponent(profileId)}/force/cloud`,
      );
      res.writeHead(result.status);
      res.end(result.body || JSON.stringify({ ok: true }));
      return;
    }

    // GET /open/:profileId?name=&area= — opens the profile and answers once it is
    // really open. From the CRM it also gets the current JellyJar and its name.
    if (url.pathname.startsWith("/open/")) {
      const profileId = decodeURIComponent(url.pathname.replace("/open/", ""));
      const tries = [];
      const onTry = (t) => tries.push(t) && log(`${t.open ? "✓" : "✗"} ${profileId}: ${t.detail}`);
      const name = (isFromCrm(req) && url.searchParams.get("name")?.trim().slice(0, 200)) || "";
      const area = url.searchParams.get("area")?.trim().slice(0, 200) || "";
      const automation = !!name;
      const result = await openProfile(inc, profileId, {
        clock,
        onTry,
        automation,
        extension: automation ? extension() : null,
      });
      if (automation && result.ok) {
        const port = result.port || (await system.findPort(profileId));
        // The profile is open: the page doesn't wait for this.
        if (port) {
          void nameJellyJars(port, { name, area }, { clock }).then((named) =>
            log(`${named ? "✓ JellyJar knows" : "✗ JellyJar was not told"} its profile: ${name}`),
          );
        }
      }
      res.writeHead(200);
      res.end(JSON.stringify({ ...result, tries: tries.length }));
      return;
    }

    // GET /stop/:profileId
    if (url.pathname.startsWith("/stop/")) {
      const profileId = decodeURIComponent(url.pathname.replace("/stop/", ""));
      const result = await callIncogniton(`/profile/stop/${encodeURIComponent(profileId)}`);
      res.writeHead(result.status);
      res.end(result.body || JSON.stringify({ ok: true }));
      return;
    }

    // GET /status/:profileId
    if (url.pathname.startsWith("/status/")) {
      const profileId = decodeURIComponent(url.pathname.replace("/status/", ""));
      const result = await callIncogniton(`/profile/status/${encodeURIComponent(profileId)}`);
      res.writeHead(result.status);
      res.end(result.body || JSON.stringify({ ok: true }));
      return;
    }

    // GET /ping — health check from CRM
    if (url.pathname === "/ping") {
      try {
        if (!(await inc.alive())) throw new Error("Incogniton API is unreachable.");
        res.writeHead(200);
        res.end(JSON.stringify({ ok: true, incogniton: "reachable" }));
      } catch {
        res.writeHead(200);
        res.end(JSON.stringify({ ok: false, incogniton: "not reachable" }));
      }
      return;
    }

    // POST /agent — JellyJar in an open profile reports, and hears what to do
    if (url.pathname === "/agent" && req.method === "POST") {
      if (!isFromExtension(req)) {
        res.writeHead(403);
        res.end(JSON.stringify({ error: "Forbidden" }));
        return;
      }
      const report = await readJson(req).catch(() => null);
      res.writeHead(report ? 200 : 400);
      res.end(JSON.stringify(report ? runner.checkin(report) : { error: "Not readable" }));
      return;
    }

    // GET /pc — is this PC connected to the CRM, and as which one
    // POST /pc — connect it, with a one-time code the CRM just made
    if (url.pathname === "/pc") {
      if (!isFromCrm(req)) {
        res.writeHead(403);
        res.end(JSON.stringify({ error: "Forbidden" }));
        return;
      }
      if (req.method === "POST") {
        try {
          const { code } = await readJson(req);
          await cloud.pair(String(code || ""), BRIDGE_VERSION);
          findFolder();
        } catch (err) {
          res.writeHead(400);
          res.end(JSON.stringify({ error: err.message }));
          return;
        }
      }
      const { key, pc } = readConfig();
      res.writeHead(200);
      res.end(
        JSON.stringify({
          bridge: BRIDGE_VERSION,
          pc: key ? pc : null,
          folders: listFolders(),
          incogniton: await inc.alive(),
        }),
      );
      return;
    }

    // GET /jellyjar — the Bridge version and the JellyJar folders on this PC
    // POST /jellyjar — replace the files in those folders
    if (url.pathname === "/jellyjar") {
      if (!isFromCrm(req)) {
        log(`✗ Blocked JellyJar request from: ${origin || "unknown"}`);
        res.writeHead(403);
        res.end(JSON.stringify({ error: "Forbidden" }));
        return;
      }
      if (req.method === "GET") {
        findFolder();
        res.writeHead(200);
        res.end(JSON.stringify({ bridge: BRIDGE_VERSION, folders: listFolders() }));
        return;
      }
      if (req.method === "POST") {
        try {
          const body = await readJson(req);
          if (!runner.idle) {
            res.writeHead(409).end(
              JSON.stringify({
                error: "Wait for the Auto Run profiles to close before updating JellyJar.",
              }),
            );
            return;
          }
          findFolder();
          const results = updateAll(body && body.files, undefined, { preferNewerLocal: true });
          for (const r of results) {
            log(`${r.ok ? `✓ JellyJar ${r.from} → ${r.version}` : `✗ ${r.error}`}: ${r.folder}`);
          }
          res.writeHead(200);
          res.end(JSON.stringify({ results }));
        } catch (err) {
          log(`✗ JellyJar update refused: ${err.message}`);
          res.writeHead(400);
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }
    }

    res.writeHead(404);
    res.end(JSON.stringify({ error: "Not found" }));
  } catch (err) {
    log(`✗ Error: ${err.message}`);
    res.writeHead(502);
    res.end(JSON.stringify({ error: "Could not reach Incogniton. Is it running?" }));
  }
});

server.listen(PORT, "127.0.0.1", () => {
  log(`✓ Incogniton Bridge running on http://127.0.0.1:${PORT}`);
  log(`✓ Accepting requests from: ${ALLOWED_ORIGINS.join(", ")}`);
  log(`✓ Forwarding to Incogniton at: ${INCOGNITON_BASE}`);
  log(`  Press Ctrl+C to stop.`);
  cloud.start();
  browser.start();
  autoRun();
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`✗ Port ${PORT} is already in use. Bridge may already be running.`);
  } else {
    console.error(`✗ Server error: ${err.message}`);
  }
  process.exit(1);
});
