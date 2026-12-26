/** What the Bridge asks of Windows: load, staying awake, notifications, Incogniton. */

const { execFile, spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const POWERSHELL = ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command"];
const AWAKE = `
$k = Add-Type -PassThru -Name Awake -Namespace Bridge -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'
while (Get-Process -Id $env:BRIDGE_PID -ErrorAction SilentlyContinue) {
  [void]$k::SetThreadExecutionState([uint32]"0x80000001"); Start-Sleep 30
}`;
// The words come from environment variables, never from the script's own text.
const NOTIFY = `
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$n = New-Object System.Windows.Forms.NotifyIcon
$n.Icon = [System.Drawing.SystemIcons]::Information
$n.Visible = $true
$n.ShowBalloonTip(10000, $env:BRIDGE_TITLE, $env:BRIDGE_TEXT, 'Info')
Start-Sleep 11; $n.Dispose()`;

function powershell(script, env = {}) {
  if (process.platform !== "win32") return null;
  const child = spawn("powershell.exe", [...POWERSHELL, script], {
    windowsHide: true,
    stdio: "ignore",
    env: { ...process.env, ...env },
  });
  child.on("error", () => {});
  child.unref();
  return child;
}

// 4.x keeps the port out of every file, but it is in the browser's command line.
const FIND_PORT = `
Get-CimInstance Win32_Process -Filter "CommandLine LIKE '%--remote-debugging-port=%'" |
  Where-Object { $_.CommandLine.Contains($env:BRIDGE_PROFILE) -and $_.CommandLine -match '--remote-debugging-port=([1-9][0-9]*)' } |
  Select-Object -First 1 | ForEach-Object { $Matches[1] }`;
const VERSION = `
Get-ItemProperty HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*, HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*, HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\* -ErrorAction SilentlyContinue |
  Where-Object { $_.DisplayName -like 'Incogniton*' } | Select-Object -First 1 | ForEach-Object { $_.DisplayVersion }
exit 0`;

/** What a script prints, or "" when it fails or takes too long. */
function ask(script, env = {}) {
  if (process.platform !== "win32") return Promise.resolve("");
  return new Promise((done) => {
    execFile(
      "powershell.exe",
      [...POWERSHELL, script],
      { windowsHide: true, timeout: 15_000, env: { ...process.env, ...env } },
      (_, out) => done(String(out || "").trim()),
    );
  });
}

/** Did Incogniton log a failed proxy for this profile after `since`? */
function readProxyFailure(log, profileId, since) {
  return log
    .split("<record>")
    .some(
      (record) =>
        record.includes("Proxy connection failed") &&
        record.includes(profileId) &&
        Number(/<millis>(\d+)</.exec(record)?.[1]) >= since,
    );
}

/** The end of a file; "" when it can't be read. */
async function tail(file, bytes = 512 * 1024) {
  let handle;
  try {
    handle = await fs.promises.open(file, "r");
    const { size } = await handle.stat();
    const length = Math.min(size, bytes);
    const { buffer } = await handle.read(Buffer.alloc(length), 0, length, size - length);
    return buffer.toString("utf8");
  } catch {
    return "";
  } finally {
    await handle?.close();
  }
}

function incognitonProgram() {
  const { LOCALAPPDATA = "", ProgramFiles = "" } = process.env;
  return [
    path.join(LOCALAPPDATA, "Programs", "incogniton", "Incogniton.exe"),
    path.join(ProgramFiles, "Incogniton", "Incogniton.exe"),
  ].find((file) => path.isAbsolute(file) && fs.existsSync(file));
}

function createSystem({ inc, clock, log }) {
  let awake = null;
  let last = os.cpus().map((c) => c.times);
  let lastAt = clock.now();
  let cpu = 0;
  let notifiedAt = 0;
  let version = "";
  let versionAt = 0;

  /** The busy share of the processor since the last look, at most every 5 seconds. */
  function cpuShare() {
    if (clock.now() - lastAt < 5_000) return cpu;
    const times = os.cpus().map((c) => c.times);
    let idle = 0;
    let total = 0;
    times.forEach((t, i) => {
      const before = last[i] || t;
      idle += t.idle - before.idle;
      for (const k of Object.keys(t)) total += t[k] - before[k];
    });
    if (total > 0) cpu = 1 - idle / total;
    last = times;
    lastAt = clock.now();
    return cpu;
  }

  return {
    load: () => ({ memory: os.freemem() / os.totalmem(), cpu: cpuShare() }),
    /** The debugging port of the running browser of this profile, or null. */
    findPort: async (profileId) =>
      Number(await ask(FIND_PORT, { BRIDGE_PROFILE: profileId })) || null,
    async proxyFailed(profileId, since) {
      const folder = path.join(process.env.APPDATA || "", "Incogniton", "Incogniton", "logs");
      const logs = await Promise.all(
        [0, 1].map((n) => tail(path.join(folder, `Incogniton-${n}.log`))),
      );
      return logs.some((log) => readProxyFailure(log, profileId, since));
    },
    /** The installed Incogniton. Looked up again every hour, beside the caller. */
    incognitonVersion() {
      if (!versionAt || clock.now() - versionAt > 3_600_000) {
        versionAt = clock.now();
        void ask(VERSION).then((found) => (version = found.slice(0, 20) || version));
      }
      return version || null;
    },
    keepAwake(on) {
      if (on && !awake) {
        const child = powershell(AWAKE, { BRIDGE_PID: String(process.pid) });
        awake = child;
        if (child) child.on("exit", () => awake === child && (awake = null));
      } else if (!on && awake) {
        awake.kill();
        awake = null;
      }
    },
    notify(title, text) {
      if (clock.now() - notifiedAt < 20_000) return; // the CRM lists them all
      notifiedAt = clock.now();
      powershell(NOTIFY, { BRIDGE_TITLE: title.slice(0, 60), BRIDGE_TEXT: text.slice(0, 200) });
    },
    /** Starts Incogniton and waits until it answers. False when it doesn't. */
    async startIncogniton() {
      if (await inc.alive()) return true;
      const program = incognitonProgram();
      if (!program) return false;
      log("Starting Incogniton");
      const child = spawn(program, [], { detached: true, stdio: "ignore" });
      child.on("error", () => {});
      child.unref();
      for (let i = 0; i < 45; i += 1) {
        await clock.sleep(2_000);
        if (await inc.alive()) {
          await clock.sleep(10_000); // it answers before its profile list is loaded
          return true;
        }
      }
      return false;
    },
  };
}

module.exports = { createSystem, readProxyFailure };
