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
| `src/*.check.js`        | Unit tests (`node --test`)                                       |

Tests are named `*.check.js`, not `*.test.js`, so the CRM's Vitest run does
not pick them up.

## Commands

```bash
npm ci          # install (Windows or Linux; Node 22 recommended)
npm test        # unit tests, no network
```

## Rules

- Never contact TruePeopleSearch, run paid searches or `apify push` without
  approval.
- Never commit credentials or lead data. `.env*` (except `.env.example`),
  `storage/` and `dev/out/` are git-ignored.
- The proxy list lives only in the Apify secret `@proxyUrl` (Actor env
  `PROXY_URL`) or a local `.env.dev`.
- `package-lock.json` is for local and CI installs; `.actorignore` keeps it out
  of Apify builds so the image's own Playwright and Chrome are used.
