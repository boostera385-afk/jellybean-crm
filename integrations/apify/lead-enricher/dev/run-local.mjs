#!/usr/bin/env node
// Local development runner for the lead enricher. Windows, Linux or macOS.
//
//   node dev/run-local.mjs                       # dry run with dev/leads.sample.json
//   node dev/run-local.mjs --leads my.json       # dry run with your test leads
//   node dev/run-local.mjs --out some/dir        # output elsewhere (default dev/out)
//
// A dry run validates the leads, builds each search URL and writes the plan to
// dev/out/results.sqlite plus dev/out/<run-id>/results.{json,csv} and run.log.
// It loads no web page: nothing is sent to TruePeopleSearch, Apify or Supabase.
// Live runs come in a later phase and need separate approval.
//
// Before anything else it checks the environment (shell + .env.dev) and stops
// if any Supabase, CRM webhook or production lookup setting is present.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { assertDevSafe, parseEnvFile } from "../src/config.js";
import { prepareLeads } from "../src/leads.js";
import { exportRun, openStore } from "./store.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function fail(message, code = 1) {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

const { values: args } = parseArgs({
  options: {
    leads: { type: "string", default: path.join(ROOT, "dev", "leads.sample.json") },
    out: { type: "string", default: path.join(ROOT, "dev", "out") },
    env: { type: "string", default: path.join(ROOT, ".env.dev") },
    live: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (args.help) {
  process.stdout.write(
    "Usage: node dev/run-local.mjs [--leads file.json] [--out dir] [--env .env.dev]\n",
  );
  process.exit(0);
}

// 1. Safety first: shell environment plus the optional .env.dev file.
const fileEnv = fs.existsSync(args.env) ? parseEnvFile(fs.readFileSync(args.env, "utf8")) : {};
try {
  assertDevSafe({ ...process.env, ...fileEnv });
} catch (error) {
  fail(error.message, 3);
}

if (args.live) {
  fail("Live runs are not available yet: they arrive in a later phase and need approval.", 2);
}

// 2. Leads.
let input;
try {
  input = JSON.parse(fs.readFileSync(args.leads, "utf8"));
} catch (error) {
  fail(`Could not read leads from ${args.leads}: ${error.message}`);
}
const { leads, rejected } = prepareLeads(Array.isArray(input) ? input : input?.leads);

// 3. Plan the run and store it locally.
const startedAt = new Date();
const runId = `dev-${startedAt.toISOString().replace(/[-:]/g, "").replace(/\..*/, "")}`;
const runDir = path.join(args.out, runId);
fs.mkdirSync(runDir, { recursive: true });
const logLines = [];
const log = (line) => {
  logLines.push(`${new Date().toISOString()} ${line}`);
  process.stdout.write(`${line}\n`);
};

const store = await openStore(path.join(args.out, "results.sqlite"));
try {
  store.startRun({
    runId,
    startedAt: startedAt.toISOString(),
    mode: "dry-run",
    leadsFile: path.basename(args.leads),
  });
  log(`Run ${runId}: dry run, ${leads.length} lead(s) planned, ${rejected.length} rejected.`);
  for (const lead of leads) {
    store.addResult(runId, { leadId: lead.leadId, status: "planned", searchUrl: lead.searchUrl });
  }
  for (const r of rejected) {
    // A repeat or missing id is stored under its input position (#n), so it
    // never collides with the lead that was planned under the same id.
    store.addResult(runId, {
      leadId: r.leadId && r.reason !== "duplicate_lead_id" ? r.leadId : `#${r.index}`,
      status: "rejected",
      error: r.reason,
    });
    log(`Rejected input #${r.index}: ${r.reason}`);
  }
  const summary = { planned: leads.length, rejected: rejected.length, pagesLoaded: 0 };
  const finishedAt = new Date().toISOString();
  store.finishRun(runId, finishedAt, summary);

  const results = store.results(runId).map((row) => ({
    leadId: row.lead_id,
    status: row.status,
    searchUrl: row.search_url,
    candidates: JSON.parse(row.candidates),
    error: row.error,
    ms: row.ms,
    bytes: row.bytes,
  }));
  const { jsonPath, csvPath } = exportRun(
    runDir,
    { runId, mode: "dry-run", startedAt: startedAt.toISOString(), finishedAt, summary },
    results,
  );
  log(`Wrote ${path.relative(ROOT, jsonPath)} and ${path.relative(ROOT, csvPath)}.`);
} finally {
  store.close();
  fs.writeFileSync(path.join(runDir, "run.log"), `${logLines.join("\n")}\n`);
}
