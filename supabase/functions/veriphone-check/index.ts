// Checks one phone number with Veriphone (line type and carrier), for the Raw
// Leads Forward dialog. The key lives only in the VERIPHONE_API_KEY Edge
// Function secret; without it the function answers "not_configured" and the
// app shows nothing. Each number is checked once and cached in
// public.phone_line_checks; new checks stop at VERIPHONE_MONTHLY_LIMIT
// (default 1000) per UTC month.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import {
  describeLineCheck,
  isFresh,
  monthlyLimit,
  monthStart,
  parseVeriphone,
  usDigits,
  VERIPHONE_ENDPOINT,
  type LineCheck,
} from "../_shared/veriphone.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
const roles = ["admin", "sub_admin", "scraping", "maturing", "acc_handler"];

function result(check: LineCheck, cached: boolean) {
  return { status: "checked", cached, ...check, ...describeLineCheck(check) };
}

export async function handleVeriphoneCheck(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const token = (req.headers.get("authorization") ?? "").match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return json({ error: "Sign in required" }, 401);
  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("SERVICE_ROLE_KEY");
  if (!url || !serviceKey) return json({ error: "Backend configuration unavailable" }, 503);
  const db = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: auth, error: authError } = await db.auth.getUser(token);
  if (authError || !auth.user) return json({ error: "Invalid or expired session" }, 401);
  const { data: roleRows, error: roleError } = await db
    .from("user_roles")
    .select("role")
    .eq("user_id", auth.user.id)
    .in("role", roles);
  if (roleError) return json({ error: "Could not verify permissions" }, 503);
  if (!roleRows?.length) return json({ error: "Raw Leads access required" }, 403);

  let body: Record<string, unknown>;
  try {
    const raw = await req.text();
    if (raw.length > 512) return json({ error: "Request too large" }, 413);
    body = JSON.parse(raw);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
  } catch {
    return json({ error: "Invalid request" }, 400);
  }
  const digits = usDigits(body.phone);
  if (!digits) return json({ status: "invalid_format" });

  const now = new Date();
  const { data: cached, error: cacheError } = await db
    .from("phone_line_checks")
    .select("digits, phone_valid, phone_type, carrier, phone_region, checked_at")
    .eq("digits", digits)
    .maybeSingle();
  if (cacheError) return json({ error: "Could not read saved checks" }, 503);
  if (cached && isFresh(cached.checked_at, now)) return json(result(cached as LineCheck, true));

  const apiKey = Deno.env.get("VERIPHONE_API_KEY");
  if (!apiKey) return json({ status: "not_configured" });

  const limit = monthlyLimit(Deno.env.get("VERIPHONE_MONTHLY_LIMIT"));
  const { count, error: countError } = await db
    .from("phone_line_checks")
    .select("digits", { count: "exact", head: true })
    .gte("checked_at", monthStart(now));
  if (countError) return json({ error: "Could not read saved checks" }, 503);
  if ((count ?? 0) >= limit) return json({ status: "limit_reached", limit });

  let response: Response;
  try {
    const query = new URLSearchParams({ phone: `+1${digits}`, default_country: "US" });
    response = await fetch(`${VERIPHONE_ENDPOINT}?${query}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    return json({ status: "unavailable" });
  }
  if (response.status === 402) return json({ status: "limit_reached", limit });
  if (response.status === 401 || response.status === 403) return json({ status: "key_rejected" });
  if (!response.ok) return json({ status: "unavailable" });

  const check = parseVeriphone(await response.json().catch(() => null), digits, now);
  if (!check) return json({ status: "unavailable" });
  const { error: saveError } = await db
    .from("phone_line_checks")
    .upsert({ ...check, checked_by: auth.user.id }, { onConflict: "digits" });
  if (saveError) console.error("[veriphone-check] cache write failed", saveError.message);
  return json(result(check, false));
}

Deno.serve(handleVeriphoneCheck);
