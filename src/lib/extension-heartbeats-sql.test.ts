import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * extension_heartbeats: one row per Incogniton profile name, written only by
 * the webhook's RPC, readable by the Browser Profiles roles. Runs the real
 * migration on an in-memory Postgres.
 */

const ADMIN = "10000000-0000-4000-8000-000000000001";
const CS_USER = "10000000-0000-4000-8000-000000000002";

const BASE = `
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
  CREATE SCHEMA auth;
  GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
  CREATE SCHEMA private;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
    $$SELECT nullif(current_setting('request.jwt.claim.sub', true),'')::uuid$$;
  CREATE TABLE public.user_roles(user_id uuid, role text);
  CREATE FUNCTION public.current_user_has_role_text(p_role text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER AS
    $$SELECT EXISTS(SELECT 1 FROM public.user_roles WHERE user_id=auth.uid() AND role=p_role)$$;
  CREATE TABLE public.raw_lead_cache(id serial PRIMARY KEY, data jsonb NOT NULL DEFAULT '{}',
    captured_at timestamptz DEFAULT now());
  INSERT INTO public.raw_lead_cache(data, captured_at) VALUES
    ('{"Incog Account":"Dallas  3","Account Area":"Dallas, TX"}', now() - interval '2 days'),
    ('{"Incog Account":"dallas 3"}', now() - interval '1 day'),
    ('{"Incog Account":""}', now()),
    ('{"Incog Account":"Old One"}', now() - interval '40 days');
`;

let db: PGlite;
const exec = (sql: string) => db.exec(sql);
const beat = (name: string, version: string | null, area: string | null, n: number) =>
  db.query(`SELECT public.record_extension_heartbeat($1, $2, $3, $4)`, [name, version, area, n]);
const rows = async () =>
  (
    await db.query<{
      account_key: string;
      incog_account: string;
      extension_version: string | null;
      account_area: string | null;
      captures_today: number;
    }>(
      `SELECT account_key, incog_account, extension_version, account_area, captures_today
         FROM public.extension_heartbeats ORDER BY 1`,
    )
  ).rows;

beforeEach(async () => {
  db = new PGlite();
  await exec(BASE);
  const files = readdirSync("supabase/migrations").filter((f) =>
    f.endsWith("_extension_heartbeats.sql"),
  );
  expect(files).toHaveLength(1);
  await exec(readFileSync(`supabase/migrations/${files[0]}`, "utf8"));
  const unnamed = readdirSync("supabase/migrations").filter((f) =>
    f.endsWith("_extension_unnamed_reports.sql"),
  );
  expect(unnamed).toHaveLength(1);
  await exec(readFileSync(`supabase/migrations/${unnamed[0]}`, "utf8"));
  await exec(`INSERT INTO public.user_roles VALUES ('${ADMIN}','admin'), ('${CS_USER}','cs');`);
});

afterEach(async () => {
  await db?.close();
});

describe("extension_heartbeats", () => {
  it("backfills profiles that captured in the last 30 days, version unknown", async () => {
    expect(await rows()).toEqual([
      {
        account_key: "dallas 3",
        incog_account: expect.stringMatching(/^dallas 3$/i),
        extension_version: null,
        account_area: "Dallas, TX",
        captures_today: 0,
      },
    ]);
  });

  it("records one row per name, adds today's captures and keeps a known area", async () => {
    await beat("  Dallas   3 ", "7.5.0", null, 4);
    await beat("DALLAS 3", "7.5.0", "Plano, TX", 2);
    await beat("Austin 12", "not-a-version", "Austin, TX", 0);
    await beat("   ", "7.5.0", null, 9);
    expect(await rows()).toEqual([
      {
        account_key: "austin 12",
        incog_account: "Austin 12",
        extension_version: null,
        account_area: "Austin, TX",
        captures_today: 0,
      },
      {
        account_key: "dallas 3",
        incog_account: "DALLAS 3",
        extension_version: "7.5.0",
        account_area: "Plano, TX",
        captures_today: 6,
      },
    ]);
  });

  it("starts the count again on a new day", async () => {
    await beat("Dallas 3", "7.5.0", null, 4);
    await exec(`UPDATE public.extension_heartbeats SET captures_day = captures_day - 1`);
    await beat("Dallas 3", "7.5.0", null, 1);
    expect((await rows())[0].captures_today).toBe(1);
  });

  it("is readable by Browser Profiles roles only and written only by the service role", async () => {
    await exec(
      `SET ROLE authenticated; SELECT set_config('request.jwt.claim.sub', '${ADMIN}', false)`,
    );
    expect((await db.query(`SELECT * FROM public.extension_heartbeats`)).rows).toHaveLength(1);
    await expect(beat("X", "7.5.0", null, 1)).rejects.toThrow(/permission denied/);
    await expect(
      db.query(`UPDATE public.extension_heartbeats SET extension_version = '9.9.9'`),
    ).rejects.toThrow(/permission denied/);
    await exec(`SELECT set_config('request.jwt.claim.sub', '${CS_USER}', false)`);
    expect((await db.query(`SELECT * FROM public.extension_heartbeats`)).rows).toHaveLength(0);
    await exec(`RESET ROLE`);
  });
});

describe("extension_unnamed_reports", () => {
  const report = (version: string | null, n: number) =>
    db.query(`SELECT public.record_unnamed_extension_report($1, $2)`, [version, n]);
  const counts = async () =>
    (await db.query(`SELECT version, captures FROM public.extension_unnamed_reports ORDER BY 1`))
      .rows;

  it("adds up the posts per version and stores an unknown version as empty", async () => {
    await report("7.6.0", 2);
    await report(" 7.6.0 ", 3);
    await report(null, 4);
    await report("junk", 1);
    await report("7.6.0", 0);
    expect(await counts()).toEqual([
      { version: "", captures: 5 },
      { version: "7.6.0", captures: 5 },
    ]);
  });

  it("is readable by Browser Profiles roles only and written only by the service role", async () => {
    await exec(`SET ROLE service_role`);
    await report("7.6.0", 1);
    await exec(
      `SET ROLE authenticated; SELECT set_config('request.jwt.claim.sub', '${ADMIN}', false)`,
    );
    expect(await counts()).toHaveLength(1);
    await expect(report("7.6.0", 1)).rejects.toThrow(/permission denied/);
    await expect(db.query(`DELETE FROM public.extension_unnamed_reports`)).rejects.toThrow(
      /permission denied/,
    );
    await exec(`SELECT set_config('request.jwt.claim.sub', '${CS_USER}', false)`);
    expect(await counts()).toHaveLength(0);
    await exec(`RESET ROLE`);
  });
});
