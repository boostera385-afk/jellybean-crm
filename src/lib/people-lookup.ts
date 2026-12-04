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

// "Account Area" is "City, ST" for almost every row; keep it only in that shape
// so a stray neighborhood label never ends up in the location box.
function cityState(value: string | null | undefined): string {
  const area = clean(value);
  return /^[^,]+,\s*[A-Za-z]{2}$/.test(area) ? area.replace(/,\s*/, ", ") : "";
}

export function buildPeopleLookupUrl(input: {
  name?: string | null;
  accountArea?: string | null;
}): string | null {
  const name = cleanName(input.name);
  if (!name) return null;
  const params = new URLSearchParams({ name });
  const location = cityState(input.accountArea);
  if (location) params.set("citystatezip", location);
  return `${TPS_RESULTS_URL}?${params.toString().replace(/\+/g, "%20")}`;
}
