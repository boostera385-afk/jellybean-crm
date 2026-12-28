// Auto Run as the CRM shows it: states, problems and progress. The work is done
// by the Bridge (integrations/incogniton-bridge/runner.js); the rules for
// starting and changing runs are in the auto_run migration.
import type { Database } from "@/integrations/supabase/types";
import { compareVersions } from "@/lib/extension-heartbeat";
import { pktDayKey, pktParts } from "@/lib/timezone";

type Tables = Database["public"]["Tables"];
export type BridgePc = Tables["bridge_pcs"]["Row"];
export type AutoRun = Tables["auto_runs"]["Row"];
export type AutoRunItem = Tables["auto_run_items"]["Row"];
export type AutoCycle = Tables["auto_cycles"]["Row"];
export type NextdoorState = Tables["nextdoor_state"]["Row"];

export const AUTO_RUN_QUERY_KEY = ["auto_run"] as const;

/** A PC reports every 5 to 15 seconds; after this long it counts as offline. */
const OFFLINE_AFTER_MS = 90_000;
/** Between two rounds of one profile. The rule itself is in the nextdoor_state migration. */
export const NEXTDOOR_REST_HOURS = 4;
/** Opening, 12 searches with a minute between them, sending and closing, before there is a real average. */
const DEFAULT_MINUTES = 26;

const FINISHED = ["done", "failed", "skipped", "cancelled"];
export const isFinished = (state: string) => FINISHED.includes(state);
export const isActiveRun = (run: Pick<AutoRun, "status">) =>
  !["completed", "stopped"].includes(run.status);

export const STATE_LABELS: Record<string, string> = {
  waiting: "Waiting",
  opening: "Opening",
  connected: "Starting",
  running: "Running",
  sending: "Sending posts",
  closing: "Closing",
  needs_help: "Needs help",
  done: "Done",
  failed: "Failed",
  skipped: "Skipped",
  cancelled: "Stopped",
};

export const RUN_LABELS: Record<string, string> = {
  queued: "Waiting to start",
  running: "Running",
  paused: "Paused",
  stopping: "Stopping",
  completed: "Finished",
  stopped: "Stopped",
};

/** What a person should know and do, per problem the Bridge reports. */
const PROBLEMS: Record<string, { title: string; fix: string }> = {
  launch_failed: {
    title: "Did not open",
    fix: "Check the run log for the Incogniton response. If you can open the profile manually, close it again and press Try again.",
  },
  not_found: {
    title: "Not in this Incogniton account",
    fix: "Sign in to Incogniton on that PC with the team's account, or correct the profile ID in Browser Profiles, then press Try again.",
  },
  open_elsewhere: {
    title: "Open on another PC",
    fix: "Close this profile on the other PC to include it next time.",
  },
  proxy_failed: {
    title: "The proxy does not work",
    fix: "Check or replace this profile's proxy in Incogniton, then press Try again.",
  },
  logged_out: {
    title: "Logged out of Nextdoor",
    fix: "Log in inside the open profile (its browser can fill in a saved password). It goes on by itself.",
  },
  limited: {
    title: "Nextdoor limit",
    fix: "Leave this profile closed until the wait is over.",
  },
  verify: {
    title: "Nextdoor asks for a check",
    fix: "Complete the check inside the open profile. It goes on by itself.",
  },
  no_jellyjar: {
    title: "JellyJar did not answer",
    fix: "Check that JellyJar is enabled in this profile at chrome://extensions and that Incogniton allows browser remote control, then press Try again.",
  },
  no_posts: {
    title: "No posts seen",
    fix: "Look at the Nextdoor page in the open profile. When posts show, press I fixed it.",
  },
  posts_not_sending: {
    title: "Posts are not being sent",
    fix: "Check the internet on that PC, then press I fixed it.",
  },
  run_stopped: { title: "The run stopped early", fix: "Press Try again." },
  start_failed: { title: "The run did not start", fix: "Press Try again." },
  run_too_long: { title: "The run takes too long", fix: "Look at the open profile, or Skip it." },
  stopped_reporting: { title: "The profile closed or froze", fix: "Press Try again." },
  already_open: {
    title: "Was already open",
    fix: "Someone had this profile open. Close it to include it next time.",
  },
  by_hand: {
    title: "Launched by hand",
    fix: "Someone used this profile in the meantime. It rests now.",
  },
};
export const problemOf = (code: string | null) =>
  code ? (PROBLEMS[code] ?? { title: "Something went wrong", fix: "Press Try again." }) : null;

/** What to show beside a profile: a login or check it needs, or a wait. Null when fine. */
export function nextdoorNotice(
  state: Pick<NextdoorState, "page" | "limited_until" | "updated_at"> | undefined,
  now: number,
  lastCaptureAt: string | null = null,
): { kind: "login" | "limited"; label: string; until?: string } | null {
  if (!state) return null;
  if (state.page === "limited") {
    return state.limited_until && Date.parse(state.limited_until) > now
      ? { kind: "limited", label: "Nextdoor limit", until: state.limited_until }
      : null;
  }
  if (state.page === "ok") return null;
  // Posts since then: someone has logged in by hand.
  if (lastCaptureAt && Date.parse(lastCaptureAt) > Date.parse(state.updated_at)) return null;
  return { kind: "login", label: state.page === "verify" ? "Check needed" : "Login needed" };
}

/** Until when a limited profile must stay closed, from its finished row in a run. */
export function limitedUntil(
  item: Pick<AutoRunItem, "problem" | "problem_detail" | "finished_at" | "updated_at">,
): string | null {
  if (item.problem !== "limited") return null;
  const seconds = Number(item.problem_detail) || 3600;
  return new Date(Date.parse(item.finished_at ?? item.updated_at) + seconds * 1000).toISOString();
}

export function isOnline(pc: Pick<BridgePc, "last_seen_at">, now: number): boolean {
  return !!pc.last_seen_at && now - Date.parse(pc.last_seen_at) < OFFLINE_AFTER_MS;
}

export function talhaPc<T extends Pick<BridgePc, "name" | "last_seen_at">>(pcs: T[], now: number) {
  const matches = pcs.filter(
    (pc) =>
      pc.name
        .trim()
        .toLowerCase()
        .replace(/[\s_-]+/g, "") === "talhapc",
  );
  return matches.find((pc) => isOnline(pc, now)) ?? matches[0];
}

export type PcStatus = {
  bridge?: string;
  jellyjar?: (string | null)[];
  incogniton?: boolean;
  incogniton_version?: string | null;
  open?: number;
  capacity?: number | null;
  memory?: number;
  // From Bridge 2.4.0 on:
  /** How many profiles fit side by side with the memory there is now. */
  room?: number;
  memory_total?: number;
  memory_low?: boolean;
  /** What one open profile takes, in GB, once measured. */
  profile_gb?: number | null;
  /** Does the Bridge start with Windows? Null when not known. */
  autostart?: boolean | null;
};
export const pcStatus = (pc: Pick<BridgePc, "status">): PcStatus =>
  pc.status && typeof pc.status === "object" && !Array.isArray(pc.status)
    ? (pc.status as PcStatus)
    : {};

/** Percent free. Bridges before 2.4.0 open no further profile below this. */
const LOW_MEMORY = 15;
export const isMemoryLow = (status: PcStatus) =>
  status.memory_low ?? (status.memory !== undefined && status.memory < LOW_MEMORY);

/** How many profiles this PC can really keep open now: the base of every estimate. */
export function profilesAtOnce(pc: Pick<BridgePc, "status" | "start_capacity">): number {
  const status = pcStatus(pc);
  const wanted = status.capacity ?? pc.start_capacity;
  const room =
    status.room ?? (isMemoryLow(status) ? Math.max(1, status.open ?? 0) : Number.POSITIVE_INFINITY);
  return Math.max(1, Math.min(wanted, room));
}

/** The newest JellyJar on a PC. Folders without one (null) are old places it was loaded from. */
export function newestJellyJar(status: PcStatus): string | null {
  const versions = (status.jellyjar ?? []).filter((v): v is string => !!v);
  return versions.sort((a, b) => compareVersions(b, a))[0] ?? null;
}

type ProgressItem = Pick<AutoRunItem, "state" | "posts" | "started_at" | "finished_at"> & {
  progress?: string | null;
};

/** How much of one profile is done, 0 to 1. "9 of 12 · Search: …" is in its 9th search. */
export function itemShare(item: Pick<ProgressItem, "state" | "progress">): number {
  if (isFinished(item.state)) return 1;
  if (item.state === "sending") return 0.93;
  if (item.state === "closing") return 0.97;
  if (!["running", "needs_help"].includes(item.state)) return 0;
  const [, now, total] = /^(\d+) of (\d+)/.exec(item.progress ?? "") ?? [];
  if (!Number(total)) return 0;
  return Math.min(0.9, (Math.max(0, Number(now) - 0.5) / Number(total)) * 0.9);
}

/**
 * Minutes until all of these are over with `atOnce` profiles side by side: each
 * takes the first free place, in this order.
 */
export function minutesFor(minutes: number[], atOnce: number): number {
  if (!minutes.length) return 0;
  const places = new Array<number>(Math.max(1, Math.min(atOnce, minutes.length))).fill(0);
  for (const each of minutes) places[places.indexOf(Math.min(...places))] += each;
  return Math.max(...places);
}

// ─── Time per profile ────────────────────────────────────────────────────────

type Timed = Pick<AutoRunItem, "started_at" | "finished_at">;
/** How long a profile has been open, or was, in minutes. Null before it opened. */
export function minutesTaken(item: Timed, now: number): number | null {
  if (!item.started_at) return null;
  const end = item.finished_at ? Date.parse(item.finished_at) : now;
  return Math.max(0, (end - Date.parse(item.started_at)) / 60_000);
}

/** Rounds of one profile that its usual time is made from. */
export const USUAL_ROUNDS = 5;
export type UsualTimes = { of: (profileId: string | null) => number; known: Set<string> };

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/**
 * What a round of each profile usually takes: the middle of its last 5, so one
 * odd round changes little. A profile without rounds gets that of all profiles.
 * `rounds` are finished ones, newest first.
 */
export function usualTimes(rounds: (Timed & { profile_id: string | null })[]): UsualTimes {
  const byProfile = new Map<string, number[]>();
  const all: number[] = [];
  for (const round of rounds) {
    const minutes = round.finished_at ? minutesTaken(round, 0) : null;
    if (!minutes || !round.profile_id) continue;
    all.push(minutes);
    const own = byProfile.get(round.profile_id) ?? [];
    if (own.length < USUAL_ROUNDS) byProfile.set(round.profile_id, [...own, minutes]);
  }
  const others = all.length ? median(all) : DEFAULT_MINUTES;
  return {
    of: (id) => {
      const own = id ? byProfile.get(id) : undefined;
      return own ? median(own) : others;
    },
    known: new Set(byProfile.keys()),
  };
}

const minuteText = (minutes: number) => `${Math.max(1, Math.round(minutes))} min`;
/** "9 min so far · about 16 min left", "took 25 min · usually 24 min" or "usually 24 min". */
export function itemTime(
  item: Timed & Pick<AutoRunItem, "state" | "progress" | "profile_id">,
  now: number,
  usual: UsualTimes,
): string {
  const each = usual.of(item.profile_id);
  const known = !!item.profile_id && usual.known.has(item.profile_id);
  const expected = `${known ? "usually" : "about"} ${minuteText(each)}`;
  const taken = minutesTaken(item, now);
  if (item.state === "waiting") return expected;
  if (taken === null) return "";
  if (isFinished(item.state)) {
    if (item.state !== "done") return `${minuteText(taken)} open`;
    return `took ${minuteText(taken)}${known ? ` · ${expected}` : ""}`;
  }
  // Nobody knows how long a person takes.
  if (item.state === "needs_help") return `${minuteText(taken)} so far`;
  return `${minuteText(taken)} so far · about ${minuteText((1 - itemShare(item)) * each)} left`;
}

/** For profiles that haven't started. */
export const estimateMinutes = (
  profiles: { id: string }[] | number,
  atOnce: number,
  usual: UsualTimes = usualTimes([]),
) =>
  minutesFor(
    typeof profiles === "number"
      ? new Array<number>(profiles).fill(DEFAULT_MINUTES)
      : profiles.map((p) => usual.of(p.id)),
    atOnce,
  );

/** Counts and the time left, from how long this run's profiles really take. */
export function runProgress(
  items: (ProgressItem & { profile_id?: string | null })[],
  atOnce: number,
  usual?: UsualTimes,
) {
  const count = (states: string[]) => items.filter((i) => states.includes(i.state)).length;
  const finished = count(FINISHED);
  const left = items.filter((i) => !isFinished(i.state));
  const open = left.map(itemShare);
  const share = items.length ? (finished + open.reduce((a, b) => a + b, 0)) / items.length : 0;
  const times = items
    .filter((i) => i.state === "done" && i.started_at && i.finished_at)
    .map((i) => (Date.parse(i.finished_at!) - Date.parse(i.started_at!)) / 60_000)
    .filter((m) => m > 0);
  const each = times.length ? times.reduce((sum, m) => sum + m, 0) / times.length : DEFAULT_MINUTES;
  const lengthOf = (i: (typeof left)[number]) =>
    usual && i.profile_id && usual.known.has(i.profile_id) ? usual.of(i.profile_id) : each;
  // The furthest first: their places are free first.
  const minutes = left.map((i, n) => ({ share: open[n], left: (1 - open[n]) * lengthOf(i) }));
  minutes.sort((a, b) => b.share - a.share);
  return {
    total: items.length,
    finished,
    done: count(["done"]),
    failed: count(["failed"]),
    skipped: count(["skipped"]),
    stopped: count(["cancelled"]),
    waiting: count(["waiting"]),
    needsHelp: count(["needs_help"]),
    active: count(["opening", "connected", "running", "sending", "closing"]),
    posts: items.reduce((sum, i) => sum + i.posts, 0),
    // 100% only when every profile is really finished.
    percent: open.length ? Math.min(99, Math.round(share * 100)) : items.length ? 100 : 0,
    minutesLeft: minutesFor(
      minutes.map((m) => m.left),
      atOnce,
    ),
  };
}

/** The one line about a run. While it is active, tiles show the rest. */
export function runSummary(p: ReturnType<typeof runProgress>, live: boolean, running: boolean) {
  const count = (n: number, word: string) => n > 0 && `${n} ${word}`;
  return [
    live ? `${p.percent}%` : `${p.done} of ${p.total} done`,
    count(p.failed, "failed"),
    count(p.skipped, "skipped"),
    count(p.stopped, "stopped"),
    !live && `${p.posts} post${p.posts === 1 ? "" : "s"}`,
    running && p.minutesLeft > 0 && `${aboutTime(p.minutesLeft)} left`,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** The Bridge lets a run it paused go on by itself this often. */
const AUTO_RETRIES = 3;
/** What happens after a pause: null when a person paused the run. */
export function pauseNote(
  run: Pick<AutoRun, "status" | "alert" | "resume_at" | "auto_retries">,
  format: (iso: string) => string,
): string | null {
  if (run.status !== "paused" || !run.alert) return null;
  return run.resume_at
    ? `It goes on by itself at ${format(run.resume_at)} (try ${run.auto_retries} of ${AUTO_RETRIES}).`
    : "Fix this, then press Resume.";
}

/** "about 2 h 10 min", rounded to 5 minutes. */
export function aboutTime(minutes: number): string {
  const m = Math.max(5, Math.round(minutes / 5) * 5);
  return `about ${m >= 60 ? `${Math.floor(m / 60)} h` : ""}${m >= 60 && m % 60 ? " " : ""}${
    m % 60 ? `${m % 60} min` : ""
  }`;
}

type Runnable = {
  id: string;
  profile_name: string;
  group_name: string | null;
  profile_priority: string;
  last_launched_at: string | null;
  is_active: boolean;
};

/** Every active profile: 1st priority, 2nd, then the rest; longest unused first. */
export function runAllOrder<T extends Runnable>(profiles: T[]): T[] {
  const rank = (p: T) => ({ first: 0, second: 1 })[p.profile_priority] ?? 2;
  const last = (p: T) => (p.last_launched_at ? Date.parse(p.last_launched_at) || 0 : 0);
  return profiles
    .filter((p) => p.is_active !== false)
    .sort(
      (a, b) =>
        rank(a) - rank(b) || last(a) - last(b) || a.profile_name.localeCompare(b.profile_name),
    );
}

/** The chosen groups in the order they were picked, then single profiles; no repeats. */
export function pickedOrder<T extends Runnable>(profiles: T[], groups: string[], ids: Set<string>) {
  const picked = [
    ...groups.flatMap((g) => runAllOrder(profiles.filter((p) => p.group_name === g))),
    ...runAllOrder(profiles.filter((p) => ids.has(p.id))),
  ];
  return [...new Map(picked.map((p) => [p.id, p])).values()];
}

// ─── Plans ───────────────────────────────────────────────────────────────────
// Which group is next is decided in the auto_cycles migration, not here.

export const PLAN_DEFAULTS = { start: "12:00", end: "22:00", daysOff: [0] };
export const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** A PC that restarts is back within this time. */
const PLAN_OFFLINE_MS = 5 * 60_000;

export type PlanStep = {
  key: string;
  name: string;
  group?: string;
  profiles?: string[];
  rest?: boolean;
};
export const planSteps = (cycle: Pick<AutoCycle, "steps">) =>
  (Array.isArray(cycle.steps) ? cycle.steps : []) as unknown as PlanStep[];

export const groupStep = (group: string): PlanStep => ({ key: `g:${group}`, name: group, group });
/** Every active profile that is in no group, also ones added later. */
export const REST_STEP: PlanStep = { key: "rest", name: "Profiles without a group", rest: true };
export function profilesStep(ids: string[], name: string): PlanStep {
  const profiles = [...ids].sort();
  return { key: `p:${profiles.join()}`, name, profiles };
}
export const addSteps = (steps: PlanStep[], more: PlanStep[]) => [
  ...new Map([...steps, ...more].map((s) => [s.key, s])).values(),
];
/** The list with one step moved up (-1) or down (1). */
export function moveStep(steps: PlanStep[], index: number, by: -1 | 1): PlanStep[] {
  const to = index + by;
  if (to < 0 || to >= steps.length) return steps;
  const next = [...steps];
  [next[index], next[to]] = [next[to], next[index]];
  return next;
}

type PlanProfile = { id: string; group_name: string | null; is_active: boolean };
export const hasNoGroup = (p: PlanProfile) => p.is_active && !p.group_name?.trim();
export const stepProfiles = <T extends PlanProfile>(step: PlanStep, profiles: T[]): T[] =>
  profiles.filter(
    (p) =>
      p.is_active &&
      (step.rest
        ? hasNoGroup(p)
        : step.group
          ? p.group_name === step.group
          : !!step.profiles?.includes(p.id)),
  );

/** How long each step takes, and one round of all of them, in minutes. */
export function planTimes(
  steps: PlanStep[],
  profiles: PlanProfile[],
  atOnce: number,
  usual: UsualTimes,
) {
  const lists = steps.map((step) => stepProfiles(step, profiles));
  // A profile in two steps rests after the first.
  const everyone = [...new Map(lists.flat().map((p) => [p.id, p])).values()];
  return {
    steps: new Map(steps.map((s, i) => [s.key, estimateMinutes(lists[i], atOnce, usual)])),
    round: estimateMinutes(everyone, atOnce, usual),
    profiles: everyone.length,
  };
}
/** Minutes between two times like "12:00". */
export function shiftMinutes(start: string, end: string): number {
  const [from, to] = [start, end].map((t) => {
    const [h, m] = t.split(":").map(Number);
    return h * 60 + m;
  });
  return Math.max(0, to - from) || 0;
}

type Hours = Pick<AutoCycle, "start_time" | "end_time" | "days_off">;
/** Is it a working hour of this plan now, in Pakistan? */
export function inShift(cycle: Hours, now: number): boolean {
  const p = pktParts(new Date(now));
  const time = [p.hour, p.minute].map((n) => String(n).padStart(2, "0")).join(":");
  const weekday = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
  return (
    !cycle.days_off.includes(weekday) &&
    time >= cycle.start_time.slice(0, 5) &&
    time < cycle.end_time.slice(0, 5)
  );
}
/** A plan should be working now, but its PC does not answer. */
export const planIsOffline = (
  cycle: Hours & Pick<AutoCycle, "status">,
  pc: Pick<BridgePc, "last_seen_at">,
  now: number,
) =>
  cycle.status === "active" &&
  inShift(cycle, now) &&
  (!pc.last_seen_at || now - Date.parse(pc.last_seen_at) > PLAN_OFFLINE_MS);

/** How often each step ran today (Pakistan time), and which one runs now. */
export function planToday(
  runs: Pick<AutoRun, "step_key" | "created_at" | "status">[],
  now: number,
): { times: Map<string, number>; current: string | null } {
  const today = pktDayKey(new Date(now));
  const times = new Map<string, number>();
  let current: string | null = null;
  for (const run of runs) {
    if (!run.step_key) continue;
    if (isActiveRun(run)) current = run.step_key;
    else if (run.status === "completed" && pktDayKey(run.created_at) === today) {
      times.set(run.step_key, (times.get(run.step_key) ?? 0) + 1);
    }
  }
  return { times, current };
}
