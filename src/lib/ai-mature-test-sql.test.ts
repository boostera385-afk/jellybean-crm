import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** ai_mature_test: the bot vs team split, on the real bot migrations. */

const BOT = "10000000-0000-4000-8000-000000000001";
const ADMIN = "10000000-0000-4000-8000-000000000002";
const raw = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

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
  await exec(migration("ai_mature_daily_limit"));
  await exec(migration("ai_mature_reserve_at_once"));
  await exec(`ALTER TABLE public.lead_enrichments
    ADD COLUMN source text NOT NULL DEFAULT 'apify',
    ADD COLUMN best_reasons jsonb NOT NULL DEFAULT '[]'`);
  await exec(migration("ai_mature_test"));
  await exec(`SELECT public.set_ai_mature_bot(true, 100)`);
});

afterEach(async () => {
  await db?.close();
});

const P = "5124420101";
const start = () => exec(`SELECT public.ai_mature_test_set(true)`);
const stop = () => exec(`SELECT public.ai_mature_test_set(false)`);
const fresh = async (...ids: number[]) => {
  for (const n of ids) await addLead(n, { status: "pending" });
};
const owner = async (n: number) =>
  (
    await one<{ o: string | null }>(
      `SELECT assigned_to AS o FROM public.raw_lead_cache WHERE id = '${raw(n)}'`,
    )
  ).o;
const groups = async () =>
  (
    await db.query<{ g: string }>(
      `SELECT grp AS g FROM public.ai_mature_test_leads ORDER BY raw_lead_cache_id`,
    )
  ).rows.map((r) => r.g);
const finish = (n: number, match: string, reasons = '["Same last name"]') =>
  exec(`UPDATE public.lead_enrichments SET status = 'completed', best_match = '${match}',
    best_phone = '${P}', best_reasons = '${reasons}', smart_checked_at = now(),
    candidates = '[{"name":"Jane Doe"},{"name":"Jane D"}]',
    enriched_at = created_at + interval '2 minutes' WHERE raw_lead_cache_id = '${raw(n)}'`);
type Metrics = Record<string, unknown> & { outcomes: Record<string, unknown> };
const report = async () =>
  (
    await one<{
      r: { startedAt: string; stoppedAt: string | null; bot: Metrics; team: Metrics } | null;
    }>(`SELECT public.report_ai_mature_test() AS r`)
  ).r;

describe("split", () => {
  it("changes nothing when no test runs", async () => {
    await fresh(1, 2);
    expect(await groups()).toEqual([]);
    expect([await owner(1), await owner(2)]).toEqual([BOT, BOT]);
    expect(await report()).toBeNull();
  });

  it("shares fresh leads in turn and reserves only the bot's half", async () => {
    await start();
    await fresh(1, 2, 3, 4);
    expect(await groups()).toEqual(["bot", "team", "bot", "team"]);
    expect(await Promise.all([1, 2, 3, 4].map(owner))).toEqual([BOT, null, BOT, null]);
    // The 20 second job doesn't take the team's half either.
    await exec(`SELECT public.ai_mature_reserve()`);
    expect([await owner(2), await owner(4)]).toEqual([null, null]);
  });

  it("leaves out leads the bot could not take", async () => {
    await start();
    await addLead(1, { status: "pending", category: "wrong" });
    await addLead(2, { status: "pending", phone: P });
    await addLead(3, { status: "completed", match: "Strong", best: P });
    expect(await groups()).toEqual([]);
  });

  it("never offers the team's half to the bot, even when Strong", async () => {
    await start();
    await fresh(1, 2);
    await finish(1, "Strong");
    await finish(2, "Strong");
    expect((await candidates()).map((c) => c.id)).toEqual([raw(1)]);
    await stop();
    expect((await candidates()).map((c) => c.id)).toEqual([raw(1)]);
  });

  it("gives a lead the bot can't use back to the team, still counted for the bot", async () => {
    await start();
    await fresh(1);
    await finish(1, "Weak");
    await exec(`SELECT public.ai_mature_record('${raw(1)}', 'weak_match', '{}')`);
    expect(await owner(1)).toBeNull();
    expect((await report())?.bot).toMatchObject({ leads: 1, open: 1 });
  });
});

describe("start and stop", () => {
  it("adds no leads after the stop, and the bot takes them all again", async () => {
    await start();
    await start(); // a second press does nothing
    await fresh(1, 2);
    await stop();
    await fresh(3, 4);
    expect(await groups()).toEqual(["bot", "team"]);
    expect([await owner(3), await owner(4)]).toEqual([BOT, BOT]);
    expect((await report())?.stoppedAt).toBeTruthy();
    const logs = await db.query<{ action: string }>(
      `SELECT action FROM public.activity_logs WHERE entity_type = 'ai_mature_test' ORDER BY id`,
    );
    expect(logs.rows.map((l) => l.action)).toEqual([
      "ai_mature_test_started",
      "ai_mature_test_stopped",
    ]);
  });

  it("keeps running however many wrong people come back", async () => {
    await start();
    for (let n = 1; n <= 6; n++) {
      await fresh(n);
      await finish(n, "Weak", "[]");
    }
    await fresh(7);
    expect((await groups()).length).toBe(7);
    expect((await report())?.stoppedAt).toBeNull();
  });

  it("a new test starts from zero", async () => {
    await start();
    await fresh(1);
    await stop();
    // now() is fixed per statement, so the second test starts later.
    await start();
    expect((await report())?.bot).toMatchObject({ leads: 0 });
  });

  it("can't start while the bot takes no leads, and is for admins only", async () => {
    await exec(`SELECT public.set_ai_mature_bot(false, NULL)`);
    await expect(start()).rejects.toThrow("not taking leads");
    await exec(`SELECT public.set_ai_mature_bot(true, 100)`);
    await exec(`UPDATE public.test_user SET id = '${BOT}'`);
    await expect(start()).rejects.toThrow("Only an admin");
    await expect(report()).rejects.toThrow("Not authorized");
  });
});

describe("results", () => {
  it("measures time, matches, wrong people, cost and CS results", async () => {
    await start();
    await fresh(1, 2, 3);
    await finish(1, "Strong");
    await finish(3, "Weak", '["Same city"]');
    expect(await forward(1, P)).toMatchObject({ ok: true });
    await exec(`UPDATE public.qualified_leads q SET cs_status = 'wrong_number',
      created_at = e.created_at + interval '5 minutes'
      FROM public.lead_enrichments e WHERE e.raw_lead_cache_id = q.raw_lead_cache_id`);
    const r = await report();
    expect(r?.bot).toMatchObject({
      leads: 2,
      answered: 2,
      lookupMinutes: 2,
      strong: 1,
      peopleFound: 2,
      wrongPeople: 1,
      sentByBot: 1,
      sentMinutes: 5,
      open: 1,
      costUsd: 0.007,
      outcomes: { forwarded: 1, badNumber: 1 },
    });
    expect(r?.team).toMatchObject({ leads: 1, answered: 0, lookupMinutes: null, costUsd: 0 });
  });
});
