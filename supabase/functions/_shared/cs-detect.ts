/**
 * Deterministic reading of a lead: which objects the post is about, which
 * action is wanted, and which facts the customer has already supplied.
 *
 * Every pattern here comes from the generated catalogue, which is produced by
 * scripts/build-ask-catalogue.py from the delivered-lead export, except
 * EXTRA_FACTS below: phrasings found in real leads that the catalogue missed,
 * which made drafts ask for something the customer had already said.
 *
 * No database, env or SDK imports - shared by the app, the Edge Function and
 * the tests.
 */
import { CS_ASK_CATALOGUE } from "./cs-ask-catalogue.generated.ts";
import type { AskIntent } from "./cs-ask-catalogue-types.ts";

const compile = (source: string, flags = "i") => new RegExp(source, flags);

const OBJECT_MATCHERS = CS_ASK_CATALOGUE.objectPatterns.map(([name, source]) => ({
  name,
  test: compile(source),
  strip: compile(source, "gi"),
}));
const ACTION_MATCHERS = CS_ASK_CATALOGUE.actionPatterns.map(([name, source]) => ({
  name,
  test: compile(source),
}));
const FACT_MATCHERS = Object.entries(CS_ASK_CATALOGUE.factPatterns).map(([name, source]) => ({
  name,
  test: compile(source),
  all: compile(source, "gi"),
}));
const PHOTO_NEGATION = compile(CS_ASK_CATALOGUE.photoNegation);

/**
 * Facts the generated patterns miss, from 15 days of delivered drafts
 * (Nov 2026): 68 asked "do you already have the lights" of customers who had
 * said so, 74 asked "what issue are you facing" after the issue was described.
 * Each adds to the catalogue's pattern; none can unset a fact.
 */
const EXTRA_FACTS: Partial<Record<AskIntent, RegExp>> = {
  OWNERSHIP:
    // "Do you provide the lights or do we?" settles it too: they have none.
    /\b(?:do|will|can|would) you (?:provide|supply|bring|include) (?:the )?(?:lights?|materials?|parts?|springs?)\b|\bdo (?:we|i) (?:need to )?(?:buy|purchase|get|provide) (?:the )?(?:lights?|materials?|parts?)\b|\b(?:our|my) own (?:\w+ )?(?:lights?|springs?|fans?|tvs?|mounts?|parts?|materials?|fixtures?|faucets?|toilets?)\b|\b(?:i|we)(?:'ve| have) (?:got |bought |purchased )?(?:the|all the|a|my|our) (?:\w+ )?(?:lights?|springs?|fans?|tv mount|mount|parts?|materials?|fixtures?|faucet|toilet|kit)\b/i,
  PROBLEM:
    /\b(?:isn'?t|is not|aren'?t|are not|not|stopped|quit)\s+(?:cooling|heating|freezing|spinning|draining|working|closing|opening|starting|igniting|turning on|making ice|getting hot|getting cold)\b|\b(?:doesn'?t|does not|don'?t|won'?t|will not|can'?t)\s+(?:move|open|close|work|cool|heat|spin|drain|start|turn on|lock|latch|flush)\b|\b(?:shak(?:es|ing)|grinding|squeak\w*|rattl\w*|noisy|loud noise|popped off|came off|fell off|off (?:the )?track|error code|\w+ code\b(?= ?(?:on|error|showing))|tripp(?:ing|ed)|sparking|flooding|overflow\w*|dripping|broke(?: off)?|flashing|beeping|keeps? (?:leaking|going out|coming out|running|shutting off|turning off|tripping|beeping|flashing))\b|\b(?:went|gone) out\b|\bstop(?:s|ped)? (?:working|cooling|heating|spinning|draining)\b|\bno longer (?!needs?\b|wants?\b|have\b|has\b|lives?\b|interested\b)\w+|\bnois(?:e|es)\b|\b(?:humming|screech\w*|knock(?:s|ing))\b|\b(?:out of|off) balance\b|\b(?:shows?|showing|getting|throwing) (?:an? )?(?:\w+ )?code\b|\bblowing (?:only )?cold\b|\bshut(?:s|ting)? (?:off|down)\b|\bnot (?:rinsing|tumbling|turning|cold|drying|filling)\b|\b(?:out of|no|lost) power\b|\b(?:just|has|have) died\b/i,
  STORIES:
    /\b(?:1|one|single)[- ]?(?:story|storey|stories)\b|\b(?:single|one|1|two|2)[- ]?(?:level|floor) (?:house|home)\b|\branch(?:[- ]style)? (?:house|home)\b|\bbungalow\b/i,
};

/** Moving within one property, or loading into the customer's own van, is not
 *  a pickup-and-delivery route and must never produce a drop-off question. */
const SAME_SITE =
  /\b(?:backyard|back yard|same (?:property|house|building|address)|within (?:my|the) (?:house|home|property)|into (?:a|my|the|his|her|their) (?:moving )?van|\d+ feet)\b/i;

export type Detection = {
  /** Objects in taxonomy order; the first is the primary unless the model
   *  retargets it. Spans are masked as they match, so "garage door" never
   *  also reports "door". */
  objects: string[];
  action: string | null;
  /** Facts the customer has already supplied, keyed as in the catalogue. */
  facts: Record<string, boolean>;
  sameSite: boolean;
};

/** Zero-width characters some posts carry inside words ("dishwas\u2060her"),
 *  which hid the item from every check. */
export const stripInvisible = (value: string) =>
  value.replace(/\u00ad|\u200b|\u200c|\u200d|\u2060|\ufeff/g, "");

export function normalizeSource(value: string): string {
  return stripInvisible(value).replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim().toLowerCase();
}

/** True when a brand name sits directly against this object, so an LG fridge
 *  in a post about a fridge AND a stove never marks the stove's brand known.
 *
 *  Matched against the object's whole pattern, not its customer-facing label:
 *  "Whirlpool freezer" has to count as a known refrigerator brand even though
 *  the label the team writes is "refrigerator". */
export function brandKnownFor(object: string | null, sources: string): boolean {
  if (!object) return false;
  const pattern = CS_ASK_CATALOGUE.objectPatterns.find(([name]) => name === object)?.[1];
  if (!pattern) return false;
  const brands = CS_ASK_CATALOGUE.factPatterns["BRAND/MODEL"];
  // Up to three words may sit between the brand and the object ("LG French
  // door refrigerator"), but never a conjunction, which would mean the brand
  // belongs to the other appliance in the list.
  const gap = "(?:(?!and\\b|or\\b)[a-z0-9-]+\\s+){0,3}";
  // The object-first direction is built from the plain nouns rather than the
  // pattern, because the pattern's own word boundaries reject the plural:
  // \bfridge\b cannot match "fixes fridges lg model".
  const nouns = (CS_ASK_CATALOGUE.objectNouns[object] ?? [])
    .map((noun) => noun.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/s$/, ""))
    .join("|");
  // Either order ties the brand to that appliance. A conjunction still breaks
  // the link, since it means a second appliance has started.
  return (
    new RegExp(`(?:${brands})\\s+${gap}(?:${pattern})`, "i").test(sources) ||
    (Boolean(nouns) && new RegExp(`\\b(?:${nouns})s?\\s+${gap}(?:${brands})\\b`, "i").test(sources))
  );
}

export function detect(sources: string[]): Detection {
  const text = normalizeSource(sources.filter(Boolean).join("\n"));
  let masked = text;
  const objects: string[] = [];
  for (const matcher of OBJECT_MATCHERS) {
    if (matcher.test.test(masked)) {
      objects.push(matcher.name);
      masked = masked.replace(matcher.strip, " \u0000 ");
    }
  }
  // Actions are read from the masked text so an appliance can't supply its own
  // verb: "washing machine" must not read as a cleaning job. Some objects are
  // themselves verb-derived though - furniture_move matches "move" - so when
  // masking has swallowed the only verb, retry on the original text. `clean` is
  // excluded from that retry because it is the one action a known object name
  // ("washing machine") can still spell out.
  const action =
    ACTION_MATCHERS.find((matcher) => matcher.test.test(masked))?.name ??
    ACTION_MATCHERS.find((matcher) => matcher.name !== "clean" && matcher.test.test(text))?.name ??
    null;
  const facts: Record<string, boolean> = {};
  for (const matcher of FACT_MATCHERS) {
    if (matcher.name === "PHOTO") {
      facts[matcher.name] = [...text.matchAll(matcher.all)].some((match) => {
        const start = match.index ?? 0;
        // "no photos attached" and "I have not sent pictures" are not photos.
        return !PHOTO_NEGATION.test(text.slice(Math.max(0, start - 45), start));
      });
    } else {
      facts[matcher.name] = matcher.test.test(text);
    }
  }
  for (const [name, pattern] of Object.entries(EXTRA_FACTS))
    if (!facts[name] && pattern.test(text)) facts[name] = true;
  return { objects, action, facts, sameSite: SAME_SITE.test(text) };
}

/** Facts the delivered data does NOT suppress (measured ~1.0x or inverted), so
 *  the runtime has to suppress them in code rather than inherit the habit. */
export const HARD_GUARDS = new Set<AskIntent>(CS_ASK_CATALOGUE.meta.hardGuards);

/**
 * Whether an ask is already answered and must be dropped.
 *
 * The rule is the same for every intent - a supplied fact is never re-asked -
 * regardless of what the delivered data did. HARD_GUARDS records which facts
 * the data would NOT have suppressed, so a test can assert the override is
 * deliberate rather than accidental.
 */
export function isAnswered(
  intent: AskIntent,
  detection: Detection,
  targetObject: string | null,
  sources: string,
): boolean {
  // The catalogue's SCOPE wording is "what exactly needs to be done". Once
  // both the job action and its object are explicit, that broad ask is answered.
  if (intent === "SCOPE") return detection.action !== null && detection.objects.length > 0;
  // Routine maintenance is not evidence of a fault to describe.
  if (intent === "PROBLEM" && detection.action === "maintain") return true;
  if (intent === "BRAND/MODEL") {
    // Scoping a brand to its object exists to stop an LG fridge marking an
    // adjacent stove's brand known. With no object identified there is no
    // second appliance to confuse it with, so a brand the customer stated is
    // simply known - otherwise "fix my GE front load wash machine", whose
    // phrasing matches no object pattern, was still asked for its brand.
    if (!targetObject) return detection.facts[intent] === true;
    // Adjacency is only needed to tell two appliances apart. Posts rarely put
    // the brand next to the thing - "look at a dryer. Making a noise.
    // Whirlpool." - so when the post is about ONE object, a brand anywhere in
    // it belongs to that object.
    if (detection.objects.length <= 1) return detection.facts[intent] === true;
    return brandKnownFor(targetObject, sources);
  }
  return detection.facts[intent] === true;
}
