/**
 * Updates JellyJar from the newest connected profile copy or the CRM release.
 * CRM files must match their fingerprint. The Bridge swaps files while no
 * profile of a run is open. supervisor.js can undo a broken Bridge release.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { DATA_DIR } = require("./config");
const { registerProfileFolders } = require("./discover");
const {
  compareVersions,
  ensureManagedJellyJar,
  jellyJarVersion,
  listFolders,
  managedFolder,
  newestLocalJellyJar,
  rollbackAll,
  updateAll,
  upgradeFromLocalJellyJar,
} = require("./jellyjar");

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
  return !!version && !!wanted && compareVersions(version, wanted) >= 0;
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
  env = process.env,
}) {
  let checkedAt = 0;
  let busy = false;

  async function files(kind) {
    const got = await cloud.request({ action: "files", kind }, 120_000);
    if (!got.files || fingerprint(got.files) !== got.fingerprint) {
      throw new Error("The files did not arrive complete.");
    }
    return got;
  }

  async function updateJellyJar(release) {
    const { jellyjarStamp, badJellyJar } = config.read();
    const folders = listFolders(dataDir).filter(
      (f) => f.version && atLeast(release.version, f.version),
    );
    if (!folders.length || release.version === badJellyJar) return;
    if (release.stamp === jellyjarStamp && folders.every((f) => f.version === release.version)) {
      return;
    }
    const got = await files("jellyjar");
    const results = updateAll(got.files, dataDir, {
      eligible: (_, installed) => atLeast(got.version, installed),
    });
    reportJellyJarUpdates(results);
    if (results.some((r) => !r.ok)) return;
    config.save({ jellyjarStamp: got.stamp });
    // Versions before 7.7.0 can't do Auto Run: going back to one would not help.
    if (results.some((r) => r.from !== r.version && atLeast(r.from, FIRST_AUTO_RUN))) {
      runner.canary = got.version;
    }
  }

  /** The Bridge's own copy: from this PC, or else from the CRM. */
  async function prepareManaged(release) {
    const folder = managedFolder(env);
    if (!folder || jellyJarVersion(folder)) return;
    try {
      const made =
        ensureManagedJellyJar({ dataDir, env }) ||
        (release &&
          release.version !== config.read().badJellyJar &&
          ensureManagedJellyJar({ dataDir, env, files: (await files("jellyjar")).files }));
      if (!made) return;
      config.save({ jellyjarStamp: null });
      runner.event(null, "JellyJar prepared for every profile", `v${jellyJarVersion(made)}`);
    } catch (err) {
      // Profiles then use the copy they already have.
      log(`✗ JellyJar folder ${folder}: ${err.message}`);
    }
  }

  function reportJellyJarUpdates(results) {
    for (const r of results) {
      // The same version with fresh settings is no news for the run log.
      if (r.ok && r.from === r.version) {
        if (r.changed) log(`✓ JellyJar ${r.version} settings renewed: ${r.folder}`);
        continue;
      }
      runner.event(
        null,
        r.ok ? `JellyJar ${r.from} → ${r.version}` : "JellyJar update failed",
        r.error,
      );
    }
  }

  async function updateBridge(release) {
    if (
      !restart ||
      atLeast(version, release.version) ||
      release.version === config.read().badBridge
    ) {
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
      if (checkedAt && clock.now() - checkedAt < CHECK_MS) return;
      busy = true;
      runner.hold = true; // nothing opens while files are being replaced
      let local;
      try {
        const added = registerProfileFolders({ dataDir, env });
        if (added.length) {
          config.save({ jellyjarStamp: null });
          log(`✓ Found JellyJar: ${added.join(", ")}`);
        }
        const { badJellyJar } = config.read();
        local = newestLocalJellyJar(dataDir, null, badJellyJar);
        const release = await cloud.request({ action: "release" }, 5_000);
        checkedAt = clock.now();
        if (!runner.idle) return;
        await prepareManaged(release.jellyjar);
        if (
          release.jellyjar &&
          release.jellyjar.version !== badJellyJar &&
          (!local || atLeast(release.jellyjar.version, local.version))
        ) {
          await updateJellyJar(release.jellyjar);
        } else if (local) {
          reportJellyJarUpdates(upgradeFromLocalJellyJar(local, dataDir));
        }
        if (release.bridge && (runner.runs || []).every((r) => r.status === "paused"))
          await updateBridge(release.bridge);
      } catch (err) {
        checkedAt = clock.now() - CHECK_MS + 60_000; // try again in a minute
        log(`✗ Update: ${err.message}`);
        if (local && runner.idle) {
          try {
            reportJellyJarUpdates(upgradeFromLocalJellyJar(local, dataDir));
          } catch (localErr) {
            log(`✗ Local JellyJar update: ${localErr.message}`);
          }
        }
      } finally {
        runner.hold = false;
        busy = false;
      }
    },
    /** The new JellyJar didn't report from its first profile: put the old one back. */
    undoJellyJar(bad) {
      config.save({ badJellyJar: bad, jellyjarStamp: null });
      const results = rollbackAll(dataDir, (folder, version) => version === bad);
      for (const r of results) {
        runner.event(null, r.ok ? `JellyJar back to ${r.version}` : "Undo failed", r.error);
      }
    },
  };
}

module.exports = { createUpdates, fingerprint };
