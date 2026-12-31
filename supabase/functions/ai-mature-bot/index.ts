// AI mature bot. Called every 2 minutes by pg_cron (ai-mature-bot) while the
// bot is on. The flow and the rules are in ../_shared/ai-mature-bot.ts; this
// file only talks to the database with the service role.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import {
  type BotSettings,
  type Candidate,
  createAiMatureBotHandler,
  type ForwardReply,
} from "../_shared/ai-mature-bot.ts";
import { meteredFetch, usageRecorder } from "../_shared/openai-usage.ts";

const url = Deno.env.get("SUPABASE_URL");
const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const db =
  url && key
    ? createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
    : null;

function need() {
  if (!db) throw new Error("Backend configuration unavailable");
  return db;
}

Deno.serve(
  createAiMatureBotHandler({
    env: (name) => Deno.env.get(name),
    fetch: meteredFetch("ai_mature", usageRecorder(url, key)),
    log: (entry) => console.log(JSON.stringify(entry)),
    store: {
      async settings(): Promise<BotSettings> {
        const { data, error } = await need()
          .from("shared_state")
          .select("value")
          .eq("key", "ai_mature_bot")
          .maybeSingle();
        if (error) throw error;
        const value = (data?.value ?? {}) as {
          enabled?: unknown;
          matches?: unknown;
          userId?: unknown;
        };
        const matches = Array.isArray(value.matches)
          ? value.matches.filter((m): m is string => typeof m === "string")
          : ["Strong"];
        return { enabled: value.enabled === true && typeof value.userId === "string", matches };
      },

      async candidates(limit) {
        const { data, error } = await need().rpc("ai_mature_candidates", { p_limit: limit });
        if (error) throw error;
        return (data ?? []) as Candidate[];
      },

      async serviceChoices() {
        const { data, error } = await need().rpc("ai_mature_service_choices");
        if (error) throw error;
        return Array.isArray(data) ? (data as string[]) : [];
      },

      async record(rawId, reason, snapshot) {
        const { error } = await need().rpc("ai_mature_record", {
          p_raw_id: rawId,
          p_reason: reason,
          p_snapshot: snapshot,
        });
        if (error) throw error;
      },

      async forward(rawId, phone, service, context, snapshot) {
        const { data, error } = await need().rpc("ai_mature_forward", {
          p_raw_id: rawId,
          p_phone: phone,
          p_service: service,
          p_context: context,
          p_snapshot: snapshot,
        });
        if (error) throw error;
        return data as ForwardReply;
      },

      async sheetsWebhook() {
        const { data, error } = await need()
          .from("shared_state")
          .select("value")
          .eq("key", "google_sheets_sync_config")
          .maybeSingle();
        if (error) throw error;
        const cfg = (data?.value ?? {}) as { webhookUrl?: unknown; autoSync?: unknown };
        if (cfg.autoSync === false) return null;
        const hook = typeof cfg.webhookUrl === "string" ? cfg.webhookUrl.trim() : "";
        return hook.startsWith("https://script.google.com/") ? hook : null;
      },
    },
  }),
);
