import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";

// The duplicate rules for posts that arrive from JellyJar. In short:
//   same post ID                              -> the same post, never saved twice
//   same person, area and text within 7 days  -> a repost, saved in Duplicate
//   same person, any other text               -> a new lead
// See docs/duplicate-handling.md.

type AdminClient = SupabaseClient<Database>;

export const REPOST_WINDOW_DAYS = 7;
/** Shorter posts ("Need a handyman") say too little to call them a repost. */
export const REPOST_MIN_TEXT = 30;

export interface CapturedLead {
  row_key: string;
  data: Record<string, string>;
  phone: string | null;
  lead: null;
  captured_at: string | null;
  lead_link: string | null;
  sheet_row: null;
  canonical_post_id: string | null;
  canonical_lead_link: string | null;
  duplicate_detected: boolean;
  duplicate_reason: string | null;
  duplicate_match_type: string | null;
  duplicate_key: string | null;
  duplicate_of_raw_lead_id: string | null;
  duplicate_of_qualified_lead_id: string | null;
  duplicate_snapshot: Record<string, string | null> | null;
}

/** A profile link names the customer, not the post. */
export function isProfileLink(link: string | null | undefined): boolean {
  return /nextdoor\.com\/profile\//i.test(link ?? "");
}

function normalize(value: string | null | undefined): string {
  return (value || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Same person, area and full text. Null when the post says too little to judge. */
export function repostKey(data: Record<string, string> | null | undefined): string | null {
  const name = normalize(data?.["Account Name"]);
  const area = normalize(data?.["Sub Area / Neighborhood"]);
  const text = normalize(data?.["Post Text"]);
  if (!name || !area || text.length < REPOST_MIN_TEXT) return null;
  return `${name}|${area}|${text}`;
}

const LOCATIONS: Record<string, string> = {
  forwarded: "Forwarded",
  wrong: "Wrong Post",
  not_found: "Number Not Found",
  duplicate: "Duplicate",
  set_aside: "Set aside",
};

interface StoredLead {
  id?: string;
  data: Record<string, string> | null;
  category?: string | null;
  captured_at?: string | null;
  assigned_myself_at?: string | null;
  canonical_post_id?: string | null;
  canonical_lead_link?: string | null;
}

// Kept on the copy, for when the first lead is deleted later.
function snapshotOf(lead: StoredLead): Record<string, string | null> {
  const category = (lead.category || "").toLowerCase();
  return {
    source: "raw",
    account_name: lead.data?.["Account Name"] ?? null,
    sub_area: lead.data?.["Sub Area / Neighborhood"] ?? null,
    posted_date_time: lead.data?.["Posted Date & Time"] ?? null,
    post_text: lead.data?.["Post Text"] ?? null,
    original_category: lead.category ?? null,
    original_location: category
      ? (LOCATIONS[category] ?? category)
      : lead.assigned_myself_at
        ? "Assigned Myself"
        : "New",
    canonical_post_id: lead.canonical_post_id ?? null,
    canonical_lead_link: lead.canonical_lead_link ?? null,
    captured_at: lead.captured_at ?? null,
  };
}

// A failed check must stop the save: "I couldn't look" is not "there is none".
function rowsOrThrow<T>(
  what: string,
  result: { data: unknown; error: { message: string } | null },
): T[] {
  if (result.error) throw new Error(`Duplicate check failed (${what}): ${result.error.message}`);
  return (result.data ?? []) as T[];
}

function present(values: Array<string | null>): string[] {
  return [...new Set(values.filter((value): value is string => !!value))];
}

/** The post IDs that are already saved as a raw lead or forwarded to CS. */
export async function findKnownPostIds(
  client: AdminClient,
  leads: CapturedLead[],
): Promise<Set<string>> {
  const ids = present(leads.map((lead) => lead.canonical_post_id));
  if (!ids.length) return new Set();
  const [raw, forwarded] = await Promise.all([
    client.from("raw_lead_cache").select("canonical_post_id").in("canonical_post_id", ids),
    client.from("qualified_leads").select("canonical_post_id").in("canonical_post_id", ids),
  ]);
  type Found = { canonical_post_id: string };
  return new Set(
    [...rowsOrThrow<Found>("post ID", raw), ...rowsOrThrow<Found>("CS post ID", forwarded)].map(
      (row) => row.canonical_post_id,
    ),
  );
}

/** Posts without a Nextdoor post ID: the same link goes to Duplicate for review. */
export async function markSameLink(client: AdminClient, leads: CapturedLead[]): Promise<void> {
  const waiting = leads.filter((lead) => !lead.canonical_post_id && lead.canonical_lead_link);
  const links = present(waiting.map((lead) => lead.canonical_lead_link));
  if (!links.length) return;
  const stored = rowsOrThrow<StoredLead & { id: string; row_key: string }>(
    "link",
    await client
      .from("raw_lead_cache")
      .select(
        "id, row_key, data, category, captured_at, assigned_myself_at, canonical_post_id, canonical_lead_link",
      )
      .in("canonical_lead_link", links),
  );
  for (const lead of waiting) {
    const first = stored.find(
      (row) => row.canonical_lead_link === lead.canonical_lead_link && row.row_key !== lead.row_key,
    );
    if (!first) continue;
    lead.duplicate_detected = true;
    lead.duplicate_reason = "Same canonical post link";
    lead.duplicate_match_type = "canonical_link";
    lead.duplicate_key = lead.canonical_lead_link;
    lead.duplicate_of_raw_lead_id = first.id;
    lead.duplicate_snapshot = snapshotOf(first);
  }
}

const NAMES_PER_LOOKUP = 10;
const PAGE = 1000;

/**
 * Marks reposts. Returns the ones whose first copy is in the same request, so
 * the link to it can be saved once that copy has an ID.
 */
export async function markReposts(
  client: AdminClient,
  leads: CapturedLead[],
): Promise<Array<{ row_key: string; first_row_key: string }>> {
  const waiting = leads.flatMap((lead) => {
    const key = lead.duplicate_detected ? null : repostKey(lead.data);
    return key ? [{ lead, key }] : [];
  });
  // PostgREST can't take a double quote or backslash inside a list; such a name
  // is compared within its request only.
  const names = present(waiting.map(({ lead }) => lead.data["Account Name"])).filter(
    (name) => !/["\\]/.test(name),
  );
  const since = new Date(Date.now() - REPOST_WINDOW_DAYS * 86_400_000).toISOString();

  const firstByKey = new Map<string, StoredLead & { id: string }>();
  for (let i = 0; i < names.length; i += NAMES_PER_LOOKUP) {
    for (let from = 0; ; from += PAGE) {
      const page = rowsOrThrow<StoredLead & { id: string }>(
        "repost",
        await client
          .from("raw_lead_cache")
          .select(
            "id, data, category, captured_at, assigned_myself_at, canonical_post_id, canonical_lead_link",
          )
          .in("data->>Account Name", names.slice(i, i + NAMES_PER_LOOKUP))
          .gte("created_at", since)
          // Compared with the first post only: a chain of reposts can't hide a
          // customer who still needs help a week later.
          .eq("duplicate_detected", false)
          .order("created_at", { ascending: true })
          .order("id", { ascending: true })
          .range(from, from + PAGE - 1),
      );
      for (const row of page) {
        const key = repostKey(row.data);
        if (key && !firstByKey.has(key)) firstByKey.set(key, row);
      }
      if (page.length < PAGE) break;
    }
  }

  const sameRequest: Array<{ row_key: string; first_row_key: string }> = [];
  const firstInRequest = new Map<string, CapturedLead>();
  for (const { lead, key } of waiting) {
    const saved = firstByKey.get(key);
    const first = saved ?? firstInRequest.get(key);
    if (!first) {
      firstInRequest.set(key, lead);
      continue;
    }
    lead.duplicate_detected = true;
    lead.duplicate_reason = `Same person, area and text within ${REPOST_WINDOW_DAYS} days`;
    lead.duplicate_match_type = "repost";
    lead.duplicate_key = first.canonical_post_id ?? null;
    lead.duplicate_of_raw_lead_id = saved?.id ?? null;
    lead.duplicate_snapshot = snapshotOf(first);
    if (!saved) {
      sameRequest.push({
        row_key: lead.row_key,
        first_row_key: (first as CapturedLead).row_key,
      });
    }
  }
  return sameRequest;
}
