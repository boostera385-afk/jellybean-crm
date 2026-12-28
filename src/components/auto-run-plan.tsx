// The plan on the Auto Run tab: which groups or profiles a PC runs by itself in
// its working hours, in order, once a day or in a cycle. The database starts
// them (auto_cycles migration), so it works with the CRM closed.
import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  CalendarClock,
  Loader2,
  Pause,
  Pencil,
  Play,
  PlayCircle,
  Plus,
  Square,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { StatusChip } from "@/components/status-chip";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import { useAutoCycles, useAutoRunActions } from "@/hooks/use-auto-run";
import { supabase } from "@/integrations/supabase/client";
import {
  aboutTime,
  addSteps,
  AUTO_RUN_QUERY_KEY,
  groupStep,
  hasNoGroup,
  inShift,
  moveStep,
  NEXTDOOR_REST_HOURS,
  PLAN_DEFAULTS,
  planIsOffline,
  planSteps,
  planTimes,
  planToday,
  profilesAtOnce,
  profilesStep,
  REST_STEP,
  shiftMinutes,
  talhaPc,
  WEEKDAYS,
  type AutoCycle,
  type BridgePc,
  type PlanStep,
  type UsualTimes,
} from "@/lib/auto-run";
import { formatPKT } from "@/lib/timezone";

type PlanProfile = { id: string; group_name: string | null; is_active: boolean };

export function AutoRunPlan({
  pcs,
  now,
  profiles,
  selectedIds,
  usual,
}: {
  pcs: BridgePc[];
  now: number;
  profiles: PlanProfile[];
  selectedIds: Set<string>;
  usual: UsualTimes;
}) {
  const { data, error } = useAutoCycles();
  const [editing, setEditing] = useState<string | null>(null); // a PC's id, or "new"
  const live = (data?.cycles ?? []).filter(
    (c) => c.status !== "stopped" && pcs.some((pc) => pc.id === c.pc_id),
  );
  const free = pcs.filter((pc) => !live.some((c) => c.pc_id === pc.id));
  const last = data?.cycles.find((c) => c.status === "stopped");
  return (
    <section className="space-y-3 rounded-lg border bg-card p-4">
      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold">Plan</h3>
          <p className="text-xs text-muted-foreground">
            Groups run one after the other on a PC, by themselves, in its working hours. Every
            profile rests {NEXTDOOR_REST_HOURS} hours between two rounds.
          </p>
        </div>
        {data && free.length > 0 && editing !== "new" && (
          <Button size="sm" variant="outline" onClick={() => setEditing("new")}>
            <CalendarClock className="mr-1.5 h-3.5 w-3.5" /> New plan
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          The plan could not be loaded: {error.message}
        </p>
      )}
      {live.map((cycle) => {
        const pc = pcs.find((p) => p.id === cycle.pc_id)!;
        return editing === pc.id ? (
          <PlanForm
            key={cycle.id}
            pcs={[pc]}
            now={now}
            from={cycle}
            isLive
            usual={usual}
            profiles={profiles}
            selectedIds={selectedIds}
            onClose={() => setEditing(null)}
          />
        ) : (
          <PlanCard
            key={cycle.id}
            cycle={cycle}
            pc={pc}
            now={now}
            profiles={profiles}
            usual={usual}
            runs={(data?.runs ?? []).filter((r) => r.cycle_id === cycle.id)}
            onEdit={() => setEditing(pc.id)}
          />
        );
      })}
      {editing === "new" && free.length > 0 && (
        <PlanForm
          pcs={free}
          now={now}
          from={last}
          isLive={false}
          usual={usual}
          profiles={profiles}
          selectedIds={selectedIds}
          onClose={() => setEditing(null)}
        />
      )}
    </section>
  );
}

function PlanCard({
  cycle,
  pc,
  now,
  profiles,
  usual,
  runs,
  onEdit,
}: {
  cycle: AutoCycle;
  pc: BridgePc;
  now: number;
  profiles: PlanProfile[];
  usual: UsualTimes;
  runs: Parameters<typeof planToday>[0];
  onEdit: () => void;
}) {
  const { busy, controlPlan } = useAutoRunActions();
  const [confirming, setConfirming] = useState(false);
  const { times, current } = planToday(runs, now);
  const steps = planSteps(cycle);
  const plan = planTimes(steps, profiles, profilesAtOnce(pc), usual);
  const paused = cycle.status === "paused";
  const ran = steps.filter((s) => times.has(s.key)).length;
  const daysOff = cycle.days_off.map((d) => WEEKDAYS[d]).join(", ");
  const status = paused
    ? "Paused"
    : current
      ? `Running ${steps.find((s) => s.key === current)?.name ?? "a group"}`
      : cycle.next_at
        ? `Next start ${formatPKT(cycle.next_at)}`
        : inShift(cycle, now)
          ? "Starting"
          : "Waiting for the working hours";
  return (
    <div className="space-y-2 rounded-md border bg-background/40 p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{pc.name}</span>
        <StatusChip tone={paused ? "amber" : current ? "blue" : "grey"}>{status}</StatusChip>
        <span className="text-xs text-muted-foreground">
          {cycle.start_time.slice(0, 5)} to {cycle.end_time.slice(0, 5)} Pakistan time
          {daysOff && ` · off: ${daysOff}`} · {cycle.repeat ? "in a cycle" : "once a day"} · {ran}{" "}
          of {steps.length} ran today
        </span>
        <div className="ml-auto flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={busy} onClick={onEdit}>
            <Pencil className="mr-1.5 h-3.5 w-3.5" /> Change
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void controlPlan(cycle.id, paused ? "resume" : "pause")}
          >
            {paused ? (
              <Play className="mr-1.5 h-3.5 w-3.5" />
            ) : (
              <Pause className="mr-1.5 h-3.5 w-3.5" />
            )}
            {paused ? "Resume" : "Pause"}
          </Button>
          <Button
            size="sm"
            variant="outline"
            className="text-destructive"
            disabled={busy}
            onClick={() => {
              if (confirming) void controlPlan(cycle.id, "stop");
              setConfirming(!confirming);
            }}
          >
            <Square className="mr-1.5 h-3.5 w-3.5" />
            {confirming ? "Yes, stop and close" : "Stop"}
          </Button>
        </div>
      </div>
      {cycle.alert && (
        <p role="alert" className="text-sm text-warning">
          {cycle.alert}
        </p>
      )}
      {planIsOffline(cycle, pc, now) && (
        <p role="alert" className="text-sm text-warning">
          {pc.name} is not answering. The plan goes on when it is back.
        </p>
      )}
      <RoundTime
        plan={plan}
        atOnce={profilesAtOnce(pc)}
        shift={shiftMinutes(cycle.start_time, cycle.end_time)}
      />
      <ol className="flex flex-wrap gap-1.5">
        {steps.map((step, i) => {
          const n = times.get(step.key) ?? 0;
          return (
            <li key={step.key}>
              <StatusChip tone={step.key === current ? "blue" : n ? "green" : "grey"}>
                {i + 1}. {step.name}
                {` · ${aboutTime(plan.steps.get(step.key) ?? 0)}`}
                {n > 0 && ` · ${n}× today`}
              </StatusChip>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/** How long one round of the whole plan takes, and whether a working day holds it. */
function RoundTime({
  plan,
  atOnce,
  shift,
}: {
  plan: ReturnType<typeof planTimes>;
  atOnce: number;
  shift: number;
}) {
  if (!plan.profiles) return null;
  return (
    <>
      <p className="text-xs text-muted-foreground">
        One round of {plan.profiles} profiles takes {aboutTime(plan.round)} with {atOnce} open at
        once, which is what this PC has room for now.
      </p>
      {shift > 0 && plan.round > shift && (
        <p className="text-xs text-amber-700 dark:text-amber-300">
          That is more than the working hours ({aboutTime(shift).replace("about ", "")}). The last
          groups go on the next working day.
        </p>
      )}
    </>
  );
}

function PlanForm({
  pcs,
  now,
  from,
  isLive,
  usual,
  profiles,
  selectedIds,
  onClose,
}: {
  pcs: BridgePc[];
  now: number;
  from: AutoCycle | undefined;
  isLive: boolean;
  usual: UsualTimes;
  profiles: PlanProfile[];
  selectedIds: Set<string>;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const { user, profile } = useAuth();
  const [selectedPcId, setPcId] = useState(isLive ? from?.pc_id : undefined);
  const pcId =
    pcs.find((pc) => pc.id === selectedPcId)?.id ??
    talhaPc(pcs, now)?.id ??
    pcs.find((pc) => pc.id === from?.pc_id)?.id ??
    (pcs.length === 1 ? pcs[0].id : "");
  const [steps, setSteps] = useState<PlanStep[]>(from ? planSteps(from) : []);
  const [repeat, setRepeat] = useState(from?.repeat ?? true);
  const [start, setStart] = useState(from?.start_time.slice(0, 5) ?? PLAN_DEFAULTS.start);
  const [end, setEnd] = useState(from?.end_time.slice(0, 5) ?? PLAN_DEFAULTS.end);
  const [daysOff, setDaysOff] = useState(from?.days_off ?? PLAN_DEFAULTS.daysOff);
  const [busy, setBusy] = useState(false);

  const groups = useMemo(() => {
    const names = profiles.filter((p) => p.is_active && p.group_name).map((p) => p.group_name!);
    return [...new Set(names)].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }, [profiles]);
  const unused = groups.filter((g) => !steps.some((s) => s.group === g));
  const ticked = profiles.filter((p) => p.is_active && selectedIds.has(p.id)).map((p) => p.id);
  const noGroup = profiles.filter(hasNoGroup).length;
  const restUnused = noGroup > 0 && !steps.some((s) => s.rest);
  const pc = pcs.find((p) => p.id === pcId);
  const atOnce = pc ? profilesAtOnce(pc) : 1;
  const plan = planTimes(steps, profiles, atOnce, usual);
  const valid = !!pcId && steps.length > 0 && !!start && start < end && daysOff.length < 7;

  const save = async () => {
    setBusy(true);
    const { error } = await supabase.rpc("save_auto_cycle", {
      p_pc_id: pcId,
      p_steps: steps,
      p_repeat: repeat,
      p_start: start,
      p_end: end,
      p_days_off: daysOff,
      p_user_name: profile?.full_name || user?.email || "Unknown",
    });
    setBusy(false);
    if (error) return void toast.error(error.message);
    toast.success(isLive ? "Plan changed ✓" : "Plan started ✓");
    void qc.invalidateQueries({ queryKey: AUTO_RUN_QUERY_KEY });
    onClose();
  };

  return (
    <div className="space-y-4 rounded-md border bg-background/40 p-3">
      {pcs.length > 1 && (
        <Select value={pcId} onValueChange={setPcId}>
          <SelectTrigger className="h-9 w-60" aria-label="PC of this plan">
            <SelectValue placeholder="Pick the PC" />
          </SelectTrigger>
          <SelectContent>
            {pcs.map((pc) => (
              <SelectItem key={pc.id} value={pc.id}>
                {pc.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      <div className="space-y-2">
        <p className="text-xs font-semibold">Add, in the order they should run</p>
        <div className="flex flex-wrap gap-2">
          {unused.map((group) => (
            <Button
              key={group}
              size="sm"
              variant="outline"
              onClick={() => setSteps((old) => addSteps(old, [groupStep(group)]))}
            >
              <Plus className="mr-1 h-3.5 w-3.5" /> {group}
            </Button>
          ))}
          {unused.length > 1 && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setSteps((old) => addSteps(old, unused.map(groupStep)))}
            >
              Add all groups
            </Button>
          )}
          {restUnused && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => setSteps((old) => addSteps(old, [REST_STEP]))}
            >
              <Plus className="mr-1 h-3.5 w-3.5" /> {REST_STEP.name} ({noGroup})
            </Button>
          )}
          {ticked.length > 0 && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() =>
                setSteps((old) =>
                  addSteps(old, [profilesStep(ticked, `${ticked.length} picked profiles`)]),
                )
              }
            >
              <Plus className="mr-1 h-3.5 w-3.5" /> {ticked.length} ticked profiles
            </Button>
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          For single profiles, tick them in the other tabs first.
        </p>
      </div>
      {steps.length > 0 && (
        <ol className="max-w-md space-y-1">
          {steps.map((step, i) => (
            <li key={step.key} className="flex items-center gap-1 rounded-md border px-2 text-sm">
              <span className="min-w-0 flex-1 truncate">
                {i + 1}. {step.name}
              </span>
              <span className="shrink-0 text-xs text-muted-foreground">
                {aboutTime(plan.steps.get(step.key) ?? 0)}
              </span>
              <Button
                size="icon"
                variant="ghost"
                className="h-8 w-8"
                disabled={i === 0}
                aria-label={`Move ${step.name} up`}
                onClick={() => setSteps((old) => moveStep(old, i, -1))}
              >
                <ArrowUp className="h-3.5 w-3.5" />
              </Button>
              <Button
                size="icon"
                variant="ghost"
                className="h-8 w-8"
                disabled={i === steps.length - 1}
                aria-label={`Move ${step.name} down`}
                onClick={() => setSteps((old) => moveStep(old, i, 1))}
              >
                <ArrowDown className="h-3.5 w-3.5" />
              </Button>
              <Button
                size="icon"
                variant="ghost"
                className="h-8 w-8"
                aria-label={`Remove ${step.name}`}
                onClick={() => setSteps((old) => old.filter((s) => s.key !== step.key))}
              >
                <X className="h-3.5 w-3.5" />
              </Button>
            </li>
          ))}
        </ol>
      )}
      {pc && <RoundTime plan={plan} atOnce={atOnce} shift={shiftMinutes(start, end)} />}
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <Label htmlFor="plan-start">From (Pakistan time)</Label>
          <Input
            id="plan-start"
            type="time"
            value={start}
            onChange={(e) => setStart(e.target.value)}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="plan-end">Until</Label>
          <Input id="plan-end" type="time" value={end} onChange={(e) => setEnd(e.target.value)} />
        </div>
        <fieldset className="space-y-1">
          <legend className="text-sm font-medium">Days off</legend>
          <div className="flex h-9 flex-wrap items-center gap-3">
            {WEEKDAYS.map((day, d) => (
              <label key={day} className="flex cursor-pointer items-center gap-1.5 text-xs">
                <Checkbox
                  checked={daysOff.includes(d)}
                  onCheckedChange={(on) =>
                    setDaysOff((old) =>
                      on === true ? [...old, d].sort() : old.filter((x) => x !== d),
                    )
                  }
                />
                {day}
              </label>
            ))}
          </div>
        </fieldset>
      </div>
      <label className="flex cursor-pointer items-center gap-2 text-sm">
        <Checkbox checked={repeat} onCheckedChange={(on) => setRepeat(on === true)} />
        Repeat in a cycle (off: every group once a day)
      </label>
      <p className="text-xs text-muted-foreground">
        At the end time working profiles finish, and no more are opened. 45 minutes later everything
        is closed.
        {isLive && " A group that is running now finishes first."}
      </p>
      <div className="flex gap-2">
        <Button disabled={busy || !valid} onClick={() => void save()}>
          {busy ? (
            <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
          ) : (
            <PlayCircle className="mr-1.5 h-4 w-4" />
          )}
          {isLive ? "Save the plan" : "Start the plan"}
        </Button>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
