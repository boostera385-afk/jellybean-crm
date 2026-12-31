import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { logActivity } from "@/lib/activity-log";
import { AI_BATCH_SIZE, fullBatches, NO_CREDITS, pickSweepRows } from "@/lib/raw-lead-ai-batch";
import {
  meteredFetch,
  openAiErrorKind,
  usageRecorder,
} from "../../supabase/functions/_shared/openai-usage";

// FROZEN PROMPT — batch-aware default used when no saved CRM prompt is available.
// Mirrors the prompt saved in shared_state.lead_ai_prompt (the one the Raw
// Leads page actually sends), so a missing saved prompt never falls back to a
// different service list.
export const FROZEN_LEAD_PROMPT = `You classify each item in the \`leads\` array independently as a residential home-service lead.

For every input ID, return a \`yes\` or \`no\` decision using the required response schema.

YES means the author currently needs, wants, or is seeking someone to perform an included service at a home or residential property.

YES includes:

- Hiring or looking for a provider
- Asking for a recommendation, referral, estimate, or quote
- Describing a current home problem that normally requires professional help for an included service
- Repair, diagnosis, installation, replacement, maintenance, improvement, moving, junk removal, or heavy one-time cleanup related to an included service

Included services are ONLY:

- Furniture Assembly
- Window Cleaning, Pressure Washing, Gutter Cleaning
- Carpet Cleaning / Sofa Cleaning
- Govee Permanent Lights / Christmas Lights Installation
- Junk Removal
- Moving Service
- Appliance Repair
- Outlet Replacement, Picture Hanging, TV Mounting, Toilet Inner Kit Replacement
- Drywall Patch Repair
- Painting
- Garage Door Repair
- Sliding Door / Patio Door / Glass Door Repair, Replacement and Installation (rollers, track, lock, handle, glass, screen; also called a "slider"). House doors only, not vehicle doors or shower doors

NO means:

- The author is advertising or offering their own services
- If someone is providing a service, offering help, offering their services, or saying "we can help you with that", it is a straight NO
- Adverts are often written to look like a request: “Looking for a painter? Give me a call, free estimates”, “Need junk removed? Call or text today”, “Any roofing needs give me a call”, “Do you need help with your yard?”. If the author offers to do the work, lists the services they provide, names their own business, mentions free estimates, licensing, insurance, rates, availability, or years of experience, or asks readers to call or text them for work, it is a straight NO, even if the post starts with “Looking for” or “Need”
- If someone is praising or recommending a provider they already used (a review or testimonial, e.g. "I highly recommend Mike, he fixed our garage door"), it is a straight NO
- The service has already been completed and no additional work is requested
- The author only wants DIY advice, products, supplies, moving boxes, or a disposal location
- The requested service is not included in the accepted services list, even if it is a residential home-service request
- The requested service is routine house cleaning, cooking, catering, beauty, child care, pet care, lawn mowing, tree trimming, snow removal, routine landscaping, car repair, employment, rentals, events, or unrelated discussion
- The author needs plumbing, HVAC, roofing, electrical, remodeling, or any other home service that does not specifically match the included services

Important:

- Classify the author’s intent, not isolated keywords.
- A current broken or malfunctioning home item is YES if it relates to an included service, even without the words “hire,” “recommend,” or “looking for.”
- “My washing machine stopped working” is YES.
- “My AC stopped cooling” is NO because HVAC is not included.
- “I repair appliances—call me” is NO.
- “I need movers” is YES.
- “I need moving boxes” is NO.
- “I need someone to clean my carpet” is YES.
- “I need regular house cleaning” is NO.
- “My garage door won't open” is YES.
- “My sliding glass door is stuck, who can fix it?” is YES.
- “Anyone know who replaces the rollers on a patio slider?” is YES.
- “The sliding door on my van won't close” is NO.
- “I need a plumber to fix my leaking pipes” is NO.
- Asking others FOR a recommendation for an included service is YES. Do not confuse someone asking for a recommendation with someone giving one.
- “Can anyone recommend a reliable garage door repair company?” is YES.
- “I highly recommend ABC Garage Doors, they fixed ours fast” is NO.
- “Looking for an affordable refrigerator repair person” is YES.
- “Recommendations for gutter cleaning and gutter guards?” is YES.
- “Need someone to power wash and paint the siding” is YES.
- “I need someone to come hang pictures” is YES.
- “Need reliable men to unload a moving truck” is YES.
- If a post clearly contains both qualifying and unrelated requests, choose YES.
- When a post may reasonably be a qualifying residential-service need within the included services, choose YES. This never applies when the author is offering their own services: adverts are always NO.
- “Looking for a painter? Give me a call. Free estimates. ABC Painting LLC” is NO.
- “Need some junk out the way? Call or text me today” is NO.
- “Roof repair, gutter cleaning, any roofing needs give me a call” is NO.
- “Anyone need help moving? I have a truck, give me a call” is NO.
- “I need my gutters cleaned this week, please text me” is YES.
- Do not classify a lead as YES solely because it involves residential work. The requested work must match at least one included service.
- Do not allow one post in the batch to influence another post.`;

const analyzeInputSchema = z.object({
  // Accepted for backward-compat; if omitted the frozen default is used.
  prompt: z.string().optional(),
  rowKeys: z.array(z.string().min(1)).min(1).max(50),
  /** The page's own automatic check: short leftovers are left to the sweep. */
  auto: z.boolean().optional(),
});

type LeadDecision = "yes" | "no";

type RawLeadAiResult = {
  row_key: string;
  lead: LeadDecision;
};

// Nano models handle small batches more reliably. 10 keeps id-mapping tight.
const OPENAI_BATCH_SIZE = AI_BATCH_SIZE;
const MAX_POST_TEXT_CHARS = 1500;
const PRIMARY_MODEL = "gpt-5.4-nano-2026-03-17";

type OpenAiResponse = {
  id?: string;
  output_text?: string;
  output?: Array<{
    content?: Array<{
      text?: string;
      type?: string;
    }>;
  }>;
  // Chat Completions shape
  choices?: Array<{
    message?: { content?: string | null; refusal?: string | null; role?: string };
    finish_reason?: string;
  }>;
  error?: {
    message?: string;
  };
};

async function ensureRequesterCanAnalyze(userId: string) {
  const { data, error } = await supabaseAdmin
    .from("user_roles")
    .select("role")
    .eq("user_id", userId)
    .in("role", ["admin", "sub_admin", "maturing"]);

  if (error) throw new Error(error.message);
  if (!data?.length) throw new Error("Forbidden: Raw Leads access required");
}

async function loadActor(userId: string) {
  const [{ data: profile }, { data: roleRow }] = await Promise.all([
    supabaseAdmin
      .from("profiles")
      .select("full_name, username, email")
      .eq("user_id", userId)
      .maybeSingle(),
    supabaseAdmin.from("user_roles").select("role").eq("user_id", userId).limit(1).maybeSingle(),
  ]);

  return {
    name: profile?.full_name || profile?.username || profile?.email || null,
    role: roleRow?.role ?? null,
  };
}

// Extracts completion text from OpenAI chat completions or legacy responses output
function extractOutputText(response: OpenAiResponse) {
  // Chat Completions (what this function calls) returns choices[].message.content
  const choice = response.choices?.[0];
  if (choice?.message?.refusal) {
    throw new Error(`OpenAI refused the request: ${choice.message.refusal}`);
  }
  const chatText = choice?.message?.content?.trim();
  if (chatText) return chatText;

  // Responses API fallback
  if (response.output_text) return response.output_text;

  const parts: string[] = [];
  for (const item of response.output ?? []) {
    for (const content of item.content ?? []) {
      if (content.text) parts.push(content.text);
    }
  }
  return parts.join("\n").trim();
}

/** A post's existing yes/no decision (AI column, else the sheet's Lead value). */
function existingDecision(
  column: string | null | undefined,
  sheetValue: string | null | undefined,
): LeadDecision | null {
  if (column === "yes" || column === "no") return column;
  const raw = (sheetValue ?? "").trim().toLowerCase();
  if (raw === "yes" || raw === "y" || raw === "true") return "yes";
  if (["no", "n", "false", "review", "maybe"].includes(raw)) return "no";
  return null;
}

function trimForAi(value: string) {
  const trimmed = value.trim();
  if (trimmed.length <= MAX_POST_TEXT_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_POST_TEXT_CHARS)}...`;
}

// Strict parser + completeness validator. Throws on any anomaly rather than
// silently dropping a lead or defaulting a missing result to "no".
export function parseAndValidateAiResults(text: string, rowKeys: string[]): RawLeadAiResult[] {
  let parsed: { results?: Array<{ id?: unknown; lead?: unknown }> };
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`AI response is not valid JSON: ${(e as Error).message}`);
  }

  const results = parsed.results;
  if (!Array.isArray(results)) {
    throw new Error("AI response missing 'results' array");
  }

  const expectedIds = new Set(rowKeys.map((_, i) => String(i + 1)));
  const seen = new Set<string>();
  const out: RawLeadAiResult[] = [];

  for (const item of results) {
    if (typeof item.id !== "string" || !expectedIds.has(item.id)) {
      throw new Error(`AI returned unexpected or missing id: ${JSON.stringify(item.id)}`);
    }
    if (seen.has(item.id)) {
      throw new Error(`AI returned duplicate id: ${item.id}`);
    }
    if (item.lead !== "yes" && item.lead !== "no") {
      throw new Error(
        `AI returned invalid decision for id ${item.id}: ${JSON.stringify(item.lead)}`,
      );
    }
    seen.add(item.id);
    out.push({ row_key: rowKeys[Number(item.id) - 1], lead: item.lead });
  }

  if (seen.size !== rowKeys.length) {
    const missing = [...expectedIds].filter((id) => !seen.has(id));
    throw new Error(`AI response incomplete — missing ids: ${missing.join(", ")}`);
  }

  return out;
}

async function classifyWithOpenAi({
  systemPrompt,
  leads,
  model,
}: {
  systemPrompt: string;
  leads: Array<{ id: string; postText: string }>;
  model: string;
}) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("Missing OPENAI_API_KEY secret");

  const aiFetch = meteredFetch(
    "raw_leads",
    usageRecorder(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY),
  );
  const response = await aiFetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: model || "gpt-4o-mini",
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: JSON.stringify({ leads }) },
      ],
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "raw_lead_classification",
          strict: true,
          schema: {
            type: "object",
            additionalProperties: false,
            properties: {
              results: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    id: { type: "string" },
                    lead: { type: "string", enum: ["yes", "no"] },
                  },
                  required: ["id", "lead"],
                },
              },
            },
            required: ["results"],
          },
        },
      },
    }),
  });

  const body = (await response.json()) as OpenAiResponse;
  const openaiRequestId =
    response.headers.get("x-request-id") ?? response.headers.get("openai-request-id") ?? null;

  console.log("[raw-leads-ai] OpenAI response", {
    model,
    status: response.status,
    ok: response.ok,
    batchSize: leads.length,
    requestedCount: leads.length,
    openaiResponseId: body.id ?? null,
    openaiRequestId,
    error: body.error?.message ?? null,
  });

  if (!response.ok) {
    if (openAiErrorKind(response.status, body) === "no_credits") throw new Error(NO_CREDITS);
    throw new Error(body.error?.message ?? `OpenAI request failed (${response.status})`);
  }

  const text = extractOutputText(body);
  if (!text) {
    throw new Error(
      `OpenAI returned an empty response (finish_reason: ${body.choices?.[0]?.finish_reason ?? "unknown"})`,
    );
  }
  return text;
}

async function classifyBatch({
  systemPrompt,
  batch,
}: {
  systemPrompt: string;
  batch: Array<{ rowKey: string; id: string; postText: string }>;
}): Promise<RawLeadAiResult[]> {
  const text = await classifyWithOpenAi({
    systemPrompt,
    model: PRIMARY_MODEL,
    leads: batch.map(({ id, postText }) => ({ id, postText: trimForAi(postText) })),
  });
  const rowKeys = batch.map((lead) => lead.rowKey);
  const results = parseAndValidateAiResults(text, rowKeys);
  console.log("[raw-leads-ai] batch validated", {
    requested: batch.length,
    returned: results.length,
    complete: results.length === batch.length,
  });
  return results;
}

const NO_ELIGIBLE_LEADS = "No selected raw leads have post text to analyze";

// Classifies up to 50 raw leads and saves each decision. Shared by the Raw
// Leads page and the scheduled sweep, so both use the same claims, prompt
// handling and validation.
export async function classifyAndSaveRawLeads({
  rowKeys,
  prompt,
  fullBatchesOnly = false,
}: {
  rowKeys: string[];
  prompt?: string | null;
  fullBatchesOnly?: boolean;
}) {
  const orderedKeys = [...new Set(rowKeys)].slice(0, 50);

  // Chunk the .in() lookup — long row_keys can push the PostgREST GET URL
  // past its length limit and surface as a generic "Bad Request".
  const CHUNK = 10;
  const rows: Array<{
    row_key: string;
    data: unknown;
    duplicate_detected: boolean | null;
    lead: string | null;
  }> = [];
  for (let i = 0; i < orderedKeys.length; i += CHUNK) {
    const slice = orderedKeys.slice(i, i + CHUNK);
    const { data: part, error } = await supabaseAdmin
      .from("raw_lead_cache")
      .select("row_key, data, duplicate_detected, lead")
      .in("row_key", slice);
    if (error) throw new Error(error.message);
    if (part) rows.push(...part);
  }

  const byKey = new Map(rows.map((row) => [row.row_key, row]));
  const eligible = orderedKeys
    .map((rowKey) => {
      const row = byKey.get(rowKey);
      const payload = (row?.data ?? {}) as Record<string, string | null | undefined>;
      return {
        rowKey,
        postText: payload["Post Text"] ?? "",
        isDuplicate: row?.duplicate_detected === true,
        decided: existingDecision(row?.lead, payload["Lead"]),
      };
    })
    // Skip duplicates — no point spending AI credits classifying them.
    .filter((lead) => !lead.isDuplicate)
    // Posts under 20 chars are too short for reliable AI classification.
    .filter((lead) => lead.postText.trim().length >= 20);

  if (eligible.length === 0) throw new Error(NO_ELIGIBLE_LEADS);

  // Posts that already have a decision (another user's AI check, or a sheet
  // value) are never sent again; they are returned so the page catches up.
  const alreadyDecided: RawLeadAiResult[] = eligible.flatMap((lead) =>
    lead.decided ? [{ row_key: lead.rowKey, lead: lead.decided }] : [],
  );
  const undecided = eligible.filter((lead) => !lead.decided);

  // Claim the rest so two open Raw Leads pages can't classify the same post.
  const wanted = fullBatchesOnly ? fullBatches(undecided) : undecided;
  let claimedKeys = new Set<string>();
  if (wanted.length) {
    const { data: claimed, error: claimError } = await supabaseAdmin.rpc("claim_raw_leads_for_ai", {
      p_row_keys: wanted.map((lead) => lead.rowKey),
    });
    if (claimError) throw new Error(claimError.message);
    claimedKeys = new Set(claimed ?? []);
  }
  const leads = undecided.filter((lead) => claimedKeys.has(lead.rowKey));
  const inProgress = undecided.length - leads.length;

  const systemPrompt = prompt?.trim() || FROZEN_LEAD_PROMPT;
  const results: RawLeadAiResult[] = [];
  let batchError: unknown = null;
  for (let i = 0; i < leads.length; i += OPENAI_BATCH_SIZE) {
    const slice = leads.slice(i, i + OPENAI_BATCH_SIZE);
    const batch = slice.map((lead, idx) => ({
      rowKey: lead.rowKey,
      id: String(idx + 1),
      postText: lead.postText,
    }));
    try {
      const batchResults = await classifyBatch({ systemPrompt, batch });
      // Save each batch as soon as it is classified, so a later failing
      // batch doesn't throw away decisions that were already paid for.
      const { error: updateError } = await supabaseAdmin.rpc("batch_update_raw_lead_decisions", {
        decisions: batchResults.map(({ row_key, lead }) => ({ row_key, lead })),
      });
      if (updateError) throw new Error(updateError.message);
      results.push(...batchResults);
    } catch (error) {
      batchError = error;
      break;
    }
  }

  if (batchError) {
    // Free the posts this request did not finish so the next check can take
    // them straight away instead of waiting for the claim to go stale.
    const done = new Set(results.map((result) => result.row_key));
    const unfinished = leads.map((lead) => lead.rowKey).filter((key) => !done.has(key));
    if (unfinished.length) {
      await supabaseAdmin.from("raw_lead_ai_claims").delete().in("row_key", unfinished);
    }
    if (results.length === 0) throw batchError;
    console.error("[raw-leads-ai] batch failed after partial success", batchError);
  }

  return { results, alreadyDecided, inProgress };
}

const SWEEP_LOOKBACK_DAYS = 3;
// Short posts are never classified; fetch extra so they can't fill a sweep.
const SWEEP_CANDIDATES = 150;

// One pass of the scheduled AI check: the newest unchecked New leads, using
// the prompt saved on the Raw Leads page. Runs without anyone having the page
// open; the page's own auto-check keeps working and shares the same claims.
export async function runRawLeadAiSweep() {
  const since = new Date(Date.now() - SWEEP_LOOKBACK_DAYS * 86_400_000).toISOString();
  const [{ data: candidates, error }, { data: promptRow }] = await Promise.all([
    supabaseAdmin
      .from("raw_lead_cache")
      .select('row_key, created_at, post:data->>"Post Text", sheet_lead:data->>"Lead"')
      .is("category", null)
      .is("lead", null)
      .eq("duplicate_detected", false)
      .gte("captured_at", since)
      .order("captured_at", { ascending: false })
      .limit(SWEEP_CANDIDATES),
    supabaseAdmin.from("shared_state").select("value").eq("key", "lead_ai_prompt").maybeSingle(),
  ]);
  if (error) throw new Error(error.message);

  const waiting = (
    (candidates ?? []) as unknown as Array<{
      row_key: string;
      created_at: string | null;
      post: string | null;
      sheet_lead: string | null;
    }>
  )
    .filter((row) => (row.post ?? "").trim().length >= 20 && !(row.sheet_lead ?? "").trim())
    .map((row) => ({ row_key: row.row_key, waiting_since: row.created_at }));
  const rowKeys = pickSweepRows(waiting, Date.now());
  if (!rowKeys.length) return { analyzed: 0, yes: 0, no: 0, inProgress: 0 };

  const prompt = (promptRow?.value as { text?: string } | null)?.text;
  const { results, inProgress } = await classifyAndSaveRawLeads({ rowKeys, prompt });
  const yes = results.filter((result) => result.lead === "yes").length;
  const no = results.length - yes;
  if (results.length) {
    await logActivity({
      supabaseAdmin,
      actorId: null,
      actorName: "Scheduled AI check",
      actorRole: "system",
      action: "ai_classify",
      entityType: "raw_lead_cache",
      metadata: { analyzed: results.length, yes, no, review: 0, scheduled: true },
    });
  }
  return { analyzed: results.length, yes, no, inProgress };
}

export const analyzeRawLeadsWithAi = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => analyzeInputSchema.parse(input))
  .handler(async ({ data, context }) => {
    await ensureRequesterCanAnalyze(context.userId);

    const { results, alreadyDecided, inProgress } = await classifyAndSaveRawLeads({
      rowKeys: data.rowKeys,
      prompt: data.prompt,
      fullBatchesOnly: data.auto,
    });

    const yes = results.filter((result) => result.lead === "yes").length;
    const no = results.filter((result) => result.lead === "no").length;
    const review = 0;
    if (results.length) {
      const actor = await loadActor(context.userId);
      await logActivity({
        supabaseAdmin,
        actorId: context.userId,
        actorName: actor.name,
        actorRole: actor.role,
        action: "ai_classify",
        entityType: "raw_lead_cache",
        metadata: { analyzed: results.length, yes, no, review },
      });
    }

    return {
      ok: true,
      analyzed: results.length,
      yes,
      no,
      review,
      // Already-decided posts are included so the page updates them too.
      results: [...results, ...alreadyDecided],
      alreadyDecided: alreadyDecided.length,
      inProgress,
    };
  });

export const checkOpenAiConfig = createServerFn({ method: "GET" })
  .middleware([requireSupabaseAuth])
  .handler(async ({ context }) => {
    const { data, error } = await supabaseAdmin
      .from("user_roles")
      .select("role")
      .eq("user_id", context.userId)
      .in("role", ["admin", "sub_admin"]);
    if (error) throw new Error(error.message);
    if (!data?.length) throw new Error("Forbidden: admin only");

    return { configured: !!process.env.OPENAI_API_KEY };
  });

async function ensureRequesterCanRephrase(userId: string) {
  const { data, error } = await supabaseAdmin
    .from("user_roles")
    .select("role")
    .eq("user_id", userId)
    .in("role", [
      "admin",
      "sub_admin",
      "cs_admin",
      "cs",
      "scraping",
      "maturing",
      "acc_handler",
      "facebook",
      "seo",
    ]);

  if (error) throw new Error(error.message);
  if (!data?.length) throw new Error("Forbidden: Access required");
}

const rephraseInputSchema = z.object({
  leadId: z.string().uuid(),
  updatedAt: z.string().datetime({ offset: true }),
});

const LEADING_VERB_RE = /^(share|let me know|send me|send|tell me|tell|confirm|provide)\b/i;
const QUESTION_WORD_RE = /^(what|when|where|which|who|how|whether|if|why)\b/;

/**
 * Legacy v1 compatibility helper. V2 renders complete standalone questions and
 * does not run this wording normalizer on generated replies.
 *
 * The 2026-10-16 live test surfaced two patterns the exemplars never show:
 * - a repeated leading verb across the pair ("share a picture of the doors and
 *   shutters and share your complete address", "let me know what issue you are
 *   facing and let me know the size of the freezer"), which reads like a chant;
 * - a second ask with no verb at all ("...and a picture of it"), which is
 *   broken in the "Could you kindly ... and ..." slot.
 * Elide the repeated verb, and give every ask a verb ("share" for objects,
 * "tell me" for question words).
 */
export function normalizeAdjacentRequirements(req1: string, req2: string): [string, string] {
  const ensureVerb = (r: string): string =>
    LEADING_VERB_RE.test(r) ? r : QUESTION_WORD_RE.test(r) ? `tell me ${r}` : `share ${r}`;

  let a = req1.trim();
  let b = req2.trim();
  if (!a || !b) return [a, b];

  a = ensureVerb(a);
  b = ensureVerb(b);
  const verbA = LEADING_VERB_RE.exec(a)?.[1];
  if (verbA && b.toLowerCase().startsWith(verbA.toLowerCase() + " ")) {
    b = b.slice(verbA.length + 1);
  }
  return [a, b];
}

export const rephraseLeadTemplateWithAi = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => rephraseInputSchema.parse(input))
  .handler(async ({ data, context }) => {
    const { data: state, error: stateError } = await context.supabase.rpc("cs_reply_review_state", {
      p_lead_id: data.leadId,
    });
    if (stateError || !state) throw new Error("Could not access the reply review.");
    if ((state as { updatedAt: string }).updatedAt !== data.updatedAt) return { saved: false };
    const { data: result, error } = await context.supabase.functions.invoke("cs-compose-lead", {
      body: { leadId: data.leadId },
    });
    if (error || !result?.rephrased || !result?.runId) {
      const failure = await (error as { context?: Response } | null)?.context
        ?.json?.()
        .catch(() => null);
      if (failure?.code === "no_credits") throw new Error(NO_CREDITS);
      throw new Error(
        "Could not safely compose a reply. Your existing draft has not been changed.",
      );
    }
    const { data: saved, error: saveError } = await supabaseAdmin.rpc("cs_activate_reply_draft", {
      p_lead_id: data.leadId,
      p_actor_id: context.userId,
      p_run_id: result.runId,
      p_expected_at: data.updatedAt,
      p_original: result.rephrased,
      p_auto: false,
    });
    if (saveError)
      throw new Error("Could not save the new AI draft. Your existing reply is unchanged.");
    return { saved: saved === true };
  });

export const autoRephraseLeadWithAi = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input) => z.object({ leadId: z.string().min(1) }).parse(input))
  .handler(async ({ data, context }) => {
    await ensureRequesterCanRephrase(context.userId);

    // Check if auto-rephrase toggle is enabled (default is OFF)
    const { data: toggleState } = await supabaseAdmin
      .from("shared_state")
      .select("value")
      .eq("key", "cs_auto_rephrase_enabled")
      .maybeSingle();

    const isAutoRephraseOn = Boolean(
      toggleState?.value &&
      typeof toggleState.value === "object" &&
      !Array.isArray(toggleState.value) &&
      (toggleState.value as { enabled?: boolean }).enabled,
    );

    if (!isAutoRephraseOn) {
      return { success: false, reason: "Auto-rephrase is disabled (toggle is OFF)" };
    }

    const { data: lead, error } = await context.supabase
      .from("qualified_leads")
      .select(
        "id, updated_at, customer_name, context, post_text, service, requirement_1, requirement_2, marketing_notes",
      )
      .eq("id", data.leadId)
      .maybeSingle();

    if (error || !lead) return { success: false, reason: "Lead not found" };

    // Strict safety check: If marketing_notes is already populated, DO NOT overwrite!
    if (lead.marketing_notes && lead.marketing_notes.trim().length > 0) {
      return { success: false, reason: "Already has marketing_notes" };
    }

    if (!lead.context?.trim() && !lead.post_text?.trim()) {
      return { success: false, reason: "No context text available" };
    }

    // A new lead triggers this from the sender's page and from every open CS
    // Leads page at the same moment. Only the first caller composes; the rest
    // would pay for a draft that could never be saved.
    const { data: claimed, error: claimError } = await supabaseAdmin.rpc("cs_claim_auto_compose", {
      p_lead_id: lead.id,
    });
    if (claimError) return { success: false, reason: "Could not reserve auto-compose" };
    if (!claimed) return { success: false, reason: "Already being composed" };
    // Give the lead back if no draft was saved, so a later trigger can retry.
    const releaseClaim = async () => {
      await supabaseAdmin.from("cs_auto_compose_claims").delete().eq("lead_id", lead.id);
    };

    try {
      const { data: result, error: composeError } = await context.supabase.functions.invoke(
        "cs-compose-lead",
        {
          body: { leadId: lead.id },
        },
      );
      if (composeError || !result?.rephrased || !result?.runId)
        throw new Error("Could not safely compose a reply");
      const finalSms = result.rephrased as string;

      if (finalSms) {
        const { data: saved, error: saveError } = await supabaseAdmin.rpc(
          "cs_activate_reply_draft",
          {
            p_lead_id: lead.id,
            p_actor_id: context.userId,
            p_run_id: result.runId,
            p_expected_at: lead.updated_at,
            p_original: finalSms,
            p_auto: true,
          },
        );
        if (saveError || !saved) {
          await releaseClaim();
          return {
            success: false,
            reason: "Lead changed while composing; draft was not overwritten",
          };
        }

        return { success: true, rephrased: finalSms };
      }
    } catch (err) {
      console.error("[Auto-rephrase] Failed for lead:", lead.id, err);
      await releaseClaim();
      return { success: false, reason: (err as Error).message };
    }

    await releaseClaim();
    return { success: false, reason: "No output generated" };
  });
