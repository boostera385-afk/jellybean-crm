import { describe, expect, it } from "vitest";
import {
  canUseDirectory,
  directoryFiltersSchema,
  parseDirectorySearch,
} from "./people-directory-search";

describe("canUseDirectory", () => {
  it("is for admin, sub_admin and maturing only", () => {
    for (const r of ["admin", "sub_admin", "maturing"] as const)
      expect(canUseDirectory(r)).toBe(true);
    for (const r of [
      "cs",
      "cs_admin",
      "scraping",
      "fb_admin",
      "acc_handler",
      "facebook",
      "seo",
    ] as const)
      expect(canUseDirectory(r)).toBe(false);
    expect(canUseDirectory(null)).toBe(false);
  });
});

describe("parseDirectorySearch", () => {
  it("reads a full number in any format, and nothing shorter", () => {
    for (const v of ["(512) 442-0101", "+1 512-442-0101", "5124420101"]) {
      expect(parseDirectorySearch(v)).toEqual({ phone: "5124420101" });
    }
    expect(parseDirectorySearch("512")).toMatch(/10-digit/);
  });

  it("reads names, cities and states", () => {
    expect(parseDirectorySearch("  Ann B  Smith ")).toEqual({
      name: "Ann Smith",
      text: "Ann B Smith",
    });
    expect(parseDirectorySearch("Dallas, tx")).toEqual({
      name: "Dallas",
      text: "Dallas",
      state: "TX",
    });
    expect(parseDirectorySearch("Ann Smith, Dallas, TX", { state: "CA", mobile: true })).toEqual({
      name: "Ann Smith",
      text: "Ann Smith",
      city: "Dallas",
      state: "TX",
      mobile: true,
    });
  });

  it("asks for more than a couple of letters", () => {
    for (const v of ["", "an", ", TX", "%%"]) expect(parseDirectorySearch(v)).toMatch(/3 letters/);
  });

  it("gives filters the server accepts", () => {
    for (const v of ["Ann Smith", "San Juan Capistrano, CA", "512-442-0101"]) {
      expect(directoryFiltersSchema.safeParse(parseDirectorySearch(v)).success).toBe(true);
    }
    expect(directoryFiltersSchema.safeParse({ state: "TX" }).success).toBe(false);
  });
});
