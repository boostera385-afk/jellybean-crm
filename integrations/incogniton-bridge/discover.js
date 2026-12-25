/**
 * Finds the JellyJar folder the Incogniton profiles use. A browser profile keeps
 * the path of every extension loaded from a folder in its preferences: that is
 * certain. Common places are only used when they hold exactly one JellyJar.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { jellyJarVersion } = require("./jellyjar");

const PREFERENCES = new Set(["Secure Preferences", "Preferences"]);
const SKIP = new Set(["node_modules", ".git", "Cache", "Code Cache", "GPUCache", "Service Worker"]);
const MAX_FOLDERS = 20_000;

/** Folders under `root`, nearest first, down to `depth`. */
function* walk(root, depth) {
  const queue = [[root, 0]];
  for (let seen = 0; queue.length && seen < MAX_FOLDERS; seen += 1) {
    const [folder, level] = queue.shift();
    let entries;
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch {
      continue;
    }
    yield { folder, entries };
    if (level >= depth) continue;
    for (const e of entries) {
      if (e.isDirectory() && !SKIP.has(e.name)) queue.push([path.join(folder, e.name), level + 1]);
    }
  }
}

function extensionPaths(file) {
  try {
    const settings = JSON.parse(fs.readFileSync(file, "utf8")).extensions.settings;
    return Object.values(settings)
      .map((e) => e && e.path)
      .filter((p) => typeof p === "string" && path.isAbsolute(p));
  } catch {
    return [];
  }
}

const unique = (folders) => [
  ...new Map(folders.map((f) => [path.resolve(f).toLowerCase(), path.resolve(f)])).values(),
];

function discoverJellyJar({ env = process.env, home = os.homedir() } = {}) {
  const roots = [
    env.APPDATA && path.join(env.APPDATA, "Incogniton"),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Incogniton"),
    path.join(home, "Incogniton"),
    path.join(home, ".incogniton"),
  ].filter((p) => p && fs.existsSync(p));
  const used = [];
  for (const root of roots) {
    for (const { folder, entries } of walk(root, 6)) {
      for (const e of entries) {
        if (e.isFile() && PREFERENCES.has(e.name)) {
          used.push(...extensionPaths(path.join(folder, e.name)));
        }
      }
    }
  }
  const found = unique(used).filter((f) => jellyJarVersion(f));
  if (found.length) return { folders: found, certain: true };

  const places = [
    `${env.SystemDrive || "C:"}\\JellyJar`,
    ...["Desktop", "Documents", "Downloads"].map((p) => path.join(home, p)),
  ].filter((p) => path.isAbsolute(p) && fs.existsSync(p));
  const copies = [];
  for (const place of places) {
    for (const { folder } of walk(place, 3)) if (jellyJarVersion(folder)) copies.push(folder);
  }
  const folders = unique(copies);
  return { folders: folders.length === 1 ? folders : [], certain: false, copies: folders };
}

module.exports = { discoverJellyJar };
