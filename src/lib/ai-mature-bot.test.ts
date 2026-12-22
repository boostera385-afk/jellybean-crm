import { describe, expect, it, vi } from "vitest";
import {
  AI_MATURE_MODEL,
  type BotStore,
  type Candidate,
  createAiMatureBotHandler,
  decide,
  type ForwardReply,
  OTHER_SERVICE,
  serviceAndContext,
} from "../../supabase/functions/_shared/ai-mature-bot";

const KEY = "cron-key-123";
const SHEET = "https://script.google.com/macros/s/abc/exec";
const ID1 = "20000000-0000-4000-8000-000000000001";
const ID2 = "20000000-0000-4000-8000-000000000002";
const ID3 = "20000000-0000-4000-8000-000000000003";

const lead = (id: string, over: Partial<Candidate> = {}): Candidate => ({
  raw_lead_cache_id: id,
  account_name: "Jane Doe",
  post_text: "Need someone to fix my dryer, the drum doesn't turn",
  lead_link: "https://nextdoor.com/p/abc",
  account_area: "Austin, TX",
  neighborhood: null,
  poster_city: null,
  lookup_status: "completed",
  best_match: "Strong",
  best_phone: "5124420199",
  line_check: { status: "active", active: true },
  people_found: 2,
  ...over,
});

const STRONG = { enabled: true, matches: ["Strong"] };

describe("decide", () => {
  it("forwards a Strong match with a picked number", () => {
    expect(decide(lead(ID1), STRONG)).toEqual({
      action: "forward",
      phone: "5124420199",
      lineStatus: "active",
    });
  });

  it("forwards an unchecked Strong number only when it is wireless", () => {
    for (const status of ["unknown", "unchecked"]) {
      expect(decide(lead(ID1, { line_check: { status, kind: "Wireless" } }), STRONG).action).toBe(
        "forward",
      );
      expect(
        decide(lead(ID1, { line_check: { status, kind: null, line_type: "Wireless" } }), STRONG)
          .action,
      ).toBe("forward");
      expect(decide(lead(ID1, { line_check: { status, kind: "Voip" } }), STRONG)).toEqual({
        action: "human_review",
        reason: "not_wireless",
      });
    }
    expect(decide(lead(ID1, { line_check: { status: "verified" } }), STRONG).action).toBe(
      "forward",
    );
  });

  it("leaves a number the line check calls VoIP for a person, whatever the site said", () => {
    const line_check = { status: "unknown", kind: "Wireless", line_type: "VoIP" };
    expect(decide(lead(ID1, { line_check }), STRONG)).toEqual({
      action: "human_review",
      reason: "not_wireless",
    });
  });

  it("forwards a number CS confirmed with no line check, whatever the match", () => {
    for (const best_match of ["Strong", "Possible", "Weak", null]) {
      const over = { best_match, best_phone: null, line_check: null, trusted_phone: "6034420199" };
      expect(decide(lead(ID1, over), STRONG)).toEqual({
        action: "forward",
        phone: "6034420199",
        lineStatus: "verified",
      });
    }
  });

  it("leaves a number from an earlier lead that CS never confirmed for a person", () => {
    const over = { best_match: null, known_phone: "(603) 442-0199", trusted_phone: null };
    expect(decide(lead(ID1, over), STRONG)).toEqual({
      action: "human_review",
      reason: "known_not_confirmed",
    });
  });

  it("leaves Weak, Possible and no-match leads for a person", () => {
    expect(decide(lead(ID1, { best_match: "Weak" }), STRONG)).toEqual({
      action: "human_review",
      reason: "weak_match",
    });
    expect(decide(lead(ID1, { best_match: "Possible" }), STRONG)).toEqual({
      action: "human_review",
      reason: "possible_match",
    });
    expect(decide(lead(ID1, { best_match: null, best_phone: null }), STRONG)).toEqual({
      action: "human_review",
      reason: "no_match",
    });
  });

  it("forwards Possible matches only when the settings say so", () => {
    const both = { enabled: true, matches: ["Strong", "Possible"] };
    expect(decide(lead(ID1, { best_match: "Possible" }), both).action).toBe("forward");
  });

  it("never forwards a Strong match without a usable number", () => {
    const reason = (over: Partial<Candidate>) => {
      const d = decide(lead(ID1, over), STRONG);
      return d.action === "human_review" ? d.reason : d.action;
    };
    expect(reason({ best_phone: null, line_check: { status: "no_mobile" } })).toBe("no_mobile");
    expect(reason({ line_check: { status: "none_active" } })).toBe("no_active_number");
    expect(reason({ line_check: { status: "unknown", active: false } })).toBe("not_active");
    expect(reason({ best_phone: "5550100199" })).toBe("bad_number");
    expect(reason({ best_phone: "512442" })).toBe("bad_number");
    expect(reason({ best_phone: null, line_check: null })).toBe("no_mobile");
  });
});

function openAiReply(service: string, context: string, status = 200) {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ service, context }) } }],
    }),
    { status },
  );
}

function setup(
  options: {
    leads?: Candidate[];
    enabled?: boolean;
    forward?: (rawId: string) => ForwardReply;
    openAi?: () => Response | Promise<Response>;
    sheet?: string | null;
    env?: Record<string, string | undefined>;
  } = {},
) {
  const store = {
    settings: vi.fn(async () => ({ enabled: options.enabled ?? true, matches: ["Strong"] })),
    candidates: vi.fn(async () => options.leads ?? [lead(ID1)]),
    serviceChoices: vi.fn(async () => ["Appliance Repair", "Painter"]),
    record: vi.fn(async () => {}),
    forward: vi.fn(
      async (rawId: string): Promise<ForwardReply> =>
        options.forward?.(rawId) ?? {
          ok: true,
          qualifiedLeadId: `q-${rawId}`,
          customerNumber: "(512) 442-0199",
          customerName: "Jane Doe",
          area: "Austin, TX",
          botName: "ND Ai mature 21 Dec",
        },
    ),
    sheetsWebhook: vi.fn(async () => (options.sheet === undefined ? SHEET : options.sheet)),
  } satisfies BotStore;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://api.openai.com/")) {
      return options.openAi?.() ?? openAiReply("Appliance Repair", "Needs a dryer repaired.");
    }
    return new Response("ok");
  });
  const env: Record<string, string | undefined> = {
    LEAD_ENRICHMENT_KEY: KEY,
    OPENAI_API_KEY: "sk-test",
    ...options.env,
  };
  const handler = createAiMatureBotHandler({
    env: (name) => env[name],
    fetch: fetchMock as unknown as typeof fetch,
    store,
  });
  const call = (auth: string | null = `Bearer ${KEY}`, method = "POST") =>
    handler(
      new Request("https://x/functions/v1/ai-mature-bot", {
        method,
        headers: auth ? { Authorization: auth } : {},
      }),
    );
  return { store, fetchMock, call };
}

describe("ai-mature-bot handler", () => {
  it("needs the cron key", async () => {
    const { call, store } = setup();
    expect((await call(null)).status).toBe(401);
    expect((await call("Bearer wrong")).status).toBe(401);
    expect((await call(`Bearer ${KEY}`, "GET")).status).toBe(405);
    expect(store.candidates).not.toHaveBeenCalled();
  });

  it("refuses every call when the key secret is not set", async () => {
    const { call } = setup({ env: { LEAD_ENRICHMENT_KEY: undefined } });
    expect((await call()).status).toBe(401);
  });

  it("does nothing while the bot is off", async () => {
    const { call, store } = setup({ enabled: false });
    expect(await (await call()).json()).toMatchObject({ forwarded: 0, stopped: "off" });
    expect(store.candidates).not.toHaveBeenCalled();
  });

  it("forwards Strong matches with the AI's service and context, and copies them to the sheet", async () => {
    const { call, store, fetchMock } = setup();
    const body = await (await call()).json();
    expect(body).toMatchObject({ looked: 1, forwarded: 1, leftForTeam: 0 });
    expect(store.forward).toHaveBeenCalledWith(
      ID1,
      "5124420199",
      "Appliance Repair",
      "Needs a dryer repaired.",
      { bestMatch: "Strong", bestPhone: "5124420199", lineStatus: "active", peopleFound: 2 },
    );
    const ai = fetchMock.mock.calls.find(([u]) => String(u).includes("openai"));
    const sent = JSON.parse(String((ai?.[1] as RequestInit).body));
    expect(sent.model).toBe(AI_MATURE_MODEL);
    expect(sent.response_format.json_schema.schema.properties.service.enum).toEqual([
      "Appliance Repair",
      "Painter",
      OTHER_SERVICE,
    ]);
    const sheet = fetchMock.mock.calls.find(([u]) => String(u) === SHEET);
    expect(JSON.parse(String((sheet?.[1] as RequestInit).body))).toMatchObject({
      type: "INSERT",
      leadId: `q-${ID1}`,
      lead: { service: "Appliance Repair", cs_status: "new", customer_number: "(512) 442-0199" },
    });
  });

  it("records Weak and Possible leads for the team without forwarding them", async () => {
    const { call, store, fetchMock } = setup({
      leads: [lead(ID1, { best_match: "Weak" }), lead(ID2, { best_match: "Possible" })],
    });
    expect(await (await call()).json()).toMatchObject({ looked: 2, forwarded: 0, leftForTeam: 2 });
    expect(store.record).toHaveBeenCalledWith(ID1, "weak_match", expect.any(Object));
    expect(store.record).toHaveBeenCalledWith(ID2, "possible_match", expect.any(Object));
    expect(store.forward).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stops at the limit", async () => {
    const { call, store } = setup({
      leads: [lead(ID1), lead(ID2), lead(ID3)],
      forward: (id) =>
        id === ID2
          ? { ok: false, reason: "limit_reached" }
          : {
              ok: true,
              qualifiedLeadId: "q1",
              customerNumber: "(512) 442-0199",
              customerName: "Jane Doe",
              area: "Austin, TX",
              botName: null,
            },
    });
    expect(await (await call()).json()).toMatchObject({ forwarded: 1, stopped: "limit_reached" });
    expect(store.forward).toHaveBeenCalledTimes(2);
  });

  it("skips leads the team took first and counts the ones the database left for them", async () => {
    const { call } = setup({
      leads: [lead(ID1), lead(ID2)],
      forward: (id) =>
        id === ID1
          ? { ok: false, reason: "taken" }
          : { ok: false, reason: "number_forwarded_recently" },
    });
    expect(await (await call()).json()).toMatchObject({ looked: 1, forwarded: 0, leftForTeam: 1 });
  });

  it("stops without recording anything when the AI is unavailable, so the lead is tried again", async () => {
    const { call, store } = setup({ openAi: () => new Response("{}", { status: 500 }) });
    expect(await (await call()).json()).toMatchObject({ forwarded: 0, stopped: "ai_unavailable" });
    expect(store.record).not.toHaveBeenCalled();
    expect(store.forward).not.toHaveBeenCalled();
  });

  it("still counts the forward when the sheet copy fails or is off", async () => {
    const failing = setup({ sheet: SHEET });
    failing.fetchMock.mockImplementation(async (input: RequestInfo | URL, _init?: RequestInit) => {
      if (String(input).includes("openai")) return openAiReply("Painter", "Needs a room painted.");
      throw new Error("sheet down");
    });
    expect(await (await failing.call()).json()).toMatchObject({ forwarded: 1 });

    const off = setup({ sheet: null });
    await off.call();
    expect(off.fetchMock.mock.calls.some(([u]) => String(u) === SHEET)).toBe(false);
  });

  it("returns 500 when the database fails", async () => {
    const { call, store } = setup();
    store.candidates.mockRejectedValueOnce(new Error("db down"));
    expect((await call()).status).toBe(500);
  });
});

describe("serviceAndContext", () => {
  const deps = (reply: Response) => ({
    env: (n: string) => (n === "OPENAI_API_KEY" ? "sk" : undefined),
    fetch: (async () => reply) as unknown as typeof fetch,
  });

  it("rejects a service outside the list or an empty context", async () => {
    await expect(
      serviceAndContext(deps(openAiReply("Roofing", "Needs a roof.")), "post", ["Painter"]),
    ).rejects.toThrow();
    await expect(
      serviceAndContext(deps(openAiReply("Painter", "  ")), "post", ["Painter"]),
    ).rejects.toThrow();
  });

  it("needs the OpenAI key", async () => {
    await expect(
      serviceAndContext(
        { env: () => undefined, fetch: vi.fn() as unknown as typeof fetch },
        "post",
        [],
      ),
    ).rejects.toThrow("OPENAI_API_KEY");
  });
});
