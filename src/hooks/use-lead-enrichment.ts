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
  parseLookupHealth,
  smartPickPhones,
  utcMonthStartIso,
  type EnrichmentRow,
  type LookupHealth,
  type PhoneVerdict,
  type SmartPickColumns,
} from "@/lib/lead-enrichment-ui";
import {
  AUTO_ACTIVE_CHECK,
  pickWithChecks,
  type PhoneCheck,
  type PickResult,
} from "@/lib/lookup-pick";
import type { RankedPerson } from "@/lib/people-match";

const SMART_COLUMNS =
  "best_phone, best_match, best_score, best_reasons, line_check, smart_checked_at, ready";
const SOURCE_COLUMNS = "source, people_found, next_attempt_at";
const COLUMNS = `raw_lead_cache_id, status, retry_count, candidates, last_error, enriched_at, updated_at, ${SMART_COLUMNS}, ${SOURCE_COLUMNS}`;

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
> &
  Partial<SmartPickColumns>;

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
        .select(
          "raw_lead_cache_id, status, retry_count, candidates, last_error, best_match, line_check, smart_checked_at, ready, source, people_found",
        )
        .in("raw_lead_cache_id", key);
      if (error) throw error;
      return new Map(
        ((data ?? []) as EnrichmentSummary[]).map((row) => [row.raw_lead_cache_id, row]),
      );
    },
  });
}

/** One active-line check through ipqs-check (cached for 30 days, so repeats are free). */
async function checkActive(digits: string): Promise<PhoneCheck | null> {
  const { data, error } = await supabase.functions.invoke("ipqs-check", {
    body: { phone: digits },
  });
  const b = (data ?? {}) as Record<string, unknown>;
  if (error || b.status !== "checked") return null;
  return {
    digits,
    valid: b.valid !== false,
    active: typeof b.active === "boolean" ? b.active : null,
    active_status: typeof b.active_status === "string" ? b.active_status : null,
    line_type: typeof b.line_type === "string" ? b.line_type : null,
    carrier: typeof b.carrier === "string" ? b.carrier : null,
  };
}

export type SmartLookupPick = {
  person: RankedPerson;
  result: PickResult;
  /** The server made the pick when the results arrived. */
  fromServer: boolean;
};

/**
 * The number Lead Details fills in for a Strong match: wireless first, never a
 * landline, the next number when one is not active. The server usually did the
 * checks already, so this reads them from the cache.
 */
export function useSmartLookupPick(
  rawId: string | null | undefined,
  lead: Parameters<typeof smartPickPhones>[1],
  enabled: boolean,
) {
  const row = useLeadEnrichment(rawId, enabled).data ?? null;
  const pick = enabled ? smartPickPhones(row, lead) : null;
  const digits = pick?.phones.map((p) => p.digits) ?? [];
  return useQuery({
    queryKey: ["lead-smart-pick", rawId, row?.smart_checked_at ?? null, digits],
    enabled: Boolean(pick),
    staleTime: 5 * 60_000,
    queryFn: async (): Promise<SmartLookupPick | null> => {
      if (!pick) return null;
      // CS reached the customer on this number before: nothing to check.
      if (row?.smart_checked_at && row.line_check?.status === "verified" && pick.phones[0]) {
        return {
          person: pick.person,
          result: { phone: pick.phones[0], status: "verified", check: null, skipped: [] },
          fromServer: true,
        };
      }
      // While the automatic active check is off, the first number is used as
      // it is (no IPQualityScore call when the lead opens).
      const result = await pickWithChecks(
        pick.phones,
        AUTO_ACTIVE_CHECK ? checkActive : async () => null,
      );
      // The server ruled every number out: keep its reason.
      const serverStatus = row?.smart_checked_at ? row.line_check?.status : undefined;
      if (!result.phone && serverStatus) {
        const skipped = (row?.line_check?.skipped ?? []).map((formatted) => ({
          digits: formatted.replace(/\D/g, ""),
          formatted,
          kind: null,
        }));
        return {
          person: pick.person,
          result: { ...result, status: serverStatus, skipped },
          fromServer: true,
        };
      }
      return { person: pick.person, result, fromServer: Boolean(row?.smart_checked_at) };
    },
  });
}

/**
 * CS verdicts on the lead's found numbers: "verified" (CS reached the
 * customer on it) or "blocked" (wrong number, undeliverable...). Only the
 * verdict comes back, never the earlier lead.
 */
export function useLeadPhoneVerdicts(rawId: string | null | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ["lead-enrichment", "verdicts", rawId],
    enabled: enabled && Boolean(rawId),
    staleTime: 5 * 60_000,
    queryFn: async (): Promise<Map<string, PhoneVerdict>> => {
      const { data, error } = await supabase.rpc(
        "lead_lookup_phone_verdicts" as never,
        { p_raw_id: rawId } as never,
      );
      if (error) throw error;
      const out = new Map<string, PhoneVerdict>();
      for (const r of (data ?? []) as { digits: string; verdict: string }[]) {
        if (r.verdict === "verified" || r.verdict === "blocked") out.set(r.digits, r.verdict);
      }
      return out;
    },
  });
}

/** Admin health check for the automatic lookup (lead_lookup_health). */
export function useLeadLookupHealth(enabled: boolean) {
  return useQuery({
    queryKey: ["lead-enrichment", "health"],
    enabled,
    staleTime: 60_000,
    refetchInterval: enabled ? 5 * 60_000 : false,
    queryFn: async (): Promise<LookupHealth> => {
      const { data, error } = await supabase.rpc("lead_lookup_health" as never);
      if (error) throw error;
      return parseLookupHealth(data);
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
