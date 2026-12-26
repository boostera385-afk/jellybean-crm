// Auto Run as the CRM shows it: states, problems and progress. The work is done
// by the Bridge (integrations/incogniton-bridge/runner.js); the rules for
// starting and changing runs are in the auto_run migration.
import type { Database } from "@/integrations/supabase/types";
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
};
export const pcStatus = (pc: Pick<BridgePc, "status">): PcStatus =>
  pc.status && typeof pc.status === "object" && !Array.isArray(pc.status)
    ? (pc.status as PcStatus)
    : {};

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
 * Minutes until everything is done with `atOnce` profiles side by side. Open
 * profiles count for what is left of them; a waiting one takes the first free place.
 */
export function minutesFor(shares: number[], atOnce: number, each: number): number {
  const places = new Array<number>(Math.max(1, Math.min(atOnce, shares.length))).fill(0);
  for (const share of [...shares].sort((a, b) => b - a)) {
    const next = places.indexOf(Math.min(...places));
    places[next] += (1 - share) * each;
  }
  return Math.max(...places);
}
/** For a run that hasn't started. */
export const estimateMinutes = (profiles: number, atOnce: number) =>
  profiles ? minutesFor(new Array<number>(profiles).fill(0), atOnce, DEFAULT_MINUTES) : 0;

/** Counts and the time left, from how long this run's profiles really take. */
export function runProgress(items: ProgressItem[], atOnce: number) {
  const count = (states: string[]) => items.filter((i) => states.includes(i.state)).length;
  const finished = count(FINISHED);
  const open = items.filter((i) => !isFinished(i.state)).map(itemShare);
  const share = items.length ? (finished + open.reduce((a, b) => a + b, 0)) / items.length : 0;
  const times = items
    .filter((i) => i.state === "done" && i.started_at && i.finished_at)
    .map((i) => (Date.parse(i.finished_at!) - Date.parse(i.started_at!)) / 60_000)
    .filter((m) => m > 0);
  const each = times.length ? times.reduce((sum, m) => sum + m, 0) / times.length : DEFAULT_MINUTES;
  return {
    total: items.length,
    finished,
    done: count(["done"]),
    failed: count(["failed"]),
    skipped: count(["skipped", "cancelled"]),
    waiting: count(["waiting"]),
    needsHelp: count(["needs_help"]),
    active: count(["opening", "connected", "running", "sending", "closing"]),
    posts: items.reduce((sum, i) => sum + i.posts, 0),
    // 100% only when every profile is really finished.
    percent: open.length ? Math.min(99, Math.round(share * 100)) : items.length ? 100 : 0,
    minutesLeft: open.length ? minutesFor(open, atOnce, each) : 0,
  };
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

export type PlanStep = { key: string; name: string; group?: string; profiles?: string[] };
export const planSteps = (cycle: Pick<AutoCycle, "steps">) =>
  (Array.isArray(cycle.steps) ? cycle.steps : []) as unknown as PlanStep[];

export const groupStep = (group: string): PlanStep => ({ key: `g:${group}`, name: group, group });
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
