// Health of the automatic lookup for admins: a banner on Raw Leads when
// something is wrong, and a small summary on the Settings card.
import { AlertTriangle } from "lucide-react";
import { useLeadLookupHealth } from "@/hooks/use-lead-enrichment";
import { lookupHealthWarnings } from "@/lib/lead-enrichment-ui";

/** Roles that see the health banner (they can act on it). */
export const HEALTH_ROLES = ["admin", "sub_admin"] as const;

export function LeadLookupHealthBanner({ enabled }: { enabled: boolean }) {
  const health = useLeadLookupHealth(enabled);
  if (!enabled || !health.data) return null;
  const warnings = lookupHealthWarnings(health.data, new Date());
  if (!warnings.length) return null;
  return (
    <div
      role="status"
      className="mb-4 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-[12.5px] text-amber-800 dark:text-amber-200"
    >
      <div className="flex items-center gap-1.5 font-medium">
        <AlertTriangle className="h-4 w-4" aria-hidden /> Automatic lookup needs attention
      </div>
      <ul className="mt-1 list-disc space-y-0.5 pl-5">
        {warnings.map((w) => (
          <li key={w}>{w}</li>
        ))}
      </ul>
    </div>
  );
}

export function LeadLookupHealthSummary({ enabled }: { enabled: boolean }) {
  const health = useLeadLookupHealth(enabled);
  const h = health.data;
  if (!enabled || !h) return null;
  const warnings = lookupHealthWarnings(h, new Date());
  return (
    <div className="space-y-1 text-[12px] text-muted-foreground">
      <div>
        Last hour: {h.finishedLastHour} looked up, {h.failedLastHour} failed · Runs now:{" "}
        {h.activeRuns} · Waiting: {h.waiting}
      </div>
      <div>
        Last 24 hours: {h.fromBook24h} answered from the People Book, {h.fromDirectory24h} from
        saved people · {h.activeChecks24h} active-line checks
      </div>
      {warnings.map((w) => (
        <div key={w} className="text-amber-700 dark:text-amber-300">
          {w}
        </div>
      ))}
    </div>
  );
}
