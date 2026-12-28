// Auto Run in the Bridge: the real runner on a virtual clock, with a stand-in
// Incogniton and JellyJar that can be slow, fail, freeze or lose their login.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const BRIDGE = "../../integrations/incogniton-bridge/";
const { Runner } = require(`${BRIDGE}runner.js`);
const { Capacity, memoryRoom } = require(`${BRIDGE}capacity.js`);
const { averageGb } = require(`${BRIDGE}system.js`);
const { openProfile, closeProfile, createIncogniton } = require(`${BRIDGE}incogniton.js`);
const { discoverJellyJar } = require(`${BRIDGE}discover.js`);
const { readConfig, saveConfig } = require(`${BRIDGE}config.js`);
const { createUpdates } = require(`${BRIDGE}updates.js`);
const { updateAll } = require(`${BRIDGE}jellyjar.js`);

const MINUTE = 60_000;

/** Time that only moves when `advance` is called; everything due runs in order. */
function virtualClock() {
  let time = 1_000_000;
  const timers: { at: number; go: () => void }[] = [];
  const settle = () => new Promise<void>((r) => setImmediate(r));
  return {
    now: () => time,
    sleep: (ms: number) => new Promise<void>((go) => timers.push({ at: time + ms, go })),
    async advance(ms: number) {
      const end = time + ms;
      for (;;) {
        await settle();
        timers.sort((a, b) => a.at - b.at);
        if (!timers.length || timers[0].at > end) break;
        const next = timers.shift()!;
        time = next.at;
        next.go();
      }
      time = end;
      await settle();
    },
  };
}

type Behaviour = {
  /** From when Nextdoor shows its "wait 3600 seconds" page. */
  limitedAt?: number;
  openAfter?: number; // ms until launched
  failLaunches?: number; // launches that never open
  noJellyJar?: boolean;
  page?: string;
  scanned?: number;
  stopRuns?: number; // runs that end early
  freezeAt?: number; // ms after opening
  queue?: number; // posts that never get sent
  version?: string;
  savedName?: string;
  runMs?: number;
};
type Sim = {
  launches: number;
  openAt: number | null;
  closingUntil: number;
  session: string;
  run: { key: string; startedAt: number } | null;
  runsStarted: number;
};
type Run = { id: string; status: string };

function world(names: string[], behaviour: Record<string, Behaviour> = {}, capacity = 6) {
  const clock = virtualClock();
  const sims = new Map<string, Sim>();
  const sim = (id: string) => {
    if (!sims.has(id)) {
      sims.set(id, {
        launches: 0,
        openAt: null,
        closingUntil: 0,
        session: "",
        run: null,
        runsStarted: 0,
      });
    }
    return sims.get(id)!;
  };
  let sessions = 0;
  const net = { down: false, starts: 0, canStart: true, peak: 0 };
  const isOpen = (id: string) => sim(id).openAt !== null && sim(id).openAt! <= clock.now();
  const close = (id: string) => {
    const s = sim(id);
    if (s.openAt !== null) s.closingUntil = clock.now() + 8_000;
    Object.assign(s, { openAt: null, run: null });
    return { ok: true, answer: "200 ok" };
  };
  const inc = {
    alive: async () => !net.down,
    async launch(id: string) {
      if (net.down) return { ok: false, down: true, answer: "down" };
      const s = sim(id);
      s.launches += 1;
      if (s.launches > (behaviour[id]?.failLaunches ?? 0)) {
        s.openAt = clock.now() + (behaviour[id]?.openAfter ?? 10_000);
        s.session = `s${(sessions += 1)}`;
        s.run = null;
      }
      // Incogniton says ok either way: that is the bug this replaces.
      return { ok: true, down: false, answer: "200 ok" };
    },
    stop: async (id: string) => close(id),
    forceStop: async (id: string) => close(id),
    async status(id: string) {
      if (net.down) return { state: "unknown", down: true, answer: "down" };
      const s = sim(id);
      const state = isOpen(id)
        ? "open"
        : s.openAt !== null || s.closingUntil > clock.now()
          ? "busy"
          : "closed";
      return { state, down: false, answer: state };
    },
  };
  const notes: string[] = [];
  const load = { memory: 0.6, cpu: 0.3 };
  const system = {
    load: () => load,
    keepAwake: () => {},
    notify: (title: string) => notes.push(title),
    startIncogniton: async () => {
      net.starts += 1;
      if (net.canStart) net.down = false;
      return net.canStart;
    },
  };
  let disk: string | null = null;
  const canaries: boolean[] = [];
  const make = () =>
    new Runner({
      inc,
      clock,
      system,
      store: {
        load: () => (disk ? JSON.parse(disk) : null),
        save: (v: unknown) => (disk = JSON.stringify(v)),
      },
      onCanary: (ok: boolean) => canaries.push(ok),
    });

  // The CRM's side of bridge_sync (tested for real in auto-run-sql.test.ts).
  const done = ["done", "failed", "skipped", "cancelled"];
  const run: Run = { id: "run", status: "running" };
  const items = names.map((name, position) => ({
    id: `item-${name}`,
    incogniton_profile_id: name,
    name,
    area: `${name} City`,
    position,
    state: "waiting",
    attempts: 0,
    posts: 0,
    problem: null as string | null,
    command: null as string | null,
  }));
  const events: { kind: string; detail: string }[] = [];
  const self = {
    runner: make(),
    offline: false,
    alert: "",
    retry: 0,
  };
  function sync() {
    if (self.offline) return;
    const report = self.runner.report();
    for (const r of report.items) {
      const item = items.find((i) => i.id === r.id);
      if (!item || done.includes(item.state)) continue;
      if (r.command_done && r.command_done === item.command) item.command = null;
      Object.assign(item, { state: r.state, posts: r.posts, problem: r.problem });
      Object.assign(item, { position: r.position, attempts: r.attempts });
    }
    events.push(...report.events);
    if (report.pause) Object.assign(run, { status: "paused" });
    if (report.pause) self.alert = report.pause.reason;
    if (report.pause) self.retry = report.pause.retry_minutes;
    self.runner.reported(report);
    const left = items.filter((i) => !done.includes(i.state));
    self.runner.receive({
      pc: { start_capacity: capacity, max_capacity: 10 },
      run: left.length ? { ...run, items: left } : null,
    });
  }
  function jellyJars() {
    for (const [id, s] of sims) {
      const b = behaviour[id] ?? {};
      if (!isOpen(id) || b.noJellyJar) continue;
      if (b.freezeAt !== undefined && s.launches === 1 && clock.now() - s.openAt! > b.freezeAt) {
        continue;
      }
      const ran = s.run ? clock.now() - s.run.startedAt : 0;
      const early = s.runsStarted <= (b.stopRuns ?? 0);
      const phase = !s.run
        ? "idle"
        : early
          ? "stopped"
          : ran > (b.runMs ?? 10 * MINUTE)
            ? "finished"
            : "running";
      const reply = self.runner.checkin({
        session: s.session,
        version: b.version ?? "7.7.0",
        profile: b.savedName ?? "",
        page: b.page ?? "ok",
        queue: b.queue ?? 0,
        limited: b.limitedAt !== undefined && clock.now() >= b.limitedAt ? 3600 : 0,
        run: s.run && { key: s.run.key, phase, posts: 5, scanned: b.scanned ?? 40 },
      });
      if (reply.command === "start") {
        s.run = { key: reply.key, startedAt: clock.now() };
        s.runsStarted += 1;
      }
    }
  }
  async function pass(ms: number) {
    for (let t = 0; t < ms; t += 5_000) {
      sync();
      await self.runner.tick();
      jellyJars();
      net.peak = Math.max(net.peak, [...sims.keys()].filter((id) => isOpen(id)).length);
      await clock.advance(5_000);
    }
  }
  const state = (name: string) => items.find((i) => i.name === name)!.state;
  return Object.assign(self, {
    pass,
    items,
    run,
    events,
    notes,
    canaries,
    load,
    net,
    sim,
    state,
    behaviour,
    inc,
    clock,
    help: (name: string, command: string) =>
      (items.find((i) => i.name === name)!.command = command),
    restart: () => (self.runner = make()),
  });
}

describe("Nextdoor's limit", () => {
  it("closes the profile at once, keeps the reason, and goes on with the others", async () => {
    const w = world(["A", "B"], { A: { limitedAt: 0 } }, 1);
    await w.pass(30 * MINUTE);
    expect(w.items.map((i) => [i.state, i.problem, i.attempts])).toEqual([
      ["skipped", "limited", 1],
      ["done", null, 1],
    ]);
    expect(w.sim("A").runsStarted).toBe(0);
    expect(w.run.status).toBe("running");
  });

  it("gives found posts a minute to be sent, then closes anyway", async () => {
    const w = world(["A"], { A: { limitedAt: 0, queue: 4 } });
    await w.pass(40_000);
    expect(w.state("A")).toBe("sending");
    await w.pass(3 * MINUTE);
    expect(w.state("A")).toBe("skipped");
  });

  it("pauses the run after two limited profiles, and opens no more", async () => {
    const w = world(["A", "B", "C"], { A: { limitedAt: 0 }, B: { limitedAt: 0 } }, 1);
    await w.pass(20 * MINUTE);
    expect(w.run.status).toBe("paused");
    expect(w.alert).toMatch(/Nextdoor limited 2 profiles/);
    expect(w.sim("C").launches).toBe(0);
    expect(w.retry).toBe(60);
  });
});

describe("a normal run", () => {
  it("runs every profile once, within capacity, and closes them all", async () => {
    const names = ["A", "B", "C", "D", "E"];
    const w = world(names, {}, 2);
    w.load.memory = 0.17; // 2.7 of 16 GB: enough to go on, not enough to add a third
    await w.pass(45 * MINUTE);
    expect(w.items.map((i) => [i.state, i.posts, i.attempts])).toEqual(
      names.map(() => ["done", 5, 1]),
    );
    expect(w.net.peak).toBe(2);
    expect(w.runner.idle).toBe(true);
    expect(w.runner.items.size).toBe(0);
  });

  it("opens the first profile within a minute, and one at a time", async () => {
    const w = world(["A", "B"], { A: { openAfter: 40_000 } });
    await w.pass(30_000);
    expect(w.sim("A").launches).toBe(1);
    expect(w.sim("B").launches).toBe(0);
  });

  it("tells each JellyJar which profile it is", async () => {
    const w = world(["A"], { A: { savedName: "Someone else" } });
    await w.pass(3 * MINUTE);
    expect(w.state("A")).toBe("running");
    expect(w.runner.checkin({ session: "s1", run: {} }).profile).toEqual({
      name: "A",
      area: "A City",
    });
  });

  it("leaves a profile alone that a person opened by hand", async () => {
    const w = world(["A"], { A: { openAfter: 60_000 } });
    w.runner.checkin({ session: "by-hand", profile: "Other" });
    await w.pass(20_000);
    expect(w.runner.checkin({ session: "by-hand", profile: "Other" }).command).toBe("none");
    await w.pass(4 * MINUTE);
    expect(w.runner.checkin({ session: "by-hand", profile: "Other" }).command).toBe("none");
    expect(w.state("A")).toBe("running");
  });

  it("goes on while the CRM can't be reached", async () => {
    const w = world(["A", "B"], {}, 1);
    await w.pass(MINUTE);
    w.offline = true;
    await w.pass(30 * MINUTE);
    expect(w.sim("B").launches).toBe(1);
    w.offline = false;
    await w.pass(10_000);
    expect([w.state("A"), w.state("B")]).toEqual(["done", "done"]);
  });
});

describe("problems it fixes itself", () => {
  it("tries a launch again that was accepted but did not open", async () => {
    const w = world(["A"], { A: { failLaunches: 2 } });
    await w.pass(20 * MINUTE);
    expect(w.state("A")).toBe("done");
    expect(w.sim("A").launches).toBe(3);
    expect(w.events.filter((e) => /launch try \d failed/.test(e.kind))).toHaveLength(2);
  });

  it("opens a profile again that froze, and starts a run again that stopped", async () => {
    const w = world(["A", "B"], { A: { freezeAt: 2 * MINUTE }, B: { stopRuns: 1 } });
    await w.pass(30 * MINUTE);
    expect([w.state("A"), w.state("B")]).toEqual(["done", "done"]);
    expect(w.sim("A").launches).toBe(2);
    expect(w.sim("B").runsStarted).toBe(2);
  });

  it("starts Incogniton when it is closed", async () => {
    const w = world(["A"]);
    w.net.down = true;
    await w.pass(15 * MINUTE);
    expect(w.net.starts).toBe(1);
    expect(w.state("A")).toBe("done");
  });

  it("goes on after the Bridge restarted, with the profiles still open", async () => {
    const w = world(["A", "B", "C"], { C: { openAfter: 30_000 } });
    await w.pass(90_000);
    w.restart();
    await w.pass(25 * MINUTE);
    expect(w.items.map((i) => i.state)).toEqual(["done", "done", "done"]);
    expect([w.sim("A").launches, w.sim("B").launches]).toEqual([1, 1]);
  });
});

describe("problems for a person", () => {
  it("asks for help with a login, keeps the others going, and goes on once logged in", async () => {
    const w = world(["A", "B"], { A: { page: "logged_out" } });
    await w.pass(4 * MINUTE);
    expect(w.items[0]).toMatchObject({ state: "needs_help", problem: "logged_out" });
    expect(w.state("B")).toBe("running");
    expect(w.notes).toContain("A needs help");
    w.behaviour.A.page = "ok";
    await w.pass(20 * MINUTE);
    expect([w.state("A"), w.state("B")]).toEqual(["done", "done"]);
  });

  it("uses the person's answer: skip, retry and continue", async () => {
    const stuck = { page: "verify" };
    const w = world(["A", "B", "C"], { A: { ...stuck }, B: { ...stuck }, C: { queue: 3 } });
    await w.pass(3 * MINUTE);
    w.help("A", "skip");
    w.behaviour.B = {};
    w.help("B", "retry");
    await w.pass(16 * MINUTE);
    expect([w.state("A"), w.state("B")]).toEqual(["skipped", "done"]);
    expect(w.sim("B").launches).toBe(2);
    expect(w.items[2]).toMatchObject({ state: "needs_help", problem: "posts_not_sending" });
    w.behaviour.C = {};
    w.help("C", "continue");
    await w.pass(2 * MINUTE);
    expect(w.state("C")).toBe("done");
    expect(w.sim("C").runsStarted).toBe(1);
  });

  it("closes a profile nobody helped, tries it once more at the end, then gives up", async () => {
    const w = world(["A", "B"], { A: { page: "logged_out" } }, 1);
    await w.pass(20 * MINUTE);
    expect(w.state("B")).toBe("running");
    await w.pass(40 * MINUTE);
    expect([w.state("A"), w.state("B")]).toEqual(["failed", "done"]);
    expect(w.items[0].problem).toBe("logged_out");
    expect(w.sim("A").launches).toBe(2);
    expect(w.runner.idle).toBe(true);
  });

  it("says so when a run saw no posts at all, or JellyJar never reports", async () => {
    const w = world(["A", "B"], { A: { scanned: 0, runMs: MINUTE }, B: { noJellyJar: true } });
    await w.pass(12 * MINUTE);
    expect(w.items.map((i) => i.problem)).toEqual(["no_posts", "no_jellyjar"]);
  });

  it("pauses the run after 3 profiles in a row didn't open", async () => {
    const names = ["A", "B", "C", "D"];
    const w = world(names, Object.fromEntries(names.map((n) => [n, { failLaunches: 99 }])));
    await w.pass(25 * MINUTE);
    expect(w.run.status).toBe("paused");
    expect(w.alert).toMatch(/3 profiles in a row/);
    expect(w.sim("D").launches).toBe(0);
    for (const name of names) w.behaviour[name].failLaunches = 0;
    w.run.status = "running";
    await w.pass(15 * MINUTE);
    expect(w.items.map((item) => item.state)).toEqual(["done", "done", "done", "done"]);
  });

  it("reports a JellyJar connection pause separately from a launch failure", async () => {
    const w = world(["A", "B", "C", "D"], {
      A: { noJellyJar: true },
      B: { noJellyJar: true },
      C: { noJellyJar: true },
    });
    await w.pass(13 * MINUTE);
    expect(w.run.status).toBe("paused");
    expect(w.alert).toContain("opened but JellyJar did not connect");
    expect(w.sim("D").launches).toBe(0);
  });

  it("pauses when Incogniton can't be started, and resumes", async () => {
    const w = world(["A"]);
    Object.assign(w.net, { down: true, canStart: false });
    await w.pass(2 * MINUTE);
    expect(w.run.status).toBe("paused");
    Object.assign(w.net, { down: false });
    w.run.status = "running";
    await w.pass(15 * MINUTE);
    expect(w.state("A")).toBe("done");
  });

  it("doesn't take over a profile someone has open", async () => {
    const w = world(["A"]);
    w.sim("A").openAt = 0;
    await w.pass(MINUTE);
    expect(w.items[0]).toMatchObject({ state: "waiting", problem: "already_open" });
    await w.pass(11 * MINUTE);
    expect(w.items[0]).toMatchObject({ state: "skipped", problem: "already_open" });
    expect(w.sim("A").openAt).toBe(0);
  });
});

describe("without a person", () => {
  it("opens a profile later that was open by hand the first time", async () => {
    const w = world(["A"]);
    w.sim("A").openAt = 0;
    await w.pass(MINUTE);
    w.sim("A").openAt = null;
    await w.pass(25 * MINUTE);
    expect(w.state("A")).toBe("done");
  });

  it("does not ask for a login when the login page only passes by", async () => {
    const w = world(["A"]);
    await w.pass(MINUTE);
    w.behaviour.A = { page: "logged_out" };
    await w.pass(10_000);
    w.behaviour.A = {};
    await w.pass(12 * MINUTE);
    expect(w.state("A")).toBe("done");
    expect(w.sim("A").runsStarted).toBe(1);
    expect(w.notes).toEqual([]);
  });

  it("doesn't take one profile that keeps failing for a problem of the PC", async () => {
    const w = world(["A"], { A: { noJellyJar: true } });
    await w.pass(4 * MINUTE);
    for (let i = 0; i < 3; i += 1) {
      w.help("A", "retry");
      await w.pass(5 * MINUTE);
    }
    expect(w.state("A")).toBe("needs_help");
    expect(w.run.status).toBe("running");
  });

  it("pauses the whole PC for 15 minutes, and tells no person yet", async () => {
    const names = ["A", "B", "C"];
    const w = world(names, Object.fromEntries(names.map((n) => [n, { failLaunches: 99 }])));
    await w.pass(25 * MINUTE);
    expect(w.retry).toBe(15);
    expect(w.notes).not.toContain("Auto Run is paused");
  });
});

describe("two runs at once", () => {
  const given = (id: string, status: string, names: string[]) => ({
    id,
    status,
    items: names.map((name, position) => ({
      id: `item-${name}`,
      incogniton_profile_id: name,
      name,
      position,
      state: "waiting",
    })),
  });
  function pc() {
    const w = world(["A", "B"]);
    const pcOf = { start_capacity: 6, max_capacity: 10 };
    return {
      w,
      receive: (...runs: ReturnType<typeof given>[]) =>
        w.runner.receive({ pc: pcOf, run: runs[0] ?? null, runs }),
      async tick(ms: number) {
        for (let t = 0; t < ms; t += 5_000) {
          await w.runner.tick();
          await w.clock.advance(5_000);
        }
      },
    };
  }

  it("opens the first run's profiles first, then the next run's", async () => {
    const { w, receive, tick } = pc();
    receive(given("one", "running", ["A"]), given("two", "running", ["B"]));
    await tick(5_000);
    expect([w.sim("A").launches, w.sim("B").launches]).toEqual([1, 0]);
    await tick(30_000);
    expect(w.sim("B").launches).toBe(0); // no JellyJar answered in A yet
  });

  it("opens nothing of a paused run, and closes only the stopped one", async () => {
    const { w, receive, tick } = pc();
    receive(given("one", "paused", ["A"]), given("two", "running", ["B"]));
    await tick(30_000);
    expect([w.sim("A").launches, w.sim("B").launches]).toEqual([0, 1]);
    receive(given("one", "stopping", ["A"]), given("two", "running", ["B"]));
    await tick(5_000);
    expect(w.runner.items.get("item-A").state).toBe("cancelled");
    expect(w.runner.items.get("item-B").state).toBe("opening");
  });

  it("keeps both after a restart, and reads the state of an older Bridge", async () => {
    const { w, receive } = pc();
    receive(given("one", "running", ["A"]), given("two", "running", ["B"]));
    w.restart();
    expect(w.runner.runs.map((r: { id: string }) => r.id)).toEqual(["one", "two"]);
    const old = new Runner({
      inc: {},
      clock: virtualClock(),
      system: {},
      store: {
        load: () => ({
          run: { id: "r", status: "running" },
          items: [{ id: "i", state: "waiting" }],
        }),
        save: () => {},
      },
    });
    expect(old.runOf(old.items.get("i"))).toMatchObject({ id: "r" });
  });
});

describe("pause and stop", () => {
  it("pause opens nothing new but lets open profiles finish", async () => {
    const w = world(["A", "B"], {}, 1);
    await w.pass(MINUTE);
    w.run.status = "paused";
    await w.pass(20 * MINUTE);
    expect([w.state("A"), w.state("B")]).toEqual(["done", "waiting"]);
  });

  it("stop closes everything, also a profile that is just opening", async () => {
    const w = world(["A", "B", "C"], { B: { openAfter: 60_000 } });
    await w.pass(50_000);
    w.run.status = "stopping";
    await w.pass(4 * MINUTE);
    expect(w.items.map((i) => i.state)).toEqual(["cancelled", "cancelled", "cancelled"]);
    expect([w.sim("A").openAt, w.sim("B").openAt]).toEqual([null, null]);
  });
});

describe("a new JellyJar proves itself first", () => {
  it("opens one profile, then the rest", async () => {
    const w = world(["A", "B"], { A: { openAfter: 30_000 } });
    w.runner.canary = "7.7.0";
    await w.pass(3 * MINUTE);
    expect(w.canaries).toEqual([true]);
    expect(w.state("B")).toBe("running");
  });

  it("is undone when it reports from neither of the first two profiles", async () => {
    const w = world(["A", "B", "C"], { A: { noJellyJar: true }, B: { noJellyJar: true } });
    w.runner.canary = "7.7.0";
    await w.pass(25 * MINUTE);
    expect(w.canaries).toEqual([false]);
    expect(w.run.status).toBe("paused");
    expect(w.sim("C").launches).toBe(0);
  });

  it("stays when only one profile has no JellyJar", async () => {
    const w = world(["A", "B", "C"], { A: { noJellyJar: true } });
    w.runner.canary = "7.7.0";
    await w.pass(25 * MINUTE);
    expect(w.canaries).toEqual([true]);
    expect(w.run.status).toBe("running");
    expect(w.sim("C").launches).toBe(1);
  });
});

describe("capacity", () => {
  const good = { memory: 0.6, cpu: 0.3 };
  it("goes up slowly while the PC copes, and never over the maximum", () => {
    let time = 1;
    const c = new Capacity({ now: () => time });
    const update = (load = good, full = true) => c.update({ start: 6, max: 8, full, load });
    expect(update()).toBe(6);
    time += 11 * MINUTE;
    expect(update(good, false)).toBe(6);
    expect(update()).toBe(7);
    expect(update()).toBe(7);
    for (let i = 0; i < 5; i += 1) {
      time += 11 * MINUTE;
      update();
    }
    expect(update()).toBe(8);
  });

  it("goes down when memory stays low, but not for a short dip", () => {
    let time = 1;
    const c = new Capacity({ now: () => time });
    const low = { memory: 0.04, cpu: 0.3 };
    const update = (load: typeof good) => c.update({ start: 2, max: 8, full: true, load });
    update(good);
    time += 5 * MINUTE;
    expect(update(low)).toBe(2);
    time += 30_000;
    expect(update(good)).toBe(2);
    expect(update(low)).toBe(2);
    time += 2 * MINUTE;
    expect(update(low)).toBe(1);
    time += 2 * MINUTE;
    expect(update(low)).toBe(1);
  });
});

describe("memory", () => {
  const load = (freeGb: number, totalGb: number, profileGb?: number) => ({
    memory: freeGb / totalGb,
    cpu: 0.1,
    totalGb,
    profileGb,
  });
  it("counts how many profiles really fit, on small and big PCs", () => {
    expect(memoryRoom(load(4, 32), 0)).toBe(2); // 12% free: the old rule allowed only one
    expect(memoryRoom(load(1.2, 8), 0)).toBe(1);
    expect(memoryRoom(load(5, 16), 2)).toBe(6);
    expect(memoryRoom(load(5, 16, 2), 2)).toBe(4);
  });

  it("averages the measured profiles, and ignores an empty answer", () => {
    expect(averageGb("1024\r\n2048\r\n")).toBe(1.5);
    expect(averageGb("")).toBeNull();
  });
});

describe("Incogniton's answers", () => {
  const api = (status: number, body: string) =>
    createIncogniton("http://x", async () => new Response(body, { status }));
  it("knows an error in a 200 answer, any status casing, and a closed program", async () => {
    expect((await api(200, '{"status":"error","message":"no"}').launch("a")).ok).toBe(false);
    expect((await api(200, '{"status":"ok"}').launch("a")).ok).toBe(true);
    expect((await api(200, '{"status":"Launched"}').status("a")).state).toBe("open");
    expect((await api(200, '{"status":"Ready"}').status("a")).state).toBe("closed");
    expect((await api(200, '{"status":"Whatever"}').status("a")).state).toBe("unknown");
    const closed = createIncogniton("http://x", async () => {
      throw new TypeError("fetch failed");
    });
    expect(await closed.alive()).toBe(false);
  });

  it("waits for a sync before opening, and for saving after closing", async () => {
    const w = world([]);
    w.sim("A").closingUntil = w.clock.now() + 30_000;
    let opened = null;
    void openProfile(w.inc, "A", { clock: w.clock }).then((r: unknown) => (opened = r));
    await w.clock.advance(20_000);
    expect(w.sim("A").launches).toBe(0);
    await w.clock.advance(40_000);
    expect(opened).toMatchObject({ ok: true });
    let closed = null;
    void closeProfile(w.inc, "A", { clock: w.clock }).then((r: unknown) => (closed = r));
    await w.clock.advance(5_000);
    expect(closed).toBeNull();
    await w.clock.advance(20_000);
    expect(closed).toMatchObject({ ok: true, forced: false });
  });

  it("gets the profile's debugging port from the automation launch response", async () => {
    const seen: string[] = [];
    const inc = createIncogniton("http://127.0.0.1:35000", async (url: string) => {
      const path = new URL(url).pathname;
      seen.push(path);
      return Response.json(
        path.startsWith("/automation/")
          ? { status: "ok", puppeteerUrl: "http://127.0.0.1:51849" }
          : { status: seen.length === 1 ? "Ready" : "Launched" },
      );
    });
    await expect(
      openProfile(inc, "profile-1", { clock: virtualClock(), automation: true }),
    ).resolves.toMatchObject({ ok: true, port: 51849 });
    expect(seen).toEqual([
      "/profile/status/profile-1",
      "/automation/launch/puppeteer/profile-1/cloud",
      "/profile/status/profile-1",
    ]);
  });
});

describe("a plan", () => {
  it("keeps the PC awake between two groups, and passes on its news", async () => {
    const awake: boolean[] = [];
    const notes: string[] = [];
    const runner = new Runner({
      inc: {},
      clock: virtualClock(),
      system: {
        load: () => ({ memory: 0.6, cpu: 0.3 }),
        keepAwake: (on: boolean) => awake.push(on),
        notify: (title: string, text: string) => notes.push(`${title}: ${text}`),
      },
      store: { load: () => null, save: () => {} },
    });
    const notice = { title: "A is finished", text: "6 done" };
    runner.receive({ run: null, awake: true, notice });
    await runner.tick();
    runner.receive({ run: null, awake: false, notice: null });
    await runner.tick();
    runner.receive({ run: null }); // a CRM without plans
    await runner.tick();
    expect(awake).toEqual([true, false, false]);
    expect(notes).toEqual(["A is finished: 6 done"]);
  });
});

describe("finding JellyJar", () => {
  const home = mkdtempSync(join(tmpdir(), "discover-"));
  afterAll(() => rmSync(home, { recursive: true, force: true }));
  const jar = (folder: string) => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "manifest.json"), '{"name":"JellyJar","version":"7.6.0"}');
    return folder;
  };
  const env = { APPDATA: join(home, "roaming"), SystemDrive: join(home, "none") };

  it("guesses only when there is one copy, and trusts the profiles over a guess", () => {
    const first = jar(join(home, "Downloads", "JellyJar-7.6.0", "JellyJar"));
    expect(discoverJellyJar({ env, home })).toMatchObject({ folders: [first], certain: false });
    const used = jar(join(home, "Documents", "JellyJar"));
    expect(discoverJellyJar({ env, home })).toMatchObject({ folders: [], certain: false });
    const profile = join(env.APPDATA, "Incogniton", "p1", "Default");
    mkdirSync(profile, { recursive: true });
    writeFileSync(
      join(profile, "Secure Preferences"),
      JSON.stringify({ extensions: { settings: { a: { path: used }, b: { path: "x/1.0" } } } }),
    );
    expect(discoverJellyJar({ env, home })).toEqual({ folders: [used], certain: true });
  });

  it("finds another profile's newer JellyJar, upgrades older copies and keeps their CRM settings", async () => {
    const dataDir = join(home, "bridge-settings");
    const roots = join(home, "active-profiles");
    const older = jar(join(home, "older-copy"));
    const newer = jar(join(home, "newer-copy"));
    writeFileSync(join(older, "background.js"), "old worker");
    writeFileSync(join(older, "crm-config.js"), "older profile's CRM settings");
    writeFileSync(join(newer, "manifest.json"), '{"name":"JellyJar","version":"7.8.10"}');
    writeFileSync(join(newer, "background.js"), "new worker");
    writeFileSync(join(newer, "crm-config.js"), "newer profile's CRM settings");
    const profile = join(roots, "test-profile", "Default");
    mkdirSync(profile, { recursive: true });
    writeFileSync(
      join(profile, "Preferences"),
      JSON.stringify({ extensions: { settings: { ext: { path: newer } } } }),
    );
    saveConfig({ key: "test-pc", jellyjarFolders: [older] }, dataDir);
    const requested: string[] = [];
    const updater = createUpdates({
      cloud: {
        request: async ({ action }: { action: string }) => {
          requested.push(action);
          if (action !== "release") throw new Error("An older release must not be downloaded");
          return { jellyjar: { version: "7.8.2" }, bridge: { version: "2.2.0" } };
        },
      },
      config: {
        read: () => readConfig(dataDir),
        save: (patch: object) => saveConfig(patch, dataDir),
      },
      runner: { idle: true, event: () => {} },
      clock: virtualClock(),
      log: () => {},
      version: "2.2.2",
      restart: () => {
        throw new Error("The older Bridge must not be installed");
      },
      dataDir,
      env: { INCOGNITON_CONFIG: roots },
    });
    await updater.check();
    expect(requested).toEqual(["release"]);
    expect(readConfig(dataDir).jellyjarFolders).toEqual([older, newer]);
    expect(readFileSync(join(older, "background.js"), "utf8")).toBe("new worker");
    expect(readFileSync(join(older, "crm-config.js"), "utf8")).toBe("older profile's CRM settings");
    expect(readFileSync(join(newer, "crm-config.js"), "utf8")).toBe("newer profile's CRM settings");
    expect(readFileSync(join(dataDir, "backup", "1", "background.js"), "utf8")).toBe("old worker");
    const oldRelease = {
      "manifest.json": btoa('{"name":"JellyJar","version":"7.8.2"}'),
      "background.js": btoa("older CRM worker"),
    };
    expect(updateAll(oldRelease, dataDir, { preferNewerLocal: true })).toEqual([]);
    expect(readFileSync(join(older, "background.js"), "utf8")).toBe("new worker");
  });
});
