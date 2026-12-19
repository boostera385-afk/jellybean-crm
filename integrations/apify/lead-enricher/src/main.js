// JellyBean lead enricher on Apify (development; production uses the Apify
// Store Actor, see docs/lead-enrichment-production.md).
//
// Thin wrapper: reads the input and the proxy rest times, runs the lookup
// (src/enrich.js, shared with the local runner) and saves the results.
//
// Output:
// - one dataset item per lead: { leadId, status, outcome, reason, candidates,
//   error, metrics }. `status` is the CRM's custom contract
//   (found / not_found / blocked / error, plus not_attempted); `outcome` is
//   success / not_found / blocked / failed / not_attempted.
// - SPIKE_SUMMARY: counts only (outcomes, block rules, proxies, data used).
// - Named store "lead-enricher-proxy-health": REST_STATE (proxy rest times
//   keyed by a hash, no logins) and RESUME_AT (when a proxy is next free).
// Nothing is written to the CRM; nothing here talks to Supabase.
import { Actor, log } from "apify";
import { runEnrichment } from "./enrich.js";
import { prepareLeads } from "./leads.js";
import { parseProxyList } from "./search.js";

await Actor.init();

const input = (await Actor.getInput()) ?? {};
const { leads, rejected } = prepareLeads(input.leads);
const maxDetails = Math.min(Math.max(Number(input.maxDetails ?? 1), 0), 3);
const saveSamples = input.saveSamples === true;
const diagnostics = input.diagnostics === true;
const proxyUrls = parseProxyList(process.env.PROXY_URL);

if (!proxyUrls.length) {
  await Actor.fail("PROXY_URL is not set (Actor environment variable, secret).");
}
if (rejected.length) {
  log.warning(`${rejected.length} input lead(s) rejected`, {
    reasons: rejected.map((r) => r.reason),
  });
}

// Rest times survive between runs. The spike saved them under BURNED_UNTIL
// keyed by proxy URL (with login); they are read once, converted, and removed.
const health = await Actor.openKeyValueStore("lead-enricher-proxy-health");
const restState =
  (await health.getValue("REST_STATE")) ?? (await health.getValue("BURNED_UNTIL")) ?? {};

let samplesSaved = 0;
const result = await runEnrichment({
  leads,
  proxyUrls,
  restState,
  maxDetails,
  log,
  onSample: async ({ kind, pageClass, html }) => {
    // saveSamples: any page (to write the parser from). diagnostics: only
    // blocked / unknown / error pages, which hold no personal data.
    const wanted = saveSamples || (diagnostics && pageClass !== "results");
    if (!wanted || samplesSaved >= 3) return;
    samplesSaved += 1;
    await Actor.setValue(`SAMPLE_${samplesSaved}_${kind}_${pageClass}`, html, {
      contentType: "text/html",
    });
  },
});

await health.setValue("REST_STATE", result.restState);
await health.setValue("BURNED_UNTIL", null); // removes the old record with proxy logins
await health.setValue(
  "RESUME_AT",
  result.resumeAt ? { resumeAt: new Date(result.resumeAt).toISOString() } : null,
);

for (const item of result.items) await Actor.pushData(item);

const summary = { ...result.summary, rejected: rejected.length };
await Actor.setValue("SPIKE_SUMMARY", summary);
log.info("Run summary", summary);
await Actor.exit();
