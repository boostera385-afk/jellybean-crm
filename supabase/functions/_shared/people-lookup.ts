// Pure name and place helpers for people searches. Shared by the app
// (src/lib/people-lookup.ts re-exports them) and the lead-enrichment Edge
// Functions, so both build the same search. No Deno or browser APIs here.

// Builds a prefilled TruePeopleSearch results link for a raw lead, so the
// maturing operator opens the search in one click instead of retyping the
// name and city. The operator still reviews the results and picks the number;
// nothing here fetches or scrapes the site.

const TPS_RESULTS_URL = "https://www.truepeoplesearch.com/results";

function clean(value: string | null | undefined): string {
  return (value || "").replace(/\s+/g, " ").trim();
}

// Curly and backtick apostrophes ("O’Malley") become a plain one, so the name
// keeps its apostrophe instead of splitting into two words.
function plainApostrophes(value: string): string {
  return value.replace(/[\u2018\u2019\u02BC`´]/g, "'");
}

// Nextdoor names often carry badges or punctuation ("Jane D. ·", "Bob (he/him)").
function cleanName(value: string | null | undefined): string {
  return clean(
    plainApostrophes(clean(value))
      .replace(/\(.*?\)/g, " ")
      .replace(/[^\p{L}\p{N}\s'.&-]/gu, " "),
  );
}

// Words that mark a business page rather than a person. A business is
// searched by its name as shown, since first-and-last would make it worse.
const BUSINESS_WORDS = new Set([
  "llc",
  "inc",
  "co",
  "corp",
  "company",
  "services",
  "service",
  "roofing",
  "cleaning",
  "construction",
  "repair",
  "repairs",
  "plumbing",
  "electric",
  "electrical",
  "moving",
  "movers",
  "paint",
  "painting",
  "landscaping",
  "lawn",
  "solar",
  "garage",
  "door",
  "doors",
  "hauling",
  "junk",
  "removal",
  "contracting",
  "contractors",
  "remodeling",
  "hvac",
  "pest",
  "pool",
  "pools",
  "tree",
  "handyman",
  "enterprise",
  "enterprises",
  "group",
  "pro",
  "pros",
  "realty",
  "realtor",
  "homes",
  "exterior",
  "exteriors",
  "interior",
  "interiors",
  "drywall",
  "flooring",
  "carpet",
  "upholstery",
  "windows",
  "gutter",
  "gutters",
  "fence",
  "fencing",
  "concrete",
  "masonry",
  "detailing",
  "care",
  "home",
  "improvement",
  "improvements",
  "solutions",
  "haul",
  "assembly",
  "development",
  "team",
  "express",
  "overhead",
  "steaming",
  "appliances",
]);

const TITLES = new Set(["mr", "mrs", "ms", "miss", "dr"]);
const SUFFIXES = new Set(["jr", "sr", "ii", "iii", "iv", "2nd", "3rd", "4th", "phd", "md", "esq"]);
// Parts of a last name that belong with the word after them ("De La Cruz").
const SURNAME_PARTICLES = new Set([
  "van",
  "von",
  "der",
  "den",
  "de",
  "del",
  "della",
  "da",
  "di",
  "du",
  "la",
  "le",
  "st",
  "st.",
  "mac",
  "bin",
  "al",
  "el",
]);

const bare = (word: string) => word.toLowerCase().replace(/\.$/, "");
const isInitial = (word: string) => /^\p{L}\.?$/u.test(word);

export function isBusinessName(words: string[]): boolean {
  return words.some((w) => BUSINESS_WORDS.has(bare(w)) || /\d/.test(w));
}

// The name TruePeopleSearch matches best: first and last name only.
// "Sarah M Smith" -> "Sarah Smith", "Roy & Mary Smith" -> "Roy Smith",
// "Jason Smith - Realtor" -> "Jason Smith", "Gerry O’Malley III" -> "Gerry O'Malley".
// A first name with only a last initial ("Jane D.") and business names stay as
// they are.
export function lookupName(value: string | null | undefined): string {
  let text = plainApostrophes(clean(value))
    .replace(/\(.*?\)/g, " ")
    .replace(/["“”]\s*[^"“”]+\s*["“”]/g, " ");
  // Everything after a dash, bar, slash or comma is a title or a note.
  text = text.split(/\s+[-–—|/]\s+|\s*[|/,·•]\s*/)[0] ?? "";
  // "née Khan" or "nee Khan": the maiden name and anything after it.
  text = text.replace(/\s+n[ée]e\s+.*$/iu, "");
  text = cleanName(text);
  if (!text) return "";

  const raw = text
    .split(" ")
    .filter((w, i, all) => !(i === 0 && TITLES.has(bare(w)) && all.length > 1))
    .filter((w, i) => !(i > 0 && SUFFIXES.has(bare(w))));
  if (isBusinessName(raw)) return raw.join(" ");

  // Couples: "Roy & Mary Smith" or "Roy and Mary Smith" -> first person.
  let words = raw
    .join(" ")
    .replace(/\s*&\s*/g, " & ")
    .split(" ");
  const join = words.findIndex((w) => w === "&" || w.toLowerCase() === "and");
  if (join > 0) {
    const first = words.slice(0, join);
    const second = words.slice(join + 1);
    words = first.length >= 2 ? first : [...first, ...second.slice(-1)];
  }
  words = words.filter((w) => /\p{L}/u.test(w));
  if (words.length <= 2) return words.join(" ");
  // Keep the shown name when the last word is only an initial.
  if (isInitial(words[words.length - 1])) return words.join(" ");

  let start = words.length - 1;
  while (start > 1 && SURNAME_PARTICLES.has(words[start - 1].toLowerCase())) start -= 1;
  // "J Lee Salmon": the poster goes by the middle name.
  const first = isInitial(words[0]) && !isInitial(words[1]) && start > 1 ? words[1] : words[0];
  return [first, ...words.slice(start)].join(" ");
}

const CITY_STATE = /^[^,]+,\s*[A-Za-z]{2}$/;

function cityState(value: string | null | undefined): string {
  const area = clean(value);
  return CITY_STATE.test(area) ? area.replace(/\s*,\s*/, ", ") : "";
}

function stateOf(value: string | null | undefined): string {
  const area = cityState(value);
  return area ? area.slice(-2).toUpperCase() : "";
}

// Where to search, best source first:
// 1. "Sub Area / Neighborhood" when Nextdoor shows it as "City, ST" (most posts),
// 2. "Poster City", which the database fills from earlier leads in the same
//    neighborhood when the post shows only a neighborhood name,
// 3. only the state of "Account Area", the city set in the JellyJar extension.
//    That city is the poster's own city only about a third of the time, while
//    its state is right almost always, and a wrong city hides the right person.
export function lookupLocation(input: {
  neighborhood?: string | null;
  posterCity?: string | null;
  accountArea?: string | null;
}): string {
  return cityState(input.neighborhood) || cityState(input.posterCity) || stateOf(input.accountArea);
}

// "Jane D." / "Jane D": Nextdoor shows only the last initial, so a people
// search rarely finds the right person.
export function isInitialOnlyName(value: string | null | undefined): boolean {
  return /^\S+\s+\p{L}\.?$/u.test(cleanName(value));
}

export function buildPeopleLookupUrl(input: {
  name?: string | null;
  neighborhood?: string | null;
  posterCity?: string | null;
  accountArea?: string | null;
}): string | null {
  const name = lookupName(input.name);
  if (!name) return null;
  const params = new URLSearchParams({ name });
  const location = lookupLocation(input);
  if (location) params.set("citystatezip", location);
  return `${TPS_RESULTS_URL}?${params.toString().replace(/\+/g, "%20")}`;
}
