import { describe, expect, it } from "vitest";
import {
  customerBacksService,
  tokens,
} from "../../supabase/functions/_shared/cs-context-grounding";
import { shortOpening } from "../../supabase/functions/_shared/cs-opening";

describe("shortOpening", () => {
  it.each([
    ["a painting service for two rooms and a hallway", "a painting service"],
    ["a moving service for a dresser and a mirror", "a moving service"],
    ["a moving service for a washing machine", "a moving service"],
    ["a local moving service", "a moving service"],
    ["a junk removal service for a few broken cabinets", "a junk removal service"],
    ["a gutter cleaning service for gutters above a deck", "a gutter cleaning service"],
    ["a drywall repair service for a hole in the kitchen ceiling", "a drywall repair service"],
    ["a Govee lights installation service on the roofline", "a Govee lights installation service"],
  ])("cuts detail CS cuts: %s", (long, short) => expect(shortOpening(long)).toBe(short));

  it.each([
    // The fault is what CS keeps on these.
    "a garage door repair service for spring replacement",
    "a dryer repair service because it stopped heating",
    // Detail that says which job it is.
    "a painting service for the exterior of the house",
    "a painting service for kitchen cabinets",
    "a gutter cleaning service for a double story house",
    // A second job is never dropped.
    "a gutter cleaning service and a gutter guard installation service",
    "a gutter cleaning service for a leaking corner",
    "a painting service for a bedroom and to patch small holes",
    "a moving service to assemble a bed",
    // Nothing to cut.
    "a painting service",
    "an electrician to replace the office lights",
  ])("keeps %s", (phrase) => expect(shortOpening(phrase)).toBe(phrase));

  it("keeps the phrase when the shorter one fails the caller's check", () => {
    const phrase = "a painting service for two rooms";
    expect(shortOpening(phrase, () => false)).toBe(phrase);
  });
});

describe("customerBacksService", () => {
  it.each([
    ["Garage Door Repair", "need my carpet cleaned", [], false],
    ["Gutter Cleaning", "clean my gutters", ["gutter"], true],
    ["General Handyman Service", "fix my fence", [], true],
    ["Appliance Repair", "my dishwasher leaks", ["dishwasher"], true],
    ["Appliance Repair", "my fence leans", ["fence"], false],
  ])("%s on '%s' -> %s", (service, sources, objects, expected) =>
    expect(customerBacksService(service, sources, objects)).toBe(expected),
  );
});

it("reads a word split by invisible characters", () => {
  expect(tokens("dishwas\u2060her")).toEqual(["dishwasher"]);
});
