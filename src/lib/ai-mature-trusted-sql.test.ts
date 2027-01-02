import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * ai_mature_trusted_numbers: confirmed numbers, queued old leads, Ready without
 * VoIP, "Assign N to me", and fresh leads reserved for the bot. Runs the real migrations on an in-memory Postgres,
 * with the real name, place and CS status helpers.
 */

const BOT = "10000000-0000-4000-8000-000000000001";
const ADMIN = "10000000-0000-4000-8000-000000000002";
const raw = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const EARLIER = "Earlier lead, same name and place";

function migration(name: string) {
  const files = readdirSync("supabase/migrations").filter((f) => f.endsWith(`_${name}.sql`));
  expect(files).toHaveLength(1);
  return readFileSync(`supabase/migrations/${files[0]}`, "utf8");
}
function sqlFunction(source: string, name: string) {
  const start = source.indexOf(`CREATE OR REPLACE FUNCTION ${name}(`);
  expect(start).toBeGreaterThan(-1);
  return source.slice(start, source.indexOf("\n$$;", start) + 4);
}

const BASE = `
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE SCHEMA auth; CREATE SCHEMA private;
  CREATE TABLE public.test_user(id uuid);
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM public.test_user LIMIT 1 $$;
  CREATE FUNCTION public.current_user_has_role_text(_role text) RETURNS boolean LANGUAGE sql AS
    $$ SELECT _role = 'admin' AND auth.uid() = '${ADMIN}' $$;
  CREATE FUNCTION private.us_phone_digits(p_value text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN length(d) = 10 THEN d WHEN length(d) = 11 AND left(d, 1) = '1' THEN substr(d, 2) END
      FROM (SELECT regexp_replace(coalesce(p_value, ''), '\\D', '', 'g') AS d) x $$;
  CREATE FUNCTION public.lead_ai_phone(p text) RETURNS text LANGUAGE sql IMMUTABLE AS
    $$ SELECT '+1' || private.us_phone_digits(p) $$;
  CREATE TABLE public.shared_state(key text PRIMARY KEY, value jsonb NOT NULL,
    updated_at timestamptz, updated_by uuid);
  CREATE TABLE public.profiles(user_id uuid PRIMARY KEY, full_name text, email text);
  CREATE TABLE public.raw_lead_cache(
    id uuid PRIMARY KEY, row_key text, data jsonb NOT NULL DEFAULT '{}', lead text, phone text,
    category text, lead_link text, assigned_to uuid, assigned_myself_at timestamptz,
    categorized_by uuid, categorized_at timestamptz, duplicate_detected boolean,
    canonical_post_id text, canonical_lead_link text, captured_at timestamptz DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE public.lead_enrichments(
    raw_lead_cache_id uuid PRIMARY KEY, status text NOT NULL DEFAULT 'completed',
    enriched_at timestamptz DEFAULT now(), best_match text, best_phone text, line_check jsonb,
    people_found integer, candidates jsonb NOT NULL DEFAULT '[]', retry_count integer NOT NULL DEFAULT 0,
    smart_checked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE public.qualified_leads(
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_name text NOT NULL,
    customer_number text NOT NULL, customer_number_2 text, extra_numbers text[], post_text text,
    context text, service text, pass_it_to text, reference text, sub_area text, main_area text,
    original_lead_link text, canonical_post_id text, canonical_lead_link text,
    raw_lead_cache_id uuid, assigned_by uuid, created_by uuid, cs_status text DEFAULT 'new',
    is_landline boolean, is_important boolean, pinned_important boolean,
    submitted_by_role text, lookup_match text, number_source text, quo_first_reply_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE public.activity_logs(id serial, actor_id uuid, actor_name text, actor_role text,
    action text, entity_type text, entity_id uuid, metadata jsonb);
  INSERT INTO public.profiles VALUES ('${BOT}', 'Bot', 'aimature@gmail.com'), ('${ADMIN}', 'Admin', 'a@example.com');
  INSERT INTO public.test_user VALUES ('${ADMIN}');
  INSERT INTO public.shared_state VALUES ('lead_enrichment_settings', '{"autoEnabled": true}');
`;

let db: PGlite;
const exec = (sql: string) => db.exec(sql);
const one = async <T>(sql: string) => (await db.query<T>(sql)).rows[0];

type LeadOptions = {
  category?: string;
  phone?: string;
  source?: string;
  match?: string;
  best?: string;
  found?: string;
  line?: Record<string, unknown>;
  status?: string;
  lookup?: boolean;
};
const text = (v: string | undefined) => (v === undefined ? "NULL" : `'${v}'`);
async function addLead(n: number, o: LeadOptions = {}) {
  const data = JSON.stringify({
    "Account Name": "Jane Doe",
    "Post Text": "Dryer broken",
    "Account Area": "Austin, TX",
    "Sub Area / Neighborhood": "Hyde Park",
    ...(o.source ? { "Phone Source": o.source } : {}),
  });
  await exec(`INSERT INTO public.raw_lead_cache(id, row_key, data, lead, phone, category, canonical_post_id)
    VALUES ('${raw(n)}', 'rk${n}', '${data}', 'yes', ${text(o.phone)}, ${text(o.category)}, 'post${n}')`);
  if (o.lookup === false) return;
  const digits = o.found ?? o.best;
  const candidates = digits ? [{ name: "Jane Doe", phones: [{ digits }] }] : [];
  await exec(`INSERT INTO public.lead_enrichments(raw_lead_cache_id, status, best_match, best_phone, line_check, candidates)
    VALUES ('${raw(n)}', '${o.status ?? "completed"}', ${text(o.match)}, ${text(o.best)},
      '${JSON.stringify(o.line ?? { status: "unchecked", kind: "Wireless" })}', '${JSON.stringify(candidates)}')`);
}
/** An earlier CS lead for the number, a month ago. */
const history = (
  phone: string,
  status: string,
  o: { name?: string; area?: string; replied?: boolean; age?: string } = {},
) =>
  exec(`INSERT INTO public.qualified_leads(customer_name, customer_number, sub_area, cs_status,
      quo_first_reply_at, created_at, updated_at)
    VALUES ('${o.name ?? "Jane  DOE"}', '${phone}', '${o.area ?? "Austin, TX"}', '${status}',
      ${o.replied ? "now()" : "NULL"}, now() - interval '${o.age ?? "30 days"}', now() - interval '${o.age ?? "30 days"}')`);
const trusted = async (n: number) =>
  (await one<{ t: string | null }>(`SELECT private.ai_mature_trusted_phone('${raw(n)}') AS t`)).t;
const candidates = async () =>
  (
    await db.query<{ id: string; source: string; trusted_phone: string | null }>(
      `SELECT raw_lead_cache_id AS id, source, trusted_phone FROM public.ai_mature_candidates(10)`,
    )
  ).rows;
const forward = async (n: number, phone: string) =>
  (
    await one<{ r: Record<string, unknown> }>(
      `SELECT public.ai_mature_forward('${raw(n)}', '${phone}', 'Appliance Repair', 'Needs a dryer repaired.', '{}') AS r`,
    )
  ).r;
const queue = async (kind: string, limit: number, dryRun: boolean) =>
  (
    await one<{ r: Record<string, unknown> }>(
      `SELECT public.ai_mature_queue_backlog('${kind}', ${limit}, ${dryRun}) AS r`,
    )
  ).r;

beforeEach(async () => {
  db = new PGlite();
  await exec(BASE);
  const known = migration("raw_lead_known_phone_and_city");
  const robust = migration("lead_lookup_robust_people_book");
  await exec(sqlFunction(known, "private.raw_lead_name_key"));
  await exec(sqlFunction(known, "private.raw_lead_place_key"));
  await exec(sqlFunction(robust, "private.cs_status_reached"));
  await exec(sqlFunction(robust, "private.cs_status_bad_number"));
  await exec(migration("ai_mature_bot"));
  await exec(migration("ai_mature_trusted_numbers"));
  await exec(migration("ai_mature_reserve_fresh"));
  await exec(migration("ai_mature_hold_two_hours"));
  await exec(`SELECT public.set_ai_mature_bot(true, 1)`);
});

afterEach(async () => {
  await db?.close();
});

describe("ai_mature_trusted_phone", () => {
  const P = "5124420101";

  it("trusts a number the same person answered on, from the lead or the lookup", async () => {
    await history(P, "already_got_someone");
    await addLead(1, { phone: "(512) 442-0101" });
    await addLead(2, { found: P, match: "Possible" });
    expect(await trusted(1)).toBe(P);
    expect(await trusted(2)).toBe(P);
  });

  it("does not trust converted without a reply, but does with one", async () => {
    await history(P, "converted");
    await addLead(1, { phone: P });
    expect(await trusted(1)).toBeNull();
    await history(P, "converted", { replied: true });
    expect(await trusted(1)).toBe(P);
  });

  it("never trusts a number CS ever marked bad, even after a reply", async () => {
    await history(P, "interested", { replied: true });
    await history(P, "wrong_number", { age: "200 days" });
    await addLead(1, { phone: P });
    expect(await trusted(1)).toBeNull();
  });

  it("needs the same name, the same place and an answer from the last 12 months", async () => {
    await history(P, "interested", { name: "John Smith" });
    await history(P, "interested", { area: "Dallas, TX" });
    await history(P, "interested", { age: "400 days" });
    await history(P, "cx_didnt_replied");
    await addLead(1, { phone: P });
    expect(await trusted(1)).toBeNull();
  });
});

describe("live leads", () => {
  it("offers a number filled in from an earlier lead, but not one a person typed", async () => {
    await history("5124420101", "interested");
    await addLead(1, { phone: "5124420101", source: EARLIER, lookup: false });
    await addLead(2, { phone: "5124420101", lookup: false });
    expect(await candidates()).toEqual([
      { id: raw(1), source: "live", trusted_phone: "5124420101" },
    ]);
  });

  it("forwards a confirmed number and says so; an unconfirmed one on the lead is refused", async () => {
    await history("5124420101", "interested");
    await addLead(1, { phone: "(512) 442-0101", source: EARLIER });
    await addLead(2, { phone: "(512) 442-0102", source: EARLIER });
    expect(await forward(2, "5124420102")).toEqual({ ok: false, reason: "taken" });
    expect(await forward(1, "5124420101")).toMatchObject({ ok: true, forwarded: 1 });
    expect(await one(`SELECT source, reason FROM public.ai_mature_decisions`)).toEqual({
      source: "live",
      reason: "confirmed_number",
    });
  });

  it("never sends a Strong number CS marked bad", async () => {
    await history("5124420101", "undeliver");
    await addLead(1, { match: "Strong", best: "5124420101" });
    expect(await forward(1, "5124420101")).toEqual({ ok: false, reason: "number_marked_bad" });
  });
});

describe("old leads", () => {
  const strong = { category: "not_found", match: "Strong" };

  it("counts without queueing by default, then queues up to the limit", async () => {
    await addLead(1, { ...strong, best: "5124420101" });
    await addLead(2, { ...strong, best: "5124420102" });
    await addLead(3, { ...strong, best: "5124420103", phone: "5129990000" });
    await addLead(4, { ...strong, best: "5124420104" });
    await history("5124420104", "cx_didnt_replied");
    await addLead(5, { category: "not_found", match: "Possible", best: "5124420105" });
    const dry = await one<{ r: unknown }>(
      `SELECT public.ai_mature_queue_backlog('strong', 10) AS r`,
    );
    expect(dry.r).toEqual({ kind: "strong", eligible: 2, queued: 0 });
    expect(await candidates()).toEqual([]);
    expect(await queue("strong", 1, false)).toEqual({ kind: "strong", eligible: 2, queued: 1 });
    expect(await queue("strong", 10, true)).toMatchObject({ eligible: 1 });
    expect(await candidates()).toHaveLength(1);
  });

  it("queues confirmed numbers and rejects other kinds", async () => {
    await history("5124420101", "need_follow_up");
    await addLead(1, { category: "not_found", phone: "5124420101", lookup: false });
    await addLead(2, { category: "not_found", phone: "5124420102", lookup: false });
    expect(await queue("confirmed", 10, true)).toMatchObject({ eligible: 1 });
    await expect(queue("all", 10, true)).rejects.toThrow(/p_kind/);
  });

  it("stays outside the limit and the comparison, and keeps who closed the lead", async () => {
    await addLead(1, { match: "Strong", best: "5124420101" });
    await addLead(2, { ...strong, best: "5124420102" });
    await exec(`UPDATE public.raw_lead_cache SET assigned_to = '${ADMIN}', categorized_by = '${ADMIN}'
      WHERE id = '${raw(2)}'`);
    expect(await forward(2, "5124420102")).toEqual({ ok: false, reason: "taken" });
    await queue("strong", 10, false);
    expect((await candidates()).map((c) => c.source)).toEqual(["live", "backlog"]);

    expect(await forward(1, "5124420101")).toMatchObject({ ok: true, forwarded: 1, limit: 1 });
    // The limit of 1 is reached: only the queued lead is left, and it still goes.
    expect((await candidates()).map((c) => c.id)).toEqual([raw(2)]);
    expect(await forward(2, "5124420102")).toMatchObject({ ok: true, forwarded: 1 });

    const log = await one<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM public.activity_logs WHERE entity_id = '${raw(2)}'`,
    );
    expect(log.metadata).toMatchObject({
      backlog: true,
      previous_category: "not_found",
      previous_categorized_by: ADMIN,
    });
    const s = await one<{ r: unknown }>(`SELECT public.ai_mature_bot_status() AS r`);
    expect(s.r).toMatchObject({ forwarded: 1, backlogForwarded: 1, backlogWaiting: 0 });
    const c = await one<{ r: unknown }>(
      `SELECT public.report_ai_mature_comparison(NULL, NULL) AS r`,
    );
    expect(c.r).toMatchObject({
      bot: { forwarded: 1 },
      backlog: { forwarded: 1 },
      team: { forwarded: 0 },
    });
  });

  it("records an old lead left for the team as backlog", async () => {
    await addLead(1, { ...strong, best: "5124420101" });
    await queue("strong", 10, false);
    await exec(`SELECT public.ai_mature_record('${raw(1)}', 'no_post_text', '{}')`);
    const s = await one<{ r: unknown }>(`SELECT public.ai_mature_bot_status() AS r`);
    expect(s.r).toMatchObject({ leftForTeam: 0, backlogWaiting: 0 });
  });
});

describe("ready", () => {
  it("is false when the line check says VoIP, unless the number is confirmed active", async () => {
    const line = (status: string) => ({ status, kind: "Wireless", line_type: "VoIP" });
    await addLead(1, { match: "Strong", best: "5124420101", line: line("unknown") });
    await addLead(2, { match: "Strong", best: "5124420102", line: line("active") });
    await addLead(3, { match: "Strong", best: "5124420103" });
    const { rows } = await db.query<{ ready: boolean }>(
      `SELECT ready FROM public.lead_enrichments ORDER BY raw_lead_cache_id`,
    );
    expect(rows.map((r) => r.ready)).toEqual([false, true, true]);
  });
});

describe("assign_raw_leads_to_me", () => {
  const assigned = async () =>
    (
      await db.query<{ id: string }>(
        `SELECT id FROM public.raw_lead_cache WHERE assigned_to IS NOT NULL ORDER BY id`,
      )
    ).rows.map((r) => r.id);

  it("leaves leads whose lookup is running, for 30 minutes at most", async () => {
    await addLead(1, { status: "pending" });
    await addLead(2, { status: "processing" });
    await addLead(3, { status: "pending", phone: "5124420103" });
    await addLead(4, { status: "not_found" });
    await addLead(5, { lookup: false });
    await exec(`UPDATE public.lead_enrichments SET created_at = now() - interval '31 minutes'
      WHERE raw_lead_cache_id = '${raw(2)}'`);
    await exec(`SELECT public.assign_raw_leads_to_me(10)`);
    expect(await assigned()).toEqual([raw(2), raw(3), raw(4), raw(5)]);
  });

  it("holds nothing back while automatic lookup is off", async () => {
    await exec(`UPDATE public.shared_state SET value = '{"autoEnabled": false}'
      WHERE key = 'lead_enrichment_settings'`);
    await addLead(1, { status: "pending" });
    await exec(`SELECT public.assign_raw_leads_to_me(10)`);
    expect(await assigned()).toEqual([raw(1)]);
  });
});

describe("ai_mature_reserve", () => {
  const reserve = async () =>
    (await one<{ r: Record<string, unknown> }>(`SELECT public.ai_mature_reserve() AS r`)).r;
  const owner = async (n: number) =>
    (
      await one<{ o: string | null }>(
        `SELECT assigned_to AS o FROM public.raw_lead_cache WHERE id = '${raw(n)}'`,
      )
    ).o;
  const finish = (n: number, match: string, best: string | null) =>
    exec(`UPDATE public.lead_enrichments SET status = 'completed', enriched_at = now(),
      best_match = '${match}', best_phone = ${best ? `'${best}'` : "NULL"} WHERE raw_lead_cache_id = '${raw(n)}'`);

  it("reserves only fresh, unclaimed leads waiting for their lookup", async () => {
    await addLead(1, { status: "pending" });
    await addLead(2, { status: "processing" });
    await addLead(3, { status: "pending" });
    await addLead(4, { status: "completed", match: "Possible" });
    await addLead(5, { status: "pending", category: "wrong" });
    await addLead(6, { status: "pending" });
    await exec(`UPDATE public.raw_lead_cache SET assigned_to = '${ADMIN}', assigned_myself_at = now() WHERE id = '${raw(3)}';
      UPDATE public.raw_lead_cache SET created_at = now() - interval '1 day' WHERE id = '${raw(6)}'`);
    expect(await reserve()).toEqual({ on: true, released: 0, reserved: 2 });
    expect(await Promise.all([1, 2, 3, 4, 5, 6].map(owner))).toEqual([
      BOT,
      BOT,
      ADMIN,
      null,
      null,
      null,
    ]);
  });

  it("lets the bot forward its own reserved lead, and gives a weaker match back at once", async () => {
    await addLead(1, { status: "pending" });
    await addLead(2, { status: "pending" });
    await reserve();
    await finish(1, "Strong", "5124420101");
    await finish(2, "Possible", null);
    expect((await candidates()).map((c) => c.id)).toEqual([raw(1), raw(2)]);
    await exec(`SELECT public.ai_mature_record('${raw(2)}', 'possible_match', '{}')`);
    expect(await owner(2)).toBeNull();
    expect(await forward(1, "5124420101")).toMatchObject({ ok: true });
    expect(await owner(1)).toBe(BOT);
  });

  it("gives a refused lead back too", async () => {
    await history("5124420101", "undeliver");
    await addLead(1, { status: "pending" });
    await reserve();
    await finish(1, "Strong", "5124420101");
    expect(await forward(1, "5124420101")).toEqual({ ok: false, reason: "number_marked_bad" });
    expect(await owner(1)).toBeNull();
  });

  it("gives stuck and unsearchable leads back, and never reserves them again", async () => {
    await addLead(1, { status: "pending" });
    await addLead(2, { status: "pending" });
    await addLead(3, { status: "pending" });
    await reserve();
    await exec(`
      UPDATE public.ai_mature_reservations SET reserved_at = now() - interval '121 minutes' WHERE raw_lead_cache_id = '${raw(1)}';
      UPDATE public.lead_enrichments SET status = 'skipped' WHERE raw_lead_cache_id = '${raw(2)}'`);
    expect(await reserve()).toEqual({ on: true, released: 2, reserved: 0 });
    expect(await Promise.all([1, 2, 3].map(owner))).toEqual([null, null, BOT]);
    expect(await reserve()).toMatchObject({ reserved: 0 });
  });

  it("holds a lead for 2 hours", async () => {
    await addLead(1, { status: "pending" });
    await reserve();
    await exec(
      `UPDATE public.ai_mature_reservations SET reserved_at = now() - interval '119 minutes'`,
    );
    expect(await reserve()).toMatchObject({ released: 0 });
    expect(await owner(1)).toBe(BOT);
  });

  it("the 2-hour migration lets returned, unclaimed leads be reserved again", async () => {
    await addLead(1, { status: "pending" });
    await addLead(2, { status: "pending" });
    await addLead(3, { status: "pending" });
    await reserve();
    await exec(`
      UPDATE public.raw_lead_cache SET assigned_to = NULL, assigned_myself_at = NULL WHERE id = '${raw(1)}';
      UPDATE public.raw_lead_cache SET assigned_to = '${ADMIN}' WHERE id = '${raw(2)}'`);
    expect(await reserve()).toMatchObject({ reserved: 0 });
    await exec(migration("ai_mature_hold_two_hours"));
    expect(await reserve()).toEqual({ on: true, released: 0, reserved: 1 });
    expect(await Promise.all([1, 2, 3].map(owner))).toEqual([BOT, ADMIN, BOT]);
  });

  it("gives everything back when the target is reached or the bot is off", async () => {
    await addLead(1, { status: "pending" });
    await reserve();
    await exec(
      `UPDATE public.shared_state SET value = value || '{"target": 0}' WHERE key = 'ai_mature_bot'`,
    );
    expect(await reserve()).toEqual({ on: false, released: 1, reserved: 0 });
    await exec(
      `UPDATE public.shared_state SET value = value - 'target' WHERE key = 'ai_mature_bot'`,
    );
    await addLead(2, { status: "pending" });
    await reserve();
    expect(await owner(2)).toBe(BOT);
    await exec(`SELECT public.set_ai_mature_bot(false, NULL)`);
    expect(await reserve()).toMatchObject({ on: false, released: 1 });
    expect(await owner(2)).toBeNull();
  });

  it("never touches a lead a person claimed", async () => {
    await addLead(1, { status: "pending" });
    await reserve();
    await exec(`UPDATE public.raw_lead_cache SET assigned_to = '${ADMIN}' WHERE id = '${raw(1)}';
      SELECT public.set_ai_mature_bot(false, NULL)`);
    await reserve();
    expect(await owner(1)).toBe(ADMIN);
    expect(await forward(1, "5124420101")).toMatchObject({ ok: false });
  });
});

describe("ai_mature_daily_limit", () => {
  const reserve = async () =>
    (await one<{ r: Record<string, unknown> }>(`SELECT public.ai_mature_reserve() AS r`)).r;
  const status = async () =>
    (await one<{ r: Record<string, unknown> }>(`SELECT public.ai_mature_bot_status() AS r`)).r;
  const daily = async () =>
    (
      await one<{ r: Record<string, unknown>[] }>(
        `SELECT public.report_ai_mature_daily(NULL, NULL) AS r`,
      )
    ).r;
  /** Just before today began in Pakistan. */
  const yesterday = `date_trunc('day', now() AT TIME ZONE 'Asia/Karachi') AT TIME ZONE 'Asia/Karachi' - interval '1 minute'`;

  it("sets 60 a day, drops the hidden target and leaves the switch alone", async () => {
    await exec(
      `UPDATE public.shared_state SET value = value || '{"target": 1, "enabled": false}' WHERE key = 'ai_mature_bot'`,
    );
    await exec(migration("ai_mature_daily_limit"));
    const { value } = await one<{ value: Record<string, unknown> }>(
      `SELECT value FROM public.shared_state WHERE key = 'ai_mature_bot'`,
    );
    expect(value).toMatchObject({ limit: 60, enabled: false, userId: BOT });
    expect(value).not.toHaveProperty("target");
  });

  it("stops at today's limit and starts again the next Pakistan day", async () => {
    await exec(migration("ai_mature_daily_limit"));
    await exec(`SELECT public.set_ai_mature_bot(true, 1)`);
    await addLead(1, { match: "Strong", best: "5124420101" });
    await addLead(2, { match: "Strong", best: "5124420102" });
    await addLead(3, { status: "pending" });
    expect(await forward(1, "5124420101")).toMatchObject({ ok: true, forwarded: 1, limit: 1 });
    expect(await forward(2, "5124420102")).toEqual({ ok: false, reason: "limit_reached" });
    expect(await candidates()).toEqual([]);
    expect(await reserve()).toMatchObject({ on: false, reserved: 0 });
    expect(await status()).toMatchObject({ forwarded: 1, forwardedToday: 1, limit: 1 });

    await exec(`UPDATE public.ai_mature_decisions SET decided_at = ${yesterday}`);
    expect(await status()).toMatchObject({ forwarded: 1, forwardedToday: 0 });
    expect(await reserve()).toMatchObject({ on: true, reserved: 1 });
    expect((await candidates()).map((c) => c.id)).toEqual([raw(2)]);
    expect(await forward(2, "5124420102")).toMatchObject({ ok: true, forwarded: 1 });
  });

  it("does not count queued old leads toward the day", async () => {
    await exec(migration("ai_mature_daily_limit"));
    await exec(`SELECT public.set_ai_mature_bot(true, 1)`);
    await addLead(1, { category: "not_found", match: "Strong", best: "5124420101" });
    await queue("strong", 10, false);
    expect(await forward(1, "5124420101")).toMatchObject({ ok: true });
    await addLead(2, { status: "pending" });
    expect(await status()).toMatchObject({ forwardedToday: 0, backlogForwarded: 1 });
    expect(await reserve()).toMatchObject({ on: true, reserved: 1 });
  });

  it("holds a reserved lead for 45 minutes", async () => {
    await exec(migration("ai_mature_daily_limit"));
    await addLead(1, { status: "pending" });
    await reserve();
    const age = (m: number) =>
      exec(
        `UPDATE public.ai_mature_reservations SET reserved_at = now() - interval '${m} minutes'`,
      );
    await age(44);
    expect(await reserve()).toMatchObject({ released: 0 });
    await age(46);
    expect(await reserve()).toMatchObject({ released: 1 });
  });

  it("credits the bot user and reports it day by day, for admins only", async () => {
    await exec(migration("ai_mature_daily_limit"));
    await addLead(1, { match: "Strong", best: "5124420101" });
    await addLead(2, { match: "Weak", best: "5124420102" });
    await forward(1, "5124420101");
    await exec(`SELECT public.ai_mature_record('${raw(2)}', 'weak_match', '{}');
      UPDATE public.qualified_leads SET cs_status = 'undeliver'`);
    const lead = await one<{ created_by: string }>(`SELECT created_by FROM public.qualified_leads`);
    expect(lead.created_by).toBe(BOT);
    const bot = await one<{ r: unknown }>(`SELECT public.ai_mature_bot_user() AS r`);
    expect(bot.r).toEqual({ userId: BOT, name: "Bot" });
    expect(await daily()).toMatchObject([{ strong: 1, sent: 1, leftForTeam: 1, badNumber: 1 }]);

    await exec(`UPDATE public.test_user SET id = '${BOT}'`);
    await expect(daily()).rejects.toThrow(/Not authorized/);
    await exec(`DELETE FROM public.test_user`);
    expect((await one<{ r: unknown }>(`SELECT public.ai_mature_bot_user() AS r`)).r).toBeNull();
  });
});

describe("ai_mature_reserve_at_once", () => {
  const owner = async (n: number) =>
    (
      await one<{ o: string | null }>(
        `SELECT assigned_to AS o FROM public.raw_lead_cache WHERE id = '${raw(n)}'`,
      )
    ).o;
  const reserve = async () =>
    (await one<{ r: Record<string, unknown> }>(`SELECT public.ai_mature_reserve() AS r`)).r;
  const reservations = async () =>
    (await one<{ n: number }>(`SELECT count(*)::int AS n FROM public.ai_mature_reservations`)).n;

  beforeEach(async () => {
    await exec(migration("ai_mature_daily_limit"));
    await exec(migration("ai_mature_reserve_at_once"));
    // As live: the AI's yes queues the lookup in the same step.
    const queueSql = migration("lead_enrichment_queue");
    await exec(sqlFunction(queueSql, "private.tg_raw_lead_cache_queue_enrichment"));
    await exec(`ALTER TABLE public.lead_enrichments ALTER COLUMN status SET DEFAULT 'pending';
      CREATE TRIGGER raw_lead_cache_queue_enrichment AFTER INSERT OR UPDATE OF lead
        ON public.raw_lead_cache FOR EACH ROW WHEN (NEW.lead = 'yes' AND NEW.category IS NULL)
        EXECUTE FUNCTION private.tg_raw_lead_cache_queue_enrichment()`);
  });
  const capture = (n: number, assigned: string | null = null) =>
    exec(`INSERT INTO public.raw_lead_cache(id, row_key, assigned_to, assigned_myself_at)
      VALUES ('${raw(n)}', 'rk${n}', ${text(assigned ?? undefined)}, ${assigned ? "now()" : "NULL"})`);
  const sayYes = (n: number) =>
    exec(`UPDATE public.raw_lead_cache SET lead = 'yes' WHERE id = '${raw(n)}'`);

  it("reserves the lead in the same step as the AI's yes", async () => {
    await capture(1);
    expect(await owner(1)).toBeNull();
    await sayYes(1);
    expect(await owner(1)).toBe(BOT);
    expect(await reservations()).toBe(1);
    expect(await reserve()).toEqual({ on: true, released: 0, reserved: 0 });
  });

  it("leaves a lead a person already claimed", async () => {
    await capture(1, ADMIN);
    await sayYes(1);
    expect(await owner(1)).toBe(ADMIN);
    expect(await reservations()).toBe(0);
  });

  it("reserves nothing while the bot or the lookup is off, or the day is full", async () => {
    await exec(`SELECT public.set_ai_mature_bot(false, NULL)`);
    await capture(1);
    await sayYes(1);
    expect(await owner(1)).toBeNull();

    await exec(`SELECT public.set_ai_mature_bot(true, 1);
      UPDATE public.shared_state SET value = '{"autoEnabled": false}' WHERE key = 'lead_enrichment_settings'`);
    await capture(2);
    await sayYes(2);
    expect(await owner(2)).toBeNull();

    await exec(`UPDATE public.shared_state SET value = '{"autoEnabled": true}' WHERE key = 'lead_enrichment_settings';
      INSERT INTO public.ai_mature_decisions(raw_lead_cache_id, decision, reason)
        VALUES ('${raw(2)}', 'forwarded', 'strong_match')`);
    await capture(3);
    await sayYes(3);
    expect(await owner(3)).toBeNull();
  });

  it("still saves the lead when reserving fails, and the job reserves it later", async () => {
    await exec(`ALTER TABLE public.ai_mature_reservations RENAME TO hidden`);
    await capture(1);
    await sayYes(1);
    await exec(`ALTER TABLE public.hidden RENAME TO ai_mature_reservations`);
    const lead = await one<{ lead: string }>(
      `SELECT lead FROM public.raw_lead_cache WHERE id = '${raw(1)}'`,
    );
    expect(lead.lead).toBe("yes");
    expect(await owner(1)).toBeNull();
    expect(await reserve()).toMatchObject({ reserved: 1 });
    expect(await owner(1)).toBe(BOT);
  });

  /** Leads 1..n reserved this many minutes ago, their lookups still running. */
  const reserved = async (n: number, minutes: number) => {
    for (let i = 1; i <= n; i++) {
      await capture(i);
      await sayYes(i);
    }
    await exec(
      `UPDATE public.ai_mature_reservations SET reserved_at = now() - interval '${minutes} minutes'`,
    );
  };
  const free = async () =>
    (
      await one<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.raw_lead_cache WHERE assigned_to IS NULL`,
      )
    ).n;
  const finish = (n: number, set: string) =>
    exec(`UPDATE public.lead_enrichments SET ${set} WHERE raw_lead_cache_id = '${raw(n)}'`);

  it("gives slow lookups back only until the team has 5 free leads", async () => {
    await reserved(7, 9);
    expect(await reserve()).toMatchObject({ released: 0 });
    await exec(
      `UPDATE public.ai_mature_reservations SET reserved_at = now() - interval '11 minutes'`,
    );
    expect(await reserve()).toMatchObject({ released: 5, reserved: 0 });
    expect(await free()).toBe(5);
    expect(await reserve()).toMatchObject({ released: 0 });
  });

  it("does not give back a finished Strong lead that waits for the bot's run", async () => {
    await reserved(1, 11);
    await finish(
      1,
      `status = 'completed', best_match = 'Strong', best_phone = '5124420101',
      line_check = '{"status":"unknown","kind":"Wireless"}', smart_checked_at = now()`,
    );
    expect(await reserve()).toMatchObject({ released: 0 });
    expect(await owner(1)).toBe(BOT);
  });

  it("holds no lead longer than 20 minutes", async () => {
    await reserved(7, 21);
    expect(await reserve()).toMatchObject({ released: 7, reserved: 0 });
  });

  it("gives a lead the bot can't use back at once, once the result is final", async () => {
    await reserved(4, 1);
    await finish(1, `status = 'completed', enriched_at = now()`);
    expect(await owner(1)).toBe(BOT);
    await finish(1, `best_match = 'Weak', smart_checked_at = now()`);
    await finish(2, `status = 'not_found', enriched_at = now()`);
    await finish(3, `status = 'skipped'`);
    await finish(
      4,
      `status = 'completed', best_match = 'Strong',
      line_check = '{"status":"no_mobile"}', smart_checked_at = now()`,
    );
    expect(await Promise.all([1, 2, 3, 4].map(owner))).toEqual([null, null, null, null]);
    const reasons = await db.query<{ reason: string }>(
      `SELECT reason FROM public.ai_mature_decisions ORDER BY raw_lead_cache_id`,
    );
    expect(reasons.rows.map((r) => r.reason)).toEqual(["weak_match", "no_match", "no_mobile"]);
  });

  it("keeps a weaker match with a number CS confirmed for the bot", async () => {
    await history("5124420101", "cx_interested", { replied: true });
    await exec(`INSERT INTO public.raw_lead_cache(id, row_key, data) VALUES ('${raw(1)}', 'rk1',
      '{"Account Name":"Jane Doe","Account Area":"Austin, TX"}')`);
    await sayYes(1);
    await finish(
      1,
      `status = 'completed', best_match = 'Weak', smart_checked_at = now(),
      candidates = '[{"name":"Jane Doe","phones":[{"digits":"5124420101"}]}]'`,
    );
    expect(await trusted(1)).toBe("5124420101");
    expect(await owner(1)).toBe(BOT);
  });

  it("lets the team take a lead given back, and the bot send it while it is free", async () => {
    await reserved(2, 11);
    await reserve();
    expect(await free()).toBe(2);
    await finish(
      1,
      `status = 'completed', enriched_at = now(), best_match = 'Strong',
      best_phone = '5124420101', smart_checked_at = now()`,
    );
    expect((await candidates()).map((c) => c.id)).toContain(raw(1));
    const taken = await one<{ n: number }>(`SELECT public.assign_raw_leads_to_me(10) AS n`);
    expect(taken.n).toBe(2);
    expect(await candidates()).toEqual([]);
  });
});

describe("Apify credit stop (lead_lookup_credit_stop)", () => {
  const refuse = (on: boolean) =>
    exec(`INSERT INTO public.shared_state VALUES ('lead_lookup_account',
        '${on ? '{"refusedAt":"2026-12-31T17:46:00Z"}' : "{}"}')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
  const claimMissed = async (size = 5, runs = 2) =>
    (
      await db.query<{ lead_id: string; attempt: number }>(
        `SELECT * FROM public.claim_missed_leads_for_enrichment(${size}, ${runs})`,
      )
    ).rows;
  const set = (n: number, cols: string) =>
    exec(`UPDATE public.lead_enrichments SET ${cols} WHERE raw_lead_cache_id = '${raw(n)}'`);
  const REFUSED = "status = 'skipped', last_error = 'Apify did not start the run (HTTP 403)'";

  beforeEach(async () => {
    await exec(migration("ai_mature_daily_limit"));
    await exec(migration("ai_mature_reserve_at_once"));
    await exec(`ALTER TABLE public.lead_enrichments
        ADD COLUMN last_error text, ADD COLUMN claimed_at timestamptz,
        ADD COLUMN next_attempt_at timestamptz, ADD COLUMN apify_run_id text,
        ADD COLUMN source text DEFAULT 'apify', ADD COLUMN phones jsonb NOT NULL DEFAULT '[]',
        ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
      CREATE TABLE public.phone_active_checks(digits text, checked_at timestamptz);`);
    await exec(migration("lead_lookup_credit_stop"));
  });

  it("reserves nothing while Apify refuses, and again once it accepts", async () => {
    const reserving = async () =>
      (await one<{ r: boolean }>(`SELECT private.ai_mature_reserving() AS r`)).r;
    expect(await reserving()).toBe(true);
    await refuse(true);
    expect(await reserving()).toBe(false);
    await refuse(false);
    expect(await reserving()).toBe(true);
  });

  it("lets the team take queued leads while Apify refuses", async () => {
    // Without the bot, so only the "lookup is about to finish" rule is tested.
    await exec(`SELECT public.set_ai_mature_bot(false, NULL)`);
    await addLead(1, { status: "pending" });
    const take = async () =>
      (await one<{ n: number }>(`SELECT public.assign_raw_leads_to_me(5) AS n`)).n;
    expect(await take()).toBe(0);
    await refuse(true);
    expect(await take()).toBe(1);
  });

  it("claims only leads closed as not found during a refusal, and never pays twice", async () => {
    for (const n of [1, 2, 3, 4]) await addLead(n, { category: "not_found" });
    await addLead(5, { category: "forwarded", phone: "5124420101" });
    for (const n of [1, 5]) await set(n, REFUSED);
    await set(2, "status = 'skipped', last_error = 'Not searched: no_location'");
    await set(3, `${REFUSED}, created_at = now() - interval '8 days'`);
    await set(4, "status = 'failed', last_error = 'Apify refused the account (waiting)'");
    const rows = await claimMissed();
    expect(rows.map((r) => r.lead_id).sort()).toEqual([raw(1), raw(4)]);
    expect(rows.every((r) => r.attempt === 1)).toBe(true);
    // Lead 1's run started but never reported back; lead 4's was refused again.
    await set(1, "status = 'skipped'");
    await set(4, "status = 'skipped', last_error = 'Apify refused the account (HTTP 403)'");
    expect((await claimMissed()).map((r) => r.lead_id)).toEqual([raw(4)]);
  });

  it("keeps to the run cap", async () => {
    await addLead(1, { category: "not_found" });
    await set(1, REFUSED);
    await addLead(2);
    await set(2, "status = 'processing', claimed_at = now(), apify_run_id = 'RunA'");
    expect(await claimMissed(5, 1)).toEqual([]);
    expect(await claimMissed(5, 2)).toHaveLength(1);
  });

  const finish = (n: number, match: string) =>
    set(
      n,
      `status = 'completed', best_match = '${match}', best_phone = '5124420101',
       line_check = '{"status":"unchecked","kind":"Wireless"}', smart_checked_at = now()`,
    );

  it("sends a rescued Strong lead to CS through the bot, not a weaker one", async () => {
    for (const n of [1, 2]) {
      await addLead(n, { category: "not_found" });
      await set(n, REFUSED);
    }
    await claimMissed();
    await finish(1, "Strong");
    await finish(2, "Possible");
    expect((await candidates()).map((c) => [c.id, c.source])).toEqual([[raw(1), "backlog"]]);
    expect(await forward(1, "5124420101")).toMatchObject({ ok: true });
  });

  it("leaves a lead that was not rescued alone", async () => {
    await addLead(1, { category: "not_found" });
    await finish(1, "Strong");
    expect(await candidates()).toEqual([]);
  });

  it("reports the refusal and missing phones to admins", async () => {
    await refuse(true);
    for (const n of [1, 2, 3]) await addLead(n);
    await set(1, `phones = '[{"digits":"5124420101"}]'`);
    await set(3, "status = 'failed', last_error = 'People found, but no phone numbers came back'");
    const { h } = await one<{ h: Record<string, unknown> }>(
      `SELECT public.lead_lookup_health() AS h`,
    );
    expect(h).toMatchObject({
      refused_at: "2026-12-31T17:46:00Z",
      found_last_hour: 3,
      no_phone_last_hour: 2,
      failed_last_hour: 0,
    });
  });
});

describe("saved people (people_directory)", () => {
  beforeEach(async () => {
    await exec(migration("ai_mature_daily_limit"));
    await exec(migration("ai_mature_reserve_at_once"));
    await exec(
      `ALTER TABLE public.lead_enrichments ADD COLUMN source text NOT NULL DEFAULT 'apify'`,
    );
    const sql = migration("people_directory");
    await exec(sqlFunction(sql, "public.ai_mature_candidates"));
    await exec(sqlFunction(sql, "private.tg_ai_mature_return_now"));
  });
  const P = "5124420101";

  it("keeps a saved person's lead from the bot, unless CS confirmed the number", async () => {
    await addLead(1, { match: "Strong", best: P });
    await addLead(2, { match: "Strong", best: P });
    await exec(`UPDATE public.lead_enrichments SET source = 'people_directory'
      WHERE raw_lead_cache_id = '${raw(2)}'`);
    expect((await candidates()).map((c) => c.id)).toEqual([raw(1)]);
    await history(P, "already_got_someone");
    expect((await candidates()).map((c) => c.id)).toEqual([raw(1), raw(2)]);
  });

  it("gives a reserved lead to the team at once", async () => {
    for (const n of [1, 2]) {
      await addLead(n, { status: "pending" });
      await exec(`UPDATE public.raw_lead_cache SET assigned_to = '${BOT}' WHERE id = '${raw(n)}'`);
    }
    const finish = (n: number, source: string) =>
      exec(`UPDATE public.lead_enrichments SET status = 'completed', source = '${source}',
        best_match = 'Strong', best_phone = '${P}', smart_checked_at = now()
        WHERE raw_lead_cache_id = '${raw(n)}'`);
    await finish(1, "apify");
    await finish(2, "people_directory");
    const { rows } = await db.query(
      `SELECT raw_lead_cache_id AS id, reason FROM public.ai_mature_decisions`,
    );
    expect(rows).toEqual([{ id: raw(2), reason: "saved_person" }]);
  });
});
