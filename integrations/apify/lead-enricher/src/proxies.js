// Proxy rotation with rest periods ("cooldown"). Pure apart from hashing, so
// node --test covers it (src/proxies.check.js).
//
// Rules:
// - next() hands out healthy proxies in turn and NEVER a resting one. When
//   none is healthy it returns null; the caller must then stop instead of
//   loading the page some other way (a missing proxy would mean a direct
//   connection from our own IP).
// - A proxy the site blocked rests for BLOCK_REST_MS (45 min, as before).
// - A proxy that failed to connect rests for CONNECT_REST_MS (10 min): the
//   proxy is down, not burned, so it comes back sooner.
// - Rest times are saved between runs by key = a short hash of the proxy URL,
//   so the saved state holds no proxy login.

import { createHash } from "node:crypto";

export const BLOCK_REST_MS = 45 * 60 * 1000;
export const CONNECT_REST_MS = 10 * 60 * 1000;

/** Stable key for a proxy without its login: first 16 hex chars of sha256. */
export function proxyKey(url) {
  return createHash("sha256").update(String(url)).digest("hex").slice(0, 16);
}

/** Label for logs: proxy1, proxy2... plus a hash prefix, never the login. */
export function labelFor(url, index) {
  return `proxy${index + 1}#${proxyKey(url).slice(0, 6)}`;
}

/**
 * Reads saved rest state. Accepts the current format
 * { [key]: { until, reason } } and the spike's old format { [proxyUrl]: until }
 * (converted to keys, so old saved logins are not written back).
 */
export function loadRestState(saved, urls) {
  const out = {};
  const keys = new Map(urls.map((u) => [u, proxyKey(u)]));
  for (const [k, v] of Object.entries(saved ?? {})) {
    if (typeof v === "number") {
      const key = keys.get(k) ?? (/^[0-9a-f]{16}$/.test(k) ? k : null);
      if (key) out[key] = { until: v, reason: "blocked" };
    } else if (v && typeof v === "object" && Number.isFinite(v.until)) {
      out[k] = { until: v.until, reason: String(v.reason ?? "blocked") };
    }
  }
  return out;
}

export class ProxyPool {
  /**
   * @param {string[]} urls proxy URLs (with login), as parsed from PROXY_URL
   * @param {{ rest?: object, now?: () => number }} options
   */
  constructor(urls, { rest = {}, now = Date.now } = {}) {
    this.urls = [...new Set(urls)];
    this.now = now;
    this.rest = loadRestState(rest, this.urls);
    this.cursor = -1;
    this.stats = Object.fromEntries(
      this.urls.map((u, i) => [
        labelFor(u, i),
        { pages: 0, blocked: 0, connectFailures: 0, bytes: 0 },
      ]),
    );
  }

  label(url) {
    const i = this.urls.indexOf(url);
    return i >= 0 ? labelFor(url, i) : "unknown-proxy";
  }

  isResting(url) {
    return (this.rest[proxyKey(url)]?.until ?? 0) > this.now();
  }

  healthy() {
    return this.urls.filter((u) => !this.isResting(u));
  }

  /** Next healthy proxy in turn, or null when every proxy is resting. */
  next() {
    if (!this.urls.length) return null;
    for (let step = 0; step < this.urls.length; step += 1) {
      this.cursor = (this.cursor + 1) % this.urls.length;
      const url = this.urls[this.cursor];
      if (!this.isResting(url)) return url;
    }
    return null;
  }

  /** Puts a proxy to rest. Keeps the later end time if it already rests. */
  restProxy(url, reason, ms) {
    if (!url) return;
    const key = proxyKey(url);
    const until = this.now() + ms;
    if ((this.rest[key]?.until ?? 0) < until) this.rest[key] = { until, reason };
  }

  blocked(url, rule) {
    const s = this.stats[this.label(url)];
    if (s) s.blocked += 1;
    this.restProxy(url, `blocked:${rule ?? "unknown"}`, BLOCK_REST_MS);
  }

  connectFailed(url) {
    const s = this.stats[this.label(url)];
    if (s) s.connectFailures += 1;
    this.restProxy(url, "connect_failed", CONNECT_REST_MS);
  }

  page(url, bytes) {
    const s = this.stats[this.label(url)];
    if (s) {
      s.pages += 1;
      s.bytes += bytes ?? 0;
    }
  }

  /** Earliest time a proxy becomes healthy again, when none is healthy now. */
  resumeAt() {
    if (this.healthy().length) return null;
    const ends = this.urls.map((u) => this.rest[proxyKey(u)]?.until ?? 0);
    return ends.length ? Math.min(...ends) : null;
  }

  /** State to save between runs: keys and times only, never URLs. */
  saveState() {
    const now = this.now();
    return Object.fromEntries(Object.entries(this.rest).filter(([, v]) => v.until > now));
  }
}

/** Errors that mean the proxy itself is unreachable (not the site). */
const PROXY_CONNECT_ERRORS = [
  /ERR_PROXY_CONNECTION_FAILED/i,
  /ERR_TUNNEL_CONNECTION_FAILED/i,
  /ERR_SOCKS_CONNECTION_FAILED/i,
  /ERR_PROXY_AUTH/i,
  /ERR_NO_SUPPORTED_PROXIES/i,
  /proxy.*(refused|unreachable|authentication|407)/i,
  /\b407\b.*proxy/i,
  /socks.*(failed|refused|error)/i,
];

export function isProxyConnectError(error) {
  const msg = String(error?.message ?? error ?? "");
  return PROXY_CONNECT_ERRORS.some((re) => re.test(msg));
}
