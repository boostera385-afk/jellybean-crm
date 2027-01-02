import assert from "node:assert/strict";
import { test } from "node:test";
import { assertDevSafe, parseEnvFile, unsafeSettings } from "./config.js";

test("a clean environment is safe", () => {
  assert.deepEqual(unsafeSettings({ PATH: "/usr/bin", PROXY_URL: "socks5://h:1", HOME: "/x" }), []);
  assert.doesNotThrow(() => assertDevSafe({ PATH: "/usr/bin" }));
});

test("refuses Supabase, webhook and production lookup settings by name", () => {
  const env = {
    SUPABASE_URL: "x",
    SUPABASE_SERVICE_ROLE_KEY: "x",
    VITE_SUPABASE_PUBLISHABLE_KEY: "x",
    MY_SERVICE_ROLE: "x",
    DATABASE_URL: "x",
    LEAD_ENRICHMENT_KEY: "x",
    LEAD_ENRICHMENT_MONTHLY_LIMIT: "x",
    APIFY_WEBHOOK_SECRET: "x",
    APIFY_TOKEN: "x",
    APIFY_ACTOR_ID: "x",
    SCRAPER_MODE: "x",
    PATH: "/usr/bin",
  };
  assert.deepEqual(
    unsafeSettings(env),
    Object.keys(env)
      .filter((k) => k !== "PATH")
      .sort(),
  );
});

test("refuses values that point at Supabase or a CRM function, whatever the name", () => {
  assert.deepEqual(
    unsafeSettings({
      A: "https://fjscqsatzsmfivpczaud.supabase.co",
      B: "https://example.supabase.co/rest/v1",
      C: "https://host.example/functions/v1/apify-webhook",
      D: "postgres://u@db.fjscqsatzsmfivpczaud.example:5432/postgres",
      E: "https://example.com",
    }),
    ["A", "B", "C", "D"],
  );
});

test("the error names the variables but never prints their values", () => {
  assert.throws(
    () => assertDevSafe({ SUPABASE_SERVICE_ROLE_KEY: "super-secret-value" }),
    (error) =>
      error.message.includes("SUPABASE_SERVICE_ROLE_KEY") &&
      !error.message.includes("super-secret-value"),
  );
});

test("parses .env files: comments, quotes, CRLF, bad lines", () => {
  assert.deepEqual(
    parseEnvFile("# note\r\nPROXY_URL=\"socks5://u:p@h:1\"\r\nEMPTY=\nbad line\n=x\nX='y'\n"),
    { PROXY_URL: "socks5://u:p@h:1", EMPTY: "", X: "y" },
  );
  assert.deepEqual(parseEnvFile(undefined), {});
});
