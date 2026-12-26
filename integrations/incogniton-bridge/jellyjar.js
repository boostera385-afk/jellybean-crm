/**
 * Replaces the JellyJar files on this PC with the ones the CRM sends.
 *
 * It only writes to folders found or chosen on this PC (discover.js, setup.js),
 * and only when they already hold JellyJar. The old files are kept, and put back if anything fails.
 */

const fs = require("fs");
const path = require("path");

const { DATA_DIR, readConfig, saveConfig } = require("./config");

const SAFE_PART = /^[A-Za-z0-9_-][A-Za-z0-9._ -]*$/;
const ALLOWED_TYPES = new Set([".js", ".json", ".html", ".css", ".svg", ".png", ".ttf", ".md"]);

function readFolders(dataDir = DATA_DIR) {
  const folders = readConfig(dataDir).jellyjarFolders;
  return Array.isArray(folders) ? folders.filter((f) => typeof f === "string" && f) : [];
}

function saveFolders(folders, dataDir = DATA_DIR) {
  saveConfig({ jellyjarFolders: folders }, dataDir);
}

/** The version of the JellyJar in this folder, or null when it isn't JellyJar. */
function jellyJarVersion(folder) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(folder, "manifest.json"), "utf8"));
    return manifest.name === "JellyJar" && typeof manifest.version === "string"
      ? manifest.version
      : null;
  } catch {
    return null;
  }
}

/**
 * The Bridge's own JellyJar, which it loads into every profile it opens. The
 * same path on every PC gives it the same extension ID everywhere, so a profile
 * keeps its sent-posts memory on whichever PC it is opened.
 */
function managedFolder(env = process.env) {
  if (env.BRIDGE_JELLYJAR) return env.BRIDGE_JELLYJAR; // for tests
  return env.ProgramData ? path.join(env.ProgramData, "JellyBean", "JellyJar") : null;
}

/** The JellyJar folder at this path or directly inside it, or null. */
function findJellyJarFolder(input) {
  const typed = String(input || "")
    .trim()
    .replace(/^"+|"+$/g, "");
  if (!typed || !path.isAbsolute(typed)) return null;
  const folder = path.resolve(typed);
  return [folder, path.join(folder, "JellyJar")].find((f) => jellyJarVersion(f)) || null;
}

/** Checks what the CRM sent: { "icons/sun.svg": "<base64>" }. Throws if unsafe. */
function decodeFiles(files) {
  if (!files || typeof files !== "object" || Array.isArray(files))
    throw new Error("No files sent.");
  const decoded = new Map();
  for (const [name, body] of Object.entries(files)) {
    const safe =
      name.split("/").every((part) => SAFE_PART.test(part) && !/[. ]$/.test(part)) &&
      ALLOWED_TYPES.has(path.posix.extname(name).toLowerCase());
    if (!safe || typeof body !== "string") throw new Error(`File not allowed: ${name}`);
    decoded.set(name, Buffer.from(body, "base64"));
  }
  let manifest = {};
  try {
    manifest = JSON.parse(String(decoded.get("manifest.json")));
  } catch {
    // Reported below.
  }
  if (manifest.name !== "JellyJar" || !manifest.version || !decoded.has("background.js")) {
    throw new Error("These files are not JellyJar.");
  }
  return { decoded, version: String(manifest.version) };
}

function replaceFile(target, body) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.new`;
  try {
    fs.writeFileSync(temporary, body);
    fs.renameSync(temporary, target);
  } catch (err) {
    fs.rmSync(temporary, { force: true });
    throw err;
  }
}

function updateFolder(folder, decoded, backupDir, preserveConfig) {
  const from = jellyJarVersion(folder);
  if (!from) throw new Error("JellyJar is not in this folder any more.");

  fs.rmSync(backupDir, { recursive: true, force: true });
  fs.cpSync(folder, backupDir, { recursive: true });

  // The manifest goes last: JellyJar looks at it to see that it has changed.
  const names = [...decoded.keys()].filter((n) => n !== "manifest.json").concat("manifest.json");
  const written = [];
  try {
    for (const name of names) {
      const target = path.join(folder, name);
      if (preserveConfig && name === "crm-config.js" && fs.existsSync(target)) continue;
      if (fs.existsSync(target) && fs.readFileSync(target).equals(decoded.get(name))) continue;
      written.push(name);
      replaceFile(target, decoded.get(name));
    }
  } catch (err) {
    const stuck = [];
    for (const name of written.reverse()) {
      try {
        const old = path.join(backupDir, name);
        if (fs.existsSync(old)) replaceFile(path.join(folder, name), fs.readFileSync(old));
        else fs.rmSync(path.join(folder, name), { force: true });
      } catch {
        stuck.push(name);
      }
    }
    throw new Error(
      stuck.length
        ? `${err.message}. Could not put back ${stuck.join(", ")}: copy them from ${backupDir}`
        : `${err.message}. The old files were put back.`,
    );
  }
  return { from, changed: written.length };
}

/** Every chosen folder, with the JellyJar version in it (null when missing). */
function listFolders(dataDir = DATA_DIR) {
  return readFolders(dataDir).map((folder) => ({ folder, version: jellyJarVersion(folder) }));
}

/** Updates every chosen folder. One failing folder doesn't stop the others. */
function updateAll(
  files,
  dataDir = DATA_DIR,
  { eligible = () => true, preserveConfig = false, preferNewerLocal = false } = {},
) {
  const { decoded, version } = decodeFiles(files);
  if (preferNewerLocal) {
    const local = newestLocalJellyJar(dataDir, null, readConfig(dataDir).badJellyJar);
    if (local && compareVersions(local.version, version) > 0) {
      return upgradeFromLocalJellyJar(local, dataDir);
    }
  }
  return readFolders(dataDir).flatMap((folder, index) => {
    if (!eligible(folder, jellyJarVersion(folder))) return [];
    try {
      const backupDir = path.join(dataDir, "backup", String(index + 1));
      return [
        { folder, ok: true, version, ...updateFolder(folder, decoded, backupDir, preserveConfig) },
      ];
    } catch (err) {
      return [{ folder, ok: false, error: err.message }];
    }
  });
}

const teamSettings = (folder) => {
  try {
    const text = fs.readFileSync(path.join(folder, "crm-config.js"), "utf8");
    return /JELLYJAR_CRM_CONFIG\s*=\s*\{/.test(text) ? text : null;
  } catch {
    return null;
  }
};

/**
 * Makes the managed copy when it isn't there: the newest JellyJar on this PC (or
 * `files` from the CRM) with the team's settings. Afterwards the normal updates
 * keep it current. Returns its folder, or null when there is nothing to copy.
 */
function ensureManagedJellyJar({
  dataDir = DATA_DIR,
  env = process.env,
  bundled = null,
  files = null,
} = {}) {
  const folder = managedFolder(env);
  if (!folder) return null;
  if (!jellyJarVersion(folder)) {
    const source = files
      ? null
      : newestLocalJellyJar(dataDir, bundled, readConfig(dataDir).badJellyJar);
    if (!files && !source) return null;
    const { decoded } = decodeFiles(files || readFiles(source.folder));
    const settings = !files && !teamSettings(source.folder) && findTeamSettings(dataDir);
    if (settings) decoded.set("crm-config.js", Buffer.from(settings));
    // The manifest goes last: without it the folder doesn't count as a JellyJar.
    const names = [...decoded.keys()].filter((n) => n !== "manifest.json").concat("manifest.json");
    for (const name of names) replaceFile(path.join(folder, name), decoded.get(name));
  }
  const known = readFolders(dataDir);
  if (!known.some((f) => path.resolve(f).toLowerCase() === folder.toLowerCase())) {
    saveFolders([...known, folder], dataDir);
  }
  return folder;
}

function findTeamSettings(dataDir) {
  for (const { folder, version } of listFolders(dataDir)) {
    const text = version && teamSettings(folder);
    if (text) return text;
  }
  return null;
}

/** Puts back the files the last update replaced, in every folder that has a copy. */
function rollbackAll(dataDir = DATA_DIR, eligible = () => true) {
  return readFolders(dataDir).flatMap((folder, index) => {
    if (!eligible(folder, jellyJarVersion(folder))) return [];
    const backupDir = path.join(dataDir, "backup", String(index + 1));
    try {
      const version = jellyJarVersion(backupDir);
      if (!version) throw new Error("There is no older copy.");
      fs.cpSync(backupDir, folder, { recursive: true, force: true });
      return [{ folder, ok: true, version }];
    } catch (err) {
      return [{ folder, ok: false, error: err.message }];
    }
  });
}

const compareVersions = (a, b) => a.localeCompare(b, undefined, { numeric: true });

function newestLocalJellyJar(dataDir = DATA_DIR, bundledFolder, excludedVersion) {
  const copies = listFolders(dataDir);
  if (bundledFolder)
    copies.unshift({ folder: bundledFolder, version: jellyJarVersion(bundledFolder) });
  return copies
    .filter(
      ({ folder, version }) =>
        version && version !== excludedVersion && fs.existsSync(path.join(folder, "background.js")),
    )
    .sort((a, b) => compareVersions(b.version, a.version))[0];
}

function upgradeFromLocalJellyJar(source, dataDir = DATA_DIR) {
  const eligible = (_, version) => !!version && compareVersions(source.version, version) > 0;
  if (!listFolders(dataDir).some(({ folder, version }) => eligible(folder, version))) return [];
  return updateAll(readFiles(source.folder), dataDir, { eligible, preserveConfig: true });
}

/** The files of a JellyJar folder, in the shape the CRM sends them. */
function readFiles(folder) {
  const files = {};
  for (const entry of fs.readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !ALLOWED_TYPES.has(path.extname(entry.name).toLowerCase())) continue;
    const file = path.join(entry.parentPath, entry.name);
    files[path.relative(folder, file).split(path.sep).join("/")] = fs
      .readFileSync(file)
      .toString("base64");
  }
  return files;
}

module.exports = {
  compareVersions,
  ensureManagedJellyJar,
  findJellyJarFolder,
  jellyJarVersion,
  listFolders,
  managedFolder,
  newestLocalJellyJar,
  readFolders,
  rollbackAll,
  saveFolders,
  updateAll,
  upgradeFromLocalJellyJar,
};
