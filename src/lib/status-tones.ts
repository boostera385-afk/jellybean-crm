// One set of status colours for Browser Profiles and Auto Run:
// blue = working, green = good, amber = a person should look, red = failed,
// grey = waiting or over. Always with a text, so colour is never the only sign.
import {
  Ban,
  BellRing,
  CheckCircle2,
  Clock,
  Loader2,
  PauseCircle,
  SkipForward,
  XCircle,
  type LucideIcon,
} from "lucide-react";

export type Tone = "blue" | "green" | "amber" | "red" | "grey";

export const TONE_CLASSES: Record<Tone, string> = {
  blue: "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300",
  green: "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  amber: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  red: "border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300",
  grey: "border-border bg-muted text-muted-foreground",
};

export const TONE_BARS: Record<Tone, string> = {
  blue: "bg-sky-500",
  green: "bg-emerald-500",
  amber: "bg-amber-500",
  red: "bg-rose-500",
  grey: "bg-muted-foreground/50",
};

type Look = { tone: Tone; icon: LucideIcon; spin?: boolean };
const WORKING: Look = { tone: "blue", icon: Loader2, spin: true };
const OVER: Look = { tone: "grey", icon: Ban };

/** How a profile's state in a run looks (states: src/lib/auto-run.ts). */
export const STATE_LOOKS: Record<string, Look> = {
  waiting: { tone: "grey", icon: Clock },
  opening: WORKING,
  connected: WORKING,
  running: WORKING,
  sending: WORKING,
  closing: WORKING,
  needs_help: { tone: "amber", icon: BellRing },
  done: { tone: "green", icon: CheckCircle2 },
  failed: { tone: "red", icon: XCircle },
  skipped: { tone: "grey", icon: SkipForward },
  cancelled: OVER,
};

/** How a whole run looks. */
export const RUN_LOOKS: Record<string, Look> = {
  queued: { tone: "grey", icon: Clock },
  running: WORKING,
  paused: { tone: "amber", icon: PauseCircle },
  stopping: { tone: "amber", icon: Loader2, spin: true },
  completed: { tone: "green", icon: CheckCircle2 },
  stopped: OVER,
};
export const UNKNOWN_LOOK: Look = { tone: "grey", icon: Clock };
