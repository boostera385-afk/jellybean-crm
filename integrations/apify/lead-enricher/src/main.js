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
import { Actor, log } from "apify";
import { PlaywrightCrawler } from "crawlee";
import { classifyPage, detailLinks, phoneDigits, searchUrl, summarize } from "./search.js";

await Actor.init();

const input = (await Actor.getInput()) ?? {};
const leads = Array.isArray(input.leads) ? input.leads.slice(0, 50) : [];
const maxDetails = Math.min(Math.max(Number(input.maxDetails ?? 1), 0), 3);
const saveSamples = input.saveSamples === true;
const proxyUrl = process.env.PROXY_URL;

if (!proxyUrl) {
  await Actor.fail("PROXY_URL is not set (Actor environment variable, secret).");
}

const proxyConfiguration = await Actor.createProxyConfiguration({ proxyUrls: [proxyUrl] });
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
  maxConcurrency: 2,
  maxRequestRetries: 1,
  navigationTimeoutSecs: 45,
  requestHandlerTimeoutSecs: 60,
  useSessionPool: true,
  persistCookiesPerSession: true,
  launchContext: { launchOptions: { headless: true } },
  preNavigationHooks: [
    async ({ page, request }) => {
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
  async requestHandler({ page, request, response }) {
    const { leadId, kind } = request.userData;
    const rec = record(leadId);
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
await crawler.run(requests);

const STATUS = { results: "found", no_results: "not_found", blocked: "blocked" };
const all = [...results.values()];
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

const summary = summarize(all);
await Actor.setValue("SPIKE_SUMMARY", summary);
log.info("Spike summary", summary);
await Actor.exit();
