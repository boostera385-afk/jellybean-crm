import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * lead_lookup_wrong_people and people_directory: the table and its access, the
 * health counts and the report, on an in-memory Postgres with minimal tables.
 */
const ADMIN = "10000000-0000-4000-8000-000000000001";
const id = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const migration = (name: string) => {
  const files = readdirSync("supabase/migrations").filter((f) => f.endsWith(`_${name}.sql`));
  expect(files).toHaveLength(1);
  return readFileSync(`supabase/migrations/${files[0]}`, "utf8");
};

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth; CREATE SCHEMA private;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT '${ADMIN}'::uuid $$;
    CREATE FUNCTION public.current_user_has_role_text(r text) RETURNS boolean LANGUAGE sql AS
      $$ SELECT r = 'admin' $$;
    CREATE TABLE public.shared_state(key text PRIMARY KEY, value jsonb);
    CREATE TABLE public.phone_active_checks(digits text, checked_at timestamptz);
    CREATE TABLE public.profiles(user_id uuid, full_name text, email text);
    CREATE TABLE public.qualified_leads(cs_status text, created_by uuid, raw_lead_cache_id uuid,
      number_source text, lookup_match text, assigned_at timestamptz);
    CREATE TABLE public.lead_enrichments(raw_lead_cache_id uuid PRIMARY KEY, status text,
      source text NOT NULL DEFAULT 'apify', retry_count integer DEFAULT 0, last_error text,
      phones jsonb DEFAULT '[]', best_reasons jsonb NOT NULL DEFAULT '[]', line_check jsonb,
      apify_run_id text, claimed_at timestamptz, smart_checked_at timestamptz,
      enriched_at timestamptz DEFAULT now(), created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now(),
      CONSTRAINT lead_enrichments_source_check CHECK (source IN ('apify', 'people_book')));
  `);
  await db.exec(migration("lead_lookup_wrong_people"));
  await db.exec(migration("people_directory"));
  const add = (n: number, source: string, reasons: string[], enriched = "now()") =>
    db.exec(`INSERT INTO public.lead_enrichments
      (raw_lead_cache_id, status, source, best_reasons, smart_checked_at, enriched_at)
      VALUES ('${id(n)}', 'completed', '${source}', '${JSON.stringify(reasons)}', now(), ${enriched})`);
  await add(1, "apify", ["Same last name", "Same first name"]);
  await add(2, "apify", ["Similar first name"]);
  await add(3, "apify", ["Lives in another state (VA)"]);
  await add(4, "apify", []);
  await add(5, "apify", [], "now() - interval '2 days'");
  await add(6, "people_directory", ["Same last name", "Same first name"]);
  await add(7, "people_book", []);
});
afterAll(async () => {
  await db?.close();
});

describe("people_directory migration", () => {
  it("counts paid answers with only strangers, and saved-people answers", async () => {
    const { rows } = await db.query<{ h: Record<string, number> }>(
      `SELECT public.lead_lookup_health() AS h`,
    );
    expect(rows[0].h).toMatchObject({
      found_24h: 4,
      strangers_24h: 2,
      from_book_24h: 1,
      from_directory_24h: 1,
    });
  });

  it("reports saved people apart from the People Book", async () => {
    const { rows } = await db.query<{ r: Record<string, number> }>(
      `SELECT public.report_lead_lookup() AS r`,
    );
    expect(rows[0].r).toMatchObject({ from_book: 1, from_directory: 1 });
  });

  it("refuses an unknown source and a bad person key", async () => {
    await expect(
      db.exec(
        `UPDATE public.lead_enrichments SET source = 'guess' WHERE raw_lead_cache_id = '${id(1)}'`,
      ),
    ).rejects.toThrow(/source_check/);
    await expect(
      db.exec(`INSERT INTO public.people_directory(name_key, place_key, person_key, person)
        VALUES ('ann smith', 'waco,tx', '123', '{}')`),
    ).rejects.toThrow(/check constraint/);
  });

  it("is never readable from the browser", async () => {
    await db.exec(`GRANT USAGE ON SCHEMA public TO authenticated; SET ROLE authenticated`);
    await expect(db.query(`SELECT * FROM public.people_directory`)).rejects.toThrow(
      /permission denied/,
    );
    await db.exec(`RESET ROLE`);
  });
});
