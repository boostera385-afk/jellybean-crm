import { describe, expect, it } from "vitest";
import { matchNumberName } from "@/lib/number-name-match";

describe("number name picker search", () => {
  it("finds a name when the typed text has pasted spaces around it", () => {
    expect(matchNumberName("Atlanta Georgia Handyman", " atlanta")).toBe(1);
    expect(matchNumberName("Atlanta Georgia Handyman", "Atlanta  Georgia ")).toBe(1);
  });

  it("finds an inbox by its digits when the number is pasted with spaces", () => {
    expect(matchNumberName("Atlanta Georgia Handyman", " 470 944 ", ["+14709448210"])).toBe(1);
  });

  it("still rejects names that do not match", () => {
    expect(matchNumberName("Atlanta Georgia Handyman", " chicago ")).toBe(0);
    expect(matchNumberName("Atlanta Georgia Handyman", " 12 ", ["+14709448210"])).toBe(0);
  });
});
