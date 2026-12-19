import { describe, expect, it, vi } from "vitest";
import {
  choosePhone,
  MAX_AUTO_CHECKS,
  nextToCheck,
  pickSummary,
  pickWithChecks,
  ruledOut,
  smartPick,
  type PhoneCheck,
} from "./lookup-pick";
import { rankPeople } from "./people-match";

const ph = (digits: string, kind: string | null = "Wireless") => ({
  digits,
  formatted: `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`,
  kind,
});
const check = (digits: string, over: Partial<PhoneCheck> = {}): PhoneCheck => ({
  digits,
  valid: true,
  active: true,
  line_type: "Wireless",
  ...over,
});
const lead = { name: "Jane Doe", neighborhood: "Austin, TX" };
const jane = (phones: ReturnType<typeof ph>[], places = ["Austin, TX"]) =>
  rankPeople([{ name: "Jane Doe", age: 50, places, phones }], lead);

describe("smartPick", () => {
  it("gives the Strong person's usable numbers, wireless first, landlines never", () => {
    const pick = smartPick(
      jane([ph("5120000001", "Landline"), ph("5120000002", "Voip"), ph("5120000003")]),
    );
    expect(pick?.phones.map((p) => p.digits)).toEqual(["5120000003", "5120000002"]);
  });

  it("drops numbers CS marked bad", () => {
    const pick = smartPick(jane([ph("5120000001"), ph("5120000002")]), new Set(["5120000001"]));
    expect(pick?.phones.map((p) => p.digits)).toEqual(["5120000002"]);
  });

  it("picks nothing unless the top match is Strong", () => {
    expect(smartPick(jane([ph("5120000001")], ["Dallas, TX"]))).toBeNull();
    expect(smartPick([])).toBeNull();
  });
});

describe("choosing a number", () => {
  const phones = [ph("5120000001"), ph("5120000002"), ph("5120000003"), ph("5120000004")];

  it("rules out invalid, inactive and landline answers", () => {
    expect(ruledOut(check("1", { valid: false }))).toBe(true);
    expect(ruledOut(check("1", { active: false }))).toBe(true);
    expect(ruledOut(check("1", { line_type: "Landline" }))).toBe(true);
    expect(ruledOut(check("1", { active: null }))).toBe(false);
    expect(ruledOut(null)).toBe(false);
  });

  it("checks in order and stops at the first active number", () => {
    const checks = new Map([["5120000001", check("5120000001", { active: false })]]);
    expect(nextToCheck(phones, checks)?.digits).toBe("5120000002");
    checks.set("5120000002", check("5120000002"));
    expect(nextToCheck(phones, checks)).toBeNull();
    expect(choosePhone(phones, checks)).toMatchObject({
      phone: { digits: "5120000002" },
      status: "active",
      skipped: [{ digits: "5120000001" }],
    });
  });

  it("checks at most MAX_AUTO_CHECKS numbers", () => {
    const checks = new Map(
      phones.slice(0, MAX_AUTO_CHECKS).map((p) => [p.digits, check(p.digits, { active: false })]),
    );
    expect(nextToCheck(phones, checks)).toBeNull();
    // The unchecked fourth number is still offered, marked not checked.
    expect(choosePhone(phones, checks)).toMatchObject({
      phone: { digits: "5120000004" },
      status: "unchecked",
    });
  });

  it("prefers a known active number over one it couldn't tell about", () => {
    const checks = new Map([
      ["5120000001", check("5120000001", { active: null })],
      ["5120000002", check("5120000002")],
    ]);
    expect(choosePhone(phones, checks).phone?.digits).toBe("5120000002");
  });

  it("says why when nothing is usable", () => {
    expect(choosePhone([], new Map()).status).toBe("no_mobile");
    const one = [ph("5120000001")];
    const off = new Map([["5120000001", check("5120000001", { active: false })]]);
    expect(choosePhone(one, off)).toMatchObject({ phone: null, status: "none_active" });
  });
});

describe("pickWithChecks", () => {
  it("checks until one is active", async () => {
    const answers: Record<string, PhoneCheck> = {
      "5120000001": check("5120000001", { active: false }),
      "5120000002": check("5120000002"),
    };
    const ask = vi.fn(async (d: string) => answers[d]);
    const result = await pickWithChecks(
      [ph("5120000001"), ph("5120000002"), ph("5120000003")],
      ask,
    );
    expect(ask).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ phone: { digits: "5120000002" }, status: "active" });
    expect(result.checks).toHaveLength(2);
  });

  it("stops when the service can't answer and keeps the first number", async () => {
    const ask = vi.fn(async () => null);
    const result = await pickWithChecks([ph("5120000001"), ph("5120000002")], ask);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ phone: { digits: "5120000001" }, status: "unchecked" });
  });
});

describe("pickSummary", () => {
  it("reads as one short line", () => {
    expect(
      pickSummary({
        phone: ph("5120000002"),
        status: "active",
        check: check("5120000002", { carrier: "T-Mobile" }),
        skipped: [ph("5120000001")],
      }),
    ).toBe("Wireless · Active · T-Mobile · skipped 1 inactive number");
    expect(pickSummary({ phone: null, status: "no_mobile", check: null, skipped: [] })).toBe(
      "Landline only, not used",
    );
  });
});
