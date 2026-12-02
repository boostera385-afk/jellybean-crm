/** Zero-width characters that ride along when a job ID or name is copied from Slack, Quo or a web page. */
const INVISIBLE_CHARACTERS = /[\u200B-\u200D\u2060\uFEFF]/g;

/**
 * The text a search box should match on: no leading/trailing spaces, no invisible
 * pasted characters, and runs of whitespace collapsed to one space. So " LD-RZX61L "
 * finds LD-RZX61L, while "John Smith" still keeps its single inner space.
 * Case is left alone; callers lowercase it where they compare case-insensitively.
 */
export function normalizeSearchQuery(value: string | null | undefined): string {
  return (value ?? "").replace(INVISIBLE_CHARACTERS, "").replace(/\s+/g, " ").trim();
}
