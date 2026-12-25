/**
 * Keeps the Bridge running: starts app/server.js, starts it again when it ends,
 * and swaps in a new version (app.new). A new version that doesn't stay up is
 * replaced by the old one. Installed once, next to the app folder (install.bat).
 */

const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const ROOT = process.env.BRIDGE_ROOT || __dirname;
const TRIAL_MS = Number(process.env.BRIDGE_TRIAL_MS) || 20_000;
const at = (name) => path.join(ROOT, name);
const remove = (name) => fs.rmSync(at(name), { recursive: true, force: true });

function version(folder) {
  try {
    return JSON.parse(fs.readFileSync(at(`${folder}/package.json`), "utf8")).version;
  } catch {
    return null;
  }
}

/** Puts app.new in place. True when there was one. */
function swapIn() {
  if (!fs.existsSync(at("app.new/complete"))) return false;
  remove("app.old");
  if (fs.existsSync(at("app"))) fs.renameSync(at("app"), at("app.old"));
  fs.renameSync(at("app.new"), at("app"));
  return true;
}

function undo() {
  const file = at("config.json");
  let config = {};
  try {
    config = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // Made below.
  }
  fs.writeFileSync(file, JSON.stringify({ ...config, badBridge: version("app") }, null, 2));
  remove("app");
  fs.renameSync(at("app.old"), at("app"));
}

let quick = 0;
let trial = false;

function start() {
  try {
    if (swapIn()) trial = true;
  } catch (err) {
    console.error(`Update not possible: ${err.message}`);
    if (!fs.existsSync(at("app")) && fs.existsSync(at("app.old"))) {
      fs.renameSync(at("app.old"), at("app"));
    }
  }
  const startedAt = Date.now();
  const child = spawn(process.execPath, [at("app/server.js")], {
    cwd: ROOT,
    stdio: "inherit",
    windowsHide: true,
    env: { ...process.env, BRIDGE_SUPERVISED: "1" },
  });
  child.on("error", (err) => console.error(err.message));
  child.on("close", () => {
    const short = Date.now() - startedAt < TRIAL_MS;
    if (short && trial && fs.existsSync(at("app.old"))) undo();
    trial = false;
    quick = short ? quick + 1 : 0;
    setTimeout(start, Math.min(60_000, 500 * 2 ** Math.min(quick, 7)));
  });
}

start();
