import { describe, expect, it } from "vitest";

import { usPhoneProblem } from "./phone-validity";

describe("usPhoneProblem", () => {
  it("accepts ordinary US numbers in any format", () => {
    expect(usPhoneProblem("(404) 555-2368")).toBeNull();
    expect(usPhoneProblem("+1 512 867 5309")).toBeNull();
    expect(usPhoneProblem("4045552368")).toBeNull();
  });

  it("waits until the number is complete", () => {
    expect(usPhoneProblem("")).toBeNull();
    expect(usPhoneProblem("(404) 55")).toBeNull();
  });

  it("flags numbers that cannot exist", () => {
    expect(usPhoneProblem("404555236812")).toMatch(/Too many digits/);
    expect(usPhoneProblem("(123) 456-7890")).toMatch(/Area code/);
    expect(usPhoneProblem("(911) 456-7890")).toMatch(/service code/);
    expect(usPhoneProblem("(296) 456-7890")).toMatch(/not in use/);
    expect(usPhoneProblem("(404) 056-7890")).toMatch(/middle three/);
    expect(usPhoneProblem("(404) 411-7890")).toMatch(/service code/);
    expect(usPhoneProblem("(404) 555-0123")).toMatch(/fiction/);
    expect(usPhoneProblem("(222) 222-2222")).toMatch(/same digit/);
  });
});
