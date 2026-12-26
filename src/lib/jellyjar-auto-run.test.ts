// JellyJar's side of Auto Run: the real background worker in a sandbox, with a
// Bridge that answers what the test says.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/integrations/supabase/client", () => ({ supabase: {} }));

import { buildCrmConfigJs } from "./extension-settings";

const DIR = "integrations/chrome-extension/JellyJar/";
const read = (name: string) => readFileSync(DIR + name, "utf8").replace(/^\uFEFF/, "");
const search = (query: string) => ({ label: query, query, durationSeconds: 60, enabled: true });

type Tab = { id: number; url: string; title: string; status: string; active: boolean };
type Report = {
  session: string;
  page: string;
  limited: number;
  pageUrl: string;
  profile: string;
  queue: number;
  run: null | { key: string; phase: string; progress: string; posts: number };
};

function worker({
  tabs = [] as Tab[],
  bridgeUp = true,
  searches = [search("doors"), search("paint")] as ReturnType<typeof search>[] | null,
} = {}) {
  const crmConfig = searches
    ? buildCrmConfigJs({
        searches,
        includeKeywords: ["door"],
        excludeKeywords: [],
        revision: 3,
        updatedAt: null,
      })
    : read("crm-config.js");
  const store: Record<string, unknown> = {};
  const session: Record<string, unknown> = {};
  const listeners: Record<string, (...args: never[]) => unknown> = {};
  const on = (name: string) => ({
    addListener: (fn: (...args: never[]) => unknown) => (listeners[name] = fn),
  });
  const reports: Report[] = [];
  const scans: Record<string, unknown>[] = [];
  const page = { text: "" };
  const site = { broken: "", opened: [] as string[] };
  const bridge = { reply: { command: "none" } as Record<string, unknown> };
  const area = (data: Record<string, unknown>) => ({
    get: (ask: string | Record<string, unknown>, cb?: (v: unknown) => void) => {
      const defaults = typeof ask === "string" ? { [ask]: undefined } : ask;
      const found = Object.fromEntries(
        Object.entries(defaults).map(([k, d]) => [k, structuredClone(data[k] ?? d)]),
      );
      return cb ? cb(found) : Promise.resolve(found);
    },
    set: (values: Record<string, unknown>, cb?: () => void) => {
      Object.assign(data, structuredClone(values));
      return cb ? cb() : Promise.resolve();
    },
  });
  const chrome = {
    runtime: {
      lastError: null,
      onMessage: on("message"),
      onInstalled: on("installed"),
      onStartup: on("startup"),
      getManifest: () => JSON.parse(read("manifest.json")),
      getURL: (name: string) => name,
      reload: () => {},
      sendMessage: (_: unknown, cb?: () => void) => cb?.(),
    },
    storage: { local: area(store), session: area(session), onChanged: on("changed") },
    tabs: {
      query: async () => tabs,
      get: async (id: number) => tabs.find((t) => t.id === id),
      create: async ({ url }: { url: string }) => {
        const tab = { id: tabs.length + 1, url, title: "", status: "complete", active: true };
        tabs.push(tab);
        return tab;
      },
      update: async (id: number, patch: Partial<Tab>) => {
        const query = patch.url && new URL(patch.url).searchParams.get("query");
        if (query) site.opened.push(query);
        if (query && query === site.broken) throw new Error("net::ERR_PROXY_CONNECTION_FAILED");
        return Object.assign(tabs.find((t) => t.id === id)!, patch);
      },
      sendMessage: (
        _id: number,
        message: { type: string; config: Record<string, unknown> },
        a?: unknown,
        b?: unknown,
      ) => {
        if (message.type === "START_ACTIVITY") scans.push(message.config);
        const cb = [a, b].find((x) => typeof x === "function") as
          | ((v: unknown) => void)
          | undefined;
        return cb ? cb({ ok: true }) : Promise.resolve({ ok: true });
      },
      onUpdated: { addListener: () => {}, removeListener: () => {} },
      onRemoved: on("removed"),
      onActivated: on("activated"),
    },
    scripting: { executeScript: async () => [{ result: page.text }] },
    alarms: {
      create: () => {},
      clear: (_: unknown, cb?: (v: boolean) => void) => (cb ? cb(true) : Promise.resolve(true)),
      onAlarm: on("alarm"),
    },
    action: { setBadgeText: () => {}, setBadgeBackgroundColor: () => {} },
  };
  const quiet = { log: () => {}, warn: () => {}, error: () => {}, info: () => {} };
  const ctx = vm.createContext({
    chrome,
    console: quiet,
    URL,
    crypto,
    clearTimeout,
    // Waits inside JellyJar pass at once; its repeat every 10 seconds is left to the test.
    setTimeout: (fn: () => void, ms: number) => (ms === 10_000 ? 0 : setTimeout(fn, 0)),
    fetch: async (url: string, init: { body: string }) => {
      if (!bridgeUp || !url.startsWith("http://127.0.0.1:27842")) throw new TypeError("failed");
      reports.push(JSON.parse(init.body));
      return { ok: true, json: async () => bridge.reply };
    },
  });
  ctx.importScripts = (...names: string[]) => {
    for (const n of names) vm.runInContext(n === "crm-config.js" ? crmConfig : read(n), ctx);
  };
  vm.runInContext(read("background.js"), ctx);
  const wait = () => new Promise((r) => setTimeout(r, 60));
  const alarm = async (name: string) => {
    await listeners.alarm({ name } as never);
    await wait();
  };
  return {
    store,
    tabs,
    bridge,
    page,
    site,
    reports,
    scans,
    alarm,
    auto: () => store.nd_auto_cycle as Record<string, unknown>,
    listeners,
    wait,
    report: async () => {
      await alarm("nd_bridge_alarm");
      return reports.at(-1)!;
    },
  };
}

const START = {
  command: "start",
  key: "item:1",
  profile: { name: "Jane Doe", area: "Austin, TX" },
};
const config = (w: ReturnType<typeof worker>) => w.store.ndConfig as Record<string, unknown>;

describe("JellyJar in Auto Run", () => {
  it("starts with Garage Door, runs the remaining searches in order and stops", async () => {
    const w = worker({ searches: [search("doors"), search(" gARage  dOOr "), search("paint")] });
    expect((await w.report()).run).toBeNull();
    w.bridge.reply = START;
    await w.report();
    expect(w.tabs).toHaveLength(1);
    expect(new URL(w.tabs[0].url).searchParams.get("query")).toBe("Garage Door");
    expect(w.scans).toHaveLength(1);
    expect(w.scans[0].startFromTop).toBe(true);
    expect(config(w)).toMatchObject({
      incogAccountName: "Jane Doe",
      accountArea: "Austin, TX",
      searchPlanMode: "rotation",
    });
    expect(await w.report()).toMatchObject({
      profile: "Jane Doe",
      page: "ok",
      run: { key: "item:1", phase: "running", progress: "1 of 3 · Search: Garage Door" },
    });
    await w.alarm("nd_auto_cycle_alarm");
    // A pause first, then the next search.
    expect(w.auto()).toMatchObject({ phase: "gap" });
    expect((await w.report()).run).toMatchObject({ progress: "1 of 3 · Search: Garage Door" });
    await w.alarm("nd_auto_cycle_alarm");
    expect((await w.report()).run).toMatchObject({
      phase: "running",
      progress: "2 of 3 · Search: doors",
    });
    await w.alarm("nd_auto_cycle_alarm");
    await w.alarm("nd_auto_cycle_alarm");
    expect((await w.report()).run).toMatchObject({ progress: "3 of 3 · Search: paint" });
    expect(
      w.scans.map((config) => new URL(String(config.searchUrl)).searchParams.get("query")),
    ).toEqual(["Garage Door", "doors", "paint"]);
    await w.alarm("nd_auto_cycle_alarm");
    expect((await w.report()).run).toMatchObject({ phase: "finished" });
    // The same key again starts nothing.
    expect((await w.report()).run).toMatchObject({ phase: "finished" });
  });

  it("tries a search that does not load twice, names it and goes on in order", async () => {
    const w = worker({ searches: [search("garage door"), search("paint"), search("doors")] });
    w.bridge.reply = START;
    await w.report();
    w.site.broken = "paint";
    for (let i = 0; i < 2; i += 1) await w.alarm("nd_auto_cycle_alarm");
    expect(w.site.opened.filter((q) => q === "paint")).toHaveLength(2);
    expect((await w.report()).run).toMatchObject({ phase: "running", missed: ["paint"] });
    for (let i = 0; i < 2; i += 1) await w.alarm("nd_auto_cycle_alarm");
    expect((await w.report()).run).toMatchObject({ progress: "3 of 3 · Search: doors" });
    w.bridge.reply = { ...START, key: "item:2" };
    w.site.broken = "";
    await w.report();
    expect((await w.report()).run).toMatchObject({
      progress: "1 of 3 · Search: Garage Door",
      missed: [],
    });
  });

  it("trims old data at the start, never the sent list or unsent posts", async () => {
    const w = worker();
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `p${i}` }));
    const seen = many(9_000).map((p) => p.id);
    Object.assign(w.store, {
      nd_posts: many(9_000),
      nd_scan_logs: many(9_000),
      nd_seen_ids: seen,
      nd_sheets_queue: [{ id: "unsent" }],
    });
    w.bridge.reply = START;
    await w.report();
    expect(w.store.nd_posts).toHaveLength(2_000);
    expect((w.store.nd_posts as { id: string }[])[0].id).toBe("p0");
    expect(w.store.nd_scan_logs).toHaveLength(3_000);
    expect(w.store.nd_seen_ids).toEqual(seen);
    expect(w.store.nd_sheets_queue).toEqual([{ id: "unsent" }]);
  });

  it("stops at Nextdoor's limit and does not search again before the wait is over", async () => {
    const w = worker();
    w.bridge.reply = START;
    await w.report();
    w.page.text = "Throttled, wait 3600 seconds.";
    const report = await w.report();
    expect(report).toMatchObject({ page: "limited", run: { phase: "limited" } });
    expect(report.limited).toBeGreaterThan(3500);
    expect(w.auto()).toMatchObject({ running: false });
    // Still waiting when the page itself is gone.
    w.page.text = "";
    w.bridge.reply = { ...START, key: "item:2" };
    await w.report();
    expect(await w.report()).toMatchObject({ page: "limited", run: { phase: "error" } });
    expect(w.auto()).toMatchObject({ running: false });
  });

  it("does not take a post about waiting for the limit", async () => {
    const w = worker();
    w.bridge.reply = START;
    await w.report();
    w.page.text = "The plumber made me wait 3600 seconds!";
    expect(await w.report()).toMatchObject({ page: "ok", limited: 0, run: { phase: "running" } });
  });

  it("replaces a wrong saved name and other run settings", async () => {
    const w = worker();
    w.store.ndConfig = { incogAccountName: "Wrong", accountArea: "X", sourceMode: "recent" };
    w.bridge.reply = START;
    await w.report();
    expect(config(w)).toMatchObject({ incogAccountName: "Jane Doe", sourceMode: "search" });
  });

  it("starts a new command at keyword one and resets the previous session counters", async () => {
    const w = worker();
    w.bridge.reply = START;
    await w.report();
    await w.alarm("nd_auto_cycle_alarm");
    await w.alarm("nd_auto_cycle_alarm");
    expect((await w.report()).run?.progress).toBe("2 of 3 · Search: doors");
    w.store.nd_stats = { sessionCaptured: 18, totalCaptured: 40 };
    w.store.nd_sheets_queue = [{ id: "unsent" }];
    w.store.nd_seen_ids = ["seen-before"];
    w.bridge.reply = { ...START, key: "item:2" };
    await w.report();
    expect((await w.report()).run).toMatchObject({
      key: "item:2",
      phase: "running",
      progress: "1 of 3 · Search: Garage Door",
      posts: 0,
    });
    expect(w.store.nd_stats).toMatchObject({ sessionCaptured: 0, totalCaptured: 40 });
    expect(w.store.nd_sheets_queue).toEqual([{ id: "unsent" }]);
    expect(w.store.nd_seen_ids).toEqual(["seen-before"]);
    expect(w.tabs).toHaveLength(1);
  });

  it.each([
    { searches: null, progress: "1 of 11 · Search: Garage Door" },
    {
      searches: [search("paint"), search("garage door repair")],
      progress: "1 of 2 · Search: Garage Door",
    },
  ])(
    "starts Garage Door with the built-in rotation or the old saved keyword: $progress",
    async ({ searches, progress }) => {
      const w = worker({ searches });
      w.store.ndConfig = { accountArea: "Austin, TX" };
      w.bridge.reply = { ...START, profile: { name: "Jane Doe", area: "" } };
      await w.report();
      expect((await w.report()).run).toMatchObject({ phase: "running", progress });
      expect(config(w).accountArea).toBe("Austin, TX");
    },
  );

  it("starts the popup's search rotation at Garage Door on an existing tab", async () => {
    const w = worker({
      tabs: [
        {
          id: 1,
          url: "https://nextdoor.com/search/posts/?query=paint",
          title: "Search",
          status: "complete",
          active: true,
        },
      ],
    });
    w.store.nd_stats = { sessionCaptured: 12 };
    const reply = await new Promise((done) =>
      w.listeners.message({ type: "START_AUTO_CYCLE" } as never, {} as never, done as never),
    );
    expect(reply).toMatchObject({ ok: true });
    expect(new URL(w.tabs[0].url).searchParams.get("query")).toBe("Garage Door");
    expect(w.auto()).toMatchObject({
      currentSegmentIndex: 0,
      currentSourceLabel: "Search: Garage Door",
    });
    expect(w.store.nd_stats).toMatchObject({ sessionCaptured: 0 });
  });

  it("says when the run was stopped before its end", async () => {
    const w = worker();
    w.bridge.reply = START;
    await w.report();
    await new Promise((done) =>
      w.listeners.message({ type: "STOP_AUTO_CYCLE" } as never, {} as never, done as never),
    );
    expect((await w.report()).run).toMatchObject({ phase: "stopped" });
  });

  it("tells a login page and a check from a normal page, without the address details", async () => {
    const tab = { id: 1, url: "", title: "", status: "complete", active: true };
    const w = worker({ tabs: [tab] });
    const page = async (url: string, title = "") => {
      Object.assign(tab, { url: `https://nextdoor.com${url}`, title });
      const { page: state, pageUrl } = await w.report();
      return [state, pageUrl];
    };
    expect(await page("/news_feed/?x=1")).toEqual(["ok", "https://nextdoor.com/news_feed/"]);
    expect(await page("/login/?next=secret")).toEqual([
      "logged_out",
      "https://nextdoor.com/login/",
    ]);
    expect((await page("/"))[0]).toBe("logged_out");
    expect((await page("/account/verify_email/"))[0]).toBe("verify");
    expect((await page("/news_feed/", "Just a moment..."))[0]).toBe("verify");
    expect((await page("/search/posts/?query=verify"))[0]).toBe("ok");
  });

  it("keeps one session per opened browser", async () => {
    const w = worker();
    const { session } = await w.report();
    expect((await w.report()).session).toBe(session);
    expect((await worker().report()).session).not.toBe(session);
  });

  it("does nothing without a Bridge, or in a profile opened by hand", async () => {
    const alone = worker({ bridgeUp: false });
    await alone.alarm("nd_bridge_alarm");
    const byHand = worker();
    await byHand.report();
    for (const w of [alone, byHand]) {
      expect(w.tabs).toHaveLength(0);
      expect(w.store.nd_bridge_run).toBeUndefined();
    }
  });
});
