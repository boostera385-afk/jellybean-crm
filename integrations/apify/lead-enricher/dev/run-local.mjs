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
//
// Live mode (--live) loads pages through the proxies in PROXY_URL with the
// same code the Apify Actor uses (src/enrich.js). It contacts TruePeopleSearch,
// so it only starts when ENRICHER_LIVE_APPROVED=yes is also set, which is done
// for a separately approved test only. At most --max-leads leads (default 10).
//
// Before anything else it checks the environment (shell + .env.dev) and stops
// if any Supabase, CRM webhook or production lookup setting is present.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { assertDevSafe, parseEnvFile } from "../src/config.js";
import { prepareLeads } from "../src/leads.js";
import { parseProxyList } from "../src/search.js";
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
    "max-leads": { type: "string", default: "10" },
    "max-details": { type: "string", default: "1" },
    "browser-channel": { type: "string", default: "chrome" },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (args.help) {
  process.stdout.write(
    "Usage: node dev/run-local.mjs [--leads file.json] [--out dir] [--env .env.dev]\n" +
      "       [--live --max-leads 10 --max-details 1 --browser-channel chrome]\n",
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

let proxyUrls = [];
if (args.live) {
  const approved = (process.env.ENRICHER_LIVE_APPROVED ?? fileEnv.ENRICHER_LIVE_APPROVED) === "yes";
  if (!approved) {
    fail(
      "Live runs contact TruePeopleSearch through your proxies and need separate approval. " +
        "Set ENRICHER_LIVE_APPROVED=yes only for an approved test.",
      2,
    );
  }
  proxyUrls = parseProxyList(fileEnv.PROXY_URL ?? process.env.PROXY_URL);
  if (!proxyUrls.length) fail("Live runs need PROXY_URL (in .env.dev). It is empty.", 2);
}

// 2. Leads.
let input;
try {
  input = JSON.parse(fs.readFileSync(args.leads, "utf8"));
} catch (error) {
  fail(`Could not read leads from ${args.leads}: ${error.message}`);
}
const maxLeads = args.live ? Math.max(1, Math.min(Number(args["max-leads"]) || 10, 50)) : 50;
const { leads, rejected } = prepareLeads(Array.isArray(input) ? input : input?.leads, maxLeads);
const mode = args.live ? "live" : "dry-run";

// 3. Run and store locally.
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
    mode,
    leadsFile: path.basename(args.leads),
  });
  let summary;
  if (args.live) {
    log(`Run ${runId}: LIVE, ${leads.length} lead(s), ${proxyUrls.length} proxy(ies).`);
    // Loaded only here, so a dry run never loads browser or network code.
    const { runEnrichment, localCrawleeConfig } = await import("../src/enrich.js");
    const restFile = path.join(args.out, "proxy-rest.json");
    const restState = fs.existsSync(restFile) ? JSON.parse(fs.readFileSync(restFile, "utf8")) : {};
    const result = await runEnrichment({
      leads,
      proxyUrls,
      restState,
      maxDetails: Math.min(Math.max(Number(args["max-details"]) || 0, 0), 3),
      launchOptions: {
        headless: true,
        channel: args["browser-channel"] || undefined,
        // Chrome's own update/time checks would otherwise use proxy data.
        args: ["--disable-background-networking"],
      },
      crawleeConfig: localCrawleeConfig(),
      log: { info: log, warning: (m) => log(`WARN ${m}`) },
    });
    fs.writeFileSync(restFile, `${JSON.stringify(result.restState, null, 2)}\n`);
    const urlById = new Map(leads.map((l) => [l.leadId, l.searchUrl]));
    for (const item of result.items) {
      store.addResult(runId, {
        leadId: item.leadId,
        status: item.outcome,
        reason: item.reason,
        searchUrl: urlById.get(item.leadId),
        candidates: item.candidates,
        error: item.error,
        ms: item.metrics.ms,
        bytes: item.metrics.bytes,
      });
    }
    summary = { ...result.summary, rejected: rejected.length };
    log(
      `Outcomes: ${JSON.stringify(Object.fromEntries(["success", "not_found", "blocked", "failed", "not_attempted"].map((o) => [o, summary[o]])))}`,
    );
  } else {
    log(`Run ${runId}: dry run, ${leads.length} lead(s) planned, ${rejected.length} rejected.`);
    for (const lead of leads) {
      store.addResult(runId, { leadId: lead.leadId, status: "planned", searchUrl: lead.searchUrl });
    }
    summary = { planned: leads.length, rejected: rejected.length, pagesLoaded: 0 };
  }
  for (const r of rejected) {
    // A repeat or missing id is stored under its input position (#n), so it
    // never collides with the lead that was planned under the same id.
    store.addResult(runId, {
      leadId: r.leadId && r.reason !== "duplicate_lead_id" ? r.leadId : `#${r.index}`,
      status: "rejected",
      reason: r.reason,
      error: r.reason,
    });
    log(`Rejected input #${r.index}: ${r.reason}`);
  }
  const finishedAt = new Date().toISOString();
  store.finishRun(runId, finishedAt, summary);

  const results = store.results(runId).map((row) => ({
    leadId: row.lead_id,
    status: row.status,
    reason: row.reason,
    searchUrl: row.search_url,
    candidates: JSON.parse(row.candidates),
    error: row.error,
    ms: row.ms,
    bytes: row.bytes,
  }));
  const { jsonPath, csvPath } = exportRun(
    runDir,
    { runId, mode, startedAt: startedAt.toISOString(), finishedAt, summary },
    results,
  );
  log(`Wrote ${path.relative(ROOT, jsonPath)} and ${path.relative(ROOT, csvPath)}.`);
} finally {
  store.close();
  fs.writeFileSync(path.join(runDir, "run.log"), `${logLines.join("\n")}\n`);
}
