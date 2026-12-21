// Settings: the admin switch for the automatic lead lookup (cron). Off stops
// new automatic lookups at once; the Look up button on one lead still works.
import { Bot } from "lucide-react";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  useLeadLookupSettings,
  useLeadLookupUsage,
  useSetLeadLookupAuto,
} from "@/hooks/use-lead-enrichment";
import { DEFAULT_MONTHLY_LOOKUPS } from "@/lib/lead-enrichment-ui";
import { formatPKT } from "@/lib/timezone";
import { LeadLookupHealthSummary } from "@/components/lead-lookup-health";

export function LeadLookupSettingsCard() {
  const settings = useLeadLookupSettings();
  const usage = useLeadLookupUsage();
  const setAuto = useSetLeadLookupAuto();
  const on = settings.data?.autoEnabled ?? true;

  return (
    <div className="crm-section-panel">
      <div className="crm-surface-card p-5 space-y-3">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="text-sm font-semibold mb-1 flex items-center gap-1.5">
              <Bot className="h-4 w-4" /> Automatic lookup
            </h3>
            <p className="text-xs text-muted-foreground">
              Looks up a phone number for every Lead = Yes post without one, every 2 minutes. Turn
              it off to stop new lookups (and their cost) at once. Operators can still use Look up
              on a single lead.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Label htmlFor="lead-lookup-auto" className="text-xs">
              {on ? "On" : "Paused"}
            </Label>
            <Switch
              id="lead-lookup-auto"
              checked={on}
              disabled={settings.isLoading || setAuto.isPending}
              onCheckedChange={(checked) => setAuto.mutate(checked)}
            />
          </div>
        </div>
        <div className="grid gap-1 text-[11.5px] text-muted-foreground">
          {usage.data && (
            <span>
              This month: {usage.data.used.toLocaleString()} of{" "}
              {DEFAULT_MONTHLY_LOOKUPS.toLocaleString()} lookups
              {usage.data.lastRunAt ? ` · last run ${formatPKT(usage.data.lastRunAt)}` : ""}
            </span>
          )}
          {settings.data?.updatedAt && (
            <span>
              Last changed {settings.data.updatedByName ? `by ${settings.data.updatedByName} ` : ""}
              on {formatPKT(settings.data.updatedAt)}
            </span>
          )}
          {!on && (
            <span>
              While paused, new leads wait in the queue. When you turn it back on, leads that waited
              more than 48 hours are skipped.
            </span>
          )}
        </div>
        <LeadLookupHealthSummary enabled />
      </div>
    </div>
  );
}
