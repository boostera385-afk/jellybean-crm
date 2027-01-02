import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BLOCK_REST_MS,
  CONNECT_REST_MS,
  isProxyConnectError,
  labelFor,
  loadRestState,
  ProxyPool,
  proxyKey,
} from "./proxies.js";

const A = "socks5://user:pass@a.example:1000";
const B = "socks5://user:pass@b.example:1000";
const C = "socks5://user:pass@c.example:1000";

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}

test("hands out healthy proxies in turn", () => {
  const pool = new ProxyPool([A, B, C]);
  assert.deepEqual([pool.next(), pool.next(), pool.next(), pool.next()], [A, B, C, A]);
});

test("never hands out a resting proxy, and returns null (not a fallback) when all rest", () => {
  const c = clock();
  const pool = new ProxyPool([A, B], { now: c.now });
  pool.blocked(A, "title:just-a-moment");
  assert.deepEqual([pool.next(), pool.next(), pool.next()], [B, B, B]);
  pool.blocked(B, "status:403");
  assert.equal(pool.next(), null);
  assert.equal(pool.healthy().length, 0);
});

test("a blocked proxy rests 45 minutes, a failed connection 10 minutes", () => {
  const c = clock();
  const pool = new ProxyPool([A, B], { now: c.now });
  pool.blocked(A, "status:403");
  pool.connectFailed(B);
  c.advance(CONNECT_REST_MS + 1);
  assert.deepEqual(pool.healthy(), [B]);
  c.advance(BLOCK_REST_MS - CONNECT_REST_MS);
  assert.deepEqual(pool.healthy(), [A, B]);
});

test("a longer rest is never shortened by a later, shorter one", () => {
  const c = clock();
  const pool = new ProxyPool([A], { now: c.now });
  pool.blocked(A, "status:403");
  pool.connectFailed(A);
  c.advance(CONNECT_REST_MS + 1);
  assert.equal(pool.isResting(A), true);
});

test("resumeAt is the earliest end, and only when nothing is healthy", () => {
  const c = clock();
  const pool = new ProxyPool([A, B], { now: c.now });
  pool.blocked(A, "x");
  assert.equal(pool.resumeAt(), null);
  pool.connectFailed(B);
  assert.equal(pool.resumeAt(), c.now() + CONNECT_REST_MS);
});

test("saved state uses hash keys, never proxy URLs or logins", () => {
  const c = clock();
  const pool = new ProxyPool([A, B], { now: c.now });
  pool.blocked(A, "status:403");
  const saved = pool.saveState();
  assert.deepEqual(Object.keys(saved), [proxyKey(A)]);
  assert.doesNotMatch(JSON.stringify(saved), /pass|example/);
  // A new pool (next run) keeps the rest.
  const next = new ProxyPool([A, B], { rest: saved, now: c.now });
  assert.equal(next.isResting(A), true);
  assert.equal(next.isResting(B), false);
});

test("reads the spike's old URL-keyed format and drops its URLs", () => {
  const c = clock();
  const state = loadRestState({ [A]: c.now() + 5000, junk: 1, [proxyKey(B)]: c.now() + 1 }, [A]);
  assert.deepEqual(Object.keys(state).sort(), [proxyKey(A), proxyKey(B)].sort());
  assert.doesNotMatch(JSON.stringify(state), /example/);
});

test("expired rests are not saved again", () => {
  const c = clock();
  const pool = new ProxyPool([A], { now: c.now });
  pool.connectFailed(A);
  c.advance(CONNECT_REST_MS + 1);
  assert.deepEqual(pool.saveState(), {});
});

test("labels and stats never contain the login", () => {
  const pool = new ProxyPool([A]);
  pool.page(A, 2048);
  pool.blocked(A, "x");
  const label = labelFor(A, 0);
  assert.match(label, /^proxy1#[0-9a-f]{6}$/);
  assert.deepEqual(pool.stats[label], { pages: 1, blocked: 1, connectFailures: 0, bytes: 2048 });
  assert.equal(pool.label("socks5://other:1"), "unknown-proxy");
});

test("an empty proxy list gives nothing (the caller must stop)", () => {
  const pool = new ProxyPool([]);
  assert.equal(pool.next(), null);
});

test("recognises proxy connection failures", () => {
  for (const msg of [
    "page.goto: net::ERR_PROXY_CONNECTION_FAILED at http://x",
    "net::ERR_TUNNEL_CONNECTION_FAILED",
    "net::ERR_SOCKS_CONNECTION_FAILED",
    "Proxy responded with 407 Proxy Authentication Required",
  ]) {
    assert.equal(isProxyConnectError(new Error(msg)), true, msg);
  }
  for (const msg of [
    "Navigation timeout of 45000 ms exceeded",
    "HTTP 500",
    "net::ERR_NAME_NOT_RESOLVED",
  ]) {
    assert.equal(isProxyConnectError(new Error(msg)), false, msg);
  }
});
