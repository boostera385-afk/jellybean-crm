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
    upsert: (...args: unknown[]) => {
      calls.push({ table, op: "upsert", args });
      return Promise.resolve({ data: null, error: null });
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

vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: { from: (table: string) => query(table) },
}));

const { captureSource, extractPostPhone, handleNextdoorLeadsPost } =
  await import("./nextdoor-leads-webhook");

function post(rows: Array<Record<string, unknown>>) {
  return handleNextdoorLeadsPost(
    new Request("https://crm.test/api/public/nextdoor-leads", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Webhook-Secret": "s3cret" },
      body: JSON.stringify({ schemaVersion: "2026-04-08.nd.v1", action: "append_rows", rows }),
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
    expect(stored.map((r) => r.row_key)).toEqual(["client-BBB"]);
    expect(body.skippedIds).toContain("client-AAA");
    expect(body.acceptedIds).toEqual(["client-BBB"]);
  });

  it("keeps only the first copy of a post repeated in one batch", async () => {
    const res = await post([row("CCC"), { ...row("CCC"), postId: "client-CCC-again" }]);
    const body = await res.json();
    const stored = calls.find((c) => c.op === "upsert")!.args[0] as Array<{ row_key: string }>;
    expect(stored.map((r) => r.row_key)).toEqual(["client-CCC"]);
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
});

describe("extractPostPhone", () => {
  it("returns the only number in the post", () => {
    expect(extractPostPhone("Call me (469) 555-0123 or +1 469-555-0123")).toBe("(469) 555-0123");
  });
  it("skips posts with several different numbers or none", () => {
    expect(extractPostPhone("Bob 469-555-0123 or Al 214-555-0456 were great")).toBeNull();
    expect(extractPostPhone("Need a plumber by 1230 today, order 123456789012")).toBeNull();
  });
});
