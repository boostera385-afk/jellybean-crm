// The Auto Run tab on Browser Profiles: pick groups or profiles, press Start,
// and watch. The Bridge on the chosen PC does the work.
import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronDown,
  ChevronRight,
  Download,
  Loader2,
  Monitor,
  Pause,
  Play,
  PlayCircle,
  Settings2,
  Square,
} from "lucide-react";
import { toast } from "sonner";
import { HelpButtons } from "@/components/auto-run-alerts";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useAuth } from "@/hooks/use-auth";
import {
  useAutoRunActions,
  useAutoRuns,
  useNow,
  type AutoRunWithItems,
} from "@/hooks/use-auto-run";
import { supabase } from "@/integrations/supabase/client";
import {
  aboutTime,
  AUTO_RUN_QUERY_KEY,
  isActiveRun,
  isFinished,
  isOnline,
  limitedUntil,
  NEXTDOOR_REST_HOURS,
  pcStatus,
  pickedOrder,
  problemOf,
  runAllOrder,
  RUN_LABELS,
  runProgress,
  STATE_LABELS,
  type BridgePc,
} from "@/lib/auto-run";
import { connectBridgePc, getBridgePc } from "@/lib/incogniton";
import { formatPKT } from "@/lib/timezone";

export type AutoRunProfile = {
  id: string;
  profile_name: string;
  group_name: string | null;
  profile_priority: string;
  last_launched_at: string | null;
  is_active: boolean;
};

const messageOf = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong.");
type StartReply = { added: number; resting?: number; next_at?: string | null };
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function AutoRunPanel({
  profiles,
  selectedIds,
  onClearSelected,
  onDownloadBridge,
}: {
  profiles: AutoRunProfile[];
  selectedIds: Set<string>;
  onClearSelected: () => void;
  onDownloadBridge: () => void;
}) {
  const now = useNow();
  const overview = useAutoRuns();
  const pcs = overview.data?.pcs ?? [];
  const runs = overview.data?.runs ?? [];
  const active = runs.filter(isActiveRun);
  const past = runs.filter((r) => !isActiveRun(r));

  if (overview.isLoading) {
    return <p className="p-6 text-sm text-muted-foreground">Loading Auto Run…</p>;
  }
  if (overview.error) {
    return (
      <p role="alert" className="p-6 text-sm text-destructive">
        Auto Run could not be loaded: {messageOf(overview.error)}
      </p>
    );
  }
  return (
    <div className="space-y-5">
      <PcList pcs={pcs} now={now} onDownloadBridge={onDownloadBridge} />
      {pcs.length > 0 && (
        <StartRun
          pcs={pcs}
          now={now}
          profiles={profiles}
          selectedIds={selectedIds}
          onStarted={onClearSelected}
        />
      )}
      {active.map((run) => (
        <RunCard key={run.id} run={run} pc={pcs.find((p) => p.id === run.pc_id)} now={now} />
      ))}
      {past.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">Last runs</h3>
          {past.map((run) => (
            <RunCard key={run.id} run={run} pc={pcs.find((p) => p.id === run.pc_id)} now={now} />
          ))}
        </section>
      )}
    </div>
  );
}

// ─── PCs ─────────────────────────────────────────────────────────────────────

function PcList({
  pcs,
  now,
  onDownloadBridge,
}: {
  pcs: BridgePc[];
  now: number;
  onDownloadBridge: () => void;
}) {
  const { primaryRole } = useAuth();
  const canManage = primaryRole === "admin" || primaryRole === "sub_admin";
  const [editing, setEditing] = useState<BridgePc | null>(null);
  return (
    <section className="space-y-3 rounded-lg border bg-card p-4">
      <h3 className="text-sm font-semibold">PCs</h3>
      {pcs.map((pc) => {
        const status = pcStatus(pc);
        const online = isOnline(pc, now);
        return (
          <div key={pc.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <Monitor className={`h-4 w-4 ${online ? "text-success" : "text-muted-foreground"}`} />
            <span className="font-medium">{pc.name}</span>
            <span className={online ? "text-success" : "text-warning"}>
              {online
                ? "Online"
                : pc.last_seen_at
                  ? `Offline since ${formatPKT(pc.last_seen_at)}`
                  : "Offline"}
            </span>
            <span className="text-xs text-muted-foreground">
              {[
                status.incogniton === false && "Incogniton is closed (starts by itself)",
                `${pc.start_capacity} at once, up to ${pc.max_capacity}`,
                pc.daily_start && `every day at ${pc.daily_start.slice(0, 5)}`,
                status.jellyjar?.[0] ? `JellyJar v${status.jellyjar[0]}` : "JellyJar not found",
                status.bridge && `Bridge v${status.bridge}`,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
            {canManage && (
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Settings of ${pc.name}`}
                onClick={() => setEditing(pc)}
              >
                <Settings2 className="h-3.5 w-3.5" />
              </Button>
            )}
          </div>
        );
      })}
      <ThisPc pcs={pcs} canManage={canManage} onDownloadBridge={onDownloadBridge} />
      {editing && <PcSettings pc={editing} onClose={() => setEditing(null)} />}
    </section>
  );
}

/** Connects the PC this page is open on: makes a code and hands it to its Bridge. */
function ThisPc({
  pcs,
  canManage,
  onDownloadBridge,
}: {
  pcs: BridgePc[];
  canManage: boolean;
  onDownloadBridge: () => void;
}) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const local = useQuery({
    queryKey: ["this_pc_bridge"],
    queryFn: getBridgePc,
    refetchInterval: 10_000,
    retry: false,
  });
  if (local.isLoading) return null;
  if (!local.data || local.data === "missing" || local.data === "old") {
    return (
      <div className="flex flex-wrap items-center gap-3 border-t pt-3 text-sm">
        <span className="text-muted-foreground">
          {local.data === "old"
            ? "This PC has an old Bridge. Download the new one, unzip it and double-click install.bat."
            : "To use this PC: download the Bridge, unzip it and double-click install.bat. This page then notices it."}
        </span>
        <Button size="sm" variant="outline" onClick={onDownloadBridge}>
          <Download className="mr-1.5 h-3.5 w-3.5" /> Download the Bridge
        </Button>
      </div>
    );
  }
  const connected = local.data.pc;
  if (connected && pcs.some((pc) => pc.id === connected.id)) return null;
  if (!canManage) {
    return (
      <p className="border-t pt-3 text-sm text-muted-foreground">
        The Bridge runs on this PC. An admin has to connect it here once.
      </p>
    );
  }

  const connect = async () => {
    setBusy(true);
    try {
      const { data: code, error } = await supabase.rpc("create_bridge_code", { p_pc_name: name });
      if (error) throw new Error(error.message);
      await connectBridgePc(code);
      toast.success(`${name.trim()} is connected ✓`);
      await Promise.all([
        qc.invalidateQueries({ queryKey: AUTO_RUN_QUERY_KEY }),
        qc.invalidateQueries({ queryKey: ["this_pc_bridge"] }),
      ]);
    } catch (e) {
      toast.error(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="flex flex-wrap items-center gap-2 border-t pt-3 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        void connect();
      }}
    >
      <Label htmlFor="pc-name">Connect this PC</Label>
      <Input
        id="pc-name"
        className="h-8 w-48"
        placeholder="Name, e.g. Office PC 1"
        maxLength={80}
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
      <Button size="sm" type="submit" disabled={busy || !name.trim()}>
        {busy && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />} Connect
      </Button>
    </form>
  );
}

function PcSettings({ pc, onClose }: { pc: BridgePc; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState(pc.name);
  const [start, setStart] = useState(String(pc.start_capacity));
  const [max, setMax] = useState(String(pc.max_capacity));
  const [daily, setDaily] = useState(pc.daily_start?.slice(0, 5) ?? "");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const inRange = (v: string) => Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 30;
  const valid = !!name.trim() && inRange(start) && inRange(max) && Number(start) <= Number(max);

  const finish = async (work: PromiseLike<{ error: { message: string } | null }>, done: string) => {
    setBusy(true);
    const { error } = await work;
    setBusy(false);
    if (error) return void toast.error(error.message);
    toast.success(done);
    void qc.invalidateQueries({ queryKey: AUTO_RUN_QUERY_KEY });
    onClose();
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{pc.name}</DialogTitle>
          <DialogDescription>
            A run begins with the first number of open profiles. It adds more while the PC has
            memory to spare, and goes lower when it gets slow.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor="pc-edit-name">Name</Label>
            <Input
              id="pc-edit-name"
              maxLength={80}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="pc-start">Open at once</Label>
            <Input
              id="pc-start"
              type="number"
              min={1}
              max={30}
              value={start}
              onChange={(e) => setStart(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="pc-max">Never more than</Label>
            <Input
              id="pc-max"
              type="number"
              min={1}
              max={30}
              value={max}
              onChange={(e) => setMax(e.target.value)}
            />
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor="pc-daily">Run all active profiles every day at (Pakistan time)</Label>
            <Input
              id="pc-daily"
              type="time"
              value={daily}
              onChange={(e) => setDaily(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">Leave empty to start runs yourself.</p>
          </div>
        </div>
        <DialogFooter className="gap-2 sm:justify-between">
          <Button
            variant="ghost"
            className="text-destructive"
            disabled={busy}
            onClick={() =>
              confirming
                ? void finish(
                    supabase.rpc("disconnect_bridge_pc", { p_pc_id: pc.id }),
                    `${pc.name} is disconnected`,
                  )
                : setConfirming(true)
            }
          >
            {confirming ? "Yes, disconnect and stop its runs" : "Disconnect this PC"}
          </Button>
          <Button
            disabled={busy || !valid}
            onClick={() =>
              void finish(
                supabase.rpc("update_bridge_pc", {
                  p_pc_id: pc.id,
                  p_name: name,
                  p_start: Number(start),
                  p_max: Number(max),
                  p_daily_start: daily || null,
                }),
                "Saved ✓",
              )
            }
          >
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ─── Start ───────────────────────────────────────────────────────────────────

function StartRun({
  pcs,
  now,
  profiles,
  selectedIds,
  onStarted,
}: {
  pcs: BridgePc[];
  now: number;
  profiles: AutoRunProfile[];
  selectedIds: Set<string>;
  onStarted: () => void;
}) {
  const qc = useQueryClient();
  const { user, profile } = useAuth();
  const [pickedGroups, setPickedGroups] = useState<string[]>([]);
  const [pcId, setPcId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pc = pcs.find((p) => p.id === pcId) ?? pcs.find((p) => isOnline(p, now)) ?? pcs[0];
  const everyone = useMemo(() => runAllOrder(profiles), [profiles]);
  const groups = useMemo(() => {
    const sizes = new Map<string, number>();
    for (const p of everyone) {
      if (p.group_name) sizes.set(p.group_name, (sizes.get(p.group_name) ?? 0) + 1);
    }
    return [...sizes].sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }));
  }, [everyone]);
  const picked = useMemo(
    () => pickedOrder(profiles, pickedGroups, selectedIds),
    [profiles, pickedGroups, selectedIds],
  );
  const singles = everyone.filter((p) => selectedIds.has(p.id)).length;

  const start = async (list: AutoRunProfile[]) => {
    setBusy(true);
    try {
      const { data, error } = await supabase.rpc("start_auto_run", {
        p_pc_id: pc.id,
        p_profile_ids: list.map((p) => p.id),
        p_user_name: profile?.full_name || user?.email || "Unknown",
      });
      if (error) throw new Error(error.message);
      const { added, resting, next_at } = data as StartReply;
      const left = list.length - added - (resting ?? 0);
      const rest = resting
        ? ` ${plural(resting, "profile")} left out: limited by Nextdoor, or less than ${NEXTDOOR_REST_HOURS} hours after the last round.` +
          (next_at ? ` The first is ready at ${formatPKT(next_at)}.` : "")
        : "";
      if (!added) {
        toast.info(`Nothing to add.${rest || " These profiles are already in a run."}`);
        return;
      }
      toast.success(
        `${plural(added, "profile")} added on ${pc.name} ✓` +
          (left > 0 ? ` ${left} left out: already in a run.` : "") +
          rest,
      );
      if (!isOnline(pc, now)) toast.warning(`${pc.name} is offline. It starts when it is back.`);
      setPickedGroups([]);
      onStarted();
      await qc.invalidateQueries({ queryKey: AUTO_RUN_QUERY_KEY });
    } catch (e) {
      toast.error(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="space-y-3 rounded-lg border bg-card p-4">
      <div>
        <h3 className="text-sm font-semibold">Start a run</h3>
        <p className="text-xs text-muted-foreground">
          Pick groups here, or tick profiles in the other tabs. The next group starts by itself as
          soon as there is room.
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        {groups.map(([name, size]) => (
          <label
            key={name}
            className="flex cursor-pointer items-center gap-2 rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
          >
            <Checkbox
              checked={pickedGroups.includes(name)}
              onCheckedChange={(on) =>
                setPickedGroups((old) =>
                  on === true ? [...old, name] : old.filter((g) => g !== name),
                )
              }
            />
            {name}
            <span className="text-xs text-muted-foreground">{size}</span>
          </label>
        ))}
        {!groups.length && <p className="text-sm text-muted-foreground">There are no groups.</p>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {pcs.length > 1 && (
          <Select value={pc.id} onValueChange={setPcId}>
            <SelectTrigger className="h-9 w-52" aria-label="PC to run on">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {pcs.map((p) => (
                <SelectItem key={p.id} value={p.id}>
                  {p.name} {isOnline(p, now) ? "" : "(offline)"}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        <Button disabled={busy || !picked.length} onClick={() => void start(picked)}>
          <PlayCircle className="mr-1.5 h-4 w-4" />
          {picked.length ? `Start ${plural(picked.length, "profile")}` : "Start"}
        </Button>
        <Button
          variant="outline"
          disabled={busy || !everyone.length}
          onClick={() => void start(everyone)}
        >
          Run all {everyone.length}
        </Button>
        {singles > 0 && (
          <span className="text-xs text-muted-foreground">
            Includes {plural(singles, "ticked profile")}.{" "}
            <button type="button" className="underline" onClick={onStarted}>
              Clear
            </button>
          </span>
        )}
      </div>
    </section>
  );
}

// ─── Runs ────────────────────────────────────────────────────────────────────

const STATE_COLORS: Record<string, string> = {
  done: "text-success",
  failed: "text-destructive",
  needs_help: "text-warning font-medium",
  waiting: "text-muted-foreground",
  skipped: "text-muted-foreground",
  cancelled: "text-muted-foreground",
};
/** What needs eyes first: problems, then open profiles, waiting ones, finished ones. */
const viewRank = (state: string) =>
  state === "needs_help" ? 0 : state === "waiting" ? 2 : isFinished(state) ? 3 : 1;

function RunCard({
  run,
  pc,
  now,
}: {
  run: AutoRunWithItems;
  pc: BridgePc | undefined;
  now: number;
}) {
  const { busy, control } = useAutoRunActions();
  const live = isActiveRun(run);
  const [open, setOpen] = useState(live);
  const [confirming, setConfirming] = useState(false);
  const atOnce = (pc && (pcStatus(pc).capacity ?? pc.start_capacity)) || 1;
  const p = runProgress(run.items, atOnce);
  const offline = live && !!pc && !isOnline(pc, now);
  const items = [...run.items].sort(
    (a, b) => viewRank(a.state) - viewRank(b.state) || a.position - b.position,
  );
  const summary = [
    `${p.finished} of ${p.total} finished`,
    p.active && `${p.active} open`,
    p.waiting && `${p.waiting} waiting`,
    p.needsHelp && `${p.needsHelp} ${p.needsHelp === 1 ? "needs" : "need"} help`,
    p.failed && `${p.failed} failed`,
    p.skipped && `${p.skipped} skipped`,
    plural(p.posts, "post"),
    live && run.status === "running" && p.minutesLeft > 0 && `${aboutTime(p.minutesLeft)} left`,
  ].filter(Boolean);

  return (
    <section className="rounded-lg border bg-card">
      <div className="space-y-3 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="flex min-w-0 flex-1 items-center gap-2 text-left"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {open ? (
              <ChevronDown className="h-4 w-4 shrink-0" />
            ) : (
              <ChevronRight className="h-4 w-4 shrink-0" />
            )}
            <span className="text-sm font-semibold">{RUN_LABELS[run.status] ?? run.status}</span>
            <span className="truncate text-xs text-muted-foreground">
              {[pc?.name ?? "Disconnected PC", run.created_by_name, formatPKT(run.created_at)]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </button>
          {live && run.status !== "stopping" && (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void control(run.id, run.status === "paused" ? "resume" : "pause")}
              >
                {run.status === "paused" ? (
                  <Play className="mr-1.5 h-3.5 w-3.5" />
                ) : (
                  <Pause className="mr-1.5 h-3.5 w-3.5" />
                )}
                {run.status === "paused" ? "Resume" : "Pause"}
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="text-destructive"
                disabled={busy}
                onClick={() => {
                  if (confirming) void control(run.id, "stop");
                  setConfirming(!confirming);
                }}
              >
                <Square className="mr-1.5 h-3.5 w-3.5" />
                {confirming ? "Yes, stop and close" : "Stop"}
              </Button>
            </>
          )}
        </div>
        <Progress value={p.percent} aria-label={`${p.percent}% finished`} />
        <p className="text-xs text-muted-foreground">{summary.join(" · ")}</p>
        {run.alert && (
          <p role="alert" className="text-sm text-warning">
            {run.alert}
          </p>
        )}
        {offline && (
          <p role="alert" className="text-sm text-warning">
            {pc.name} is not answering. The run goes on when it is back.
          </p>
        )}
        {run.status === "paused" && !run.alert && (
          <p className="text-xs text-muted-foreground">
            Open profiles finish; no new ones are opened.
          </p>
        )}
      </div>
      {open && (
        <div className="max-h-[28rem] overflow-auto border-t">
          <table className="crm-table min-w-[720px]">
            <thead>
              <tr>
                <th>Profile</th>
                <th>Group</th>
                <th>Status</th>
                <th>Posts</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => {
                const problem = problemOf(item.problem);
                const until = limitedUntil(item);
                return (
                  <tr key={item.id}>
                    <td className="font-medium">{item.profile_name}</td>
                    <td>{item.group_name ?? "—"}</td>
                    <td className={STATE_COLORS[item.state]}>
                      {STATE_LABELS[item.state] ?? item.state}
                      {item.attempts > 1 && (
                        <span className="text-xs text-muted-foreground">
                          {" "}
                          · try {item.attempts}
                        </span>
                      )}
                    </td>
                    <td className="tabular-nums">{item.posts}</td>
                    <td className="space-y-1 text-xs">
                      {problem ? (
                        <p title={item.problem_detail ?? undefined}>
                          <strong>{problem.title}.</strong>{" "}
                          {item.state === "needs_help" && problem.fix}
                          {until && `Leave it closed until ${formatPKT(until)}.`}
                        </p>
                      ) : (
                        !isFinished(item.state) && item.progress
                      )}
                      {item.state === "needs_help" && (
                        <HelpButtons itemId={item.id} command={item.command} />
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
