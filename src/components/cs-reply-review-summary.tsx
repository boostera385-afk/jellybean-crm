import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { supabase } from "@/integrations/supabase/client";
import {
  REPLY_PARTS,
  REPLY_PART_KEYS,
  partTotals,
  reasonTotals,
  type ReplyReviewSummary,
} from "@/lib/cs-reply-review";

export function CsReplyReviewSummary() {
  const [open, setOpen] = useState(false);
  const [days, setDays] = useState<7 | 30>(7);
  const result = useQuery({
    queryKey: ["cs_reply_review_summary", days],
    enabled: open,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("cs_reply_review_summary", { p_days: days });
      if (error) throw error;
      return (data ?? []) as unknown as ReplyReviewSummary[];
    },
  });
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm">
          Reply quality
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>AI reply quality</DialogTitle>
          <DialogDescription>
            How often CS sent the AI draft as is or changed it, by service. Every change is saved
            automatically to teach the AI. Quo confirms delivery separately; an exact match means
            the delivered text matches the approved reply.
          </DialogDescription>
        </DialogHeader>
        <div className="flex gap-2" aria-label="Review period">
          {([7, 30] as const).map((value) => (
            <Button
              key={value}
              type="button"
              size="sm"
              variant={days === value ? "default" : "outline"}
              aria-pressed={days === value}
              onClick={() => setDays(value)}
            >
              Last {value} days
            </Button>
          ))}
        </div>
        {result.isLoading && (
          <p role="status" className="text-sm">
            Loading reply reviews…
          </p>
        )}
        {result.isError && (
          <Button type="button" variant="outline" onClick={() => void result.refetch()}>
            Could not load reply reviews. Retry
          </Button>
        )}
        {result.data?.length === 0 && (
          <p className="text-sm text-muted-foreground">No AI replies reviewed in this period.</p>
        )}
        {!!result.data?.length && (
          <div className="max-h-[55vh] overflow-auto rounded-md border border-border">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 bg-card">
                <tr>
                  {[
                    "Service",
                    "Reviewed",
                    "As-is",
                    "Edited",
                    "Delivered / exact",
                    "Parts CS changed",
                  ].map((title) => (
                    <th key={title} scope="col" className="whitespace-nowrap p-2">
                      {title}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {result.data.map((row) => (
                  <tr
                    key={JSON.stringify([row.service, row.version])}
                    className="border-t border-border"
                  >
                    <th scope="row" className="p-2 font-medium">
                      {row.service || "Service not set"}
                      <span className="block text-[11px] font-normal text-muted-foreground">
                        {row.version}
                      </span>
                    </th>
                    <td className="p-2 tabular-nums">{row.total}</td>
                    <td className="p-2 tabular-nums">{row.as_is}</td>
                    <td className="p-2 tabular-nums">{row.edited}</td>
                    <td className="p-2 tabular-nums">
                      {row.delivered} / {row.delivered_exact}
                    </td>
                    <td className="min-w-36 p-2 text-muted-foreground">
                      {REPLY_PART_KEYS.filter((part) => row.parts?.[part])
                        .map((part) => `${REPLY_PARTS[part]} (${row.parts?.[part]})`)
                        .join(", ") || "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {!!result.data?.length && <WhereToFix rows={result.data} />}
      </DialogContent>
    </Dialog>
  );
}

function WhereToFix({ rows }: { rows: ReplyReviewSummary[] }) {
  const parts = partTotals(rows);
  // Rows saved before automatic tracking only have the reasons CS picked.
  const reasons = reasonTotals(rows);
  if (!parts.length && !reasons.length) return null;
  return (
    <section aria-labelledby="cs-reply-where-to-fix" className="space-y-1">
      <h3 id="cs-reply-where-to-fix" className="text-sm font-medium">
        Where to fix
      </h3>
      <p className="text-xs text-muted-foreground">
        The part CS changes most often points at the part of the AI to improve first.
      </p>
      <ul className="space-y-0.5 text-xs">
        {parts.map((item) => (
          <li key={item.part}>
            <span className="font-medium">{item.label}</span> ({item.count}):{" "}
            <span className="text-muted-foreground">{item.stage}</span>
          </li>
        ))}
        {reasons.map((item) => (
          <li key={item.reason}>
            <span className="font-medium">{item.label}</span> ({item.count}, earlier reviews):{" "}
            <span className="text-muted-foreground">{item.stage}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
