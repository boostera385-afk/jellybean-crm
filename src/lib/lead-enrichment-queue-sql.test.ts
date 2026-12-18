import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * Lead enrichment queue: which raw leads are queued, how a batch is claimed,
 * and who can read the results. Runs the real migration on an in-memory
 * Postgres with a minimal raw_lead_cache.
 */

const MIGRATION = "lead_enrichment_queue";
const MATURER = "10000000-0000-4000-8000-000000000001";
const CS_USER = "10000000-0000-4000-8000-000000000002";
const lead = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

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
  CREATE TABLE public.raw_lead_cache(
    id uuid PRIMARY KEY, data jsonb NOT NULL DEFAULT '{}', lead text, category text,
    phone text, duplicate_detected boolean DEFAULT false,
    captured_at timestamptz DEFAULT now());
`;

let db: PGlite;

const exec = (sql: string) => db.exec(sql);
const statusOf = async (n: number) =>
  (
    await db.query<{ status: string; retry_count: number }>(
      `SELECT status, retry_count FROM public.lead_enrichments WHERE raw_lead_cache_id='${lead(n)}'`,
    )
  ).rows[0];
const claim = async (size = 20) =>
  (
    await db.query<{ lead_id: string; full_name: string; attempt: number }>(
      `SELECT * FROM public.claim_leads_for_enrichment(${size})`,
    )
  ).rows;
const insertLead = (n: number, cols: string) =>
  exec(`INSERT INTO public.raw_lead_cache(id, data, lead, category, phone, duplicate_detected, captured_at)
        VALUES ('${lead(n)}', '{"Account Name":"Jane Doe ${n}","Poster City":"Austin, TX"}', ${cols});`);

beforeEach(async () => {
  db = new PGlite();
  await exec(BASE);
  const files = readdirSync("supabase/migrations").filter((f) => f.endsWith(`_${MIGRATION}.sql`));
  expect(files).toHaveLength(1);
  await exec(readFileSync(`supabase/migrations/${files[0]}`, "utf8"));
  await exec(
    `INSERT INTO public.user_roles VALUES ('${MATURER}','maturing'), ('${CS_USER}','cs');`,
  );
});

afterEach(async () => {
  await db?.close();
});

describe("queue trigger", () => {
  it("queues only yes leads with no phone, no category and no duplicate", async () => {
    await insertLead(1, `'yes', NULL, NULL, false, now()`);
    await insertLead(2, `'yes', NULL, '', false, now()`);
    await insertLead(3, `'no', NULL, NULL, false, now()`);
    await insertLead(4, `'yes', NULL, '5125550100', false, now()`);
    await insertLead(5, `'yes', 'set_aside', NULL, false, now()`);
    await insertLead(6, `'yes', NULL, NULL, true, now()`);
    await insertLead(7, `NULL, NULL, NULL, false, now()`);
    const rows = await db.query<{ id: string }>(
      `SELECT raw_lead_cache_id AS id FROM public.lead_enrichments ORDER BY 1`,
    );
    expect(rows.rows.map((r) => r.id)).toEqual([lead(1), lead(2)]);
    expect(await statusOf(1)).toEqual({ status: "pending", retry_count: 0 });
  });

  it("queues a lead when the AI later marks it yes, once", async () => {
    await insertLead(1, `NULL, NULL, NULL, false, now()`);
    expect(await statusOf(1)).toBeUndefined();
    await exec(`UPDATE public.raw_lead_cache SET lead='yes' WHERE id='${lead(1)}'`);
    await exec(`UPDATE public.raw_lead_cache SET lead='yes' WHERE id='${lead(1)}'`);
    const n = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.lead_enrichments`,
    );
    expect(n.rows[0].n).toBe(1);
  });

  it("does not fire on updates that leave lead untouched", async () => {
    await insertLead(1, `'yes', 'not_found', NULL, false, now()`);
    await exec(`UPDATE public.raw_lead_cache SET category=NULL WHERE id='${lead(1)}'`);
    expect(await statusOf(1)).toBeUndefined();
  });
});

describe("claim_leads_for_enrichment", () => {
  it("claims pending leads oldest first, respects the batch size and returns lead fields", async () => {
    for (const n of [1, 2, 3]) await insertLead(n, `'yes', NULL, NULL, false, now()`);
    // Lead 3 was queued first, lead 1 last.
    await exec(`UPDATE public.lead_enrichments
                SET created_at = now() - make_interval(mins => right(raw_lead_cache_id::text, 1)::int)`);
    const first = await claim(2);
    expect(first.map((r) => r.lead_id)).toEqual([lead(3), lead(2)]);
    expect(first[0].full_name).toBe("Jane Doe 3");
    expect(first[0].attempt).toBe(0);
    expect((await statusOf(3)).status).toBe("processing");
    expect((await claim(2)).map((r) => r.lead_id)).toEqual([lead(1)]);
    expect(await claim(2)).toEqual([]);
  });

  it("caps the batch at 50", async () => {
    for (let n = 1; n <= 55; n++) await insertLead(n, `'yes', NULL, NULL, false, now()`);
    expect(await claim(500)).toHaveLength(50);
  });

  it("skips leads that got a phone or were closed, including Not found", async () => {
    for (const n of [1, 2, 3]) await insertLead(n, `'yes', NULL, NULL, false, now()`);
    await exec(`UPDATE public.raw_lead_cache SET category='not_found' WHERE id='${lead(1)}';
                UPDATE public.raw_lead_cache SET phone='5125550100' WHERE id='${lead(2)}';`);
    expect((await claim()).map((r) => r.lead_id)).toEqual([lead(3)]);
    expect((await statusOf(1)).status).toBe("skipped");
    expect((await statusOf(2)).status).toBe("skipped");
  });

  it("retries failed leads below 2 retries only", async () => {
    for (const n of [1, 2]) await insertLead(n, `'yes', NULL, NULL, false, now()`);
    await exec(`UPDATE public.lead_enrichments SET status='failed', retry_count=1 WHERE raw_lead_cache_id='${lead(1)}';
                UPDATE public.lead_enrichments SET status='failed', retry_count=2 WHERE raw_lead_cache_id='${lead(2)}';`);
    expect((await claim()).map((r) => r.lead_id)).toEqual([lead(1)]);
    expect((await statusOf(2)).status).toBe("failed");
  });

  it("reclaims stuck runs after 15 minutes, counting a retry, then gives up", async () => {
    await insertLead(1, `'yes', NULL, NULL, false, now()`);
    await claim();
    expect(await claim()).toEqual([]);
    await exec(`UPDATE public.lead_enrichments SET claimed_at = now() - interval '16 minutes'`);
    const again = await claim();
    expect(again.map((r) => r.attempt)).toEqual([1]);
    await exec(
      `UPDATE public.lead_enrichments SET claimed_at = now() - interval '16 minutes', retry_count = 2`,
    );
    expect(await claim()).toEqual([]);
    expect(await statusOf(1)).toEqual({ status: "failed", retry_count: 2 });
  });

  it("never claims completed or not_found results", async () => {
    for (const n of [1, 2]) await insertLead(n, `'yes', NULL, NULL, false, now()`);
    await exec(`UPDATE public.lead_enrichments SET status='completed' WHERE raw_lead_cache_id='${lead(1)}';
                UPDATE public.lead_enrichments SET status='not_found' WHERE raw_lead_cache_id='${lead(2)}';`);
    expect(await claim()).toEqual([]);
  });
});

describe("access", () => {
  beforeEach(async () => {
    await insertLead(1, `'yes', NULL, NULL, false, now()`);
  });

  const as = async (user: string) => {
    await exec(
      `SET ROLE authenticated; SELECT set_config('request.jwt.claim.sub','${user}',false);`,
    );
  };

  it("lets maturing read results", async () => {
    await as(MATURER);
    const r = await db.query(`SELECT 1 FROM public.lead_enrichments`);
    expect(r.rows).toHaveLength(1);
  });

  it("hides results from other roles", async () => {
    await as(CS_USER);
    const r = await db.query(`SELECT 1 FROM public.lead_enrichments`);
    expect(r.rows).toHaveLength(0);
  });

  it("blocks writes and claims from signed-in users", async () => {
    await as(MATURER);
    await expect(exec(`UPDATE public.lead_enrichments SET status='completed'`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(claim()).rejects.toThrow(/permission denied/);
  });

  it("blocks anonymous reads", async () => {
    await exec(`SET ROLE anon`);
    await expect(db.query(`SELECT 1 FROM public.lead_enrichments`)).rejects.toThrow(
      /permission denied/,
    );
  });

  it("lets the service role claim", async () => {
    await exec(`SET ROLE service_role`);
    expect(await claim()).toHaveLength(1);
  });
});

describe("migration text", () => {
  const sql = readFileSync(
    `supabase/migrations/${readdirSync("supabase/migrations").find((f) => f.endsWith(`_${MIGRATION}.sql`))}`,
    "utf8",
  );

  it("uses the Vault-guarded cron pattern and keeps the big table out of Realtime", () => {
    expect(sql).toMatch(/cron\.schedule\('lead-enrichment-batch', '\*\/2 \* \* \* \*'/);
    expect(sql).toMatch(/name = 'lead_enrichment_url'/);
    expect(sql).toMatch(/name = 'lead_enrichment_key'/);
    expect(sql).toMatch(/cron\.schedule\('lead-enrichments-cleanup'/);
    expect(sql).toMatch(/interval '90 days'/);
    expect(sql).toMatch(/FOR UPDATE SKIP LOCKED/);
    expect(sql).not.toMatch(/ADD TABLE public\.raw_lead_cache/);
  });
});
