import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

/** Auto Run plans: the real migrations on an in-memory Postgres. */

const ADMIN = "10000000-0000-4000-8000-000000000001";
const CS_USER = "10000000-0000-4000-8000-000000000003";
const id = (n: number) => `20000000-0000-4000-8000-00000000000${n}`;
const A = { group: "A" };
const B = { group: "B" };

let db: PGlite;
let pc: string;
type Item = { id: string; name: string };
type Reply = {
  run: { id: string; status: string; items: Item[] } | null;
  awake?: boolean;
  notice?: { title: string; text: string } | null;
};

const owner = (sql = "") => db.exec(`RESET ROLE; ${sql}`);
const as = (user: string) =>
  db.exec(
    `RESET ROLE; SELECT set_config('request.jwt.claim.sub', '${user}', false); SET ROLE authenticated;`,
  );
async function one<T>(sql: string, params: unknown[] = []): Promise<T> {
  return Object.values((await db.query<Record<string, T>>(sql, params)).rows[0])[0];
}
const sync = async (report: unknown = {}) => {
  await db.exec(`RESET ROLE; SET ROLE service_role`);
  return one<Reply>(`SELECT public.bridge_sync('key-1', $1::jsonb)`, [JSON.stringify(report)]);
};
const names = (reply: Reply) => (reply.run ? reply.run.items.map((i) => i.name) : null);
/** Every profile of the run ends like this; the answer already holds what comes next. */
const end = async (reply: Reply, state = "done") => {
  const items = reply.run!.items.map((i) => ({ id: i.id }));
  if (state === "done") await sync({ items: items.map((i) => ({ ...i, state: "running" })) });
  return sync({ items: items.map((i) => ({ ...i, state })) });
};
type Options = { repeat?: boolean; daysOff?: string };
/** Working hours that are on now, unless today is a day off. */
async function save(steps: unknown[], { repeat = true, daysOff = "{}" }: Options = {}) {
  await as(ADMIN);
  return one<string>(
    `SELECT public.save_auto_cycle($1, $2::jsonb, $3, '00:00', '23:59:59.999', $4::int[], 'Sam')`,
    [pc, JSON.stringify(steps), repeat, daysOff],
  );
}
const today = () =>
  one<number>(`SELECT extract(dow FROM now() AT TIME ZONE 'Asia/Karachi')::int`).then(
    (d) => `{${d}}`,
  );
const control = async (cycle: string, action: string) => {
  await as(ADMIN);
  await db.query(`SELECT public.control_auto_cycle($1, $2)`, [cycle, action]);
};
const cycle = async () => {
  await owner();
  const sql = `SELECT status, alert, next_at FROM public.auto_cycles ORDER BY created_at DESC LIMIT 1`;
  return (await db.query<{ status: string; alert: string | null; next_at: Date | null }>(sql))
    .rows[0];
};
/** As if the last rounds were 5 hours ago. */
const rested = () =>
  owner(`UPDATE public.nextdoor_state SET last_round_at = now() - interval '5 hours';
    UPDATE public.auto_runs SET created_at = created_at - interval '5 hours'`);

beforeAll(async () => {
  db = new PGlite();
  const base = readFileSync("src/lib/auto-run-sql.test.ts", "utf8");
  await db.exec(
    /const BASE = `([\s\S]*?)`;/
      .exec(base)![1]
      .replace("${ADMIN}", ADMIN)
      .replace("${SCRAPER}", "10000000-0000-4000-8000-000000000002")
      .replace("${CS_USER}", CS_USER),
  );
  for (const file of [
    "20261225120000_auto_run",
    "20261225150000_nextdoor_state",
    "20261226080000_auto_cycles",
    "20261228140000_auto_run_by_itself",
  ]) {
    await db.exec(readFileSync(`supabase/migrations/${file}.sql`, "utf8"));
  }
}, 30_000);
afterAll(() => db?.close());
beforeEach(async () => {
  await owner(`TRUNCATE public.bridge_pcs, public.incogniton_profiles CASCADE;
    TRUNCATE public.bridge_secrets;`);
  for (const [n, group] of [
    [1, "A"],
    [2, "A"],
    [3, "B"],
    [4, null],
  ] as const) {
    await db.query(
      `INSERT INTO public.incogniton_profiles(id, incogniton_profile_id, profile_name, group_name)
       VALUES ($1, $2, $3, $4)`,
      [id(n), `inc-${n}`, `P${n}`, group],
    );
  }
  await as(ADMIN);
  const code = await one<string>(`SELECT public.create_bridge_code('Talha PC')`);
  await db.exec(`RESET ROLE; SET ROLE service_role`);
  pc = (await one<{ id: string }>(`SELECT public.bridge_pair($1, 'key-1')`, [code])).id;
});

describe("the order of a plan", () => {
  it("runs the groups in order, waits for the rest, then begins again", async () => {
    await save([B, A]);
    let reply = await sync();
    expect(names(reply)).toEqual(["P3"]);
    expect(reply.awake).toBe(true);
    reply = await end(reply);
    expect(names(reply)).toEqual(["P1", "P2"]);
    expect(reply.notice).toEqual({ title: "B is finished", text: "1 done" });
    reply = await end(reply);
    expect(reply.run).toBeNull();
    expect((await cycle()).next_at).not.toBeNull();
    await rested();
    expect(names(await sync())).toEqual(["P3"]);
  });

  it("keeps a group together when one profile is nearly rested", async () => {
    await save([A]);
    await end(await sync());
    await rested();
    await owner(`UPDATE public.nextdoor_state SET last_round_at = now() - interval '4 hours'
      + CASE WHEN profile_id = '${id(2)}' THEN interval '20 minutes' ELSE interval '0' END`);
    expect(names(await sync())).toBeNull();
    const wait = (await cycle()).next_at!.getTime() - Date.now();
    expect(Math.abs(wait - 20 * 60_000)).toBeLessThan(60_000);
  });

  it("runs every group only once a day when it doesn't repeat", async () => {
    await save([A, { name: "Extra", profiles: [id(4)] }], { repeat: false });
    const reply = await end(await sync());
    expect(names(reply)).toEqual(["P4"]);
    await end(reply);
    await owner(`UPDATE public.nextdoor_state SET last_round_at = now() - interval '5 hours';
      UPDATE public.auto_runs SET created_at = greatest(created_at - interval '5 hours',
        date_trunc('day', now() AT TIME ZONE 'Asia/Karachi') AT TIME ZONE 'Asia/Karachi')`);
    expect(names(await sync())).toBeNull();
    expect((await cycle()).next_at!.getTime()).toBeGreaterThan(Date.now());
    await owner(`UPDATE public.auto_runs SET created_at = created_at - interval '1 day'`);
    expect(names(await sync())).toEqual(["P1", "P2"]);
  });

  it("can be changed while a group runs, and lets runs by hand go first", async () => {
    const plan = await save([A]);
    const reply = await sync();
    expect(await save([B])).toBe(plan);
    await as(ADMIN);
    await db.query(`SELECT public.start_auto_run($1, $2, 'Sam')`, [pc, [id(4)]]);
    expect(names(await sync())).toEqual(["P1", "P2"]);
    const byHand = await end(reply);
    expect(names(byHand)).toEqual(["P4"]);
    expect(names(await end(byHand))).toEqual(["P3"]);
  });
});

describe("working hours", () => {
  const shift = (local: string, off = "{0}") =>
    one<string>(
      `SELECT private.auto_cycle_shift('12:00', '22:00', $1::int[], $2::timestamp)::text`,
      [off, local],
    );
  it("finds the shift that is on, or the next one after a day off", async () => {
    await owner();
    expect(await shift("2026-12-26 15:00")).toBe("2026-12-26 12:00:00");
    expect(await shift("2026-12-26 09:00")).toBe("2026-12-26 12:00:00");
    expect(await shift("2026-12-26 22:00")).toBe("2026-12-28 12:00:00");
    expect(await shift("2026-12-27 15:00")).toBe("2026-12-28 12:00:00");
  });

  it("opens nothing on a day off, and lets the PC sleep", async () => {
    await save([A], { daysOff: await today() });
    const reply = await sync();
    expect(reply).toMatchObject({ run: null, awake: false });
    expect((await cycle()).next_at!.getTime()).toBeGreaterThan(Date.now());
  });

  it("lets open profiles finish at the end, and opens no more", async () => {
    await save([A]);
    const [first] = (await sync()).run!.items;
    await sync({ items: [{ id: first.id, state: "running" }] });
    await owner(`UPDATE public.auto_cycles SET days_off = '${await today()}'`);
    expect(names(await sync())).toEqual([first.name]);
    expect((await sync({ items: [{ id: first.id, state: "done" }] })).run).toBeNull();
    expect((await cycle()).status).toBe("active");
  });
});

describe("problems", () => {
  it("goes on when some fail, and pauses when nobody in a group worked", async () => {
    await save([A, B]);
    const reply = await sync();
    const [one1, two] = reply.run!.items;
    let next = await sync({
      items: [
        { id: one1.id, state: "done" },
        { id: two.id, state: "failed" },
      ],
    });
    expect(names(next)).toEqual(["P3"]);
    expect(next.notice!.text).toBe("1 done, 1 failed");
    await owner();
    expect(await one(`SELECT alert FROM public.auto_runs WHERE id = $1`, [reply.run!.id])).toBe(
      "1 failed: P2",
    );
    await end(next);
    await rested();
    next = await end(await sync(), "failed");
    expect(next.run).toBeNull();
    expect(next.notice!.title).toBe("The Auto Run plan is paused");
    expect(await cycle()).toMatchObject({ status: "paused" });
    expect((await sync()).notice).toBeNull();
  });

  it("does not try a group that failed again and again", async () => {
    await save([B]);
    expect((await end(await sync(), "failed")).run).toBeNull();
    const { status, next_at } = await cycle();
    expect(status).toBe("active");
    expect(next_at!.getTime() - Date.now()).toBeGreaterThan(0);
    expect((await sync()).run).toBeNull();
    await rested();
    expect(names(await sync())).toEqual(["P3"]);
  });

  it("leaves out a profile that needs a login until the next day", async () => {
    await save([A]);
    await owner(
      `INSERT INTO public.nextdoor_state(profile_id, page) VALUES ('${id(1)}', 'logged_out')`,
    );
    expect(names(await sync())).toEqual(["P2"]);
    await owner(`DELETE FROM public.auto_runs;
      UPDATE public.nextdoor_state SET updated_at = now() - interval '1 day'`);
    expect(names(await sync())).toEqual(["P1", "P2"]);
  });

  it("leaves out a limited profile, and skips a group without profiles", async () => {
    await save([{ group: "Nobody" }, A]);
    await owner(`INSERT INTO public.nextdoor_state(profile_id, page, limited_until)
      VALUES ('${id(1)}', 'limited', now() + interval '10 minutes')`);
    expect(names(await sync())).toEqual(["P2"]);
  });

  it("pauses when a person stops the group", async () => {
    await save([A, B]);
    const run = (await sync()).run!;
    await as(ADMIN);
    await db.query(`SELECT public.control_auto_run($1, 'stop')`, [run.id]);
    const reply = await sync({ items: run.items.map((i) => ({ id: i.id, state: "cancelled" })) });
    expect(reply.run).toBeNull();
    expect((await cycle()).alert).toMatch(/^A was stopped/);
  });
});

describe("a day without a person", () => {
  type Many = Reply & { runs: NonNullable<Reply["run"]>[] };
  const syncMany = (report: object = {}) =>
    sync({ ...report, status: { many_runs: true } }) as Promise<Many>;
  const states = async () => {
    await owner();
    const { rows } = await db.query<{ profile_name: string; state: string }>(
      `SELECT profile_name, state FROM public.auto_run_items ORDER BY profile_name`,
    );
    return Object.fromEntries(rows.map((r) => [r.profile_name, r.state]));
  };

  it("starts the next group while the last one ends, and looks at both results", async () => {
    await save([A, B]);
    const [p1, p2] = (await syncMany()).run!.items;
    await syncMany({ items: [p1, p2].map(({ id }) => ({ id, state: "running" })) });
    const both = await syncMany();
    expect(both.runs.map((r) => r.items.map((i) => i.name))).toEqual([["P1", "P2"], ["P3"]]);
    const b = both.runs[1].items[0];
    // The later group ends first, and nothing of either result is lost.
    expect((await syncMany({ items: [{ id: b.id, state: "done" }] })).notice!.text).toBe("1 done");
    const last = await syncMany({ items: [p1, p2].map(({ id }) => ({ id, state: "failed" })) });
    expect(last.notice!.title).toBe("The Auto Run plan is paused");
    expect((await cycle()).alert).toMatch(/^No profile of A worked/);
  });

  it("pauses and stops every open group of the plan", async () => {
    const plan = await save([A, B]);
    const items = (await syncMany()).run!.items;
    await syncMany({ items: items.map(({ id }) => ({ id, state: "running" })) });
    await control(plan, "pause");
    expect((await syncMany()).runs.map((r) => r.status)).toEqual(["paused", "paused"]);
    await control(plan, "stop");
    expect((await syncMany()).runs.map((r) => r.status)).toEqual(["stopping", "stopping"]);
  });

  it("closes profiles nobody helps at the end, and lets working ones finish", async () => {
    await save([A]);
    const run = (await syncMany()).run!;
    const [p1, p2] = run.items;
    await syncMany({
      items: [
        { id: p1.id, state: "running" },
        { id: p2.id, state: "needs_help", problem: "verify" },
      ],
      pause: { run_id: run.id, reason: "x" },
    });
    await owner(`UPDATE public.auto_cycles SET days_off = '${await today()}'`);
    await syncMany();
    expect(await states()).toEqual({ P1: "running", P2: "cancelled" });
  });

  it("closes what is left from another day, and starts fresh", async () => {
    await save([A, B]);
    const run = (await syncMany()).run!;
    await syncMany({ items: [{ id: run.items[0].id, state: "needs_help" }] });
    await owner(`UPDATE public.auto_runs SET created_at = created_at - interval '2 days'`);
    await syncMany();
    const next = await syncMany();
    expect(names(next)).toEqual(["P3"]);
    expect((await cycle()).status).toBe("active");
  });

  it("can run the profiles without a group", async () => {
    await owner(`UPDATE public.incogniton_profiles SET group_name = '' WHERE id = '${id(3)}'`);
    await save([{ rest: true }, { rest: true }]);
    const reply = await sync();
    expect(names(reply)).toEqual(["P3", "P4"]);
    await owner();
    expect(await one(`SELECT label FROM public.auto_runs`)).toBe("Profiles without a group");
  });

  it("waits for profiles launched by hand", async () => {
    await save([A]);
    await owner(`UPDATE public.incogniton_profiles SET launched_by_name = 'Talha',
      last_launched_at = now() - interval '1 hour' WHERE group_name = 'A'`);
    expect(names(await sync())).toBeNull();
    const wait = (await cycle()).next_at!.getTime() - Date.now();
    expect(wait).toBeGreaterThan(0);
  });
});

describe("the buttons", () => {
  it("pauses and resumes with the running group, and stops for good", async () => {
    const plan = await save([A, B]);
    await sync();
    await control(plan, "pause");
    expect(await sync()).toMatchObject({ awake: false, run: { status: "paused" } });
    await control(plan, "resume");
    expect((await sync()).run!.status).toBe("running");
    await control(plan, "stop");
    const reply = await sync();
    expect(reply.run!.status).toBe("stopping");
    expect((await end(reply, "cancelled")).run).toBeNull();
    expect((await sync()).run).toBeNull();
    expect(await save([A])).not.toBe(plan);
  });

  it("replaces the daily run, and ends with the PC's connection", async () => {
    await save([A], { daysOff: await today() });
    await owner(`UPDATE public.bridge_pcs
      SET daily_start = greatest((now() AT TIME ZONE 'Asia/Karachi')::time - interval '1 minute', '00:00')`);
    expect((await sync()).run).toBeNull();
    await as(ADMIN);
    await db.query(`SELECT public.disconnect_bridge_pc($1)`, [pc]);
    expect((await cycle()).status).toBe("stopped");
  });

  it("refuses wrong plans and other roles", async () => {
    await expect(save([])).rejects.toThrow(/Pick at least one/);
    await expect(save([{ profiles: ["x"] }])).rejects.toThrow(/uuid/);
    await expect(save([A], { daysOff: "{0,1,2,3,4,5,6}" })).rejects.toThrow(/working day/);
    const plan = await save([A]);
    await as(CS_USER);
    expect((await db.query(`SELECT * FROM public.auto_cycles`)).rows).toHaveLength(0);
    await expect(db.query(`SELECT public.control_auto_cycle($1, 'stop')`, [plan])).rejects.toThrow(
      /can't change/,
    );
    await as(ADMIN);
    await expect(db.query(`UPDATE public.auto_cycles SET status = 'stopped'`)).rejects.toThrow(
      /permission/,
    );
  });
});
