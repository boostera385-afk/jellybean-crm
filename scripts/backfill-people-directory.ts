// One-time fill of public.people_directory from public.people_book, with the same
// rules as the Edge Functions. Reads the JSON that `supabase db query` prints for
// the query below and writes SQL to stdout; nothing is sent anywhere.
//
//   SELECT search_key, people, searched_at, source_run_id
//     FROM public.people_book WHERE people_count > 0;
//
//   bun scripts/backfill-people-directory.ts <tmp>/rows.json > <tmp>/backfill.sql
//
// The newest search wins for a person. Safe to run again. Delete the temp files
// after: they hold the people found.
import { readFileSync } from "node:fs";
import { type Candidate, customCandidate } from "../supabase/functions/_shared/lead-enrichment";
import { directoryEntries } from "../supabase/functions/_shared/people-directory";

type Row = {
  search_key: string;
  people: unknown[] | null;
  searched_at: string;
  source_run_id: string | null;
};

const file = process.argv[2];
if (!file) {
  console.error("usage: bun scripts/backfill-people-directory.ts <rows.json>");
  process.exit(1);
}
const rows = ((JSON.parse(readFileSync(file, "utf8")) as { rows?: Row[] }).rows ?? []).sort(
  (a, b) => a.searched_at.localeCompare(b.searched_at),
);

const people = new Map<string, Record<string, unknown>>();
for (const row of rows) {
  const found = (Array.isArray(row.people) ? row.people : [])
    .map(customCandidate)
    .filter((c): c is Candidate => !!c);
  for (const e of directoryEntries(row.search_key, found, row.source_run_id)) {
    people.set(`${e.name_key}|${e.place_key}|${e.person_key}`, {
      ...e,
      found_at: row.searched_at,
    });
  }
}

const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;
const entries = [...people.values()];
const out = ["BEGIN;"];
for (let i = 0; i < entries.length; i += 100) {
  out.push(`INSERT INTO public.people_directory AS d
  (name_key, place_key, person_key, person, found_at, last_used_at, source_run_id)
SELECT x.name_key, x.place_key, x.person_key, x.person, x.found_at, x.found_at, x.source_run_id
  FROM jsonb_to_recordset(${quote(JSON.stringify(entries.slice(i, i + 100)))}::jsonb)
    AS x(name_key text, place_key text, person_key text, person jsonb, found_at timestamptz, source_run_id text)
ON CONFLICT (name_key, place_key, person_key) DO UPDATE
  SET person = EXCLUDED.person, found_at = EXCLUDED.found_at, source_run_id = EXCLUDED.source_run_id
  WHERE d.found_at < EXCLUDED.found_at;`);
}
out.push("COMMIT;");
process.stdout.write(out.join("\n") + "\n");
console.error(`${entries.length} people from ${rows.length} searches`);
