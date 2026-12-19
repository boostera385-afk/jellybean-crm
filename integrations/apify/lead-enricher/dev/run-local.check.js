// Runs dev/run-local.mjs as a child process with a minimal environment, the
// way a developer would, and checks its output and its refusals.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNNER = path.join(ROOT, "dev", "run-local.mjs");

/** Only what Node needs to start on Windows and Linux; nothing from the shell. */
function baseEnv(extra = {}) {
  const env = {};
  for (const k of ["SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR"]) {
    if (process.env[k]) env[k] = process.env[k];
  }
  return { ...env, ...extra };
}

function run(args, env = baseEnv()) {
  return spawnSync(process.execPath, ["--no-warnings", RUNNER, ...args], {
    env,
    encoding: "utf8",
  });
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "enricher-run-"));
}

test("a dry run writes SQLite, JSON, CSV and a log, and loads nothing", async () => {
  const out = tmpDir();
  const missingEnv = path.join(out, "no.env");
  const res = run(["--out", out, "--env", missingEnv]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /dry run, 4 lead\(s\) planned, 2 rejected/);

  const [runDir] = fs.readdirSync(out).filter((n) => n.startsWith("dev-"));
  const json = JSON.parse(fs.readFileSync(path.join(out, runDir, "results.json"), "utf8"));
  assert.equal(json.mode, "dry-run");
  assert.equal(json.summary.pagesLoaded, 0);
  // The repeated test-0002 is reported under its input position, so it does
  // not collide with the planned test-0002 in the results table.
  assert.deepEqual(
    json.results.map((r) => [r.leadId, r.status, r.error]),
    [
      ["test-0001", "planned", null],
      ["test-0002", "planned", null],
      ["test-0003", "planned", null],
      ["test-0004", "planned", null],
      ["#4", "rejected", "duplicate_lead_id"],
      ["test-0005", "rejected", "no_name"],
    ],
  );
  assert.ok(fs.existsSync(path.join(out, runDir, "results.csv")));
  assert.ok(fs.existsSync(path.join(out, runDir, "run.log")));

  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(out, "results.sqlite"));
  const { n } = db.prepare("SELECT count(*) AS n FROM results").get();
  db.close();
  assert.equal(n, json.results.length);
});

test("refuses to start with a Supabase setting in the shell, and writes nothing", () => {
  const out = tmpDir();
  const res = run(["--out", out], baseEnv({ SUPABASE_SERVICE_ROLE_KEY: "do-not-print-me" }));
  assert.equal(res.status, 3);
  assert.match(res.stderr, /SUPABASE_SERVICE_ROLE_KEY/);
  assert.doesNotMatch(res.stderr + res.stdout, /do-not-print-me/);
  assert.deepEqual(fs.readdirSync(out), []);
});

test("refuses to start when .env.dev points at the production project", () => {
  const out = tmpDir();
  const envFile = path.join(out, ".env.dev");
  fs.writeFileSync(envFile, "SOME_URL=https://fjscqsatzsmfivpczaud.supabase.co\n");
  const res = run(["--out", out, "--env", envFile]);
  assert.equal(res.status, 3);
  assert.match(res.stderr, /SOME_URL/);
  assert.deepEqual(fs.readdirSync(out), [".env.dev"]);
});

test("a live run is refused without the explicit approval switch", () => {
  const out = tmpDir();
  const envFile = path.join(out, ".env.dev");
  fs.writeFileSync(envFile, "PROXY_URL=socks5://u:p@127.0.0.1:9\n");
  const res = run(["--out", out, "--env", envFile, "--live"]);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /need separate approval/);
  assert.deepEqual(fs.readdirSync(out), [".env.dev"]);
});

test("an approved live run still refuses to start without proxies", () => {
  const out = tmpDir();
  const res = run(
    ["--out", out, "--env", path.join(out, "none"), "--live"],
    baseEnv({ ENRICHER_LIVE_APPROVED: "yes" }),
  );
  assert.equal(res.status, 2);
  assert.match(res.stderr, /need PROXY_URL/);
  assert.deepEqual(fs.readdirSync(out), []);
});

test("the proxy login is never printed", () => {
  const out = tmpDir();
  const envFile = path.join(out, ".env.dev");
  fs.writeFileSync(envFile, "PROXY_URL=socks5://user:secret-pass@127.0.0.1:9\n");
  const res = run(["--out", out, "--env", envFile, "--live"]);
  assert.doesNotMatch(res.stdout + res.stderr, /secret-pass/);
});
