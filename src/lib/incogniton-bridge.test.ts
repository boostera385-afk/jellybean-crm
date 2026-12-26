// The Bridge's JellyJar updates, run against the real Bridge program on a
// spare port with its own settings folder.
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));

import { extensionFiles } from "./extension-settings";

const CRM = "https://jellybean-crm.lovable.app";
const PORT = 20000 + (process.pid % 20000);
const root = mkdtempSync(join(tmpdir(), "bridge-"));
const jar = join(root, "JellyJar");
const settings = join(root, "incogniton-bridge");
let bridge: ChildProcess;

const manifest = (version: string, name = "JellyJar") => JSON.stringify({ name, version });
const b64 = (files: Record<string, string>) =>
  Object.fromEntries(Object.entries(files).map(([k, v]) => [k, Buffer.from(v).toString("base64")]));
const NEW = b64({
  "manifest.json": manifest("7.7.0"),
  "background.js": "new",
  "icons/sun.svg": "<svg/>",
});
const read = (name: string) => readFileSync(join(jar, name), "utf8");
const setFolders = (folders: string[]) =>
  writeFileSync(join(settings, "config.json"), JSON.stringify({ jellyjarFolders: folders }));

function call(method: string, headers: Record<string, string>, body?: unknown) {
  return new Promise<{ status: number; json: Record<string, never> & { [k: string]: unknown } }>(
    (resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port: PORT, path: "/jellyjar", method, headers },
        (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) }));
        },
      );
      req.on("error", reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    },
  );
}

beforeAll(async () => {
  mkdirSync(settings, { recursive: true });
  bridge = spawn(process.execPath, ["integrations/incogniton-bridge/server.js"], {
    env: { ...process.env, APPDATA: root, BRIDGE_PORT: String(PORT) },
  });
  await new Promise<void>((resolve, reject) => {
    bridge.stdout!.once("data", () => resolve());
    bridge.once("exit", () => reject(new Error("the Bridge did not start")));
  });
}, 20_000);

afterAll(() => {
  bridge?.kill();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(jar, { recursive: true, force: true });
  mkdirSync(jar);
  writeFileSync(join(jar, "manifest.json"), manifest("7.6.0"));
  writeFileSync(join(jar, "background.js"), "old");
  setFolders([jar]);
});

describe("Bridge JellyJar updates", () => {
  it("lists the chosen folders and their versions", async () => {
    const { json } = await call("GET", { origin: CRM });
    const { version } = JSON.parse(
      readFileSync("integrations/incogniton-bridge/package.json", "utf8"),
    );
    expect(json).toEqual({ bridge: version, folders: [{ folder: jar, version: "7.6.0" }] });
  });

  it("replaces the files and keeps the old ones", async () => {
    const { status, json } = await call("POST", { origin: CRM }, { files: NEW });
    expect(status).toBe(200);
    expect(json.results).toEqual([
      { folder: jar, ok: true, from: "7.6.0", version: "7.7.0", changed: 3 },
    ]);
    expect(read("background.js")).toBe("new");
    expect(read("icons/sun.svg")).toBe("<svg/>");
    expect(readFileSync(join(settings, "backup", "1", "background.js"), "utf8")).toBe("old");
  });

  it("only listens to the CRM itself", async () => {
    const others: Record<string, string>[] = [
      {},
      { origin: "https://someone-else.lovable.app" },
      { origin: "https://example.com" },
      { origin: CRM, host: "evil.example.com" },
    ];
    for (const headers of others) {
      expect((await call("GET", headers)).status).toBe(403);
      expect((await call("POST", headers, { files: NEW })).status).toBe(403);
    }
    expect(read("background.js")).toBe("old");
  });

  it("refuses files outside the folder, other file types and other extensions", async () => {
    for (const bad of [
      { ...NEW, "../evil.js": "eA==" },
      { ...NEW, "C:/evil.js": "eA==" },
      { ...NEW, "a\\..\\evil.js": "eA==" },
      { ...NEW, "run.bat": "eA==" },
      b64({ "manifest.json": manifest("1.0.0", "Other"), "background.js": "x" }),
      undefined,
    ]) {
      expect((await call("POST", { origin: CRM }, { files: bad })).status).toBe(400);
    }
    expect(read("background.js")).toBe("old");
    expect(existsSync(join(root, "evil.js"))).toBe(false);
  });

  it("does not write to a chosen folder that no longer holds JellyJar", async () => {
    const other = join(root, "documents");
    mkdirSync(other, { recursive: true });
    setFolders([other, jar]);
    const { json } = await call("POST", { origin: CRM }, { files: NEW });
    expect(json.results).toMatchObject([
      { folder: other, ok: false },
      { folder: jar, ok: true },
    ]);
    expect(readdirSync(other)).toEqual([]);
  });

  it("puts the old files back when one can't be written", async () => {
    // A folder where a file should go makes that write fail.
    mkdirSync(join(jar, "popup.js"));
    const files = { ...NEW, ...b64({ "popup.js": "x" }) };
    const { json } = await call("POST", { origin: CRM }, { files });
    expect(json.results).toMatchObject([{ ok: false }]);
    expect(read("background.js")).toBe("old");
    expect(read("manifest.json")).toBe(manifest("7.6.0"));
    expect(existsSync(join(jar, "icons", "sun.svg"))).toBe(false);
  });
});

it("the CRM sends the extension's files without the zip's top folder", async () => {
  const zip = new JSZip();
  zip.file("JellyJar/manifest.json", "m");
  zip.file("JellyJar/icons/sun.svg", "s");
  zip.file("notes.txt", "n");
  const blob = new Blob([await zip.generateAsync({ type: "arraybuffer" })]);
  expect(await extensionFiles(blob)).toEqual(b64({ "manifest.json": "m", "icons/sun.svg": "s" }));
});
