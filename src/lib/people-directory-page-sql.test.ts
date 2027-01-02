import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

/** people_directory_page: access, search, details and removal on an in-memory Postgres. */
const USER = "10000000-0000-4000-8000-000000000001";
const migration = (name: string) => {
  const files = readdirSync("supabase/migrations").filter((f) => f.endsWith(`_${name}.sql`));
  expect(files).toHaveLength(1);
  return readFileSync(`supabase/migrations/${files[0]}`, "utf8");
};
type Page = { total: number; page: number; people: { name: string; person_key: string }[] };

let db: PGlite;
const as = (role: string) =>
  db.exec(`RESET ROLE; UPDATE public.test_role SET role = '${role}'; SET ROLE authenticated`);
const call = async <T>(sql: string, params: unknown[] = []) =>
  (await db.query<{ r: T }>(`SELECT ${sql} AS r`, params)).rows[0].r;
const search = (filters: object, page = 1) =>
  call<Page>(`public.people_directory_search($1::jsonb, $2)`, [JSON.stringify(filters), page]);
const named = (text: string, extra: object = {}) => search({ name: text, text, ...extra });
const names = async (p: Promise<Page>) => (await p).people.map((x) => x.name);
const admin = async <T>(sql: string) => {
  await db.exec(`RESET ROLE`);
  const { rows } = await db.query<T>(sql);
  await db.exec(`SET ROLE authenticated`);
  return rows;
};
const insert = (name: string, place: string, phones: [string, string][]) => {
  const person = {
    name,
    age: 50,
    places: [place],
    phones: phones.map(([digits, kind]) => ({ digits, formatted: digits, kind })),
    emails: ["a@example.com"],
    addresses: ["1 Main St"],
  };
  const w = name.toLowerCase().split(" ");
  return db.query(
    `INSERT INTO public.people_directory(name_key, place_key, person_key, person)
     VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT DO NOTHING`,
    [
      `${w[0]} ${w[w.length - 1]}`,
      place.toLowerCase().replace(", ", ","),
      phones[0][0],
      JSON.stringify(person),
    ],
  );
};

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth; CREATE SCHEMA private;
    GRANT USAGE ON SCHEMA public, auth TO authenticated, anon;
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT '${USER}'::uuid $$;
    CREATE TABLE public.test_role(role text); INSERT INTO public.test_role VALUES ('admin');
    CREATE FUNCTION public.current_user_has_role_text(r text) RETURNS boolean LANGUAGE sql
      SECURITY DEFINER AS $$ SELECT r = role FROM public.test_role $$;
    CREATE TABLE public.profiles(user_id uuid, full_name text, email text);
    INSERT INTO public.profiles VALUES ('${USER}', 'Test User', 't@example.com');
    CREATE TABLE public.activity_logs(actor_id uuid, actor_name text, actor_role text,
      action text, entity_type text, entity_id uuid, metadata jsonb);
    CREATE TABLE public.lead_enrichments(source text);
    INSERT INTO public.lead_enrichments VALUES ('apify'), ('people_book'), ('people_directory');
    CREATE TABLE public.people_book(search_key text, people jsonb);
    CREATE FUNCTION public.lead_lookup_number_verdicts(d text[])
      RETURNS TABLE(digits text, verdict text) LANGUAGE sql AS
      $$ SELECT x, 'verified' FROM unnest(d) x WHERE x = '5124420101' $$;
  `);
  const table = migration("people_directory");
  const start = table.indexOf("CREATE TABLE IF NOT EXISTS public.people_directory");
  await db.exec(table.slice(start, table.indexOf("DO $$ BEGIN")));
  await db.exec(migration("people_directory_page"));
  await db.exec(migration("people_directory_show_all"));
  await db.exec(migration("people_directory_crm_people"));
  await db.exec(migration("people_directory_list_once"));
});
beforeEach(async () => {
  await db.exec(`RESET ROLE; TRUNCATE public.people_directory, public.people_directory_removed,
    public.activity_logs, public.people_book`);
  await insert("Ann B Smith", "Dallas, TX", [
    ["5124420101", "Wireless"],
    ["5124420102", "Landline"],
  ]);
  await insert("Ann Smith", "Waco, TX", [["5124420103", "Landline"]]);
  await insert("Joe Dallas", "Reno, NV", [["5124420104", "Wireless"]]);
  await as("admin");
});
afterAll(async () => {
  await db?.close();
});

describe("People Directory access", () => {
  it("is for admin, sub_admin and maturing; the tables stay closed", async () => {
    for (const role of ["admin", "sub_admin", "maturing"]) {
      await as(role);
      expect((await named("smith")).total).toBe(2);
    }
    await as("cs");
    await expect(named("smith")).rejects.toThrow(/access required/);
    await expect(call(`public.people_directory_summary()`)).rejects.toThrow(/access required/);
    await expect(
      call(`public.people_directory_person('ann smith','waco,tx','5124420103')`),
    ).rejects.toThrow(/access required/);
    for (const t of ["people_directory", "people_directory_removed"]) {
      await expect(db.query(`SELECT * FROM public.${t}`)).rejects.toThrow(/permission denied/);
    }
  });
});

describe("People Directory search", () => {
  it("counts what is saved", async () => {
    expect(await call(`public.people_directory_summary()`)).toMatchObject({
      people: 3,
      with_mobile: 2,
      cities: 3,
      found_7d: 3,
      answered_free: 2,
      states: ["NV", "TX"],
    });
  });

  it("finds by name or city, state and mobile", async () => {
    expect(await names(named("dallas"))).toEqual(["Ann B Smith", "Joe Dallas"]);
    expect(await names(named("Dallas", { state: "TX" }))).toEqual(["Ann B Smith"]);
    expect(await names(named("ann smith", { city: "Waco" }))).toEqual(["Ann Smith"]);
    expect(await names(named("smith", { mobile: true }))).toEqual(["Ann B Smith"]);
  });

  it("finds any of a person's numbers, only when complete", async () => {
    expect(await names(search({ phone: "5124420102" }))).toEqual(["Ann B Smith"]);
    await expect(search({ phone: "512442" })).rejects.toThrow(/10-digit/);
  });

  it("needs 3 letters and treats % and _ as plain text", async () => {
    await expect(named("an")).rejects.toThrow(/3 letters/);
    await expect(search({ state: "TX" })).rejects.toThrow(/3 letters/);
    expect((await named("%%%")).total).toBe(0);
    expect((await named("a_n")).total).toBe(0);
  });

  it("gives 25 people a page", async () => {
    await db.exec(`RESET ROLE`);
    for (let i = 10; i < 40; i++) await insert("Kim Lee", "Austin, TX", [[`51244202${i}`, "VoIP"]]);
    await as("maturing");
    const [a, b] = [await named("kim lee"), await named("kim lee", {})];
    expect(a.total).toBe(30);
    expect(a.people).toHaveLength(25);
    expect(b.people).toEqual(a.people);
    const second = await search({ name: "kim lee", text: "kim lee" }, 2);
    expect(second.people).toHaveLength(5);
    expect(new Set([...a.people, ...second.people].map((p) => p.person_key)).size).toBe(30);
  });

  it("records the search without what was typed", async () => {
    await named("smith");
    const rows = await admin<{ action: string; metadata: object; actor_name: string }>(
      `SELECT action, metadata, actor_name FROM public.activity_logs`,
    );
    expect(rows).toEqual([
      {
        action: "people_directory.search",
        actor_name: "Test User",
        metadata: { by: "text", results: 2, page: 1 },
      },
    ]);
  });
});

describe("Show all", () => {
  it("lists everyone for admin and sub_admin, and is refused to maturing", async () => {
    for (const role of ["admin", "sub_admin"]) {
      await as(role);
      expect((await search({ all: true })).total).toBe(3);
    }
    await as("maturing");
    await expect(search({ all: true })).rejects.toThrow(/admin or sub-admin/);
    await as("cs");
    await expect(search({ all: true })).rejects.toThrow(/access required/);
  });

  it("works with state and mobile alone", async () => {
    expect(await names(search({ all: true, state: "TX" }))).toEqual(["Ann B Smith", "Ann Smith"]);
    expect(await names(search({ all: true, state: "TX", mobile: true }))).toEqual(["Ann B Smith"]);
  });

  it("sorts by name or by last found", async () => {
    await admin(`UPDATE public.people_directory SET found_at = now() - CASE name_key || place_key
      WHEN 'joe dallasreno,nv' THEN interval '1 day'
      WHEN 'ann smithwaco,tx' THEN interval '2 days' ELSE interval '3 days' END`);
    const newest = ["Joe Dallas", "Ann Smith", "Ann B Smith"];
    expect(await names(search({ all: true, sort: "newest" }))).toEqual(newest);
    expect(await names(search({ all: true, sort: "name" }))).toEqual([
      "Ann B Smith",
      "Ann Smith",
      "Joe Dallas",
    ]);
    expect(await names(named("smith", { sort: "newest" }))).toEqual(["Ann Smith", "Ann B Smith"]);
  });

  it("goes past page 20 and shows each person once", async () => {
    await admin(`INSERT INTO public.people_directory(name_key, place_key, person_key, person)
      SELECT 'kim lee', 'austin,tx', (5125000000 + g)::text,
             jsonb_build_object('name', 'Kim Lee', 'phones', '[]'::jsonb)
        FROM generate_series(1, 527) g`);
    const seen = new Set<string>();
    for (let page = 1; page <= 22; page++) {
      const r = await search({ all: true, sort: "newest" }, page);
      expect(r).toMatchObject({ total: 530, page });
      r.people.forEach((p) => seen.add(p.person_key));
    }
    expect(seen.size).toBe(530);
    expect((await search({ all: true }, 23)).people).toEqual([]);
    // A text search still stops at page 20.
    expect((await search({ name: "kim lee", text: "kim lee" }, 22)).page).toBe(20);
  });

  it("is recorded as a full list", async () => {
    await search({ all: true }, 1);
    expect(await admin(`SELECT metadata FROM public.activity_logs`)).toEqual([
      { metadata: { by: "all", results: 3, page: 1 } },
    ]);
  });
});

describe("one person", () => {
  const open = (key: string) =>
    call<Record<string, unknown> | null>(`public.people_directory_person(${key})`);
  const remove = (key: string) => call<boolean>(`public.people_directory_remove(${key})`);
  const ANN = `'ann smith','dallas,tx','5124420101'`;

  it("shows contact details and what CS said", async () => {
    expect(await open(ANN)).toMatchObject({
      person: { name: "Ann B Smith", emails: ["a@example.com"] },
      verdicts: { "5124420101": "verified" },
    });
    expect(await open(`'no one','dallas,tx','5124420101'`)).toBeNull();
  });

  it("lets only an admin remove, and keeps the person out after", async () => {
    await as("sub_admin");
    await expect(remove(ANN)).rejects.toThrow(/Only an admin/);
    await admin(`INSERT INTO public.people_book VALUES
      ('ann smith,dallas,tx', '[{"name":"Ann B Smith","phones":[{"digits":"5124420101"}]}]'),
      ('ann smith,waco,tx', '[{"name":"Ann Smith","phones":[{"digits":"5124420103"}]}]')`);
    await as("admin");
    expect(await remove(ANN)).toBe(true);
    expect(await remove(ANN)).toBe(false);
    await db.exec(`RESET ROLE`);
    // Found again in another city, with the numbers in another order.
    await insert("Ann Smith", "Plano, TX", [
      ["5124420102", "Landline"],
      ["5124420199", "Wireless"],
    ]);
    await as("admin");
    expect(await names(named("ann smith"))).toEqual(["Ann Smith"]);
    expect(await admin(`SELECT search_key FROM public.people_book`)).toEqual([
      { search_key: "ann smith,waco,tx" },
    ]);
  });
});
