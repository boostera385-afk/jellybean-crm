// The lookup itself: Crawlee + Playwright, one search page per lead, then up
// to `maxDetails` person pages. Shared by the Apify Actor (src/main.js), the
// local dev runner (dev/run-local.mjs, live mode) and a future self-hosted
// worker, so it does not depend on the Apify platform.
//
// Access rules (never bypassed):
// - A bot check, denial or fake profile page is recorded as "blocked" and the
//   proxy rests. It is never solved or retried.
// - Every page goes through a healthy proxy from ProxyPool. With none healthy
//   the run stops; pages are never loaded without a proxy.
// - A random pause comes before each page, one page at a time per proxy.
//
// Retries (kept small to save proxy data and requests):
// - blocked page: no retry, proxy rests 45 min;
// - proxy cannot connect: proxy rests 10 min, the page moves to another proxy
//   (no retry used; the lead is "not_attempted" if no proxy is left);
// - timeout or HTTP 5xx: one retry on the next proxy;
// - HTTP 4xx other than block codes: no retry.

import {
  Configuration,
  NonRetryableError,
  PlaywrightCrawler,
  ProxyConfiguration,
  SessionError,
} from "crawlee";
import { isProxyConnectError, ProxyPool } from "./proxies.js";
import { createRunState, REASONS, summarizeRun, toCrmStatus } from "./run-state.js";
import {
  SEARCH_ORIGIN,
  classifyPageDetailed,
  detailLinks,
  isDecoyProfile,
  isFictionalNumber,
  pageDiagnostic,
  phoneDigits,
} from "./search.js";

/** No proxy is healthy: the page is not loaded at all (never direct). */
export class NoHealthyProxyError extends NonRetryableError {
  constructor() {
    super("No healthy proxy: every proxy is resting");
    this.name = "NoHealthyProxyError";
  }
}

/** The run is stopping: queued pages are left unloaded. */
export class RunStoppingError extends NonRetryableError {
  constructor() {
    super("Run is stopping");
    this.name = "RunStoppingError";
  }
}

const CLOSED_PAGE = /Target page, context or browser has been closed|Navigation .* interrupted/i;

/** A short, non-personal reason for a failed page (error text can hold URLs). */
export function failureReason(error) {
  const msg = String(error?.message ?? error ?? "");
  if (isProxyConnectError(error)) return "proxy_connect_failed";
  if (/timed? ?out|timeout/i.test(msg)) return "timeout";
  const http = msg.match(/HTTP (\d{3})/);
  if (http) return `status:${http[1]}`;
  if (/net::ERR_[A-Z_]+/.test(msg)) return `net:${msg.match(/net::(ERR_[A-Z_]+)/)[1]}`;
  return "page_error";
}

function formatPhone(digits) {
  return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs one batch of prepared leads ({ leadId, searchUrl }).
 * Returns { items, summary, restState, resumeAt }:
 * - items: one per lead, in the CRM's custom contract plus `outcome`/`reason`;
 * - restState: proxy rest times to save for the next run (no proxy logins).
 */
export async function runEnrichment({
  leads,
  proxyUrls,
  restState = {},
  maxDetails = 1,
  origin = SEARCH_ORIGIN,
  delayMs = [3000, 8000],
  navigationTimeoutSecs = 45,
  requestHandlerTimeoutSecs = 60,
  maxConcurrency,
  launchOptions = { headless: true },
  useFingerprints = false,
  crawleeConfig,
  onSample,
  log = console,
  now = Date.now,
}) {
  const pool = new ProxyPool(proxyUrls, { rest: restState, now });
  const state = createRunState(leads, { maxDetails });
  let stopping = false;
  let stopReason = null;
  let crawler = null;

  const warn = (msg) => (log.warning ?? log.warn ?? console.warn).call(log, msg);

  function stopRun(reason) {
    if (stopping) return;
    stopping = true;
    stopReason = reason;
    warn(`Stopping this run: ${reason}`);
    // Graceful: pages already loading finish, nothing new starts.
    crawler?.stop(`Stopping: ${reason}`);
  }

  const finish = () => {
    const final = state.finalize({ stopped: stopping });
    const items = final.map((rec) => ({
      leadId: rec.leadId,
      status: toCrmStatus(rec.outcome),
      outcome: rec.outcome,
      reason: rec.reason,
      candidates: rec.outcome === "success" ? rec.candidates : [],
      error: ["blocked", "failed", "not_attempted"].includes(rec.outcome) ? rec.reason : null,
      metrics: {
        ms: rec.ms,
        bytes: rec.bytes,
        httpStatus: rec.httpStatus,
        phones: rec.candidates.reduce((n, c) => n + c.phones.length, 0),
        pages: rec.pages,
      },
    }));
    const resumeAt = pool.resumeAt();
    const summary = summarizeRun(final, state.counters, {
      proxies: pool.stats,
      stoppedEarly: stopping,
      stopReason,
      resumeAt: resumeAt ? new Date(resumeAt).toISOString() : null,
    });
    return { items, summary, restState: pool.saveState(), resumeAt };
  };

  if (!pool.urls.length) throw new Error("No proxies configured (PROXY_URL is empty).");
  if (!leads.length) return finish();
  if (!pool.healthy().length) {
    stopping = true;
    stopReason = "all_proxies_resting";
    for (const lead of leads) state.pageNotAttempted(lead.leadId, "search", REASONS.noHealthyProxy);
    return finish();
  }

  const proxyConfiguration = new ProxyConfiguration({
    newUrlFunction: () => {
      const url = pool.next();
      if (!url) throw new NoHealthyProxyError();
      return url;
    },
  });

  crawler = new PlaywrightCrawler(
    {
      proxyConfiguration,
      // One page at a time per proxy, like a person.
      maxConcurrency: maxConcurrency ?? Math.min(pool.urls.length, 3),
      maxRequestRetries: 1,
      maxSessionRotations: 3,
      navigationTimeoutSecs,
      requestHandlerTimeoutSecs,
      useSessionPool: true,
      persistCookiesPerSession: true,
      // Let our classifier see 401/403/429 pages instead of Crawlee retrying
      // them on its own (which spent a retry and never rested the proxy).
      sessionPoolOptions: { blockedStatusCodes: [] },
      retryOnBlocked: false,
      browserPoolOptions: { useFingerprints },
      launchContext: { launchOptions },
      preNavigationHooks: [
        async ({ page, request, proxyInfo }) => {
          const [lo, hi] = delayMs;
          if (hi > 0) await sleep(lo + Math.floor(Math.random() * Math.max(0, hi - lo)));
          if (stopping) throw new RunStoppingError();
          if (!proxyInfo?.url) throw new NoHealthyProxyError();
          if (pool.isResting(proxyInfo.url)) {
            // Rested while this page waited: move it to another proxy before
            // anything is loaded (no request is sent, no retry is used).
            state.rotated();
            throw new SessionError("Assigned proxy is resting; switching proxy");
          }
          // Text only: images, fonts and media cost data and are not needed.
          await page.route("**/*", (route) => {
            const type = route.request().resourceType();
            return ["image", "font", "media"].includes(type) ? route.abort() : route.continue();
          });
          // Exact bytes over the wire for this page (Chromium network events).
          request.userData.bytes = 0;
          try {
            const cdp = await page.context().newCDPSession(page);
            await cdp.send("Network.enable");
            cdp.on("Network.loadingFinished", (e) => {
              request.userData.bytes += e.encodedDataLength || 0;
            });
          } catch {
            // Byte counting is best effort.
          }
          request.userData.startedAt = Date.now();
        },
      ],

      async requestHandler({ page, request, response, proxyInfo, session }) {
        const { leadId, kind } = request.userData;
        await page.waitForLoadState("domcontentloaded");
        const html = await page.content();
        const title = await page.title();
        const status = response?.status() ?? null;
        const headers = (await response?.allHeaders?.().catch(() => null)) ?? null;
        const url = page.url();
        const ms = Date.now() - (request.userData.startedAt ?? Date.now());
        const bytes = request.userData.bytes ?? 0;
        const proxyUrl = proxyInfo?.url;
        pool.page(proxyUrl, bytes);

        let verdict = classifyPageDetailed({ status, title, html, url, headers });

        // Retry server errors once (on the next proxy); other 4xx are final.
        if (verdict.pageClass === "error" && status >= 500) {
          throw new Error(`HTTP ${status}`);
        }

        // Person page: read it, and treat a fake profile as a block.
        let candidate = null;
        if (kind === "detail" && verdict.pageClass !== "blocked") {
          const text = await page.innerText("body").catch(() => "");
          const digits = phoneDigits(text);
          if (isDecoyProfile(digits)) {
            verdict = { pageClass: "blocked", rule: "decoy:555-01xx" };
          } else if (verdict.pageClass !== "error") {
            const name = (
              await page
                .locator("h1")
                .first()
                .innerText()
                .catch(() => "")
            ).trim();
            const real = digits.filter((d) => !isFictionalNumber(d)).slice(0, 5);
            if (name) {
              candidate = {
                name: name.slice(0, 120),
                age: null,
                places: [],
                phones: real.map((d) => ({ digits: d, formatted: formatPhone(d), kind: null })),
                emails: [],
                addresses: [],
              };
              // Person pages carry no search-result links; a readable name is
              // what makes one a real result.
              if (verdict.pageClass === "unknown") {
                verdict = { pageClass: "results", rule: "detail:person-name" };
              }
            }
          }
        }

        const diag = pageDiagnostic({
          kind,
          verdict,
          status,
          title,
          url,
          headers,
          proxy: pool.label(proxyUrl),
          ms,
          bytes,
        });
        await onSample?.({ kind, pageClass: verdict.pageClass, rule: verdict.rule, html });

        if (verdict.pageClass === "blocked") {
          session?.retire();
          pool.blocked(proxyUrl, verdict.rule);
          warn(`${pool.label(proxyUrl)} was blocked (${verdict.rule}); resting it`);
          if (!pool.healthy().length) stopRun("all_proxies_resting");
        }

        if (kind === "search") {
          state.searchPage(leadId, diag);
          if (verdict.pageClass === "results" && maxDetails > 0) {
            const links = detailLinks(html, maxDetails, origin);
            state.detailsPlanned(leadId, links.length);
            if (stopping) {
              for (let i = 0; i < links.length; i += 1) {
                state.pageNotAttempted(leadId, "detail", REASONS.stoppedBeforeDetails);
              }
            } else if (links.length) {
              // Person pages go first, so a lead finishes before new searches.
              await crawler.addRequests(
                links.map((link) => ({
                  url: link,
                  uniqueKey: `${leadId}:${link}`,
                  userData: { leadId, kind: "detail" },
                })),
                { forefront: true },
              );
            }
          }
          return;
        }
        state.detailPage(leadId, diag, verdict.pageClass === "blocked" ? null : candidate);
      },

      async errorHandler({ request, proxyInfo }, error) {
        // Crawlee adds 1 to retryCount right after this handler, so taking 1
        // off here makes the next attempt free. That loop is bounded: each
        // free attempt rests a proxy or rotates a session (maxSessionRotations).
        // Checked before SessionError: Crawlee wraps proxy failures in one.
        if (isProxyConnectError(error) && proxyInfo?.url) {
          pool.connectFailed(proxyInfo.url);
          warn(`${pool.label(proxyInfo.url)} could not connect; resting it`);
          request.retryCount -= 1;
          state.rotated();
          if (!pool.healthy().length) stopRun("all_proxies_resting");
          return;
        }
        if (error instanceof SessionError) {
          // Switching away from a resting proxy before loading is free.
          request.retryCount -= 1;
          return;
        }
        state.retried();
      },

      async failedRequestHandler({ request, proxyInfo }, error) {
        const { leadId, kind } = request.userData;
        if (error instanceof NoHealthyProxyError) {
          stopRun("all_proxies_resting");
          state.pageNotAttempted(leadId, kind, REASONS.noHealthyProxy);
          return;
        }
        if (error instanceof RunStoppingError || (stopping && CLOSED_PAGE.test(error?.message))) {
          state.pageNotAttempted(
            leadId,
            kind,
            kind === "search" ? REASONS.stoppedBeforeSearch : REASONS.stoppedBeforeDetails,
          );
          return;
        }
        if (isProxyConnectError(error)) {
          // Our proxy failed, not the site: the lead was never really tried.
          if (proxyInfo?.url) pool.connectFailed(proxyInfo.url);
          state.pageNotAttempted(leadId, kind, "proxy_connect_failed");
          if (!pool.healthy().length) stopRun("all_proxies_resting");
          return;
        }
        state.pageFailed(leadId, kind, failureReason(error));
      },
    },
    crawleeConfig,
  );

  await crawler.run(
    leads.map((lead) => ({
      url: lead.searchUrl,
      uniqueKey: `${lead.leadId}:search`,
      userData: { leadId: lead.leadId, kind: "search" },
    })),
  );
  return finish();
}

/** Crawlee settings for running outside Apify: in-memory storage, no ./storage. */
export function localCrawleeConfig() {
  return new Configuration({ persistStorage: false, purgeOnStart: true });
}
