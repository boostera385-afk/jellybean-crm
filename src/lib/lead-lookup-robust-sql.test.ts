import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * lead_lookup_robust_people_book: claim cap and back-off, the People Book,
 * CS number verdicts, Ready for verified numbers, the claim order for
 * operators and the health check. Runs the real migrations on an in-memory
 * Postgres with minimal tables.
 */

const MATURER = "10000000-0000-4000-8000-000000000001";
const CS_USER = "10000000-0000-4000-8000-000000000002";
const lead = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ql = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const BASE = `
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
  CREATE SCHEMA auth;
  GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
    $$SELECT nullif(current_setting('request.jwt.claim.sub', true),'')::uuid$$;
  CREATE TABLE public.user_roles(user_id uuid, role text);
  CREATE FUNCTION public.current_user_has_role_text(p_role text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER AS
    $$SELECT EXISTS(SELECT 1 FROM public.user_roles WHERE user_id=auth.uid() AND role=p_role)$$;
  CREATE FUNCTION public.tg_set_updated_at() RETURNS trigger LANGUAGE plpgsql AS
    $$BEGIN NEW.updated_at := now(); RETURN NEW; END$$;
  CREATE TABLE public.profiles(user_id uuid PRIMARY KEY, full_name text, email text);
  CREATE TABLE public.shared_state(key text PRIMARY KEY, value jsonb, updated_at timestamptz,
    updated_by uuid);
  CREATE TABLE public.phone_active_checks(digits text PRIMARY KEY, checked_at timestamptz);
  CREATE FUNCTION public.lead_ai_phone(p_phone text) RETURNS text LANGUAGE sql IMMUTABLE AS
    $$SELECT CASE WHEN length(regexp_replace(p_phone,'[^0-9]','','g')) = 10
      THEN '+1' || regexp_replace(p_phone,'[^0-9]','','g') END$$;
  CREATE TABLE public.raw_lead_cache(
    id uuid PRIMARY KEY, data jsonb NOT NULL DEFAULT '{}', lead text, category text,
    phone text, duplicate_detected boolean DEFAULT false,
    assigned_to uuid, assigned_myself_at timestamptz,
    captured_at timestamptz DEFAULT now());
  CREATE TABLE public.qualified_leads(
    id uuid PRIMARY KEY, customer_number text, customer_number_2 text, raw_lead_cache_id uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    assigned_at timestamptz NOT NULL DEFAULT now(), cs_status text NOT NULL DEFAULT 'new',
    created_by uuid,
    updated_at timestamptz NOT NULL DEFAULT '2026-01-01T00:00:00Z');
  CREATE TRIGGER trg_qualified_leads_updated_at BEFORE UPDATE ON public.qualified_leads
    FOR EACH ROW EXECUTE FUNCTION public.tg_set_updated_at();
`;

let db: PGlite;
const exec = (sql: string) => db.exec(sql);
const migration = (name: string) => {
  const files = readdirSync("supabase/migrations").filter((f) => f.endsWith(`_${name}.sql`));
  expect(files).toHaveLength(1);
  return readFileSync(`supabase/migrations/${files[0]}`, "utf8");
};
const as = (user: string) =>
  exec(`SET ROLE authenticated; SELECT set_config('request.jwt.claim.sub', '${user}', false);`);
const reset = () => exec(`RESET ROLE; SELECT set_config('request.jwt.claim.sub', '', false);`);

const addLead = (n: number, extra = "") =>
  exec(`INSERT INTO public.raw_lead_cache(id, data, lead) VALUES
        ('${lead(n)}', '{"Account Name":"Jane Doe ${n}","Poster City":"Austin, TX"}', 'yes');
        ${extra}`);
const claim = async (size = 5, runs = 2) =>
  (
    await db.query<{ lead_id: string; attempt: number }>(
      `SELECT * FROM public.claim_leads_for_enrichment(${size}, ${runs})`,
    )
  ).rows;
const setRow = (n: number, cols: string) =>
  exec(`UPDATE public.lead_enrichments SET ${cols} WHERE raw_lead_cache_id='${lead(n)}'`);

beforeEach(async () => {
  db = new PGlite();
  await exec(BASE);
  await exec(migration("lead_enrichment_queue"));
  await exec(migration("qualified_leads_number_source"));
  await exec(migration("lead_enrichment_smart_pick"));
  await exec(migration("lead_lookup_robust_people_book"));
  await exec(
    `INSERT INTO public.user_roles VALUES ('${MATURER}','maturing'), ('${CS_USER}','cs');`,
  );
});

afterEach(async () => {
  await db?.close();
});

describe("claim: runs at once, back-off and tries", () => {
  it("claims nothing while the run cap is reached", async () => {
    for (const n of [1, 2, 3]) await addLead(n);
    await setRow(1, `status='processing', claimed_at=now(), apify_run_id='RunA'`);
    await setRow(2, `status='processing', claimed_at=now(), apify_run_id='RunB'`);
    expect(await claim(5, 2)).toEqual([]);
    expect((await claim(5, 3)).map((r) => r.lead_id)).toEqual([lead(3)]);
  });

  it("does not count a run that went quiet over 15 minutes ago", async () => {
    for (const n of [1, 2, 3]) await addLead(n);
    await setRow(
      1,
      `status='processing', claimed_at=now() - interval '20 minutes', apify_run_id='RunA'`,
    );
    await setRow(2, `status='processing', claimed_at=now(), apify_run_id='RunB'`);
    const rows = await claim(5, 2);
    // The quiet run's lead is claimed again (one try spent) with the new lead.
    expect(rows.map((r) => [r.lead_id, r.attempt])).toEqual([
      [lead(1), 1],
      [lead(3), 0],
    ]);
  });

  it("waits until next_attempt_at, and gives up after 3 tries", async () => {
    for (const n of [1, 2, 3, 4]) await addLead(n);
    await setRow(1, `status='failed', retry_count=1, next_attempt_at=now() + interval '5 minutes'`);
    await setRow(2, `status='failed', retry_count=2, next_attempt_at=now() - interval '1 minute'`);
    await setRow(3, `status='failed', retry_count=3`);
    await setRow(4, `status='pending', next_attempt_at=now() + interval '5 minutes'`);
    expect((await claim()).map((r) => r.lead_id)).toEqual([lead(2)]);
    const { rows } = await db.query<{ next_attempt_at: string | null }>(
      `SELECT next_attempt_at FROM public.lead_enrichments WHERE raw_lead_cache_id='${lead(2)}'`,
    );
    expect(rows[0].next_attempt_at).toBeNull();
  });

  it("skips leads worked in the meantime, whatever their wait", async () => {
    await addLead(1);
    await setRow(1, `status='failed', retry_count=1, next_attempt_at=now() + interval '1 hour'`);
    await exec(`UPDATE public.raw_lead_cache SET category='not_found' WHERE id='${lead(1)}'`);
    await claim();
    const { rows } = await db.query<{ status: string }>(
      `SELECT status FROM public.lead_enrichments WHERE raw_lead_cache_id='${lead(1)}'`,
    );
    expect(rows[0].status).toBe("skipped");
  });

  it("is only callable by the service role", async () => {
    await as(MATURER);
    await expect(claim()).rejects.toThrow(/permission denied/);
    await reset();
  });
});

describe("People Book", () => {
  const save = (entries: unknown[]) =>
    db.query<{ n: number }>(`SELECT public.people_book_save($1::jsonb) AS n`, [
      JSON.stringify(entries),
    ]);

  it("saves searches, updates them in place and keeps the hit count", async () => {
    await save([{ search_key: "jane doe,austin,tx", people: [{ name: "Jane" }], people_count: 1 }]);
    await db.query(`SELECT public.people_book_touch(ARRAY['jane doe,austin,tx'])`);
    await save([
      { search_key: "jane doe,austin,tx", people: [], people_count: 0, source_run_id: "R2" },
      { search_key: "jane doe,austin,tx", people: [], people_count: 0 },
      { search_key: "x", people: [] },
    ]);
    const { rows } = await db.query<{ people_count: number; hits: number; source_run_id: string }>(
      `SELECT people_count, hits, source_run_id FROM public.people_book`,
    );
    expect(rows).toEqual([{ people_count: 0, hits: 1, source_run_id: "R2" }]);
  });

  it("is never readable from the browser", async () => {
    await save([{ search_key: "jane doe,austin,tx", people: [], people_count: 0 }]);
    await as(MATURER);
    await expect(db.query(`SELECT * FROM public.people_book`)).rejects.toThrow(/permission denied/);
    await expect(save([])).rejects.toThrow(/permission denied/);
    await reset();
  });
});

describe("number verdicts", () => {
  const outcome = (n: number, phone: string, status: string, updated: string) =>
    exec(`INSERT INTO public.qualified_leads(id, customer_number, cs_status, updated_at)
          VALUES ('${ql(n)}', '${phone}', '${status}', '${updated}')`);
  const verdicts = async (digits: string[]) =>
    Object.fromEntries(
      (
        await db.query<{ digits: string; verdict: string }>(
          `SELECT * FROM public.lead_lookup_number_verdicts($1::text[])`,
          [digits],
        )
      ).rows.map((r) => [r.digits, r.verdict]),
    );

  it("uses the latest decisive CS outcome per number", async () => {
    const recent = new Date(Date.now() - 86_400_000).toISOString();
    const older = new Date(Date.now() - 2 * 86_400_000).toISOString();
    const stale = new Date(Date.now() - 400 * 86_400_000).toISOString();
    await outcome(1, "(512) 442-0001", "cx_interested", recent);
    await outcome(2, "512-442-0002", "wrong_number", older);
    await outcome(3, "5124420002", "cx_didnt_replied", recent); // not decisive
    await outcome(4, "5124420003", "undeliver", older);
    await outcome(5, "5124420003", "already_got_someone", recent); // reached later
    await outcome(6, "5124420004", "converted", stale); // reached too long ago
    await outcome(7, "5124420005", "wrong_person", stale); // bad stays bad
    expect(
      await verdicts(["5124420001", "5124420002", "5124420003", "5124420004", "5124420005", "x"]),
    ).toEqual({
      "5124420001": "verified",
      "5124420002": "blocked",
      "5124420003": "verified",
      "5124420005": "blocked",
    });
    const { rows } = await db.query<{ d: string }>(
      `SELECT public.lead_lookup_bad_numbers(ARRAY['5124420002','5124420003','5124420005']) AS d`,
    );
    expect(rows.map((r) => r.d).sort()).toEqual(["5124420002", "5124420005"]);
  });

  it("gives Lead Details the verdicts of the lead's found numbers, to lookup roles only", async () => {
    await addLead(1);
    await setRow(
      1,
      `status='completed', candidates='[{"name":"Jane","phones":[{"digits":"5124420001"},{"digits":"5124420009"}]}]'`,
    );
    await outcome(1, "5124420001", "cx_interested", new Date().toISOString());
    await as(MATURER);
    const { rows } = await db.query(
      `SELECT * FROM public.lead_lookup_phone_verdicts('${lead(1)}')`,
    );
    expect(rows).toEqual([{ digits: "5124420001", verdict: "verified" }]);
    await as(CS_USER);
    await expect(
      db.query(`SELECT * FROM public.lead_lookup_phone_verdicts('${lead(1)}')`),
    ).rejects.toThrow(/Lead lookup access required/);
    await reset();
  });
});

describe("Ready and the operator claim order", () => {
  it("counts a Strong pick with a CS-verified number as Ready", async () => {
    await addLead(1);
    await addLead(2);
    await setRow(
      1,
      `best_match='Strong', best_phone='5124420001', line_check='{"status":"verified"}'`,
    );
    await setRow(
      2,
      `best_match='Strong', best_phone='5124420002', line_check='{"status":"unknown"}'`,
    );
    const { rows } = await db.query<{ ready: boolean }>(
      `SELECT ready FROM public.lead_enrichments ORDER BY raw_lead_cache_id`,
    );
    expect(rows.map((r) => r.ready)).toEqual([true, false]);
  });

  it("hands out leads with a phone first, then Ready ones, then the rest", async () => {
    await exec(`INSERT INTO public.raw_lead_cache(id, data, lead, phone, captured_at) VALUES
      ('${lead(1)}', '{"Account Name":"Ann Lee"}', 'yes', NULL, now()),
      ('${lead(2)}', '{"Account Name":"Bob Ray"}', 'yes', NULL, now() - interval '1 hour'),
      ('${lead(3)}', '{"Account Name":"Cy Day"}', 'yes', '5125550100', now() - interval '2 hours')`);
    await setRow(
      2,
      `best_match='Strong', best_phone='5124420001', line_check='{"status":"active"}'`,
    );
    const picked: string[] = [];
    for (let i = 0; i < 3; i++) {
      await as(MATURER);
      await db.query(`SELECT public.assign_raw_leads_to_me(1)`);
      await reset();
      const { rows } = await db.query<{ id: string }>(
        `SELECT id FROM public.raw_lead_cache WHERE assigned_to IS NOT NULL`,
      );
      picked.push(...rows.map((r) => r.id).filter((id) => !picked.includes(id)));
    }
    expect(picked).toEqual([lead(3), lead(2), lead(1)]);
  });
});

describe("health check", () => {
  it("summarises the queue for lookup roles and refuses others", async () => {
    for (const n of [1, 2, 3]) await addLead(n);
    await setRow(1, `status='failed', retry_count=1, updated_at=now()`);
    await setRow(
      2,
      `status='completed', enriched_at=now(), smart_checked_at=now(), line_check='{"status":"unchecked","check_error":"key_rejected"}'`,
    );
    await as(MATURER);
    const { rows } = await db.query<{ h: Record<string, unknown> }>(
      `SELECT public.lead_lookup_health() AS h`,
    );
    expect(rows[0].h).toMatchObject({
      failed_last_hour: 1,
      waiting: 2,
      check_errors_24h: { key_rejected: 1 },
      active_checks_24h: 0,
      auto_enabled: true,
    });
    await as(CS_USER);
    await expect(db.query(`SELECT public.lead_lookup_health()`)).rejects.toThrow(
      /Lead lookup access required/,
    );
    await reset();
  });
});
