// Picks the poster's own phone number out of a Nextdoor post, or nothing.
//
// Many posts that mention a number are service providers advertising
// themselves ("Free estimates, call 555…", "Painting LLC"), or a neighbor
// passing on a contractor's number. Filling those in would send CS to the
// wrong person, so a number is only used when the post reads like a
// customer's own request and asks to be contacted, and nothing in it reads
// like an advert or a referral. When unsure, nothing is filled in.

const PHONE_RE = /(?<!\d)(?:\+?1[-.\s]?)?\(?([2-9]\d{2})\)?[-.\s]?(\d{3})[-.\s]?(\d{4})(?!\d)/g;

// Signs the number belongs to a business or a third party.
const PROVIDER_SIGNS = [
  /\b(llc|l\.l\.c|inc|corp|co\.)\b/i,
  /\b(licensed|insured|bonded|certified|guaranteed?)\b/i,
  /\bfree (estimate|quote|consultation|inspection)s?\b/i,
  /\b(give|gave) (us|him|her|them) a (call|text|ring)\b/i,
  /\b(call|text|contact|message|dm|reach|email) (us|him|her|them)\b/i,
  /\b(his|her|their) (number|cell|phone)\b/i,
  /\b(our|my) (team|company|business|crew|services|work|rates|prices)\b/i,
  /\bwe (offer|do|provide|specialize|are|have|can|will|serve|handle)\b/i,
  /\b(i|we) (offer|provide|specialize)\b/i,
  /\b(highly )?recommend(ed|ation)?\b/i,
  /\b(hiring|apply|new job|job opening|positions?)\b/i,
  /\b(years? (of )?experience|experienced (and|&)|family[- ]owned|owner[- ]operated)\b/i,
  /\b(\d\s*-?\s*star|star rated|top quality|satisfaction|best (price|rates|service))\b/i,
  /\b(affordable|reasonable|competitive|flexible|low|great) (price|prices|rates|pricing)\b/i,
  /\b(all types of|no job too (big|small)|book (now|today)|call today|serving|now (booking|available)|available (for|now|7|24))\b/i,
  /\b(services? (include|offered|available)|we're|i'm available|available to help)\b/i,
  /@|www\.|\.com\b|https?:\/\//i,
  // Offers speak to the reader: "Do you need…?", "If you're looking for…".
  /\b(do you need|are you (looking|in need)|if you (need|are looking|'re looking|are in need|want)|need help with your)\b/i,
  /\byour (home|house|yard|lawn|garden|gutters|garage|kitchen|bathroom|roof|car|junk|project|next|holiday|property|business)\b/i,
  /\b(offering|offer) (my|our)\b|\bmy (\w+ )?services\b/i,
  /\b(has your back|(i'?m|im|i am) your (guy|girl|man|person|go-to)|we work|wanted for|if (somebody|someone|anyone) (is|needs|wants))\b/i,
  /\bneed (some|a|an|any)\b[^.?!]{0,60}\?/i,
  /\b(anyone|anybody|somebody|someone) (in need|need|needs|needing|looking for|who needs?)\b|\bwho needs?\b/i,
  /\b(give me a (call|text|ring)|if you have (a|any)|great (quote|price|deal)|extra \w*\s?(work|jobs?)|subcontractors?)\b/i,
  /\b((i'?m|im|i am) (available|ready)|no title|(junk|unwanted|abandoned) (cars|vehicles))\b/i,
  // "Looking for handyman services? … projects welcome! Reliable, friendly…"
  /\blooking for [^.?!]{0,90}\?/i,
  // "Call or text Black Pearl Landscaping", "R Drain Plumbing Services".
  /\b[A-Z][\w&'.-]*\s+(Landscaping|Plumbing|Roofing|Painting|Cleaning|Removal|Services|Solutions|Construction|Contracting|Enterprises|Company|Movers|Handyman|Pros)\b/,
  /\b(you can (trust|count on|rely on)|master (plumber|electrician)|specialists?|all (of )?your \w*\s?needs|(take|taking) on (more|new) (work|jobs|clients|projects)|(projects|clients|customers) (welcome|wanted))\b/i,
  /\b(i am|i'm|im) an? [\w-]*\s?(experienced|professional|licensed|certified)\b/i,
  /\blooking for [\w ]{0,30}(projects|clients|customers)\b/i,
  /\b(projects?|jobs?|calls?|inquiries) welcome\b/i,
  /\b(reliable|friendly|experienced|honest|local|professional|dependable)\s*,\s*(reliable|friendly|experienced|honest|local|professional|dependable)\b/i,
  /\b(extra (work|money|cash|income)|looking for (some )?(extra )?work|student looking)\b/i,
  /\b(happy to help|glad to help|here to help|(for|get) a (free )?quote|reach out|call me today|same[- ]day|servicing|service area|surrounding areas?)\b/i,
  /\bany\b[^.?!]{0,40}\bneeds\b/i,
];

// Signs the poster wants someone to contact them about their own job.
const CONTACT_ME = [
  /\b(text|call|message) me\b/i,
  /\b(call|text) or (call|text)\b/i,
  /\b(call|text)\s*\/\s*(call|text)\b/i,
  /\bplease (text|call)\b/i,
  /\b(send|shoot) (me )?a text\b/i,
  /\b(text|call) if\b/i,
  /\bmy (cell|number|phone|cell phone)\b/i,
  /\b(reach|contact) me\b/i,
  /\blet me know\b/i,
  /\b(text|call)\s*[:-]?\s*\(?\d{3}/i,
];
const MY_REQUEST = [
  /\b(i|we) (need|am looking|'m looking|are looking|want|would like)\b/i,
  /\b(i'm|im|i am) looking\b/i,
  /\b(looking for|in need of|need (a|an|someone|somebody|help|two|some|my|to)|needs? (fixed|repaired|replaced|done))\b/i,
  /\b(my|our) (home|house|garage|yard|kitchen|bathroom|roof|driveway|fence|basement|apartment|condo)\b/i,
  /\banyone (available|know|able|that can|who can)\b/i,
];

const SERVICE_WORDS =
  /\b(painting|drywall|roofing|gutters?|plumbing|electrical|hvac|landscaping|lawn|mowing|junk removal|hauling|moving|cleaning|pressure washing|power washing|flooring|tile|remodel(ing)?|renovations?|carpentry|fencing|concrete|handyman|tree (service|removal|trimming)|snow removal|leaf removal|house washing|cabinet)\b/gi;

function contains(patterns: RegExp[], text: string) {
  return patterns.some((pattern) => pattern.test(text));
}

// Ads tend to list what they do: "painting, drywall, gutters, junk removal…".
function listsManyServices(text: string) {
  const found = new Set((text.match(SERVICE_WORDS) ?? []).map((word) => word.toLowerCase()));
  return found.size >= 4;
}

export function postPhoneLooksPersonal(text: string): boolean {
  if (contains(PROVIDER_SIGNS, text) || listsManyServices(text)) return false;
  return contains(CONTACT_ME, text) && contains(MY_REQUEST, text);
}

/** The poster's own number as (555) 123-4567, or null when unsure. */
export function extractPostPhone(text: string | null | undefined): string | null {
  const body = text || "";
  const numbers = new Set<string>();
  for (const match of body.matchAll(PHONE_RE)) numbers.add(`${match[1]}${match[2]}${match[3]}`);
  if (numbers.size !== 1 || !postPhoneLooksPersonal(body)) return null;
  const digits = [...numbers][0];
  return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
}
