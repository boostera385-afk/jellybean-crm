import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { Check, Copy, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { confirmDiscardUnsaved } from "@/components/confirm-dialog-store";
import { supabase } from "@/integrations/supabase/client";
import { approveCsReply } from "@/lib/cs-reply-review.functions";
import { rephraseLeadTemplateWithAi } from "@/lib/raw-leads-ai.functions";
import { friendlyError } from "@/lib/error-messages";
import { greetingNameMismatch } from "@/lib/compose-greeting";
import { syncLeadToGoogleSheet } from "@/lib/google-sheets-sync";
import {
  REPLY_LIMIT,
  REPLY_PARTS,
  REPLY_REASONS,
  changeCounts,
  replyChanges,
  replyTextMatches,
  reviewLabel,
  type ReplyChange,
  type ReplyHistory,
  type ReplyReviewState,
} from "@/lib/cs-reply-review";

async function readReview(leadId: string) {
  const { data, error } = await supabase.rpc("cs_reply_review_state", { p_lead_id: leadId });
  if (error || !data) throw new Error("Could not load the reply review.");
  return data as unknown as ReplyReviewState;
}

function sameDraft(a: ReplyReviewState, b: ReplyReviewState) {
  return a.runId === b.runId && a.lastReviewId === b.lastReviewId && a.text === b.text;
}

// One look for "your edit", used in the box, the legend and the change list.
// Colour plus an underline, so the edit still shows for colour-blind users,
// and strong enough to read on the dark theme. The box keeps text transparent
// because the real text is the textarea drawn on top of it.
const addedMark =
  "rounded-sm bg-emerald-200 underline decoration-emerald-700 decoration-2 underline-offset-[3px] box-decoration-clone dark:bg-emerald-500/40 dark:decoration-emerald-300";
const removedMark =
  "rounded-sm bg-rose-100 text-rose-800 line-through decoration-rose-600 box-decoration-clone dark:bg-rose-500/25 dark:text-rose-200 dark:decoration-rose-300";

const editorLayout =
  "h-40 w-full overflow-y-scroll whitespace-pre-wrap break-words border border-transparent px-3 py-2 text-sm leading-6";

export function CsReplyEditor({
  leadId,
  customerName,
  canGenerate,
  templates,
  onDirtyChange,
}: {
  leadId: string;
  customerName: string | null;
  canGenerate: boolean;
  templates: { id: string; label: string; text: string }[];
  onDirtyChange: (dirty: boolean) => void;
}) {
  const id = useId();
  const qc = useQueryClient();
  const approve = useServerFn(approveCsReply);
  const rephrase = useServerFn(rephraseLeadTemplateWithAi);
  const query = useQuery({
    queryKey: ["cs_reply_review", leadId],
    queryFn: () => readReview(leadId),
    refetchInterval: 30_000,
  });
  // start: the text the edit began from (the saved reply, or a template CS
  // picked), so edits show even on a lead with no AI draft.
  const [edit, setEdit] = useState<{
    base: ReplyReviewState;
    text: string;
    start: string;
  } | null>(null);
  const [operation, setOperation] = useState<"approve" | "generate" | "copy" | null>(null);
  const [error, setError] = useState("");
  const [showHistory, setShowHistory] = useState(false);
  const [showChanges, setShowChanges] = useState(false);
  const request = useRef<{ payload: string; id: string } | null>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);

  const state = query.data;
  const base = edit?.base ?? state;
  const text = edit?.text ?? state?.text ?? "";
  // One box: CS edits the AI draft and approves it. The server records the
  // draft, the final text and what changed, so nobody scores drafts by hand.
  const original = base?.original ?? null;
  const dirty = !!edit;
  const conflict = !!(edit && state && !sameDraft(edit.base, state));
  const canApprove = !!state && !conflict && text.length <= REPLY_LIMIT && !!text.trim();
  const current = !dirty ? state?.history.find((row) => row.id === state.approvedId) : undefined;
  // Highlights compare with the AI draft. With no AI draft they compare with
  // the saved reply or the template, for display only: the approval still
  // goes in as manual, so it never teaches the AI.
  const start = edit?.start ?? state?.text ?? "";
  const compareWith = original ?? (start.trim() ? start : text);
  const changes = useMemo(() => replyChanges(compareWith, text), [compareWith, text]);
  const counts = useMemo(() => changeCounts(changes), [changes]);
  const edited = counts.added > 0 || counts.removed > 0;
  const greeted = greetingNameMismatch(text, customerName);

  useEffect(() => {
    onDirtyChange(dirty || operation === "approve" || operation === "generate");
  }, [dirty, onDirtyChange, operation]);

  useEffect(() => {
    if (mirror.current && editor.current) mirror.current.scrollTop = editor.current.scrollTop;
  }, [text]);

  function resetEditor() {
    setEdit(null);
    setError("");
    request.current = null;
  }

  function updateText(next: string, from?: string) {
    if (!base) return;
    setError("");
    setEdit((prev) => ({ base, text: next, start: from ?? prev?.start ?? base.text }));
  }

  async function refreshStoredReply({ mirrorToSheet = false } = {}) {
    await query.refetch();
    void qc.invalidateQueries({ queryKey: ["cs_leads"] });
    void qc.invalidateQueries({ queryKey: ["cs_reply_review_summary"] });
    if (!mirrorToSheet) return;
    const { data: lead } = await supabase
      .from("qualified_leads")
      .select("*")
      .eq("id", leadId)
      .maybeSingle();
    if (lead) void syncLeadToGoogleSheet("UPDATE", lead);
  }

  async function generate() {
    if (!state || operation) return;
    if (!(await confirmDiscardUnsaved(dirty))) return;
    setOperation("generate");
    setError("");
    try {
      const result = await rephrase({ data: { leadId, updatedAt: state.updatedAt } });
      if (!result.saved) {
        setError("This lead changed while drafting. Refresh the reply before trying again.");
        await query.refetch();
        return;
      }
      await refreshStoredReply({ mirrorToSheet: true });
      resetEditor();
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setOperation(null);
    }
  }

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      toast.success("Reply copied. Send it in Quo, then link the message here.");
    } catch {
      toast.error(
        "Clipboard unavailable. The approval is saved; select and copy the approved text.",
      );
      editor.current?.focus();
      editor.current?.select();
    }
  }

  async function submit() {
    if (!state || !canApprove || operation) return;
    const value = text.trim();
    const input = {
      leadId,
      runId: state.runId,
      lastReviewId: state.lastReviewId,
      updatedAt: state.updatedAt,
      manual: original === null,
      text: value,
    };
    const payload = JSON.stringify(input);
    if (request.current?.payload !== payload)
      request.current = { payload, id: crypto.randomUUID() };
    const requestId = request.current.id;
    setOperation("approve");
    setError("");
    try {
      const result = await approve({ data: { ...input, requestId } });
      if (!result.saved) {
        setError("Another change was saved first. Your edits are still here.");
        await query.refetch();
        return;
      }
      await copy(value);
      await refreshStoredReply({ mirrorToSheet: true });
      resetEditor();
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setOperation(null);
    }
  }

  async function copyApproved() {
    if (!current || operation) return;
    setOperation("copy");
    setError("");
    try {
      const fresh = await query.refetch({ throwOnError: true });
      if (fresh.data?.approvedId !== current.id) {
        setError("The approved reply changed. Review the latest version before copying.");
        return;
      }
      await copy(fresh.data.text);
    } catch (err) {
      setError(friendlyError(err));
    } finally {
      setOperation(null);
    }
  }

  if (!state) {
    return (
      <div className="rounded-lg border border-border p-3 text-sm" aria-live="polite">
        {query.isError ? (
          <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()}>
            Retry loading reply
          </Button>
        ) : (
          "Loading reply…"
        )}
      </div>
    );
  }

  return (
    <section className="space-y-2" aria-labelledby={`${id}-heading`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <Label id={`${id}-heading`} htmlFor={`${id}-text`}>
            Customer reply
          </Label>
          <p id={`${id}-help`} className="text-xs text-muted-foreground">
            {original === null ? (
              start.trim() ? (
                <>
                  No AI draft yet ·{" "}
                  <span aria-hidden="true" className={`${addedMark} px-1 text-foreground`}>
                    green
                  </span>{" "}
                  shows your changes. Replies without an AI draft don't teach the AI
                </>
              ) : (
                "No AI draft yet"
              )
            ) : (
              <>
                AI draft ·{" "}
                <span aria-hidden="true" className={`${addedMark} px-1 text-foreground`}>
                  green
                </span>{" "}
                shows your changes, which are saved to teach the AI
              </>
            )}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {templates.length > 0 && original === null && (
            <Select
              value=""
              disabled={!!operation}
              onValueChange={(value) => {
                const template = templates.find((item) => item.id === value);
                if (!template) return;
                const picked = template.text.slice(0, REPLY_LIMIT);
                updateText(picked, picked);
              }}
            >
              <SelectTrigger aria-label="Use a reply template" className="h-8 w-36 text-xs">
                <SelectValue placeholder="Use template…" />
              </SelectTrigger>
              <SelectContent>
                {templates.map((template) => (
                  <SelectItem key={template.id} value={template.id}>
                    {template.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          {canGenerate && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!!operation}
              onClick={() => void generate()}
            >
              <Sparkles className="h-4 w-4" />
              {operation === "generate" ? "Drafting…" : original ? "New AI draft" : "Draft with AI"}
            </Button>
          )}
        </div>
      </div>
      <div className="relative isolate overflow-hidden rounded-[11px] border border-border bg-[var(--input)] focus-within:ring-2 focus-within:ring-ring">
        <div
          ref={mirror}
          aria-hidden="true"
          className={`${editorLayout} pointer-events-none absolute inset-0 select-none text-transparent`}
        >
          {changes.map((part, index) =>
            part.kind === "removed" ? null : part.kind === "added" ? (
              <mark key={index} className={`${addedMark} text-transparent`}>
                {part.text}
              </mark>
            ) : (
              <span key={index}>{part.text}</span>
            ),
          )}
          {"\u200b"}
        </div>
        <textarea
          ref={editor}
          id={`${id}-text`}
          // Opts out of the global input background, which would cover the edit highlight.
          data-highlight-editor=""
          aria-describedby={`${id}-help`}
          className={`${editorLayout} relative block resize-none bg-transparent outline-none`}
          placeholder="Write or generate a first reply…"
          readOnly={!!operation}
          maxLength={REPLY_LIMIT}
          value={text}
          onChange={(event) => updateText(event.currentTarget.value)}
          onScroll={(event) => {
            if (mirror.current) mirror.current.scrollTop = event.currentTarget.scrollTop;
          }}
        />
      </div>
      {edited && (
        <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
          <span role="status">{editSummary(counts)}</span>
          <button
            type="button"
            className="font-medium text-foreground underline underline-offset-2 hover:no-underline"
            aria-expanded={showChanges}
            aria-controls={`${id}-changes`}
            onClick={() => setShowChanges(!showChanges)}
          >
            {showChanges ? "Hide changes" : "See what changed"}
          </button>
        </div>
      )}
      {edited && showChanges && (
        <ChangeList
          id={`${id}-changes`}
          changes={changes}
          className="rounded-md border border-border p-2 text-sm leading-6"
        />
      )}
      {greeted && (
        <p role="alert" className="text-xs text-amber-700 dark:text-amber-300">
          The greeting says “Hi {greeted}.” Check that it matches {customerName} before sending.
        </p>
      )}
      {conflict && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-amber-500/40 p-2 text-xs">
          A newer version is saved. Your edits are still in the box. Copy them somewhere safe before
          loading the latest version.
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              void confirmDiscardUnsaved(true).then((ok) => {
                if (ok) resetEditor();
              });
            }}
          >
            Load latest reply
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {current && (
          <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700 dark:text-emerald-300">
            <Check className="h-4 w-4" />
            {reviewLabel(current)}
          </span>
        )}
        <Button
          type="button"
          size="sm"
          disabled={!!operation || !text.trim() || (!current && !canApprove)}
          onClick={() => void (current ? copyApproved() : submit())}
        >
          <Copy className="h-4 w-4" />
          {operation === "approve"
            ? "Saving…"
            : current
              ? "Copy approved reply"
              : original === null
                ? "Save & copy"
                : "Approve & copy"}
        </Button>
        {dirty && !conflict && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!!operation}
            onClick={() => {
              void confirmDiscardUnsaved(true).then((ok) => {
                if (ok) resetEditor();
              });
            }}
          >
            Discard unsaved edits
          </Button>
        )}
        {state.history.some((row) => row.final_text.trim()) && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={showHistory}
            onClick={() => setShowHistory(!showHistory)}
          >
            {showHistory ? "Hide history" : "History & Quo delivery"}
          </Button>
        )}
      </div>
      {current && !showHistory && (
        <p className="text-xs text-muted-foreground">{quoLabel(current)}</p>
      )}
      {showHistory && (
        <ReplyReviewHistory
          history={state.history}
          onLinked={async () => {
            await query.refetch();
            await qc.invalidateQueries({ queryKey: ["cs_reply_review_summary"] });
          }}
        />
      )}
    </section>
  );
}

function editSummary({ added, removed }: { added: number; removed: number }) {
  const words = (n: number) => `${n} word${n === 1 ? "" : "s"}`;
  const parts = [
    added > 0 ? `${words(added)} added` : "",
    removed > 0 ? `${words(removed)} removed` : "",
  ].filter(Boolean);
  return `Your edits: ${parts.join(", ")}`;
}

/** The draft with additions marked and removals struck out, readable by screen readers too. */
function ChangeList({
  id,
  changes,
  className,
}: {
  id?: string;
  changes: ReplyChange[];
  className?: string;
}) {
  return (
    <p id={id} className={`whitespace-pre-wrap break-words ${className ?? ""}`}>
      {changes.map((part, index) =>
        part.kind === "removed" ? (
          <del key={index} className={removedMark}>
            <span className="sr-only">Removed: </span>
            {part.text}
          </del>
        ) : part.kind === "added" ? (
          <ins key={index} className={`${addedMark} text-foreground`}>
            <span className="sr-only">Added: </span>
            {part.text}
          </ins>
        ) : (
          <span key={index}>{part.text}</span>
        ),
      )}
    </p>
  );
}

function quoLabel(row: ReplyHistory) {
  if (!row.quo_status || !["sent", "delivered", "undelivered"].includes(row.quo_status))
    return "Quo delivery unverified";
  const status =
    row.quo_status === "delivered"
      ? "Delivered"
      : row.quo_status === "undelivered"
        ? "Undelivered"
        : "Sent";
  return row.quo_text !== null && !replyTextMatches(row.final_text, row.quo_text)
    ? `${status} · Quo text differs`
    : `${status} · Quo verified`;
}

function ReplyReviewHistory({
  history,
  onLinked,
}: {
  history: ReplyHistory[];
  onLinked: () => Promise<void>;
}) {
  const [selectedId, setSelectedId] = useState<string>();
  const [messageId, setMessageId] = useState("");
  const [busy, setBusy] = useState(false);
  const row = history.find((revision) => revision.id === selectedId) ?? history[0];
  const candidates = useQuery({
    queryKey: ["cs_reply_quo_candidates", row?.id],
    enabled: !!row?.id && !row.quo_message_id && !!row.final_text.trim(),
    queryFn: async () => {
      const { data, error } = await supabase.rpc("cs_reply_quo_candidates", {
        p_review_id: row.id,
      });
      if (error) throw error;
      return data ?? [];
    },
  });
  const chosen = candidates.data?.find((message) => message.id === messageId);
  if (!row) return null;
  const changes = row.original_text === null ? [] : replyChanges(row.original_text, row.final_text);

  async function link() {
    if (!chosen || busy) return;
    setBusy(true);
    try {
      const { data, error } = await supabase.rpc("cs_link_reply_quo", {
        p_review_id: row.id,
        p_message_id: chosen.id,
      });
      if (error || !data)
        throw new Error("Could not link this Quo message. Refresh and try again.");
      await onLinked();
      toast.success("Quo message linked");
      setMessageId("");
    } catch (err) {
      toast.error(friendlyError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2 rounded-md border border-border p-3 text-xs">
      <Select
        value={row.id}
        disabled={busy}
        onValueChange={(value) => {
          setSelectedId(value);
          setMessageId("");
        }}
      >
        <SelectTrigger aria-label="Review revision">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {history.map((item) => (
            <SelectItem key={item.id} value={item.id}>
              {new Date(item.approved_at).toLocaleString()} · {reviewLabel(item)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <details>
        <summary className="cursor-pointer font-medium">Review changes</summary>
        {row.original_text === null ? (
          <p className="mt-1 whitespace-pre-wrap break-words">{row.final_text}</p>
        ) : (
          <ChangeList changes={changes} className="mt-1" />
        )}
        {(row.changed_parts?.length ?? 0) > 0 && (
          <p className="mt-1 text-muted-foreground">
            Changed: {row.changed_parts?.map((part) => REPLY_PARTS[part]).join(", ")}
          </p>
        )}
        {row.reasons.length > 0 && (
          <p className="mt-1 text-muted-foreground">
            {row.reasons.map((reason) => REPLY_REASONS[reason]).join(", ")}
          </p>
        )}
      </details>
      <p role="status" className="font-medium">
        {quoLabel(row)}
      </p>
      {row.quo_text !== null && !replyTextMatches(row.final_text, row.quo_text) && (
        <details>
          <summary className="cursor-pointer">View the actual Quo message</summary>
          <p className="mt-1 whitespace-pre-wrap break-words">{row.quo_text}</p>
        </details>
      )}
      {!row.quo_message_id && row.final_text.trim() && (
        <div className="space-y-2">
          <p className="text-muted-foreground">
            Choose the message you actually sent. Only messages linked to this one lead are shown.
          </p>
          {(candidates.data?.length ?? 0) > 0 ? (
            <>
              <Select value={messageId} disabled={busy} onValueChange={setMessageId}>
                <SelectTrigger aria-label="Outgoing Quo message">
                  <SelectValue placeholder="Select the sent message…" />
                </SelectTrigger>
                <SelectContent>
                  {candidates.data?.map((message) => (
                    <SelectItem key={message.id} value={message.id}>
                      {message.exact ? "Exact match" : "Different text"} ·{" "}
                      {new Date(message.sent_at).toLocaleString()}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {chosen && (
                <p className="whitespace-pre-wrap break-words rounded bg-muted p-2">
                  {chosen.body}
                </p>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!chosen || busy}
                onClick={() => void link()}
              >
                {busy ? "Linking…" : "Confirm Quo message"}
              </Button>
            </>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={candidates.isFetching}
              onClick={() => void candidates.refetch()}
            >
              {candidates.isFetching ? "Checking Quo…" : "Check for sent messages"}
            </Button>
          )}
          {candidates.isError && (
            <p role="alert" className="text-destructive">
              Could not check Quo messages. Try again.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
