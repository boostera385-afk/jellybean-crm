import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import {
  REPLY_LIMIT,
  REPLY_REASONS,
  replyChanges,
  type ReplyReason,
  type ReplyReviewState,
} from "./cs-reply-review";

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
  score: z
    .object({
      accuracy: z.union([z.literal(0), z.literal(2), z.literal(4)]),
      questions: z.union([z.literal(0), z.literal(2), z.literal(4)]),
      wording: z.union([z.literal(0), z.literal(1), z.literal(2)]),
    })
    .nullable(),
  reasons: z
    .array(
      z.custom<ReplyReason>(
        (value) => typeof value === "string" && Object.hasOwn(REPLY_REASONS, value),
      ),
    )
    .max(6),
  note: z.string().trim().max(500),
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
    const edited = original !== null && data.text !== original;
    const reasons = edited ? [...new Set(data.reasons)] : [];
    if (
      (original !== null && (!data.text || !data.score)) ||
      (original === null && data.score) ||
      (edited && (!reasons.length || (reasons.includes("other") && !data.note)))
    ) {
      throw new Error("Complete the score and select a reason for any edits before approving.");
    }
    const { data: saved, error: saveError } = await supabaseAdmin.rpc("cs_approve_reply", {
      p_lead_id: data.leadId,
      p_actor_id: context.userId,
      p_run_id: data.runId,
      p_previous_id: data.lastReviewId,
      p_expected_at: data.updatedAt,
      p_request_id: data.requestId,
      p_text: data.text,
      p_accuracy: data.score?.accuracy ?? null,
      p_questions: data.score?.questions ?? null,
      p_wording: data.score?.wording ?? null,
      p_reasons: reasons,
      p_note: edited ? data.note : "",
      p_changes: !edited || original === null ? [] : replyChanges(original, data.text),
      p_manual: data.manual,
    });
    if (saveError) throw new Error("Could not save the reply review. Your edits are still here.");
    return { saved: saved === true };
  });
