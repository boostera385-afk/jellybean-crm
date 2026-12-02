import { describe, expect, it } from "vitest";
import { normalizeSearchQuery } from "@/lib/search-query";

describe("normalizeSearchQuery", () => {
  it("drops leading and trailing spaces, tabs and newlines around a pasted job ID", () => {
    expect(normalizeSearchQuery(" LD-RZX61L")).toBe("LD-RZX61L");
    expect(normalizeSearchQuery("LD-RZX61L  ")).toBe("LD-RZX61L");
    expect(normalizeSearchQuery("\tLD-RZX61L\n")).toBe("LD-RZX61L");
  });

  it("drops non-breaking and zero-width characters copied from chat apps", () => {
    expect(normalizeSearchQuery("\u00A0LD-RZX61L\u00A0")).toBe("LD-RZX61L");
    expect(normalizeSearchQuery("\u200BLD-RZX61L\uFEFF")).toBe("LD-RZX61L");
  });

  it("keeps one space between words so names and addresses still match", () => {
    expect(normalizeSearchQuery("  John   Smith ")).toBe("John Smith");
  });

  it("treats a box of only spaces as empty, so no filter is applied", () => {
    expect(normalizeSearchQuery("   ")).toBe("");
    expect(normalizeSearchQuery(null)).toBe("");
    expect(normalizeSearchQuery(undefined)).toBe("");
  });

  it("does not change case", () => {
    expect(normalizeSearchQuery(" Ld-rzx61l ")).toBe("Ld-rzx61l");
  });
});
