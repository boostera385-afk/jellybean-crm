import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * set_lead_enrichment_auto: the admin switch for automatic lookup. Runs the
 * real migration on an in-memory Postgres with minimal tables.
 */

const MIGRATION = "lead_enrichment_auto_switch";
const ADMIN = "10000000-0000-4000-8000-000000000001";
const MATURER = "10000000-0000-4000-8000-000000000002";
const lead = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const BASE = `
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE SCHEMA auth;
  CREATE TABLE public.session_user_id(id uuid);
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT id FROM public.session_user_id LIMIT 1 $$;
  CREATE TABLE public.user_roles(user_id uuid, role text);
  CREATE FUNCTION public.current_user_has_role_text(_role text) RETURNS boolean LANGUAGE sql AS
    $$ SELECT EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = auth.uid() AND role = _role) $$;
  CREATE TABLE public.profiles(user_id uuid PRIMARY KEY, full_name text);
  CREATE TABLE public.shared_state(key text PRIMARY KEY, value jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid);
  CREATE TABLE public.lead_enrichments(raw_lead_cache_id uuid PRIMARY KEY,
    status text NOT NULL DEFAULT 'pending', last_error text,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE public.activity_logs(id serial PRIMARY KEY, action text NOT NULL, actor_id uuid,
    actor_name text, actor_role text, entity_type text, entity_id uuid, metadata jsonb,
    created_at timestamptz NOT NULL DEFAULT now());
  INSERT INTO public.user_roles VALUES ('${ADMIN}', 'admin'), ('${MATURER}', 'maturing');
  INSERT INTO public.profiles VALUES ('${ADMIN}', 'Ada Admin');
`;

let db: PGlite;
const exec = (sql: string) => db.exec(sql);
const as = (uid: string | null) =>
  exec(
    `DELETE FROM public.session_user_id; ${uid ? `INSERT INTO public.session_user_id VALUES ('${uid}');` : ""}`,
  );
const setAuto = async (on: boolean) =>
  (
    await db.query<{ r: { autoEnabled: boolean; staleSkipped: number } }>(
      `SELECT public.set_lead_enrichment_auto(${on}) AS r`,
    )
  ).rows[0].r;
const setting = async () =>
  (
    await db.query<{ value: { autoEnabled: boolean } }>(
      `SELECT value FROM public.shared_state WHERE key = 'lead_enrichment_settings'`,
    )
  ).rows[0]?.value;

beforeEach(async () => {
  db = new PGlite();
  await exec(BASE);
  const files = readdirSync("supabase/migrations").filter((f) => f.endsWith(`_${MIGRATION}.sql`));
  expect(files).toHaveLength(1);
  await exec(readFileSync(`supabase/migrations/${files[0]}`, "utf8"));
});

afterEach(async () => {
  await db?.close();
});

describe("set_lead_enrichment_auto", () => {
  it("lets an admin turn it off and on, and logs each change once", async () => {
    await as(ADMIN);
    expect(await setAuto(false)).toEqual({ autoEnabled: false, staleSkipped: 0 });
    expect(await setting()).toEqual({ autoEnabled: false });
    await setAuto(false); // no change: no second log line
    expect(await setAuto(true)).toMatchObject({ autoEnabled: true });
    const logs = await db.query<{ action: string; actor_name: string }>(
      "SELECT action, actor_name FROM public.activity_logs ORDER BY id",
    );
    expect(logs.rows).toEqual([
      { action: "lead_lookup_auto_off", actor_name: "Ada Admin" },
      { action: "lead_lookup_auto_on", actor_name: "Ada Admin" },
    ]);
  });

  it("refuses other roles and anonymous callers", async () => {
    await as(MATURER);
    await expect(setAuto(false)).rejects.toThrow(/Only an admin/);
    await as(null);
    await expect(setAuto(false)).rejects.toThrow(/Only an admin/);
    expect(await setting()).toBeUndefined();
  });

  it("skips leads queued over 48 hours ago when turned back on, and only then", async () => {
    await exec(`INSERT INTO public.lead_enrichments(raw_lead_cache_id, status, created_at) VALUES
      ('${lead(1)}', 'pending', now() - interval '3 days'),
      ('${lead(2)}', 'pending', now() - interval '2 hours'),
      ('${lead(3)}', 'completed', now() - interval '3 days')`);
    await as(ADMIN);
    expect((await setAuto(true)).staleSkipped).toBe(0); // was already on
    await setAuto(false);
    expect((await setAuto(true)).staleSkipped).toBe(1);
    const rows = await db.query<{ status: string; last_error: string | null }>(
      "SELECT status, last_error FROM public.lead_enrichments ORDER BY raw_lead_cache_id",
    );
    expect(rows.rows).toEqual([
      { status: "skipped", last_error: "Not searched: stale" },
      { status: "pending", last_error: null },
      { status: "completed", last_error: null },
    ]);
  });
});
