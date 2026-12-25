/**
 * Keeping the opening as short as the CS team sends it.
 *
 * The model is asked to name the job briefly, but how much detail the team
 * wants depends on the trade. In 1,701 first replies sent 15-25 Dec 2026, CS
 * kept the detail after "... service for/to/in" in 88% of appliance openings
 * and 87% of garage door ones, where it names the fault. For the trades below
 * they cut it nearly every time: moving 1 kept of 41, junk removal 0 of 11,
 * lights 3 of 21, painting 12 of 69, gutter 14 of 42, drywall 5 of 15.
 * Openings with no detail were almost never lengthened (14 of 968).
 *
 * Only the wording gets shorter. The trimmed detail stays in the lead, and the
 * questions are chosen before this runs, so a room count or story count the
 * customer gave is still never asked again.
 *
 * No database, env or SDK imports.
 */

/** Trades whose opening is the job alone, matched on the opening itself: the
 *  Service field is typed by staff and can name a different job. */
const PLAIN_TRADES =
  /\b(?:moving|movers?|junk removal|paint(?:ing)?|gutters?|drywall|(?:lights?|lighting) installation)\b/i;

/** "<job> service" and the detail that follows it. */
const WITH_DETAIL =
  /^(.*?\bservices?)\s+((?:for|to|in|on|at|of|with|from|because|along|under|around|inside|outside|by|including)\b.*)$/i;

/** Work named by a word stem. Detail naming work the job does not is a second
 *  job, or changes the first one, and stays. */
const WORK: [string, RegExp][] = [
  ["repair", /\b(?:repair|fix|re-?seal|seal|re-?attach|patch|leak|sagging|loose|broken)\w*/i],
  ["install", /\b(?:install|mount|hang|hung|put(?:ting)? up)\w*/i],
  ["replace", /\breplac\w*/i],
  ["clean", /\bclean\w*|\bwash(?:ed|ing)\b(?! machine)/i],
  ["paint", /\b(?:re)?paint\w*|\bstain\w*/i],
  ["remove", /\b(?:remov|tear|demo)\w*/i],
  ["assemble", /\b(?:dis)?assembl\w*/i],
  ["build", /\b(?:build|construct|carpentry|framing)\w*/i],
];
/** Work a job already covers, in the way the team names it. */
const COVERS: Record<string, string[]> = {
  drywall: ["repair", "replace", "install"],
  junk: ["remove", "clean", "repair"],
  moving: ["repair"],
};

/** Detail that says which job it is, not where or how much. The number of
 *  stories stays on gutter jobs: CS usually sends it as written. */
const CHANGES_THE_JOB: [RegExp, RegExp][] = [
  [/\bpaint/i, /\b(?:interior|exterior|inside|outside|indoors?|outdoors?|cabinets?)\b/i],
  [/\bdrywall\b/i, /\bpopcorn\b/i],
  [/\bgutters?\b/i, /\bguards?\b|\b(?:story|storey|stories)\b/i],
];

function namesOtherWork(job: string, detail: string): boolean {
  const covered = new Set(
    Object.entries(COVERS)
      .filter(([trade]) => job.toLowerCase().includes(trade))
      .flatMap(([, work]) => work),
  );
  return WORK.some(
    ([name, pattern]) => pattern.test(detail) && !covered.has(name) && !pattern.test(job),
  );
}

/**
 * The opening without detail the team cuts, or unchanged.
 *
 * `keep` lists words that must survive, such as the brand in the Service field.
 */
export function shortOpening(phrase: string, keep: (shorter: string) => boolean = () => true) {
  let out = phrase;
  const plain = out.replace(/^a local moving service\b/i, "a moving service");
  if (plain !== out && keep(plain)) out = plain;
  const found = WITH_DETAIL.exec(out);
  if (!found) return out;
  const [, job, detail] = found;
  if (!PLAIN_TRADES.test(job)) return out;
  if (/\bservices?\b/i.test(detail)) return out;
  if (CHANGES_THE_JOB.some(([trade, says]) => trade.test(job) && says.test(detail))) return out;
  if (namesOtherWork(job, detail)) return out;
  return keep(job) ? job : out;
}
