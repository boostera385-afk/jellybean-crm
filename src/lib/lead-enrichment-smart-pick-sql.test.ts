import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * lead_enrichment_smart_pick: the ready column, the bad-number lookup and the
 * match strength the database records when the browser sent none. Runs the
 * real migrations on an in-memory Postgres with minimal tables.
 */

const raw = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const q = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const BASE = `
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE TABLE public.profiles(user_id uuid PRIMARY KEY, full_name text, email text);
  CREATE FUNCTION public.tg_set_updated_at() RETURNS trigger LANGUAGE plpgsql AS
    $$BEGIN NEW.updated_at := now(); RETURN NEW; END$$;
  CREATE FUNCTION public.lead_ai_phone(p_phone text) RETURNS text LANGUAGE sql IMMUTABLE AS
    $$SELECT CASE WHEN length(regexp_replace(p_phone,'[^0-9]','','g')) = 10
      THEN '+1' || regexp_replace(p_phone,'[^0-9]','','g') END$$;
  CREATE TABLE public.raw_lead_cache(id uuid PRIMARY KEY, data jsonb NOT NULL DEFAULT '{}', phone text);
  CREATE TABLE public.lead_enrichments(
    raw_lead_cache_id uuid PRIMARY KEY, phones jsonb NOT NULL DEFAULT '[]',
    status text NOT NULL DEFAULT 'completed', created_at timestamptz NOT NULL DEFAULT now());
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

beforeEach(async () => {
  db = new PGlite();
  await exec(BASE);
  await exec(migration("qualified_leads_number_source"));
  await exec(migration("lead_enrichment_smart_pick"));
  await exec(`
    INSERT INTO public.raw_lead_cache VALUES ('${raw(1)}', '{}', NULL), ('${raw(2)}', '{}', NULL);
    INSERT INTO public.lead_enrichments(raw_lead_cache_id, phones, best_phone, best_match, line_check)
    VALUES
      ('${raw(1)}', '[{"digits":"6034420199"},{"digits":"6034420100"}]', '6034420199', 'Strong',
       '{"status":"active"}'),
      ('${raw(2)}', '[{"digits":"6034420111"}]', '6034420111', 'Strong', '{"status":"unchecked"}');
  `);
});

afterEach(async () => {
  await db?.close();
});

describe("lead_enrichment_smart_pick", () => {
  it("marks only a Strong match with an active number as ready", async () => {
    const { rows } = await db.query<{ id: string; ready: boolean }>(
      `SELECT raw_lead_cache_id AS id, ready FROM public.lead_enrichments ORDER BY 1`,
    );
    expect(rows.map((r) => r.ready)).toEqual([true, false]);
  });

  it("rejects a malformed best phone or label", async () => {
    await expect(
      exec(
        `UPDATE public.lead_enrichments SET best_phone = '123' WHERE raw_lead_cache_id='${raw(1)}'`,
      ),
    ).rejects.toThrow();
    await expect(
      exec(
        `UPDATE public.lead_enrichments SET best_match = 'Sure' WHERE raw_lead_cache_id='${raw(1)}'`,
      ),
    ).rejects.toThrow();
  });

  it("lists numbers CS marked bad, on either number field", async () => {
    await exec(`
      INSERT INTO public.qualified_leads(id, customer_number, customer_number_2, cs_status) VALUES
        ('${q(1)}', '(512) 442-0001', NULL, 'wrong_number'),
        ('${q(2)}', '5124420002', '(512) 442-0003', 'undeliver'),
        ('${q(3)}', '5124420004', NULL, 'cx_interested');
    `);
    const { rows } = await db.query<{ d: string }>(
      `SELECT public.lead_lookup_bad_numbers(ARRAY['5124420001','5124420003','5124420004','bad']) AS d`,
    );
    expect(rows.map((r) => r.d).sort()).toEqual(["5124420001", "5124420003"]);
  });

  it("records the smart pick's label when the browser sent none", async () => {
    await exec(`
      INSERT INTO public.qualified_leads(id, customer_number, raw_lead_cache_id) VALUES
        ('${q(4)}', '(603) 442-0199', '${raw(1)}'),
        ('${q(5)}', '(603) 442-0100', '${raw(1)}');
      INSERT INTO public.qualified_leads(id, customer_number, raw_lead_cache_id, lookup_match)
        VALUES ('${q(6)}', '(603) 442-0199', '${raw(1)}', 'Possible');
    `);
    const { rows } = await db.query<{ number_source: string; lookup_match: string | null }>(
      `SELECT number_source, lookup_match FROM public.qualified_leads ORDER BY id`,
    );
    expect(rows).toEqual([
      // The picked number: the server's label.
      { number_source: "auto_lookup", lookup_match: "Strong" },
      // Another found number: no label to give.
      { number_source: "auto_lookup", lookup_match: null },
      // The browser's label is kept.
      { number_source: "auto_lookup", lookup_match: "Possible" },
    ]);
  });
});
