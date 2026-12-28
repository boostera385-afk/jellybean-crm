// Auto Run on Incogniton 4.x, as 4.9.1 really answers: a fixed debugging port
// that is only in the launch answer, more status words, and a launch command
// that can bring its own JellyJar.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const BRIDGE = "../../integrations/incogniton-bridge/";
const { createIncogniton, openProfile, readStatus } = require(`${BRIDGE}incogniton.js`);
const { createBrowserLink, extensionId, nameJellyJars } = require(`${BRIDGE}browser.js`);
const { ensureManagedJellyJar, managedFolder, readFolders, saveFolders } = require(
  `${BRIDGE}jellyjar.js`,
);
const { readProxyFailure } = require(`${BRIDGE}system.js`);
const { Runner } = require(`${BRIDGE}runner.js`);

const EXTENSION = "C:\\ProgramData\\JellyBean\\JellyJar";
const settle = () => new Promise<void>((r) => setImmediate(r));

/** Sleeping moves the time on at once. */
function fastClock() {
  let time = 1_000_000;
  return {
    now: () => time,
    move: (ms: number) => (time += ms),
    sleep: async (ms: number) => {
      time += ms;
      await settle();
    },
  };
}

type Answer = Record<string, unknown> | "timeout";
/** Incogniton that gives the listed statuses in turn, and one answer per launch command. */
function incogniton(statuses: string[], launches: Answer[]) {
  const calls: { path: string; body?: Record<string, string> }[] = [];
  const inc = createIncogniton("http://127.0.0.1:35000", async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path.startsWith("/profile/status/")) {
      return Response.json({ status: statuses.length > 1 ? statuses.shift() : statuses[0] });
    }
    calls.push({ path, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const answer = launches.shift() ?? { status: "error", message: "unexpected" };
    if (answer === "timeout") throw new DOMException("late", "TimeoutError");
    return Response.json(answer);
  });
  return { inc, calls };
}
const open = (inc: unknown, extension: string | null = EXTENSION) =>
  openProfile(inc, "profile-1", { clock: fastClock(), automation: true, extension });

describe("Incogniton 4.x statuses", () => {
  it("knows every word 4.9.1 uses", () => {
    expect(
      Object.fromEntries(
        [
          "Ready",
          "Error",
          "Syncing",
          "Uploading",
          "Adding",
          "Disabled",
          "Stopping",
          "Checking proxy",
          "Opened",
          "Launching",
          "Launched on different device",
          "Launched",
        ].map((word) => [word, readStatus(word)]),
      ),
    ).toEqual({
      Ready: "closed",
      Error: "closed",
      Syncing: "busy",
      Uploading: "busy",
      Adding: "busy",
      Disabled: "closed",
      Stopping: "busy",
      "Checking proxy": "busy",
      Opened: "open",
      Launching: "busy",
      "Launched on different device": "elsewhere",
      Launched: "open",
    });
  });

  it("never opens a profile that is open on another PC", async () => {
    const { inc, calls } = incogniton(["Launched on different device"], []);
    expect(await open(inc)).toMatchObject({ ok: false, code: "open_elsewhere" });
    expect(calls).toEqual([]);
  });

  it("waits while the profile is still being uploaded", async () => {
    const { inc, calls } = incogniton(
      ["Uploading", "Uploading", "Ready", "Launched"],
      [{ status: "ok", puppeteerUrl: "http://127.0.0.1:51000" }],
    );
    expect(await open(inc)).toMatchObject({ ok: true, port: 51000 });
    expect(calls).toHaveLength(1);
  });
});

describe("the launch command", () => {
  it("brings the managed JellyJar and returns the port", async () => {
    const { inc, calls } = incogniton(
      ["Ready", "Launched"],
      [{ status: "ok", puppeteerUrl: "http://127.0.0.1:51000" }],
    );
    expect(await open(inc)).toMatchObject({ ok: true, port: 51000, managed: true });
    expect(calls).toEqual([
      {
        path: "/automation/launch/puppeteer/",
        body: { profileID: "profile-1", customArgs: `--load-extension=${EXTENSION}` },
      },
    ]);
  });

  it("takes the cloud copy when the first command is refused, for example out of sync", async () => {
    const { inc, calls } = incogniton(
      ["Ready", "Launched"],
      [
        { status: "error", message: "Profile is out of sync" },
        { status: "ok", puppeteerUrl: "http://127.0.0.1:51001" },
      ],
    );
    expect(await open(inc)).toMatchObject({ ok: true, port: 51001, managed: false });
    expect(calls.map((c) => c.path)).toEqual([
      "/automation/launch/puppeteer/",
      "/automation/launch/puppeteer/profile-1/cloud",
    ]);
  });

  it("does not launch twice while a slow launch is checking its proxy", async () => {
    const { inc, calls } = incogniton(
      ["Ready", "Checking proxy", "Checking proxy", "Checking proxy", "Launching", "Launched"],
      ["timeout"],
    );
    expect(await open(inc)).toMatchObject({ ok: true, port: null, managed: true });
    expect(calls).toHaveLength(1);
  });

  it("does not repeat a launch that can't work", async () => {
    const { inc, calls } = incogniton(
      ["Ready"],
      [{ status: "error", message: "Profile doesn't exist" }],
    );
    expect(await open(inc)).toMatchObject({ ok: false, code: "not_found" });
    expect(calls).toHaveLength(1);
  });
});

describe("the managed JellyJar", () => {
  const root = mkdtempSync(join(tmpdir(), "managed-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const copy = (name: string, version: string, config: string) => {
    const folder = join(root, name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "manifest.json"), JSON.stringify({ name: "JellyJar", version }));
    writeFileSync(join(folder, "background.js"), `worker ${version}`);
    writeFileSync(join(folder, "crm-config.js"), config);
    return folder;
  };

  it("has the ID the browser gives that folder", () => {
    // Seen in a real profile on Windows.
    expect(extensionId("C:\\Users\\Kashif\\Downloads\\JellyJar-7.8.0\\JellyJar", "win32")).toMatch(
      /^ahjaoanh[a-p]{24}$/,
    );
  });

  it("is made from the newest copy with the team's settings, once, and then kept", () => {
    const env = { ProgramData: join(root, "ProgramData") };
    const dataDir = join(root, "data");
    const team = copy("team", "7.8.0", "var JELLYJAR_CRM_CONFIG = { revision: 7 };");
    const newer = copy("newer", "7.8.3", "var JELLYJAR_CRM_CONFIG = null;");
    saveFolders([team, newer], dataDir);
    const folder = ensureManagedJellyJar({ dataDir, env });
    expect(folder).toBe(managedFolder(env));
    expect(readFileSync(join(folder, "background.js"), "utf8")).toBe("worker 7.8.3");
    expect(readFileSync(join(folder, "crm-config.js"), "utf8")).toContain("revision: 7");
    expect(readFolders(dataDir)).toEqual([team, newer, folder]);
    writeFileSync(join(folder, "background.js"), "updated later");
    expect(ensureManagedJellyJar({ dataDir, env })).toBe(folder);
    expect(readFileSync(join(folder, "background.js"), "utf8")).toBe("updated later");
    expect(readFolders(dataDir)).toHaveLength(3);
  });

  it("needs a copy to start from", () => {
    const env = { ProgramData: join(root, "empty") };
    expect(ensureManagedJellyJar({ dataDir: join(root, "none"), env })).toBeNull();
  });
});

describe("reaching JellyJar", () => {
  const MANAGED = extensionId(EXTENSION);
  const OLD = "b".repeat(32);
  /** A browser with these JellyJars, by extension ID. Records what each was asked. */
  function browser(ids: string[], ports = [51000]) {
    const asked: [string, string][] = [];
    class Socket {
      onopen?: () => void;
      onmessage?: (m: { data: string }) => void;
      onclose?: () => void;
      constructor(private url: string) {
        setImmediate(() => this.onopen?.());
      }
      send(text: string) {
        const { id, params } = JSON.parse(text);
        const who = this.url.split("/").at(-1)!;
        asked.push([who, params.expression]);
        const value = params.expression.startsWith("typeof bridgeReport")
          ? "auto"
          : params.expression === "bridgeReport()"
            ? { session: who }
            : undefined;
        setImmediate(() =>
          this.onmessage?.({ data: JSON.stringify({ id, result: { result: { value } } }) }),
        );
      }
      close() {}
    }
    const fetchFn = async (url: string) => {
      if (!ports.includes(Number(new URL(url).port))) throw new TypeError("fetch failed");
      return Response.json(
        ids.map((id) => ({
          type: "service_worker",
          url: `chrome-extension://${id}/background.js`,
          webSocketDebuggerUrl: `ws://127.0.0.1/devtools/${id}`,
        })),
      );
    };
    return { asked, Socket, fetchFn };
  }
  function link(b: ReturnType<typeof browser>, item: Record<string, unknown>, findPort?: unknown) {
    const reports: string[] = [];
    const runner = {
      openItems: () => [item],
      checkin: (report: { session: string }) => {
        reports.push(report.session);
        return { command: "start", key: "k", profile: { name: "Jane" } };
      },
    };
    const it = createBrowserLink({
      runner,
      log: () => {},
      folder: join(tmpdir(), "no-such-folder"),
      extension: () => EXTENSION,
      fetchFn: b.fetchFn,
      WebSocketClass: b.Socket,
      findPort,
    });
    return { reports, round: it.round };
  }
  const item = (more = {}) => ({
    profileId: "profile-1",
    open: true,
    state: "opening",
    openedAt: Date.now(),
    launchedAt: Date.now(),
    debugPort: 51000,
    managed: true,
    ...more,
  });

  it("starts only the managed copy, and stops an older one after sending its posts", async () => {
    const b = browser([OLD, MANAGED]);
    const l = link(b, item());
    await l.round();
    expect(l.reports).toEqual([MANAGED]);
    const started = b.asked.filter(([, code]) => code.includes("startBridgeRun"));
    expect(started.map(([who]) => who)).toEqual([MANAGED]);
    const quiet = b.asked.find(([who, code]) => who === OLD && code.startsWith("void"));
    expect(quiet?.[1]).toContain("flushSheetsQueue");
  });

  it("gives the managed copy a moment, then uses the copy the profile has", async () => {
    const b = browser([OLD]);
    const young = item();
    await link(b, young).round();
    expect(young).toMatchObject({ linkState: "missing" });
    const l = link(b, item({ openedAt: Date.now() - 20_000 }));
    await l.round();
    expect(l.reports).toEqual([OLD]);
  });

  it("finds the port from the running browser when the launch answer had none", async () => {
    const l = link(browser([MANAGED], [52000]), item({ debugPort: null }), async () => 52000);
    await l.round();
    expect(l.reports).toEqual([MANAGED]);
  });

  it("gives every JellyJar of a profile opened by hand its name, and starts nothing", async () => {
    const b = browser([OLD, MANAGED]);
    const saved = new Map<string, Record<string, unknown>>([[OLD, { incogAccountName: "Wrong" }]]);
    // The real code, run in a stand-in for each extension.
    class Extension extends b.Socket {
      constructor(private address: string) {
        super(address);
      }
      send(text: string) {
        const { id, params } = JSON.parse(text);
        const who = this.address.split("/").at(-1)!;
        const chrome = {
          runtime: { getManifest: () => ({ name: "JellyJar" }) },
          storage: {
            local: {
              get: async () => ({ ndConfig: saved.get(who) }),
              set: async (v: { ndConfig: Record<string, unknown> }) => saved.set(who, v.ndConfig),
            },
          },
        };
        expect(params.expression).not.toMatch(/startBridgeRun|stopAllRunsNow/);
        void new Function("chrome", `return ${params.expression}`)(chrome).then((value: string) =>
          this.onmessage?.({ data: JSON.stringify({ id, result: { result: { value } } }) }),
        );
      }
    }
    const named = await nameJellyJars(
      51000,
      { name: `Jane "J" O'Neil`, area: "Reston" },
      { clock: fastClock(), fetchFn: b.fetchFn, WebSocketClass: Extension },
    );
    expect(named).toBe(true);
    const wanted = { incogAccountName: `Jane "J" O'Neil`, accountArea: "Reston" };
    expect([...saved.values()]).toEqual([wanted, wanted]);
  });

  it("says whether the browser or only JellyJar is out of reach", async () => {
    const gone = item({ debugPort: 1 });
    await link(browser([]), gone).round();
    expect(gone).toMatchObject({ linkState: "unreachable" });
    const empty: Record<string, unknown> = item();
    await link(browser([]), empty).round();
    expect(empty.linkState).toBe("missing");
    expect(empty.reachableAt).toBeGreaterThan(0);
  });
});

describe("proxy failures", () => {
  it("are read from Incogniton's log for this profile and this launch only", () => {
    const line = (millis: number, id: string) =>
      `<record><millis>${millis}</millis><message>Proxy connection failed, proxy: host.example on profile: Jane Doe ${id}</message></record>`;
    const log = line(1_000, "profile-1") + line(9_000, "profile-2");
    expect(readProxyFailure(log, "profile-1", 500)).toBe(true);
    expect(readProxyFailure(log, "profile-1", 2_000)).toBe(false);
    expect(readProxyFailure(log, "profile-2", 2_000)).toBe(true);
    expect(readProxyFailure("", "profile-1", 0)).toBe(false);
  });
});

describe("starting profiles", () => {
  function pc(names: string[], opening: (id: string) => Promise<unknown> | unknown) {
    const clock = fastClock();
    const events: string[] = [];
    const launched: string[] = [];
    const state = new Map<string, string>();
    const inc = {
      status: async (id: string) => ({ state: state.get(id) ?? "closed", answer: "" }),
      launch: async (id: string) => {
        launched.push(id);
        await opening(id);
        state.set(id, "open");
        return {
          ok: true,
          managed: true,
          answer: "ok",
          body: { puppeteerUrl: "http://127.0.0.1:5" },
        };
      },
      stop: async (id: string) => state.set(id, "closed"),
      forceStop: async (id: string) => state.set(id, "closed"),
    };
    const runner = new Runner({
      inc,
      clock,
      system: {
        load: () => ({ memory: 0.6, cpu: 0.3 }),
        keepAwake: () => {},
        notify: () => {},
        startIncogniton: async () => true,
        proxyFailed: async (id: string) => id === "bad-proxy",
      },
      store: { load: () => null, save: () => {} },
      log: (line: string) => events.push(line),
      extension: () => EXTENSION,
    });
    runner.receive({
      pc: { start_capacity: 6, max_capacity: 10 },
      run: {
        id: "run",
        status: "running",
        items: names.map((name, position) => ({
          id: `item-${name}`,
          incogniton_profile_id: name,
          name,
          position,
          state: "waiting",
        })),
      },
    });
    const tick = async () => {
      await runner.tick();
      for (let i = 0; i < 20; i += 1) await settle();
    };
    const get = (name: string) => runner.items.get(`item-${name}`);
    return { runner, clock, events, launched, tick, get };
  }

  it("starts two side by side and never a third", async () => {
    const p = pc(["a", "b", "c", "d"], () => new Promise(() => {}));
    for (let i = 0; i < 5; i += 1) await p.tick();
    expect(p.launched).toEqual(["a", "b"]);
  });

  it("asks for help within half a minute when JellyJar is not in the profile", async () => {
    const p = pc(["a"], () => {});
    await p.tick();
    Object.assign(p.get("a"), { linkState: "missing", reachableAt: p.clock.now() });
    p.clock.move(15_000);
    await p.tick();
    expect(p.get("a").state).toBe("opening");
    p.clock.move(15_000);
    await p.tick();
    expect(p.get("a")).toMatchObject({ state: "needs_help", problem: "no_jellyjar" });
    expect(p.launched).toEqual(["a"]); // opening it again would change nothing
  });

  it("takes no orders from a second JellyJar in a profile the Bridge can reach itself", async () => {
    const p = pc(["a"], () => {});
    await p.tick();
    expect(p.runner.checkin({ session: "old copy", profile: "a", run: null }).command).toBe("none");
    expect(p.runner.checkin({ session: "managed", run: null }, "a").command).toBe("start");
    expect(p.runner.checkin({ session: "old copy", profile: "a", run: null }).command).toBe("none");
  });

  it("listens to JellyJar itself when the browser can't be reached", async () => {
    const p = pc(["a"], () => {});
    await p.tick();
    p.get("a").debugPort = null;
    const call = () => p.runner.checkin({ session: "s", profile: "a", run: null }).command;
    expect(call()).toBe("none");
    p.clock.move(31_000);
    expect(call()).toBe("start");
  });

  it("names a failed proxy as the reason when the searches then don't work", async () => {
    const p = pc(["bad-proxy"], () => {});
    await p.tick();
    for (let i = 0; i < 2; i += 1) {
      p.runner.checkin({ session: "s", page: "ok", run: null }, "bad-proxy");
      const key = p.get("bad-proxy").runKey;
      const run = { key, phase: "error", error: "search_navigation_incomplete" };
      p.runner.checkin({ session: "s", page: "ok", run }, "bad-proxy");
    }
    expect(p.get("bad-proxy")).toMatchObject({ state: "needs_help", problem: "proxy_failed" });
  });

  it("writes what a profile brought in the run log, without needing a reset", async () => {
    const p = pc(["a"], () => {});
    await p.tick();
    p.runner.checkin({ session: "s", page: "ok", run: null }, "a");
    const run = {
      key: p.get("a").runKey,
      posts: 12,
      scanned: 90,
      duplicates: 30,
      added: 10,
      known: 2,
      missed: ["Painting"],
    };
    p.runner.checkin({ session: "s", page: "ok", run: { ...run, phase: "running" } }, "a");
    p.runner.checkin(
      { session: "s", page: "ok", queue: 0, run: { ...run, phase: "finished" } },
      "a",
    );
    const done = p.events.find((e) => e.includes("results"));
    expect(done).toContain("12 found, 10 new in the CRM, 2 already in the CRM, 30 seen before");
    expect(done).toContain("Painting");
  });
});
