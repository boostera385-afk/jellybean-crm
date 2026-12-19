// JellyBean lead enricher, Phase 4 SPIKE: measures whether people searches
// work through our own proxy, and what they cost in time and bandwidth.
//
// - One search page per lead, then up to `maxDetails` person pages.
// - A bot check or denied page is counted as "blocked" and left alone. It is
//   never solved or bypassed.
// - Output: one dataset item per lead in the CRM's custom contract
//   ({ leadId, status, candidates, error }) plus `metrics`, and a
//   SPIKE_SUMMARY record with counts and averages only.
// - Nothing is written to the CRM; the spike is run by hand, not by the cron.
// - Proxies (same approach as Eclair's anti-block engine): every proxy in
//   PROXY_URL is used in turn; a proxy that hits a block rests 45 minutes,
//   remembered across runs; when all are resting the run stops early instead
//   of hammering the site; a random 3-8 s pause comes before each page.
import { Actor, log } from "apify";
import { PlaywrightCrawler } from "crawlee";
import {
  PROXY_REST_MS,
  classifyPage,
  detailLinks,
  healthyProxies,
  parseProxyList,
  phoneDigits,
  proxyLabel,
  searchUrl,
  summarize,
} from "./search.js";

await Actor.init();

const input = (await Actor.getInput()) ?? {};
const leads = Array.isArray(input.leads) ? input.leads.slice(0, 50) : [];
const maxDetails = Math.min(Math.max(Number(input.maxDetails ?? 1), 0), 3);
const saveSamples = input.saveSamples === true;
const proxyUrls = parseProxyList(process.env.PROXY_URL);

if (!proxyUrls.length) {
  await Actor.fail("PROXY_URL is not set (Actor environment variable, secret).");
}

// Rest times survive between runs (the cron starts a run every 2 minutes).
const health = await Actor.openKeyValueStore("lead-enricher-proxy-health");
const burnedUntil = (await health.getValue("BURNED_UNTIL")) ?? {};
const label = (url) => proxyLabel(url, proxyUrls.indexOf(url));
const proxyStats = Object.fromEntries(
  proxyUrls.map((u) => [label(u), { pages: 0, blocked: 0, bytes: 0 }]),
);
let nextProxy = 0;
let allResting = false;

function pickProxy() {
  const ok = healthyProxies(proxyUrls, burnedUntil, Date.now());
  if (!ok.length) return null;
  nextProxy = (nextProxy + 1) % ok.length;
  return ok[nextProxy];
}

async function restProxy(url) {
  if (!url) return;
  burnedUntil[url] = Date.now() + PROXY_REST_MS;
  await health.setValue("BURNED_UNTIL", burnedUntil);
  log.warning(`${label(url)} was blocked; resting it for 45 minutes`);
}

if (!healthyProxies(proxyUrls, burnedUntil, Date.now()).length) {
  allResting = true;
}

const proxyConfiguration = await Actor.createProxyConfiguration({
  newUrlFunction: () => pickProxy() ?? proxyUrls[0],
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = new Map(); // leadId -> per-lead record
let samplesSaved = 0;

function record(leadId) {
  if (!results.has(leadId)) {
    results.set(leadId, {
      leadId,
      outcome: "error",
      ms: 0,
      bytes: 0,
      httpStatus: null,
      phones: 0,
      candidates: [],
      error: null,
    });
  }
  return results.get(leadId);
}

const crawler = new PlaywrightCrawler({
  proxyConfiguration,
  // One page at a time per proxy, like a person.
  maxConcurrency: Math.min(proxyUrls.length, 3),
  maxRequestRetries: 1,
  navigationTimeoutSecs: 45,
  requestHandlerTimeoutSecs: 60,
  useSessionPool: true,
  persistCookiesPerSession: true,
  launchContext: { launchOptions: { headless: true } },
  preNavigationHooks: [
    async ({ page, request }) => {
      // Human-like pacing before each page.
      await sleep(3000 + Math.floor(Math.random() * 5000));
      // Text only: images, fonts and media are not needed and cost bandwidth.
      await page.route("**/*", (route) => {
        const type = route.request().resourceType();
        return ["image", "font", "media"].includes(type) ? route.abort() : route.continue();
      });
      // Exact bytes over the wire for this page (Chromium network events).
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Network.enable");
      request.userData.bytes = 0;
      cdp.on("Network.loadingFinished", (e) => {
        request.userData.bytes += e.encodedDataLength || 0;
      });
      request.userData.startedAt = Date.now();
    },
  ],
  async requestHandler({ page, request, response, proxyInfo, session }) {
    const { leadId, kind } = request.userData;
    const rec = record(leadId);
    const stat = proxyStats[label(proxyInfo?.url)];
    await page.waitForLoadState("domcontentloaded");
    const html = await page.content();
    const title = await page.title();
    const status = response?.status() ?? null;
    rec.ms += Date.now() - request.userData.startedAt;
    rec.bytes += request.userData.bytes;

    if (saveSamples && samplesSaved < 3) {
      samplesSaved += 1;
      await Actor.setValue(`SAMPLE_${samplesSaved}_${kind}`, html, { contentType: "text/html" });
    }

    const pageClass = classifyPage({ status, title, html });
    if (stat) {
      stat.pages += 1;
      stat.bytes += request.userData.bytes;
    }
    if (pageClass === "blocked") {
      if (stat) stat.blocked += 1;
      // Like Eclair: drop the session, rest the proxy, and stop when none is left.
      session?.retire();
      await restProxy(proxyInfo?.url);
      if (!healthyProxies(proxyUrls, burnedUntil, Date.now()).length) {
        allResting = true;
        log.warning("All proxies are resting; stopping this run early.");
        await crawler.autoscaledPool?.abort();
      }
    }
    if (kind === "search") {
      rec.httpStatus = status;
      rec.outcome = pageClass;
      if (pageClass === "results" && maxDetails > 0) {
        for (const url of detailLinks(html, maxDetails)) {
          await crawler.addRequests([
            { url, uniqueKey: `${leadId}:${url}`, userData: { leadId, kind: "detail" } },
          ]);
        }
      }
      return;
    }

    // Detail page: a blocked detail page marks the lead blocked too.
    if (pageClass === "blocked") {
      rec.outcome = "blocked";
      return;
    }
    const text = await page.innerText("body").catch(() => "");
    const phones = phoneDigits(text).slice(0, 5);
    const name = (
      await page
        .locator("h1")
        .first()
        .innerText()
        .catch(() => "")
    ).trim();
    rec.phones += phones.length;
    rec.candidates.push({
      name: name.slice(0, 120),
      age: null,
      places: [],
      phones: phones.map((digits) => ({
        digits,
        formatted: `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`,
        kind: null,
      })),
      emails: [],
      addresses: [],
    });
  },
  async failedRequestHandler({ request }, error) {
    const rec = record(request.userData.leadId);
    if (request.userData.kind === "search") rec.outcome = "error";
    rec.error = String(error?.message ?? error).slice(0, 200);
  },
});

const requests = [];
for (const lead of leads) {
  const url = searchUrl(lead);
  if (!lead?.leadId || !url) continue;
  record(lead.leadId);
  requests.push({
    url,
    uniqueKey: `${lead.leadId}:search`,
    userData: { leadId: lead.leadId, kind: "search" },
  });
}
if (allResting) {
  log.warning("All proxies are resting; no pages loaded this run.");
} else {
  await crawler.run(requests);
}

const STATUS = { results: "found", no_results: "not_found", blocked: "blocked" };
const all = [...results.values()];
if (allResting) {
  for (const r of all) {
    if (r.outcome === "error" && !r.httpStatus) {
      r.outcome = "blocked";
      r.error = "All proxies are resting after blocks";
    }
  }
}
for (const r of all) {
  const status =
    r.outcome === "results" && r.candidates.length === 0 && maxDetails > 0
      ? "error"
      : (STATUS[r.outcome] ?? "error");
  await Actor.pushData({
    leadId: r.leadId,
    status,
    candidates: status === "found" ? r.candidates : [],
    error: status === "error" ? (r.error ?? `page was ${r.outcome}`) : null,
    metrics: {
      outcome: r.outcome,
      ms: r.ms,
      bytes: r.bytes,
      httpStatus: r.httpStatus,
      phones: r.phones,
    },
  });
}

const summary = { ...summarize(all), proxies: proxyStats, stoppedEarly: allResting };
await Actor.setValue("SPIKE_SUMMARY", summary);
log.info("Spike summary", summary);
await Actor.exit();
