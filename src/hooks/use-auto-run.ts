import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { AUTO_RUN_QUERY_KEY, isActiveRun } from "@/lib/auto-run";

/** The time now, renewed so "online" and "time left" stay true on screen. */
export function useNow(everyMs = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

/** Connected PCs, unfinished runs with their profiles, and the last finished ones. */
export function useAutoRuns() {
  return useQuery({
    queryKey: [...AUTO_RUN_QUERY_KEY, "overview"],
    queryFn: async () => {
      const [pcs, runs] = await Promise.all([
        supabase.from("bridge_pcs").select("*").is("revoked_at", null).order("name"),
        supabase.from("auto_runs").select("*").order("created_at", { ascending: false }).limit(20),
      ]);
      if (pcs.error) throw pcs.error;
      if (runs.error) throw runs.error;
      const shown = [
        ...runs.data.filter(isActiveRun).reverse(),
        ...runs.data.filter((r) => !isActiveRun(r)).slice(0, 5),
      ];
      if (!shown.length) return { pcs: pcs.data, runs: [] };
      // One request per run: a single answer holds at most 1,000 rows.
      const items = await Promise.all(
        shown.map(async (run) => {
          const { data, error } = await supabase
            .from("auto_run_items")
            .select("*")
            .eq("run_id", run.id)
            .order("position");
          if (error) throw error;
          return data;
        }),
      );
      return { pcs: pcs.data, runs: shown.map((run, i) => ({ ...run, items: items[i] })) };
    },
    refetchInterval: (query) => (query.state.data?.runs.some(isActiveRun) ? 5_000 : 15_000),
  });
}

/** What Auto Run last saw of Nextdoor, by profile id. */
export function useNextdoorStates() {
  return useQuery({
    queryKey: [...AUTO_RUN_QUERY_KEY, "nextdoor"],
    queryFn: async () => {
      const { data, error } = await supabase.from("nextdoor_state").select("*");
      if (error) throw error;
      return new Map(data.map((s) => [s.profile_id, s]));
    },
    refetchInterval: 30_000,
  });
}

export type AutoRunWithItems = NonNullable<ReturnType<typeof useAutoRuns>["data"]>["runs"][number];
export type HelpCommand = "retry" | "continue" | "skip";
export type RunAction = "pause" | "resume" | "stop";

/** The buttons: help one profile, or pause, resume and stop a run. */
export function useAutoRunActions() {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const call = async (work: () => PromiseLike<{ error: { message: string } | null }>) => {
    setBusy(true);
    try {
      const { error } = await work();
      if (error) toast.error(error.message);
      await qc.invalidateQueries({ queryKey: AUTO_RUN_QUERY_KEY });
      return !error;
    } finally {
      setBusy(false);
    }
  };
  return {
    busy,
    help: (itemId: string, command: HelpCommand) =>
      call(() => supabase.rpc("help_auto_run_item", { p_item_id: itemId, p_command: command })),
    control: (runId: string, action: RunAction) =>
      call(() => supabase.rpc("control_auto_run", { p_run_id: runId, p_action: action })),
  };
}
