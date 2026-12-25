/**
 * Keeps JellyJar and the Bridge on the CRM's version. Files are taken only from
 * the CRM, must match its fingerprint, and are swapped only while no profile of
 * a run is open. A new JellyJar proves itself in one profile first (runner.js);
 * a new Bridge is swapped in by supervisor.js, which also undoes a broken one.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { DATA_DIR } = require("./config");
const { listFolders, rollbackAll, updateAll } = require("./jellyjar");

const CHECK_MS = 10 * 60_000;
const FIRST_AUTO_RUN = "7.7.0";
const BRIDGE_FILE = /^[A-Za-z0-9_-]+\.(js|json|txt|bat)$/;

/** The same fingerprint the CRM makes (src/lib/bridge-files.ts). */
function fingerprint(files) {
  const hash = crypto.createHash("sha256");
  for (const name of Object.keys(files).sort()) hash.update(`${name}\0${files[name]}\n`);
  return hash.digest("hex");
}

function atLeast(version, wanted) {
  return String(version).localeCompare(wanted, undefined, { numeric: true }) >= 0;
}

function createUpdates({
  cloud,
  config,
  runner,
  clock,
  log,
  version,
  restart,
  dataDir = DATA_DIR,
}) {
  let checkedAt = 0;
  let busy = false;
  let lastRun = null;

  async function files(kind) {
    const got = await cloud.request({ action: "files", kind }, 120_000);
    if (!got.files || fingerprint(got.files) !== got.fingerprint) {
      throw new Error("The files did not arrive complete.");
    }
    return got;
  }

  async function updateJellyJar(release) {
    const { jellyjarStamp, badJellyJar } = config.read();
    const folders = listFolders(dataDir).filter((f) => f.version);
    if (!folders.length || release.version === badJellyJar) return;
    if (release.stamp === jellyjarStamp && folders.every((f) => f.version === release.version)) {
      return;
    }
    const got = await files("jellyjar");
    const results = updateAll(got.files, dataDir);
    const failed = results.filter((r) => !r.ok);
    for (const r of results) {
      runner.event(
        null,
        r.ok ? `JellyJar ${r.from} → ${r.version}` : "JellyJar update failed",
        r.error,
      );
    }
    if (failed.length) return;
    config.save({ jellyjarStamp: got.stamp });
    // Versions before 7.7.0 can't do Auto Run: going back to one would not help.
    if (results.some((r) => r.from !== r.version && atLeast(r.from, FIRST_AUTO_RUN))) {
      runner.canary = got.version;
    }
  }

  async function updateBridge(release) {
    if (!restart || release.version === version || release.version === config.read().badBridge) {
      return;
    }
    const got = await files("bridge");
    const next = path.join(dataDir, "app.new");
    fs.rmSync(next, { recursive: true, force: true });
    fs.mkdirSync(next, { recursive: true });
    for (const [name, body] of Object.entries(got.files)) {
      if (!BRIDGE_FILE.test(name)) throw new Error(`File not allowed: ${name}`);
      fs.writeFileSync(path.join(next, name), Buffer.from(body, "base64"));
    }
    for (const needed of ["server.js", "package.json"]) {
      if (!fs.existsSync(path.join(next, needed))) throw new Error(`${needed} is missing.`);
    }
    fs.writeFileSync(path.join(next, "complete"), got.version);
    log(`Bridge ${version} → ${got.version}`);
    restart();
  }

  return {
    async check() {
      if (busy || !config.read().key || !runner.idle) return;
      const run = runner.run ? runner.run.id : null;
      if (run && run !== lastRun) checkedAt = 0; // always before a new run
      lastRun = run;
      if (checkedAt && clock.now() - checkedAt < CHECK_MS) return;
      busy = true;
      runner.hold = true; // nothing opens while files are being replaced
      try {
        const release = await cloud.request({ action: "release" });
        checkedAt = clock.now();
        if (!runner.idle) return;
        if (release.jellyjar) await updateJellyJar(release.jellyjar);
        if (release.bridge && !runner.run) await updateBridge(release.bridge);
      } catch (err) {
        checkedAt = clock.now() - CHECK_MS + 60_000; // try again in a minute
        log(`✗ Update: ${err.message}`);
      } finally {
        runner.hold = false;
        busy = false;
      }
    },
    /** The new JellyJar didn't report from its first profile: put the old one back. */
    undoJellyJar() {
      const { version: bad } = listFolders(dataDir).find((f) => f.version) || {};
      config.save({ badJellyJar: bad || null, jellyjarStamp: null });
      const results = rollbackAll(dataDir);
      for (const r of results) {
        runner.event(null, r.ok ? `JellyJar back to ${r.version}` : "Undo failed", r.error);
      }
    },
  };
}

module.exports = { createUpdates, fingerprint };
