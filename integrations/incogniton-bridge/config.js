/** The Bridge's own folder on this PC, and the settings and state kept in it. */

const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(process.env.APPDATA || __dirname, "incogniton-bridge");

function readJson(file, dataDir = DATA_DIR) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(dataDir, file), "utf8"));
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

/** Written beside the old file and swapped in, so a power cut can't leave half a file. */
function writeJson(file, value, dataDir = DATA_DIR) {
  fs.mkdirSync(dataDir, { recursive: true });
  const target = path.join(dataDir, file);
  fs.writeFileSync(`${target}.new`, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(`${target}.new`, target);
}

const readConfig = (dataDir) => readJson("config.json", dataDir);

function saveConfig(patch, dataDir) {
  const next = { ...readConfig(dataDir), ...patch };
  writeJson("config.json", next, dataDir);
  return next;
}

module.exports = { DATA_DIR, readConfig, readJson, saveConfig, writeJson };
