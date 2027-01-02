# Lead enrichment: production snapshot and rollback

What the automatic people lookup runs on in production, how to check it, and how
to roll it back. No secret values are written here, only names.

Snapshot taken **2026-12-19** with read-only checks (Apify API, `cron.job`,
`lead_enrichments` counts, Edge Function list). Re-check before relying on it.

## What production runs on

| Item                            | Value                                                                               | How it was checked                                                |
| ------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Provider                        | Apify Store Actor `scrapeunblocker/truepeoplesearch-scraper` (`SCRAPER_MODE=store`) | Every `apify_run_id` in `lead_enrichments` is a run of that Actor |
| Cron `lead-enrichment-batch`    | `*/2 * * * *`, active                                                               | `select jobname, schedule, active from cron.job`                  |
| Cron `lead-enrichments-cleanup` | `47 3 * * *`, active                                                                | same                                                              |
| Admin switch                    | No `lead_enrichment_settings` row in `shared_state`, so the default (on) applies    | `shared_state` lookup                                             |
| Edge Function `batch-enricher`  | Version 6, `verify_jwt = false`                                                     | Supabase function list                                            |
| Edge Function `apify-webhook`   | Version 6, `verify_jwt = false`                                                     | Supabase function list                                            |
| Vault secrets (cron)            | `lead_enrichment_url`, `lead_enrichment_key`                                        | `vault.decrypted_secrets` names only                              |
| Apify plan                      | **Free**: $5 usage included, $10 hard cap, 5 concurrent runs, no pay-as-you-go      | Apify API `users/me/limits`                                       |

Not verified yet (needs the Supabase CLI or the dashboard):

- Which optional Edge Function secrets are set: `LEAD_ENRICHMENT_MONTHLY_LIMIT`,
  `ENRICHMENT_BATCH_SIZE`, `ENRICHMENT_MAX_RESULTS`, `APIFY_MAX_CHARGE_USD`.
  When unset the code uses 10,000 a month, 5 leads a run, 5 people a search and
  $1 a run (`supabase/functions/_shared/lead-enrichment.ts`).
- Whether the deployed `batch-enricher` / `apify-webhook` code is the same as
  `main`. Check with `supabase functions download <name>` and a diff.

### How to check the secrets without seeing their values

- Dashboard: Supabase → Project `fjscqsatzsmfivpczaud` → Edge Functions →
  **Secrets**. It lists names; values stay hidden.
- CLI: `supabase secrets list` prints names and a digest, never the value.

## Rules while we develop our own scraper

- Keep `SCRAPER_MODE=store` and `APIFY_ACTOR_ID=scrapeunblocker~truepeoplesearch-scraper`.
- Do not change the cron jobs, Vault secrets, webhook URL or Edge Functions
  without approval.
- Do not edit `lead_enrichments` statuses or `retry_count` by hand.
- Development code (`integrations/apify/lead-enricher/`) never connects to
  Supabase. Its dev runner refuses to start when Supabase or webhook settings
  are present (see that folder's README).

## Rollback

Use these steps if a future change to the lookup misbehaves.

1. **Pause automatic lookups.** Settings → General → turn the automatic lookup
   off. The cron stops claiming leads; a manual **Look up** still works.
2. **Return to the Store Actor** (only needed if the provider was changed):
   `supabase secrets set SCRAPER_MODE=store APIFY_ACTOR_ID=scrapeunblocker~truepeoplesearch-scraper`.
   No redeploy is needed; new requests read the new values.
3. **Restore function code** (only if it was redeployed):
   `supabase functions deploy batch-enricher` and
   `supabase functions deploy apify-webhook` from the last known good commit.
4. **Stuck leads:** leave them. The claim function picks up rows that have been
   `processing` for more than 15 minutes, with at most 2 retries.
5. Turn the automatic lookup back on and watch a few runs in the Raw Leads
   lookup report.

## Apify plan watch

The Free plan stops every Apify run, production included, once the month's
usage reaches the included $5 (cycle 18 Dec 2026 → 17 Jan 2027). Usage on
19 Dec was $0.32. The Store Actor's price rises on 23 Dec 2026
($0.0015 a person plus $0.0005 a search). The Free plan also limits the
account to 5 runs at a time and slows page loads, which is why some runs time
out. The **Starter** plan ($19 a month, $19 usage included, pay-as-you-go) removes
these limits.
