const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, X-Webhook-Secret, X-Webhook-Token, X-Api-Key, X-Requested-With, Accept, Origin",
  "Access-Control-Max-Age": "86400",
};

import { extractNextdoorPostId, canonicalizeLeadLink } from "./lead-link-canonicalizer";
import { formatPhone } from "./crm-lite";
import { extractPostPhone } from "./post-phone";
import { cleanCapture } from "./capture-cleanup";
import {
  findKnownPostIds,
  isProfileLink,
  markReposts,
  markSameLink,
  type CapturedLead,
} from "./nextdoor-duplicates";
import { heartbeatFromBody, unnamedReportFromBody } from "./extension-heartbeat";

const SCHEMA_VERSION = "2026-04-08.nd.v1";

interface ExtRow {
  accountName?: string;
  subArea?: string;
  postDateTime?: string;
  postText?: string;
  profileLink?: string;
  postLink?: string;
  finalLink?: string;
  capturedDate?: string;
  capturedTime?: string;
  captureDateTime?: string;
  accountArea?: string;
  incogAccount?: string;
  postId?: string;
  sourceMode?: string;
  linkStatus?: string;
  linkAttempts?: number;
  [key: string]: unknown;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

function textField(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 200) : "";
}

// Where the extension found the post: the search query from the page URL and
// the include keyword that let it through ("include_keyword:handyman"). Kept
// so searches and keywords can be ranked by how many leads they forward.
export function captureSource(row: ExtRow): Record<string, string> {
  const source: Record<string, string> = {};
  const mode = textField(row.sourceMode);
  if (mode) source["Source Mode"] = mode;

  const pageUrl = textField(row.capturedFromUrl) || textField(row.url) || textField(row.pageUrl);
  if (pageUrl) {
    try {
      const query = textField(new URL(pageUrl).searchParams.get("query"));
      if (query) source["Search Query"] = query;
    } catch {
      // not a URL; nothing to record
    }
  }

  const reason = textField(row.matchedReason);
  const keyword = reason.startsWith("include_keyword:")
    ? reason.slice("include_keyword:".length).trim()
    : "";
  if (keyword) source["Matched Keyword"] = keyword;
  return source;
}

function profileLinkOf(row: ExtRow): string {
  const link = textField(row.profileLink);
  return /nextdoor\.com\/profile\//i.test(link) ? canonicalizeLeadLink(link) || "" : "";
}

function toSheetRow(row: ExtRow): Record<string, string> {
  const profileLink = profileLinkOf(row);
  return {
    ...captureSource(row),
    ...(profileLink ? { "Profile Link": profileLink } : {}),
    ...cleanCapture({
      name: row.accountName || (row["Account Name"] as string) || "",
      neighborhood: row.subArea || (row["Sub Area / Neighborhood"] as string) || "",
    }),
    "Posted Date & Time": row.postDateTime || (row["Posted Date & Time"] as string) || "",
    "Post Text": row.postText || (row["Post Text"] as string) || "",
    "Lead Link":
      row.finalLink || row.postLink || row.profileLink || (row["Lead Link"] as string) || "",
    "Captured Date (UTC)": row.capturedDate || (row["Captured Date (UTC)"] as string) || "",
    "Captured Time (UTC)": row.capturedTime || (row["Captured Time (UTC)"] as string) || "",
    "Account Area": row.accountArea || (row["Account Area"] as string) || "",
    "Incog Account": row.incogAccount || (row["Incog Account"] as string) || "",
  };
}

/** The ID JellyJar uses for this row. Answers must repeat it unchanged. */
function clientKey(row: ExtRow): string {
  if (row.postId) return row.postId;
  if (row.finalLink) return row.finalLink;
  if (row.postLink) return row.postLink;
  const name = row.accountName || (row["Account Name"] as string) || "";
  const posted = row.postDateTime || (row["Posted Date & Time"] as string) || "";
  const text = row.postText || (row["Post Text"] as string) || "";
  return `${name}|${posted}|${text.slice(0, 40)}`;
}

/**
 * The unique key in the database. One Nextdoor post is one key, whatever its
 * link ends with, so the database itself refuses a copy sent at the same moment.
 */
function storageKey(row: ExtRow, postId: string | null): string {
  if (postId) return `post:${postId}`;
  const key = clientKey(row);
  // A profile link is the customer: two posts by one customer are two leads.
  if (!isProfileLink(key)) return key;
  return `${key}|${row.postText || (row["Post Text"] as string) || ""}`.slice(0, 500);
}

function capturedIso(row: ExtRow): string | null {
  const source =
    row.captureDateTime || row.capturedDate || row["Captured Date (UTC)"] || row["Captured Date"];
  if (!source) return new Date().toISOString(); // Fallback to current time so it stays at the top
  const time = Date.parse(String(source));
  return Number.isNaN(time) ? new Date().toISOString() : new Date(time).toISOString();
}

async function loadSupabaseAdmin() {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin;
}

function errorReason(error: unknown) {
  return error instanceof Error ? error.message : "server_error";
}

async function logWebhookActivity(action: string, metadata: Record<string, unknown>) {
  try {
    const supabaseAdmin = await loadSupabaseAdmin();
    await supabaseAdmin.from("activity_logs").insert({
      actor_id: null,
      actor_name: "Nextdoor Scraper Webhook",
      actor_role: "system",
      action,
      entity_type: "raw_lead_cache",
      metadata: metadata as never,
    });
  } catch (err) {
    console.error("[Nextdoor webhook] Failed to log activity:", err);
  }
}

type AdminClient = Awaited<ReturnType<typeof loadSupabaseAdmin>>;

// A neighbor who posts again keeps their number: reuse the phone saved on an
// earlier lead from the same Nextdoor profile. Only exact profile links count,
// never name or neighborhood, and a profile with two different saved numbers
// is left for the operator.
async function fillPhonesFromEarlierLeads(
  supabaseAdmin: AdminClient,
  rows: Array<{ phone: string | null; data: Record<string, string> }>,
) {
  const waiting = rows.filter((r) => !r.phone && r.data["Profile Link"]);
  const links = Array.from(new Set(waiting.map((r) => r.data["Profile Link"])));
  if (!links.length) return;
  const { data: earlier, error } = await supabaseAdmin
    .from("raw_lead_cache")
    .select('phone, profile:data->>"Profile Link"')
    .in("data->>Profile Link", links)
    .not("phone", "is", null)
    .limit(500);
  if (error || !earlier) return;

  const phonesByProfile = new Map<string, Set<string>>();
  for (const rec of earlier as unknown as Array<{ phone: string | null; profile: string | null }>) {
    const phone = formatPhone(rec.phone);
    if (!rec.profile || phone.replace(/\D/g, "").length !== 10) continue;
    const set = phonesByProfile.get(rec.profile) ?? new Set<string>();
    set.add(phone);
    phonesByProfile.set(rec.profile, set);
  }
  for (const row of waiting) {
    const phones = phonesByProfile.get(row.data["Profile Link"]);
    if (phones?.size !== 1) continue;
    row.phone = [...phones][0];
    row.data["Phone Source"] = "Earlier lead, same profile";
  }
}

async function recordHeartbeat(body: Record<string, unknown>) {
  const heartbeat = heartbeatFromBody(body);
  const unnamed = heartbeat ? null : unnamedReportFromBody(body);
  if (!heartbeat && !unnamed) return;
  try {
    const supabaseAdmin = await loadSupabaseAdmin();
    const { error } = heartbeat
      ? await supabaseAdmin.rpc("record_extension_heartbeat", {
          p_incog_account: heartbeat.incogAccount,
          p_version: heartbeat.version,
          p_account_area: heartbeat.accountArea,
          p_captures: heartbeat.captures,
        })
      : await supabaseAdmin.rpc("record_unnamed_extension_report", {
          p_version: unnamed!.version,
          p_captures: unnamed!.captures,
        });
    if (error) console.warn("[Nextdoor webhook] heartbeat not recorded:", error.message);
  } catch (error) {
    console.warn("[Nextdoor webhook] heartbeat not recorded:", errorReason(error));
  }
}

function isLegacyExtensionRequest(
  request: Request,
  body: Record<string, unknown>,
  bodyParsed: boolean,
) {
  if (!bodyParsed || body.schemaVersion !== SCHEMA_VERSION) return false;

  const action = String(body.action ?? "");
  if (action !== "test_connection" && action !== "append_rows") return false;

  const origin = request.headers.get("Origin") || request.headers.get("origin") || "";
  const isBrowserExtension =
    origin.startsWith("chrome-extension://") || origin.startsWith("moz-extension://");

  return isBrowserExtension;
}

export function handleNextdoorLeadsOptions() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function handleNextdoorLeadsPost(request: Request) {
  try {
    // Fail-closed: require the secret env var to be present. Prefer
    // NEXTDOOR_WEBHOOK_SECRET; fall back to WEBHOOK_SECRET for legacy setups.
    const webhookSecret = process.env.NEXTDOOR_WEBHOOK_SECRET || process.env.WEBHOOK_SECRET;
    // Accept the secret from any of the historical locations the extension
    // has used, so older builds keep working without a URL/config change:
    //   - X-Webhook-Secret / X-Webhook-Token / X-Api-Key headers
    //   - Authorization: Bearer <secret>
    //   - ?secret= / ?token= / ?key= query params
    //   - body fields: secret / token / apiKey / webhookSecret
    const url = new URL(request.url);
    const authHeader =
      request.headers.get("Authorization") || request.headers.get("authorization") || "";
    const bearer = authHeader.toLowerCase().startsWith("bearer ")
      ? authHeader.slice(7).trim()
      : authHeader.trim(); // some extensions send the raw secret with no "Bearer " prefix

    // Parse body once — we may need it for both auth and payload processing.
    let body: Record<string, unknown> = {};
    let bodyParsed = false;
    try {
      body = (await request.json()) as Record<string, unknown>;
      bodyParsed = true;
    } catch {
      // Non-JSON or empty body — that's fine for auth (secret may be in header/query).
    }

    const bodySecret =
      (typeof body.secret === "string" && body.secret) ||
      (typeof body.token === "string" && body.token) ||
      (typeof body.apiKey === "string" && body.apiKey) ||
      (typeof body.webhookSecret === "string" && body.webhookSecret) ||
      "";

    const requestSecret =
      request.headers.get("X-Webhook-Secret") ||
      request.headers.get("x-webhook-secret") ||
      request.headers.get("X-Webhook-Token") ||
      request.headers.get("x-webhook-token") ||
      request.headers.get("X-Api-Key") ||
      request.headers.get("x-api-key") ||
      bearer ||
      url.searchParams.get("secret") ||
      url.searchParams.get("token") ||
      url.searchParams.get("key") ||
      bodySecret ||
      "";

    if (!webhookSecret) {
      console.error("[Nextdoor webhook] NEXTDOOR_WEBHOOK_SECRET is not configured");
      await logWebhookActivity("webhook_misconfigured", { reason: "secret_env_missing" });
      return json({ ok: false, reason: "server_misconfigured" }, 500);
    }

    const legacyExtensionAccepted =
      !requestSecret && isLegacyExtensionRequest(request, body, bodyParsed);

    let secretsMatch = legacyExtensionAccepted;
    if (requestSecret) {
      const a = Buffer.from(requestSecret);
      const b = Buffer.from(webhookSecret);
      if (a.length === b.length) {
        try {
          const { timingSafeEqual } = await import("crypto");
          secretsMatch = timingSafeEqual(a, b);
        } catch {
          secretsMatch = requestSecret === webhookSecret;
        }
      }
    }

    if (legacyExtensionAccepted) {
      await logWebhookActivity("webhook_legacy_extension_auth_accepted", {
        action: String(body.action ?? ""),
        origin: request.headers.get("Origin") || request.headers.get("origin") || "",
      });
    }

    if (!secretsMatch) {
      // Diagnostic: log which header/body keys arrived (names only, never values),
      // so we can pinpoint where the extension is putting the secret.
      const headerKeys: string[] = [];
      request.headers.forEach((_v, k) => headerKeys.push(k));
      const bodyKeys = bodyParsed ? Object.keys(body).slice(0, 30) : [];
      const queryKeys = Array.from(url.searchParams.keys());
      await logWebhookActivity("webhook_auth_failed", {
        reason: "secret_mismatch",
        received_present: !!requestSecret,
        header_keys: headerKeys,
        body_keys: bodyKeys,
        query_keys: queryKeys,
        authorization_present: !!authHeader,
        origin: request.headers.get("Origin") || request.headers.get("origin") || "",
      });
      return json({ ok: false, reason: "unauthorized" }, 401);
    }

    if (!bodyParsed) {
      await logWebhookActivity("webhook_parse_failed", { reason: "invalid_json" });

      return json({ ok: false, reason: "invalid_json" }, 400);
    }

    if (body.schemaVersion !== SCHEMA_VERSION) {
      await logWebhookActivity("webhook_schema_mismatch", {
        received: body.schemaVersion,
        expected: SCHEMA_VERSION,
      });
      return json({ ok: false, reason: "unsupported_schema_version" }, 400);
    }

    const action = String(body.action ?? "");

    // Which JellyJar this profile runs (Browser Profiles shows it). Never
    // blocks the request: a failure here only costs the report.
    await recordHeartbeat(body);

    if (action === "test_connection") {
      const supabaseAdmin = await loadSupabaseAdmin();
      const { error } = await supabaseAdmin
        .from("raw_lead_cache")
        .select("row_key", { count: "exact", head: true });
      if (error) {
        await logWebhookActivity("webhook_test_connection_failed", { error: error.message });
        return json({ schemaVersion: SCHEMA_VERSION, ok: false, reason: error.message }, 500);
      }
      await logWebhookActivity("webhook_test_connection_success", {});
      return json({ schemaVersion: SCHEMA_VERSION, ok: true, status: "ok" });
    }

    if (action !== "append_rows") {
      await logWebhookActivity("webhook_unknown_action", { action });
      return json({ ok: false, reason: "unknown_action" }, 400);
    }

    const rawRows = Array.isArray(body.rows) ? (body.rows as ExtRow[]) : [];
    if (rawRows.length === 0) {
      await logWebhookActivity("webhook_no_rows", {});
      return json({ ok: false, reason: "no_rows" }, 400);
    }
    if (rawRows.length > 500) {
      await logWebhookActivity("webhook_too_many_rows", { count: rawRows.length });
      return json({ ok: false, reason: "too_many_rows" }, 400);
    }

    const supabaseAdmin = await loadSupabaseAdmin();
    const clientKeys = new Map<string, string>();
    const leads: CapturedLead[] = [];
    const repeatedIds: string[] = [];
    for (const row of rawRows) {
      const postLink = [row.finalLink, row.postLink].find((l) => l && !isProfileLink(l)) || null;
      const postId = extractNextdoorPostId(postLink);
      const key = storageKey(row, postId);
      if (clientKeys.has(key)) {
        repeatedIds.push(clientKey(row));
        continue;
      }
      clientKeys.set(key, clientKey(row));
      const data = toSheetRow(row);
      const postPhone = extractPostPhone(data["Post Text"]);
      if (postPhone) data["Phone Source"] = "Post text";
      leads.push({
        row_key: key,
        data,
        phone: postPhone,
        lead: null,
        captured_at: capturedIso(row),
        lead_link: postLink || row.profileLink || row.finalLink || null,
        sheet_row: null,
        canonical_post_id: postId,
        canonical_lead_link: canonicalizeLeadLink(postLink),
        duplicate_detected: false,
        duplicate_reason: null,
        duplicate_match_type: null,
        duplicate_key: null,
        duplicate_of_raw_lead_id: null,
        duplicate_of_qualified_lead_id: null,
        duplicate_snapshot: null,
      });
    }

    const chunkSize = 100;
    const acceptedIds: string[] = [];
    const dbSkippedIds: string[] = [];
    const postIdSkippedIds: string[] = [];

    for (let index = 0; index < leads.length; index += chunkSize) {
      const slice = leads.slice(index, index + chunkSize);

      // A post we already have: nobody needs to review it, so it isn't saved.
      // It is reported back as skipped, and JellyJar marks it as sent.
      const known = await findKnownPostIds(supabaseAdmin, slice);
      const fresh = slice.filter((l) => !l.canonical_post_id || !known.has(l.canonical_post_id));
      for (const lead of slice) {
        if (!fresh.includes(lead)) postIdSkippedIds.push(clientKeys.get(lead.row_key)!);
      }
      if (!fresh.length) continue;

      // Less certain matches are saved, in the Duplicate section, for a person.
      await markSameLink(supabaseAdmin, fresh);
      const sameRequest = await markReposts(supabaseAdmin, fresh);
      await fillPhonesFromEarlierLeads(supabaseAdmin, fresh);

      // Only rows that were really inserted come back. A post that another
      // request saved since the check above is refused by the unique row_key.
      const { data: inserted, error } = await supabaseAdmin
        .from("raw_lead_cache")
        .upsert(fresh, { onConflict: "row_key", ignoreDuplicates: true })
        .select("row_key");

      if (error) {
        await logWebhookActivity("webhook_upsert_failed", { error: error.message });
        return json({ ok: false, reason: error.message }, 500);
      }

      const insertedKeys = new Set((inserted ?? []).map((r) => r.row_key));
      for (const lead of fresh) {
        const id = clientKeys.get(lead.row_key)!;
        if (insertedKeys.has(lead.row_key)) acceptedIds.push(id);
        else dbSkippedIds.push(id);
      }

      // Reposts inside one request: link them to the first one, now it has an ID.
      const refs = sameRequest.filter((ref) => insertedKeys.has(ref.row_key));
      if (refs.length > 0) {
        const { data: firstRows } = await supabaseAdmin
          .from("raw_lead_cache")
          .select("id, row_key")
          .in("row_key", [...new Set(refs.map((ref) => ref.first_row_key))]);
        const keyToId = new Map((firstRows ?? []).map((r) => [r.row_key, r.id as string]));
        for (const ref of refs) {
          const firstId = keyToId.get(ref.first_row_key);
          if (!firstId) continue;
          await supabaseAdmin
            .from("raw_lead_cache")
            .update({ duplicate_of_raw_lead_id: firstId })
            .eq("row_key", ref.row_key)
            .is("duplicate_of_raw_lead_id", null);
        }
      }
    }

    const skippedIds = [...dbSkippedIds, ...postIdSkippedIds, ...repeatedIds];

    await logWebhookActivity("webhook_success", {
      added: acceptedIds.length,
      skipped: skippedIds.length,
      duplicate_keys: repeatedIds.length,
      db_skipped_keys: dbSkippedIds.length,
      post_id_skipped_keys: postIdSkippedIds.length,
    });

    return json({
      schemaVersion: SCHEMA_VERSION,
      ok: true,
      status: "ok",
      added: acceptedIds.length,
      acceptedIds,
      skippedIds,
      skippedReasons: skippedIds.length > 0 ? { duplicate: skippedIds.length } : {},
    });
  } catch (error) {
    console.error("[Nextdoor webhook]", error);
    await logWebhookActivity("webhook_fatal_error", {
      message: error instanceof Error ? error.message : String(error),
    });
    return json({ schemaVersion: SCHEMA_VERSION, ok: false, reason: errorReason(error) }, 500);
  }
}
