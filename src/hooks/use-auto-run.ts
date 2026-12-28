import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { AUTO_RUN_QUERY_KEY, isActiveRun, pcStatus, usualTimes } from "@/lib/auto-run";
import { BRIDGE_OBJECT, readBridgeArchive } from "@/lib/bridge-archive";
import { EXTENSION_BUCKET } from "@/lib/extension-settings";
import {
  accountKey,
  NOT_REPORTING_AFTER_DAYS,
  type LastRunPc,
  type PcFiles,
} from "@/lib/extension-heartbeat";

export function useBridgeDownload(enabled = true) {
  return useQuery({
    queryKey: ["bridge_download"],
    queryFn: async () => {
      const { data: blob, error } = await supabase.storage
        .from(EXTENSION_BUCKET)
        .download(BRIDGE_OBJECT);
      if (error || !blob) throw new Error("The Bridge download could not be loaded.");
      const { version } = await readBridgeArchive(await blob.arrayBuffer());
      return { blob, version };
    },
    enabled,
    staleTime: 60_000,
    refetchInterval: 60_000,
    retry: 1,
  });
}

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

/** The plan of each PC, or its last stopped one, with the runs of the last day. */
export function useAutoCycles() {
  return useQuery({
    queryKey: [...AUTO_RUN_QUERY_KEY, "cycles"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("auto_cycles")
        .select("*")
        .order("updated_at", { ascending: false })
        .limit(20);
      if (error) throw error;
      const live = data.filter((c) => c.status !== "stopped");
      if (!live.length) return { cycles: data, runs: [] };
      const since = new Date(Date.now() - 86_400_000).toISOString();
      const runs = await supabase
        .from("auto_runs")
        .select("cycle_id, step_key, created_at, status")
        .in(
          "cycle_id",
          live.map((c) => c.id),
        )
        .gte("created_at", since)
        .order("created_at");
      if (runs.error) throw runs.error;
      return { cycles: data, runs: runs.data };
    },
    refetchInterval: 15_000,
  });
}

/** What a round of each profile usually takes, from the finished ones. */
export function useUsualTimes() {
  const { data } = useQuery({
    queryKey: [...AUTO_RUN_QUERY_KEY, "usual-times"],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("auto_run_items")
        .select("profile_id, started_at, finished_at")
        .eq("state", "done")
        .not("started_at", "is", null)
        .order("finished_at", { ascending: false })
        .limit(1000);
      if (error) throw error;
      return data;
    },
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
  });
  return useMemo(() => usualTimes(data ?? []), [data]);
}

/** What Auto Run did on each of the last 7 days. */
export function useAutoRunDays() {
  return useQuery({
    queryKey: [...AUTO_RUN_QUERY_KEY, "days"],
    queryFn: async () => {
      const { data, error } = await supabase.rpc("auto_run_days", { p_days: 7 });
      if (error) throw error;
      return data;
    },
    refetchInterval: 60_000,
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

/** Each PC's JellyJar versions, and the PC where Auto Run last opened a profile. */
export function useProfilePcs() {
  return useQuery({
    queryKey: [...AUTO_RUN_QUERY_KEY, "profile-pcs"],
    queryFn: async () => {
      const since = new Date(Date.now() - NOT_REPORTING_AFTER_DAYS * 86_400_000).toISOString();
      const [pcs, items] = await Promise.all([
        supabase.from("bridge_pcs").select("id, name, status").is("revoked_at", null),
        supabase
          .from("auto_run_items")
          .select("profile_name, started_at, run_id")
          .gte("started_at", since)
          .order("started_at", { ascending: false })
          .limit(1000),
      ]);
      if (pcs.error) throw pcs.error;
      if (items.error) throw items.error;
      const runIds = [...new Set(items.data.map((i) => i.run_id))];
      const runs = await supabase.from("auto_runs").select("id, pc_id").in("id", runIds);
      if (runs.error) throw runs.error;
      const pcOfRun = new Map(runs.data.map((r) => [r.id, r.pc_id]));
      const lastRun = new Map<string, LastRunPc>();
      for (const item of items.data) {
        const key = accountKey(item.profile_name);
        const pcId = pcOfRun.get(item.run_id);
        if (!item.started_at || !pcId || lastRun.has(key)) continue;
        lastRun.set(key, { pcId, startedAt: item.started_at });
      }
      const files: PcFiles[] = pcs.data.map((pc) => ({
        id: pc.id,
        name: pc.name,
        versions: pcStatus(pc).jellyjar ?? [],
      }));
      return { lastRun, files };
    },
    staleTime: 30_000,
    refetchInterval: 60_000,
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
    controlPlan: (cycleId: string, action: RunAction) =>
      call(() => supabase.rpc("control_auto_cycle", { p_cycle_id: cycleId, p_action: action })),
    control: (runId: string, action: RunAction) =>
      call(() => supabase.rpc("control_auto_run", { p_run_id: runId, p_action: action })),
  };
}
