// Reports: how the automatic lookup is doing, and whether numbers it found
// convert as well as numbers found by hand (CS outcome by number source).
import { useQuery } from "@tanstack/react-query";
import { Bot } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { parseLeadLookupReport, shareText, strengthSummary } from "@/lib/lead-enrichment-ui";
import { STATUS_LABEL } from "@/lib/lead-statuses";

function Tile({ label, value, caption }: { label: string; value: string; caption?: string }) {
  return (
    <div className="crm-surface-card p-4">
      <div className="crm-card-label">{label}</div>
      <div className="mt-1 text-xl font-semibold tabular-nums">{value}</div>
      {caption && <div className="mt-0.5 text-[11px] text-muted-foreground">{caption}</div>}
    </div>
  );
}

export function LeadLookupReportSection({
  range,
}: {
  range: { from: string | null; to: string | null };
}) {
  const query = useQuery({
    queryKey: ["report-lead-lookup", range.from, range.to],
    staleTime: 60_000,
    retry: false,
    queryFn: async () => {
      const { data, error } = await supabase.rpc(
        "report_lead_lookup" as never,
        { p_from: range.from, p_to: range.to } as never,
      );
      if (error) throw error;
      return parseLeadLookupReport(data);
    },
  });

  const report = query.data;
  const forwardedTotal = report ? report.forwarded.autoLookup + report.forwarded.other : 0;
  const strengths = report ? strengthSummary(report.byStrength) : [];
  const statuses = report
    ? [
        ...new Set([
          ...Object.keys(report.outcomes.autoLookup),
          ...Object.keys(report.outcomes.other),
        ]),
      ].sort(
        (a, b) =>
          (report.outcomes.autoLookup[b] ?? 0) +
          (report.outcomes.other[b] ?? 0) -
          ((report.outcomes.autoLookup[a] ?? 0) + (report.outcomes.other[a] ?? 0)),
      )
    : [];

  return (
    <div className="crm-section-panel">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h2 className="crm-section-title inline-flex items-center gap-1.5">
            <Bot className="h-4 w-4 text-primary" aria-hidden />
            Automatic lookup
          </h2>
          <p className="crm-card-label mt-0.5">
            Lookups started in range, and leads forwarded in range by where the number came from
          </p>
        </div>
      </div>

      {query.error ? (
        <div className="text-xs text-muted-foreground">Could not load the lookup report.</div>
      ) : !report ? (
        <div className="text-xs text-muted-foreground">Loading…</div>
      ) : (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            <Tile label="Looked up" value={report.lookups.total.toLocaleString()} />
            <Tile
              label="People found"
              value={shareText(report.lookups.found, report.lookups.total)}
            />
            <Tile
              label="No match"
              value={shareText(report.lookups.noMatch, report.lookups.total)}
            />
            <Tile
              label="Failed / waiting"
              value={`${report.lookups.failed.toLocaleString()} / ${report.lookups.waiting.toLocaleString()}`}
              caption="Failed lookups are tried 3 times, 10 to 60 minutes apart"
            />
            <Tile
              label="Forwarded with a looked-up number"
              value={shareText(report.forwarded.autoLookup, forwardedTotal)}
              caption={`of ${forwardedTotal.toLocaleString()} forwarded`}
            />
            <Tile
              label="Answered at no cost"
              value={shareText(report.fromBook + report.fromDirectory, report.lookups.total)}
              caption={`${report.fromBook} repeat searches, ${report.fromDirectory} from saved people`}
            />
          </div>

          {strengths.length > 0 && (
            <div className="crm-surface-card overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-muted/20 text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium">Looked-up number by match</th>
                    <th className="px-3 py-2 text-right font-medium">Forwarded</th>
                    <th className="px-3 py-2 text-right font-medium">Good result</th>
                    <th className="px-3 py-2 text-right font-medium">Bad number</th>
                  </tr>
                </thead>
                <tbody>
                  {strengths.map((s) => (
                    <tr key={s.label} className="border-t border-border">
                      <td className="px-3 py-1.5">{s.label}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums">
                        {s.total.toLocaleString()}
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums">
                        {shareText(s.good, s.total)}
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums">
                        {shareText(s.bad, s.total)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {statuses.length > 0 && (
            <div className="crm-surface-card overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-muted/20 text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium">CS outcome</th>
                    <th className="px-3 py-2 text-right font-medium">Automatic lookup</th>
                    <th className="px-3 py-2 text-right font-medium">Found by hand / other</th>
                  </tr>
                </thead>
                <tbody>
                  {statuses.map((status) => (
                    <tr key={status} className="border-t border-border">
                      <td className="px-3 py-1.5">{STATUS_LABEL[status] ?? status}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums">
                        {shareText(
                          report.outcomes.autoLookup[status] ?? 0,
                          report.forwarded.autoLookup,
                        )}
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums">
                        {shareText(report.outcomes.other[status] ?? 0, report.forwarded.other)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {report.byUser.length > 0 && (
            <div className="crm-surface-card overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-muted/20 text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium">Forwarded by</th>
                    <th className="px-3 py-2 text-right font-medium">Looked-up number</th>
                    <th className="px-3 py-2 text-right font-medium">Other number</th>
                  </tr>
                </thead>
                <tbody>
                  {report.byUser.map((u) => (
                    <tr key={u.userId} className="border-t border-border">
                      <td className="px-3 py-1.5">{u.name}</td>
                      <td className="px-3 py-1.5 text-right tabular-nums">
                        {u.autoLookup.toLocaleString()}
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums">
                        {u.other.toLocaleString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
