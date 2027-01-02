// Classification rules with their reasons (src/search.js), including the
// false positive found in the audit: Cloudflare's challenge-platform script
// on an ordinary results page.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classifyPage,
  classifyPageDetailed,
  detailLinks,
  isDecoyProfile,
  isFictionalNumber,
  pageDiagnostic,
  safePath,
  searchUrl,
} from "./search.js";

const RESULTS_HTML = '<a href="/find/person/px1">Jane</a>';
const page = (over = {}) => ({
  status: 200,
  title: "Results",
  html: RESULTS_HTML,
  url: "https://www.truepeoplesearch.com/results?name=Jane%20Doe",
  headers: {},
  ...over,
});
const verdict = (over) => classifyPageDetailed(page(over));

test("block status codes, with the code as the reason", () => {
  for (const status of [401, 403, 429, 503]) {
    assert.deepEqual(verdict({ status }), { pageClass: "blocked", rule: `status:${status}` });
  }
});

test("Cloudflare's cf-mitigated header marks a challenge even with HTTP 200", () => {
  assert.deepEqual(verdict({ headers: { "cf-mitigated": "challenge" } }), {
    pageClass: "blocked",
    rule: "header:cf-mitigated",
  });
  const map = new Map([["cf-mitigated", "challenge"]]);
  assert.equal(verdict({ headers: { get: (k) => map.get(k) } }).rule, "header:cf-mitigated");
});

test("a redirect to a captcha path is a block", () => {
  assert.deepEqual(verdict({ url: "https://www.truepeoplesearch.com/InternalCaptcha?x=1" }), {
    pageClass: "blocked",
    rule: "url:captcha",
  });
});

test("block titles and strong page markers each name their rule", () => {
  assert.equal(verdict({ title: "Just a moment..." }).rule, "title:just-a-moment");
  assert.equal(verdict({ title: "Access denied" }).rule, "title:access-denied");
  assert.equal(verdict({ html: '<div class="cf-turnstile"></div>' }).rule, "marker:cf-turnstile");
  assert.equal(verdict({ html: '<div class="g-recaptcha">' }).rule, "marker:g-recaptcha");
  assert.equal(verdict({ html: "Please verify you are human" }).rule, "marker:verify-human");
});

test("FALSE POSITIVE FIX: challenge-platform on a normal results page is results", () => {
  const html = `<script src="/cdn-cgi/challenge-platform/scripts/x.js"></script>${RESULTS_HTML}`;
  assert.deepEqual(verdict({ html }), { pageClass: "results", rule: "link:find-person" });
  const none = '<script src="/cdn-cgi/challenge-platform/x.js"></script>No records found';
  assert.equal(verdict({ html: none }).pageClass, "no_results");
});

test("challenge-platform alone (no content) still counts as a block", () => {
  assert.deepEqual(verdict({ html: '<script src="/cdn-cgi/challenge-platform/x.js"></script>' }), {
    pageClass: "blocked",
    rule: "marker:challenge-platform",
  });
});

test("other HTTP errors are errors, not blocks", () => {
  assert.deepEqual(verdict({ status: 404 }), { pageClass: "error", rule: "status:404" });
  assert.deepEqual(verdict({ status: 500 }), { pageClass: "error", rule: "status:500" });
  assert.equal(classifyPage(page({ status: 404 })), "unknown"); // old API unchanged
});

test("no records, results and unrecognised pages", () => {
  assert.equal(verdict({ html: "We could not find any records" }).pageClass, "no_results");
  assert.equal(verdict({}).pageClass, "results");
  assert.deepEqual(verdict({ html: "<p>hello</p>" }), {
    pageClass: "unknown",
    rule: "no-known-content",
  });
});

test("safe paths drop the query and person ids", () => {
  assert.equal(safePath("https://x.example/results?name=Jane%20Doe"), "/results");
  assert.equal(safePath("https://x.example/find/person/p123abc"), "/find/person/:id");
  assert.equal(safePath("not a url"), null);
});

test("diagnostics keep a title only for blocked/error/unknown pages", () => {
  const base = {
    kind: "search",
    status: 200,
    url: "https://x.example/results?name=Jane%20Doe",
    headers: {},
    proxy: "proxy1#abc123",
    ms: 5,
    bytes: 9,
  };
  const ok = pageDiagnostic({
    ...base,
    title: "Jane Doe in Austin",
    verdict: { pageClass: "results", rule: "link:find-person" },
  });
  assert.equal(ok.title, null);
  assert.equal(ok.path, "/results");
  assert.doesNotMatch(JSON.stringify(ok), /Jane/);
  const blocked = pageDiagnostic({
    ...base,
    title: "Just a moment...",
    headers: { "cf-mitigated": "challenge" },
    verdict: { pageClass: "blocked", rule: "header:cf-mitigated" },
  });
  assert.equal(blocked.title, "Just a moment...");
  assert.equal(blocked.cfMitigated, "challenge");
});

test("fictional 555-01xx numbers and fake profiles", () => {
  assert.equal(isFictionalNumber("2125550123"), true);
  assert.equal(isFictionalNumber("2125550200"), false);
  assert.equal(isDecoyProfile(["2125550123", "3125550199"]), true);
  assert.equal(isDecoyProfile(["2125550123", "2128675309"]), false);
  assert.equal(isDecoyProfile([]), false);
});

test("search and person URLs can point at a test origin", () => {
  assert.equal(
    searchUrl({ name: "Jane Doe", location: "Austin, TX" }, "http://tps.test"),
    "http://tps.test/results?name=Jane%20Doe&citystatezip=Austin%2C%20TX",
  );
  assert.deepEqual(detailLinks(RESULTS_HTML, 3, "http://tps.test"), [
    "http://tps.test/find/person/px1",
  ]);
});
