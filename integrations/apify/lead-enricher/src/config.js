// Development safety guard. The dev runner (dev/run-local.mjs) calls
// assertDevSafe(process.env) before it reads a lead or opens a file, so a
// development run cannot reach the production CRM: it refuses to start when
// any Supabase, CRM webhook or production lookup setting is present.
//
// Production lookups use the Apify Store Actor through the CRM's Edge
// Functions (docs/lead-enrichment-production.md); nothing here is part of that.

/** The production Supabase project (public, also in supabase/config.toml). */
export const PRODUCTION_PROJECT_REF = "fjscqsatzsmfivpczaud";

/** Variable names a development run must never see. */
const FORBIDDEN_NAMES = [
  /^SUPABASE_/i, // SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY...
  /^VITE_SUPABASE_/i,
  /SERVICE_ROLE/i,
  /^DATABASE_URL$/i,
  /^LEAD_ENRICHMENT_/i, // cron key, monthly limit
  /^APIFY_WEBHOOK/i, // webhook secret / URL
  /^APIFY_TOKEN$/i, // starting or reading production runs
  /^APIFY_ACTOR_ID$/i,
  /^SCRAPER_MODE$/i,
];

/** Values that point at a Supabase project or a CRM Edge Function. */
const FORBIDDEN_VALUES = [
  /supabase\.(co|in|com)\b/i,
  /\/functions\/v1\//i,
  new RegExp(PRODUCTION_PROJECT_REF, "i"),
];

/**
 * Names of the variables that make an environment unsafe for development.
 * Only names are returned, never values, so the result can be printed.
 */
export function unsafeSettings(env) {
  const found = [];
  for (const [name, value] of Object.entries(env ?? {})) {
    if (FORBIDDEN_NAMES.some((re) => re.test(name))) {
      found.push(name);
    } else if (typeof value === "string" && FORBIDDEN_VALUES.some((re) => re.test(value))) {
      found.push(name);
    }
  }
  return found.sort();
}

/** Throws (naming the variables, not their values) when env is unsafe. */
export function assertDevSafe(env) {
  const bad = unsafeSettings(env);
  if (bad.length) {
    throw new Error(
      `Refusing to start: production settings found (${bad.join(", ")}). ` +
        "Development runs must not see Supabase, CRM webhook or production lookup settings. " +
        "Remove them from the shell and from .env.dev.",
    );
  }
}

/**
 * Parses a .env file's text into an object (KEY=value lines; # comments;
 * optional single or double quotes). Never logs anything.
 */
export function parseEnvFile(text) {
  const out = {};
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const name = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) out[name] = value;
  }
  return out;
}
