import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * qualified_leads.number_source: set by the database from the forwarded
 * number and what the automatic lookup found. Runs the real migration on an
 * in-memory Postgres with minimal tables.
 */

const MIGRATION = "qualified_leads_number_source";
const raw = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const q = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const BASE = `
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE TABLE public.profiles(user_id uuid PRIMARY KEY, full_name text, email text);
  CREATE FUNCTION public.tg_set_updated_at() RETURNS trigger LANGUAGE plpgsql AS
    $$BEGIN NEW.updated_at := now(); RETURN NEW; END$$;
  CREATE TABLE public.raw_lead_cache(id uuid PRIMARY KEY, data jsonb NOT NULL DEFAULT '{}', phone text);
  CREATE TABLE public.lead_enrichments(
    raw_lead_cache_id uuid PRIMARY KEY, phones jsonb NOT NULL DEFAULT '[]',
    status text NOT NULL DEFAULT 'completed', created_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE public.qualified_leads(
    id uuid PRIMARY KEY, customer_number text, raw_lead_cache_id uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    assigned_at timestamptz NOT NULL DEFAULT now(), cs_status text NOT NULL DEFAULT 'new',
    created_by uuid,
    updated_at timestamptz NOT NULL DEFAULT '2026-01-01T00:00:00Z');
  CREATE TRIGGER trg_qualified_leads_updated_at BEFORE UPDATE ON public.qualified_leads
    FOR EACH ROW EXECUTE FUNCTION public.tg_set_updated_at();
`;

let db: PGlite;
const exec = (sql: string) => db.exec(sql);
const row = async (n: number) =>
  (
    await db.query<{ number_source: string | null; lookup_match: string | null; updated_at: Date }>(
      `SELECT number_source, lookup_match, updated_at FROM public.qualified_leads WHERE id='${q(n)}'`,
    )
  ).rows[0];
const migrate = () => {
  const files = readdirSync("supabase/migrations").filter((f) => f.endsWith(`_${MIGRATION}.sql`));
  expect(files).toHaveLength(1);
  return exec(readFileSync(`supabase/migrations/${files[0]}`, "utf8"));
};

beforeEach(async () => {
  db = new PGlite();
  await exec(BASE);
  await exec(`
    INSERT INTO public.raw_lead_cache VALUES
      ('${raw(1)}', '{}', NULL),
      ('${raw(2)}', '{"Phone Source":"Post text"}', '5124420199'),
      ('${raw(3)}', '{"Phone Source":"Earlier lead, same name and place"}', '(512) 867-5309'),
      ('${raw(4)}', '{}', NULL);
    INSERT INTO public.lead_enrichments VALUES
      ('${raw(1)}', '[{"digits":"6034420199","formatted":"(603) 442-0199","kind":null}]');
  `);
});

afterEach(async () => {
  await db?.close();
});

describe("number_source on insert", () => {
  beforeEach(migrate);

  it("marks a looked-up number, whatever its format, and keeps the match label", async () => {
    await exec(`INSERT INTO public.qualified_leads(id, customer_number, raw_lead_cache_id, lookup_match)
                VALUES ('${q(1)}', '+1 (603) 442-0199', '${raw(1)}', 'Strong')`);
    expect(await row(1)).toMatchObject({ number_source: "auto_lookup", lookup_match: "Strong" });
  });

  it("marks prefilled numbers only while the forwarded number is that number", async () => {
    await exec(`INSERT INTO public.qualified_leads(id, customer_number, raw_lead_cache_id) VALUES
      ('${q(2)}', '512-442-0199', '${raw(2)}'),
      ('${q(3)}', '5128675309', '${raw(3)}'),
      ('${q(4)}', '5129990000', '${raw(3)}')`);
    expect((await row(2)).number_source).toBe("post_text");
    expect((await row(3)).number_source).toBe("earlier_lead");
    expect((await row(4)).number_source).toBe("manual");
  });

  it("ignores a client-sent source and drops the match label for other numbers", async () => {
    await exec(`INSERT INTO public.qualified_leads(id, customer_number, raw_lead_cache_id, number_source, lookup_match)
                VALUES ('${q(5)}', '5551234567', '${raw(1)}', 'auto_lookup', 'Strong')`);
    expect(await row(5)).toMatchObject({ number_source: "manual", lookup_match: null });
  });

  it("leaves leads not from Raw Leads empty", async () => {
    await exec(
      `INSERT INTO public.qualified_leads(id, customer_number) VALUES ('${q(6)}', '6034420199')`,
    );
    expect((await row(6)).number_source).toBeNull();
  });

  it("rejects unknown values", async () => {
    await expect(
      exec(`INSERT INTO public.qualified_leads(id, customer_number, raw_lead_cache_id, lookup_match)
            VALUES ('${q(7)}', '6034420199', '${raw(1)}', 'Great')`),
    ).rejects.toThrow();
  });
});

describe("number_source on update", () => {
  beforeEach(migrate);

  it("recomputes when CS changes the number, and blocks direct edits", async () => {
    await exec(`INSERT INTO public.qualified_leads(id, customer_number, raw_lead_cache_id, lookup_match)
                VALUES ('${q(1)}', '6034420199', '${raw(1)}', 'Possible')`);
    await exec(
      `UPDATE public.qualified_leads SET number_source='manual', lookup_match=NULL WHERE id='${q(1)}'`,
    );
    expect(await row(1)).toMatchObject({ number_source: "auto_lookup", lookup_match: "Possible" });

    await exec(`UPDATE public.qualified_leads SET customer_number='5129990000' WHERE id='${q(1)}'`);
    expect(await row(1)).toMatchObject({ number_source: "manual", lookup_match: null });
  });
});

describe("backfill", () => {
  it("fills only non-manual sources and leaves updated_at alone", async () => {
    await exec(`INSERT INTO public.qualified_leads(id, customer_number, raw_lead_cache_id) VALUES
      ('${q(1)}', '6034420199', '${raw(1)}'),
      ('${q(2)}', '5124420199', '${raw(2)}'),
      ('${q(3)}', '5129990000', '${raw(4)}'),
      ('${q(4)}', '5129990000', NULL)`);
    await migrate();
    expect(await row(1)).toMatchObject({ number_source: "auto_lookup" });
    expect((await row(2)).number_source).toBe("post_text");
    expect((await row(3)).number_source).toBeNull();
    expect((await row(4)).number_source).toBeNull();
    expect((await row(1)).updated_at.toISOString()).toBe("2026-01-01T00:00:00.000Z");

    // Both triggers are on again afterwards.
    await exec(`UPDATE public.qualified_leads SET customer_number='6034420199' WHERE id='${q(3)}'`);
    expect((await row(3)).number_source).toBe("manual");
    expect((await row(3)).updated_at.toISOString()).not.toBe("2026-01-01T00:00:00.000Z");
  });
});

describe("report_lead_lookup", () => {
  beforeEach(migrate);

  it("splits forwarded leads and CS outcomes by number source", async () => {
    const op = "40000000-0000-4000-8000-000000000001";
    await exec(`INSERT INTO public.profiles VALUES ('${op}', 'Ali', 'ali@example.com');
      INSERT INTO public.qualified_leads(id, customer_number, raw_lead_cache_id, cs_status, created_by) VALUES
        ('${q(1)}', '6034420199', '${raw(1)}', 'delivered', '${op}'),
        ('${q(2)}', '5129990000', '${raw(4)}', 'delivered', '${op}'),
        ('${q(3)}', '5129990001', NULL, 'new', NULL);`);
    const { rows } = await db.query<{ r: Record<string, unknown> }>(
      `SELECT public.report_lead_lookup(NULL, NULL) AS r`,
    );
    expect(rows[0].r).toEqual({
      lookups: { completed: 1 },
      forwarded: { auto_lookup: 1, other: 2 },
      outcomes: { auto_lookup: { delivered: 1 }, other: { delivered: 1, new: 1 } },
      by_user: [{ user_id: op, name: "Ali", auto_lookup: 1, other: 1 }],
    });
  });

  it("respects the date range", async () => {
    const { rows } = await db.query<{ r: Record<string, unknown> }>(
      `SELECT public.report_lead_lookup('2030-01-01', '2030-01-02') AS r`,
    );
    expect(rows[0].r).toEqual({ lookups: {}, forwarded: {}, outcomes: {}, by_user: [] });
  });
});
