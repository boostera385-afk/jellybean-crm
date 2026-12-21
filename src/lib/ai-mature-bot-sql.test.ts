import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * AI mature bot: the SQL side (candidates, forward, record, switch, report).
 * Runs the real migration on an in-memory Postgres with minimal tables.
 */

const MIGRATION = "ai_mature_bot";
const BOT = "10000000-0000-4000-8000-000000000001";
const ADMIN = "10000000-0000-4000-8000-000000000002";
const HUMAN = "10000000-0000-4000-8000-000000000003";
const raw = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const BASE = `
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE SCHEMA auth; CREATE SCHEMA private;
  CREATE TABLE public.test_user(id uuid);
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM public.test_user LIMIT 1 $$;
  CREATE TABLE public.test_roles(user_id uuid, role text);
  CREATE FUNCTION public.current_user_has_role_text(_role text) RETURNS boolean LANGUAGE sql AS
    $$ SELECT EXISTS (SELECT 1 FROM public.test_roles WHERE user_id = auth.uid() AND role = _role) $$;
  CREATE FUNCTION private.us_phone_digits(p_value text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN length(d) = 10 THEN d WHEN length(d) = 11 AND left(d, 1) = '1' THEN substr(d, 2) END
      FROM (SELECT regexp_replace(coalesce(p_value, ''), '\\D', '', 'g') AS d) x $$;
  CREATE FUNCTION public.lead_ai_phone(p text) RETURNS text LANGUAGE sql IMMUTABLE AS
    $$ SELECT '+1' || private.us_phone_digits(p) $$;
  CREATE FUNCTION private.cs_status_reached(p_status text) RETURNS boolean LANGUAGE sql AS
    $$ SELECT p_status IN ('interested', 'not_interested', 'follow_up') $$;
  CREATE FUNCTION private.cs_status_bad_number(p_status text) RETURNS boolean LANGUAGE sql AS
    $$ SELECT p_status IN ('wrong_number', 'undeliver') $$;
  CREATE TABLE public.shared_state(key text PRIMARY KEY, value jsonb NOT NULL,
    updated_at timestamptz, updated_by uuid);
  CREATE TABLE public.profiles(user_id uuid PRIMARY KEY, full_name text, email text);
  CREATE TABLE public.raw_lead_cache(
    id uuid PRIMARY KEY, row_key text, data jsonb NOT NULL DEFAULT '{}', lead text, phone text,
    category text, lead_link text, assigned_to uuid, assigned_myself_at timestamptz,
    categorized_by uuid, categorized_at timestamptz, duplicate_detected boolean,
    canonical_post_id text, canonical_lead_link text);
  CREATE TABLE public.lead_enrichments(
    raw_lead_cache_id uuid PRIMARY KEY, status text NOT NULL DEFAULT 'completed',
    enriched_at timestamptz, best_match text, best_phone text, line_check jsonb,
    people_found integer);
  CREATE TABLE public.qualified_leads(
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), customer_name text NOT NULL,
    customer_number text NOT NULL, customer_number_2 text, extra_numbers text[], post_text text,
    context text, service text, pass_it_to text, reference text, sub_area text, main_area text,
    original_lead_link text, canonical_post_id text, canonical_lead_link text,
    raw_lead_cache_id uuid, assigned_by uuid, created_by uuid, cs_status text DEFAULT 'new',
    is_landline boolean, is_important boolean, pinned_important boolean,
    submitted_by_role text, lookup_match text, number_source text,
    created_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE public.activity_logs(id serial, actor_id uuid, actor_name text, actor_role text,
    action text, entity_type text, entity_id uuid, metadata jsonb);
  INSERT INTO public.profiles VALUES
    ('${BOT}', 'ND Ai mature 21 Dec', 'AImature@gmail.com'),
    ('${ADMIN}', 'Admin', 'admin@example.com');
  INSERT INTO public.test_roles VALUES ('${ADMIN}', 'admin');
`;

let db: PGlite;
const exec = (sql: string) => db.exec(sql);
const one = async <T>(sql: string) => (await db.query<T>(sql)).rows[0];
const migrate = () => {
  const files = readdirSync("supabase/migrations").filter((f) => f.endsWith(`_${MIGRATION}.sql`));
  expect(files).toHaveLength(1);
  return exec(readFileSync(`supabase/migrations/${files[0]}`, "utf8"));
};
const asAdmin = () =>
  exec(`DELETE FROM public.test_user; INSERT INTO public.test_user VALUES ('${ADMIN}')`);
const turnOn = async (limit = 100) => {
  await asAdmin();
  return one<{ r: Record<string, unknown> }>(
    `SELECT public.set_ai_mature_bot(true, ${limit}) AS r`,
  );
};
const addLead = (n: number, over: { match?: string; phone?: string; post?: string } = {}) =>
  exec(`
    INSERT INTO public.raw_lead_cache(id, row_key, data, lead, canonical_post_id) VALUES
      ('${raw(n)}', 'rk${n}', '{"Account Name":"Jane Doe ${n}","Post Text":"Dryer broken",
        "Account Area":"Austin, TX","Lead Link":"https://nextdoor.com/p/${n}"}', 'yes', 'post${over.post ?? n}');
    INSERT INTO public.lead_enrichments VALUES
      ('${raw(n)}', 'completed', now(), '${over.match ?? "Strong"}', '${over.phone ?? `51244201${String(n).padStart(2, "0")}`}',
       '{"status":"active"}', 2);
  `);
const forward = (n: number, phone = `51244201${String(n).padStart(2, "0")}`) =>
  one<{ r: Record<string, unknown> }>(
    `SELECT public.ai_mature_forward('${raw(n)}', '${phone}', 'Appliance Repair', 'Needs a dryer repaired.',
       '{"bestMatch":"Strong","lineStatus":"active","peopleFound":2}') AS r`,
  ).then((x) => x.r);

beforeEach(async () => {
  db = new PGlite();
  await exec(BASE);
  await migrate();
});

afterEach(async () => {
  await db?.close();
});

describe("settings", () => {
  it("starts off, linked to the AI mature user found by email", async () => {
    const s = await one<{ value: Record<string, unknown> }>(
      `SELECT value FROM public.shared_state WHERE key = 'ai_mature_bot'`,
    );
    expect(s.value).toMatchObject({ enabled: false, limit: 100, matches: ["Strong"], userId: BOT });
  });

  it("only admins can switch it; the trial start is kept on later switches", async () => {
    await exec(`INSERT INTO public.test_user VALUES ('${HUMAN}')`);
    await expect(exec(`SELECT public.set_ai_mature_bot(true, 50)`)).rejects.toThrow(
      /Only an admin/,
    );
    const on = await turnOn(50);
    expect(on.r).toMatchObject({ enabled: true, limit: 50 });
    expect(on.r).not.toHaveProperty("userId");
    const started = on.r.startedAt;
    await exec(`SELECT public.set_ai_mature_bot(false, NULL)`);
    const again = await one<{ r: Record<string, unknown> }>(
      `SELECT public.set_ai_mature_bot(true, NULL) AS r`,
    );
    expect(again.r).toMatchObject({ enabled: true, limit: 50, startedAt: started });
    const logs = await one<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.activity_logs WHERE action LIKE 'ai_mature_bot_%'`,
    );
    expect(logs.n).toBe(3);
  });

  it("rejects a limit outside 1 to 1000", async () => {
    await asAdmin();
    await expect(exec(`SELECT public.set_ai_mature_bot(true, 0)`)).rejects.toThrow(/limit/);
  });
});

describe("candidates", () => {
  it("returns nothing while the bot is off", async () => {
    await addLead(1);
    const r = await db.query(`SELECT * FROM public.ai_mature_candidates(10)`);
    expect(r.rows).toHaveLength(0);
  });

  it("returns unworked looked-up Yes leads since the trial started, once", async () => {
    await addLead(1);
    await turnOn();
    await addLead(2);
    await addLead(3);
    await addLead(4);
    await exec(`
      UPDATE public.lead_enrichments SET enriched_at = now() - interval '1 day' WHERE raw_lead_cache_id = '${raw(1)}';
      UPDATE public.raw_lead_cache SET assigned_to = '${HUMAN}' WHERE id = '${raw(3)}';
      UPDATE public.raw_lead_cache SET category = 'not_found' WHERE id = '${raw(4)}';
    `);
    const ids = async () =>
      (
        await db.query<{ id: string }>(
          `SELECT raw_lead_cache_id AS id FROM public.ai_mature_candidates(10)`,
        )
      ).rows.map((r) => r.id);
    expect(await ids()).toEqual([raw(2)]);
    await exec(`SELECT public.ai_mature_record('${raw(2)}', 'weak_match', '{"bestMatch":"Weak"}')`);
    expect(await ids()).toEqual([]);
  });
});

describe("forward", () => {
  beforeEach(async () => {
    await turnOn(2);
  });

  it("forwards as the bot: qualified lead, raw category, activity log and decision together", async () => {
    await addLead(1);
    const r = await forward(1);
    expect(r).toMatchObject({ ok: true, customerNumber: "(512) 442-0101", forwarded: 1, limit: 2 });
    const q = await one<Record<string, unknown>>(
      `SELECT * FROM public.qualified_leads WHERE id = '${r.qualifiedLeadId}'`,
    );
    expect(q).toMatchObject({
      customer_name: "Jane Doe 1",
      service: "Appliance Repair",
      context: "Needs a dryer repaired.",
      reference: "ND",
      main_area: "Austin, TX",
      created_by: BOT,
      assigned_by: BOT,
      submitted_by_role: "maturing",
      cs_status: "new",
      raw_lead_cache_id: raw(1),
      canonical_post_id: "post1",
    });
    const rl = await one<Record<string, unknown>>(
      `SELECT category, categorized_by, assigned_to FROM public.raw_lead_cache WHERE id = '${raw(1)}'`,
    );
    expect(rl).toEqual({ category: "forwarded", categorized_by: BOT, assigned_to: BOT });
    const d = await one<Record<string, unknown>>(
      `SELECT decision, reason, best_phone, qualified_lead_id FROM public.ai_mature_decisions`,
    );
    expect(d).toEqual({
      decision: "forwarded",
      reason: "strong_match",
      best_phone: "5124420101",
      qualified_lead_id: r.qualifiedLeadId,
    });
    const logs = await db.query(
      `SELECT action FROM public.activity_logs WHERE actor_id = '${BOT}'`,
    );
    expect(logs.rows).toHaveLength(2);
  });

  it("stops at the limit", async () => {
    await addLead(1);
    await addLead(2);
    await addLead(3);
    expect((await forward(1)).ok).toBe(true);
    expect((await forward(2)).ok).toBe(true);
    expect(await forward(3)).toEqual({ ok: false, reason: "limit_reached" });
  });

  it("does nothing when the team took the lead first, or the bot is off", async () => {
    await addLead(1);
    await addLead(2);
    await exec(`UPDATE public.raw_lead_cache SET assigned_to = '${HUMAN}' WHERE id = '${raw(1)}'`);
    expect(await forward(1)).toEqual({ ok: false, reason: "taken" });
    await exec(`SELECT public.set_ai_mature_bot(false, NULL)`);
    expect(await forward(2)).toEqual({ ok: false, reason: "off" });
    const n = await one<{ n: number }>(`SELECT count(*)::int AS n FROM public.qualified_leads`);
    expect(n.n).toBe(0);
  });

  it("leaves a number forwarded in the last 48 hours, or an already forwarded post, for the team", async () => {
    await addLead(1);
    await addLead(2, { post: "9" });
    await exec(`
      INSERT INTO public.qualified_leads(customer_name, customer_number, created_by)
        VALUES ('Old', '512-442-0101', '${HUMAN}');
      INSERT INTO public.qualified_leads(customer_name, customer_number, canonical_post_id, created_at)
        VALUES ('Older', '5129990000', 'post9', now() - interval '5 days');
    `);
    expect(await forward(1)).toEqual({ ok: false, reason: "number_forwarded_recently" });
    expect(await forward(2)).toEqual({ ok: false, reason: "post_already_forwarded" });
    const d = await db.query<{ decision: string }>(
      `SELECT decision FROM public.ai_mature_decisions ORDER BY reason`,
    );
    expect(d.rows.map((r) => r.decision)).toEqual(["human_review", "human_review"]);
  });

  it("leaves an impossible number for the team", async () => {
    await addLead(1);
    expect(await forward(1, "12345")).toEqual({ ok: false, reason: "bad_number" });
  });
});

describe("report_ai_mature_comparison", () => {
  it("compares the bot's CS results with the team's and keeps the leads it left", async () => {
    await turnOn();
    await addLead(1);
    await addLead(2);
    await addLead(3, { match: "Weak" });
    const a = await forward(1);
    await forward(2);
    await exec(`
      UPDATE public.qualified_leads SET cs_status = 'interested' WHERE id = '${a.qualifiedLeadId}';
      UPDATE public.qualified_leads SET cs_status = 'wrong_number' WHERE id <> '${a.qualifiedLeadId}';
      SELECT public.ai_mature_record('${raw(3)}', 'weak_match', '{"bestMatch":"Weak"}');
      UPDATE public.raw_lead_cache SET category = 'forwarded' WHERE id = '${raw(3)}';
      INSERT INTO public.qualified_leads(customer_name, customer_number, raw_lead_cache_id, created_by,
        cs_status, number_source, lookup_match)
      VALUES ('Team', '5551230000', '${raw(3)}', '${HUMAN}', 'not_interested', 'auto_lookup', 'Weak'),
             ('Team2', '5551230001', '${raw(99)}', '${HUMAN}', 'interested', 'auto_lookup', 'Strong');
    `);
    const { r } = await one<{ r: Record<string, Record<string, unknown>> }>(
      `SELECT public.report_ai_mature_comparison(NULL, NULL) AS r`,
    );
    expect(r.bot).toMatchObject({ forwarded: 2, reached: 1, interested: 1, badNumber: 1 });
    expect(r.team).toMatchObject({ forwarded: 2, reached: 2 });
    expect(r.teamStrong).toMatchObject({ forwarded: 1, interested: 1 });
    expect(r.leftForTeam).toMatchObject({
      total: 1,
      byReason: { weak_match: 1 },
      teamResult: { forwarded: 1 },
      outcomes: { forwarded: 1, reached: 1 },
    });
    expect(r.botName).toBe("ND Ai mature 21 Dec");
  });

  it("is for admins only", async () => {
    await exec(`DELETE FROM public.test_user; INSERT INTO public.test_user VALUES ('${HUMAN}')`);
    await expect(exec(`SELECT public.report_ai_mature_comparison(NULL, NULL)`)).rejects.toThrow(
      /Not authorized/,
    );
  });
});

describe("ready without IPQualityScore", () => {
  it("counts a Strong wireless number not ruled out as Ready, never VoIP or a weaker match", async () => {
    await exec(`
      INSERT INTO public.raw_lead_cache(id, lead) SELECT ('20000000-0000-4000-8000-0000000000' || n)::uuid, 'yes'
        FROM generate_series(10, 16) n;
      INSERT INTO public.lead_enrichments(raw_lead_cache_id, best_match, best_phone, line_check) VALUES
        ('${raw(10)}', 'Strong', '5124420101', '{"status":"unchecked","kind":"Wireless"}'),
        ('${raw(11)}', 'Strong', '5124420102', '{"status":"unknown","kind":null,"line_type":"Wireless"}'),
        ('${raw(12)}', 'Strong', '5124420103', '{"status":"unchecked","kind":"Voip"}'),
        ('${raw(13)}', 'Possible', '5124420104', '{"status":"unchecked","kind":"Wireless"}'),
        ('${raw(14)}', 'Strong', '5124420105', '{"status":"unknown","kind":"Wireless","active":false}'),
        ('${raw(15)}', 'Strong', '5124420106', '{"status":"active","kind":"Voip"}'),
        ('${raw(16)}', 'Strong', NULL, '{"status":"no_mobile"}');
    `);
    const r = await db.query<{ id: string; ready: boolean }>(
      `SELECT raw_lead_cache_id AS id, ready FROM public.lead_enrichments ORDER BY 1`,
    );
    expect(r.rows.map((x) => x.ready)).toEqual([true, true, false, false, false, true, false]);
  });
});
