// Lead input checks shared by every way the enricher runs (Apify, the local
// dev runner, a future self-hosted worker). Pure: no network, no files.

import { searchUrl } from "./search.js";

/** Same cap as src/main.js: at most 50 leads in one run. */
export const MAX_LEADS = 50;

const LEAD_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Validates [{ leadId, name, location }] input. Returns the leads to search
 * (in order, each with its search URL) and the rejected ones with a reason.
 * A repeated leadId is searched once.
 */
export function prepareLeads(input, max = MAX_LEADS, origin = undefined) {
  const leads = [];
  const rejected = [];
  const seen = new Set();
  const list = Array.isArray(input) ? input : [];
  for (const [index, raw] of list.entries()) {
    const leadId = typeof raw?.leadId === "string" ? raw.leadId.trim() : "";
    const reject = (reason) => rejected.push({ index, leadId: leadId || null, reason });
    if (!LEAD_ID.test(leadId)) {
      reject("invalid_lead_id");
      continue;
    }
    if (seen.has(leadId)) {
      reject("duplicate_lead_id");
      continue;
    }
    const url = searchUrl(raw, origin);
    if (!url) {
      reject("no_name");
      continue;
    }
    if (leads.length >= max) {
      reject("over_limit");
      continue;
    }
    seen.add(leadId);
    leads.push({
      leadId,
      name: String(raw.name).trim(),
      location: String(raw.location ?? "").trim(),
      searchUrl: url,
    });
  }
  return { leads, rejected };
}
