// The whole Auto Run chain on one machine: the real Bridge program and its
// supervisor, the CRM's real endpoint and the real SQL. Only Incogniton, the
// JellyJars and the storage bucket are stand-ins.
import { PGlite } from "@electric-sql/pglite";
import { createHash } from "node:crypto";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, request, type Server } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const bucket = new Map<string, Uint8Array>();
let db: PGlite;

vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    rpc: async (fn: string, args: Record<string, unknown>) => {
      const names = Object.keys(args);
      const list = names.map((n, i) => `${n} => $${i + 1}${n === "p_report" ? "::jsonb" : ""}`);
      const values = Object.values(args).map((v) =>
        typeof v === "object" ? JSON.stringify(v) : v,
      );
      try {
        const { rows } = await db.query<Record<string, unknown>>(
          `SELECT public.${fn}(${list.join(", ")}) AS r`,
          values,
        );
        return { data: rows[0].r, error: null };
      } catch (error) {
        return { data: null, error };
      }
    },
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: {
              searches: [{ label: "Doors", query: "doors", durationSeconds: 60 }],
              include_keywords: ["door"],
              exclude_keywords: [],
              revision: 7,
              updated_at: "2026-12-25T00:00:00Z",
            },
            error: null,
          }),
        }),
      }),
    }),
    storage: {
      from: () => ({
        download: async (name: string) => ({
          data: bucket.has(name) ? new Blob([bucket.get(name)! as BlobPart]) : null,
        }),
      }),
    },
  },
}));

import { handleBridgePost } from "./bridge-api";
import { readBridgeArchive } from "./bridge-archive";
import { bridgeFiles, fileSet, fingerprint } from "./bridge-files";

const require = createRequire(import.meta.url);
const SOURCE = "integrations/incogniton-bridge";
const updates = require(`../../${SOURCE}/updates.js`);
const {
  version: JELLYJAR_VERSION,
} = require("../../integrations/chrome-extension/JellyJar/manifest.json");
const { version: BRIDGE_VERSION } = require(`../../${SOURCE}/package.json`);
const root = mkdtempSync(join(tmpdir(), "auto-run-"));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const post = (body: unknown, key?: string) =>
  handleBridgePost(
    new Request("https://crm.test/api/public/bridge", {
      method: "POST",
      headers: key ? { Authorization: `Bearer ${key}` } : {},
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

async function until<T>(what: string, check: () => T | Promise<T>, ms = 30_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) {
    const value = await Promise.resolve(check()).catch(() => null);
    if (value) return value as T;
  }
  throw new Error(`Waited too long for: ${what}`);
}
const freePort = () =>
  new Promise<number>((done) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => done(port));
    });
  });
function call(port: number, path: string, headers: Record<string, string>, body?: unknown) {
  return new Promise<{ status: number; json: Record<string, unknown>; allowOrigin?: string }>(
    (done, fail) => {
      const req = request(
        { host: "127.0.0.1", port, path, method: body ? "POST" : "GET", headers },
        (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () =>
            done({
              status: res.statusCode ?? 0,
              json: JSON.parse(text),
              allowOrigin: res.headers["access-control-allow-origin"],
            }),
          );
        },
      );
      req.on("error", fail);
      req.end(body ? JSON.stringify(body) : undefined);
    },
  );
}

beforeAll(async () => {
  execFileSync(process.execPath, ["scripts/build-downloads.mjs", join(root, "downloads")]);
  db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth; CREATE SCHEMA private;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$SELECT NULL::uuid$$;
    CREATE FUNCTION public.current_user_has_role_text(p text) RETURNS boolean LANGUAGE sql AS $$SELECT true$$;
    CREATE TABLE public.incogniton_profiles(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      incogniton_profile_id text, profile_name text, account_area text, group_name text,
      is_active boolean DEFAULT true, profile_priority text DEFAULT 'none', last_launched_at timestamptz,
      launched_by_name text, launched_by_email text, launch_history jsonb);
    INSERT INTO public.incogniton_profiles(incogniton_profile_id, profile_name, account_area)
    VALUES ('profile-1', 'Jane Doe', 'Austin, TX'), ('profile-2', 'Sam Roe', 'Tampa, FL');`);
  await db.exec(readFileSync("supabase/migrations/20261225120000_auto_run.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/20261225150000_nextdoor_state.sql", "utf8"));
}, 60_000);
afterAll(async () => {
  await db?.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  bucket.clear();
  for (const name of ["JellyJar.zip", "incogniton-bridge.zip", "release.json"]) {
    bucket.set(name, readFileSync(join(root, "downloads", name)));
  }
});

describe("files for the PCs", () => {
  it("hands out JellyJar with the team's settings, and the same fingerprint as the Bridge makes", async () => {
    const set = (await fileSet("jellyjar"))!;
    expect(set.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(set.stamp).toMatch(/-7$/);
    expect(atob(set.files["crm-config.js"])).toContain('"query": "doors"');
    expect(updates.fingerprint(set.files)).toBe(set.fingerprint);
  });

  it("hands out only program files of the Bridge", async () => {
    const zip = new JSZip();
    zip.file("b/package.json", '{"version":"9.9.9"}');
    zip.file("b/server.js", "x");
    zip.file("b/evil.exe", "x");
    zip.file("b/deep/file.js", "x");
    const got = await bridgeFiles(await zip.generateAsync({ type: "arraybuffer" }));
    expect(got).toEqual({
      version: "9.9.9",
      files: { "package.json": btoa('{"version":"9.9.9"}'), "server.js": "eA==" },
    });
    expect(fingerprint({ b: "1", a: "2" })).toBe(fingerprint({ a: "2", b: "1" }));
  });

  it("reads the Bridge download version from the published archive", async () => {
    const bytes = Uint8Array.from(bucket.get("incogniton-bridge.zip")!);
    expect((await readBridgeArchive(bytes.buffer)).version).toBe(BRIDGE_VERSION);
  });

  it("hands out nothing when a zip is not the published one", async () => {
    bucket.set("incogniton-bridge.zip", bucket.get("JellyJar.zip")!);
    expect(await fileSet("bridge")).toBeNull();
  });
});

describe("the endpoint", () => {
  it("refuses unreadable, unknown and unsigned requests", async () => {
    expect((await post("{")).status).toBe(400);
    expect((await post({ action: "drop" })).status).toBe(400);
    expect((await post({ action: "pair", code: "WRONGCODE123" })).status).toBe(400);
    for (const action of ["sync", "release"]) {
      expect((await post({ action })).status).toBe(401);
      expect((await post({ action }, "x".repeat(43))).status).toBe(401);
    }
    expect((await post({ action: "files", kind: "bridge" }, "x".repeat(43))).status).toBe(401);
  });
});

type Jar = { session: string; run: string; since: number; port?: Server };

/**
 * A profile's debugging port, as Chrome has it: a list of targets, and a socket
 * that runs an expression in one. Just enough of WebSocket for small messages.
 */
async function debuggingPort(evaluate: (code: string) => unknown) {
  const server = createServer((req, res) => {
    const target = (type: string, url: string, path: string) => ({
      type,
      url,
      webSocketDebuggerUrl: `ws://127.0.0.1${path}`,
    });
    res.end(
      JSON.stringify([
        target("page", "https://nextdoor.com/news_feed/", "/page"),
        target("service_worker", `chrome-extension://${"b".repeat(32)}/other.js`, "/other"),
        target("service_worker", `chrome-extension://${"a".repeat(32)}/background.js`, "/jar"),
      ]),
    );
  });
  server.on("upgrade", (req, socket) => {
    if (req.url === "/page") throw new Error("The Bridge must never connect to a page.");
    const accept = createHash("sha1")
      .update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.on("error", () => {});
    socket.on("data", (d: Buffer) => {
      if ((d[0] & 15) !== 1) return void socket.end();
      const long = (d[1] & 127) === 126;
      const at = long ? 4 : 2;
      const size = long ? d.readUInt16BE(2) : d[1] & 127;
      const body = Buffer.from(d.subarray(at + 4, at + 4 + size));
      body.forEach((byte, i) => (body[i] = byte ^ d[at + (i % 4)]));
      const { id: call, params } = JSON.parse(body.toString());
      const value = req.url === "/jar" ? evaluate(params.expression) : "undefined";
      const reply = Buffer.from(JSON.stringify({ id: call, result: { result: { value } } }));
      const head = Buffer.from([129, 126, reply.length >> 8, reply.length & 255]);
      socket.write(
        reply.length < 126
          ? Buffer.concat([Buffer.from([129, reply.length]), reply])
          : Buffer.concat([head, reply]),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return server;
}

/**
 * Incogniton's API for two profiles, and a JellyJar in each open one. The first
 * is behind a proxy: its JellyJar can't call this PC, and has to be asked.
 */
function fakePc(bridgePort: number) {
  const proxied = "profile-1";
  const open = new Map<string, Jar>();
  const seen: Record<string, unknown>[] = [];
  let sessions = 0;
  const server: Server = createServer(async (req, res) => {
    const path = (req.url ?? "").split("/");
    const automation = path[1] === "automation";
    const [, , action] = path;
    let body = "";
    for await (const chunk of req) body += chunk;
    const id = body ? JSON.parse(body).profileID : path[automation ? 4 : 3];
    let puppeteerUrl;
    if (action === "launch") {
      const jar: Jar = { session: `s${++sessions}`, run: "", since: 0 };
      open.set(id, jar);
      if (id === proxied) {
        jar.port = await debuggingPort((code) => {
          if (code.startsWith("typeof bridgeReport")) return "auto";
          if (code === "bridgeReport()") return report(jar);
          const start = /^void startBridgeRun\((".*?"), (\{.*\})\)$/.exec(code);
          if (start) begin(jar, JSON.parse(start[1]), JSON.parse(start[2]));
        });
        puppeteerUrl = `http://127.0.0.1:${(jar.port.address() as AddressInfo).port}`;
      }
    }
    if (action === "stop" || action === "force-stop") {
      open.get(id)?.port?.closeAllConnections();
      open.get(id)?.port?.close();
      open.delete(id);
    }
    const status = action === "status" ? (open.has(id) ? "Launched" : "Ready") : "ok";
    res.end(JSON.stringify({ status, puppeteerUrl }));
  });
  const report = (jar: Jar) => ({
    session: jar.session,
    version: "7.7.0",
    page: "ok",
    queue: 0,
    run: jar.run && {
      key: jar.run,
      phase: Date.now() - jar.since > 1_500 ? "finished" : "running",
      posts: 3,
      scanned: 9,
    },
  });
  const begin = (jar: Jar, key: string, profile: Record<string, unknown>) => {
    Object.assign(jar, { run: key, since: Date.now() });
    seen.push(profile);
  };
  const jars = setInterval(() => {
    for (const [id, jar] of open) {
      if (id === proxied) continue;
      const headers = { origin: `chrome-extension://${"a".repeat(32)}` };
      call(bridgePort, "/agent", headers, report(jar)).then(
        ({ json }) => {
          if (json.command !== "start") return;
          begin(jar, json.key as string, json.profile as Record<string, unknown>);
        },
        () => {},
      );
    }
  }, 300);
  return { server, seen, open, stop: () => (clearInterval(jars), server.close()) };
}

describe("a profile's debugging port", () => {
  const { readPort } = require(`../../${SOURCE}/browser.js`);
  it("is read from the profile's own folder, and only when it is from this launch", () => {
    const folder = join(root, "ports");
    mkdirSync(join(folder, "profile-9"), { recursive: true });
    const launchedAt = Date.now() - 1_000;
    writeFileSync(join(folder, "profile-9", "DevToolsActivePort"), "5123\n/devtools/browser/x");
    expect(readPort(folder, "profile-9", launchedAt)).toBe(5123);
    expect(readPort(folder, "profile-9", Date.now() + 60_000)).toBeNull();
    expect(readPort(folder, "../profile-9")).toBeNull();
    expect(readPort(folder, "profile-8")).toBeNull();
  });
});

describe("the whole chain", () => {
  let bridge: ChildProcess | undefined;
  let crm: Server | undefined;
  let pc: ReturnType<typeof fakePc> | undefined;
  afterAll(() => {
    bridge?.kill();
    crm?.close();
    pc?.stop();
  });

  it("connects a PC, updates its JellyJar, runs both profiles and closes them", async () => {
    const appData = join(root, "appdata");
    const data = join(appData, "incogniton-bridge");
    const jar = join(root, "JellyJar");
    mkdirSync(data, { recursive: true });
    mkdirSync(jar);
    writeFileSync(join(jar, "manifest.json"), '{"name":"JellyJar","version":"7.6.0"}');
    writeFileSync(join(data, "config.json"), JSON.stringify({ jellyjarFolders: [jar] }));

    crm = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const key = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
      const reply = await post(Buffer.concat(chunks).toString(), key);
      res.writeHead(reply.status).end(await reply.text());
    });
    await new Promise<void>((r) => crm!.listen(0, "127.0.0.1", r));
    const port = await freePort();
    const profiles = join(root, "profiles");
    pc = fakePc(port);
    await new Promise<void>((r) => pc!.server.listen(0, "127.0.0.1", r));
    const url = (s: Server) => `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    let output = "";
    bridge = spawn(process.execPath, [`${SOURCE}/server.js`], {
      env: {
        ...process.env,
        APPDATA: appData,
        BRIDGE_JELLYJAR: join(root, "managed", "JellyJar"), // never this PC's real one
        BRIDGE_PORT: String(port),
        BRIDGE_CRM: url(crm),
        INCOGNITON_URL: url(pc.server),
        INCOGNITON_CONFIG: profiles,
      },
    });
    bridge.stdout!.on("data", (c) => (output += c));
    bridge.stderr!.on("data", (c) => (output += c));
    await until("the Bridge", () => output.includes("running on"));

    const origin = "https://jellybean-crm.lovable.app";
    const other = { origin: "https://other.lovable.app" };
    expect((await call(port, "/pc", other)).status).toBe(403);
    expect((await call(port, "/agent", { origin }, { session: "x" })).status).toBe(403);
    const extension = { origin: `chrome-extension://${"a".repeat(32)}` };
    expect(await call(port, "/agent", extension, { session: "unpaired" })).toMatchObject({
      status: 200,
      allowOrigin: extension.origin,
    });
    for (const path of ["/pc", "/jellyjar", "/launch/p-1", "/open/p-1", "/stop/p-1"]) {
      expect((await call(port, path, extension)).status).toBe(403);
    }
    const code = (
      await db.query<{ c: string }>(`SELECT public.create_bridge_code('Office PC') AS c`)
    ).rows[0].c;
    const paired = await call(port, "/pc", { origin }, { code });
    expect(paired.json).toMatchObject({ pc: { name: "Office PC" }, bridge: BRIDGE_VERSION });
    expect(JSON.stringify(paired.json)).not.toContain("key");

    await db.query(
      `SELECT public.start_auto_run(p.id, (SELECT array_agg(id ORDER BY profile_name)
         FROM public.incogniton_profiles), 'Test') FROM public.bridge_pcs p`,
    );
    const run = () =>
      db
        .query<{ status: string }>(`SELECT status FROM public.auto_runs`)
        .then((r) => r.rows[0].status === "completed");
    await until("the run", run, 80_000).catch((e) => {
      throw new Error(`${e.message}\n${output}`);
    });

    const items = await db.query(
      `SELECT profile_name, state, posts, attempts FROM public.auto_run_items ORDER BY position`,
    );
    expect(items.rows).toEqual([
      { profile_name: "Jane Doe", state: "done", posts: 3, attempts: 1 },
      { profile_name: "Sam Roe", state: "done", posts: 3, attempts: 1 },
    ]);
    expect(pc.seen).toEqual([
      { name: "Jane Doe", area: "Austin, TX" },
      { name: "Sam Roe", area: "Tampa, FL" },
    ]);
    expect(pc.open.size).toBe(0);
    const installed = JSON.parse(readFileSync(join(jar, "manifest.json"), "utf8")).version;
    expect(installed).toBe(JELLYJAR_VERSION);
    expect(readFileSync(join(jar, "crm-config.js"), "utf8")).toContain("doors");
  }, 110_000);
});

describe("the supervisor", () => {
  const home = join(root, "supervised");
  let supervisor: ChildProcess | undefined;
  afterAll(() => supervisor?.kill());
  const app = (folder: string, version: string, body: string) => {
    mkdirSync(join(home, folder), { recursive: true });
    writeFileSync(join(home, folder, "package.json"), JSON.stringify({ version }));
    writeFileSync(join(home, folder, "server.js"), body);
  };
  const running = (v: string) =>
    `require("fs").appendFileSync("log","${v} ");
     setInterval(()=>{ if (require("fs").existsSync("quit")) { require("fs").rmSync("quit"); process.exit(0); } }, 20);
     setInterval(()=>{ if (!require("fs").existsSync("supervisor.js")) process.exit(0); }, 50);`;
  const log = () => (existsSync(join(home, "log")) ? readFileSync(join(home, "log"), "utf8") : "");
  const update = (version: string, body: string) => {
    app("app.new", version, body);
    writeFileSync(join(home, "app.new", "complete"), version);
    writeFileSync(join(home, "quit"), "");
  };

  it("swaps in a new Bridge, and puts the old one back when the new one breaks", async () => {
    app("app", "1.0.0", running("one"));
    cpSync(`${SOURCE}/supervisor.js`, join(home, "supervisor.js"));
    writeFileSync(join(home, "config.json"), '{"key":"kept"}');
    supervisor = spawn(process.execPath, [join(home, "supervisor.js")], {
      env: { ...process.env, BRIDGE_ROOT: home, BRIDGE_TRIAL_MS: "3000" },
    });
    await until("version one", () => log() === "one ");
    await wait(3_500); // longer than the trial
    update("2.0.0", running("two"));
    await until("version two", () => log() === "one two ");
    await wait(3_500); // longer than the trial
    update("3.0.0", "process.exit(1)");
    await until("version two again", () => log() === "one two two ");
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8"))).toEqual({
      key: "kept",
      badBridge: "3.0.0",
    });
    rmSync(join(home, "supervisor.js"));
  }, 40_000);
});
