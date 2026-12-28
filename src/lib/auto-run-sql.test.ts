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
  runs?: { id: string; status: string; items: Item[] }[];
  awake?: boolean;
  notice?: { title: string; text: string } | null;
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
  await db.exec(readFileSync("supabase/migrations/20261225150000_nextdoor_state.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/20261226080000_auto_cycles.sql", "utf8"));
  await db.exec(readFileSync("supabase/migrations/20261228140000_auto_run_by_itself.sql", "utf8"));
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

describe("Nextdoor's limit, rest and logins", () => {
  const state = async (n: number) => {
    await owner();
    const { rows } = await db.query<{ page: string; wait: number | null }>(
      `SELECT page, round(extract(epoch FROM limited_until - now()))::int AS wait
         FROM public.nextdoor_state WHERE profile_id = $1`,
      [profile(n)],
    );
    return rows[0];
  };
  const report = async (item: Record<string, unknown>) => {
    const id = (await sync())!.run!.items[0].id;
    await sync({ items: [{ id, ...item }] });
  };

  it("leaves a limited profile out until its wait is over", async () => {
    const pc = await pair();
    await start(pc.id, [profile(1)]);
    await report({ state: "skipped", problem: "limited", problem_detail: "3600" });
    expect(await state(1)).toEqual({ page: "limited", wait: 3600 });
    expect(await start(pc.id, [profile(1), profile(2)])).toMatchObject({ added: 1, resting: 1 });
    await owner();
    await db.exec(`UPDATE public.nextdoor_state SET limited_until = now() - interval '1 second'`);
    expect(await start(pc.id, [profile(1)])).toMatchObject({ added: 1, resting: 0 });
  });

  it("waits an hour when the wait is unreadable, and never more than a day", async () => {
    const pc = await pair();
    await start(pc.id, [profile(1), profile(2)]);
    await report({ state: "skipped", problem: "limited", problem_detail: "soon" });
    await report({ state: "skipped", problem: "limited", problem_detail: "999999" });
    expect((await state(1)).wait).toBe(3600);
    expect((await state(2)).wait).toBe(86400);
  });

  it("keeps 4 hours between two rounds, also in the daily run", async () => {
    const pc = await pair();
    await start(pc.id, [profile(2)]);
    await report({ state: "running" });
    await report({ state: "done" });
    const again = await start(pc.id, [profile(2)]);
    expect(again).toMatchObject({ run_id: null, added: 0, resting: 1 });
    await owner();
    await db.exec(`UPDATE public.bridge_pcs
      SET daily_start = greatest((now() AT TIME ZONE 'Asia/Karachi')::time - interval '1 minute', '00:00')`);
    expect((await sync())!.run!.items.map((i) => i.name)).toEqual(["P3", "P1"]);
    await owner();
    await db.exec(`UPDATE public.nextdoor_state SET last_round_at = now() - interval '4 hours'`);
    expect(await start(pc.id, [profile(2)])).toMatchObject({ added: 1 });
  });

  it("remembers a needed login after the run, until the profile works again", async () => {
    const pc = await pair();
    await start(pc.id, [profile(1)]);
    await report({ state: "failed", problem: "logged_out" });
    expect((await state(1)).page).toBe("logged_out");
    expect(await start(pc.id, [profile(1)])).toMatchObject({ added: 1 });
    await report({ state: "running" });
    expect((await state(1)).page).toBe("ok");
  });

  it("is read by the profile roles only, and written by nobody", async () => {
    const pc = await pair();
    await start(pc.id, [profile(1)]);
    await report({ state: "running" });
    await as(CS_USER);
    expect((await db.query(`SELECT * FROM public.nextdoor_state`)).rows).toHaveLength(0);
    await as(SCRAPER);
    expect((await db.query(`SELECT * FROM public.nextdoor_state`)).rows).toHaveLength(1);
    await expect(db.query(`DELETE FROM public.nextdoor_state`)).rejects.toThrow(/permission/);
  });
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
    expect(await start(other.id, [profile(1)])).toMatchObject({ run_id: null, added: 0 });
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

/** A Bridge from 2.4.0 on. */
const syncMany = (report: object = {}) => sync({ ...report, status: { many_runs: true } });

describe("two runs side by side", () => {
  const ids = (reply: Sync) => reply!.runs!.map((r) => r.id);

  it("starts the next one when no profile of the first waits any more", async () => {
    const pc = await pair();
    const first = await start(pc.id, [profile(1), profile(2)]);
    const second = await start(pc.id, [profile(3)]);
    const [a, b] = (await syncMany())!.run!.items;
    expect(ids(await syncMany({ items: [{ id: a.id, state: "running" }] }))).toEqual([
      first.run_id,
    ]);
    const both = await syncMany({ items: [{ id: b.id, state: "running" }] });
    expect(ids(both)).toEqual([first.run_id, second.run_id]);
    expect(both!.runs!.map((r) => r.status)).toEqual(["running", "running"]);
    // Pause is only for its own run.
    await control(second.run_id!, "pause");
    expect((await syncMany())!.runs!.map((r) => r.status)).toEqual(["running", "paused"]);
  });

  it("does not wait for a profile someone has open, but for a paused run", async () => {
    const pc = await pair();
    const first = await start(pc.id, [profile(1)]);
    const second = await start(pc.id, [profile(3)]);
    const [a] = (await syncMany())!.run!.items;
    await control(first.run_id!, "pause");
    await syncMany({ items: [{ id: a.id, state: "waiting", problem: "already_open" }] });
    expect(ids(await syncMany())).toEqual([first.run_id]);
    await control(first.run_id!, "resume");
    await syncMany();
    expect(ids(await syncMany())).toEqual([first.run_id, second.run_id]);
  });

  it("gives an older Bridge one run at a time", async () => {
    const pc = await pair();
    const first = await start(pc.id, [profile(1)]);
    await start(pc.id, [profile(3)]);
    const [a] = (await sync())!.run!.items;
    const reply = await sync({ items: [{ id: a.id, state: "running" }] });
    expect(reply!.run!.id).toBe(first.run_id);
    expect(reply!.runs).toBeUndefined();
  });
});

describe("a pause that ends by itself", () => {
  const over = async () => {
    await owner();
    await db.exec(`UPDATE public.auto_runs SET resume_at = now() - interval '1 second'
      WHERE resume_at IS NOT NULL`);
  };
  const row = async () => {
    await owner();
    return (
      await db.query<{ status: string; wait: number | null; alert: string | null }>(
        `SELECT status, alert, round(extract(epoch FROM resume_at - now()) / 60)::int AS wait
           FROM public.auto_runs`,
      )
    ).rows[0];
  };

  it("goes on 3 times, then asks a person, whose Resume gives 3 more", async () => {
    const pc = await pair();
    const { run_id } = await start(pc.id, [profile(1)]);
    await syncMany();
    const pause = { run_id, reason: "Incogniton is closed.", retry_minutes: 15 };
    for (let i = 0; i < 3; i += 1) {
      const reply = await syncMany({ pause });
      expect(reply).toMatchObject({ awake: true, run: { status: "paused" } });
      expect(reply!.notice ?? null).toBeNull();
      expect(await row()).toMatchObject({ status: "paused", wait: 15 });
      await over();
      expect((await syncMany())!.run!.status).toBe("running");
      expect((await row()).alert).toBeNull();
    }
    const last = await syncMany({ pause });
    expect(last!.notice!.title).toBe("Auto Run is paused");
    expect(last!.awake).toBe(false);
    expect((await row()).wait).toBeNull();
    expect((await syncMany())!.run!.status).toBe("paused");
    await control(run_id!, "resume");
    await syncMany({ pause });
    expect((await row()).wait).toBe(15);
  });

  it("starts counting again when a profile worked", async () => {
    const pc = await pair();
    const { run_id } = await start(pc.id, [profile(1), profile(2)]);
    const [a] = (await syncMany())!.run!.items;
    await syncMany({ pause: { run_id, reason: "x", retry_minutes: 15 } });
    await over();
    await syncMany();
    await syncMany({ items: [{ id: a.id, state: "done" }] });
    await owner();
    expect(await one(`SELECT auto_retries FROM public.auto_runs`)).toBe(0);
  });

  it("stays when a person pauses, also during the wait", async () => {
    const pc = await pair();
    const { run_id } = await start(pc.id, [profile(1)]);
    await syncMany();
    await syncMany({ pause: { run_id, reason: "x", retry_minutes: 15 } });
    await control(run_id!, "pause");
    await over();
    expect((await syncMany())!.run!.status).toBe("paused");
  });
});

describe("work by hand", () => {
  const byHand = async (n: number, ago: string, who = "Talha") => {
    await owner();
    await db.query(
      `UPDATE public.incogniton_profiles SET last_launched_at = now() - $2::interval,
         launched_by_name = $3 WHERE id = $1`,
      [profile(n), ago, who],
    );
  };

  it("starts the 4 hour rest, but opening for a login does not", async () => {
    const pc = await pair();
    await byHand(1, "1 hour");
    await byHand(2, "5 hours");
    await byHand(3, "1 hour", "Auto Run");
    expect(await start(pc.id, [profile(1), profile(2), profile(3)])).toMatchObject({
      added: 2,
      resting: 1,
    });
    await owner();
    await db.query(
      `INSERT INTO public.nextdoor_state(profile_id, page) VALUES ($1, 'logged_out')`,
      [profile(1)],
    );
    expect(await start(pc.id, [profile(1)])).toMatchObject({ added: 1 });
  });

  it("leaves out a waiting profile someone launched in the meantime", async () => {
    const pc = await pair();
    await start(pc.id, [profile(1), profile(2)]);
    await syncMany();
    await byHand(2, "-1 second");
    expect((await syncMany())!.run!.items.map((i) => i.name)).toEqual(["P1"]);
    await owner();
    expect(await one(`SELECT problem FROM public.auto_run_items WHERE state = 'skipped'`)).toBe(
      "by_hand",
    );
  });
});

describe("times and days", () => {
  it("measures only the last try, and sums up the day for profile roles", async () => {
    const pc = await pair();
    await start(pc.id, [profile(1), profile(2)]);
    const [a, b] = (await syncMany())!.run!.items;
    const age = `UPDATE public.auto_run_items SET started_at = started_at - interval '20 minutes'`;
    await syncMany({ items: [{ id: a.id, state: "running" }] });
    await owner();
    await db.exec(age);
    await syncMany({ items: [{ id: a.id, state: "waiting" }] });
    await syncMany({ items: [{ id: a.id, state: "running" }] });
    await owner();
    await db.exec(age);
    await syncMany({
      items: [
        { id: a.id, state: "done", posts: 9, added: 4 },
        { id: b.id, state: "failed", problem: "logged_out" },
      ],
    });
    const days = `SELECT pc_name, done, failed, posts, added, average_minutes, logins FROM public.auto_run_days(7)`;
    await as(SCRAPER);
    expect((await db.query(days)).rows).toEqual([
      {
        pc_name: "Office PC",
        done: 1,
        failed: 1,
        posts: 9,
        added: 4,
        average_minutes: 20,
        logins: 1,
      },
    ]);
    await as(CS_USER);
    expect((await db.query(days)).rows).toEqual([]);
  });
});
