import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyPage,
  detailLinks,
  healthyProxies,
  parseProxyList,
  phoneDigits,
  proxyLabel,
  searchUrl,
  summarize,
} from "./search.js";

test("builds the same search URL as the CRM", () => {
  assert.equal(
    searchUrl({ name: "Jane Doe", location: "Austin, TX" }),
    "https://www.truepeoplesearch.com/results?name=Jane%20Doe&citystatezip=Austin%2C%20TX",
  );
  assert.equal(
    searchUrl({ name: "Jane Doe" }),
    "https://www.truepeoplesearch.com/results?name=Jane%20Doe",
  );
  assert.equal(searchUrl({ name: " " }), null);
});

test("counts bot checks and denials as blocked", () => {
  assert.equal(classifyPage({ status: 403, title: "", html: "" }), "blocked");
  assert.equal(classifyPage({ status: 200, title: "Just a moment...", html: "" }), "blocked");
  assert.equal(
    classifyPage({ status: 200, title: "x", html: '<div class="cf-turnstile">' }),
    "blocked",
  );
});

test("tells results from no results", () => {
  assert.equal(
    classifyPage({ status: 200, title: "x", html: '<a href="/find/person/abc123">Jane</a>' }),
    "results",
  );
  assert.equal(
    classifyPage({
      status: 200,
      title: "x",
      html: "We could not find any records for that search",
    }),
    "no_results",
  );
  assert.equal(classifyPage({ status: 200, title: "x", html: "<p>hello</p>" }), "unknown");
});

test("finds detail links once each, up to the limit", () => {
  const html =
    '<a href="/find/person/a1?x=1">A</a><a href="/find/person/a1">A</a><a href="/find/person/b2">B</a><a href="/find/person/c3">C</a>';
  assert.deepEqual(detailLinks(html, 2), [
    "https://www.truepeoplesearch.com/find/person/a1",
    "https://www.truepeoplesearch.com/find/person/b2",
  ]);
});

test("reads US numbers in common formats", () => {
  assert.deepEqual(phoneDigits("Call (512) 867-5309 or 603.442.0199, not 123-456-7890"), [
    "5128675309",
    "6034420199",
  ]);
});

test("summarizes without personal data", () => {
  const s = summarize([
    { outcome: "results", ms: 4000, bytes: 1024 * 1024, phones: 2 },
    { outcome: "blocked", ms: 2000, bytes: 0, phones: 0 },
  ]);
  assert.deepEqual(s, {
    leads: 2,
    results: 1,
    noResults: 0,
    blocked: 1,
    unknown: 0,
    errors: 0,
    blockedPct: 50,
    withPhones: 1,
    avgSeconds: 3,
    avgKB: 512,
    totalMB: 1,
  });
});

test("reads the provider proxy format as SOCKS5 and keeps full URLs", () => {
  assert.deepEqual(
    parseProxyList(
      "h1.example:1000:user1:p@ss\n socks5h://u:p@h2.example:2000 , http://h3.example:3000\n\nh1.example:1000:user1:p@ss",
    ),
    [
      "socks5://user1:p%40ss@h1.example:1000",
      "socks5://u:p@h2.example:2000",
      "http://h3.example:3000",
    ],
  );
  assert.deepEqual(parseProxyList(""), []);
});

test("labels proxies without their login", () => {
  assert.equal(proxyLabel("socks5://user:secret@abcdef.example:1000", 0), "proxy1@abcd…");
});

test("rests a blocked proxy until its time is up", () => {
  const urls = ["a", "b", "c"];
  assert.deepEqual(healthyProxies(urls, { a: 2000, b: 500 }, 1000), ["b", "c"]);
});
