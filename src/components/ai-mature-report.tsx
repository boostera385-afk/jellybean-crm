// Reports: AI mature vs team. CS results of the leads the bot forwarded on its
// own, next to the team's forwards in the same period, the team's forwards of
// Strong looked-up numbers (the fair match), and what happened to the leads
// the bot left for the team.
import { useQuery } from "@tanstack/react-query";
import { Sparkles } from "lucide-react";
import { AiMatureTestReport } from "@/components/ai-mature-test";
import { supabase } from "@/integrations/supabase/client";
import {
  type AiMatureDay,
  type AiMatureOutcomes,
  LEFT_REASON_LABEL,
  parseAiMatureComparison,
  parseAiMatureDaily,
  rateText,
  sortedCounts,
  TEAM_RESULT_LABEL,
} from "@/lib/ai-mature-ui";
import { STATUS_LABEL } from "@/lib/lead-statuses";
import { formatPKT } from "@/lib/timezone";

const ROWS: { key: keyof Omit<AiMatureOutcomes, "byStatus" | "forwarded">; label: string }[] = [
  { key: "reached", label: "Reached the customer" },
  { key: "interested", label: "Interested / converted" },
  { key: "badNumber", label: "Wrong number / undeliverable / wrong person" },
  { key: "wrongLead", label: "Wrong lead / service provider" },
];

const DAY_COLUMNS: { key: keyof Omit<AiMatureDay, "day">; label: string }[] = [
  { key: "strong", label: "Strong found" },
  { key: "sent", label: "Sent by the bot" },
  { key: "leftForTeam", label: "Left for team" },
  { key: "reached", label: "Reached" },
  { key: "interested", label: "Interested" },
  { key: "badNumber", label: "Bad number" },
];

export function AiMatureReportSection({
  range,
}: {
  range: { from: string | null; to: string | null };
}) {
  const query = useQuery({
    queryKey: ["report-ai-mature", range.from, range.to],
    staleTime: 60_000,
    retry: false,
    queryFn: async () => {
      const { data, error } = await supabase.rpc(
        "report_ai_mature_comparison" as never,
        { p_from: range.from, p_to: range.to } as never,
      );
      if (error) throw error;
      return parseAiMatureComparison(data);
    },
  });
  const daily = useQuery({
    queryKey: ["report-ai-mature-daily", range.from, range.to],
    staleTime: 60_000,
    retry: false,
    queryFn: async () => {
      const { data, error } = await supabase.rpc(
        "report_ai_mature_daily" as never,
        { p_from: range.from, p_to: range.to } as never,
      );
      if (error) throw error;
      return parseAiMatureDaily(data);
    },
  });
  const r = query.data;
  const columns = r
    ? [
        { label: r.botName ?? "AI mature", data: r.bot },
        { label: "Team, Strong lookups", data: r.teamStrong },
        { label: "Team, all forwards", data: r.team },
        { label: "Left for team, then forwarded", data: r.leftForTeam.outcomes },
        ...(r.backlog.forwarded > 0
          ? [{ label: "Old leads sent by the bot (not in the trial)", data: r.backlog }]
          : []),
      ]
    : [];
  const statuses = r
    ? [...new Set(columns.flatMap((c) => Object.keys(c.data.byStatus)))].sort(
        (a, b) =>
          columns.reduce((n, c) => n + (c.data.byStatus[b] ?? 0), 0) -
          columns.reduce((n, c) => n + (c.data.byStatus[a] ?? 0), 0),
      )
    : [];

  return (
    <div className="crm-section-panel">
      <div className="mb-3">
        <h2 className="crm-section-title inline-flex items-center gap-1.5">
          <Sparkles className="h-4 w-4 text-primary" aria-hidden />
          AI mature vs team
        </h2>
        <p className="crm-card-label mt-0.5">
          CS results of leads the bot forwarded by itself, next to the team's forwards in the same
          period{r?.from && !range.from ? ` (since the trial started, ${formatPKT(r.from)})` : ""}
        </p>
      </div>

      <div className="mb-4">
        <AiMatureTestReport />
      </div>

      {query.error ? (
        <div className="text-xs text-muted-foreground">Could not load the AI mature report.</div>
      ) : !r ? (
        <div className="text-xs text-muted-foreground">Loading…</div>
      ) : (
        <div className="space-y-4">
          <div className="crm-surface-card overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-muted/20 text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 text-left font-medium">Result</th>
                  {columns.map((c) => (
                    <th key={c.label} className="px-3 py-2 text-right font-medium">
                      {c.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <tr className="border-t border-border">
                  <td className="px-3 py-1.5">Forwarded</td>
                  {columns.map((c) => (
                    <td key={c.label} className="px-3 py-1.5 text-right tabular-nums">
                      {c.data.forwarded.toLocaleString()}
                    </td>
                  ))}
                </tr>
                {ROWS.map((row) => (
                  <tr key={row.key} className="border-t border-border">
                    <td className="px-3 py-1.5">{row.label}</td>
                    {columns.map((c) => (
                      <td key={c.label} className="px-3 py-1.5 text-right tabular-nums">
                        {rateText(c.data[row.key], c.data.forwarded)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {daily.error && (
            <div className="text-xs text-muted-foreground">
              Could not load the day by day table.
            </div>
          )}
          {(daily.data?.length ?? 0) > 0 && (
            <div className="crm-surface-card overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-muted/20 text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium">Day (Pakistan time)</th>
                    {DAY_COLUMNS.map((c) => (
                      <th key={c.key} className="px-3 py-2 text-right font-medium">
                        {c.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {daily.data?.map((d) => (
                    <tr key={d.day} className="border-t border-border">
                      <td className="px-3 py-1.5">{d.day}</td>
                      {DAY_COLUMNS.map((c) => (
                        <td key={c.key} className="px-3 py-1.5 text-right tabular-nums">
                          {d[c.key].toLocaleString()}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="grid gap-4 md:grid-cols-2">
            <div className="crm-surface-card overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-muted/20 text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium">
                      Left for the team ({r.leftForTeam.total.toLocaleString()}), why
                    </th>
                    <th className="px-3 py-2 text-right font-medium">Leads</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedCounts(r.leftForTeam.byReason).map(([k, n]) => (
                    <tr key={k} className="border-t border-border">
                      <td className="px-3 py-1.5">
                        {LEFT_REASON_LABEL[k] ?? k.replace(/_/g, " ")}
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums">{n.toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="crm-surface-card overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-muted/20 text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium">What the team did with them</th>
                    <th className="px-3 py-2 text-right font-medium">Leads</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedCounts(r.leftForTeam.teamResult).map(([k, n]) => (
                    <tr key={k} className="border-t border-border">
                      <td className="px-3 py-1.5">
                        {TEAM_RESULT_LABEL[k] ?? k.replace(/_/g, " ")}
                      </td>
                      <td className="px-3 py-1.5 text-right tabular-nums">{n.toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {statuses.length > 0 && (
            <div className="crm-surface-card overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-muted/20 text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium">CS status</th>
                    {columns.map((c) => (
                      <th key={c.label} className="px-3 py-2 text-right font-medium">
                        {c.label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {statuses.map((s) => (
                    <tr key={s} className="border-t border-border">
                      <td className="px-3 py-1.5">{STATUS_LABEL[s] ?? s}</td>
                      {columns.map((c) => (
                        <td key={c.label} className="px-3 py-1.5 text-right tabular-nums">
                          {(c.data.byStatus[s] ?? 0).toLocaleString()}
                        </td>
                      ))}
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
