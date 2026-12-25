import { beforeEach, describe, expect, it, vi } from "vitest";

type Call = { table: string; op: string; args: unknown[] };
const calls: Call[] = [];
let existingRaw: Array<Record<string, unknown>> = [];
let earlierProfilePhones: Array<Record<string, unknown>> = [];

// Minimal chainable stand-in for the Supabase admin client: every query is
// awaitable and returns rows from `existingRaw` for post-ID lookups only.
function query(table: string) {
  let op = "select";
  let filterColumn = "";
  const builder: Record<string, unknown> = {
    select: () => builder,
    in: (column: string) => {
      filterColumn = column;
      return builder;
    },
    lt: () => builder,
    is: () => builder,
    not: () => builder,
    limit: () => builder,
    eq: () => builder,
    update: (...args: unknown[]) => {
      op = "update";
      calls.push({ table, op, args });
      return builder;
    },
    insert: (...args: unknown[]) => {
      calls.push({ table, op: "insert", args });
      return Promise.resolve({ data: null, error: null });
    },
    order: () => builder,
    range: () => builder,
    gte: () => builder,
    upsert: (...args: unknown[]) => {
      calls.push({ table, op: "upsert", args });
      const saved = (args[0] as Array<{ row_key: string }>).map((r) => ({ row_key: r.row_key }));
      return { select: () => Promise.resolve({ data: saved, error: null }) };
    },
    then: (resolve: (value: unknown) => void) => {
      const data =
        op !== "select" || table !== "raw_lead_cache"
          ? []
          : filterColumn === "canonical_post_id"
            ? existingRaw
            : filterColumn === "data->>Profile Link"
              ? earlierProfilePhones
              : [];
      resolve({ data, error: null });
    },
  };
  return builder;
}

const rpcCalls: { fn: string; args: Record<string, unknown> }[] = [];
let rpcFails = false;

vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    from: (table: string) => query(table),
    rpc: async (fn: string, args: Record<string, unknown>) => {
      if (rpcFails) throw new Error("db down");
      rpcCalls.push({ fn, args });
      return { data: null, error: null };
    },
  },
}));

const { captureSource, handleNextdoorLeadsPost } = await import("./nextdoor-leads-webhook");
const { extractPostPhone } = await import("./post-phone");

function post(rows: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}) {
  return handleNextdoorLeadsPost(
    new Request("https://crm.test/api/public/nextdoor-leads", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Webhook-Secret": "s3cret" },
      body: JSON.stringify({
        schemaVersion: "2026-04-08.nd.v1",
        action: "append_rows",
        rows,
        ...extra,
      }),
    }),
  );
}

const row = (postId: string) => ({
  postId: `client-${postId}`,
  accountName: "Jane",
  postText: "Looking for a handyman",
  finalLink: `https://nextdoor.com/p/${postId}`,
});

describe("nextdoor leads webhook", () => {
  beforeEach(() => {
    calls.length = 0;
    rpcCalls.length = 0;
    rpcFails = false;
    existingRaw = [];
    earlierProfilePhones = [];
    process.env.NEXTDOOR_WEBHOOK_SECRET = "s3cret";
  });

  it("does not store a post whose Nextdoor post ID is already stored", async () => {
    existingRaw = [{ id: "old", canonical_post_id: "AAA", row_key: "older-key", data: {} }];
    const res = await post([row("AAA"), row("BBB")]);
    const body = await res.json();

    const upserts = calls.filter((c) => c.op === "upsert");
    expect(upserts).toHaveLength(1);
    const stored = upserts[0].args[0] as Array<{ row_key: string }>;
    expect(stored.map((r) => r.row_key)).toEqual(["post:BBB"]);
    expect(body.skippedIds).toContain("client-AAA");
    expect(body.acceptedIds).toEqual(["client-BBB"]);
  });

  it("keeps only the first copy of a post repeated in one batch", async () => {
    const res = await post([row("CCC"), { ...row("CCC"), postId: "client-CCC-again" }]);
    const body = await res.json();
    const stored = calls.find((c) => c.op === "upsert")!.args[0] as Array<{ row_key: string }>;
    expect(stored.map((r) => r.row_key)).toEqual(["post:CCC"]);
    expect(body.skippedIds).toContain("client-CCC-again");
  });

  it("records where the post was found", () => {
    expect(
      captureSource({
        sourceMode: "search",
        capturedFromUrl: "https://nextdoor.com/search/posts/?query=garage%20door",
        matchedReason: "include_keyword:garage door",
      }),
    ).toEqual({
      "Source Mode": "search",
      "Search Query": "garage door",
      "Matched Keyword": "garage door",
    });
    expect(captureSource({ matchedReason: "no_filters_enabled" })).toEqual({});
  });

  it("fills the phone a neighbor wrote in the post", async () => {
    await post([{ ...row("DDD"), postText: "Need a handyman, text me at 214.555.0199 thanks" }]);
    const stored = calls.find((c) => c.op === "upsert")!.args[0] as Array<{
      phone: string | null;
      data: Record<string, string>;
    }>;
    expect(stored[0].phone).toBe("(214) 555-0199");
    expect(stored[0].data["Phone Source"]).toBe("Post text");
  });

  it("reuses the number from an earlier lead by the same profile only", async () => {
    earlierProfilePhones = [
      { phone: "2145550100", profile: "https://nextdoor.com/profile/01ABC" },
      { phone: "(972) 555-0101", profile: "https://nextdoor.com/profile/02TWO" },
      { phone: "(972) 555-0102", profile: "https://nextdoor.com/profile/02TWO" },
    ];
    await post([
      { ...row("EEE"), profileLink: "https://nextdoor.com/profile/01ABC/?is=feed" },
      { ...row("FFF"), profileLink: "https://nextdoor.com/profile/02TWO/" },
    ]);
    const stored = calls.find((c) => c.op === "upsert")!.args[0] as Array<{
      phone: string | null;
      data: Record<string, string>;
    }>;
    expect(stored[0].phone).toBe("(214) 555-0100");
    expect(stored[0].data["Phone Source"]).toBe("Earlier lead, same profile");
    expect(stored[1].phone).toBeNull();
  });

  it("records which JellyJar the profile runs", async () => {
    await post([row("GGG"), row("HHH")], {
      client: { extensionVersion: "7.5.0", incogAccount: "Austin 12", accountArea: "Austin, TX" },
    });
    expect(rpcCalls).toEqual([
      {
        fn: "record_extension_heartbeat",
        args: {
          p_incog_account: "Austin 12",
          p_version: "7.5.0",
          p_account_area: "Austin, TX",
          p_captures: 2,
        },
      },
    ]);
  });

  it("names an older build's profile from its rows, version unknown", async () => {
    await post([{ ...row("III"), incogAccount: "Dallas 3" }]);
    expect(rpcCalls[0].args).toMatchObject({ p_incog_account: "Dallas 3", p_version: null });
  });

  it("counts posts without a profile name under the version that sent them", async () => {
    await post([row("KKK"), row("LLL")], { client: { extensionVersion: "7.6.0" } });
    expect(rpcCalls).toEqual([
      {
        fn: "record_unnamed_extension_report",
        args: { p_version: "7.6.0", p_captures: 2 },
      },
    ]);
  });

  it("still stores the leads when the report can't be saved", async () => {
    rpcFails = true;
    const res = await post([row("JJJ")], {
      client: { incogAccount: "A", extensionVersion: "7.5.0" },
    });
    expect((await res.json()).acceptedIds).toEqual(["client-JJJ"]);
  });
});
