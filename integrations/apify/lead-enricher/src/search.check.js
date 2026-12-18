import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyPage, detailLinks, phoneDigits, searchUrl, summarize } from "./search.js";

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
