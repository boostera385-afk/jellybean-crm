// Builds a prefilled TruePeopleSearch results link for a raw lead, so the
// maturing operator opens the search in one click instead of retyping the
// name and city. The operator still reviews the results and picks the number;
// nothing here fetches or scrapes the site.

const TPS_RESULTS_URL = "https://www.truepeoplesearch.com/results";

function clean(value: string | null | undefined): string {
  return (value || "").replace(/\s+/g, " ").trim();
}

// Nextdoor names often carry badges or punctuation ("Jane D. ·", "Bob (he/him)").
function cleanName(value: string | null | undefined): string {
  return clean(
    clean(value)
      .replace(/\(.*?\)/g, " ")
      .replace(/[^\p{L}\p{N}\s'.-]/gu, " "),
  );
}

const CITY_STATE = /^[^,]+,\s*[A-Za-z]{2}$/;

function cityState(value: string | null | undefined): string {
  const area = clean(value);
  return CITY_STATE.test(area) ? area.replace(/\s*,\s*/, ", ") : "";
}

// The poster's own city, best source first:
// 1. "Sub Area / Neighborhood" when Nextdoor shows it as "City, ST" (most posts),
// 2. "Poster City", which the database fills from earlier leads in the same
//    neighborhood when the post shows only a neighborhood name,
// 3. "Account Area", the city set in the JellyJar extension (the scraping
//    account's city, which can differ from the poster's).
export function posterCityState(input: {
  neighborhood?: string | null;
  posterCity?: string | null;
  accountArea?: string | null;
}): string {
  return (
    cityState(input.neighborhood) || cityState(input.posterCity) || cityState(input.accountArea)
  );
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
  const name = cleanName(input.name);
  if (!name) return null;
  const params = new URLSearchParams({ name });
  const location = posterCityState(input);
  if (location) params.set("citystatezip", location);
  return `${TPS_RESULTS_URL}?${params.toString().replace(/\+/g, "%20")}`;
}
