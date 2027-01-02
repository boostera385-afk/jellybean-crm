// Automatic lookup results for one raw lead, shown in Lead Details above the
// number suggestions. The operator still picks the number and forwards.
import { Bot, Loader2, Search } from "lucide-react";
import { useMemo } from "react";
import { Button } from "@/components/ui/button";
import { RankedPeopleList } from "@/components/ranked-people-list";
import {
  useEnrichLeads,
  useLeadEnrichment,
  useLeadLookupSettings,
  useLeadPhoneVerdicts,
} from "@/hooks/use-lead-enrichment";
import {
  checkErrorText,
  enrichmentBadge,
  enrichmentDetail,
  foundOnlyStrangers,
  lookupAction,
  peopleFoundText,
  rankedCandidates,
  type BadgeTone,
} from "@/lib/lead-enrichment-ui";
import { formatPKT } from "@/lib/timezone";
import { cn } from "@/lib/utils";

const TONE: Record<BadgeTone, string> = {
  muted: "bg-muted text-muted-foreground",
  info: "bg-primary/10 text-primary",
  success: "bg-success/15 text-success",
  warning: "bg-warning/15 text-amber-700 dark:text-amber-300",
  danger: "bg-destructive/10 text-destructive",
};

export function EnrichmentBadge({
  label,
  tone,
  className,
}: {
  label: string;
  tone: BadgeTone;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center whitespace-nowrap rounded px-1 py-0.5 text-[9px] font-medium",
        TONE[tone],
        className,
      )}
    >
      {label}
    </span>
  );
}

/** Marks a lead whose number came from the automatic lookup. */
export function AutoLookupChip({
  match,
  className,
}: {
  match?: string | null;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-0.5 whitespace-nowrap rounded border border-primary/30 bg-primary/10 px-1 py-0.5 text-[9px] font-medium text-primary",
        className,
      )}
      title={
        match
          ? `Number found by the automatic lookup (${match} match)`
          : "Number found by the automatic lookup"
      }
    >
      <Bot className="h-3 w-3" aria-hidden />
      Auto lookup
    </span>
  );
}

export function LeadEnrichmentPanel({
  rawId,
  lead,
  hasPhone,
  onTakePhone,
}: {
  rawId: string;
  lead: {
    name?: string | null;
    neighborhood?: string | null;
    posterCity?: string | null;
    accountArea?: string | null;
  };
  /** The lead already has a saved phone: no lookup is offered. */
  hasPhone: boolean;
  onTakePhone: (formatted: string) => void;
}) {
  const query = useLeadEnrichment(rawId, true);
  const enrich = useEnrichLeads();
  const settings = useLeadLookupSettings();
  const paused = settings.data?.autoEnabled === false;
  const row = query.data ?? null;
  const people = useMemo(() => rankedCandidates(row, lead), [row, lead]);
  const verdicts = useLeadPhoneVerdicts(rawId, people.length > 0).data;

  if (query.isLoading) return null;
  if (!row && hasPhone) return null;

  const badge = enrichmentBadge(row, lead);
  const detail = enrichmentDetail(row);
  const found = peopleFoundText(row);
  const checkError = row?.best_match === "Strong" ? checkErrorText(row.line_check) : null;
  const strangers = row?.status === "completed" && foundOnlyStrangers(row, lead.name);
  const onlyWeak = !strangers && people.length > 0 && people.every((p) => p.label === "Weak");
  const action = lookupAction(row);
  const busy = enrich.isPending || row?.status === "processing";

  return (
    <div className="rounded-md border px-3 py-2 text-[12px]">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">Automatic lookup</span>
        {badge && (
          <EnrichmentBadge label={badge.label} tone={badge.tone} className="text-[10.5px]" />
        )}
        {row?.enriched_at && (
          <span className="text-[11px] text-muted-foreground">{formatPKT(row.enriched_at)}</span>
        )}
        {!hasPhone && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="ml-auto h-6 px-2 text-[11px]"
            disabled={action.disabled || busy}
            onClick={() => enrich.mutate([rawId])}
          >
            {busy ? (
              <Loader2 className="mr-1 h-3 w-3 animate-spin" />
            ) : (
              <Search className="mr-1 h-3 w-3" />
            )}
            {busy ? "Looking up…" : action.label}
          </Button>
        )}
      </div>
      {paused && (!row || row.status === "pending") && (
        <div className="mt-1 text-[11px] text-amber-700 dark:text-amber-300">
          Automatic lookup is paused by an admin. Use {action.label} to search this lead now.
        </div>
      )}
      {!row && !paused && (
        <div className="mt-1 text-[11px] text-muted-foreground">
          Not looked up yet. Leads marked Yes are looked up automatically.
        </div>
      )}
      {found && (
        <div
          className={cn(
            "mt-1 text-[11px]",
            row?.status === "not_found" ? "font-medium text-foreground" : "text-muted-foreground",
          )}
        >
          {found}
        </div>
      )}
      {detail && <div className="mt-1 text-[11px] text-muted-foreground">{detail}</div>}
      {checkError && (
        <div className="mt-1 text-[11px] text-amber-700 dark:text-amber-300">
          Active-line check didn&apos;t run: {checkError}. Use Check line before forwarding.
        </div>
      )}
      {strangers && (
        <div className="mt-1 rounded border border-warning/40 bg-warning/10 px-2 py-1 text-[11px] text-amber-800 dark:text-amber-200">
          Wrong people: nobody found has this lead&apos;s first or last name. The lookup service
          gave a wrong answer. Don&apos;t use these numbers; search by hand.
        </div>
      )}
      {onlyWeak && (
        <div className="mt-1 rounded border border-warning/40 bg-warning/10 px-2 py-1 text-[11px] text-amber-800 dark:text-amber-200">
          Weak matches only: these are probably different people with the same name. Search by hand
          before using any of these numbers.
        </div>
      )}
      {people.length > 0 && (
        <div className="mt-2 space-y-2">
          <RankedPeopleList
            people={people}
            onTakePhone={onTakePhone}
            noPhonesText="No numbers found for this person."
            showContact
            verdicts={verdicts}
          />
          <div className="text-[11px] text-muted-foreground">
            Found by automatic lookup. It can be a different person with the same name. Check the
            line before forwarding.
          </div>
        </div>
      )}
    </div>
  );
}
