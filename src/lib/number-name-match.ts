import { normalizeSearchQuery } from "@/lib/search-query";

/**
 * The picker's match rule: a name starting with the typed text, or (3+ digits typed)
 * an inbox whose number contains them. Pasted spaces and invisible characters are ignored.
 */
export function matchNumberName(value: string, search: string, keywords?: string[]): number {
  const term = normalizeSearchQuery(search);
  if (value.toLowerCase().startsWith(term.toLowerCase())) return 1;
  // Typing digits finds the inbox by its number, however it is written.
  const digits = term.replace(/\D/g, "");
  return digits.length >= 3 && keywords?.some((phone) => phone.includes(digits)) ? 1 : 0;
}
