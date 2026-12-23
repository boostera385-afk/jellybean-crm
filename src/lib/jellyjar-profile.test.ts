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
  const store: Record<string, unknown> = {};
  const sent: Array<Record<string, unknown>> = [];
  let handler: (m: unknown, s: unknown, reply: (r: Reply) => void) => unknown = () => {};
  const event = { addListener: () => {} };
  const chrome = {
    runtime: {
      onMessage: { addListener: (fn: typeof handler) => (handler = fn) },
      onInstalled: event,
      onStartup: event,
      getManifest: () => ({ version: "7.6.0" }),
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
      onAlarm: event,
    },
    action: { setBadgeText: () => {}, setBadgeBackgroundColor: () => {} },
  };
  const quiet = { log: () => {}, warn: () => {}, error: () => {}, info: () => {} };
  const ctx = vm.createContext({ chrome, console: quiet, URL, setTimeout, clearTimeout, fetch });
  ctx.importScripts = (...names: string[]) => {
    for (const n of names) vm.runInContext(n === "crm-config.js" ? crmConfig : read(n), ctx);
  };
  vm.runInContext(read("background.js"), ctx);
  const send = (message: unknown) => new Promise<Reply>((done) => handler(message, {}, done));
  return { send, sent };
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
