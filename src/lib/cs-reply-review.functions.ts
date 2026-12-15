import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { REPLY_LIMIT, changedParts, replyChanges, type ReplyReviewState } from "./cs-reply-review";

const approveInput = z.object({
  leadId: z.string().uuid(),
  runId: z.string().uuid().nullable(),
  lastReviewId: z.string().uuid().nullable(),
  updatedAt: z.string().datetime({ offset: true }),
  requestId: z.string().uuid(),
  manual: z.boolean(),
  text: z
    .string()
    .max(REPLY_LIMIT)
    .transform((value) => value.trim()),
});

export const approveCsReply = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => approveInput.parse(input))
  .handler(async ({ data, context }) => {
    const { data: rawState, error } = await context.supabase.rpc("cs_reply_review_state", {
      p_lead_id: data.leadId,
    });
    if (error || !rawState) throw new Error("Could not access the reply review.");
    const state = rawState as unknown as ReplyReviewState;
    const retryOfManual = data.manual && state.approvedId === data.requestId;
    if (state.runId !== data.runId && !retryOfManual) return { saved: false };
    const original = data.manual ? null : state.original;
    if (original !== null && !data.text) {
      throw new Error("Write the reply before approving it.");
    }
    // No manual scoring: the server records the draft, CS's final text, the
    // word-level changes and which parts CS changed, for the composer to learn.
    const changes =
      original === null || data.text === original ? [] : replyChanges(original, data.text);
    const { data: saved, error: saveError } = await supabaseAdmin.rpc("cs_save_reply", {
      p_lead_id: data.leadId,
      p_actor_id: context.userId,
      p_run_id: data.runId,
      p_previous_id: data.lastReviewId,
      p_expected_at: data.updatedAt,
      p_request_id: data.requestId,
      p_text: data.text,
      p_changes: changes,
      p_changed_parts: original === null ? [] : changedParts(original, changes),
      p_manual: data.manual,
    });
    if (saveError) throw new Error("Could not save the reply review. Your edits are still here.");
    return { saved: saved === true };
  });
