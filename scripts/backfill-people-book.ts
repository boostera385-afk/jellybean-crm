// One-time backfill of public.people_book from earlier automatic lookups,
// using the same search key as the Edge Functions (so it can't drift from
// them). Reads the JSON that `supabase db query --output-format json` prints
// for the query below, and writes SQL to stdout; nothing is sent anywhere.
//
//   supabase db query --remote --read-only --output-format json \
//     -f scripts/fixtures/people-book-source.sql > <tmp>/rows.json
//   bun scripts/backfill-people-book.ts <tmp>/rows.json > <tmp>/backfill.sql
//   supabase db query --remote -f <tmp>/backfill.sql
//
// The newest lookup wins for a key. Rows already in the book are updated in
// place (people_book_save keeps their hit count). Delete the temp files after:
// they hold the people found.
import { readFileSync } from "node:fs";
import {
  buildActorInput,
  type Candidate,
  searchKey,
} from "../supabase/functions/_shared/lead-enrichment";

type Row = {
  id: string;
  status: "completed" | "not_found";
  candidates: Candidate[] | null;
  enriched_at: string | null;
  apify_run_id: string | null;
  full_name: string | null;
  poster_city: string | null;
  neighborhood: string | null;
  account_area: string | null;
};

const file = process.argv[2];
if (!file) {
  console.error("usage: bun scripts/backfill-people-book.ts <rows.json>");
  process.exit(1);
}
const parsed = JSON.parse(readFileSync(file, "utf8")) as { rows?: Row[] };
const rows = (parsed.rows ?? []).sort((a, b) =>
  String(a.enriched_at ?? "").localeCompare(String(b.enriched_at ?? "")),
);

const book = new Map<string, Record<string, unknown>>();
const keys: { id: string; key: string; people: number }[] = [];
for (const row of rows) {
  const { leads } = buildActorInput([{ lead_id: row.id, attempt: 0, ...row }]);
  if (!leads.length) continue;
  const key = searchKey(leads[0]);
  const people = Array.isArray(row.candidates) ? row.candidates : [];
  if (row.status === "completed" && !people.length) continue;
  book.set(key, {
    search_key: key,
    people: row.status === "completed" ? people : [],
    people_count: row.status === "completed" ? people.length : 0,
    source_run_id: row.apify_run_id,
  });
  keys.push({ id: row.id, key, people: row.status === "completed" ? people.length : 0 });
}

const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;
const entries = [...book.values()];
const out: string[] = ["BEGIN;"];
for (let i = 0; i < entries.length; i += 50) {
  out.push(
    `SELECT public.people_book_save(${quote(JSON.stringify(entries.slice(i, i + 50)))}::jsonb);`,
  );
}
for (const k of keys) {
  out.push(
    `UPDATE public.lead_enrichments SET search_key = ${quote(k.key)}, people_found = coalesce(people_found, ${k.people}) WHERE raw_lead_cache_id = ${quote(k.id)} AND search_key IS NULL;`,
  );
}
out.push("COMMIT;");
process.stdout.write(out.join("\n") + "\n");
console.error(`${entries.length} searches for the People Book, ${keys.length} lookups keyed`);
