import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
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
import { REPLY_REASONS, replyChanges } from "@/lib/cs-reply-review";
import {
  DELIVERY_LABELS,
  EXAMPLE_TABS,
  teachableProblem,
  type ReplyExample,
  type ReplyExampleStatus,
} from "@/lib/cs-reply-examples";

/**
 * "Teach the AI": every fix CS makes to an AI draft teaches the composer
 * automatically. A CS lead can open this list to skip a fix that only fits
 * one lead; nothing else needs a tap.
 */
export function CsReplyExamples() {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<ReplyExampleStatus>("pending");
  const queryClient = useQueryClient();
  const result = useQuery({
    queryKey: ["cs_reply_example_queue", status],
    enabled: open,
    queryFn: async () => {
      const { data, error } = await supabase.rpc("cs_reply_example_queue", {
        p_status: status,
        p_limit: 50,
      });
      if (error) throw error;
      return (data ?? []) as unknown as ReplyExample[];
    },
  });
  const decide = useMutation({
    mutationFn: async ({ id, next }: { id: string; next: ReplyExampleStatus }) => {
      const { data, error } = await supabase.rpc("cs_decide_reply_example", {
        p_review_id: id,
        p_status: next,
      });
      if (error) throw error;
      if (!data) throw new Error("This fix was replaced by a newer approval.");
      return next;
    },
    onSuccess: (next) => {
      toast.success(
        next === "skipped"
          ? "Skipped. The AI won't learn from this fix."
          : "The AI will learn from this fix again.",
      );
      void queryClient.invalidateQueries({ queryKey: ["cs_reply_example_queue"] });
    },
    onError: (error) =>
      toast.error(error instanceof Error ? error.message : "Could not save. Try again."),
  });

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm">
          Teach the AI
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>Teach the AI from CS fixes</DialogTitle>
          <DialogDescription>
            Every reply CS changes before approving teaches the AI automatically, newest first.
            Choose <b>Skip</b> only when a fix fits just that one lead.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap gap-2" role="tablist" aria-label="Fixes">
          {EXAMPLE_TABS.map((tab) => (
            <Button
              key={tab.status}
              type="button"
              size="sm"
              role="tab"
              aria-selected={status === tab.status}
              variant={status === tab.status ? "default" : "outline"}
              onClick={() => setStatus(tab.status)}
            >
              {tab.label}
            </Button>
          ))}
        </div>
        {result.isLoading && (
          <p role="status" className="text-sm">
            Loading fixes…
          </p>
        )}
        {result.isError && (
          <Button type="button" variant="outline" onClick={() => void result.refetch()}>
            Could not load fixes. Retry
          </Button>
        )}
        {result.data?.length === 0 && (
          <p className="text-sm text-muted-foreground">
            {status === "pending"
              ? "No fixes yet. They appear here when CS edits and approves an AI draft."
              : "None skipped."}
          </p>
        )}
        {!!result.data?.length && (
          <ul className="max-h-[60vh] space-y-3 overflow-auto pr-1">
            {result.data.map((example) => (
              <ExampleCard
                key={example.review_id}
                example={example}
                busy={decide.isPending}
                onDecide={(next) => decide.mutate({ id: example.review_id, next })}
              />
            ))}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  );
}

function ExampleCard({
  example,
  busy,
  onDecide,
}: {
  example: ReplyExample;
  busy: boolean;
  onDecide: (next: ReplyExampleStatus) => void;
}) {
  const problem = teachableProblem(example);
  const delivery = DELIVERY_LABELS[example.delivery];
  const changes = replyChanges(example.draft, example.corrected);
  return (
    <li className="space-y-2 rounded-md border border-border p-3 text-xs">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="font-medium">
          {example.service || "Service not set"}
          <span className="ml-2 font-normal text-muted-foreground">
            {new Date(example.approved_at).toLocaleDateString()}
            {example.score !== null && ` · AI draft scored ${example.score}/10`}
          </span>
        </p>
        <p
          className={
            delivery.caution
              ? "text-amber-700 dark:text-amber-400"
              : "text-emerald-700 dark:text-emerald-400"
          }
        >
          {delivery.text}
        </p>
      </div>
      <p className="whitespace-pre-wrap break-words" aria-label="Changes CS made">
        {changes.map((part, index) =>
          part.kind === "removed" ? (
            <del key={index} className="text-muted-foreground">
              {part.text}
            </del>
          ) : part.kind === "added" ? (
            <mark
              key={index}
              className="bg-emerald-200 text-emerald-950 dark:bg-emerald-900 dark:text-emerald-50"
            >
              {part.text}
            </mark>
          ) : (
            <span key={index}>{part.text}</span>
          ),
        )}
      </p>
      {(example.reasons.length > 0 || example.note) && (
        <p className="text-muted-foreground">
          {example.reasons.map((reason) => REPLY_REASONS[reason]).join(", ")}
          {example.note && ` · “${example.note}”`}
        </p>
      )}
      {problem && example.status !== "skipped" && (
        <p className="text-amber-700 dark:text-amber-400">The AI won't use this one. {problem}</p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => onDecide(example.status === "skipped" ? "pending" : "skipped")}
        >
          {example.status === "skipped" ? "Teach again" : "Skip"}
        </Button>
      </div>
    </li>
  );
}
