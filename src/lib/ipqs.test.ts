import { describe, expect, it } from "vitest";

import {
  DEFAULT_IPQS_MONTHLY_LIMIT,
  describeActiveCheck,
  ipqsMonthlyLimit,
  ipqsUrl,
  isActiveCheckFresh,
  parseIpqs,
} from "../../supabase/functions/_shared/ipqs";

const now = new Date("2026-12-17T13:00:00Z");

describe("ipqsMonthlyLimit", () => {
  it("uses the setting when it is a whole number", () => {
    expect(ipqsMonthlyLimit("250")).toBe(250);
    expect(ipqsMonthlyLimit("0")).toBe(0);
  });
  it("falls back to the default", () => {
    expect(ipqsMonthlyLimit(undefined)).toBe(DEFAULT_IPQS_MONTHLY_LIMIT);
    expect(ipqsMonthlyLimit("lots")).toBe(DEFAULT_IPQS_MONTHLY_LIMIT);
    expect(ipqsMonthlyLimit("-5")).toBe(DEFAULT_IPQS_MONTHLY_LIMIT);
  });
});

describe("isActiveCheckFresh", () => {
  it("reuses answers for 30 days", () => {
    expect(isActiveCheckFresh("2026-12-01T00:00:00Z", now)).toBe(true);
    expect(isActiveCheckFresh("2026-11-01T00:00:00Z", now)).toBe(false);
  });
});

describe("ipqsUrl", () => {
  it("puts the key and the number in the path", () => {
    expect(ipqsUrl("abc123", "4045552368")).toBe(
      "https://www.ipqualityscore.com/api/json/phone/abc123/14045552368?country%5B%5D=US",
    );
  });
});

describe("parseIpqs", () => {
  it("reads an answer", () => {
    const result = parseIpqs(
      {
        success: true,
        valid: true,
        active: true,
        active_status: "Active Line - High Confidence",
        line_type: "Wireless",
        carrier: "T-Mobile",
        fraud_score: 0,
      },
      "4045552368",
      now,
    );
    expect(result).toEqual({
      check: {
        digits: "4045552368",
        valid: true,
        active: true,
        active_status: "Active Line - High Confidence",
        line_type: "Wireless",
        carrier: "T-Mobile",
        checked_at: now.toISOString(),
      },
    });
  });
  it("names the failure", () => {
    expect(
      parseIpqs({ success: false, message: "Invalid or unauthorized key." }, "1", now),
    ).toEqual({ failure: "key_rejected" });
    expect(
      parseIpqs({ success: false, message: "You have exceeded your request quota." }, "1", now),
    ).toEqual({ failure: "limit_reached" });
    expect(parseIpqs({ success: false, message: "Something else" }, "1", now)).toEqual({
      failure: "unavailable",
    });
    expect(parseIpqs(null, "1", now)).toEqual({ failure: "unavailable" });
  });
  it("leaves active unknown when it is missing", () => {
    const result = parseIpqs({ success: true, valid: true }, "4045552368", now);
    expect("check" in result && result.check.active).toBeNull();
  });
});

describe("describeActiveCheck", () => {
  it("shows IPQualityScore's own confidence", () => {
    expect(
      describeActiveCheck({
        valid: true,
        active: true,
        active_status: "Active Line - High Confidence",
      }),
    ).toEqual({ label: "Active · high confidence", warn: false });
    expect(
      describeActiveCheck({
        valid: true,
        active: false,
        active_status: "Inactive Line - Medium Confidence",
      }),
    ).toEqual({ label: "Not active · medium confidence", warn: true });
  });
  it("never invents a confidence", () => {
    expect(describeActiveCheck({ valid: true, active: true, active_status: null })).toEqual({
      label: "Active",
      warn: false,
    });
    expect(describeActiveCheck({ valid: true, active: null, active_status: null }).warn).toBe(true);
    expect(describeActiveCheck({ valid: false, active: null, active_status: null }).label).toMatch(
      /not a valid number/,
    );
  });
});
