/**
 * Records what each AI feature uses: model, tokens and whether the call failed.
 * Never the prompt, the answer or the provider's error text, which can carry
 * customer data. A failed save never affects the AI call itself.
 *
 * No SDK imports, so the app, the Edge Functions and the tests can all use it.
 */
export type OpenAiErrorKind = "no_credits" | "rate_limited" | "other";

export type UsageRow = {
  feature: string;
  model: string | null;
  /** HTTP status, or 0 when no answer arrived. */
  status: number;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  error_kind: OpenAiErrorKind | null;
};
export type UsageRecorder = (row: UsageRow) => Promise<void>;

const SAVE_TIMEOUT_MS = 2000;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};
const count = (value: unknown) => (typeof value === "number" && value >= 0 ? value : 0);

/** An empty balance needs a person to add credits; a rate limit passes by itself. */
export function openAiErrorKind(status: number, body: unknown): OpenAiErrorKind {
  const error = record(record(body).error);
  const text = [error.code, error.type, error.message].filter((v) => typeof v === "string");
  if (
    [402, 403, 429].includes(status) &&
    /insufficient_quota|billing|exceeded your current quota|credit balance/i.test(text.join(" "))
  )
    return "no_credits";
  return status === 429 ? "rate_limited" : "other";
}

function modelOf(body: unknown): string | null {
  if (typeof body !== "string") return null;
  try {
    const model = record(JSON.parse(body)).model;
    return typeof model === "string" ? model : null;
  } catch {
    return null;
  }
}

/** fetch, plus one usage row for every call to OpenAI. */
export function meteredFetch(
  feature: string,
  save: UsageRecorder,
  fetcher: typeof fetch = fetch,
): typeof fetch {
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith("https://api.openai.com/")) return fetcher(input, init);
    const row: UsageRow = {
      feature,
      model: modelOf(init?.body),
      status: 0,
      input_tokens: 0,
      cached_tokens: 0,
      output_tokens: 0,
      error_kind: "other",
    };
    const keep = async () => {
      try {
        await save(row);
      } catch {
        /* Usage is a record only. */
      }
    };
    let response: Response;
    try {
      response = await fetcher(input, init);
    } catch (error) {
      await keep();
      throw error;
    }
    const body: unknown = await response
      .clone()
      .json()
      .catch(() => null);
    const usage = record(record(body).usage);
    // Chat Completions and the Responses API name the same numbers differently.
    const details = record(usage.prompt_tokens_details ?? usage.input_tokens_details);
    row.status = response.status;
    row.input_tokens = count(usage.prompt_tokens ?? usage.input_tokens);
    row.cached_tokens = count(details.cached_tokens);
    row.output_tokens = count(usage.completion_tokens ?? usage.output_tokens);
    row.error_kind = response.ok ? null : openAiErrorKind(response.status, body);
    await keep();
    return response;
  };
}

/** Saves rows to public.ai_usage_log with the service key; server side only. */
export function usageRecorder(
  url: string | undefined,
  serviceKey: string | undefined,
  fetcher: typeof fetch = fetch,
): UsageRecorder {
  return async (row) => {
    if (!url || !serviceKey) return;
    await fetcher(`${url.replace(/\/$/, "")}/rest/v1/ai_usage_log`, {
      method: "POST",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      },
      body: JSON.stringify(row),
      signal: AbortSignal.timeout(SAVE_TIMEOUT_MS),
    });
  };
}
