// Ranks people that an operator copied from a TruePeopleSearch page against
// the lead. The app never opens or reads the site itself: the operator copies
// the visible text (Ctrl+A, Ctrl+C) and pastes it into the Lead Details
// dialog. This only parses that text, so it stays within the site's terms.
//
// The score is our own name-and-place comparison, shown as "Strong",
// "Possible" or "Weak". It is not a confidence from any outside service.

import { lookupLocation, lookupName } from "@/lib/people-lookup";

export type PastedPhone = { digits: string; formatted: string; kind: string | null };

export type PastedPerson = {
  name: string;
  age: number | null;
  /** "City, ST" places in the order they appear; the first is usually current. */
  places: string[];
  phones: PastedPhone[];
};

export type MatchLabel = "Strong" | "Possible" | "Weak";

export type RankedPerson = PastedPerson & {
  score: number;
  label: MatchLabel;
  reasons: string[];
};

const MAX_INPUT = 60_000;
const MAX_PEOPLE = 25;

// Lines on result pages that are labels, not names.
const LABEL_LINE =
  /^(view details|lives in|used to live in|related to|associated|current address|phone numbers?|email|possible|previous|address|relatives|associates|age\b|born\b|show more|see more|results?|filter|sort|search|wireless|landline|voip|primary|last reported|copy|map|sponsored|ad\b)/i;
const PERSON_HINT = /^(age\b|born\b|lives in\b|current address\b|deceased\b)/i;
const NAME_LINE = /^[\p{L}][\p{L}'’.-]*(?:\s+[\p{L}][\p{L}'’.-]*){1,4}$/u;
const PHONE = /(?:\+?1[\s.-]?)?\(?\b([2-9]\d{2})\)?[\s.-]?([2-9]\d{2})[\s.-]?(\d{4})\b(?!\d)/g;
const PLACE = /\b([A-Z][A-Za-z.'’-]*(?:\s+[A-Z][A-Za-z.'’-]*){0,3}),\s*([A-Z]{2})\b/g;

function phoneKind(line: string): string | null {
  if (/wireless|mobile|cell/i.test(line)) return "Mobile";
  if (/landline/i.test(line)) return "Landline";
  if (/voip/i.test(line)) return "VoIP";
  return null;
}

function phonesIn(lines: string[]): PastedPhone[] {
  const seen = new Map<string, PastedPhone>();
  for (const line of lines) {
    for (const m of line.matchAll(PHONE)) {
      const digits = `${m[1]}${m[2]}${m[3]}`;
      if (seen.has(digits)) continue;
      seen.set(digits, {
        digits,
        formatted: `(${m[1]}) ${m[2]}-${m[3]}`,
        kind: phoneKind(line),
      });
    }
  }
  return [...seen.values()];
}

function placesIn(lines: string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    for (const m of line.matchAll(PLACE)) {
      const place = `${m[1].trim()}, ${m[2]}`;
      if (!out.includes(place)) out.push(place);
    }
  }
  return out;
}

function ageIn(lines: string[]): number | null {
  for (const line of lines) {
    const m = line.match(/\bage[:\s]+(\d{2,3})\b/i);
    if (m) return Number(m[1]);
  }
  return null;
}

/** Splits pasted page text into people. */
export function parsePastedPeople(text: string | null | undefined): PastedPerson[] {
  const lines = (text ?? "")
    .slice(0, MAX_INPUT)
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (!lines.length) return [];

  const starts: number[] = [];
  lines.forEach((line, i) => {
    if (!NAME_LINE.test(line) || LABEL_LINE.test(line)) return;
    const next = lines.slice(i + 1, i + 4);
    if (next.some((n) => PERSON_HINT.test(n))) starts.push(i);
  });

  if (!starts.length) {
    const phones = phonesIn(lines);
    return phones.length ? [{ name: "", age: ageIn(lines), places: placesIn(lines), phones }] : [];
  }

  return starts.slice(0, MAX_PEOPLE).map((start, idx) => {
    const end = starts[idx + 1] ?? lines.length;
    const block = lines.slice(start, end);
    return {
      name: block[0],
      age: ageIn(block),
      places: placesIn(block.slice(1)),
      phones: phonesIn(block.slice(1)),
    };
  });
}

const words = (value: string) =>
  lookupName(value).toLowerCase().replace(/[’]/g, "'").split(/\s+/).filter(Boolean);

const cityOf = (place: string) => place.split(",")[0].trim().toLowerCase();
const stateOf = (place: string) => (place.split(",")[1] ?? place).trim().toUpperCase();

/** Ranks pasted people against the lead, best first. */
export function rankPeople(
  people: PastedPerson[],
  lead: {
    name?: string | null;
    neighborhood?: string | null;
    posterCity?: string | null;
    accountArea?: string | null;
  },
): RankedPerson[] {
  const leadWords = words(lead.name ?? "");
  const leadFirst = leadWords[0] ?? "";
  const leadLast = leadWords.length > 1 ? leadWords[leadWords.length - 1] : "";
  const where = lookupLocation({
    neighborhood: lead.neighborhood,
    posterCity: lead.posterCity,
    accountArea: lead.accountArea,
  });
  const leadCity = where.includes(",") ? cityOf(where) : "";
  const leadState = where ? stateOf(where) : "";

  return people
    .map((person) => {
      let score = 0;
      const reasons: string[] = [];
      const personWords = words(person.name);
      const first = personWords[0] ?? "";
      const last = personWords.length > 1 ? personWords[personWords.length - 1] : "";

      if (leadLast && last && last === leadLast) {
        score += 40;
        reasons.push("Same last name");
      }
      if (leadFirst && first) {
        if (first === leadFirst) {
          score += 35;
          reasons.push("Same first name");
        } else if (
          first.length >= 3 &&
          leadFirst.length >= 3 &&
          first.slice(0, 3) === leadFirst.slice(0, 3)
        ) {
          score += 20;
          reasons.push("Similar first name");
        }
      }
      const cityIndex = leadCity ? person.places.findIndex((p) => cityOf(p) === leadCity) : -1;
      if (cityIndex === 0) {
        score += 25;
        reasons.push(`Lives in ${person.places[0]}`);
      } else if (cityIndex > 0) {
        score += 12;
        reasons.push(`Lived in ${person.places[cityIndex]}`);
      } else if (leadState && person.places.some((p) => stateOf(p) === leadState)) {
        score += 10;
        reasons.push(`Same state (${leadState})`);
      }

      score = Math.min(100, score);
      const label: MatchLabel = score >= 75 ? "Strong" : score >= 45 ? "Possible" : "Weak";
      return { ...person, score, label, reasons };
    })
    .sort((a, b) => b.score - a.score);
}
