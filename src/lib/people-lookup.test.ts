import { describe, expect, it } from "vitest";
import { buildPeopleLookupUrl } from "./people-lookup";

describe("buildPeopleLookupUrl", () => {
  it("prefills name and city/state", () => {
    expect(buildPeopleLookupUrl({ name: "Jane  Neighbor", accountArea: "Dallas,TX" })).toBe(
      "https://www.truepeoplesearch.com/results?name=Jane%20Neighbor&citystatezip=Dallas%2C%20TX",
    );
  });

  it("drops badges and keeps apostrophes", () => {
    expect(buildPeopleLookupUrl({ name: "Bob O'Neil (he/him) ·", accountArea: "" })).toBe(
      "https://www.truepeoplesearch.com/results?name=Bob%20O%27Neil",
    );
  });

  it("ignores areas that are not City, ST", () => {
    const url = buildPeopleLookupUrl({ name: "Jane D.", accountArea: "Oak Hills" });
    expect(url).toBe("https://www.truepeoplesearch.com/results?name=Jane%20D.");
  });

  it("returns null without a name", () => {
    expect(buildPeopleLookupUrl({ name: "  ", accountArea: "Dallas, TX" })).toBeNull();
  });
});
