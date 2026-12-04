import { createFileRoute } from "@tanstack/react-router";

// Called every minute by pg_cron (see the raw_leads_ai_sweep migration) so new
// raw leads get their AI Yes/No without a Raw Leads page being open.
// Protected by RAW_LEADS_AI_SWEEP_SECRET, sent as "Authorization: Bearer ...".

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function secretMatches(request: Request) {
  const expected = process.env.RAW_LEADS_AI_SWEEP_SECRET;
  if (!expected) return false;
  const header = request.headers.get("authorization") || "";
  const given = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  const { timingSafeEqual } = await import("crypto");
  return timingSafeEqual(a, b);
}

export const Route = createFileRoute("/api/public/raw-leads-ai-sweep")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (!process.env.RAW_LEADS_AI_SWEEP_SECRET) {
          return json({ ok: false, reason: "server_misconfigured" }, 500);
        }
        if (!(await secretMatches(request))) {
          return json({ ok: false, reason: "unauthorized" }, 401);
        }
        try {
          const { runRawLeadAiSweep } = await import("@/lib/raw-leads-ai.functions");
          return json({ ok: true, ...(await runRawLeadAiSweep()) });
        } catch (error) {
          console.error("[raw-leads-ai-sweep]", error);
          return json(
            { ok: false, reason: error instanceof Error ? error.message : "server_error" },
            500,
          );
        }
      },
    },
  },
});
