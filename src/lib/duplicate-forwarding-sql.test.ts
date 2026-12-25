import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/** Runs the real migration on an in-memory Postgres with minimal tables. */
const id = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const USER = id(901);
const OTHER = id(902);

const BASE = `
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE SCHEMA auth;
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
    $$SELECT nullif(current_setting('test.uid', true), '')::uuid$$;
  CREATE TABLE public.user_roles(user_id uuid, role text);
  CREATE TABLE public.raw_lead_cache(
    id uuid PRIMARY KEY, data jsonb NOT NULL DEFAULT '{}', category text,
    canonical_post_id text, duplicate_detected boolean, assigned_to uuid,
    assigned_myself_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE public.qualified_leads(
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    raw_lead_cache_id uuid REFERENCES public.raw_lead_cache(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now());
`;

let db: PGlite;
const lead = (n: number, daysAgo: number, over: Record<string, unknown> = {}) => {
  const o = {
    name: "Jane Miller",
    area: "Oak Hill",
    text: `Post ${n}`,
    post: `P${n}`,
    category: null,
    dup: false,
    assigned: null,
    ...over,
  };
  return db.query(
    `INSERT INTO public.raw_lead_cache VALUES
       ($1, $2, $3, $4, $5, $6, $7, now() - make_interval(days => $8))`,
    [
      id(n),
      { "Account Name": o.name, "Sub Area / Neighborhood": o.area, "Post Text": o.text },
      o.category,
      o.post,
      o.dup,
      o.assigned,
      o.assigned ? new Date() : null,
      daysAgo,
    ],
  );
};
const forward = (n: number | null) =>
  db.query(`INSERT INTO public.qualified_leads(raw_lead_cache_id) VALUES ($1)`, [n && id(n)]);
const as = async (uid: string, role: string | null) => {
  await db.exec(`SET test.uid = '${uid}'; DELETE FROM public.user_roles;`);
  if (role) await db.query(`INSERT INTO public.user_roles VALUES ($1, $2)`, [uid, role]);
};
const earlier = async (...ids: number[]) =>
  (
    await db.query<Record<string, unknown>>(`SELECT * FROM public.raw_lead_earlier_posts($1)`, [
      ids.map(id),
    ])
  ).rows;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(BASE);
  await lead(1, 20, { category: "forwarded", text: "Patio door repair" });
  await lead(2, 5, { text: "Living room painting" });
  await lead(3, 0, { text: "Fence needed" });
  await lead(4, 1, { area: "Lake View" });
  await lead(5, 2, { dup: true, category: "duplicate" });
  await lead(6, 0, { name: "Old Timer" });
  await lead(7, 120, { name: "Old Timer" });
  // Forwarded twice before the rule existed.
  await db.exec(`INSERT INTO public.qualified_leads(raw_lead_cache_id, created_at) VALUES
    ('${id(1)}', now() - interval '9 days'), ('${id(1)}', now() - interval '9 days')`);
  const file = readdirSync("supabase/migrations").filter((f) =>
    f.endsWith("_one_cs_lead_per_raw_lead.sql"),
  );
  expect(file).toHaveLength(1);
  const sql = readFileSync(`supabase/migrations/${file[0]}`, "utf8");
  await db.exec(sql);
  await db.exec(sql); // can run twice
}, 30_000);
afterAll(() => db?.close());

describe("one CS lead per raw lead", () => {
  it("refuses the second forward of the same raw lead", async () => {
    await forward(2);
    await expect(forward(2)).rejects.toThrow(/uq_qualified_leads_one_per_raw_lead/);
  });

  it("allows two different posts by one customer, and leads without a raw lead", async () => {
    await forward(3);
    await forward(null);
    await forward(null);
  });

  it("allows it again after the CS lead was deleted", async () => {
    await db.query(`DELETE FROM public.qualified_leads WHERE raw_lead_cache_id = $1`, [id(3)]);
    await forward(3);
  });
});

describe("raw_lead_earlier_posts", () => {
  it("counts the other posts and describes the latest, without copies or other areas", async () => {
    await as(USER, "maturing");
    const rows = await earlier(1, 2, 3, 4);
    expect(rows.map((r) => [r.raw_id, r.earlier_posts])).toEqual(
      expect.arrayContaining([
        [id(2), 1],
        [id(3), 2],
      ]),
    );
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.raw_id === id(2))).toMatchObject({
      last_category: "forwarded",
      last_text: "Patio door repair",
    });
  });

  it("looks back 90 days only", async () => {
    expect(await earlier(6)).toEqual([]);
  });

  it("hides the text of a lead someone else works on, except from admins", async () => {
    await db.query(`UPDATE public.raw_lead_cache SET assigned_to = $1 WHERE id = $2`, [
      OTHER,
      id(2),
    ]);
    expect((await earlier(3))[0].last_text).toBeNull();
    await as(USER, "admin");
    expect((await earlier(3))[0].last_text).toBe("Living room painting");
  });

  it("is closed to other roles and to people who aren't signed in", async () => {
    await as(USER, "cs");
    await expect(earlier(3)).rejects.toThrow(/Forbidden/);
    await db.exec(`SET ROLE anon`);
    await expect(earlier(3)).rejects.toThrow(/permission denied/);
    await db.exec(`RESET ROLE`);
  });
});
