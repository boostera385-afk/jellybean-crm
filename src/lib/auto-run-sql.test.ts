import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

/** Auto Run's tables and functions: the real migration on an in-memory Postgres. */

const ADMIN = "10000000-0000-4000-8000-000000000001";
const SCRAPER = "10000000-0000-4000-8000-000000000002";
const CS_USER = "10000000-0000-4000-8000-000000000003";
const profile = (n: number) => `20000000-0000-4000-8000-00000000000${n}`;

const BASE = `
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
  CREATE SCHEMA auth; GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
  CREATE SCHEMA private;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
    $$SELECT nullif(current_setting('request.jwt.claim.sub', true),'')::uuid$$;
  CREATE TABLE public.user_roles(user_id uuid, role text);
  CREATE FUNCTION public.current_user_has_role_text(p_role text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER AS
    $$SELECT EXISTS(SELECT 1 FROM public.user_roles WHERE user_id=auth.uid() AND role=p_role)$$;
  CREATE TABLE public.incogniton_profiles(
    id uuid PRIMARY KEY, incogniton_profile_id text NOT NULL, profile_name text NOT NULL,
    account_area text, group_name text, is_active boolean NOT NULL DEFAULT true,
    profile_priority text NOT NULL DEFAULT 'none', last_launched_at timestamptz,
    launched_by_name text, launched_by_email text, launch_history jsonb);
  INSERT INTO public.user_roles VALUES ('${ADMIN}','admin'), ('${SCRAPER}','scraping'), ('${CS_USER}','cs');
`;

let db: PGlite;
type Item = { id: string; name: string; state: string; command: string | null; position: number };
type Sync = {
  pc: { start_capacity: number };
  run: { id: string; status: string; items: Item[] } | null;
} | null;

const as = (user: string) =>
  db.exec(
    `RESET ROLE; SELECT set_config('request.jwt.claim.sub', '${user}', false); SET ROLE authenticated;`,
  );
const owner = () => db.exec(`RESET ROLE`);
async function one<T>(sql: string, params: unknown[] = []): Promise<T> {
  return Object.values((await db.query<Record<string, T>>(sql, params)).rows[0])[0];
}
const sync = async (report: unknown = {}, key = "key-1") => {
  await db.exec(`RESET ROLE; SET ROLE service_role`);
  return one<Sync>(`SELECT public.bridge_sync($1, $2::jsonb)`, [key, JSON.stringify(report)]);
};
async function pair(name = "Office PC", key = "key-1") {
  await as(ADMIN);
  const code = await one<string>(`SELECT public.create_bridge_code($1)`, [name]);
  await db.exec(`RESET ROLE; SET ROLE service_role`);
  return one<{ id: string }>(`SELECT public.bridge_pair($1, $2)`, [code, key]);
}
async function start(pc: string, ids: string[]) {
  await as(SCRAPER);
  return one<{ run_id: string | null; added: number }>(
    `SELECT public.start_auto_run($1, $2, 'Sam')`,
    [pc, ids],
  );
}
const control = async (run: string, action: string) => {
  await as(SCRAPER);
  await db.query(`SELECT public.control_auto_run($1, $2)`, [run, action]);
};

beforeAll(async () => {
  db = new PGlite();
  await db.exec(BASE);
  await db.exec(readFileSync("supabase/migrations/20261225120000_auto_run.sql", "utf8"));
}, 30_000);
afterAll(() => db?.close());
beforeEach(async () => {
  await owner();
  await db.exec(`TRUNCATE public.bridge_pcs, public.incogniton_profiles CASCADE;
    TRUNCATE public.bridge_secrets;`);
  for (const [n, priority, active] of [
    [1, "none", true],
    [2, "first", true],
    [3, "second", true],
    [4, "first", false],
  ] as const) {
    await db.query(
      `INSERT INTO public.incogniton_profiles(id, incogniton_profile_id, profile_name, is_active, profile_priority)
       VALUES ($1, $2, $3, $4, $5)`,
      [profile(n), `inc-${n}`, `P${n}`, active, priority],
    );
  }
});

describe("connecting a PC", () => {
  it("uses a code once, and only an admin can make one", async () => {
    await as(SCRAPER);
    await expect(db.query(`SELECT public.create_bridge_code('X')`)).rejects.toThrow(/admin/);
    await as(ADMIN);
    const code = await one<string>(`SELECT public.create_bridge_code('Office PC')`);
    await db.exec(`RESET ROLE; SET ROLE service_role`);
    expect(await one(`SELECT public.bridge_pair($1, 'k')`, [code.toLowerCase()])).toMatchObject({
      name: "Office PC",
    });
    expect(await one(`SELECT public.bridge_pair($1, 'k2')`, [code])).toBeNull();
  });

  it("refuses an expired code, an unknown key and a disconnected PC", async () => {
    await as(ADMIN);
    const code = await one<string>(`SELECT public.create_bridge_code('Late')`);
    await owner();
    await db.exec(`UPDATE public.bridge_secrets SET expires_at = now() - interval '1 minute'`);
    expect(await one(`SELECT public.bridge_pair($1, 'k')`, [code])).toBeNull();
    const pc = await pair();
    expect(await sync({}, "wrong")).toBeNull();
    expect((await sync())?.pc.start_capacity).toBe(6);
    await as(ADMIN);
    await db.query(`SELECT public.disconnect_bridge_pc($1)`, [pc.id]);
    expect(await sync()).toBeNull();
  });

  it("hides the keys from everyone and the rest from other roles", async () => {
    await pair();
    await as(ADMIN);
    await expect(db.query(`SELECT * FROM public.bridge_secrets`)).rejects.toThrow(/permission/);
    await expect(db.query(`SELECT public.bridge_sync('key-1', '{}')`)).rejects.toThrow(
      /permission/,
    );
    await expect(db.query(`UPDATE public.bridge_pcs SET name = 'x'`)).rejects.toThrow(/permission/);
    expect((await db.query(`SELECT * FROM public.bridge_pcs`)).rows).toHaveLength(1);
    await as(CS_USER);
    expect((await db.query(`SELECT * FROM public.bridge_pcs`)).rows).toHaveLength(0);
  });
});

describe("runs", () => {
  it("keeps the chosen order, leaves out inactive profiles and starts on the next report", async () => {
    const pc = await pair();
    expect(await start(pc.id, [profile(3), profile(4), profile(1)])).toMatchObject({ added: 2 });
    const reply = await sync();
    expect(reply?.run?.status).toBe("running");
    expect(reply?.run?.items.map((i) => i.name)).toEqual(["P3", "P1"]);
  });

  it("never puts a profile in two unfinished runs, also on another PC", async () => {
    const pc = await pair();
    const other = await pair("Second PC", "key-2");
    await start(pc.id, [profile(1), profile(2)]);
    expect(await start(other.id, [profile(1), profile(3)])).toMatchObject({ added: 1 });
    expect(await start(other.id, [profile(1)])).toEqual({ run_id: null, added: 0 });
  });

  it("records progress and launches, then completes and moves to the next run", async () => {
    const pc = await pair();
    await start(pc.id, [profile(1)]);
    const second = await start(pc.id, [profile(2)]);
    const item = (await sync())!.run!.items[0];
    const events = [{ item_id: item.id, kind: "opened", detail: "launched" }];
    await sync({ items: [{ id: item.id, state: "running", posts: 4, attempts: 1 }], events });
    await owner();
    expect(
      (
        await db.query(
          `SELECT launched_by_name, jsonb_array_length(launch_history) n
             FROM public.incogniton_profiles WHERE id = $1`,
          [profile(1)],
        )
      ).rows,
    ).toEqual([{ launched_by_name: "Auto Run", n: 1 }]);
    const reply = await sync({ items: [{ id: item.id, state: "done", posts: 9 }] });
    expect(reply?.run).toMatchObject({ id: second.run_id, status: "running" });
    // A late, repeated report can't bring a finished profile back.
    await sync({ items: [{ id: item.id, state: "running" }] });
    await owner();
    expect(await one(`SELECT state FROM public.auto_run_items WHERE id = $1`, [item.id])).toBe(
      "done",
    );
  });

  it("ignores reports about another PC's profiles", async () => {
    const pc = await pair();
    await pair("Second PC", "key-2");
    await start(pc.id, [profile(1)]);
    const item = (await sync())!.run!.items[0];
    await sync({ items: [{ id: item.id, state: "done" }] }, "key-2");
    expect((await sync())!.run!.items[0].state).toBe("waiting");
  });

  it("passes a person's answer to the Bridge until the Bridge has used it", async () => {
    const pc = await pair();
    await start(pc.id, [profile(1)]);
    const id = (await sync())!.run!.items[0].id;
    await sync({ items: [{ id, state: "needs_help", problem: "logged_out" }] });
    await as(SCRAPER);
    await db.query(`SELECT public.help_auto_run_item($1, 'continue')`, [id]);
    expect((await sync())!.run!.items[0].command).toBe("continue");
    const reply = await sync({ items: [{ id, state: "connected", command_done: "continue" }] });
    expect(reply!.run!.items[0]).toMatchObject({ state: "connected", command: null });
  });

  it("pauses with a reason, resumes, and stops once the profiles are closed", async () => {
    const pc = await pair();
    const { run_id } = await start(pc.id, [profile(1)]);
    const id = (await sync())!.run!.items[0].id;
    const paused = await sync({ pause: { run_id, reason: "Incogniton is closed." } });
    expect(paused!.run!.status).toBe("paused");
    await control(run_id!, "resume");
    expect((await sync())!.run!.status).toBe("running");
    await control(run_id!, "stop");
    expect((await sync())!.run!.status).toBe("stopping");
    expect((await sync({ items: [{ id, state: "cancelled" }] }))!.run).toBeNull();
    await owner();
    expect(await one(`SELECT status FROM public.auto_runs`)).toBe("stopped");
  });

  it("stops at once when the PC is not there, freeing its profiles", async () => {
    const pc = await pair();
    const { run_id } = await start(pc.id, [profile(1)]);
    await sync();
    await owner();
    await db.exec(`UPDATE public.bridge_pcs SET last_seen_at = now() - interval '1 hour'`);
    await control(run_id!, "stop");
    expect(await start(pc.id, [profile(1)])).toMatchObject({ added: 1 });
  });

  it("starts the daily run once, by priority, and not when it is off", async () => {
    const pc = await pair();
    expect((await sync())!.run).toBeNull();
    await owner();
    await db.exec(`UPDATE public.bridge_pcs
      SET daily_start = greatest((now() AT TIME ZONE 'Asia/Karachi')::time - interval '1 minute', '00:00')`);
    const reply = await sync();
    expect(reply!.run!.items.map((i) => i.name)).toEqual(["P2", "P3", "P1"]);
    await control(reply!.run!.id, "stop");
    await sync({ items: reply!.run!.items.map((i) => ({ id: i.id, state: "cancelled" })) });
    expect((await sync())!.run).toBeNull();
    expect(pc.id).toBeTruthy();
  });

  it("doesn't let other roles start or change runs", async () => {
    const pc = await pair();
    await as(CS_USER);
    await expect(
      db.query(`SELECT public.start_auto_run($1, $2, 'x')`, [pc.id, [profile(1)]]),
    ).rejects.toThrow(/can't start/);
  });
});
