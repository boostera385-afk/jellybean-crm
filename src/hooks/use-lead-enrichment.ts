// Automatic lookup state for Raw Leads (public.lead_enrichments). Updates
// arrive over Realtime (use-realtime-sync.ts invalidates "lead-enrichment");
// a lookup that is running also polls, so the panel never depends on Realtime.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import {
  LOOKUP_SETTINGS_KEY,
  lookupAutoEnabled,
  lookupReplyMessage,
  lookupSwitchMessage,
  utcMonthStartIso,
  type EnrichmentRow,
} from "@/lib/lead-enrichment-ui";

const COLUMNS =
  "raw_lead_cache_id, status, retry_count, candidates, last_error, enriched_at, updated_at";

/** The queue row for one lead, or null when the lead was never queued. */
export function useLeadEnrichment(rawId: string | null | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ["lead-enrichment", "one", rawId],
    enabled: enabled && Boolean(rawId),
    staleTime: 30_000,
    refetchInterval: (query) => {
      const status = (query.state.data as EnrichmentRow | null | undefined)?.status;
      return status === "processing" ? 15_000 : false;
    },
    queryFn: async (): Promise<EnrichmentRow | null> => {
      const { data, error } = await supabase
        .from("lead_enrichments")
        .select(COLUMNS)
        .eq("raw_lead_cache_id", rawId as string)
        .maybeSingle();
      if (error) throw error;
      return (data as EnrichmentRow | null) ?? null;
    },
  });
}

export type EnrichmentSummary = Pick<
  EnrichmentRow,
  "raw_lead_cache_id" | "status" | "retry_count" | "candidates" | "last_error"
>;

/** Status of the visible leads in one query, keyed by raw lead id. */
export function useLeadEnrichmentStatuses(ids: string[], enabled: boolean) {
  const key = [...ids].sort();
  return useQuery({
    queryKey: ["lead-enrichment", "many", key],
    enabled: enabled && key.length > 0,
    staleTime: 30_000,
    queryFn: async (): Promise<Map<string, EnrichmentSummary>> => {
      const { data, error } = await supabase
        .from("lead_enrichments")
        .select("raw_lead_cache_id, status, retry_count, candidates, last_error")
        .in("raw_lead_cache_id", key);
      if (error) throw error;
      return new Map(
        ((data ?? []) as EnrichmentSummary[]).map((row) => [row.raw_lead_cache_id, row]),
      );
    },
  });
}

/** Starts a lookup now (Look up / Retry) through the batch-enricher function. */
export function useEnrichLeads() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (leadIds: string[]) => {
      const { data, error } = await supabase.functions.invoke("batch-enricher", {
        body: { leadIds },
      });
      // A non-2xx reply still carries a JSON body worth showing.
      let body: unknown = data;
      if (error) {
        const context = (error as { context?: Response }).context;
        try {
          body = context ? await context.json() : null;
        } catch {
          body = null;
        }
      }
      return lookupReplyMessage(!error, body);
    },
    onSuccess: (message) => {
      if (message.tone === "success") toast.success(message.text);
      else if (message.tone === "info") toast.info(message.text);
      else toast.error(message.text);
      qc.invalidateQueries({ queryKey: ["lead-enrichment"] });
    },
    onError: () => toast.error("Could not start the lookup."),
  });
}

export type LookupSettings = {
  autoEnabled: boolean;
  updatedAt: string | null;
  updatedByName: string | null;
};

/** The admin switch (shared_state). Realtime invalidates ["lead-lookup-settings"]. */
export function useLeadLookupSettings(enabled = true) {
  return useQuery({
    queryKey: ["lead-lookup-settings"],
    enabled,
    staleTime: 60_000,
    queryFn: async (): Promise<LookupSettings> => {
      const { data, error } = await supabase
        .from("shared_state")
        .select("value, updated_at, updated_by")
        .eq("key", LOOKUP_SETTINGS_KEY)
        .maybeSingle();
      if (error) throw error;
      let updatedByName: string | null = null;
      if (data?.updated_by) {
        const profile = await supabase
          .from("profiles")
          .select("full_name")
          .eq("user_id", data.updated_by)
          .maybeSingle();
        updatedByName = profile.data?.full_name ?? null;
      }
      return {
        autoEnabled: lookupAutoEnabled(data?.value),
        updatedAt: data?.updated_at ?? null,
        updatedByName,
      };
    },
  });
}

/** This month's lookups (UTC month, as batch-enricher counts them) and the last run. */
export function useLeadLookupUsage(enabled = true) {
  return useQuery({
    queryKey: ["lead-enrichment", "usage"],
    enabled,
    staleTime: 60_000,
    queryFn: async () => {
      const since = utcMonthStartIso(new Date());
      const [used, last] = await Promise.all([
        supabase
          .from("lead_enrichments")
          .select("raw_lead_cache_id", { count: "exact", head: true })
          .gte("claimed_at", since),
        supabase
          .from("lead_enrichments")
          .select("claimed_at")
          .not("claimed_at", "is", null)
          .order("claimed_at", { ascending: false })
          .limit(1)
          .maybeSingle(),
      ]);
      if (used.error) throw used.error;
      if (last.error) throw last.error;
      return { used: used.count ?? 0, lastRunAt: last.data?.claimed_at ?? null };
    },
  });
}

/** Admin / sub-admin: turn automatic lookup on or off. */
export function useSetLeadLookupAuto() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (enabled: boolean) => {
      const { data, error } = await supabase.rpc("set_lead_enrichment_auto", {
        p_enabled: enabled,
      });
      if (error) throw error;
      const reply = (data ?? {}) as { autoEnabled?: boolean; staleSkipped?: number };
      return { enabled: reply.autoEnabled ?? enabled, staleSkipped: reply.staleSkipped ?? 0 };
    },
    onSuccess: ({ enabled, staleSkipped }) => {
      toast.success(lookupSwitchMessage(enabled, staleSkipped));
      void qc.invalidateQueries({ queryKey: ["lead-lookup-settings"] });
      void qc.invalidateQueries({ queryKey: ["lead-enrichment"] });
    },
    onError: (error: Error) => toast.error(error.message || "Could not change automatic lookup."),
  });
}
