// Cleans the poster name and neighborhood that JellyJar sends, before they are
// saved. Only tidies what the extension already captured; nothing new is read.
//
// - Some search cards glue the place, the time and the post onto the name:
//   "R R A C. Louisville, KY · 12 hr ago Ive been…" -> "R R A C.".
// - Paid ads show "Sponsored by …" where the neighborhood goes. That is not a
//   place, so it is moved to its own "Sponsored By" field.

const TIME_AGO =
  /\s+(?:\d+\s*(?:s|sec|secs|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks|mo|mos|month|months|y|yr|yrs|year|years)\s+ago|just now|yesterday)\b.*$/i;
const TRAILING_PLACE = /\s+[A-Z][a-z][A-Za-z.'’-]*(?:\s+[A-Z][a-z][A-Za-z.'’-]*){0,3},\s*[A-Z]{2}$/;

/** The poster's name without anything the card glued onto it. */
export function cleanCapturedName(value: string | null | undefined): string {
  const original = (value ?? "").replace(/\s+/g, " ").trim();
  let name = original.split(/\s*[·•]\s*/)[0] ?? "";
  name = name.replace(TIME_AGO, "").trim();
  // A place is stripped only from a name that had other text glued on, so a
  // real "Jane Smith, MD" stays as it is.
  if (name !== original) {
    const withoutPlace = name.replace(TRAILING_PLACE, "").trim();
    if (withoutPlace) name = withoutPlace;
  }
  return name || original;
}

/** Who sponsored the post, when the neighborhood is really an ad label. */
export function sponsorOf(neighborhood: string | null | undefined): string | null {
  const m = (neighborhood ?? "").trim().match(/^sponsored(?:\s+by)?\b\s*:?\s*(.*)$/i);
  if (!m) return null;
  return m[1].trim() || "Unknown";
}

/** Name, neighborhood and sponsor fields to save for one capture. */
export function cleanCapture(input: {
  name: string | null | undefined;
  neighborhood: string | null | undefined;
}): Record<string, string> {
  const rawName = (input.name ?? "").replace(/\s+/g, " ").trim();
  const name = cleanCapturedName(rawName);
  const sponsor = sponsorOf(input.neighborhood);
  return {
    "Account Name": name,
    "Sub Area / Neighborhood": sponsor ? "" : (input.neighborhood ?? ""),
    ...(sponsor ? { "Sponsored By": sponsor } : {}),
    ...(name !== rawName ? { "Account Name (as captured)": rawName.slice(0, 300) } : {}),
  };
}
