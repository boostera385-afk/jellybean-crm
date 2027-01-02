import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

/** people_directory_crm_people: CRM leads and Marshmallow customers on the page. */
const USER = "10000000-0000-4000-8000-000000000001";
const migration = (name: string) => {
  const files = readdirSync("supabase/migrations").filter((f) => f.endsWith(`_${name}.sql`));
  expect(files).toHaveLength(1);
  return readFileSync(`supabase/migrations/${files[0]}`, "utf8");
};
type Row = { name: string; source: string; reached: boolean; person_key: string };
type Page = { total: number; people: Row[] };

let db: PGlite;
const as = (role: string) =>
  db.exec(`RESET ROLE; UPDATE public.test_role SET role = '${role}'; SET ROLE authenticated`);
const val = async <T>(sql: string, params: unknown[] = []) =>
  (await db.query<{ r: T }>(`SELECT ${sql} AS r`, params)).rows[0].r;
const asOwner = async <T>(run: () => Promise<T>) => {
  await db.exec(`RESET ROLE`);
  const out = await run();
  await db.exec(`SET ROLE authenticated`);
  return out;
};
const search = (filters: object) =>
  val<Page>(`public.people_directory_search($1::jsonb, 1)`, [JSON.stringify(filters)]);
const list = async (filters: object) =>
  (await search({ all: true, sort: "name", ...filters })).people.map(
    (p) => `${p.name}/${p.source}`,
  );
const lead = (name: string, area: string, n1: string, status: string, n2: string | null = null) =>
  db.query(
    `INSERT INTO public.qualified_leads(customer_name, sub_area, customer_number, customer_number_2, cs_status)
     VALUES ($1, $2, $3, $4, $5)`,
    [name, area, n1, n2, status],
  );
const sync = () => asOwner(() => val<number>(`private.sync_directory_leads()`));
const importRows = (rows: object[]) =>
  asOwner(() =>
    val<number>(`private.import_directory_customers($1::jsonb)`, [JSON.stringify(rows)]),
  );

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
    CREATE TABLE public.activity_logs(actor_id uuid, actor_name text, actor_role text,
      action text, entity_type text, entity_id uuid, metadata jsonb);
    CREATE TABLE public.lead_enrichments(source text);
    CREATE TABLE public.people_book(search_key text, people jsonb);
    CREATE FUNCTION public.lead_lookup_number_verdicts(d text[])
      RETURNS TABLE(digits text, verdict text) LANGUAGE sql AS
      $$ SELECT x, 'verified' FROM unnest(d) x WHERE false $$;
    CREATE FUNCTION private.cs_status_reached(s text) RETURNS boolean LANGUAGE sql
      AS $$ SELECT s = 'converted' $$;
    CREATE FUNCTION private.cs_status_bad_number(s text) RETURNS boolean LANGUAGE sql
      AS $$ SELECT s = 'wrong_number' $$;
    CREATE TABLE public.qualified_leads(customer_name text, sub_area text, customer_number text,
      customer_number_2 text, cs_status text, created_at timestamptz DEFAULT now(),
      updated_at timestamptz DEFAULT now());
  `);
  const table = migration("people_directory");
  const start = table.indexOf("CREATE TABLE IF NOT EXISTS public.people_directory");
  await db.exec(table.slice(start, table.indexOf("DO $$ BEGIN")));
  for (const m of ["page", "show_all", "crm_people", "list_once"])
    await db.exec(migration(`people_directory_${m}`));
});
beforeEach(async () => {
  await db.exec(`RESET ROLE; TRUNCATE public.people_directory, public.people_directory_removed,
    public.people_directory_leads, public.people_directory_customers, public.activity_logs,
    public.people_book, public.qualified_leads`);
  // From a paid lookup; also a lead below.
  await db.exec(`INSERT INTO public.people_directory(name_key, place_key, person_key, person) VALUES
    ('ann smith','dallas,tx','5124420101', '{"name":"Ann B Smith","places":["Dallas, TX"],"phones":[
      {"digits":"5124420101","formatted":"(512) 442-0101","kind":"Wireless"},
      {"digits":"5124420102","formatted":"(512) 442-0102","kind":"Landline"}]}')`);
  await lead("Ann Smith", "Dallas, TX", "+1 (512) 442-0102", "converted");
  await lead("Mr. Joe R. O’Neil Jr.", "St. Louis, MO", "3144420103", "new", "314-442-0104");
  await lead("Kim Lee", "Waco, TX", "5124420105", "wrong_number");
  await lead("Jane D.", "Waco, TX", "5124420106", "new");
  await lead("Pat Young", "TX", "5124420107", "new");
  await as("admin");
});
afterAll(async () => {
  await db?.close();
});

describe("name, place and phone rules", () => {
  it("makes the same keys as the lookup", async () => {
    const key = (n: string) =>
      asOwner(() => val<string | null>(`private.directory_name_key($1)`, [n]));
    expect(await key("Roy & Mary Smith")).toBe("roy smith");
    expect(await key("Jason Smith - Realtor")).toBe("jason smith");
    expect(await key("Sarah M. Smith (Sally)")).toBe("sarah smith");
    for (const n of ["Jane D.", "Madonna", "", "A1 Roofing"]) expect(await key(n)).toBeNull();
    const digits = (p: string) =>
      asOwner(() => val<string | null>(`private.directory_digits($1)`, [p]));
    expect(await digits("+1 (512) 442-0101")).toBe("5124420101");
    for (const p of ["512442010", "0124420101", "44 20 7946 0958"])
      expect(await digits(p)).toBeNull();
  });
});

describe("JellyBean leads", () => {
  it("adds usable leads, without bad numbers, and shows a known person once", async () => {
    expect(await sync()).toBe(2);
    expect(await list({})).toEqual(["Ann B Smith/lookup", "Mr. Joe R. O’Neil Jr./jellybean"]);
    expect(await list({ source: "jellybean" })).toHaveLength(2);
    expect(await list({ reached: true })).toEqual(["Ann B Smith/lookup"]);
    expect((await search({ phone: "3144420104" })).people[0]).toMatchObject({
      person_key: "3144420103",
      reached: false,
    });
    expect(await val(`public.people_directory_summary()`)).toMatchObject({
      people: 2,
      with_mobile: 1,
      reached: 1,
      cities: 2,
      states: ["MO", "TX"],
    });
  });

  it("writes only differences, and follows the CRM", async () => {
    await sync();
    expect(await sync()).toBe(0);
    await asOwner(() =>
      db.exec(`UPDATE public.qualified_leads SET cs_status = 'wrong_number', updated_at = now()
        WHERE customer_number = '3144420103'`),
    );
    expect(await sync()).toBe(1);
    expect(await list({ source: "jellybean" })).toEqual(["Ann Smith/jellybean"]);
  });

  it("opens a lead and lets an admin remove them everywhere, for good", async () => {
    await sync();
    const key = `'joe o''neil','st. louis,mo','3144420103'`;
    expect(await val(`public.people_directory_person(${key})`)).toMatchObject({
      source: "jellybean",
      person: { phones: [{ formatted: "(314) 442-0103" }, { digits: "3144420104" }] },
    });
    expect(await val(`public.people_directory_remove(${key})`)).toBe(true);
    // The person known from both sources, opened from the lookup.
    expect(await val(`public.people_directory_remove('ann smith','dallas,tx','5124420101')`)).toBe(
      true,
    );
    expect(await sync()).toBe(0);
    expect((await search({ all: true })).total).toBe(0);
    expect(
      await asOwner(() => val<number>(`(SELECT count(*)::int FROM public.qualified_leads)`)),
    ).toBe(5);
  });
});

describe("one person in two cities", () => {
  const KEY = `'ann smith','dallas,tx','5124420101'`;
  beforeEach(async () => {
    await asOwner(async () => {
      // The looked-up person, as a lead elsewhere with one more number.
      await lead("Ann Smith", "Plano, TX", "5124420101", "new", "5124420109");
      // One lead twice, in two cities; and a stranger with the same name.
      await lead("Sam Poe", "Reno, NV", "7755550101", "new");
      await lead("Sam Poe", "Elko, NV", "7755550101", "new");
      await lead("Sam Poe", "Reno, NV", "7755550102", "new");
      // A parent and child from a lookup, sharing a landline.
      await db.exec(`INSERT INTO public.people_directory(name_key, place_key, person_key, person)
        SELECT 'bob ray', 'waco,tx', n, jsonb_build_object('name', 'Bob Ray', 'phones',
          jsonb_build_array(jsonb_build_object('digits', n), jsonb_build_object('digits', '2545550100')))
          FROM unnest(ARRAY['2545550101', '2545550102']) n`);
      await db.exec(`UPDATE public.qualified_leads SET created_at = now() - interval '1 day'
        WHERE sub_area = 'Elko, NV'`);
    });
    await sync();
  });

  it("lists them once, and keeps different people apart", async () => {
    const all = await search({ all: true, sort: "name" });
    const places = all.people.map((p) => `${p.name}/${p.person_key}`);
    expect(places).toEqual([
      "Ann B Smith/5124420101",
      "Bob Ray/2545550101",
      "Bob Ray/2545550102",
      "Mr. Joe R. O’Neil Jr./3144420103",
      "Sam Poe/7755550101",
      "Sam Poe/7755550102",
    ]);
    expect(await val(`public.people_directory_summary()`)).toMatchObject({
      people: 6,
      sources: { lookup: 3, jellybean: 3, marshmallow: 0 },
    });
  });

  it("still finds them by the other city or number", async () => {
    expect((await search({ name: "sam poe", text: "sam poe", city: "elko" })).total).toBe(1);
    expect((await search({ name: "plano", text: "plano" })).people[0]).toMatchObject({
      name: "Ann Smith",
      source: "jellybean",
    });
    expect((await search({ phone: "5124420109" })).total).toBe(1);
  });

  it("shows the other city and number when opened", async () => {
    const p = await val<{ other_places: string[]; person: { phones: { digits: string }[] } }>(
      `public.people_directory_person(${KEY})`,
    );
    expect(p.other_places).toEqual(["Plano, TX"]);
    expect(p.person.phones.map((x) => x.digits)).toEqual([
      "5124420101",
      "5124420102",
      "5124420109",
    ]);
  });
});

describe("Marshmallow customers", () => {
  const at = "2026-12-01T00:00:00Z";
  const ROWS = [
    {
      phone: "5124420102",
      name: "Ann",
      address: "12 Oak St, Dallas, TX 75001, USA",
      created_at: at,
    },
    {
      phone: "+17135550110",
      name: "Lou Reyes",
      address: "9 Elm Ave, Houston, TX 77002",
      created_at: at,
    },
    { phone: "7135550111", name: "Mia Fox", address: "Austin, TX", created_at: at },
    { phone: "7135550112", name: "Mia", address: "5 Pine Rd, Austin, TX 78701", created_at: at },
    {
      phone: "7135550113",
      name: "Max Hill",
      address: "7 Main St Austin, TX 78701",
      created_at: at,
    },
    { phone: "7135550114", name: "Eva Hill", city: "Reno", state: "nv", created_at: at },
  ];
  beforeEach(async () => {
    await sync();
    // Kept: 1 address for a known number, and 3 people with a full name and a clear city.
    expect(await importRows(ROWS)).toBe(4);
  });

  it("shows them to admin and sub_admin only", async () => {
    expect(await list({ source: "marshmallow" })).toEqual([
      "Eva Hill/marshmallow",
      "Lou Reyes/marshmallow",
      "Mia Fox/marshmallow",
    ]);
    await as("sub_admin");
    expect((await search({ phone: "7135550110" })).total).toBe(1);
    await as("maturing");
    expect((await search({ phone: "7135550110" })).total).toBe(0);
    await expect(search({ name: "reyes", text: "reyes", source: "marshmallow" })).rejects.toThrow(
      /Marshmallow/,
    );
    expect(
      await val(`public.people_directory_person('lou reyes','houston,tx','7135550110')`),
    ).toBeNull();
    expect(await val(`public.people_directory_summary()`)).toMatchObject({ people: 2 });
    for (const t of ["leads", "customers"])
      await expect(db.query(`SELECT * FROM public.people_directory_${t}`)).rejects.toThrow(
        /permission denied/,
      );
  });

  it("adds the address to a person we already have", async () => {
    const open = () =>
      val<{ customer_addresses: string[] }>(
        `public.people_directory_person('ann smith','dallas,tx','5124420101')`,
      );
    expect((await open()).customer_addresses).toEqual(["12 Oak St, Dallas, TX 75001"]);
    await as("maturing");
    expect((await open()).customer_addresses).toEqual([]);
  });

  it("can be imported again without bringing back a removed person", async () => {
    expect(await val(`public.people_directory_remove('lou reyes','houston,tx','7135550110')`)).toBe(
      true,
    );
    await importRows(ROWS);
    expect(await list({ source: "marshmallow" })).toHaveLength(2);
  });
});
