/**
 * Question pairs the CS team set by hand, from AI drafts they corrected
 * (Nov 2026, "Composing in CS pipeline").
 *
 * The catalogue measures what the team sent most often. These rules record
 * what the team says it SHOULD send for jobs where drafts kept going wrong:
 * a job-specific detail was swapped for "share your complete address" or
 * "your availability", a vague "share some pictures" was sent, or the second
 * question was dropped. When a rule matches, its pair is sent as written and
 * the model's question fitting is skipped, because the fitting step is where
 * most of those swaps happened.
 *
 * A fact the customer already gave is still never asked again: an answered
 * ask is dropped and the slot is filled from the catalogue's remaining asks.
 *
 * Keep each rule narrow and add the corrected message it came from, so a
 * future change can be checked against the team's own wording.
 *
 * Tuned on 15 Dec 2026 from 2,038 drafts CS fixed between 18 Nov and 15 Dec
 * (cs_compose_corrections). Where CS kept sending something other than the
 * November pair, the rule follows what CS sent, and the comment gives the
 * count. Each change was checked on a held-out quarter of the leads (split by
 * lead) before it was made: see docs/composer-improvement-model-for-ai.md.
 *
 * No database, env or SDK imports.
 */
import type { AskIntent } from "./cs-ask-catalogue-types.ts";
import { labelFor, type SelectedAsk } from "./cs-ask-policy.ts";
import { APPLIANCE_OBJECTS } from "./cs-context-grounding.ts";
import { isAnswered, type Detection } from "./cs-detect.ts";

type RuleContext = {
  object: string | null;
  action: string | null;
  service: string;
  sources: string;
  /** The opening as composed: "a moving service to load a fridge". */
  serviceContext: string;
  detection: Detection;
  /** The catalogue's asks for this lead, already free of answered facts. */
  options: SelectedAsk[];
};

type RuleAsk = { intent: AskIntent; phrase: string };

export type TeamRule = {
  id: string;
  /** The asks for this lead, or null when the rule does not apply. */
  match: (ctx: RuleContext) => RuleAsk[] | null;
  /** The opening has to name this, or the questions would point at nothing. */
  openingMustName?: RegExp;
  /** Asked, in order, in place of a rule ask the customer already answered,
   *  so the reply still asks two things ("We have lights" -> stories). */
  spare?: RuleAsk[];
  /** What the review step may not lose from this pair. From 15 to 30 Dec 2026
   *  CS put these questions back almost every time the reviewer swapped them
   *  (gutters 15 of 16, unnamed appliance 15 of 17). Other swaps stay allowed:
   *  the reviewer catches facts the detector missed. */
  reviewKeeps?: ReviewKeeps;
};

/** True when the reviewer's questions still ask what the team needs. */
export type ReviewKeeps = (reviewed: SelectedAsk[], before: SelectedAsk[]) => boolean;

/** The question may be reworded, not replaced: one of these stays if it was asked. */
const keepsOneOf =
  (...intents: AskIntent[]): ReviewKeeps =>
  (reviewed, before) => {
    const asked = (list: SelectedAsk[]) => list.some((ask) => intents.includes(ask.intent));
    return !asked(before) || asked(reviewed);
  };

/** "the brand name of the dish machine", not "of the appliance". */
const NAMES_APPLIANCE = /\b(?:with|of) (?:your|the) (?!(?:\w+ )?appliances?\b)\w+/i;

const APPLIANCES = APPLIANCE_OBJECTS;

/** A part the customer names says what the job is, so CS does not ask for the
 *  issue: "change the fuse on my microwave", "fix a garage door sensor". */
const NAMED_PART =
  /\b(?:arm|belt|board|burners?|cables?|chain|element|fuse|gasket|handle|hinges?|hoses?|ice ?makers?|igniter|latch|motor|openers?|panels?|pump|rollers?|seal|sensors?|springs?|switch|thermostat|valve)\b/i;

/** The post gives neither a fault nor a part: "need my dryer repaired". */
const issueUnknown = (ctx: RuleContext) =>
  !isAnswered("PROBLEM", ctx.detection, ctx.object, ctx.sources) && !NAMED_PART.test(ctx.sources);
const isRepair = (action: string | null) => action === null || action === "repair";

/** "{object}" in the customer's own word for it: their rug stays a rug. */
const named = (phrase: string, ctx: RuleContext) =>
  phrase.replace(/\{object\}/g, labelFor(ctx.object, ctx.sources, false));

const HANGING =
  /\b(?:hang|hanging|hung|mount|mounting)\b[^.!?\n]*?\b(picture|painting|artwork|mirror|frame|canvas)(s?)\b/i;

export const TEAM_RULES: TeamRule[] = [
  {
    // "...a handyman service for furniture assembly. Could you kindly share
    // pictures of the items that need to be assembled and your complete
    // address" (Dec 2026: drafts for assembly asked for pickup and drop off
    // addresses, because "furniture" also reads as a move.) Checked before
    // moving: when the opening is about assembling, that is the job, even if
    // the post also mentions moving an item.
    id: "furniture_assembly",
    match: ({ detection, serviceContext }) =>
      detection.objects.includes("furniture_assembly") &&
      /\b(?:assembl\w*|put together)\b/i.test(serviceContext)
        ? [
            { intent: "PHOTO", phrase: "share pictures of the items that need to be assembled" },
            { intent: "ADDRESS", phrase: "share your complete address" },
          ]
        : null,
  },
  {
    // "...a moving service. Could you kindly share pictures of the items that
    // need to be moved and the complete pickup and drop off addresses"
    id: "moving",
    // Checked first: on a move the item is only what is carried, so "movers
    // to load a fridge" is a moving job, not a fridge repair. "Moving" is
    // read from the Service field and the opening only: in a post it can
    // describe a fault ("the door is not moving").
    match: ({ object, action, service, sources, serviceContext, detection }) =>
      object === "furniture_move" ||
      action === "move" ||
      /\b(?:moving|movers?|move|relocat\w*|transport\w*)\b/i.test(`${service} ${serviceContext}`) ||
      /\b(?:movers?|transport\w*)\b/i.test(sources)
        ? [
            { intent: "PHOTO", phrase: "share pictures of the items that need to be moved" },
            detection.sameSite
              ? { intent: "ADDRESS", phrase: "share your complete address" }
              : { intent: "ADDRESS", phrase: "share the complete pickup and drop off addresses" },
          ]
        : null,
    // "a picture of the refrigerator" mostly went back to "the moving item".
    reviewKeeps: (reviewed) =>
      !reviewed.some((ask) => /\bdrop ?off\b/i.test(ask.fragment)) ||
      reviewed.some((ask) => ask.intent === "PHOTO" && /\bitems?\b/i.test(ask.fragment)),
  },
  {
    // "...an ac unit and popcorn ceiling repair service. Could you kindly share
    // a picture of the popcorn ceiling that needs to be repaired and let me
    // know the ceiling height"
    id: "popcorn_ceiling",
    openingMustName: /\bpopcorn ceiling/i,
    match: ({ sources }) =>
      /\bpopcorn ceiling/i.test(sources)
        ? [
            {
              intent: "PHOTO",
              phrase: "share a picture of the popcorn ceiling that needs to be repaired",
            },
            { intent: "SIZE", phrase: "let me know the ceiling height" },
          ]
        : null,
  },
  {
    // "...a handyman service to hang a large picture. Could you kindly share
    // pictures of the area where the picture needs to be hung and let me know
    // the size of the picture"
    id: "hang_picture",
    match: ({ sources }) => {
      const found = HANGING.exec(sources);
      if (!found) return null;
      const noun = found[1].toLowerCase();
      return [
        {
          intent: "PHOTO",
          phrase: `share pictures of the area where the ${noun} needs to be hung`,
        },
        { intent: "SIZE", phrase: `let me know the size of the ${noun}` },
      ];
    },
  },
  {
    // "...a siding repair service. Could you kindly share a picture of the
    // siding area that needs to be repaired and let me know your availability"
    id: "siding_repair",
    openingMustName: /\bsiding\b/i,
    match: ({ sources, action, object }) =>
      !object && /\bsiding\b/i.test(sources) && isRepair(action)
        ? [
            {
              intent: "PHOTO",
              phrase: "share a picture of the siding area that needs to be repaired",
            },
            { intent: "AVAILABILITY", phrase: "let me know your availability" },
          ]
        : null,
  },
  {
    // "...a drywall repair service. Could you kindly share a picture of the
    // drywall that needs to be repaired and your complete address"
    // Nov 2026 asked the size in sq ft. From 18 Nov to 15 Dec CS replaced it
    // with the address on 85 of 96 drafts; in the last two weeks 88% of
    // drywall replies asked the address.
    id: "drywall_repair",
    match: ({ object, action }) =>
      object === "drywall" && isRepair(action)
        ? [
            { intent: "PHOTO", phrase: "share a picture of the drywall that needs to be repaired" },
            { intent: "ADDRESS", phrase: "share your complete address" },
          ]
        : null,
    spare: [{ intent: "SIZE", phrase: "share the size of the drywall area in sq ft" }],
  },
  {
    // "...a dryer repair service. Could you kindly let me know the brand name
    // of the dryer and share your complete address"
    // Nov 2026 asked the issue and the brand. From 18 Nov to 15 Dec CS changed
    // that pair to the brand and the address 48 times (kept it 40), and when
    // the post already gave the brand CS asked availability and address 63
    // times to 16 for the issue. The issue is usually in the post already.
    // When it is not (15-25 Dec 2026, no fault or part in the post), CS asked
    // the issue and the brand, or the issue and the address once the brand is
    // known.
    id: "appliance_repair",
    match: (ctx) =>
      ctx.object && APPLIANCES.has(ctx.object) && isRepair(ctx.action)
        ? [
            ...(issueUnknown(ctx)
              ? [
                  {
                    intent: "PROBLEM" as const,
                    phrase: named("let me know what issue you are facing with your {object}", ctx),
                  },
                ]
              : []),
            {
              intent: "BRAND/MODEL",
              phrase: named("let me know the brand name of the {object}", ctx),
            },
            { intent: "ADDRESS", phrase: "share your complete address" },
          ]
        : null,
    // Brand already given: "let me know your availability and share your
    // complete address".
    spare: [{ intent: "AVAILABILITY", phrase: "let me know your availability" }],
  },
  {
    // "...an appliance repair service. Could you kindly let me know which
    // appliance you want to repair and share your complete address"
    id: "appliance_unknown",
    match: ({ object, detection, service, sources, action }) =>
      !object &&
      !detection.objects.some((o) => APPLIANCES.has(o)) &&
      isRepair(action) &&
      /\bappli(?:ance|ence)s?\b/i.test(`${service} ${sources}`)
        ? [
            { intent: "SCOPE", phrase: "let me know which appliance you want to repair" },
            { intent: "ADDRESS", phrase: "share your complete address" },
          ]
        : null,
    // Until an appliance is named, its issue or brand is not the question yet.
    reviewKeeps: (reviewed) =>
      reviewed.some((ask) => NAMES_APPLIANCE.test(ask.fragment)) ||
      (reviewed.some((ask) => /\b(?:which|what) appliance\b/i.test(ask.fragment)) &&
        reviewed.some((ask) => ask.intent === "ADDRESS")),
  },
  {
    // "...a dryer vent cleaning service. Could you kindly let me know your
    // availability and share your complete address"
    id: "dryer_vent_clean",
    match: ({ object, action }) =>
      object === "dryer_vent" && (action === "clean" || action === null)
        ? [
            { intent: "AVAILABILITY", phrase: "let me know your availability" },
            { intent: "ADDRESS", phrase: "share your complete address" },
          ]
        : null,
  },
  {
    // "...a carpet cleaning service. Could you kindly share a picture of the
    // carpet area and let me know the size" (rugs the same)
    id: "carpet_clean",
    match: (ctx) =>
      ctx.object === "carpet" && (ctx.action === "clean" || ctx.action === null)
        ? [
            { intent: "PHOTO", phrase: named("share a picture of the {object} area", ctx) },
            { intent: "SIZE", phrase: "let me know the size" },
          ]
        : null,
  },
  {
    // "...a window cleaning service. Could you kindly let me know how many
    // windows need to be cleaned and share a picture of the windows"
    id: "window_clean",
    match: ({ object, action }) =>
      object === "window" && action === "clean"
        ? [
            { intent: "QUANTITY", phrase: "let me know how many windows need to be cleaned" },
            { intent: "PHOTO", phrase: "share pictures of the windows" },
          ]
        : null,
  },
  {
    // "...an electrician to replace a ceiling fan with a new fixture. Could you
    // kindly let me know if you already have the replacement fan and share a
    // picture of the area where the fan needs to be installed"
    id: "ceiling_fan_install",
    match: ({ object, action }) =>
      object === "ceiling_fan" && (action === "install" || action === "replace")
        ? [
            { intent: "OWNERSHIP", phrase: "let me know if you already have the replacement fan" },
            {
              intent: "PHOTO",
              phrase: "share a picture of the area where the fan needs to be installed",
            },
          ]
        : null,
  },
  {
    // "...a holiday light installation service. Could you kindly share a picture
    // of where you want to install the Christmas lights and let me know if you
    // already have the lights" (permanent and Govee lights the same)
    id: "lights_install",
    // "We have lights" or pictures already attached: ask when they would like
    // it done, then the address. Nov 2026 asked the stories here; from 18 Nov
    // to 15 Dec CS replaced the stories with "let me know when you would like
    // to get it done" on 101 of 106 such drafts.
    spare: [
      { intent: "AVAILABILITY", phrase: "let me know when you would like to get it done" },
      { intent: "ADDRESS", phrase: "share your complete address" },
    ],
    match: ({ object, action }) =>
      (object === "christmas_lights" || (object === "light_fixture" && action === "install")) &&
      (action === "install" || action === null)
        ? [
            { intent: "PHOTO", phrase: "share a picture of where you want to install the lights" },
            { intent: "OWNERSHIP", phrase: "let me know if you already have the lights" },
          ]
        : null,
  },
  {
    // Cabinet painting is priced by the number of cabinets, not their size
    // ("let me know the size of the cabinets" read oddly to the team).
    id: "cabinet_paint",
    match: ({ object, sources }) =>
      object === "cabinet" && /\bpaint\w*/i.test(sources)
        ? [
            { intent: "PHOTO", phrase: "share a picture of the cabinets" },
            { intent: "QUANTITY", phrase: "let me know how many cabinets need to be painted" },
          ]
        : null,
    spare: [{ intent: "ADDRESS", phrase: "share your complete address" }],
  },
  {
    // "...a garage door repair service. Could you kindly let me know your
    // availability and share your complete address"
    // Nov 2026 asked the issue and the address, for repairs only. From 18 Nov
    // to 15 Dec CS sent availability and address on 94 garage door drafts and
    // the issue and address on 34, and replaced nearly every picture request. When
    // the catalogue asks about a replacement part ("let me know if you already
    // have the replacement spring"), CS kept that and asked the address.
    // From 15 to 25 Dec CS replaced availability with the issue when a repair
    // post named no fault or part ("need garage door repair").
    id: "garage_door",
    match: (ctx) => {
      const { object, action, options } = ctx;
      if (object !== "garage_door") return null;
      if (isRepair(action) && issueUnknown(ctx))
        return [
          {
            intent: "PROBLEM",
            phrase: "let me know what issue you are facing with your garage door",
          },
          { intent: "ADDRESS", phrase: "share your complete address" },
        ];
      const part = options.find((ask) => ask.intent === "OWNERSHIP");
      return [
        part && (action === "replace" || action === "install")
          ? { intent: "OWNERSHIP", phrase: part.fragment }
          : { intent: "AVAILABILITY", phrase: "let me know your availability" },
        { intent: "ADDRESS", phrase: "share your complete address" },
      ];
    },
  },
  {
    // "...a gutter cleaning service for a double story house. Could you kindly
    // share the size of the house and your complete address"
    id: "gutter_clean",
    // Single or double story first: in Nov 2026 it drew replies from 34% of
    // customers, the size of the house from 6%. Size only once the post
    // already says how many stories ("...a double story house").
    match: ({ object, action, detection, sources }) =>
      object === "gutter" && action === "clean"
        ? [
            isAnswered("STORIES", detection, object, sources)
              ? { intent: "SIZE", phrase: "share the size of the house" }
              : {
                  intent: "STORIES",
                  phrase: "let me know if your house is single or double story",
                },
            { intent: "ADDRESS", phrase: "share your complete address" },
          ]
        : null,
    reviewKeeps: keepsOneOf("STORIES", "SIZE"),
  },
];

/** Asks that only ever close a message. */
const CLOSERS = new Set<AskIntent>(["ADDRESS", "AVAILABILITY"]);

/**
 * The team's pair for this lead, or null to keep the catalogue's choice.
 *
 * `fallback` is the catalogue's remaining asks for the lead (already free of
 * answered facts), used to fill a slot whose rule ask the customer answered.
 */
export function teamCorrection(
  detection: Detection,
  service: string | null | undefined,
  targetObject: string | null,
  sources: string,
  serviceContext: string,
  fallback: SelectedAsk[],
): {
  id: string;
  asks: SelectedAsk[];
  openingMustName?: RegExp;
  reviewKeeps?: ReviewKeeps;
} | null {
  const ctx: RuleContext = {
    object: targetObject,
    action: detection.action,
    service: service ?? "",
    sources,
    serviceContext,
    detection,
    options: fallback,
  };
  for (const rule of TEAM_RULES) {
    const asks = rule.match(ctx);
    if (!asks) continue;
    if (rule.openingMustName && !rule.openingMustName.test(serviceContext)) continue;
    const open = (ask: RuleAsk) => !isAnswered(ask.intent, detection, targetObject, sources);
    const kept: SelectedAsk[] = [...asks.filter(open), ...(rule.spare ?? []).filter(open)]
      .filter((ask, i, all) => all.findIndex((other) => other.intent === ask.intent) === i)
      .slice(0, 2)
      .map((ask) => ({ intent: ask.intent, object: targetObject, fragment: ask.phrase }));
    if (!kept.length) continue;
    if (kept.length < 2) {
      const extra = fallback.find(
        (ask) =>
          ask.intent !== kept[0].intent &&
          !(
            [ask.intent, kept[0].intent].includes("SCOPE") &&
            [ask.intent, kept[0].intent].includes("PROBLEM")
          ),
      );
      if (extra) kept.push(extra);
    }
    // Closers go last, and the address goes very last: "let me know your
    // availability and share your complete address".
    if (
      kept.length === 2 &&
      ((CLOSERS.has(kept[0].intent) && !CLOSERS.has(kept[1].intent)) ||
        (kept[0].intent === "ADDRESS" && kept[1].intent === "AVAILABILITY"))
    )
      kept.reverse();
    return {
      id: rule.id,
      asks: kept,
      openingMustName: rule.openingMustName,
      reviewKeeps: rule.reviewKeeps,
    };
  }
  return null;
}
