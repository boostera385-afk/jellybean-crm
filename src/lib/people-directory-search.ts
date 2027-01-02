// People Directory page: who may use it, how the search box is read, and the shape
// of the database answers. Pure code; the server functions are in
// people-directory.functions.ts and the rules for saving people in
// supabase/functions/_shared/people-directory.ts.
import { z } from "zod";
import type { AppRole } from "@/hooks/use-auth";
import { lookupName } from "@/lib/people-lookup";
import { normalizeSearchQuery } from "@/lib/search-query";

/** The same roles as the automatic lookup (people_directory_role in the database). */
export const DIRECTORY_ROLES = ["admin", "sub_admin", "maturing"] satisfies AppRole[];

export function canUseDirectory(role: AppRole | null | undefined): boolean {
  return !!role && (DIRECTORY_ROLES as AppRole[]).includes(role);
}

/** "Show all" lists everyone, so fewer people get it; the database checks this too. */
export function canShowAllPeople(role: AppRole | null | undefined): boolean {
  return role === "admin" || role === "sub_admin";
}

export const DIRECTORY_PAGE_SIZE = 25;
/** The database stops here too: a search this wide needs more letters. */
export const DIRECTORY_MAX_PAGES = 20;
/** "Show all" has room for a million people. */
export const DIRECTORY_MAX_PAGES_ALL = 40_000;

export function directoryPages(total: number, all: boolean | undefined): number {
  return Math.min(
    Math.ceil(total / DIRECTORY_PAGE_SIZE),
    all ? DIRECTORY_MAX_PAGES_ALL : DIRECTORY_MAX_PAGES,
  );
}

export type DirectorySort = "newest" | "name";

/** Where a person comes from. Marshmallow customers are for admin and sub_admin only. */
export const DIRECTORY_SOURCES = ["lookup", "jellybean", "marshmallow"] as const;
export type DirectorySource = (typeof DIRECTORY_SOURCES)[number];
export const SOURCE_LABELS: Record<DirectorySource, string> = {
  lookup: "Paid lookup",
  jellybean: "JellyBean lead",
  marshmallow: "Marshmallow customer",
};

/** A number's type is only known from a paid lookup. */
export function phoneKind(kind: string | null | undefined): string {
  return kind?.trim() || "Type unknown";
}

export function directorySources(role: AppRole | null | undefined): DirectorySource[] {
  return DIRECTORY_SOURCES.filter((s) => s !== "marshmallow" || canShowAllPeople(role));
}

export const directoryFiltersSchema = z
  .object({
    phone: z
      .string()
      .regex(/^\d{10}$/)
      .optional(),
    name: z.string().min(3).max(100).optional(),
    text: z.string().min(3).max(100).optional(),
    city: z.string().max(80).optional(),
    state: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .optional(),
    mobile: z.boolean().optional(),
    all: z.literal(true).optional(),
    sort: z.enum(["newest", "name"]).optional(),
    source: z.enum(DIRECTORY_SOURCES).optional(),
    reached: z.literal(true).optional(),
  })
  .refine((f) => !!f.all || !!f.phone || (!!f.name && !!f.text), "Nothing to search");
export type DirectoryFilters = z.infer<typeof directoryFiltersSchema>;

export const directoryKeySchema = z.object({
  name_key: z.string().min(3).max(200),
  place_key: z.string().min(4).max(120),
  person_key: z.string().regex(/^\d{10}$/),
});
export type DirectoryPersonKey = z.infer<typeof directoryKeySchema>;

const phoneSchema = z.object({
  digits: z.string(),
  formatted: z.string(),
  kind: z.string().nullish(),
});
const count = z.number().int().nonnegative();

export const directorySummarySchema = z.object({
  people: count,
  with_mobile: count,
  reached: count,
  cities: count,
  found_7d: count,
  answered_free: count,
  sources: z.object({ lookup: count, jellybean: count, marshmallow: count }),
  states: z.array(z.string()),
});

export const directoryPageSchema = z.object({
  total: count,
  page: count,
  people: z.array(
    directoryKeySchema.extend({
      name: z.string(),
      age: z.number().nullish(),
      place: z.string().nullish(),
      phones: z.array(phoneSchema),
      found_at: z.string(),
      source: z.enum(DIRECTORY_SOURCES),
      reached: z.boolean(),
    }),
  ),
});
export type DirectoryRow = z.infer<typeof directoryPageSchema>["people"][number];

export const directoryPersonSchema = z
  .object({
    person: z.object({
      name: z.string(),
      age: z.number().nullish(),
      places: z.array(z.string()).default([]),
      phones: z.array(phoneSchema).default([]),
      emails: z.array(z.string()).default([]),
      addresses: z.array(z.string()).default([]),
      url: z.string().optional(),
    }),
    found_at: z.string(),
    source: z.enum(DIRECTORY_SOURCES),
    /** Street addresses from Marshmallow; empty for other roles. */
    customer_addresses: z.array(z.string()),
    /** Other cities the same name and number is saved under. */
    other_places: z.array(z.string()),
    verdicts: z.record(z.string(), z.enum(["verified", "blocked"])),
  })
  .nullable();

/** The filters beside the search box. */
export type DirectoryOptions = {
  state?: string;
  mobile?: boolean;
  source?: DirectorySource;
  reached?: boolean;
};

/**
 * Reads the search box: a full phone number, "Ann Smith", "Dallas",
 * "Ann Smith, Dallas", "Dallas, TX" or "Ann Smith, Dallas, TX". A state typed in
 * the box wins over the state list. Returns a message when it can't be searched.
 */
export function parseDirectorySearch(
  input: string,
  options: DirectoryOptions = {},
): DirectoryFilters | string {
  const value = normalizeSearchQuery(input);
  const extra = {
    ...(options.state ? { state: options.state } : {}),
    ...(options.mobile ? { mobile: true } : {}),
    ...(options.source ? { source: options.source } : {}),
    ...(options.reached ? { reached: true as const } : {}),
  };
  if (/\d/.test(value) && !/\p{L}/u.test(value)) {
    let digits = value.replace(/\D/g, "");
    if (digits.length === 11 && digits.startsWith("1")) digits = digits.slice(1);
    return digits.length === 10 ? { ...extra, phone: digits } : "Enter the full 10-digit number.";
  }
  const parts = value
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length > 1 && /^[a-z]{2}$/i.test(parts[parts.length - 1])) {
    extra.state = parts.pop()!.toUpperCase();
  }
  const text = (parts[0] ?? "").slice(0, 100);
  if (text.length < 3) return "Enter at least 3 letters.";
  // Saved names are "first last", so middle names and "Jr" are left out.
  const short = lookupName(text);
  const name = short.length >= 3 ? short : text;
  return { ...extra, name, text, ...(parts[1] ? { city: parts[1].slice(0, 80) } : {}) };
}
