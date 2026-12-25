import { beforeEach, describe, expect, it, vi } from "vitest";

// A small in-memory raw_lead_cache that enforces the unique row_key the way
// Postgres does, so two requests at the same moment can be tested.
type Row = Record<string, unknown> & { id: string; row_key: string; data: Record<string, string> };
let raw: Row[] = [];
let forwarded: Array<Record<string, unknown>> = [];
let failTable: { table: string; column: string } | null = null;
let failOnce = false;
let nextId = 1;

const valueOf = (row: Record<string, unknown>, column: string) =>
  column.startsWith("data->>")
    ? (row.data as Record<string, string> | undefined)?.[column.slice(7)]
    : row[column];

function query(table: string) {
  const filters: Array<(row: Record<string, unknown>) => boolean> = [];
  const columns: string[] = [];
  let range: [number, number] | null = null;
  let run: (() => { data: unknown; error: unknown }) | null = null;
  const builder: Record<string, unknown> = {
    select: () => builder,
    order: () => builder,
    limit: () => builder,
    not: () => builder,
    range: (from: number, to: number) => ((range = [from, to]), builder),
    in: (column: string, values: unknown[]) => {
      columns.push(column);
      filters.push((row) => values.includes(valueOf(row, column)));
      return builder;
    },
    eq: (column: string, value: unknown) => {
      filters.push((row) => valueOf(row, column) === value);
      return builder;
    },
    is: (column: string, value: unknown) => {
      filters.push((row) => (valueOf(row, column) ?? null) === value);
      return builder;
    },
    gte: (column: string, value: string) => {
      filters.push((row) => String(valueOf(row, column)) >= value);
      return builder;
    },
    insert: () => Promise.resolve({ data: null, error: null }),
    update: (patch: Record<string, unknown>) => {
      run = () => {
        for (const row of raw.filter((r) => filters.every((f) => f(r)))) Object.assign(row, patch);
        return { data: null, error: null };
      };
      return builder;
    },
    upsert: (rows: Array<Record<string, unknown>>) => {
      run = () => {
        const saved = rows.filter((r) => !raw.some((old) => old.row_key === r.row_key));
        for (const r of saved) {
          raw.push({
            created_at: new Date().toISOString(),
            ...r,
            id: `id-${nextId++}`,
          } as unknown as Row);
        }
        return { data: saved.map((r) => ({ row_key: r.row_key })), error: null };
      };
      return builder;
    },
    then: (resolve: (value: unknown) => void) => {
      if (failTable && failTable.table === table && columns.includes(failTable.column)) {
        if (failOnce) failTable = null;
        return resolve({ data: null, error: { message: "canceling statement due to timeout" } });
      }
      if (run) return resolve(run());
      const source =
        table === "raw_lead_cache" ? raw : table === "qualified_leads" ? forwarded : [];
      const rows = source.filter((r) => filters.every((f) => f(r)));
      resolve({ data: range ? rows.slice(range[0], range[1] + 1) : rows, error: null });
    },
  };
  return builder;
}

vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: { from: query, rpc: async () => ({ data: null, error: null }) },
}));

const { handleNextdoorLeadsPost } = await import("./nextdoor-leads-webhook");

async function send(rows: Array<Record<string, unknown>>) {
  const res = await handleNextdoorLeadsPost(
    new Request("https://crm.test/api/public/nextdoor-leads", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Webhook-Secret": "s3cret" },
      body: JSON.stringify({ schemaVersion: "2026-04-08.nd.v1", action: "append_rows", rows }),
    }),
  );
  return { status: res.status, body: await res.json() };
}

const TEXT = "Looking for someone to repair my sliding patio door this week, any ideas?";
const link = (id: string, ending = "") => `https://nextdoor.com/p/${id}${ending}`;
const capture = (id: string, over: Record<string, unknown> = {}) => ({
  postId: link(id, `?view=${over.view ?? "a"}`),
  finalLink: link(id, `?view=${over.view ?? "a"}`),
  accountName: "Jane Miller",
  subArea: "Oak Hill",
  postDateTime: "15 hr ago",
  postText: TEXT,
  ...over,
});
const stored = (id: string, over: Partial<Row> = {}): Row => ({
  id: `old-${id}`,
  row_key: link(id, "?old"),
  canonical_post_id: id,
  canonical_lead_link: link(id),
  created_at: new Date(Date.now() - 86_400_000).toISOString(),
  category: null,
  duplicate_detected: false,
  ...over,
  data: {
    "Account Name": "Jane Miller",
    "Sub Area / Neighborhood": "Oak Hill",
    "Post Text": TEXT,
    ...(over.data ?? {}),
  },
});

describe("duplicate posts", () => {
  beforeEach(() => {
    raw = [];
    forwarded = [];
    failTable = null;
    failOnce = false;
    process.env.NEXTDOOR_WEBHOOK_SECRET = "s3cret";
  });

  it("saves one row when two requests bring the same post at the same moment", async () => {
    const [a, b] = await Promise.all([
      send([capture("AAA", { view: "one" })]),
      send([capture("AAA", { view: "two" })]),
    ]);
    expect(raw).toHaveLength(1);
    expect(a.body.added + b.body.added).toBe(1);
    // JellyJar gets its own IDs back, in both answers.
    expect([...a.body.acceptedIds, ...a.body.skippedIds]).toEqual([link("AAA", "?view=one")]);
    expect([...b.body.acceptedIds, ...b.body.skippedIds]).toEqual([link("AAA", "?view=two")]);
  });

  it("treats different link endings in one request as one post", async () => {
    const { body } = await send([capture("AAA", { view: "1" }), capture("AAA", { view: "2" })]);
    expect(raw).toHaveLength(1);
    expect(body.acceptedIds).toEqual([link("AAA", "?view=1")]);
    expect(body.skippedIds).toEqual([link("AAA", "?view=2")]);
  });

  it("skips a post saved earlier under its full link, or already forwarded", async () => {
    raw = [stored("OLD")];
    forwarded = [{ id: "q1", canonical_post_id: "FWD", canonical_lead_link: link("FWD") }];
    const { body } = await send([capture("OLD"), capture("FWD")]);
    expect(raw).toHaveLength(1);
    expect(body.added).toBe(0);
    expect(body.skippedIds).toHaveLength(2);
  });

  it.each([
    ["raw_lead_cache", "canonical_post_id"],
    ["raw_lead_cache", "data->>Account Name"],
    ["qualified_leads", "canonical_post_id"],
  ])(
    "saves nothing when the check on %s %s fails, and works on the retry",
    async (table, column) => {
      failTable = { table, column };
      failOnce = true;
      expect((await send([capture("AAA")])).status).toBe(500);
      expect(raw).toHaveLength(0);
      expect((await send([capture("AAA")])).body.added).toBe(1);
    },
  );
});

describe("the same customer posting again", () => {
  beforeEach(() => {
    raw = [stored("ONE")];
    forwarded = [];
    failTable = null;
  });

  it("sends the same text under a new post ID to Duplicate, linked to the first", async () => {
    const { body } = await send([
      capture("TWO", { postDateTime: "2 min ago", postText: `  ${TEXT.toUpperCase()} ` }),
    ]);
    expect(body.added).toBe(1);
    expect(raw[1]).toMatchObject({
      duplicate_detected: true,
      duplicate_match_type: "repost",
      duplicate_of_raw_lead_id: "old-ONE",
    });
  });

  it("links reposts inside one request to the first of them", async () => {
    raw = [];
    await send([capture("TWO"), capture("THREE")]);
    expect(raw.map((r) => r.duplicate_detected)).toEqual([false, true]);
    expect(raw[1].duplicate_of_raw_lead_id).toBe(raw[0].id);
  });

  it.each([
    ["another text", { postText: "Also need the living room painted before the holidays, please" }],
    ["one word changed", { postText: TEXT.replace("repair", "replace") }],
    ["another area", { subArea: "Lake View" }],
    ["another name", { accountName: "Jane Millar" }],
  ])("keeps a post with %s as a new lead", async (_name, over) => {
    await send([capture("TWO", over)]);
    expect(raw[1].duplicate_detected).toBe(false);
  });

  it("keeps a repost after 7 days, and one that only matches another duplicate", async () => {
    raw = [
      stored("ONE", { created_at: new Date(Date.now() - 8 * 86_400_000).toISOString() }),
      stored("MID", { duplicate_detected: true, category: "duplicate" }),
    ];
    await send([capture("TWO")]);
    expect(raw[2].duplicate_detected).toBe(false);
  });

  it("never judges very short posts", async () => {
    raw = [stored("ONE", { data: { "Post Text": "Need a handyman" } })];
    await send([capture("TWO", { postText: "Need a handyman" })]);
    expect(raw[1].duplicate_detected).toBe(false);
  });

  it("never takes the customer's profile link for the post", async () => {
    raw = [];
    const profile = "https://nextdoor.com/profile/01ABC";
    const noLink = { postId: "", finalLink: profile, profileLink: profile };
    await send([
      capture("X", { ...noLink }),
      capture("Y", { ...noLink, postText: "Now I need a painter for two bedrooms, any advice?" }),
    ]);
    expect(raw).toHaveLength(2);
    expect(raw.every((r) => r.duplicate_detected === false)).toBe(true);
  });

  it("copes with quotes in a name", async () => {
    const { status } = await send([capture("TWO", { accountName: 'Bob "Bo" Lee, Jr' })]);
    expect(status).toBe(200);
  });
});
