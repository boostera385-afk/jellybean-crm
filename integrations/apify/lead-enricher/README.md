# JellyBean lead enricher (development)

> **On hold since 2026-12-31. Do not merge into `main`.** See
> [`docs/lead-enricher-proxy-on-hold.md`](../../../docs/lead-enricher-proxy-on-hold.md).

Our own TruePeopleSearch lookup Actor, `accountbooster/jellybean-lead-enricher`.
**It is not used by production.** Production uses the Apify Store Actor
`scrapeunblocker/truepeoplesearch-scraper` (`SCRAPER_MODE=store`); see
[`docs/lead-enrichment-production.md`](../../../docs/lead-enrichment-production.md).

The source was imported from the Apify Web IDE (version 0.1, build 0.1.1,
2026-12-18) and reworked in Phase 3 (outcomes, proxy rest, early stop). `apify`
and `crawlee` are pinned to the versions that build ran with; `@crawlee/core`,
`utils` and `types` are pinned too, so only one copy of Crawlee is installed.

## Layout

| Path                    | What                                                             |
| ----------------------- | ---------------------------------------------------------------- |
| `.actor/`, `Dockerfile` | Apify Actor definition and image (Node 20 + Playwright + Chrome) |
| `src/main.js`           | Apify entry point: input, proxy rest store, dataset output       |
| `src/enrich.js`         | The lookup itself (Crawlee `PlaywrightCrawler`), no Apify needed |
| `src/run-state.js`      | Per-lead outcome decisions and run summary (pure)                |
| `src/proxies.js`        | Proxy pool: rotation, rest times, stats (pure)                   |
| `src/search.js`         | Pure helpers: search URL, page classification, phone parsing     |
| `src/leads.js`          | Lead input checks shared by every way the enricher runs          |
| `src/config.js`         | Development safety guard (refuses production settings)           |
| `dev/run-local.mjs`     | Local runner: test leads in, SQLite + JSON + CSV out             |
| `dev/store.js`          | Local SQLite store (`node:sqlite`) and JSON/CSV export           |
| `dev/leads.sample.json` | Made-up test leads                                               |
| `*.check.js`            | Unit tests (`npm test`, no network, run in CI)                   |
| `test/e2e.check.js`     | Offline crawler tests with mock proxies (`npm run test:e2e`)     |

Tests are named `*.check.js`, not `*.test.js`, so the CRM's Vitest run does
not pick them up.

## Local development (Windows, Linux or macOS)

Needs **Node 22.13 or newer** (for the built-in `node:sqlite`). The Apify
image still uses Node 20; the Actor itself does not use SQLite.

```bash
cd integrations/apify/lead-enricher
npm ci                                   # once
npm test                                 # unit tests, no network
npm run test:e2e                         # real crawler vs mock proxies on 127.0.0.1 (needs Chrome)
npm run dev                              # dry run with dev/leads.sample.json
node dev/run-local.mjs --leads my-test-leads.json --out dev/out
```

A dry run checks each lead, builds its search URL and writes:

- `dev/out/results.sqlite`: tables `runs` and `results`, every run kept;
- `dev/out/<run-id>/results.json`, `results.csv` and `run.log`.

It loads no page and sends nothing to TruePeopleSearch, Apify or Supabase.
Optional settings go in `.env.dev` (copy `.env.example`).

### Live runs (separate approval only)

`--live` loads real pages through the proxies in `PROXY_URL`. It is refused
unless `ENRICHER_LIVE_APPROVED=yes` is also set, and handles at most
`--max-leads` leads (default 10). Rest times are kept in
`dev/out/proxy-rest.json` between runs.

```bash
ENRICHER_LIVE_APPROVED=yes node dev/run-local.mjs --live --leads my-10-test-leads.json
```

## Lead outcomes

Every lead ends with exactly one outcome and, when useful, a reason:

| Outcome         | CRM status      | Meaning                                                      |
| --------------- | --------------- | ------------------------------------------------------------ |
| `success`       | `found`         | A person page was read (phones may still be empty)           |
| `not_found`     | `not_found`     | The search said there are no records                         |
| `blocked`       | `blocked`       | A block page answered (reason = the rule, e.g. `status:403`) |
| `failed`        | `error`         | Timeout, HTTP error or an unrecognised page                  |
| `not_attempted` | `not_attempted` | Never loaded: no proxy free, or the run stopped first        |

`not_attempted` is new: these leads were never tried, so they should not use up
a CRM retry. (The CRM does not read this status yet; see the Phase 4 notes.)

Block rules, in order: HTTP 401/403/429/503, Cloudflare's `cf-mitigated`
header, a captcha/challenge URL, a block title, a captcha widget, and last the
`challenge-platform` script **only when the page has no results and no
"no records" text** (that script also sits on normal pages). A person page
whose only phones are fictional 555-01xx numbers is treated as `blocked`
(`decoy:555-01xx`), not as a found person.

## Proxies

- Each page asks the pool for a proxy; a resting proxy is never used, and with
  none free the run stops gracefully (no page is ever loaded without a proxy).
- A blocked page rests that proxy 45 minutes; a proxy that cannot connect rests
  10 minutes and the page moves to another proxy without using a retry.
- Each page gets at most one retry (timeouts, 5xx). Block pages are not retried.
- Rest times are saved by a hash of the proxy, never its address or login.

### Production isolation

Development runs can never reach the CRM:

- **Startup guard** (`src/config.js`): the runner stops before reading a lead
  or writing a file if the shell or `.env.dev` holds any `SUPABASE_*`,
  `VITE_SUPABASE_*`, `*SERVICE_ROLE*`, `DATABASE_URL`, `LEAD_ENRICHMENT_*`,
  `APIFY_WEBHOOK*`, `APIFY_TOKEN`, `APIFY_ACTOR_ID` or `SCRAPER_MODE`
  variable, or any value pointing at a Supabase project, an Edge Function or
  the production project ref. It prints the variable names, never the values.
- **Static check** (`src/isolation.check.js`): fails the tests if any code here
  imports a Supabase client or calls a Supabase / Edge Function URL, or if the
  dev runner loads network or browser code.
- Output stays in `dev/out/`, which git ignores.

## Rules

- Never contact TruePeopleSearch, run paid searches or `apify push` without
  approval.
- Never commit credentials or lead data. `.env*` (except `.env.example`),
  `storage/` and `dev/out/` are git-ignored.
- The proxy list lives only in the Apify secret `@proxyUrl` (Actor env
  `PROXY_URL`) or a local `.env.dev`.
- `package-lock.json` is for local and CI installs; `.actorignore` keeps it out
  of Apify builds so the image's own Playwright and Chrome are used.
