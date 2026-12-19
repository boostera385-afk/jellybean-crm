// Pure helpers for the lead enricher: the search URL, and how a page is
// classified. No browser or network code here, so `node --test` covers it.

export const SEARCH_ORIGIN = "https://www.truepeoplesearch.com";

/**
 * Same URL the CRM's Search button opens (buildPeopleLookupUrl in
 * supabase/functions/_shared/people-lookup.ts). batch-enricher already sends
 * the cleaned name and "City, ST" (or "ST") location, so only encoding is left.
 */
export function searchUrl(lead) {
  const name = String(lead?.name ?? "").trim();
  if (!name) return null;
  const params = new URLSearchParams({ name });
  const location = String(lead?.location ?? "").trim();
  if (location) params.set("citystatezip", location);
  return `${SEARCH_ORIGIN}/results?${params.toString().replace(/\+/g, "%20")}`;
}

const BLOCK_TITLES = [/just a moment/i, /attention required/i, /access denied/i, /captcha/i];
const BLOCK_MARKERS = [
  /cf-turnstile/i,
  /challenge-platform/i,
  /g-recaptcha/i,
  /hcaptcha/i,
  /are you a human/i,
  /verify you are human/i,
];
const NO_RESULTS = [/we could not find any records/i, /no records found/i, /0 records found/i];

/**
 * What a loaded page is: "blocked" (bot check / denied), "no_results",
 * "results", or "unknown". A bot check is never solved, only counted.
 */
export function classifyPage({ status, title, html }) {
  if (status === 403 || status === 429 || status === 503) return "blocked";
  const t = String(title ?? "");
  const h = String(html ?? "");
  if (BLOCK_TITLES.some((re) => re.test(t)) || BLOCK_MARKERS.some((re) => re.test(h))) {
    return "blocked";
  }
  if (NO_RESULTS.some((re) => re.test(h))) return "no_results";
  if (/\/find\/person\//i.test(h)) return "results";
  return "unknown";
}

/** Detail-page links on a results page, de-duplicated, in page order. */
export function detailLinks(html, limit = 3) {
  const out = [];
  const re = /href="(\/find\/person\/[^"#?]+)/gi;
  let m;
  while ((m = re.exec(String(html ?? ""))) && out.length < limit) {
    const url = `${SEARCH_ORIGIN}${m[1]}`;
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
