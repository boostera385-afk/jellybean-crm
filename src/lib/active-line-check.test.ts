import { describe, expect, it, vi } from "vitest";
import {
  activeLineCheck,
  type ActiveCheckStore,
} from "../../supabase/functions/_shared/active-line-check";
import type { ActiveCheck } from "../../supabase/functions/_shared/ipqs";

const NOW = new Date("2026-12-19T12:00:00Z");
const cachedRow = (checkedAt: string): ActiveCheck => ({
  digits: "5124420199",
  valid: true,
  active: true,
  active_status: "Active Line - High Confidence",
  line_type: "Wireless",
  carrier: "T-Mobile",
  checked_at: checkedAt,
});

function setup(
  options: { cached?: ActiveCheck | null; used?: number; key?: string; reply?: Response } = {},
) {
  const store = {
    cached: vi.fn(async () => options.cached ?? null),
    countSince: vi.fn(async () => options.used ?? 0),
    save: vi.fn(async () => {}),
  } satisfies ActiveCheckStore;
  const fetch = vi.fn(
    async () =>
      options.reply ??
      new Response(
        JSON.stringify({ success: true, valid: true, active: false, line_type: "Wireless" }),
      ),
  );
  const deps = {
    apiKey: "key" in options ? options.key : "secret-key",
    monthlyLimit: "100",
    store,
    fetch: fetch as unknown as typeof globalThis.fetch,
    now: () => NOW,
  };
  return { deps, store, fetch };
}

describe("activeLineCheck", () => {
  it("uses a fresh cached answer without calling the service", async () => {
    const { deps, fetch } = setup({ cached: cachedRow("2026-12-10T00:00:00Z") });
    expect(await activeLineCheck(deps, "5124420199")).toMatchObject({ active: true });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("asks again when the cached answer is over 30 days old, and saves it", async () => {
    const { deps, fetch, store } = setup({ cached: cachedRow("2026-10-01T00:00:00Z") });
    expect(await activeLineCheck(deps, "5124420199")).toMatchObject({ active: false });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(store.save).toHaveBeenCalledWith(expect.objectContaining({ digits: "5124420199" }));
  });

  it("spends nothing without a key or past the monthly limit", async () => {
    const a = setup({ key: undefined });
    expect(await activeLineCheck(a.deps, "5124420199")).toBeNull();
    const b = setup({ used: 100 });
    expect(await activeLineCheck(b.deps, "5124420199")).toBeNull();
    expect(a.fetch).not.toHaveBeenCalled();
    expect(b.fetch).not.toHaveBeenCalled();
  });

  it("answers null when the service fails or refuses", async () => {
    const a = setup({ reply: new Response("", { status: 500 }) });
    expect(await activeLineCheck(a.deps, "5124420199")).toBeNull();
    const b = setup({
      reply: new Response(JSON.stringify({ success: false, message: "Insufficient credits" })),
    });
    expect(await activeLineCheck(b.deps, "5124420199")).toBeNull();
    expect(b.store.save).not.toHaveBeenCalled();
  });

  it("refuses anything but ten digits", async () => {
    const { deps, store } = setup();
    expect(await activeLineCheck(deps, "12345")).toBeNull();
    expect(store.cached).not.toHaveBeenCalled();
  });
});
