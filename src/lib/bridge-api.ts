// The Bridge's side door to the CRM (POST /api/public/bridge). A PC connects
// with a one-time code an admin made, and from then on sends its own key. Runs,
// limits and access rules live in the auto_run migration.
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { fileSet, release } from "./bridge-files";

const MAX_BYTES = 1024 * 1024;

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("pair"), code: z.string().trim().min(8).max(40) }),
  z.object({
    action: z.literal("sync"),
    items: z.array(z.record(z.unknown())).max(500).default([]),
    events: z.array(z.record(z.unknown())).max(500).default([]),
    pause: z
      .object({
        run_id: z.string().uuid(),
        reason: z.string(),
        retry_minutes: z.number().int().positive().optional(),
      })
      .nullish(),
    status: z.record(z.unknown()).default({}),
  }),
  z.object({ action: z.literal("release") }),
  z.object({ action: z.literal("files"), kind: z.enum(["jellyjar", "bridge"]) }),
]);

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const refused = () => json({ error: "This PC is not connected to the CRM." }, 401);

export async function handleBridgePost(request: Request): Promise<Response> {
  const text = await request.text();
  if (text.length > MAX_BYTES) return json({ error: "Too large." }, 413);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return json({ error: "Not readable." }, 400);
  }
  const parsed = Body.safeParse(raw);
  if (!parsed.success) return json({ error: "Not understood." }, 400);
  const body = parsed.data;
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");

  try {
    if (body.action === "pair") {
      const key = randomBytes(32).toString("base64url");
      const { data, error } = await supabaseAdmin.rpc("bridge_pair", {
        p_code: body.code,
        p_key: key,
      });
      if (error) throw new Error(error.message);
      return data
        ? json({ key, pc: data })
        : json({ error: "The code is wrong or too old. Press Connect again." }, 400);
    }

    const key = /^Bearer ([\w-]{20,100})$/.exec(request.headers.get("Authorization") ?? "")?.[1];
    if (!key) return refused();
    if (body.action === "sync") {
      const { action: _action, ...report } = body;
      const { data, error } = await supabaseAdmin.rpc("bridge_sync", {
        p_key: key,
        p_report: report as never,
      });
      if (error) throw new Error(error.message);
      return data ? json(data) : refused();
    }
    const { data: known, error } = await supabaseAdmin.rpc("bridge_key_valid", { p_key: key });
    if (error) throw new Error(error.message);
    if (!known) return refused();
    if (body.action === "release") return json(await release());
    const files = await fileSet(body.kind);
    return files ? json(files) : json({ error: "There is no file to install." }, 404);
  } catch (error) {
    console.error(`[Bridge] ${body.action}:`, error instanceof Error ? error.message : error);
    return json({ error: "The CRM had a problem." }, 500);
  }
}
