import { describe, expect, it } from "vitest";
import {
  buildPeopleLookupUrl,
  isInitialOnlyName,
  lookupLocation,
  lookupName,
} from "./people-lookup";

describe("buildPeopleLookupUrl", () => {
  it("prefills name and city/state", () => {
    expect(buildPeopleLookupUrl({ name: "Jane  Neighbor", neighborhood: "Dallas,TX" })).toBe(
      "https://www.truepeoplesearch.com/results?name=Jane%20Neighbor&citystatezip=Dallas%2C%20TX",
    );
  });

  it("uses only the state of the extension's city", () => {
    expect(
      buildPeopleLookupUrl({
        name: "Sarah M Smith",
        neighborhood: "Oak Hills",
        accountArea: "Dallas, TX",
      }),
    ).toBe("https://www.truepeoplesearch.com/results?name=Sarah%20Smith&citystatezip=TX");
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

describe("lookupLocation", () => {
  it("uses the learned poster city when the neighborhood is a plain name", () => {
    expect(
      lookupLocation({
        neighborhood: "Roberts Ridge Park",
        posterCity: "Newtown, PA",
        accountArea: "Austin, TX",
      }),
    ).toBe("Newtown, PA");
  });

  it("falls back to the state of the extension's city, not the city", () => {
    expect(lookupLocation({ neighborhood: "Oak Hills", accountArea: "Austin,tx" })).toBe("TX");
  });

  it("returns empty when nothing is City, ST", () => {
    expect(lookupLocation({ neighborhood: "Oak Hills", accountArea: "" })).toBe("");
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

describe("lookupName", () => {
  it.each([
    ["Sarah M Higgins", "Sarah Higgins"],
    ["Mary Ann Lee", "Mary Lee"],
    ["Raul Alberto Rosales Barillas", "Raul Barillas"],
    ["Roy & Mary Sluder", "Roy Sluder"],
    ["Gay and Dixie Richards II", "Gay Richards"],
    ["Roy Sluder & Mary Sluder", "Roy Sluder"],
    ["Jason Smith - Realtor", "Jason Smith"],
    ["Jeffrey Nash 3rd", "Jeffrey Nash"],
    ["Ben Greene Jr.", "Ben Greene"],
    ["Gerry O\u2019Malley", "Gerry O'Malley"],
    ["Tazama (Taz) Brackenridge", "Tazama Brackenridge"],
    ['Robert "Bob" Jones', "Robert Jones"],
    ["Subreena Spencer Nee Khan", "Subreena Spencer"],
    ["Maria de la Cruz", "Maria de la Cruz"],
    ["Ludwig van Beethoven", "Ludwig van Beethoven"],
    ["Mrs. Carol Castro", "Carol Castro"],
    ["Mark Anthony G.", "Mark Anthony G."],
    ["Jane D.", "Jane D."],
    ["CRAIG ELLIS", "CRAIG ELLIS"],
    ["Mary-Kate Smith-Jones", "Mary-Kate Smith-Jones"],
    ["J Lee Salmon", "Lee Salmon"],
    ["J. J. Clark", "J. Clark"],
    ["Stacy&Benny Llama", "Stacy Llama"],
    ["Josh &.", "Josh"],
    ["Jane Doe · 11 hr ago Looking for help", "Jane Doe"],
  ])("%s -> %s", (input, expected) => {
    expect(lookupName(input)).toBe(expected);
  });

  it("leaves business names as they are", () => {
    expect(lookupName("Southern Solar Pro, LLC")).toBe("Southern Solar Pro");
    expect(lookupName("Best Guys Garage Door & Gate")).toBe("Best Guys Garage Door & Gate");
    expect(lookupName("A1 master pro construction llc")).toBe("A1 master pro construction llc");
    expect(lookupName("AT&A Indoor and Outdoor Home Improvement")).toBe(
      "AT&A Indoor and Outdoor Home Improvement",
    );
  });

  it("returns empty for nothing", () => {
    expect(lookupName("  ")).toBe("");
    expect(lookupName(null)).toBe("");
  });
});
