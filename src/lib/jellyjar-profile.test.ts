// JellyJar 7.6.0: the profile name and Account area come from the CRM download.
// Runs the extension's real background worker and page hook in a sandbox.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));

import { buildCrmConfigJs } from "./extension-settings";

const DIR = "integrations/chrome-extension/JellyJar/";
const read = (name: string) => readFileSync(DIR + name, "utf8").replace(/^\uFEFF/, "");
const PROFILES = [
  { name: "Jane Doe", area: "Austin, TX" },
  { name: "Sam Roe", area: "Tampa, FL" },
];
const CRM_CONFIG = buildCrmConfigJs(
  {
    searches: [{ label: "Doors", query: "sliding door", durationSeconds: 60, enabled: true }],
    includeKeywords: ["door"],
    excludeKeywords: ["sponsored"],
    revision: 3,
    updatedAt: null,
  },
  PROFILES,
);

type Reply = Record<string, unknown> & { config?: Record<string, unknown> };

function backgroundWorker(crmConfig = CRM_CONFIG) {
  const files: Record<string, string> = {};
  let reloads = 0;
  let onAlarm: (alarm: { name: string }) => Promise<void> = async () => {};
  const store: Record<string, unknown> = {};
  const sent: Array<Record<string, unknown>> = [];
  let handler: (m: unknown, s: unknown, reply: (r: Reply) => void) => unknown = () => {};
  const event = { addListener: () => {} };
  const chrome = {
    runtime: {
      onMessage: { addListener: (fn: typeof handler) => (handler = fn) },
      onInstalled: event,
      onStartup: event,
      getManifest: () => JSON.parse(read("manifest.json")),
      getURL: (name: string) => name,
      reload: () => (reloads += 1),
      sendMessage: (m: Record<string, unknown>, cb?: () => void) => {
        sent.push(m);
        cb?.();
      },
    },
    storage: {
      local: {
        get: (defaults: Record<string, unknown>, cb: (v: unknown) => void) =>
          cb(
            Object.fromEntries(
              Object.entries(defaults).map(([k, d]) => [k, structuredClone(store[k] ?? d)]),
            ),
          ),
        set: (values: Record<string, unknown>, cb?: () => void) => {
          Object.assign(store, structuredClone(values));
          cb?.();
        },
        remove: (_: unknown, cb?: () => void) => cb?.(),
      },
      onChanged: event,
    },
    tabs: { query: async () => [], onUpdated: event, onRemoved: event, onActivated: event },
    alarms: {
      create: () => {},
      clear: (_: unknown, cb?: (v: boolean) => void) => (cb ? cb(true) : Promise.resolve(true)),
      onAlarm: { addListener: (fn: typeof onAlarm) => (onAlarm = fn) },
    },
    action: { setBadgeText: () => {}, setBadgeBackgroundColor: () => {} },
  };
  const quiet = { log: () => {}, warn: () => {}, error: () => {}, info: () => {} };
  // The extension's own folder: `files` stands for files replaced since loading.
  const readFolder = async (name: string) => {
    const text = files[name] ?? (name === "crm-config.js" ? crmConfig : read(name));
    return { ok: text !== "", text: async () => text };
  };
  const ctx = vm.createContext({
    chrome,
    console: quiet,
    URL,
    setTimeout,
    clearTimeout,
    fetch: readFolder,
  });
  ctx.importScripts = (...names: string[]) => {
    for (const n of names) vm.runInContext(n === "crm-config.js" ? crmConfig : read(n), ctx);
  };
  vm.runInContext(read("background.js"), ctx);
  const send = (message: unknown) => new Promise<Reply>((done) => handler(message, {}, done));
  const minutePasses = () => onAlarm({ name: "nd_self_reload_alarm" });
  return { send, sent, store, files, minutePasses, reloads: () => reloads };
}

describe("JellyJar profile details", () => {
  it("fills the Account area from the CRM when only the name is saved", async () => {
    const { send } = backgroundWorker();
    await send({
      type: "SAVE_CONFIG",
      config: { incogAccountName: " jane  DOE ", accountArea: "" },
    });
    expect((await send({ type: "GET_CONFIG" })).config?.accountArea).toBe("Austin, TX");
  });

  it("keeps a saved Account area", async () => {
    const { send } = backgroundWorker();
    await send({
      type: "SAVE_CONFIG",
      config: { incogAccountName: "Jane Doe", accountArea: "Round Rock, TX" },
    });
    expect((await send({ type: "GET_CONFIG" })).config?.accountArea).toBe("Round Rock, TX");
  });

  it("uses the detected Nextdoor name when it is exactly one CRM profile", async () => {
    const { send, sent } = backgroundWorker();
    expect(await send({ type: "OWN_NAMES_FOUND", names: ["Jane Doe"] })).toMatchObject({
      detected: true,
    });
    expect((await send({ type: "GET_CONFIG" })).config).toMatchObject({
      incogAccountName: "Jane Doe",
      accountArea: "Austin, TX",
    });
    expect(sent).toContainEqual({
      type: "PROFILE_DETECTED",
      incogAccountName: "Jane Doe",
      accountArea: "Austin, TX",
    });
  });

  it("does not guess: unknown, ambiguous or already saved names change nothing", async () => {
    const { send } = backgroundWorker();
    for (const names of [["Jane"], ["Jane Doe", "Sam Roe"], [], null]) {
      expect((await send({ type: "OWN_NAMES_FOUND", names })).detected).toBe(false);
    }
    await send({ type: "SAVE_CONFIG", config: { incogAccountName: "Sam Roe" } });
    expect((await send({ type: "OWN_NAMES_FOUND", names: ["Jane Doe"] })).detected).toBe(false);
    expect((await send({ type: "GET_CONFIG" })).config?.incogAccountName).toBe("Sam Roe");
  });

  it("starts without a name or area: only the missing Nextdoor tab stops it here", async () => {
    const { send } = backgroundWorker();
    expect(await send({ type: "START_AUTO_CYCLE" })).toMatchObject({ error: "no_nextdoor_tabs" });
  });

  it("works from the source repository, with no CRM settings", async () => {
    const { send } = backgroundWorker(read("crm-config.js"));
    expect((await send({ type: "GET_CONFIG" })).ok).toBe(true);
    expect((await send({ type: "OWN_NAMES_FOUND", names: ["Jane Doe"] })).detected).toBe(false);
  });
});

describe("self-reload", () => {
  const NEW_MANIFEST = JSON.stringify({ version: "99.0.0" });

  it("does nothing while the files are the ones it runs", async () => {
    const jar = backgroundWorker();
    for (let i = 0; i < 3; i += 1) await jar.minutePasses();
    expect(jar.reloads()).toBe(0);
  });

  it("reloads once when a new version stays the same for two checks", async () => {
    const jar = backgroundWorker();
    jar.files["manifest.json"] = NEW_MANIFEST;
    await jar.minutePasses();
    expect(jar.reloads()).toBe(0);
    await jar.minutePasses();
    expect(jar.reloads()).toBe(1);
    // The reload didn't take: don't loop.
    await jar.minutePasses();
    await jar.minutePasses();
    expect(jar.reloads()).toBe(1);
  });

  it("also reloads for a new CRM download of the same version", async () => {
    const jar = backgroundWorker();
    jar.files["crm-config.js"] = CRM_CONFIG.replace(
      /"generatedAt": "[^"]*"/,
      '"generatedAt": "2030-01-01T00:00:00.000Z"',
    );
    await jar.minutePasses();
    await jar.minutePasses();
    expect(jar.reloads()).toBe(1);
  });

  it("waits for a running or paused run to end", async () => {
    const jar = backgroundWorker();
    jar.files["manifest.json"] = NEW_MANIFEST;
    for (const state of [{ running: true }, { running: false, paused: true }]) {
      jar.store.nd_auto_cycle = state;
      for (let i = 0; i < 3; i += 1) await jar.minutePasses();
      expect(jar.reloads()).toBe(0);
    }
    jar.store.nd_auto_cycle = { running: false };
    await jar.minutePasses();
    expect(jar.reloads()).toBe(1);
  });

  it("does not load a folder that is still being copied", async () => {
    const jar = backgroundWorker();
    jar.files["manifest.json"] = NEW_MANIFEST;
    jar.files["popup.js"] = "";
    for (let i = 0; i < 3; i += 1) await jar.minutePasses();
    jar.files["popup.js"] = "// half";
    await jar.minutePasses();
    jar.files["popup.js"] = "// half, and the rest";
    await jar.minutePasses();
    expect(jar.reloads()).toBe(0);
    await jar.minutePasses();
    expect(jar.reloads()).toBe(1);
  });
});

describe("page hook", () => {
  function ownNames(inline: unknown) {
    const posted: Array<{ type: string; names?: string[] }> = [];
    class XHR {}
    Object.assign(XHR.prototype, { open() {}, send() {} });
    const window = { fetch: async () => {}, postMessage: (m: never) => posted.push(m) };
    const document = {
      readyState: "complete",
      querySelectorAll: () => [{ textContent: JSON.stringify(inline) }],
    };
    vm.runInNewContext(read("page_hook.js"), {
      window,
      document,
      XMLHttpRequest: XHR,
      location: { origin: "https://nextdoor.com" },
      URL,
    });
    return posted.filter((m) => m.type === "ND_OWN_NAMES_FOUND").flatMap((m) => m.names ?? []);
  }

  it("reads the logged-in user's name, in the shapes it may come in", () => {
    expect(ownNames({ data: { me: { user: { name: { displayName: "Jane Doe" } } } } })).toEqual([
      "Jane Doe",
    ]);
    expect(ownNames({ currentUser: { firstName: "Sam", lastName: "Roe" } })).toEqual(["Sam Roe"]);
  });

  it("ignores post authors", () => {
    expect(
      ownNames({ feed: [{ author: { displayName: "Jane Doe" }, user: { name: "X" } }] }),
    ).toEqual([]);
  });
});

it("the download carries only the profiles' names and areas", () => {
  const extra = [{ name: "Jane Doe", area: "Austin, TX", incogniton_profile_id: "secret" }];
  const js = buildCrmConfigJs(
    { searches: [], includeKeywords: [], excludeKeywords: [], revision: 1, updatedAt: null },
    extra,
  );
  expect(js).toContain("Jane Doe");
  expect(js).not.toContain("secret");
});
