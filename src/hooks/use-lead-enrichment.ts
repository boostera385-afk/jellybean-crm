// Automatic lookup state for Raw Leads (public.lead_enrichments). Updates
// arrive over Realtime (use-realtime-sync.ts invalidates "lead-enrichment");
// a lookup that is running also polls, so the panel never depends on Realtime.
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { lookupReplyMessage, type EnrichmentRow } from "@/lib/lead-enrichment-ui";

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
