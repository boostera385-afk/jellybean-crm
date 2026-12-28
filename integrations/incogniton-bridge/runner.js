/**
 * Auto Run on this PC: opens the profiles of its runs, two at a time and up to
 * the PC's capacity, watches JellyJar in each, closes them and goes on.
 *
 * The CRM holds the list and people's answers (cloud.js). JellyJar reports here
 * every few seconds (`checkin`). `tick` moves everything forward; opening and
 * closing take minutes, so they run beside it. Progress is kept on disk, so a
 * restarted Bridge or PC goes on where it was.
 */

const { closeProfile, openProfile } = require("./incogniton");
const { Capacity, memoryNeeds } = require("./capacity");
const { randomUUID } = require("crypto");
const { compareVersions } = require("./jellyjar");

const MINUTE = 60_000;
const TIMES = {
  connect: 1.5 * MINUTE, // includes time for the worker's startup alarm
  findPort: 30_000, // for the port of a browser whose launch answer came too late
  missing: 25_000, // the browser answers, but no JellyJar runs in it
  missingBusy: 1 * MINUTE, // the same on a PC that is very busy
  otherName: 1 * MINUTE, // before accepting a JellyJar that has another name saved
  begin: 3 * MINUTE, // connected, but the run hasn't started
  run: 75 * MINUTE,
  lastPosts: 1 * MINUTE, // to send what a limited profile had found
  send: 5 * MINUTE,
  silent: 3 * MINUTE,
  help: 15 * MINUTE,
  closeRetry: 30_000,
  loginSeen: 20_000, // a login page that only passes by needs nobody
  openByHand: 10 * MINUTE, // before looking again at a profile someone has open
  pauseRetry: 15 * MINUTE, // then a paused run goes on by itself (the CRM counts the tries)
  limitPause: 60 * MINUTE, // the shortest pause after Nextdoor's limits
};
const FAILS_BEFORE_PAUSE = 3;
/** Profiles that may be starting side by side: one slow proxy doesn't hold up the next. */
const MAX_STARTING = 2;
/** Problems a proxy that doesn't work explains better. */
const PROXY_SYMPTOMS = new Set(["start_failed", "run_stopped", "no_posts"]);
/** This many profiles limited by Nextdoor within this time pause the run. */
const LIMITS_BEFORE_PAUSE = 2;
const LIMITS_WITHIN = 30 * MINUTE;
const FINISHED = new Set(["done", "failed", "skipped", "cancelled"]);
/** Problems of the Nextdoor page that a person fixes in the open profile. */
const PAGE_PROBLEMS = { logged_out: "logged_out", verify: "verify" };

const seconds = (ms) => `${Math.max(0, Math.round(ms / 1000))} s`;

const key = (name) =>
  String(name || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/** What one profile brought, for the run log. */
function resultText(run) {
  const count = (value) => Math.max(0, Number(value) || 0);
  const missed = (Array.isArray(run.missed) ? run.missed : []).map(String).slice(0, 20);
  return [
    `${count(run.posts)} found, ${count(run.added)} new in the CRM, ` +
      `${count(run.known)} already in the CRM, ${count(run.duplicates)} seen before by this profile`,
    missed.length && `keywords that did not load: ${missed.join(", ")}`,
  ]
    .filter(Boolean)
    .join(" | ");
}

class Runner {
  /** `extension` gives the JellyJar folder to load into every profile, or null. */
  constructor({
    inc,
    clock,
    system,
    store,
    log = () => {},
    onCanary = () => {},
    extension = () => null,
  }) {
    Object.assign(this, { inc, clock, system, store, log, onCanary, extension });
    this.capacity = new Capacity(clock);
    this.sessions = new Map(); // JellyJar's session id → its last report
    this.items = new Map();
    this.runs = []; // in the order they started; the next one may start before the last ends
    this.pc = { start_capacity: 6, max_capacity: 10 };
    this.events = [];
    this.pause = null;
    this.startupFailures = []; // { id, code }: different profiles in a row that didn't start
    this.startupPaused = false;
    this.limits = []; // { at, until }: profiles Nextdoor limited lately
    this.incognitonStarts = 0;
    this.incognitonStarting = false;
    this.canary = null; // JellyJar version that must prove itself in one profile
    this.canaryMisses = 0;
    this.hold = false; // an update is being installed
    this.awake = false; // a plan is on: the PC must not sleep between two groups
    this.ticking = false;
    this.restore();
  }

  // ─── State ──────────────────────────────────────────────────────────────
  restore() {
    const saved = this.store.load() || {};
    this.runs = saved.runs || (saved.run ? [saved.run] : []);
    this.canary = saved.canary || null;
    this.startupPaused = !!saved.startupPaused;
    this.pause = saved.pause || null;
    for (const item of saved.items || []) {
      // What was in progress when the Bridge stopped is looked at again.
      const recheck = ["opening", "closing"].includes(item.state) || item.open;
      const runId = item.runId || this.run?.id;
      this.items.set(item.id, { ...item, runId, busy: false, recheck, since: this.clock.now() });
    }
  }

  /** The oldest run. */
  get run() {
    return this.runs[0] || null;
  }

  runOf(item) {
    return this.runs.find((run) => run.id === item.runId);
  }

  save() {
    const items = [...this.items.values()].map(
      ({ busy, recheck, work, cancel, linkProblem, linkState, reachableAt, pageSince, ...item }) =>
        item,
    );
    this.store.save({
      runs: this.runs,
      canary: this.canary,
      startupPaused: this.startupPaused,
      pause: this.pause,
      items,
    });
  }

  event(item, kind, detail = "") {
    this.log(`${item ? `${item.name}: ` : ""}${kind}${detail ? ` (${detail})` : ""}`);
    this.events.push({
      item_id: item ? item.id : null,
      at: new Date(this.clock.now()).toISOString(),
      kind,
      detail: String(detail).slice(0, 500),
    });
    if (this.events.length > 500) this.events.splice(0, this.events.length - 500);
  }

  set(item, patch) {
    const moved = patch.state && patch.state !== item.state;
    if (!moved && Object.keys(patch).every((k) => item[k] === patch[k])) return;
    if (moved) item.since = this.clock.now();
    Object.assign(item, patch);
    item.rev = (item.rev || 0) + 1;
    this.save();
  }

  /** Profiles that use the PC now. */
  openItems() {
    return [...this.items.values()].filter((i) => i.open || i.state === "opening");
  }

  get idle() {
    return this.openItems().length === 0;
  }

  // ─── The CRM ────────────────────────────────────────────────────────────
  /** What the CRM doesn't know yet. Hand the same object to `reported` once it does. */
  report() {
    const items = [...this.items.values()]
      .filter((i) => (i.rev || 0) !== (i.sentRev || 0))
      .slice(0, 200);
    return {
      items: items.map((i) => ({
        id: i.id,
        state: i.state,
        attempts: i.attempts || 0,
        posts: i.posts || 0,
        added: i.added || 0,
        progress: i.progress || null,
        problem: i.problem || null,
        problem_detail: i.problemDetail || null,
        position: i.position,
        command_done: i.commandDone || null,
      })),
      revs: new Map(items.map((i) => [i.id, i.rev])),
      events: this.events.slice(0, 200),
      pause: this.pause,
    };
  }

  reported(report) {
    for (const [id, rev] of report.revs) {
      const item = this.items.get(id);
      if (!item) continue;
      item.sentRev = rev;
      if (item.rev !== rev) continue;
      item.commandDone = null;
      if (FINISHED.has(item.state) && !item.open) this.items.delete(id);
    }
    this.events.splice(0, report.events.length);
    if (this.pause === report.pause) this.pause = null;
    this.save();
  }

  /**
   * The CRM's answer: the runs to work on, with their open profiles and commands.
   * `run` alone comes from a CRM that only knows one at a time.
   */
  receive({ pc, run = null, runs = run ? [run] : [], awake, notice }) {
    if (pc) this.pc = pc;
    this.awake = !!awake;
    if (notice) this.system.notify(String(notice.title), String(notice.text));
    const before = new Map(this.runs.map((r) => [r.id, r.status]));
    const forget = () => {
      this.limits = [];
      this.startupFailures = [];
      this.incognitonStarts = 0;
    };
    if (!runs.some((r) => before.has(r.id))) {
      this.capacity.reset();
      forget();
      this.startupPaused = false;
    }
    // A pause made here is for the whole PC, and stays until the CRM has heard of it.
    const pausing = !!this.pause && runs.some((r) => r.id === this.pause.run_id);
    this.runs = runs.map(({ id, status }) => ({
      id,
      status: pausing && status === "running" ? "paused" : status,
    }));
    const resumed = this.runs.some((r) => r.status === "running" && before.get(r.id) === "paused");
    if (resumed) forget();
    const listed = new Set();
    for (const given of runs.flatMap((r) => r.items.map((i) => ({ ...i, runId: r.id })))) {
      listed.add(given.id);
      let item = this.items.get(given.id);
      if (!item) {
        item = {
          id: given.id,
          profileId: given.incogniton_profile_id,
          position: given.position,
          state: given.state,
          attempts: given.attempts || 0,
          posts: 0,
          runs: 0,
          relaunches: 0,
          since: this.clock.now(),
          // Known to the CRM as busy, but not here: the state on this PC was lost.
          recheck: given.state !== "waiting",
        };
        this.items.set(given.id, item);
      }
      item.runId = given.runId;
      item.name = given.name;
      item.area = given.area || "";
      if (given.command && !item.commandDone) this.command(item, given.command);
    }
    if (resumed && this.startupPaused) {
      this.startupPaused = false;
      for (const item of this.items.values()) {
        if (
          item.state !== "needs_help" ||
          !["launch_failed", "no_jellyjar", "not_found"].includes(item.problem)
        )
          continue;
        item.relaunches = 0;
        this.event(item, "retrying after Resume");
        this.again(item);
      }
    }
    // No longer in the CRM's list: stopped or deleted there.
    for (const item of this.items.values()) {
      if (!listed.has(item.id) && !FINISHED.has(item.state) && !item.closingTo) {
        this.finish(item, "cancelled");
      }
    }
    for (const item of [...this.items.values()]) {
      if (!runs.length && FINISHED.has(item.state) && !item.open && !item.busy)
        this.items.delete(item.id);
    }
    this.save();
  }

  command(item, command) {
    item.commandDone = command;
    item.rev = (item.rev || 0) + 1;
    // Fixed or closed in the meantime: the answer is too late, and only cleared.
    if (item.state !== "needs_help" || item.busy) return;
    this.event(item, `person: ${command}`);
    if (command === "skip") return this.finish(item, "skipped");
    item.relaunches = 0;
    if (command === "continue" && item.open) return this.goOn(item);
    this.again(item);
  }

  /** A person fixed the open profile: go on from where it was stuck. */
  goOn(item) {
    const fixed = { problem: null, problemDetail: null };
    if (!item.session) {
      return this.set(item, { ...fixed, state: "opening", openedAt: this.clock.now() });
    }
    if (item.problem === "posts_not_sending") return this.set(item, { ...fixed, state: "sending" });
    item.runs = 0;
    this.set(item, { ...fixed, state: "connected", runKey: this.nextKey(item) });
  }

  // ─── JellyJar ───────────────────────────────────────────────────────────
  /**
   * One report from a JellyJar on this PC, and what it should do. `profileId` is
   * known when the Bridge asked for the report itself (browser.js).
   */
  checkin(report, profileId = null) {
    const now = this.clock.now();
    const id = String(report.session || "").slice(0, 80);
    if (!id) return { command: "none" };
    const session = this.sessions.get(id) || { id, firstSeen: now };
    Object.assign(session, { report, lastSeen: now });
    this.sessions.set(id, session);
    for (const [other, s] of this.sessions) {
      if (now - s.lastSeen > 60 * MINUTE) this.sessions.delete(other);
    }

    const existing = this.itemOf(session);
    if (profileId && existing && existing.profileId !== profileId) return { command: "none" };
    const item = existing || this.bind(session, profileId);
    if (!item) return { command: "none" };
    const reply = { command: "none", profile: { name: item.name, area: item.area } };
    if (item.busy) return reply;
    this.follow(item, session);
    if (item.pageSince) return reply; // no search on a login page
    const run = report.run || {};
    if (["connected", "running"].includes(item.state) && run.key !== item.runKey) {
      return { ...reply, command: "start", key: item.runKey };
    }
    if (item.state === "sending") return { ...reply, command: "send" };
    return reply;
  }

  itemOf(session) {
    return [...this.items.values()].find((i) => i.session === session.id && i.open);
  }

  /**
   * The Bridge connects to this profile's browser itself and picks its JellyJar
   * (browser.js). Another copy in the same profile that calls here is ignored:
   * two copies would search twice.
   */
  reachedByBridge(item) {
    if (item.debugPort || item.reachableAt) return true;
    // The port may still be found. After that, JellyJar's own call is welcome.
    return !!item.managed && this.clock.now() - (item.openedAt || 0) < TIMES.findPort;
  }

  /** The opened profile a JellyJar that called by itself may be in. */
  justOpened(items, name) {
    const waiting = items.filter(
      (i) => i.state === "opening" && i.openedAt && !i.session && !this.reachedByBridge(i),
    );
    // With two starting, only the saved name tells them apart.
    return waiting.find((i) => name === key(i.name)) || (waiting.length === 1 ? waiting[0] : null);
  }

  /**
   * Which profile a new JellyJar is in. A JellyJar first heard after the launch
   * is the one just opened. When it has another profile's name saved, someone
   * may have opened that profile by hand: it is accepted only when no better
   * one shows up.
   */
  bind(session, profileId) {
    const now = this.clock.now();
    const name = key(session.report.profile);
    const items = [...this.items.values()];
    let item = profileId
      ? items.find((i) => i.profileId === profileId && i.open && !i.closingTo)
      : this.justOpened(items, name);
    if (profileId) {
      if (!item) return null;
    } else if (item) {
      if (session.firstSeen < item.launchedAt) return null;
      const other = name && name !== key(item.name);
      if (other && now - item.openedAt < TIMES.otherName) return null;
    } else {
      // JellyJar reloaded in a profile we opened: its session is new, its name is ours.
      item = items.find((i) => {
        const old = this.sessions.get(i.session);
        return (
          i.open &&
          !this.reachedByBridge(i) &&
          name === key(i.name) &&
          (!old || now - old.lastSeen > 45_000)
        );
      });
      if (!item) return null;
    }
    item.session = session.id;
    const took = item.openedAt ? ` after ${seconds(now - item.openedAt)}` : "";
    this.event(item, "connected", `JellyJar ${session.report.version || "?"}${took}`);
    if (
      this.canary &&
      typeof session.report.version === "string" &&
      compareVersions(session.report.version, this.canary) >= 0
    ) {
      this.canary = null;
      this.canaryMisses = 0;
      this.onCanary(true);
    }
    if (item.state === "opening") {
      this.startupFailures = [];
      this.set(item, { state: "connected", progress: null, runKey: this.nextKey(item) });
    }
    this.save();
    return item;
  }

  nextKey(item) {
    item.runs = (item.runs || 0) + 1;
    return `${item.id}:${randomUUID()}`;
  }

  /** Moves a profile along with what its JellyJar says. */
  follow(item, { report }) {
    if (item.limitedAt || Number(report.limited) > 0) return this.limited(item, report);
    const problem = PAGE_PROBLEMS[report.page];
    if (item.state === "needs_help") {
      // Logged in again: no need to press anything in the CRM.
      if (Object.values(PAGE_PROBLEMS).includes(item.problem) && report.page === "ok") {
        this.event(item, "fixed in the profile");
        this.goOn(item);
      }
      return;
    }
    if (["connected", "running"].includes(item.state) && problem) {
      item.pageSince ||= this.clock.now();
      if (this.clock.now() - item.pageSince < TIMES.loginSeen) return;
      item.pageSince = null;
      return this.help(item, problem, report.pageUrl || "");
    }
    item.pageSince = null;
    const run = report.run || {};
    if (run.key !== item.runKey) return;
    const posts = Math.max(item.posts || 0, Number(run.posts) || 0);
    const added = Math.max(item.added || 0, Number(run.added) || 0);
    if (item.state === "connected") {
      if (run.phase === "starting") return;
      if (run.phase === "error" || run.phase === "stopped") {
        return this.runAgain(
          item,
          "start_failed",
          run.error || "JellyJar could not start the first search.",
        );
      }
      if (!["running", "finished"].includes(run.phase)) return;
      this.event(item, "scraping started", String(run.progress || ""));
      this.set(item, { state: "running" });
    }
    if (item.state === "running") {
      const scanned = Number(run.scanned);
      const progress = [
        run.progress,
        Number.isFinite(scanned) && scanned >= 0 ? `${scanned} scanned` : null,
      ]
        .filter(Boolean)
        .join(" · ");
      this.set(item, { posts, added, progress: progress.slice(0, 200) || null });
      if (run.phase === "finished") {
        // Posts seen but none wanted is a normal, quiet day. None seen is not.
        if (run.scanned === 0) this.runAgain(item, "no_posts", "JellyJar saw no posts at all.");
        else this.set(item, { state: "sending", progress: `${report.queue || 0} to send` });
      } else if (run.phase === "stopped" || run.phase === "error") {
        this.runAgain(item, "run_stopped", run.error || "The run stopped before its end.");
      }
    }
    if (item.state === "sending") {
      this.set(item, { posts, added, progress: `${Number(report.queue) || 0} to send` });
      if (!Number(report.queue)) {
        this.event(item, "results", resultText(run));
        this.finish(item, "done");
      }
    }
  }

  /**
   * Nextdoor asks this profile to wait. It is closed and left out of the run;
   * the CRM keeps it out of new runs until the wait is over.
   */
  limited(item, report) {
    if (item.closingTo) return;
    if (!item.limitedAt) {
      const seconds = Math.ceil(Number(report.limited));
      item.limitedAt = this.clock.now();
      this.event(item, "limited by Nextdoor", `wait ${seconds} seconds`);
      const problemDetail = String(seconds);
      this.set(item, { state: "sending", problem: "limited", problemDetail, progress: null });
      this.limits = this.limits.filter(({ at }) => item.limitedAt - at < LIMITS_WITHIN);
      this.limits.push({ at: item.limitedAt, until: item.limitedAt + seconds * 1000 });
      if (this.limits.length >= LIMITS_BEFORE_PAUSE) {
        const longest = Math.max(...this.limits.map(({ until }) => until)) - item.limitedAt;
        this.limits = [];
        this.pauseRun(
          `Nextdoor limited ${LIMITS_BEFORE_PAUSE} profiles within 30 minutes. Leave the profiles closed for at least an hour.`,
          Math.max(TIMES.limitPause, longest),
        );
      }
    }
    if (!Number(report.queue)) this.finish(item, "skipped");
  }

  /** Starts JellyJar's run once more; the second time a person is asked. */
  runAgain(item, problem, detail) {
    if (item.runs >= 2) return this.help(item, problem, detail);
    this.event(item, "run again", detail);
    this.set(item, { state: "connected", runKey: this.nextKey(item) });
  }

  // ─── Outcomes ───────────────────────────────────────────────────────────
  help(item, code, detail = "") {
    const problem = item.proxyFailed && PROXY_SYMPTOMS.has(code) ? "proxy_failed" : code;
    this.event(item, `needs help: ${problem}`, detail);
    this.set(item, {
      state: "needs_help",
      problem,
      problemDetail: String(detail).slice(0, 500),
      progress: null,
    });
    this.system.notify(`${item.name} needs help`, "Open Browser Profiles → Auto Run in the CRM.");
  }

  /** Closes the profile if it is open, then gives it its final state. */
  finish(item, state) {
    if (item.busy && item.state === "opening") {
      item.cancel = state;
      return;
    }
    if (item.retryCloseAt) return this.set(item, { retryCloseTo: state });
    if (!item.open) {
      this.event(item, state);
      return this.set(item, { state, session: null, progress: null });
    }
    this.close(item, state);
  }

  /** Closes the profile and puts it back in the list, at the same place or the end. */
  again(item, atEnd = false) {
    const same = [...this.items.values()].filter((i) => i.runId === item.runId);
    const last = Math.max(0, ...same.map((i) => i.position));
    if (atEnd) item.position = last + 1;
    item.runs = 0;
    if (item.open) return this.close(item, "waiting");
    this.set(item, { state: "waiting", session: null, problem: null, problemDetail: null });
  }

  close(item, then) {
    if (item.closingTo) return;
    this.set(item, { state: "closing", closingTo: then, progress: null });
    this.background(item, async () => {
      const closed = await closeProfile(this.inc, item.profileId, { clock: this.clock }).catch(
        (err) => ({
          ok: false,
          detail: err?.message || "Incogniton did not confirm the profile closed.",
        }),
      );
      if (!closed.ok) {
        this.event(item, "close unconfirmed", closed.detail);
        return this.set(item, {
          closingTo: null,
          retryCloseTo: then,
          retryCloseAt: this.clock.now() + TIMES.closeRetry,
          progress: "Waiting to confirm the profile closed",
        });
      }
      this.event(item, closed.forced ? "closed by force" : "closed", closed.detail);
      const failed = then === "failed" || (then === "skipped" && !!item.limitedAt);
      this.set(item, {
        state: then,
        closingTo: null,
        retryCloseAt: null,
        retryCloseTo: null,
        open: false,
        openedAt: null,
        debugPort: null,
        session: null,
        runKey: null,
        problem: failed ? item.problem : null,
        problemDetail: failed ? item.problemDetail : null,
      });
    });
  }

  /**
   * Something is wrong with the whole PC: nothing more is opened in any run. The
   * CRM lets them go on after `retryMs`, and asks a person when that didn't help.
   */
  pauseRun(reason, retryMs = TIMES.pauseRetry) {
    const running = this.runs.filter((run) => run.status === "running");
    if (!running.length) return;
    for (const run of running) run.status = "paused";
    const retry_minutes = Math.ceil(retryMs / MINUTE);
    this.pause = { run_id: running[0].id, reason, retry_minutes };
    this.event(null, "run paused", `${reason} Tries again in ${retry_minutes} minutes.`);
    this.save();
  }

  background(item, work) {
    const mine = {};
    Object.assign(item, { busy: true, work: mine });
    work()
      .catch((err) => this.event(item, "bridge error", err && err.message))
      .finally(() => {
        // Opening can end by starting to close: that work keeps the profile busy.
        if (item.work === mine) item.busy = false;
      });
  }

  // ─── Opening ────────────────────────────────────────────────────────────
  open(item) {
    Object.assign(item, { linkProblem: null, linkState: null, reachableAt: null, pageSince: null });
    this.event(item, "opening in Incogniton");
    this.set(item, {
      state: "opening",
      attempts: (item.attempts || 0) + 1,
      session: null,
      openedAt: null,
      launchedAt: this.clock.now(),
      debugPort: null,
      managed: false,
      proxyFailed: false,
      progress: "Opening in Incogniton",
      problem: null,
      problemDetail: null,
    });
    this.background(item, async () => {
      const result = await openProfile(this.inc, item.profileId, {
        clock: this.clock,
        automation: true,
        extension: this.extension(),
        cancelled: () => !!item.cancel,
        onTry: ({ attempt, open, detail }) =>
          this.event(
            item,
            open ? "opened" : `launch try ${attempt} failed`,
            `${seconds(this.clock.now() - item.launchedAt)} | ${detail}`,
          ),
      });
      if (item.cancel) {
        const state = item.cancel;
        item.cancel = null;
        item.open = result.ok;
        if (result.ok) return this.close(item, state);
        return this.set(item, { state, progress: null });
      }
      if (result.ok) {
        const openedAt = this.clock.now();
        this.incognitonStarts = 0;
        this.set(item, {
          open: true,
          openedAt,
          debugPort: result.port || null,
          managed: !!result.managed,
          progress: "Waiting for JellyJar",
        });
        return this.checkProxy(item);
      }
      if (result.code === "open_elsewhere") {
        this.event(item, "skipped", result.detail);
        return this.set(item, {
          state: "skipped",
          problem: "open_elsewhere",
          problemDetail: "This profile is open on another PC.",
          progress: null,
        });
      }
      if (result.code === "already_open" && !item.triedOpen) {
        // Whoever has it open may be done with it by the end of the group.
        item.triedOpen = true;
        this.event(item, "open by hand, looked at again later", result.detail);
        this.again(item, true);
        return this.set(item, {
          notBefore: this.clock.now() + TIMES.openByHand,
          problem: "already_open",
          problemDetail: null,
          progress: null,
        });
      }
      if (result.code === "already_open") {
        this.event(item, "skipped", result.detail);
        return this.set(item, {
          state: "skipped",
          problem: "already_open",
          problemDetail: "Someone has this profile open. Close it to include it in a run.",
        });
      }
      if (result.code === "incogniton_down") return this.incognitonDown(item);
      this.capacity.trouble();
      this.help(item, result.code, result.detail);
      this.failed(item, result.code);
    });
  }

  /** Incogniton opens a profile also when its proxy doesn't work. Say so early. */
  async checkProxy(item) {
    const failed = await this.system.proxyFailed?.(item.profileId, item.launchedAt);
    if (!failed) return;
    this.event(item, "proxy check failed", "Incogniton could not connect to this profile's proxy.");
    this.set(item, { proxyFailed: true });
  }

  async incognitonDown(item) {
    this.event(item, "Incogniton API unreachable");
    this.set(item, { state: "waiting", progress: null, attempts: Math.max(0, item.attempts - 1) });
    if (this.incognitonStarting) return; // two were opening: one start is enough
    this.incognitonStarting = true;
    try {
      this.incognitonStarts += 1;
      if (this.incognitonStarts > 3 || !(await this.system.startIncogniton())) {
        this.pauseRun(
          "Incogniton's local API is unreachable. Open Incogniton and check Settings → Automation.",
        );
      }
    } finally {
      this.incognitonStarting = false;
    }
  }

  /** One profile that keeps failing says nothing about the PC; three different ones do. */
  failed({ id }, code) {
    this.startupFailures = [...this.startupFailures.filter((f) => f.id !== id), { id, code }];
    if (this.startupFailures.length < FAILS_BEFORE_PAUSE) return;
    const all = (wanted) => this.startupFailures.every((f) => f.code === wanted);
    const [launchOnly, linkOnly, unknown] = ["launch_failed", "no_jellyjar", "not_found"].map(all);
    const reason = unknown
      ? "are not in the Incogniton account that is signed in on this PC. Sign in with the team's account"
      : launchOnly
        ? "did not open in Incogniton. Open the run log and check the launch errors"
        : linkOnly
          ? "opened but JellyJar did not connect. Check that JellyJar is enabled in those profiles and that Incogniton allows browser remote control"
          : "could not start. Open the run log to check the Incogniton and JellyJar errors";
    this.startupPaused = true;
    this.pauseRun(`${FAILS_BEFORE_PAUSE} profiles in a row ${reason}.`);
  }

  // ─── The loop ───────────────────────────────────────────────────────────
  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const item of [...this.items.values()]) {
        if (FINISHED.has(item.state)) continue;
        if (item.busy && item.state === "opening" && this.runOf(item)?.status === "stopping") {
          this.finish(item, "cancelled");
        } else if (!item.busy) await this.step(item);
      }
      this.openNext();
      this.system.keepAwake(this.awake || this.runs.some((run) => run.status !== "paused"));
    } finally {
      this.ticking = false;
    }
  }

  async step(item) {
    if (item.recheck) return this.recheck(item);
    const now = this.clock.now();
    const status = this.runOf(item)?.status;
    if (item.retryCloseAt) {
      if (now >= item.retryCloseAt)
        this.close(item, status === "stopping" ? "cancelled" : item.retryCloseTo);
      return;
    }
    if (status === "stopping") return this.finish(item, "cancelled");
    const waited = now - item.since;
    const session = this.sessions.get(item.session);
    const silent = now - Math.max(item.since, session ? session.lastSeen : 0) > TIMES.silent;

    const missing =
      item.linkState === "missing" &&
      now - item.reachableAt > (this.system.load().cpu > 0.9 ? TIMES.missingBusy : TIMES.missing);
    if (
      item.state === "opening" &&
      item.openedAt &&
      (missing || now - item.openedAt > TIMES.connect)
    ) {
      const detail = item.linkProblem || "The profile opened, but JellyJar did not report.";
      // Loaded with the launch and still not there: the same launch won't help.
      if (item.relaunches < 1 && !(missing && item.managed)) {
        item.relaunches += 1;
        this.event(item, "reopening profile", detail);
        return this.again(item);
      }
      this.help(item, "no_jellyjar", detail);
      // One profile may simply not have JellyJar; two in a row means the new version.
      if (this.canary && ++this.canaryMisses >= 2) {
        const version = this.canary;
        this.canary = null;
        this.canaryMisses = 0;
        this.onCanary(false, version);
        this.startupPaused = true;
        return this.pauseRun("The new JellyJar did not start, so the old one was put back.");
      }
      return this.failed(item, "no_jellyjar");
    }
    if (
      item.state === "opening" &&
      item.openedAt &&
      item.linkProblem &&
      now - item.openedAt > 10_000
    ) {
      this.set(item, { progress: item.linkProblem });
    }
    if (["connected", "running"].includes(item.state) && silent) {
      if (item.relaunches < 1) {
        item.relaunches += 1;
        this.event(item, "opened again", "The profile stopped reporting.");
        return this.again(item);
      }
      return this.help(item, "stopped_reporting", "The profile closed or froze twice.");
    }
    if (item.state === "connected" && waited > TIMES.begin) {
      const run = (session && session.report.run) || {};
      return this.runAgain(item, "start_failed", run.error || "JellyJar did not start its run.");
    }
    if (item.state === "running" && waited > TIMES.run) {
      return this.help(item, "run_too_long", "The run did not end within 75 minutes.");
    }
    if (item.limitedAt && now - item.limitedAt > TIMES.lastPosts) {
      return this.finish(item, "skipped"); // JellyJar keeps unsent posts for next time
    }
    if (item.state === "sending" && waited > TIMES.send) {
      return this.help(item, "posts_not_sending", "Posts are still waiting to be sent to the CRM.");
    }
    if (item.state === "needs_help" && waited > TIMES.help && status !== "paused") {
      if (item.triedAtEnd) return this.finish(item, "failed");
      item.triedAtEnd = true;
      item.relaunches = 0;
      this.event(item, "moved to the end", "Nobody helped within 15 minutes.");
      return this.again(item, true);
    }
  }

  /** After a restart: is this profile still open? */
  async recheck(item) {
    const status = await this.inc.status(item.profileId);
    if (status.down) {
      if (this.runOf(item)?.status === "running") await this.incognitonDown(item);
      if (item.state !== "waiting") this.set(item, { state: "waiting" });
      Object.assign(item, { open: false, closingTo: null, recheck: false });
      return;
    }
    item.recheck = false;
    const then = item.closingTo || item.retryCloseTo;
    item.closingTo = null;
    if (status.state === "busy" || status.state === "unknown") {
      item.recheck = true;
      item.closingTo = then;
      if (this.clock.now() - item.since > 3 * MINUTE) {
        item.recheck = false;
        item.closingTo = null;
        if (then) {
          this.set(item, { retryCloseAt: this.clock.now(), retryCloseTo: then });
        } else {
          this.help(item, "launch_failed", `Could not confirm Incogniton status: ${status.answer}`);
        }
      }
      return;
    }
    if (["closed", "elsewhere"].includes(status.state)) {
      item.open = false;
      const back = then || (item.state === "needs_help" ? "needs_help" : "waiting");
      return this.set(item, {
        state: back,
        session: null,
        progress: null,
        retryCloseAt: null,
        retryCloseTo: null,
      });
    }
    item.open = true;
    item.debugPort = status.port || item.debugPort || null;
    if (then) return this.close(item, then);
    if (["opening", "waiting"].includes(item.state)) {
      const openedAt = this.clock.now();
      this.set(item, { state: "opening", openedAt, session: null });
    }
    item.since = this.clock.now();
  }

  openNext() {
    while (this.openOne());
  }

  /**
   * Two side by side only while the Bridge reaches each browser itself. Without
   * that, a JellyJar that calls in can't be matched to one of two new profiles.
   */
  startingLimit(items) {
    const unmatched = items.some((i) => i.open && !i.session && !this.reachedByBridge(i));
    return this.canary || !this.extension() || unmatched ? 1 : MAX_STARTING;
  }

  /** Opens the next profile if there is room. True when it did. */
  openOne() {
    const order = this.runs.filter((r) => r.status === "running").map((r) => r.id);
    if (!order.length || this.hold || this.incognitonStarting) return;
    const items = [...this.items.values()];
    const inUse = this.openItems().length;
    const load = this.system.load();
    let room = this.capacity.update({
      start: this.pc.start_capacity,
      max: this.pc.max_capacity,
      full: inUse >= this.capacity.now,
      load,
    });
    // One at a time; a first one that waits for help leaves room for the second.
    if (this.canary) room = 1 + this.canaryMisses;
    if (items.some((i) => i.recheck)) return;
    const starting = items.filter(
      (i) => i.state === "opening" || (i.closingTo === "waiting" && i.open && !i.session),
    ).length;
    if (inUse >= room || starting >= this.startingLimit(items)) return;
    // Never stuck on low memory alone: with nothing open, one may always open.
    // Those still starting have not taken their memory yet.
    const { free, reserve, each } = memoryNeeds(load);
    if (inUse > 0 && free < reserve + each * (starting + 1)) return;
    const now = this.clock.now();
    const next = items
      .filter(
        (i) => i.state === "waiting" && !i.busy && order.includes(i.runId) && !(i.notBefore > now),
      )
      .sort(
        (a, b) => order.indexOf(a.runId) - order.indexOf(b.runId) || a.position - b.position,
      )[0];
    if (next) this.open(next);
    return !!next;
  }
}

module.exports = { Runner, TIMES };
