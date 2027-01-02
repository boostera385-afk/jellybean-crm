import { describe, expect, it } from "vitest";
import {
  bookEntryStrangers,
  bookWrites,
  type Candidate,
  type ClaimedLead,
  type LeadResult,
  profileLink,
  storeCandidate,
} from "../../supabase/functions/_shared/lead-enrichment";
import {
  type DirectoryEntry,
  directoryEntries,
  directoryKey,
  directoryPeople,
  directoryResult,
  directoryWrites,
} from "../../supabase/functions/_shared/people-directory";
import { onlyStrangers } from "./people-match";

const NOW = new Date("2027-01-02T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();
const person = (name: string, place: string | null, phone: string | null): Candidate => ({
  name,
  age: 50,
  places: place ? [place] : [],
  phones: phone ? [{ digits: phone, formatted: phone, kind: "Wireless" }] : [],
  emails: [],
  addresses: [],
});
const lead: ClaimedLead = {
  lead_id: "L1",
  full_name: "Ann Smith",
  poster_city: null,
  neighborhood: "Dallas, TX",
  account_area: null,
  attempt: 0,
};

describe("onlyStrangers", () => {
  const found = (...names: string[]) => names.map((name) => ({ name }));

  it("is true only when nobody shares a first or last name", () => {
    expect(onlyStrangers(found("Carl Jones", "Dee Ray"), "Jane Doe")).toBe(true);
    expect(onlyStrangers(found("Carl Jones", "Jane Ray"), "Jane Doe")).toBe(false);
    expect(onlyStrangers(found("Carl B Doe Jr"), "Jane Doe")).toBe(false);
  });

  it("accepts similar first names, double last names and apostrophes", () => {
    expect(onlyStrangers(found("Lonnie Ray"), "Loni Hale")).toBe(false);
    expect(onlyStrangers(found("Carl Jones"), "Jane Smith-Jones")).toBe(false);
    expect(onlyStrangers(found("Carl OMalley"), "Jane O’Malley")).toBe(false);
  });

  it("says nothing without people or a full name", () => {
    expect(onlyStrangers([], "Jane Doe")).toBe(false);
    expect(onlyStrangers(found("Carl Jones"), "Jane")).toBe(false);
    expect(onlyStrangers(found("Carl Jones"), null)).toBe(false);
  });
});

describe("People Book and strangers", () => {
  const result = (people: Candidate[]): LeadResult => ({
    leadId: "L1",
    status: "completed",
    candidates: people,
    phones: people.flatMap((p) => p.phones),
    emails: [],
    addresses: [],
    error: null,
    peopleFound: people.length,
  });
  const keys = new Map([["L1", "ann smith,dallas,tx"]]);

  it("neither saves nor reuses an answer with only strangers", () => {
    const strangers = [person("Carl Jones", "Reno, NV", "5124420101")];
    expect(bookWrites([result(strangers)], keys, "R1")).toEqual([]);
    expect(directoryWrites([result(strangers)], keys, "R1")).toEqual([]);
    expect(bookEntryStrangers({ search_key: "ann smith,dallas,tx", people: strangers })).toBe(true);
    const mixed = [...strangers, person("Ann Smith", "Waco, TX", "5124420102")];
    expect(bookWrites([result(mixed)], keys, "R1")).toHaveLength(1);
    expect(directoryWrites([result(mixed), result(mixed)], keys, "R1")).toHaveLength(2);
  });
});

describe("profile link", () => {
  it("keeps only TruePeopleSearch profile pages", () => {
    const url = "https://www.truepeoplesearch.com/find/person/p0000example01";
    expect(profileLink(url)).toEqual({ url });
    expect(profileLink(`${url}?x=1`)).toEqual({ url });
    for (const bad of [
      "javascript:alert(1)",
      "http://www.truepeoplesearch.com/find/person/p1",
      "https://truepeoplesearch.com.evil.example/find/person/p1",
      "https://www.truepeoplesearch.com/results?name=x",
      "junk",
      null,
    ]) {
      expect(profileLink(bad)).toEqual({});
    }
    expect(storeCandidate({ name: "Ann Smith", url })?.url).toBe(url);
    expect(storeCandidate({ name: "Ann Smith" })).not.toHaveProperty("url");
  });
});

describe("people directory", () => {
  it("keys people by first and last name and current city", () => {
    expect(directoryKey({ name: "Ann B Smith Jr", location: "Dallas, TX" })).toEqual({
      name_key: "ann smith",
      place_key: "dallas,tx",
    });
    expect(directoryKey({ name: "Ann Smith", location: "TX" })).toBeNull();
    expect(directoryKey({ name: "Ann", location: "Dallas, TX" })).toBeNull();
  });

  it("saves only people with a number and a city", () => {
    const saved = directoryEntries(
      "ann smith,waco,tx",
      [
        person("Ann Smith", "Waco, TX", "5124420101"),
        person("Ann Smyth", "Dallas, TX", null),
        person("Anna Ray", null, "5124420102"),
      ],
      "R1",
    );
    expect(saved.map((e) => e.person_key)).toEqual(["5124420101"]);
  });

  const key = { name_key: "ann smith", place_key: "dallas,tx" };
  const entry = (p: Candidate, found_at = daysAgo(3), over = {}): DirectoryEntry => ({
    ...key,
    person_key: p.phones[0].digits,
    person: p,
    found_at,
    ...over,
  });
  const answer = (entries: DirectoryEntry[], blocked: string[] = []) =>
    directoryResult(lead, directoryPeople(key, entries, NOW), new Set(blocked));
  const ann = person("Ann Smith", "Dallas, TX", "5124420101");

  it("answers with the one Strong person", () => {
    expect(answer([entry(ann)])).toMatchObject({
      leadId: "L1",
      status: "completed",
      peopleFound: 1,
      phones: [{ digits: "5124420101" }],
    });
  });

  it("leaves the lead to a search when it is not sure", () => {
    const other = person("Ann Smith", "Dallas, TX", "5124420102");
    expect(answer([])).toBeNull();
    expect(answer([entry(ann), entry(other)])).toBeNull(); // two people
    expect(answer([entry(ann, daysAgo(91))])).toBeNull(); // too old
    expect(answer([entry(ann, daysAgo(3), { place_key: "waco,tx" })])).toBeNull();
    expect(answer([entry(ann)], ["5124420101"])).toBeNull(); // CS marked it bad
    const landline = { ...ann, phones: [{ ...ann.phones[0], kind: "Landline" }] };
    expect(answer([entry(landline)])).toBeNull();
  });
});
