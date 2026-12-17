import { describe, expect, it } from "vitest";
import { cleanCapture, cleanCapturedName, sponsorOf } from "./capture-cleanup";

describe("cleanCapturedName", () => {
  it.each([
    ["R R A C. Louisville, KY · 12 hr ago Ive been in Clifton almost 30 yrs", "R R A C."],
    ["Q Q105.7 16 hr ago Christmas Tree Lights", "Q Q105.7"],
    ["Jane Doe • Oak Park", "Jane Doe"],
    ["Maria Lopez 2 days ago Need a plumber", "Maria Lopez"],
  ])("cleans %s", (input, expected) => {
    expect(cleanCapturedName(input)).toBe(expected);
  });

  it.each(["Jane Doe", "Jo Ann St. Claire", "Mary-Kate O'Neil", "Sam Lee Jr.", "Jane Smith, MD"])(
    "leaves %s alone",
    (name) => {
      expect(cleanCapturedName(name)).toBe(name);
    },
  );

  it("keeps the original when cleaning would leave nothing", () => {
    expect(cleanCapturedName("Austin, TX")).toBe("Austin, TX");
    expect(cleanCapturedName("")).toBe("");
  });
});

describe("sponsorOf", () => {
  it("reads the sponsor", () => {
    expect(sponsorOf("Sponsored by Thumbtack")).toBe("Thumbtack");
    expect(sponsorOf("Sponsored")).toBe("Unknown");
  });
  it("ignores real places", () => {
    expect(sponsorOf("Oak Park")).toBeNull();
    expect(sponsorOf("Sponsorville, TX")).toBeNull();
  });
});

describe("cleanCapture", () => {
  it("moves the sponsor out of the neighborhood and keeps the raw name", () => {
    expect(
      cleanCapture({ name: "Tuji Moving · 3 hr ago", neighborhood: "Sponsored by Thumbtack" }),
    ).toEqual({
      "Account Name": "Tuji Moving",
      "Sub Area / Neighborhood": "",
      "Sponsored By": "Thumbtack",
      "Account Name (as captured)": "Tuji Moving · 3 hr ago",
    });
  });
  it("changes nothing on a clean capture", () => {
    expect(cleanCapture({ name: "Jane Doe", neighborhood: "Oak Park" })).toEqual({
      "Account Name": "Jane Doe",
      "Sub Area / Neighborhood": "Oak Park",
    });
  });
});
