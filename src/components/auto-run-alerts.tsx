// Pops up anywhere in the CRM, with a sound, when Auto Run needs a person.
import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { BellRing, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { AppRole } from "@/hooks/use-auth";
import { useAutoRunActions } from "@/hooks/use-auto-run";
import { supabase } from "@/integrations/supabase/client";
import { AUTO_RUN_QUERY_KEY, planIsOffline, problemOf } from "@/lib/auto-run";

const ROLES: AppRole[] = ["admin", "sub_admin", "scraping", "acc_handler", "maturing"];
const SHOWN = 3;
/** A finished group with failures is news for this long. */
const NEWS_MS = 30 * 60_000;

function playHelpSound() {
  try {
    const ctx = new AudioContext();
    [0, 0.22, 0.44].forEach((start) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = 740;
      gain.gain.setValueAtTime(0.35, ctx.currentTime + start);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + start + 0.18);
      osc.connect(gain).connect(ctx.destination);
      osc.start(ctx.currentTime + start);
      osc.stop(ctx.currentTime + start + 0.2);
    });
    setTimeout(() => void ctx.close(), 1500);
  } catch {
    // The browser allows sound only after the first click on the page.
  }
}

export function HelpButtons({ itemId, command }: { itemId: string; command: string | null }) {
  const { busy, help } = useAutoRunActions();
  if (command) return <p className="text-xs text-muted-foreground">Sent. The PC is on it…</p>;
  return (
    <div className="flex flex-wrap gap-2">
      <Button size="sm" disabled={busy} onClick={() => void help(itemId, "retry")}>
        Try again
      </Button>
      <Button
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={() => void help(itemId, "continue")}
      >
        I fixed it, continue
      </Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void help(itemId, "skip")}>
        Skip
      </Button>
    </div>
  );
}

export function AutoRunAlerts({ role }: { role: AppRole | null }) {
  const navigate = useNavigate();
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const heard = useRef<Set<string>>(new Set());
  const { data } = useQuery({
    queryKey: [...AUTO_RUN_QUERY_KEY, "alerts"],
    enabled: !!role && ROLES.includes(role),
    refetchInterval: 10_000,
    // Also while the CRM is behind another window: that is when the sound matters.
    refetchIntervalInBackground: true,
    queryFn: async () => {
      const since = new Date(Date.now() - NEWS_MS).toISOString();
      const [items, runs, finished, plans, pcs] = await Promise.all([
        supabase
          .from("auto_run_items")
          .select("id, profile_name, problem, command, attempts")
          .eq("state", "needs_help")
          .order("updated_at")
          .limit(20),
        supabase
          .from("auto_runs")
          .select("id, alert")
          .eq("status", "paused")
          .not("alert", "is", null)
          // The others go on by themselves.
          .is("resume_at", null)
          .limit(5),
        supabase
          .from("auto_runs")
          .select("id, label, alert")
          .eq("source", "cycle")
          .eq("status", "completed")
          .not("alert", "is", null)
          .gte("finished_at", since)
          .order("finished_at", { ascending: false })
          .limit(5),
        supabase
          .from("auto_cycles")
          .select("id, pc_id, status, alert, start_time, end_time, days_off")
          .neq("status", "stopped"),
        supabase.from("bridge_pcs").select("id, name, last_seen_at").is("revoked_at", null),
      ]);
      if (items.error) throw items.error;
      if (runs.error) throw runs.error;
      // Plans are extra: when they can't be read, profiles that need help still show.
      const pcOf = new Map((pcs.data ?? []).map((pc) => [pc.id, pc]));
      const planAlerts = (plans.data ?? []).flatMap((plan) => {
        const pc = pcOf.get(plan.pc_id);
        if (!pc) return [];
        if (plan.status === "paused" && plan.alert) {
          const title = `The plan on ${pc.name} is paused`;
          return [{ key: `${plan.id}:${plan.alert}`, title, fix: plan.alert, item: null }];
        }
        if (!planIsOffline(plan, pc, Date.now())) return [];
        return [
          {
            key: `${plan.id}:offline:${pc.last_seen_at}`,
            title: `${pc.name} is offline`,
            fix: "Its plan should be running now. Switch the PC on and check its internet. The plan goes on by itself.",
            item: null,
          },
        ];
      });
      return [
        ...planAlerts,
        ...runs.data.map((run) => ({
          key: `${run.id}:${run.alert}`,
          title: "Auto Run is paused",
          fix: `${run.alert ?? ""} Then press Resume.`,
          item: null,
        })),
        ...items.data.map((item) => ({
          key: `${item.id}:${item.problem}:${item.attempts}`,
          title: `${item.profile_name}: ${problemOf(item.problem)?.title ?? "Needs help"}`,
          fix: problemOf(item.problem)?.fix ?? "",
          item,
        })),
        ...(finished.data ?? []).map((run) => ({
          key: `${run.id}:finished`,
          title: `${run.label ?? "A group"} finished with problems`,
          fix: run.alert ?? "",
          item: null,
        })),
      ];
    },
  });

  useEffect(() => {
    const fresh = (data ?? []).filter((a) => !heard.current.has(a.key));
    if (!fresh.length) return;
    fresh.forEach((a) => heard.current.add(a.key));
    playHelpSound();
  }, [data]);

  const alerts = (data ?? []).filter((a) => !closed.has(a.key));
  if (!alerts.length) return null;
  return (
    <div
      role="alert"
      className="fixed bottom-4 left-4 z-50 w-[min(24rem,calc(100vw-2rem))] space-y-2"
    >
      {alerts.slice(0, SHOWN).map((alert) => (
        <div key={alert.key} className="rounded-lg border border-warning bg-popover p-3 shadow-lg">
          <div className="flex items-start gap-2">
            <BellRing className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
            <div className="min-w-0 flex-1 space-y-2">
              <p className="break-words text-sm font-semibold">{alert.title}</p>
              <p className="text-xs text-muted-foreground">{alert.fix}</p>
              {alert.item && <HelpButtons itemId={alert.item.id} command={alert.item.command} />}
            </div>
            <Button
              size="icon"
              variant="ghost"
              className="h-6 w-6"
              aria-label="Close this message"
              onClick={() => setClosed((old) => new Set(old).add(alert.key))}
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      ))}
      <Button
        size="sm"
        variant="secondary"
        className="w-full"
        onClick={() => void navigate({ to: "/app/browser-profiles", hash: "auto-run" })}
      >
        {alerts.length > SHOWN ? `${alerts.length - SHOWN} more. ` : ""}Open Auto Run
      </Button>
    </div>
  );
}
