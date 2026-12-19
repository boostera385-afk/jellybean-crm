import { describe, expect, it } from "vitest";
import {
  isUsablePhoneKind,
  parsePastedPeople,
  phoneKindRank,
  rankPeople,
  type PastedPerson,
} from "./people-match";

const RESULTS_PAGE = `
Search results
John Smith
Age 45
Lives in Austin, TX
Used to live in Round Rock, TX
Related to Mary Smith, Paul Smith
View Details
Jon Smithers
Age 61
Lives in Dallas, TX
View Details
John Smith
Age 33
Lives in Portland, OR
Used to live in Austin, TX
View Details
`;

const DETAIL_PAGE = `
John A Smith
Age 45, Born March 1980
Lives in Austin, TX
Phone Numbers
(512) 555-0199 - Wireless
512.444.2323 - Landline
Previous Addresses
12 Oak St, Round Rock, TX
`;

describe("parsePastedPeople", () => {
  it("splits a results page into people", () => {
    const people = parsePastedPeople(RESULTS_PAGE);
    expect(people.map((p) => p.name)).toEqual(["John Smith", "Jon Smithers", "John Smith"]);
    expect(people[0].age).toBe(45);
    expect(people[0].places).toEqual(["Austin, TX", "Round Rock, TX"]);
    expect(people[2].places).toEqual(["Portland, OR", "Austin, TX"]);
  });

  it("reads phones and their line type from a detail page", () => {
    const [person] = parsePastedPeople(DETAIL_PAGE);
    expect(person.name).toBe("John A Smith");
    expect(person.phones).toEqual([
      { digits: "5125550199", formatted: "(512) 555-0199", kind: "Mobile" },
      { digits: "5124442323", formatted: "(512) 444-2323", kind: "Landline" },
    ]);
  });

  it("keeps phones when no person heading is found", () => {
    const people = parsePastedPeople("Call 2145550123 or +1 (972) 555-0100");
    expect(people).toHaveLength(1);
    expect(people[0].phones.map((p) => p.digits)).toEqual(["2145550123", "9725550100"]);
  });

  it("returns nothing for empty or phone-less text", () => {
    expect(parsePastedPeople("")).toEqual([]);
    expect(parsePastedPeople("no numbers here")).toEqual([]);
  });

  it("ignores impossible numbers", () => {
    expect(parsePastedPeople("123-456-7890")).toEqual([]);
  });
});

describe("rankPeople", () => {
  const lead = { name: "John Smith", neighborhood: "Austin, TX" };

  it("ranks the person in the lead's city first", () => {
    const ranked = rankPeople(parsePastedPeople(RESULTS_PAGE), lead);
    expect(ranked[0]).toMatchObject({ name: "John Smith", age: 45, label: "Strong", score: 100 });
    expect(ranked[0].reasons).toEqual(["Same last name", "Same first name", "Lives in Austin, TX"]);
    // Same name, used to live in Austin, lives in Portland now: not sure.
    expect(ranked[1]).toMatchObject({ age: 33, label: "Possible" });
    expect(ranked[1].reasons).toContain("Lived in Austin, TX");
    expect(ranked[2]).toMatchObject({ name: "Jon Smithers", label: "Weak" });
  });

  it("falls back to the state when the lead has no city", () => {
    const ranked = rankPeople(parsePastedPeople(RESULTS_PAGE), {
      name: "John Smith",
      accountArea: "Somewhere, OR",
    });
    expect(ranked[0].reasons).toContain("Same state (OR)");
  });

  it("matches a middle-initial name on first and last name", () => {
    const ranked = rankPeople(parsePastedPeople(DETAIL_PAGE), lead);
    expect(ranked[0].label).toBe("Strong");
  });

  const person = (name: string, places: string[], extra: Partial<PastedPerson> = {}) => ({
    name,
    age: 50,
    places,
    phones: [],
    ...extra,
  });
  const ph = (digits: string, kind: string | null) => ({ digits, formatted: digits, kind });

  it("never calls a same-name person in another state Strong", () => {
    const [top] = rankPeople([person("John Smith", ["Portland, OR"])], lead);
    expect(top).toMatchObject({ label: "Possible", score: 45 });
    expect(top.reasons).toContain("Lives in another state (OR)");
  });

  it("is not Strong in the same state but another city", () => {
    const [top] = rankPeople([person("John Smith", ["Dallas, TX"])], lead);
    expect(top).toMatchObject({ label: "Possible", score: 85 });
  });

  it("is Strong on state alone when the lead has no city", () => {
    const [top] = rankPeople([person("John Smith", ["Dallas, TX"])], {
      name: "John Smith",
      accountArea: "Houston, TX",
    });
    expect(top.label).toBe("Strong");
  });

  it("needs the exact first name for Strong", () => {
    const [top] = rankPeople([person("Johnny Smith", ["Austin, TX"])], lead);
    expect(top.label).toBe("Possible");
  });

  it("marks a young person down", () => {
    const [top] = rankPeople([person("John Smith", ["Dallas, TX"], { age: 21 })], lead);
    expect(top.score).toBe(75);
    expect(top.reasons).toContain("Age 21, young for a homeowner");
  });

  it("downgrades two different Strong people to Possible", () => {
    const ranked = rankPeople(
      [
        person("John Smith", ["Austin, TX"], { phones: [ph("5125550101", "Wireless")] }),
        person("John Smith", ["Austin, TX"], { phones: [ph("5125550102", "Wireless")] }),
      ],
      lead,
    );
    expect(ranked.map((p) => p.label)).toEqual(["Possible", "Possible"]);
    expect(ranked[0].reasons).toContain("2 people match equally well");
  });

  it("keeps Strong when the two results are the same person (shared number)", () => {
    const shared = ph("5125550101", "Wireless");
    const ranked = rankPeople(
      [
        person("John Smith", ["Austin, TX"], { phones: [shared] }),
        person("John A Smith", ["Austin, TX"], { phones: [shared, ph("5125550109", null)] }),
      ],
      lead,
    );
    expect(ranked.map((p) => p.label)).toEqual(["Strong", "Strong"]);
  });

  it("lists wireless numbers first and landlines last", () => {
    const [top] = rankPeople(
      [
        person("John Smith", ["Austin, TX"], {
          phones: [
            ph("5125550001", "Landline"),
            ph("5125550002", "Voip"),
            ph("5125550003", null),
            ph("5125550004", "Wireless"),
          ],
        }),
      ],
      lead,
    );
    expect(top.phones.map((p) => p.kind)).toEqual(["Wireless", null, "Voip", "Landline"]);
  });
});

describe("phone kinds", () => {
  it("uses wireless, unknown and VoIP, never landline or pager", () => {
    expect(["Wireless", "Mobile", null, "VoIP"].every(isUsablePhoneKind)).toBe(true);
    expect(["Landline", "Pager", "Toll Free"].some(isUsablePhoneKind)).toBe(false);
    expect(phoneKindRank("Wireless")).toBeLessThan(phoneKindRank("Voip"));
  });
});
