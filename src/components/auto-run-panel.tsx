// The Auto Run tab on Browser Profiles: pick groups or profiles, press Start,
// and watch. The Bridge on the chosen PC does the work.
import { useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BellRing,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Download,
  Globe,
  Loader2,
  MessageSquare,
  Monitor,
  Pause,
  Play,
  PlayCircle,
  Settings2,
  Square,
  Star,
  type LucideIcon,
} from "lucide-react";
import { toast } from "sonner";
import { HelpButtons } from "@/components/auto-run-alerts";
import { AutoRunPlan } from "@/components/auto-run-plan";
import { StatusChip, ToneBar } from "@/components/status-chip";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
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
  useAutoRunDays,
  useUsualTimes,
  type AutoRunWithItems,
} from "@/hooks/use-auto-run";
import { supabase } from "@/integrations/supabase/client";
import { compareVersions } from "@/lib/extension-heartbeat";
import {
  aboutTime,
  AUTO_RUN_QUERY_KEY,
  estimateMinutes,
  isActiveRun,
  isFinished,
  isMemoryLow,
  isOnline,
  itemShare,
  itemTime,
  limitedUntil,
  newestJellyJar,
  NEXTDOOR_REST_HOURS,
  pauseNote,
  pcStatus,
  pickedOrder,
  problemOf,
  profilesAtOnce,
  runAllOrder,
  RUN_LABELS,
  runProgress,
  runSummary,
  STATE_LABELS,
  talhaPc,
  type BridgePc,
  type UsualTimes,
} from "@/lib/auto-run";
import { connectBridgePc, getBridgePc } from "@/lib/incogniton";
import { RUN_LOOKS, STATE_LOOKS, TONE_CLASSES, UNKNOWN_LOOK, type Tone } from "@/lib/status-tones";
import { formatPKT } from "@/lib/timezone";
import { cn } from "@/lib/utils";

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
  bridgeVersion,
  onDownloadBridge,
}: {
  profiles: AutoRunProfile[];
  selectedIds: Set<string>;
  onClearSelected: () => void;
  bridgeVersion?: string;
  onDownloadBridge: () => void;
}) {
  const now = useNow();
  const overview = useAutoRuns();
  const usual = useUsualTimes();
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
      <PcList
        pcs={pcs}
        now={now}
        bridgeVersion={bridgeVersion}
        onDownloadBridge={onDownloadBridge}
      />
      {pcs.length > 0 && (
        <AutoRunPlan
          pcs={pcs}
          now={now}
          profiles={profiles}
          selectedIds={selectedIds}
          usual={usual}
        />
      )}
      {pcs.length > 0 && (
        <StartRun
          pcs={pcs}
          now={now}
          profiles={profiles}
          selectedIds={selectedIds}
          usual={usual}
          onStarted={onClearSelected}
        />
      )}
      {active.map((run) => (
        <RunCard
          key={run.id}
          run={run}
          pc={pcs.find((p) => p.id === run.pc_id)}
          now={now}
          usual={usual}
        />
      ))}
      {pcs.length > 0 && <Days />}
      {past.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-sm font-semibold">Last runs</h3>
          {past.map((run) => (
            <RunCard
              key={run.id}
              run={run}
              pc={pcs.find((p) => p.id === run.pc_id)}
              now={now}
              usual={usual}
            />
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
  bridgeVersion,
  onDownloadBridge,
}: {
  pcs: BridgePc[];
  now: number;
  bridgeVersion?: string;
  onDownloadBridge: () => void;
}) {
  const { primaryRole } = useAuth();
  const canManage = primaryRole === "admin" || primaryRole === "sub_admin";
  const [editing, setEditing] = useState<BridgePc | null>(null);
  return (
    <section className="space-y-3 rounded-lg border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">PCs</h3>
        {bridgeVersion && (
          <Button size="sm" variant="ghost" onClick={onDownloadBridge}>
            <Download className="h-3.5 w-3.5" /> Bridge download v{bridgeVersion}
          </Button>
        )}
      </div>
      {pcs.map((pc) => {
        const status = pcStatus(pc);
        const online = isOnline(pc, now);
        const open = online ? (status.open ?? 0) : 0;
        const room = status.capacity ?? pc.start_capacity;
        const lowMemory = online && isMemoryLow(status);
        const jellyJar = newestJellyJar(status);
        const bridgeNeedsUpdate =
          status.bridge && bridgeVersion && compareVersions(status.bridge, bridgeVersion) < 0;
        return (
          <div key={pc.id} className="space-y-2 rounded-md border bg-background/40 p-3 text-sm">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <Monitor
                className={cn("h-4 w-4", online ? "text-success" : "text-muted-foreground")}
                aria-hidden
              />
              <span className="font-medium">{pc.name}</span>
              <StatusChip tone={online ? "green" : "amber"}>
                {online
                  ? "Online"
                  : pc.last_seen_at
                    ? `Offline since ${formatPKT(pc.last_seen_at)}`
                    : "Offline"}
              </StatusChip>
              <span className="text-xs text-muted-foreground">
                {[
                  status.incogniton === false && "Incogniton is closed (starts by itself)",
                  pc.daily_start && `every day at ${pc.daily_start.slice(0, 5)}`,
                  status.incogniton_version && `Incogniton ${status.incogniton_version}`,
                  jellyJar ? `JellyJar v${jellyJar}` : "JellyJar not found",
                  status.bridge &&
                    `${online ? "Bridge" : "Last reported Bridge"} v${status.bridge}`,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
              {bridgeNeedsUpdate && <StatusChip tone="amber">Bridge update available</StatusChip>}
              {canManage && (
                <Button
                  size="sm"
                  variant="outline"
                  className="ml-auto"
                  aria-label={`Settings of ${pc.name}`}
                  onClick={() => setEditing(pc)}
                >
                  <Settings2 className="mr-1.5 h-3.5 w-3.5" /> Settings
                </Button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              <ToneBar
                className="w-40"
                tone={lowMemory ? "amber" : "blue"}
                value={(open / Math.max(1, room, open)) * 100}
                label={`${open} of ${room} profiles open on ${pc.name}`}
              />
              <span className="tabular-nums">
                {open} open · {pc.start_capacity} at once, up to {pc.max_capacity}
                {online &&
                  status.memory !== undefined &&
                  ` · ${status.memory}%${status.memory_total ? ` of ${status.memory_total} GB` : ""} memory free`}
                {online && !!status.profile_gb && ` · ${status.profile_gb} GB per profile`}
              </span>
            </div>
            {status.autostart === false && (
              <p className="text-xs text-amber-700 dark:text-amber-300">
                The Bridge does not start with Windows on this PC. Switch IncognitonBridge on in
                Task Manager → Startup apps, or run install.bat again.
              </p>
            )}
            {lowMemory && (
              <p className="text-xs text-amber-700 dark:text-amber-300">
                Memory is low. New profiles wait until there is room. Close other programs, or set a
                lower number in Settings.
              </p>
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

type Section = {
  priority: "first" | "second" | "other";
  title: string;
  icon: LucideIcon;
  iconClass: string;
  picked: string;
};
const SECTIONS: Section[] = [
  {
    priority: "first",
    title: "1st Priority",
    icon: Star,
    iconClass: "fill-amber-400 text-amber-500",
    picked: "border-amber-500/60 bg-amber-500/10",
  },
  {
    priority: "second",
    title: "2nd Priority",
    icon: Star,
    iconClass: "text-sky-500",
    picked: "border-sky-500/60 bg-sky-500/10",
  },
  {
    priority: "other",
    title: "Other groups",
    icon: Globe,
    iconClass: "text-muted-foreground",
    picked: "border-primary/60 bg-primary/10",
  },
];
const sectionOf = (priority: string): Section["priority"] =>
  priority === "first" || priority === "second" ? priority : "other";

// ─── Start ───────────────────────────────────────────────────────────────────

function StartRun({
  pcs,
  now,
  profiles,
  selectedIds,
  usual,
  onStarted,
}: {
  pcs: BridgePc[];
  now: number;
  profiles: AutoRunProfile[];
  selectedIds: Set<string>;
  usual: UsualTimes;
  onStarted: () => void;
}) {
  const qc = useQueryClient();
  const { user, profile } = useAuth();
  const [pickedGroups, setPickedGroups] = useState<string[]>([]);
  const [pcId, setPcId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pc =
    pcs.find((p) => p.id === pcId) ??
    talhaPc(pcs, now) ??
    pcs.find((p) => isOnline(p, now)) ??
    pcs[0];
  const everyone = useMemo(() => runAllOrder(profiles), [profiles]);
  const sections = useMemo(() => {
    const groups = new Map<string, { size: number; priority: string }>();
    // everyone starts with the 1st priority, so a mixed group shows under its highest.
    for (const p of everyone) {
      if (!p.group_name) continue;
      const group = groups.get(p.group_name) ?? { size: 0, priority: p.profile_priority };
      groups.set(p.group_name, { ...group, size: group.size + 1 });
    }
    const sorted = [...groups].sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }));
    return SECTIONS.map((section) => ({
      ...section,
      groups: sorted.filter(([, g]) => sectionOf(g.priority) === section.priority),
    })).filter((section) => section.groups.length);
  }, [everyone]);
  const picked = useMemo(
    () => pickedOrder(profiles, pickedGroups, selectedIds),
    [profiles, pickedGroups, selectedIds],
  );
  const singles = everyone.filter((p) => selectedIds.has(p.id)).length;
  const [confirmingAll, setConfirmingAll] = useState(false);
  const atOnce = profilesAtOnce(pc);
  const takes = (list: AutoRunProfile[]) => aboutTime(estimateMinutes(list, atOnce, usual));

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
        ? ` ${plural(resting, "profile")} left out: limited by Nextdoor, or less than ${NEXTDOOR_REST_HOURS} hours after the last round or launch by hand.` +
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
          Pick groups here, or tick profiles in the other tabs. The next run starts by itself when
          the last one has no waiting profile left.
        </p>
      </div>
      {sections.map(({ priority, title, icon: Icon, iconClass, picked: pickedClass, groups }) => {
        const names = groups.map(([name]) => name);
        const all = names.every((name) => pickedGroups.includes(name));
        return (
          <fieldset key={priority} className="space-y-2">
            <legend className="sr-only">{title}</legend>
            <div className="flex items-center gap-2 text-xs font-semibold">
              <Icon className={cn("h-3.5 w-3.5", iconClass)} aria-hidden />
              {title}
              <button
                type="button"
                className="font-normal text-muted-foreground underline-offset-2 hover:underline"
                onClick={() =>
                  setPickedGroups((old) => [
                    ...old.filter((name) => !names.includes(name)),
                    ...(all ? [] : names),
                  ])
                }
              >
                {all ? "Clear" : "Select all"}
                <span className="sr-only"> {title}</span>
              </button>
            </div>
            <div className="flex flex-wrap gap-2">
              {groups.map(([name, { size }]) => {
                const on = pickedGroups.includes(name);
                return (
                  <label
                    key={name}
                    className={cn(
                      "flex cursor-pointer items-center gap-2 rounded-md border px-3 py-1.5 text-sm transition-colors hover:bg-muted",
                      on && pickedClass,
                    )}
                  >
                    <Checkbox
                      checked={on}
                      onCheckedChange={(checked) =>
                        setPickedGroups((old) =>
                          checked === true ? [...old, name] : old.filter((g) => g !== name),
                        )
                      }
                    />
                    {name}
                    <span className="text-xs text-muted-foreground">{size}</span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        );
      })}
      {!sections.length && <p className="text-sm text-muted-foreground">There are no groups.</p>}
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
          {picked.length ? `Start ${plural(picked.length, "profile")}` : "Pick a group first"}
        </Button>
        <Button
          variant="outline"
          disabled={busy || !everyone.length}
          onClick={() => setConfirmingAll(true)}
        >
          Run all {everyone.length}
        </Button>
        {picked.length > 0 && (
          <span className="text-xs text-muted-foreground">
            {plural(picked.length, "picked profile")}: {takes(picked)} with {atOnce} open
          </span>
        )}
        {singles > 0 && (
          <span className="text-xs text-muted-foreground">
            Includes {plural(singles, "ticked profile")}.{" "}
            <button type="button" className="underline" onClick={onStarted}>
              Clear
            </button>
          </span>
        )}
      </div>
      <AlertDialog open={confirmingAll} onOpenChange={setConfirmingAll}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Run all {everyone.length} profiles?</AlertDialogTitle>
            <AlertDialogDescription>
              They run on {pc.name}, 1st priority first. It has room for {atOnce} at once now, so
              this takes {takes(everyone)}. You can pause or stop it at any time.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void start(everyone)}>
              Run all {everyone.length}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

// ─── Runs ────────────────────────────────────────────────────────────────────

function RunTile({
  label,
  value,
  icon: Icon,
  tone,
}: {
  label: string;
  value: string | number;
  icon: LucideIcon;
  tone: Tone;
}) {
  return (
    <div className={cn("rounded-md border px-3 py-2", TONE_CLASSES[tone])}>
      <dt className="flex items-center gap-1.5 text-[11px] font-medium">
        <Icon className="h-3.5 w-3.5" aria-hidden /> {label}
      </dt>
      <dd className="text-lg font-semibold tabular-nums">{value}</dd>
    </div>
  );
}

/** What needs eyes first: problems, then open profiles, waiting ones, finished ones. */
const viewRank = (state: string) =>
  state === "needs_help" ? 0 : state === "waiting" ? 2 : isFinished(state) ? 3 : 1;

function RunCard({
  run,
  pc,
  now,
  usual,
}: {
  run: AutoRunWithItems;
  pc: BridgePc | undefined;
  now: number;
  usual: UsualTimes;
}) {
  const { busy, control } = useAutoRunActions();
  const live = isActiveRun(run);
  const [open, setOpen] = useState(live);
  const [showLog, setShowLog] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const p = runProgress(run.items, pc ? profilesAtOnce(pc) : 1, usual);
  const note = pauseNote(run, formatPKT);
  const offline = live && !!pc && !isOnline(pc, now);
  const items = [...run.items].sort(
    (a, b) => viewRank(a.state) - viewRank(b.state) || a.position - b.position,
  );
  const summary = runSummary(p, live, run.status === "running");
  const look = RUN_LOOKS[run.status] ?? UNKNOWN_LOOK;

  return (
    <section className="rounded-lg border bg-card">
      <div className={live ? "space-y-3 p-4" : "px-4 py-2.5"}>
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
            <StatusChip tone={look.tone} icon={look.icon} spin={look.spin}>
              {RUN_LABELS[run.status] ?? run.status}
            </StatusChip>
            {!live && <span className="shrink-0 text-xs font-medium">{summary}</span>}
            <span className="truncate text-xs text-muted-foreground">
              {[
                run.label,
                pc?.name ?? "Disconnected PC",
                run.created_by_name,
                formatPKT(run.created_at),
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </button>
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={showLog}
            onClick={() => setShowLog(!showLog)}
          >
            Run log
          </Button>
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
        {live && (
          <>
            <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
              <RunTile
                label="Finished"
                value={`${p.finished} of ${p.total}`}
                icon={CheckCircle2}
                tone="green"
              />
              <RunTile label="Open now" value={p.active} icon={Monitor} tone="blue" />
              <RunTile label="Waiting" value={p.waiting} icon={Clock} tone="grey" />
              <RunTile
                label="Needs help"
                value={p.needsHelp}
                icon={BellRing}
                tone={p.needsHelp ? "amber" : "grey"}
              />
              <RunTile label="Posts" value={p.posts} icon={MessageSquare} tone="grey" />
            </dl>
            <ToneBar
              className="h-2"
              value={p.percent}
              tone={look.tone === "grey" ? "blue" : look.tone}
              label="Progress of this run"
            />
            <p className="text-xs text-muted-foreground">{summary}</p>
          </>
        )}
        {run.alert && (
          <p role="alert" className="text-sm text-warning">
            {run.alert} {note}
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
          <table className="crm-table min-w-[860px]">
            <thead>
              <tr>
                <th>Profile</th>
                <th>Group</th>
                <th>Status</th>
                <th>Posts</th>
                <th>Time</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => {
                const problem = problemOf(item.problem);
                const until = limitedUntil(item);
                const itemLook = STATE_LOOKS[item.state] ?? UNKNOWN_LOOK;
                const share = itemShare(item);
                return (
                  <tr key={item.id}>
                    <td className="font-medium">{item.profile_name}</td>
                    <td>{item.group_name ?? "—"}</td>
                    <td className="whitespace-nowrap">
                      <StatusChip tone={itemLook.tone} icon={itemLook.icon} spin={itemLook.spin}>
                        {STATE_LABELS[item.state] ?? item.state}
                      </StatusChip>
                      {item.attempts > 1 && (
                        <span className="text-xs text-muted-foreground">
                          {" "}
                          · try {item.attempts}
                        </span>
                      )}
                    </td>
                    <td className="tabular-nums">{item.posts}</td>
                    <td className="whitespace-nowrap text-xs tabular-nums">
                      {itemTime(item, now, usual) || "—"}
                    </td>
                    <td className="space-y-1 text-xs">
                      {problem ? (
                        <p>
                          <strong>{problem.title}.</strong>{" "}
                          {item.state === "needs_help" && problem.fix}
                          {until && `Leave it closed until ${formatPKT(until)}.`}
                        </p>
                      ) : (
                        !isFinished(item.state) && item.progress
                      )}
                      {item.problem_detail && item.problem !== "limited" && (
                        <p className="break-words text-muted-foreground">{item.problem_detail}</p>
                      )}
                      {share > 0 && share < 1 && (
                        <ToneBar
                          className="max-w-xs"
                          value={share * 100}
                          tone={itemLook.tone}
                          label={`Progress of ${item.profile_name}`}
                        />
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
      {showLog && <RunLog run={run} />}
    </section>
  );
}

/** What Auto Run did on each of the last days. */
function Days() {
  const days = useAutoRunDays();
  if (!days.data?.length) return null;
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-semibold">Last 7 days</h3>
      <div className="overflow-x-auto rounded-lg border bg-card">
        <table className="crm-table min-w-[720px]">
          <thead>
            <tr>
              <th>Day</th>
              <th>PC</th>
              <th>Done</th>
              <th>Failed</th>
              <th>Skipped</th>
              <th>Posts found</th>
              <th>New in the CRM</th>
              <th>Time per profile</th>
              <th>Logins needed</th>
            </tr>
          </thead>
          <tbody>
            {days.data.map((day) => (
              <tr key={`${day.day}:${day.pc_name}`} className="tabular-nums">
                <td className="whitespace-nowrap font-medium">{day.day}</td>
                <td>{day.pc_name}</td>
                <td>{day.done}</td>
                <td>{day.failed}</td>
                <td>{day.skipped}</td>
                <td>{day.posts}</td>
                <td>{day.added}</td>
                <td>{day.average_minutes ? `${day.average_minutes} min` : "—"}</td>
                <td>{day.logins}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function RunLog({ run }: { run: AutoRunWithItems }) {
  const log = useQuery({
    queryKey: [...AUTO_RUN_QUERY_KEY, "events", run.id],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("auto_run_events")
        .select("id, at, item_id, kind, detail")
        .eq("run_id", run.id)
        .order("id", { ascending: false })
        .limit(100);
      if (error) throw error;
      return data;
    },
    refetchInterval: isActiveRun(run) ? 5_000 : false,
  });
  const profileNames = new Map(run.items.map((item) => [item.id, item.profile_name]));
  return (
    <div className="max-h-72 space-y-2 overflow-auto border-t p-4 text-xs" aria-label="Run log">
      {log.isPending && <p>Loading run log…</p>}
      {log.isError && <p role="alert">Could not load the run log. {log.error.message}</p>}
      {log.data?.length === 0 && <p>Waiting for the Bridge to send run events.</p>}
      {log.data?.map((entry) => (
        <div key={entry.id} className="break-words border-b pb-2 last:border-b-0">
          <time className="text-muted-foreground" dateTime={entry.at}>
            {formatPKT(entry.at)}
          </time>
          {entry.item_id && (
            <span className="ml-2 font-medium">{profileNames.get(entry.item_id)}</span>
          )}
          <span className="ml-2">{entry.kind}</span>
          {entry.detail && <p className="text-muted-foreground">{entry.detail}</p>}
        </div>
      ))}
    </div>
  );
}
