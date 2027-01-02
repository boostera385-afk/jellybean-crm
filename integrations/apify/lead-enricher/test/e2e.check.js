// Offline end-to-end tests: the real crawler (src/enrich.js: Crawlee +
// Playwright + installed Chrome) against mock proxies on 127.0.0.1 that serve
// made-up pages for the fake host http://tps.test. Nothing leaves this machine:
// tps.test does not exist, so a page loaded without a proxy would fail.
//
//   npm run test:e2e        (needs `npm ci` and Google Chrome installed)
//
// Not part of `npm test` (CI runs that without installing anything).
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import { after, before, test } from "node:test";
import { log as crawleeLog } from "crawlee";
import { Server } from "proxy-chain";
import { localCrawleeConfig, runEnrichment } from "../src/enrich.js";
import { prepareLeads } from "../src/leads.js";
import { proxyKey } from "../src/proxies.js";

const ORIGIN = "http://tps.test";
const CHROME_PATHS = [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];
const hasChrome = CHROME_PATHS.some((p) => fs.existsSync(p));
const skip = hasChrome ? false : "Google Chrome is not installed";

crawleeLog.setLevel(crawleeLog.LEVELS.OFF);
const quiet = { info() {}, warning() {}, warn() {} };

// ---------------------------------------------------------------- mock site

const PAGES = {
  "Found Person": '<a href="/find/person/pfound">Found Person</a>',
  "Decoy Person": '<a href="/find/person/pdecoy">Decoy Person</a>',
  "Nobody Here": "<p>We could not find any records for that search.</p>",
};
const PERSON = {
  pfound: "<h1>Found Person</h1><p>Phone: (212) 867-5309 Wireless</p>",
  pdecoy: "<h1>Decoy Person</h1><p>(212) 555-0123</p><p>(312) 555-0199</p>",
};

function html(title, body) {
  return `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;
}

function sitePage(url) {
  const u = new URL(url);
  if (u.pathname === "/results") {
    const name = u.searchParams.get("name");
    return { statusCode: 200, body: html(`${name} | TPS`, PAGES[name] ?? "<p>?</p>") };
  }
  const m = u.pathname.match(/^\/find\/person\/(\w+)$/);
  if (m && PERSON[m[1]]) return { statusCode: 200, body: html("Person", PERSON[m[1]]) };
  return { statusCode: 404, body: html("Not found", "") };
}

/** A mock proxy: "good" serves the site; "challenge" and "forbidden" block. */
async function mockProxy(mode) {
  const hits = [];
  const server = new Server({
    port: 0,
    host: "127.0.0.1",
    prepareRequestFunction: ({ request, isHttp }) => {
      if (!isHttp) return { failMsg: "No HTTPS in tests", failStatusCode: 502 };
      const url = request.url;
      // Count site pages only (Chrome also sends its own background requests,
      // which these mock proxies answer locally too).
      if (new URL(url).hostname === "tps.test" && !url.includes("favicon")) {
        hits.push(new URL(url).pathname);
      }
      return {
        customResponseFunction: () => {
          if (mode === "challenge") {
            return {
              statusCode: 200,
              headers: { "content-type": "text/html" },
              body: html("Just a moment...", '<div class="cf-turnstile"></div>'),
            };
          }
          if (mode === "broken") {
            return {
              statusCode: 500,
              headers: { "content-type": "text/html" },
              body: html("500", ""),
            };
          }
          if (mode === "forbidden") {
            return {
              statusCode: 403,
              headers: { "content-type": "text/html" },
              body: html("403", ""),
            };
          }
          const page = sitePage(url);
          return { ...page, headers: { "content-type": "text/html" } };
        },
      };
    },
  });
  await server.listen();
  return { url: `http://127.0.0.1:${server.port}`, hits, close: () => server.close(true) };
}

/** A port nobody listens on: connecting to it as a proxy fails. */
async function deadProxyUrl() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return `http://127.0.0.1:${port}`;
}

let good;
let challenge;
let forbidden;
let broken;
before(async () => {
  if (skip) return;
  [good, challenge, forbidden, broken] = await Promise.all([
    mockProxy("good"),
    mockProxy("challenge"),
    mockProxy("forbidden"),
    mockProxy("broken"),
  ]);
});
after(async () => {
  await Promise.all([good, challenge, forbidden, broken].filter(Boolean).map((p) => p.close()));
});

let run = 0;
async function enrich(names, proxyUrls, extra = {}) {
  run += 1;
  const input = names.map((name, i) => ({ leadId: `r${run}-${i + 1}`, name }));
  const { leads } = prepareLeads(input, 50, ORIGIN);
  const result = await runEnrichment({
    leads,
    proxyUrls,
    origin: ORIGIN,
    delayMs: [0, 0],
    maxConcurrency: 1,
    navigationTimeoutSecs: 15,
    requestHandlerTimeoutSecs: 20,
    launchOptions: {
      headless: true,
      channel: "chrome",
      args: [
        "--disable-background-networking",
        "--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable",
      ],
    },
    crawleeConfig: localCrawleeConfig(),
    log: quiet,
    ...extra,
  });
  const by = Object.fromEntries(result.items.map((it, i) => [names[i], it]));
  return { ...result, by };
}

test(
  "success, not found and a fake (555-01xx) profile through a working proxy",
  { skip, timeout: 120_000 },
  async () => {
    const { by, summary } = await enrich(
      ["Found Person", "Nobody Here", "Decoy Person"],
      [good.url],
    );
    assert.equal(by["Found Person"].outcome, "success");
    assert.equal(by["Found Person"].status, "found");
    assert.deepEqual(
      by["Found Person"].candidates.map((c) => [c.name, c.phones.map((p) => p.digits)]),
      [["Found Person", ["2128675309"]]],
    );
    assert.equal(by["Nobody Here"].outcome, "not_found");
    assert.deepEqual(
      [by["Decoy Person"].outcome, by["Decoy Person"].reason],
      ["blocked", "decoy:555-01xx"],
    );
    assert.deepEqual(by["Decoy Person"].candidates, []);
    // Diagnostics name the rule and hold no names or query strings.
    const pages = by["Found Person"].metrics.pages;
    assert.deepEqual(
      pages.map((p) => [p.kind, p.pageClass, p.path, p.title]),
      [
        ["search", "results", "/results", null],
        ["detail", "results", "/find/person/:id", null],
      ],
    );
    assert.equal(summary.pagesLoaded, 5);
  },
);

test(
  "a 403 is classified by our rules (not retried by Crawlee) and that proxy rests",
  { skip, timeout: 120_000 },
  async () => {
    forbidden.hits.length = 0;
    const { items, restState, summary } = await enrich(
      ["Found Person", "Nobody Here", "Found Person"],
      [forbidden.url, good.url],
    );
    // Lead 1 hits the 403 proxy; leads 2 and 3 go to the other one.
    assert.deepEqual(
      items.map((i) => [i.outcome, i.reason]),
      [
        ["blocked", "status:403"],
        ["not_found", null],
        ["success", null],
      ],
    );
    assert.equal(forbidden.hits.length, 1, "the blocked proxy was used again");
    assert.equal(summary.retries, 0);
    assert.match(restState[proxyKey(forbidden.url)].reason, /^blocked:status:403$/);
  },
);

test(
  "when every proxy is blocked the run stops: the rest are not_attempted, not blocked",
  { skip, timeout: 120_000 },
  async () => {
    challenge.hits.length = 0;
    const { items, summary, resumeAt } = await enrich(
      ["Found Person", "Nobody Here", "Decoy Person"],
      [challenge.url],
    );
    assert.deepEqual(
      items.map((i) => [i.outcome, i.reason]),
      [
        ["blocked", "title:just-a-moment"],
        ["not_attempted", "stopped_before_search"],
        ["not_attempted", "stopped_before_search"],
      ],
    );
    assert.deepEqual(
      items.map((i) => i.status),
      ["blocked", "not_attempted", "not_attempted"],
    );
    assert.equal(challenge.hits.length, 1, "kept loading pages after every proxy was resting");
    assert.equal(summary.stoppedEarly, true);
    assert.ok(resumeAt > Date.now());
  },
);

test(
  "resting proxies are never used and nothing loads without a proxy",
  { skip, timeout: 60_000 },
  async () => {
    good.hits.length = 0;
    const rest = { [proxyKey(good.url)]: { until: Date.now() + 60_000, reason: "blocked:test" } };
    const { items, summary } = await enrich(["Found Person", "Nobody Here"], [good.url], {
      restState: rest,
    });
    assert.deepEqual(
      items.map((i) => [i.outcome, i.reason]),
      [
        ["not_attempted", "no_healthy_proxy"],
        ["not_attempted", "no_healthy_proxy"],
      ],
    );
    assert.equal(good.hits.length, 0);
    assert.equal(summary.pagesLoaded, 0);
  },
);

test(
  "a proxy that cannot connect rests 10 min and the page moves to the next proxy for free",
  { skip, timeout: 120_000 },
  async () => {
    const dead = await deadProxyUrl();
    const { by, restState, summary } = await enrich(["Found Person"], [dead, good.url]);
    assert.equal(by["Found Person"].outcome, "success");
    assert.equal(restState[proxyKey(dead)].reason, "connect_failed");
    const restMin = (restState[proxyKey(dead)].until - Date.now()) / 60_000;
    assert.ok(restMin > 9 && restMin <= 10, `rest was ${restMin} min`);
    assert.equal(summary.retries, 0);
  },
);

test(
  "only dead proxies: the lead is not_attempted (no site answer), not failed",
  { skip, timeout: 120_000 },
  async () => {
    const dead = await deadProxyUrl();
    const { items } = await enrich(["Found Person"], [dead]);
    assert.equal(items[0].outcome, "not_attempted");
    assert.equal(items[0].status, "not_attempted");
  },
);

test(
  "a server error is retried once, then the lead is failed with the status as reason",
  { skip, timeout: 120_000 },
  async () => {
    broken.hits.length = 0;
    const { items, summary, restState } = await enrich(["Found Person"], [broken.url]);
    assert.deepEqual(
      [items[0].outcome, items[0].reason, items[0].status],
      ["failed", "status:500", "error"],
    );
    assert.equal(broken.hits.length, 2, "expected exactly one retry");
    assert.equal(summary.retries, 1);
    assert.deepEqual(restState, {}, "a server error is not the proxy's fault");
  },
);
