import { describe, expect, it, vi } from "vitest";
import {
  meteredFetch,
  openAiErrorKind,
  usageRecorder,
  type UsageRow,
} from "../../supabase/functions/_shared/openai-usage";

const CHAT = "https://api.openai.com/v1/chat/completions";
const request = { method: "POST", body: JSON.stringify({ model: "gpt-test", messages: [] }) };
const answer = {
  choices: [{ message: { content: "hello" } }],
  usage: {
    prompt_tokens: 1200,
    completion_tokens: 40,
    prompt_tokens_details: { cached_tokens: 1024 },
  },
};

describe("openAiErrorKind", () => {
  it("tells an empty balance from a passing rate limit", () => {
    expect(openAiErrorKind(429, { error: { code: "insufficient_quota" } })).toBe("no_credits");
    expect(openAiErrorKind(429, { error: { type: "insufficient_quota", code: null } })).toBe(
      "no_credits",
    );
    expect(openAiErrorKind(429, { error: { code: "billing_hard_limit_reached" } })).toBe(
      "no_credits",
    );
    expect(
      openAiErrorKind(429, { error: { message: "You exceeded your current quota, please check" } }),
    ).toBe("no_credits");
    expect(openAiErrorKind(429, { error: { code: "rate_limit_exceeded" } })).toBe("rate_limited");
    expect(openAiErrorKind(429, null)).toBe("rate_limited");
    expect(openAiErrorKind(400, { error: { code: "unsupported_parameter" } })).toBe("other");
  });
});

describe("meteredFetch", () => {
  it("records tokens and leaves the answer readable", async () => {
    const rows: UsageRow[] = [];
    const call = meteredFetch(
      "raw_leads",
      async (row) => void rows.push(row),
      async () => new Response(JSON.stringify(answer)),
    );
    const response = await call(CHAT, request);
    expect(await response.json()).toEqual(answer);
    expect(rows).toEqual([
      {
        feature: "raw_leads",
        model: "gpt-test",
        status: 200,
        input_tokens: 1200,
        cached_tokens: 1024,
        output_tokens: 40,
        error_kind: null,
      },
    ]);
  });

  it("records a refused call without any provider text", async () => {
    const rows: UsageRow[] = [];
    const call = meteredFetch(
      "cs_compose",
      async (row) => void rows.push(row),
      async () =>
        new Response(
          JSON.stringify({ error: { code: "insufficient_quota", message: "customer Jane" } }),
          { status: 429 },
        ),
    );
    expect((await call(CHAT, request)).status).toBe(429);
    expect(rows[0]).toMatchObject({ status: 429, error_kind: "no_credits", input_tokens: 0 });
    expect(JSON.stringify(rows)).not.toContain("Jane");
  });

  it("does not record calls to other services", async () => {
    const record = vi.fn();
    const call = meteredFetch("quo_status", record, async () => new Response("{}"));
    await call("https://api.quo.com/v1/calls", {});
    expect(record).not.toHaveBeenCalled();
  });

  it("returns the answer when recording fails", async () => {
    const call = meteredFetch(
      "raw_leads",
      async () => {
        throw new Error("table missing");
      },
      async () => new Response(JSON.stringify(answer)),
    );
    expect((await call(CHAT, request)).ok).toBe(true);
  });

  it("records a call that never got an answer and passes the error on", async () => {
    const rows: UsageRow[] = [];
    const call = meteredFetch(
      "raw_leads",
      async (row) => void rows.push(row),
      async () => {
        throw new Error("network");
      },
    );
    await expect(call(CHAT, request)).rejects.toThrow("network");
    expect(rows[0]).toMatchObject({ status: 0, error_kind: "other" });
  });
});

describe("usageRecorder", () => {
  it("saves one row with the service key", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 201 }));
    const row = { feature: "raw_leads", model: "m", status: 200 } as UsageRow;
    await usageRecorder("https://db.test/", "service-key", fetcher)(row);
    expect(fetcher.mock.calls[0][0]).toBe("https://db.test/rest/v1/ai_usage_log");
    expect(fetcher.mock.calls[0][1].headers.apikey).toBe("service-key");
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual(row);
  });

  it("does nothing when the database is not configured", async () => {
    const fetcher = vi.fn();
    await usageRecorder(undefined, undefined, fetcher)({} as UsageRow);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
