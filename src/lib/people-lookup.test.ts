import { describe, expect, it } from "vitest";
import { buildPeopleLookupUrl, isInitialOnlyName, posterCityState } from "./people-lookup";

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

  it("prefers the poster's own City, ST neighborhood over the extension's city", () => {
    expect(
      buildPeopleLookupUrl({
        name: "Lynn King",
        neighborhood: "Fairburn, GA",
        accountArea: "Marietta, GA",
      }),
    ).toBe(
      "https://www.truepeoplesearch.com/results?name=Lynn%20King&citystatezip=Fairburn%2C%20GA",
    );
  });
});

describe("posterCityState", () => {
  it("uses the learned poster city when the neighborhood is a plain name", () => {
    expect(
      posterCityState({
        neighborhood: "Roberts Ridge Park",
        posterCity: "Newtown, PA",
        accountArea: "Austin, TX",
      }),
    ).toBe("Newtown, PA");
  });

  it("falls back to the extension's city", () => {
    expect(posterCityState({ neighborhood: "Oak Hills", accountArea: "Austin,TX" })).toBe(
      "Austin, TX",
    );
  });

  it("returns empty when nothing is City, ST", () => {
    expect(posterCityState({ neighborhood: "Oak Hills", accountArea: "" })).toBe("");
  });
});

describe("isInitialOnlyName", () => {
  it("flags first name plus last initial", () => {
    expect(isInitialOnlyName("Jane D.")).toBe(true);
    expect(isInitialOnlyName("Jane D")).toBe(true);
    expect(isInitialOnlyName("José Á. ·")).toBe(true);
  });

  it("does not flag full names or one-word names", () => {
    expect(isInitialOnlyName("Jane Doe")).toBe(false);
    expect(isInitialOnlyName("Mary Ann Lee")).toBe(false);
    expect(isInitialOnlyName("Jane")).toBe(false);
    expect(isInitialOnlyName("")).toBe(false);
  });
});
