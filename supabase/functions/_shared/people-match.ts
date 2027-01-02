// Ranks people that an operator copied from a TruePeopleSearch page against
// the lead. The app never opens or reads the site itself: the operator copies
// the visible text (Ctrl+A, Ctrl+C) and pastes it into the Lead Details
// dialog. This only parses that text, so it stays within the site's terms.
//
// The score is our own name-and-place comparison, shown as "Strong",
// "Possible" or "Weak". It is not a confidence from any outside service.

import { lookupLocation, lookupName } from "./people-lookup.ts";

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

const nameParts = (word: string | undefined) =>
  (word ?? "")
    .split("-")
    .map((w) => w.replace(/[^\p{L}]/gu, ""))
    .filter(Boolean);

/**
 * True when people came back and none of them shares a first or last name with
 * the search (similar first names and halves of a double last name count). The
 * search site sometimes answers with complete strangers; such an answer says
 * nothing about the lead.
 */
export function onlyStrangers(
  people: readonly { name: string }[],
  searchedName: string | null | undefined,
): boolean {
  const wanted = words(searchedName ?? "");
  if (!people.length || wanted.length < 2) return false;
  const first = nameParts(wanted[0])[0] ?? "";
  const lasts = nameParts(wanted[wanted.length - 1]);
  return !people.some((p) => {
    const w = words(p.name);
    const other = nameParts(w[0])[0] ?? "";
    const similar =
      first.length >= 3 && other.length >= 3 && other.slice(0, 3) === first.slice(0, 3);
    if (first && (other === first || similar)) return true;
    return w.length > 1 && nameParts(w[w.length - 1]).some((l) => lasts.includes(l));
  });
}

const cityOf = (place: string) => place.split(",")[0].trim().toLowerCase();
const stateOf = (place: string) => (place.split(",")[1] ?? place).trim().toUpperCase();

// Order of a number by line type: wireless first, then unknown, then VoIP.
// Landlines and pagers are never used (CS texts the customer), so they are
// listed last and never picked by the automatic choice (lookup-pick.ts).
export function phoneKindRank(kind: string | null | undefined): number {
  const k = (kind ?? "").toLowerCase();
  if (/wireless|mobile|cell/.test(k)) return 0;
  if (!k) return 1;
  if (/voip/.test(k)) return 2;
  return 3;
}

/** False for landlines and pagers, which the team never uses. */
export function isUsablePhoneKind(kind: string | null | undefined): boolean {
  return phoneKindRank(kind) < 3;
}

const YOUNG_AGE = 25;

/**
 * Ranks people against the lead, best first.
 *
 * Score: same last name 40, same first name 35 (similar 20), current city 25,
 * earlier city 12, same state 10, another state only -30, under 25 -10.
 *
 * "Strong" means it is almost surely the poster: exact first and last name and
 * living in the poster's city now (or, when the lead has only a state, living
 * in that state now). A same-name person in another state is never Strong.
 * When two different people (no shared number) are both Strong, both become
 * Possible, because the choice needs a person.
 */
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

  const ranked = people.map((person) => {
    let score = 0;
    const reasons: string[] = [];
    const personWords = words(person.name);
    const first = personWords[0] ?? "";
    const last = personWords.length > 1 ? personWords[personWords.length - 1] : "";

    const sameLast = Boolean(leadLast && last && last === leadLast);
    const sameFirst = Boolean(leadFirst && first && first === leadFirst);
    if (sameLast) {
      score += 40;
      reasons.push("Same last name");
    }
    if (sameFirst) {
      score += 35;
      reasons.push("Same first name");
    } else if (
      leadFirst &&
      first.length >= 3 &&
      leadFirst.length >= 3 &&
      first.slice(0, 3) === leadFirst.slice(0, 3)
    ) {
      score += 20;
      reasons.push("Similar first name");
    }

    let placeConfirmed = false;
    const cityIndex = leadCity ? person.places.findIndex((p) => cityOf(p) === leadCity) : -1;
    if (cityIndex === 0) {
      score += 25;
      reasons.push(`Lives in ${person.places[0]}`);
      placeConfirmed = true;
    } else if (cityIndex > 0) {
      score += 12;
      reasons.push(`Lived in ${person.places[cityIndex]}`);
    } else if (leadState && person.places.some((p) => stateOf(p) === leadState)) {
      score += 10;
      reasons.push(`Same state (${leadState})`);
      placeConfirmed = !leadCity && stateOf(person.places[0]) === leadState;
    } else if (leadState && person.places.length > 0) {
      score -= 30;
      reasons.push(`Lives in another state (${stateOf(person.places[0])})`);
    }

    if (person.age !== null && person.age < YOUNG_AGE) {
      score -= 10;
      reasons.push(`Age ${person.age}, young for a homeowner`);
    }

    score = Math.max(0, Math.min(100, score));
    const strong = sameFirst && sameLast && placeConfirmed && score >= 75;
    const label: MatchLabel = strong ? "Strong" : score >= 45 ? "Possible" : "Weak";
    const phones = [...person.phones].sort((a, b) => phoneKindRank(a.kind) - phoneKindRank(b.kind));
    return { ...person, phones, score, label, reasons };
  });

  // Two different people both Strong: neither is sure.
  const strong = ranked.filter((p) => p.label === "Strong");
  const different = strong.some((a, i) =>
    strong
      .slice(i + 1)
      .some((b) => !a.phones.some((pa) => b.phones.some((pb) => pb.digits === pa.digits))),
  );
  if (different) {
    for (const p of strong) {
      p.label = "Possible";
      p.reasons = [...p.reasons, `${strong.length} people match equally well`];
    }
  }

  return ranked.sort((a, b) => b.score - a.score);
}
