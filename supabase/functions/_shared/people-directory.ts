// People we already paid for, one row per person (public.people_directory).
// The People Book answers only the same search again; this finds a person who
// came back in somebody else's search. Pure rules, no database code, so vitest
// covers them (src/lib/people-directory.test.ts).
//
// A saved person answers a new lead only when exactly one of them is a Strong
// match (same first and last name, lives in the poster's city now) with a usable
// number, found in the last 90 days. Anything less is searched as usual.

import {
  BOOK_FOUND_FRESH_DAYS,
  bookResult,
  type ActorLead,
  type Candidate,
  type ClaimedLead,
  customCandidate,
  type LeadResult,
  queryKey,
} from "./lead-enrichment.ts";
import { smartPick } from "./lookup-pick.ts";
import { lookupName } from "./people-lookup.ts";
import { onlyStrangers, rankPeople } from "./people-match.ts";

export type DirectoryKey = { name_key: string; place_key: string };
export type DirectoryEntry = DirectoryKey & {
  /** The person's first listed number: the same person found twice is one row. */
  person_key: string;
  person: unknown;
  found_at: string;
};
export type DirectoryWrite = DirectoryKey & {
  person_key: string;
  person: Candidate;
  source_run_id: string | null;
};

const CITY_STATE = /^[^,]+,[a-z]{2}$/;

/** "first last" in lower case, or null when the name has only one word. */
function nameKey(name: string): string | null {
  const w = lookupName(name).toLowerCase().split(/\s+/).filter(Boolean);
  return w.length > 1 ? `${w[0]} ${w[w.length - 1]}` : null;
}

/** Where a lead's person would be saved; null when the lead has only a state. */
export function directoryKey(lead: Pick<ActorLead, "name" | "location">): DirectoryKey | null {
  const name_key = nameKey(lead.name);
  const place_key = queryKey(lead.location);
  return name_key && CITY_STATE.test(place_key) ? { name_key, place_key } : null;
}

/**
 * The people of one search worth saving: with a number and a current city. A
 * search that returned only strangers is not trusted, so nothing is saved.
 */
export function directoryEntries(
  searchKey: string,
  people: readonly Candidate[],
  runId: string | null,
): DirectoryWrite[] {
  if (onlyStrangers(people, searchKey.split(",")[0])) return [];
  return people.flatMap((person) => {
    const key = directoryKey({ name: person.name, location: person.places[0] ?? "" });
    const phone = person.phones[0]?.digits;
    return key && phone ? [{ ...key, person_key: phone, person, source_run_id: runId }] : [];
  });
}

/** Everyone to save from a finished run, once each. */
export function directoryWrites(
  results: LeadResult[],
  keyByLead: ReadonlyMap<string, string>,
  runId: string | null,
): DirectoryWrite[] {
  const out = new Map<string, DirectoryWrite>();
  for (const r of results) {
    const key = keyByLead.get(r.leadId);
    if (!key || r.status !== "completed") continue;
    for (const e of directoryEntries(key, r.candidates, runId)) {
      out.set(`${e.name_key}|${e.place_key}|${e.person_key}`, e);
    }
  }
  return [...out.values()];
}

/** The saved people a lead could be: same name and city, found in the last 90 days. */
export function directoryPeople(
  key: DirectoryKey,
  entries: readonly DirectoryEntry[],
  now: Date,
): Candidate[] {
  const maxAge = BOOK_FOUND_FRESH_DAYS * 24 * 60 * 60 * 1000;
  return entries
    .filter((e) => {
      const age = now.getTime() - Date.parse(e.found_at);
      return (
        e.name_key === key.name_key && e.place_key === key.place_key && age >= 0 && age < maxAge
      );
    })
    .sort((a, b) => Date.parse(b.found_at) - Date.parse(a.found_at))
    .map((e) => customCandidate(e.person))
    .filter((c): c is Candidate => !!c);
}

/** A lead's result from saved people, or null when it must be searched. */
export function directoryResult(
  lead: ClaimedLead,
  people: Candidate[],
  blocked: ReadonlySet<string>,
): LeadResult | null {
  const ranked = rankPeople(people, {
    name: lead.full_name,
    neighborhood: lead.neighborhood,
    posterCity: lead.poster_city,
    accountArea: lead.account_area,
  });
  // rankPeople turns two different Strong people into Possible, so a pick means one.
  if (!smartPick(ranked, blocked)?.phones.length) return null;
  return bookResult(lead.lead_id, { people, people_count: people.length });
}
