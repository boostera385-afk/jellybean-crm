// AI mature: the bot maturing user. Called every 2 minutes by pg_cron
// (ai-mature-bot) while the bot is on. It reads unworked Yes leads whose
// automatic lookup has finished (or whose number came from an earlier lead),
// forwards numbers CS already confirmed and Strong matches with a picked number
// to CS as the bot, and leaves every other lead in the queue for the team,
// recording why. Old leads an admin queued come through the same way. The database is passed in, so vitest covers it
// (src/lib/ai-mature-bot.test.ts). The SQL side is
// supabase/migrations/20261222130000_ai_mature_bot.sql and
// 20261222150000_ai_mature_trusted_numbers.sql.

import { sameSecret } from "./secret.ts";
import { isWirelessPick } from "./lookup-pick.ts";
import { usPhoneProblem } from "./phone-validity.ts";

/** Pinned like every other model in the CRM; never read from an env var. */
export const AI_MATURE_MODEL = "gpt-5.4-nano-2026-03-17";
/** Leads looked at per run. */
export const AI_MATURE_BATCH = 10;
/** Shown when the AI can't place the post in a known service. */
export const OTHER_SERVICE = "Other";

export type Candidate = {
  raw_lead_cache_id: string;
  account_name: string | null;
  post_text: string | null;
  lead_link: string | null;
  account_area: string | null;
  neighborhood: string | null;
  poster_city: string | null;
  lookup_status: string | null;
  best_match: string | null;
  best_phone: string | null;
  line_check: {
    status?: string | null;
    active?: boolean | null;
    kind?: string | null;
    line_type?: string | null;
  } | null;
  people_found: number | null;
  /** The number already on the lead, filled in from an earlier lead. */
  known_phone?: string | null;
  /** The number a customer answered on, or CS confirmed, for this same person. */
  trusted_phone?: string | null;
};

export type BotSettings = {
  enabled: boolean;
  /** Match labels the bot forwards by itself. */
  matches: string[];
};

export type Decision =
  | { action: "forward"; phone: string; lineStatus: string | null }
  | { action: "human_review"; reason: string };

export type Snapshot = {
  bestMatch: string | null;
  bestPhone: string | null;
  lineStatus: string | null;
  peopleFound: number | null;
};

export type ForwardReply =
  | {
      ok: true;
      qualifiedLeadId: string;
      customerNumber: string;
      customerName: string;
      area: string | null;
      botName: string | null;
    }
  | { ok: false; reason: string };

export type BotStore = {
  settings(): Promise<BotSettings>;
  candidates(limit: number): Promise<Candidate[]>;
  serviceChoices(): Promise<string[]>;
  record(rawId: string, reason: string, snapshot: Snapshot): Promise<void>;
  forward(
    rawId: string,
    phone: string,
    service: string,
    context: string,
    snapshot: Snapshot,
  ): Promise<ForwardReply>;
  /** The Google Sheets webhook, when auto-sync is on; null otherwise. */
  sheetsWebhook(): Promise<string | null>;
};

export type BotDeps = {
  env: (name: string) => string | undefined;
  fetch: typeof fetch;
  store: BotStore;
  log?: (entry: Record<string, unknown>) => void;
};

const tenDigits = (phone: string | null | undefined) =>
  (phone ?? "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "");

/** Line-check results that rule a number out. */
const NOT_USABLE: Record<string, string> = {
  none_active: "no_active_number",
  no_mobile: "no_mobile",
};

/**
 * What the bot does with one lead. A number CS history confirms is forwarded
 * with no line check, whatever the match. Otherwise only Strong matches are;
 * Weak and Possible go to a person.
 */
export function decide(c: Candidate, settings: BotSettings): Decision {
  const trusted = tenDigits(c.trusted_phone);
  if (trusted && !usPhoneProblem(trusted)) {
    return { action: "forward", phone: trusted, lineStatus: "verified" };
  }
  if (c.known_phone?.trim()) return { action: "human_review", reason: "known_not_confirmed" };
  if (!c.best_match) return { action: "human_review", reason: "no_match" };
  if (!settings.matches.includes(c.best_match)) {
    return { action: "human_review", reason: `${c.best_match.toLowerCase()}_match` };
  }
  const status = c.line_check?.status ?? null;
  if (status && NOT_USABLE[status]) return { action: "human_review", reason: NOT_USABLE[status] };
  if (c.line_check?.active === false) return { action: "human_review", reason: "not_active" };
  const digits = tenDigits(c.best_phone);
  if (!digits) return { action: "human_review", reason: "no_mobile" };
  if (digits.length !== 10 || usPhoneProblem(digits)) {
    return { action: "human_review", reason: "bad_number" };
  }
  // Not confirmed active (the automatic active check is off for now): only a
  // wireless number is forwarded; VoIP and unknown types go to a person.
  if (
    status !== "active" &&
    status !== "verified" &&
    !isWirelessPick(c.line_check?.kind, c.line_check?.line_type)
  ) {
    return { action: "human_review", reason: "not_wireless" };
  }
  return { action: "forward", phone: digits, lineStatus: status };
}

export function snapshotOf(c: Candidate): Snapshot {
  return {
    bestMatch: c.best_match,
    bestPhone: c.best_phone,
    lineStatus: c.line_check?.status ?? null,
    peopleFound: c.people_found,
  };
}

const SYSTEM_PROMPT = `You fill in two fields of a home-service lead for a customer-service team, from a neighbor's post.

service: the single best service for what the poster needs, chosen ONLY from the given list. If nothing fits, answer "${OTHER_SERVICE}".
context: one short plain sentence (at most 25 words) saying what the customer needs, e.g. "Needs a dryer repaired; the drum is not turning." Use only facts in the post. No names, phone numbers, prices or greetings.`;

/** Asks the AI for the lead's service (from the list) and a one-line context. */
export async function serviceAndContext(
  deps: Pick<BotDeps, "env" | "fetch">,
  postText: string,
  choices: string[],
): Promise<{ service: string; context: string }> {
  const apiKey = deps.env("OPENAI_API_KEY");
  if (!apiKey) throw new Error("OPENAI_API_KEY is not set");
  const services = [...new Set([...choices.filter((s) => s.trim()), OTHER_SERVICE])];
  const response = await deps.fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    signal: AbortSignal.timeout(30000),
    body: JSON.stringify({
      model: AI_MATURE_MODEL,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: JSON.stringify({ services, post: postText.slice(0, 4000) }) },
      ],
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "lead_service_context",
          strict: true,
          schema: {
            type: "object",
            additionalProperties: false,
            properties: {
              service: { type: "string", enum: services },
              context: { type: "string" },
            },
            required: ["service", "context"],
          },
        },
      },
    }),
  });
  const body = (await response.json().catch(() => null)) as {
    choices?: { message?: { content?: string | null } }[];
    error?: { message?: string };
  } | null;
  if (!response.ok) {
    throw new Error(body?.error?.message ?? `OpenAI request failed (${response.status})`);
  }
  const text = body?.choices?.[0]?.message?.content ?? "";
  const parsed = JSON.parse(text) as { service?: unknown; context?: unknown };
  const service = typeof parsed.service === "string" ? parsed.service.trim() : "";
  const context = typeof parsed.context === "string" ? parsed.context.trim().slice(0, 300) : "";
  if (!services.includes(service) || !context) throw new Error("OpenAI gave no usable answer");
  return { service, context };
}

/** Same payload the browser sends after a Forward (src/lib/google-sheets-sync.ts). */
export function sheetsPayload(
  lead: Record<string, unknown> & { id: string },
  now: Date,
): Record<string, unknown> {
  return {
    type: "INSERT",
    action: "INSERT",
    record: lead,
    lead,
    old_record: lead,
    old_lead: lead,
    leadId: lead.id,
    customer_number: lead.customer_number ?? null,
    customer_name: lead.customer_name ?? null,
    timestamp: now.toISOString(),
  };
}

export type RunSummary = {
  looked: number;
  forwarded: number;
  leftForTeam: number;
  stopped?: string;
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

/** One run: look at a few leads, forward or leave each one. */
export async function runBot(deps: BotDeps): Promise<RunSummary> {
  const summary: RunSummary = { looked: 0, forwarded: 0, leftForTeam: 0 };
  const settings = await deps.store.settings();
  if (!settings.enabled) return { ...summary, stopped: "off" };

  const leads = await deps.store.candidates(AI_MATURE_BATCH);
  let choices: string[] | null = null;
  for (const lead of leads) {
    const snapshot = snapshotOf(lead);
    const decision = decide(lead, settings);
    if (decision.action === "human_review") {
      await deps.store.record(lead.raw_lead_cache_id, decision.reason, snapshot);
      summary.looked++;
      summary.leftForTeam++;
      continue;
    }
    if (!lead.post_text?.trim()) {
      await deps.store.record(lead.raw_lead_cache_id, "no_post_text", snapshot);
      summary.looked++;
      summary.leftForTeam++;
      continue;
    }

    let filled: { service: string; context: string };
    try {
      choices ??= await deps.store.serviceChoices();
      filled = await serviceAndContext(deps, lead.post_text, choices);
    } catch (err) {
      // Nothing recorded: the lead is tried again on the next run.
      deps.log?.({ component: "ai-mature-bot", error: (err as Error).message });
      return { ...summary, stopped: "ai_unavailable" };
    }

    const reply = await deps.store.forward(
      lead.raw_lead_cache_id,
      decision.phone,
      filled.service,
      filled.context,
      { ...snapshot, lineStatus: decision.lineStatus },
    );
    if (!reply.ok) {
      if (reply.reason === "limit_reached" || reply.reason === "off") {
        return { ...summary, stopped: reply.reason };
      }
      if (reply.reason !== "taken" && reply.reason !== "already_decided") {
        summary.looked++;
        summary.leftForTeam++;
      }
      continue;
    }
    summary.looked++;
    summary.forwarded++;
    await syncSheet(deps, {
      id: reply.qualifiedLeadId,
      customer_name: reply.customerName,
      customer_number: reply.customerNumber,
      customer_number_2: null,
      service: filled.service,
      main_area: reply.area,
      sub_area: reply.area,
      context: filled.context,
      requirement_1: lead.post_text,
      created_at: new Date().toISOString(),
      is_important: false,
      pinned_important: false,
      cs_status: "new",
    });
  }
  return summary;
}

async function syncSheet(deps: BotDeps, lead: Record<string, unknown> & { id: string }) {
  try {
    const url = await deps.store.sheetsWebhook();
    if (!url) return;
    await deps.fetch(url, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(sheetsPayload(lead, new Date())),
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    // The lead is forwarded either way; the sheet is a copy.
    deps.log?.({ component: "ai-mature-bot", sheets: (err as Error).message });
  }
}

/** The Edge Function: POST with the cron key only. */
export function createAiMatureBotHandler(deps: BotDeps) {
  return async (req: Request): Promise<Response> => {
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const expected = deps.env("LEAD_ENRICHMENT_KEY");
    const provided = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!expected || !provided || !sameSecret(provided, expected)) {
      return json({ error: "Unauthorized" }, 401);
    }
    try {
      const summary = await runBot(deps);
      deps.log?.({ component: "ai-mature-bot", ...summary });
      return json(summary);
    } catch (err) {
      deps.log?.({ component: "ai-mature-bot", error: (err as Error).message });
      return json({ error: "Run failed" }, 500);
    }
  };
}
