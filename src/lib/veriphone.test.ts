import { describe, expect, it } from "vitest";

import {
  DEFAULT_MONTHLY_LIMIT,
  describeLineCheck,
  isFresh,
  monthStart,
  monthlyLimit,
  parseVeriphone,
  usDigits,
} from "../../supabase/functions/_shared/veriphone";

const now = new Date("2026-12-17T11:30:00Z");

describe("usDigits", () => {
  it("reads common US formats", () => {
    expect(usDigits("(404) 555-2368")).toBe("4045552368");
    expect(usDigits("+1 404 555 2368")).toBe("4045552368");
  });
  it("rejects anything that is not a possible US number", () => {
    expect(usDigits("404555236")).toBeNull();
    expect(usDigits("(123) 555-2368")).toBeNull();
    expect(usDigits("(404) 055-2368")).toBeNull();
    expect(usDigits(42)).toBeNull();
  });
});

describe("limits and cache", () => {
  it("uses the default limit unless a number is set", () => {
    expect(monthlyLimit(undefined)).toBe(DEFAULT_MONTHLY_LIMIT);
    expect(monthlyLimit("abc")).toBe(DEFAULT_MONTHLY_LIMIT);
    expect(monthlyLimit("250")).toBe(250);
    expect(monthlyLimit("0")).toBe(0);
  });
  it("counts from the start of the UTC month", () => {
    expect(monthStart(now)).toBe("2026-12-01T00:00:00.000Z");
  });
  it("reuses results for 180 days", () => {
    expect(isFresh("2026-12-01T00:00:00Z", now)).toBe(true);
    expect(isFresh("2026-05-01T00:00:00Z", now)).toBe(false);
    expect(isFresh("not a date", now)).toBe(false);
  });
});

describe("parseVeriphone", () => {
  it("keeps only the fields we show", () => {
    const row = parseVeriphone(
      {
        status: "success",
        phone: "+14045552368",
        phone_valid: true,
        phone_type: "mobile",
        carrier: "T-Mobile",
        phone_region: "Atlanta, GA",
        e164: "+14045552368",
      },
      "4045552368",
      now,
    );
    expect(row).toEqual({
      digits: "4045552368",
      phone_valid: true,
      phone_type: "mobile",
      carrier: "T-Mobile",
      phone_region: "Atlanta, GA",
      checked_at: now.toISOString(),
    });
  });
  it("returns null for errors and odd bodies", () => {
    expect(parseVeriphone({ status: "error" }, "4045552368", now)).toBeNull();
    expect(parseVeriphone({ status: "success" }, "4045552368", now)).toBeNull();
    expect(parseVeriphone("nope", "4045552368", now)).toBeNull();
  });
});

describe("describeLineCheck", () => {
  it("is quiet for a mobile number", () => {
    expect(
      describeLineCheck({ phone_valid: true, phone_type: "mobile", carrier: "Verizon" }),
    ).toEqual({ label: "Mobile · Verizon", warn: false });
  });
  it("warns for VoIP, landlines and invalid numbers", () => {
    expect(
      describeLineCheck({ phone_valid: true, phone_type: "voip", carrier: "Google Voice" }),
    ).toEqual({ label: "Internet phone (VoIP) · Google Voice", warn: true });
    expect(
      describeLineCheck({ phone_valid: true, phone_type: "fixed_line", carrier: null }).warn,
    ).toBe(true);
    expect(describeLineCheck({ phone_valid: false, phone_type: null, carrier: null })).toEqual({
      label: "Veriphone says this is not a valid number",
      warn: true,
    });
  });
});
