// Pure helpers for the lead enricher: the search URL, and how a page is
// classified. No browser or network code here, so `node --test` covers it.

export const SEARCH_ORIGIN = "https://www.truepeoplesearch.com";

/**
 * Same URL the CRM's Search button opens (buildPeopleLookupUrl in
 * supabase/functions/_shared/people-lookup.ts). batch-enricher already sends
 * the cleaned name and "City, ST" (or "ST") location, so only encoding is left.
 */
export function searchUrl(lead, origin = SEARCH_ORIGIN) {
  const name = String(lead?.name ?? "").trim();
  if (!name) return null;
  const params = new URLSearchParams({ name });
  const location = String(lead?.location ?? "").trim();
  if (location) params.set("citystatezip", location);
  return `${origin}/results?${params.toString().replace(/\+/g, "%20")}`;
}

// Classification rules, checked in this order. Each has a short id that is
// recorded with the page, so a "blocked" count can always be explained.
// A bot check is never solved or bypassed: it is counted and the proxy rests.
const BLOCK_STATUSES = [401, 403, 429, 503];
const BLOCK_TITLES = [
  ["title:just-a-moment", /just a moment/i],
  ["title:attention-required", /attention required/i],
  ["title:access-denied", /access denied/i],
  ["title:captcha", /captcha/i],
  ["title:are-you-human", /are you (a )?human/i],
];
const BLOCK_PATHS = [["url:captcha", /captcha|\/challenge|\/blocked|\/denied/i]];
// Strong markers: the page itself is a challenge or a human check.
const BLOCK_MARKERS = [
  ["marker:cf-turnstile", /cf-turnstile/i],
  ["marker:g-recaptcha", /g-recaptcha/i],
  ["marker:hcaptcha", /hcaptcha/i],
  ["marker:are-you-human", /are you a human/i],
  ["marker:verify-human", /verify you are human/i],
  ["marker:cf-challenge-form", /id="challenge-form"|cf-chl-/i],
];
// Weak marker: Cloudflare adds this script to ordinary pages too, so it only
// counts as a block when the page shows neither results nor "no records".
const WEAK_BLOCK_MARKER = ["marker:challenge-platform", /challenge-platform/i];
const NO_RESULTS = [/we could not find any records/i, /no records found/i, /0 records found/i];
const RESULTS = /\/find\/person\//i;

function headerValue(headers, name) {
  if (!headers) return null;
  const v = typeof headers.get === "function" ? headers.get(name) : headers[name.toLowerCase()];
  return v == null ? null : String(v);
}

/**
 * What a loaded page is, and which rule said so:
 * { pageClass: "blocked" | "no_results" | "results" | "error" | "unknown", rule }.
 * `url` is the final URL after redirects; `headers` the response headers.
 */
export function classifyPageDetailed({ status, title, html, url, headers }) {
  const t = String(title ?? "");
  const h = String(html ?? "");
  if (BLOCK_STATUSES.includes(status)) return { pageClass: "blocked", rule: `status:${status}` };
  const mitigated = headerValue(headers, "cf-mitigated");
  if (mitigated) return { pageClass: "blocked", rule: "header:cf-mitigated" };
  let path = "";
  try {
    path = url ? new URL(url).pathname : "";
  } catch {
    path = "";
  }
  for (const [rule, re] of BLOCK_PATHS) if (re.test(path)) return { pageClass: "blocked", rule };
  for (const [rule, re] of BLOCK_TITLES) if (re.test(t)) return { pageClass: "blocked", rule };
  for (const [rule, re] of BLOCK_MARKERS) if (re.test(h)) return { pageClass: "blocked", rule };
  if (typeof status === "number" && status >= 400) {
    return { pageClass: "error", rule: `status:${status}` };
  }
  const noResults = NO_RESULTS.some((re) => re.test(h));
  const results = RESULTS.test(h);
  if (!noResults && !results && WEAK_BLOCK_MARKER[1].test(h)) {
    return { pageClass: "blocked", rule: WEAK_BLOCK_MARKER[0] };
  }
  if (noResults) return { pageClass: "no_results", rule: "text:no-records" };
  if (results) return { pageClass: "results", rule: "link:find-person" };
  return { pageClass: "unknown", rule: "no-known-content" };
}

/** Backward-compatible: only the class ("error" pages count as "unknown"). */
export function classifyPage(page) {
  const { pageClass } = classifyPageDetailed(page);
  return pageClass === "error" ? "unknown" : pageClass;
}

/**
 * The page's path without anything personal: no query string, and person or
 * address ids replaced, e.g. "/results" or "/find/person/:id".
 */
export function safePath(url) {
  try {
    const { pathname } = new URL(url);
    return pathname
      .split("/")
      .map((seg, i) => (i >= 3 && seg ? ":id" : seg))
      .join("/");
  } catch {
    return null;
  }
}

/**
 * Safe diagnostic record of one page: nothing personal. The title is kept
 * only for blocked, error and unknown pages (results titles hold names).
 */
export function pageDiagnostic({ kind, verdict, status, title, url, headers, proxy, ms, bytes }) {
  const keepTitle = ["blocked", "error", "unknown"].includes(verdict.pageClass);
  return {
    kind,
    pageClass: verdict.pageClass,
    rule: verdict.rule,
    httpStatus: status ?? null,
    title: keepTitle ? String(title ?? "").slice(0, 80) : null,
    cfMitigated: headerValue(headers, "cf-mitigated"),
    path: url ? safePath(url) : null,
    proxy: proxy ?? null,
    ms: ms ?? 0,
    bytes: bytes ?? 0,
  };
}

/** Detail-page links on a results page, de-duplicated, in page order. */
export function detailLinks(html, limit = 3, origin = SEARCH_ORIGIN) {
  const out = [];
  const re = /href="(\/find\/person\/[^"#?]+)/gi;
  let m;
  while ((m = re.exec(String(html ?? ""))) && out.length < limit) {
    const url = `${origin}${m[1]}`;
    if (!out.includes(url)) out.push(url);
  }
  return out;
}

/** US numbers shown on a page, as 10 digits (rough: the spike only counts them). */
export function phoneDigits(text) {
  const out = new Set();
  const re = /\(?\b([2-9]\d{2})\)?[\s.-]*([2-9]\d{2})[\s.-]*(\d{4})\b/g;
  let m;
  while ((m = re.exec(String(text ?? "")))) out.add(`${m[1]}${m[2]}${m[3]}`);
  return [...out];
}

/** 555-0100 to 555-0199 numbers are reserved for fiction. */
export function isFictionalNumber(digits) {
  return /^\d{3}55501\d{2}$/.test(String(digits ?? ""));
}

/**
 * A person page is treated as fake ("decoy") when its numbers are all in the
 * reserved 555-01xx range. TruePeopleSearch is reported to serve such pages
 * to automated browsers; they are never reported as a person.
 */
export function isDecoyProfile(digits) {
  return digits.length > 0 && digits.every(isFictionalNumber);
}

/** Summary of the spike run: counts and averages only, nothing personal. */
export function summarize(results) {
  const n = results.length;
  const count = (s) => results.filter((r) => r.outcome === s).length;
  const sum = (f) => results.reduce((a, r) => a + (f(r) || 0), 0);
  const pct = (x) => (n ? Math.round((x / n) * 1000) / 10 : 0);
  const blocked = count("blocked");
  return {
    leads: n,
    results: count("results"),
    noResults: count("no_results"),
    blocked,
    unknown: count("unknown"),
    errors: count("error"),
    blockedPct: pct(blocked),
    withPhones: results.filter((r) => r.phones > 0).length,
    avgSeconds: n ? Math.round((sum((r) => r.ms) / n / 1000) * 10) / 10 : 0,
    avgKB: n ? Math.round(sum((r) => r.bytes) / n / 1024) : 0,
    totalMB: Math.round((sum((r) => r.bytes) / 1024 / 1024) * 100) / 100,
  };
}

/**
 * Proxy list from PROXY_URL: one per line or comma-separated. Accepts full
 * URLs (socks5://user:pass@host:port, http://...) or the provider format
 * host:port:user:pass, which is SOCKS5 (checked: plain HTTP is refused).
 * Like Eclair's bridge, Crawlee turns each into a local proxy Chrome can use.
 */
export function parseProxyList(text) {
  const out = [];
  for (const raw of String(text ?? "").split(/[\n,]+/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^(socks5h?|socks4|https?):\/\//i.test(line)) {
      out.push(line.replace(/^socks5h:/i, "socks5:"));
      continue;
    }
    const parts = line.split(":");
    if (parts.length === 4) {
      const [host, port, user, pass] = parts;
      out.push(`socks5://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`);
    } else if (parts.length === 2) {
      out.push(`socks5://${parts[0]}:${parts[1]}`);
    }
  }
  return [...new Set(out)];
}

/** Stable label for a proxy without its login (for logs and stats). */
export function proxyLabel(url, index) {
  try {
    const { hostname } = new URL(url);
    return `proxy${index + 1}@${hostname.split(".")[0].slice(0, 4)}…`;
  } catch {
    return `proxy${index + 1}`;
  }
}

/** Proxies not resting: rest ends `burnedUntil[url]` (ms). */
export function healthyProxies(urls, burnedUntil, now) {
  return urls.filter((u) => !(burnedUntil?.[u] > now));
}

export const PROXY_REST_MS = 45 * 60 * 1000;
