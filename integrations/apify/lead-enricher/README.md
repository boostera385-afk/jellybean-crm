# JellyBean lead enricher (development)

Our own TruePeopleSearch lookup Actor, `accountbooster/jellybean-lead-enricher`.
**It is not used by production.** Production uses the Apify Store Actor
`scrapeunblocker/truepeoplesearch-scraper` (`SCRAPER_MODE=store`); see
[`docs/lead-enrichment-production.md`](../../../docs/lead-enrichment-production.md).

The source was imported unchanged from the Apify Web IDE (version 0.1, build
0.1.1, 2026-12-18). `apify` and `crawlee` are pinned to the versions that build
ran with.

## Layout

| Path                    | What                                                             |
| ----------------------- | ---------------------------------------------------------------- |
| `.actor/`, `Dockerfile` | Apify Actor definition and image (Node 20 + Playwright + Chrome) |
| `src/main.js`           | Actor entry point (Crawlee `PlaywrightCrawler`)                  |
| `src/search.js`         | Pure helpers: search URL, page classification, proxy list        |
| `src/leads.js`          | Lead input checks shared by every way the enricher runs          |
| `src/config.js`         | Development safety guard (refuses production settings)           |
| `dev/run-local.mjs`     | Local runner: test leads in, SQLite + JSON + CSV out             |
| `dev/store.js`          | Local SQLite store (`node:sqlite`) and JSON/CSV export           |
| `dev/leads.sample.json` | Made-up test leads                                               |
| `*.check.js`            | Tests (`node --test`)                                            |

Tests are named `*.check.js`, not `*.test.js`, so the CRM's Vitest run does
not pick them up.

## Local development (Windows, Linux or macOS)

Needs **Node 22.13 or newer** (for the built-in `node:sqlite`). The Apify
image still uses Node 20; the Actor itself does not use SQLite.

```bash
cd integrations/apify/lead-enricher
npm ci                                   # once
npm test                                 # all tests, no network
npm run dev                              # dry run with dev/leads.sample.json
node dev/run-local.mjs --leads my-test-leads.json --out dev/out
```

A dry run checks each lead, builds its search URL and writes:

- `dev/out/results.sqlite`: tables `runs` and `results`, every run kept;
- `dev/out/<run-id>/results.json`, `results.csv` and `run.log`.

It loads no page and sends nothing to TruePeopleSearch, Apify or Supabase.
Live runs come in a later phase and need separate approval (`--live` is
refused for now). Optional settings go in `.env.dev` (copy `.env.example`).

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
