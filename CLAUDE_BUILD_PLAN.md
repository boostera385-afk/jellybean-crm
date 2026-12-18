# Build Plan: Automated Lead Enrichment Pipeline

> Status: **Phase 2 built and applied; Phase 3 deployed (store mode, tested on 4 leads; cron off until the Vault secrets are set); Phase 5 built; Phases 4 and 6 planned.** Checked against the codebase and the
> live database (project `fjscqsatzsmfivpczaud`) on 2026-12-18.
> Follow the CLAUDE.md workflow for every phase: plan → approval → branch →
> checks → PR. Never push to `main`; never `db push` or deploy without approval.

## Goal

When a Nextdoor post is marked **Yes** by the AI and has **no phone**, look the
poster up automatically, save the phones, emails and addresses found, and show
them to the maturing team as ranked suggestions in the Lead Details dialog, so
the operator no longer searches by hand.

Flow: `raw_lead_cache` (Yes, no phone) → claim batch (pg_cron) →
`batch-enricher` Edge Function → Apify Actor (Crawlee + proxy) →
`apify-webhook` Edge Function → `lead_enrichments` table → Raw Leads dialog.

---

## Phase 1 — Audit results (done)

Corrections to the original plan's assumptions:

| Original assumption                   | What is actually true                                                                                                                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| React + JavaScript                    | React 19 + **TypeScript**, TanStack Start/Router, TanStack Query, Tailwind v4 + shadcn/ui. Package manager **Bun**                                                                         |
| Supabase client in `src/lib/...`      | Browser: `@/integrations/supabase/client`. Service role: `client.server.ts` (server only)                                                                                                  |
| Hook `src/hooks/useLeadEnrichment.js` | Repo uses kebab-case TS: `src/hooks/use-lead-enrichment.ts`                                                                                                                                |
| Table `leads`                         | Working table is **`public.raw_lead_cache`** (340k rows, 1.8 GB, largest table). `public.raw_leads` is empty                                                                               |
| Columns `first_name/city/state`       | Fields live in the `data` JSONB: `Account Name`, `Poster City`, `Sub Area / Neighborhood`, `Account Area`, `Post Text`, `Lead Link`. Phone is the `phone` column + `data->>'Phone Source'` |
| "Pending" leads                       | Target = `lead = 'yes'` (lowercase) AND `category IS NULL` AND `phone` empty AND not duplicate                                                                                             |
| Enrich every new lead                 | Only Yes leads: ~2,270 a week with no phone (~325 a day). ~31,000 a week are No and must be skipped                                                                                        |

Other facts from the live database:

- Extensions present: `pg_cron`, `pg_net`, `supabase_vault`.
- Existing cron pattern to copy: `raw-leads-ai-sweep` reads its URL and key
  from **Vault** and only calls out when there is work
  (`supabase/migrations/20261204120000_raw_leads_ai_sweep_cron.sql`).
- Realtime publication does **not** include `raw_lead_cache`, and
  `raw_leads` was removed on purpose to cut database IO
  (`20261111120000_db_resource_optimization.sql`). Do not add the big table.
- `category` check constraint allows: `forwarded`, `not_found`, `wrong`,
  `duplicate`, `set_aside`. Enrichment must **not** add values here.
- Existing helpers to reuse: `src/lib/people-match.ts` (ranks people against
  the lead's name and city), `src/lib/phone-validity.ts` (impossible US
  numbers), `src/lib/people-lookup.ts` (name clean-up, initial-only and
  business detection), Edge Functions `veriphone-check` / `ipqs-check`
  (line type and active line).
- Leads already in **Set aside** (sponsored, business, initial-only) are not
  enriched.

---

## Phase 2 — Database migration (built, not applied)

File: `supabase/migrations/20261218110553_lead_enrichment_queue.sql`.
Tests: `src/lib/lead-enrichment-queue-sql.test.ts` (runs the migration in
PGlite).

**Change from the original plan:** do **not** add six columns to
`raw_lead_cache`. It is the largest, hottest table; every status update would
rewrite wide rows. Use a small side table instead.

1. Table `public.lead_enrichments` (one row per raw lead):
   - `raw_lead_cache_id uuid primary key references raw_lead_cache(id) on delete cascade`
   - `status text not null default 'pending'` check in
     `('pending','processing','completed','not_found','failed','skipped')`
     (`not_found` = searched fine, no match; never retried. `skipped` = the
     lead got a phone or was closed before the lookup ran)
   - `retry_count int not null default 0` (never below 0)
   - `phones`, `emails`, `addresses`, `candidates`: `jsonb not null default '[]'`,
     must be arrays (`candidates`: each person found, with a match score)
   - `apify_run_id text`, `claimed_at timestamptz`, `enriched_at timestamptz`,
     `last_error text`, `created_at`, `updated_at` (`tg_set_updated_at`)
   - Indexes: claimable rows `(status, created_at)` (partial), `apify_run_id`
     (partial), `created_at` (for clean-up).
2. Trigger `private.tg_raw_lead_cache_queue_enrichment`: **AFTER INSERT OR
   UPDATE OF lead only**, with a `WHEN` guard (`lead = 'yes'`, no category,
   no phone, not a duplicate), so "No" leads cost nothing. Inserts a
   `pending` row, `ON CONFLICT DO NOTHING`. Phone and category changes are not
   watched: the claim skips those leads instead.
3. `public.claim_leads_for_enrichment(batch_size int default 20)` (max 50),
   `SECURITY DEFINER`, `FOR UPDATE SKIP LOCKED`:
   - first marks `skipped` any claimable row whose lead now has a phone, any
     category (**including Not found**) or is no longer `yes`;
   - stuck `processing` rows (over 15 minutes) with 2 retries become `failed`;
   - picks `pending`, `failed` with `retry_count < 2`, and stuck `processing`
     with `retry_count < 2` (counts a retry), oldest first;
   - sets `processing`, `claimed_at = now()`, clears `apify_run_id`; returns
     `lead_id, full_name, poster_city, neighborhood, account_area, attempt`.
   - `EXECUTE` for `service_role` only.
4. RLS on `lead_enrichments`: `SELECT` for `admin`, `sub_admin`, `maturing`;
   no write policies (service role only); no access for `anon`.
5. Add `lead_enrichments` (small table) to `supabase_realtime`.
6. Cron `lead-enrichment-batch`, every 2 minutes, copying the
   `raw-leads-ai-sweep` pattern: URL and key from Vault
   (`lead_enrichment_url`, `lead_enrichment_key`); only fires when a claimable
   row exists. Does nothing until both Vault secrets are set.
7. Cron `lead-enrichments-cleanup`, daily 03:47 UTC: deletes rows older than
   90 days.
8. Backfill: queue unworked Yes/no-phone leads from the last 3 days only
   (about 70 rows on 2026-12-18).

Then: `supabase db push --dry-run` → show output → approval → `db push` →
regenerate `src/integrations/supabase/types.ts`.

---

## Phase 3 — Edge Functions (built, not deployed)

Thin `index.ts` per function (Supabase queries only); the logic lives in
`_shared/` and is covered by Vitest:

| File                                                    | What                                                                       | Tests                             |
| ------------------------------------------------------- | -------------------------------------------------------------------------- | --------------------------------- |
| `_shared/lead-enrichment.ts`                            | Actor contract, result mapping, Apify URLs, settings                       | `src/lib/lead-enrichment.test.ts` |
| `_shared/batch-enricher.ts`                             | `batch-enricher` handler (store passed in)                                 | `src/lib/batch-enricher.test.ts`  |
| `_shared/apify-webhook.ts`                              | `apify-webhook` handler (store passed in)                                  | `src/lib/apify-webhook.test.ts`   |
| `_shared/people-lookup.ts`, `_shared/phone-validity.ts` | moved from `src/lib` (re-exported there) so app and functions use one rule | existing tests                    |
| `_shared/secret.ts`                                     | constant-time `sameSecret`                                                 | via handler tests                 |

### Actor contract (both directions)

Custom Actor (default, Phase 4):

```json
// input
{ "leads": [{ "leadId": "uuid", "name": "Jane Doe", "location": "Austin, TX" }] }
// output: one dataset item per lead
{ "leadId": "uuid", "status": "found | not_found | blocked | error",
  "candidates": [{ "name": "", "age": 52, "places": ["Austin, TX"],
                   "phones": [{ "digits": "", "formatted": "", "kind": "Wireless" }],
                   "emails": [], "addresses": [] }],
  "error": "optional" }
```

- `name` = `lookupName(Account Name)`; `location` = `lookupLocation(...)`
  (neighborhood "City, ST" → Poster City → state of Account Area).
- Not searched, marked `skipped` with the reason: no name, one-word name,
  business name, initial only, no location.
- `found` → `completed`; `not_found` → `not_found` (no retry);
  `blocked`/`error`/missing item → `failed`, `retry_count + 1`.
- Phones failing `usPhoneProblem` are dropped; lists de-duplicated; at most 10
  candidates, 5 phones each, 1,000 characters per text.

Store fallback (`SCRAPER_MODE=store`, `APIFY_ACTOR_ID=scrapeunblocker~truepeoplesearch-scraper`):

- Input `{ names: ["Jane Doe, Austin, TX"], maxResultsPerSearch: 5,
includeDetails: true, maxConcurrency: 2 }`; `maxTotalChargeUsd` per run
  (`APIFY_MAX_CHARGE_USD`, default $1); `ENRICHMENT_MAX_RESULTS` (1–20).
- Output is one item per person; matched to leads by `searchInput`
  (case and spacing ignored). If people come back but none match a search,
  every lead of the run fails and retries (format changed) instead of being
  marked not found. The echo format for name searches is not documented:
  check one real run before relying on it.

### `batch-enricher` (`verify_jwt = false`, own auth)

- Cron: `Bearer LEAD_ENRICHMENT_KEY` → `claim_leads_for_enrichment(≤20)`.
- User: JWT + role `admin`/`sub_admin`/`maturing`, body `{ leadIds }` (1–50
  uuids). Queues missing rows, claims unless a run started < 15 min ago
  (`running`), unknown ids reported. Works on leads closed as Not found too.
- Nothing is claimed when Apify is not set up (`not_configured`) or the
  month's limit is used (`limit_reached`, default 10,000 per UTC month).
- One run per call; token in the `Authorization` header; webhook secret in
  `headersTemplate`. Start failure → searched leads `failed` (+1 retry).

### `apify-webhook` (`verify_jwt = false`)

- `X-Webhook-Secret` checked in constant time.
- Only `resource.id` is read from the body; status and dataset are re-read
  from Apify with our token (a forged call cannot inject results).
- Writes only rows still `processing` for that run: repeat deliveries and
  unknown runs do nothing. Unfinished run → 409 so Apify retries; Apify read
  failure → 502 (retried), nothing saved.
- Never writes `raw_lead_cache` and never forwards. The single-Strong-match
  auto-fill stays off and is not built.

### Secrets (set at deploy time, after approval)

`APIFY_TOKEN`, `APIFY_ACTOR_ID`, `APIFY_WEBHOOK_SECRET`,
`LEAD_ENRICHMENT_KEY`; optional `LEAD_ENRICHMENT_MONTHLY_LIMIT`,
`SCRAPER_MODE`, `APIFY_MAX_CHARGE_USD`, `ENRICHMENT_MAX_RESULTS`. The Vault
secrets that switch on the cron are set only when an Actor is ready.

---

## Phase 4 — Apify Actor (`/apify-enricher`)

Standalone Node 20 ESM project, **outside** the CRM build (add to ESLint and
`tsconfig` ignore lists so CI does not lint it).

1. `package.json`: `apify`, `crawlee`. `.actor/actor.json`,
   `.actor/input_schema.json` (`leads`: `[{ leadId, fullName, city, state, area }]`),
   `Dockerfile` from `apify/actor-node:20`.
2. `src/main.js`:
   - `await Actor.init()`;
   - proxy from `PROXY_URL` (Apify Console env var, secret):
     `Actor.createProxyConfiguration({ proxyUrls: [process.env.PROXY_URL] })`;
   - `CheerioCrawler` with `maxConcurrency: 2`, `maxRequestRetries: 3`,
     `requestHandlerTimeoutSecs: 30`, `useSessionPool: true`;
   - one search request per lead (name + city/state URL builder in
     `src/search-url.js`, same clean-up rules as `people-lookup.ts`:
     skip business names and first-name + initial only);
   - when a page is a bot check / block page, do **not** try to solve it:
     push `{ success: false, error: "blocked" }` so the lead is retried later;
   - `Dataset.pushData` one result per lead, always, even on error.
3. `src/parser.js`: all selectors in one file. Returns
   `{ leadId, success, matched, candidates: [{ name, age, city, state, phones, emails, addresses }] }`.
   Phones normalised to E.164.
4. Tests: `node --test` on saved sample HTML for the parser.

---

## Phase 5 — CRM UI (`src/`)

1. `src/hooks/use-lead-enrichment.ts` (TanStack Query, not raw state):
   - `useLeadEnrichment(rawLeadId)` reads the `lead_enrichments` row;
   - `enrichLeads(ids)` → `supabase.functions.invoke("batch-enricher", { body: { leadIds } })`.
2. Realtime: add `lead_enrichments: [["lead-enrichment"]]` to
   `TABLE_QUERY_KEYS` and to the `admin`, `sub_admin`, `maturing` entries of
   `ROLE_TABLES` in `src/hooks/use-realtime-sync.ts`. Keeps the existing
   single channel and polling fallback (CLAUDE.md rule).
3. `src/components/enrichment-status-badge.tsx` (shadcn `Badge`):
   Pending · Looking up… · Found · Not found · Failed.
4. In the Lead Details dialog (`src/routes/app.raw-leads.tsx`):
   - badge + **Look up** / **Retry** button;
   - candidates ranked with `people-match.ts` (Strong / Possible / Weak),
     each phone clickable into the phone box, like the paste helper;
   - the existing **Check line** button stays the last step before Forward.
5. Raw Leads table: small badge column; filter "Found by lookup".
6. Tests (Vitest, next to the files): result mapping, number filtering,
   candidate ranking, badge labels.

Access (four layers): no new page or role. Only RLS (Phase 2) and the
`ROLE_TABLES` entries change.

---

## Phase 6 — Config, docs and deploy

Secrets (never in `VITE_` vars, never in git):

| Where                          | Name                                                                                                                                            |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Supabase Edge Function secrets | `APIFY_TOKEN`, `APIFY_ACTOR_ID`, `APIFY_WEBHOOK_SECRET`, `LEAD_ENRICHMENT_KEY`, optional `LEAD_ENRICHMENT_MONTHLY_LIMIT`                        |
| Supabase Vault (for cron)      | `lead_enrichment_url` (`https://fjscqsatzsmfivpczaud.supabase.co/functions/v1/batch-enricher`), `lead_enrichment_key` (= `LEAD_ENRICHMENT_KEY`) |
| Apify Console → Actor env      | `PROXY_URL` (marked secret)                                                                                                                     |

Docs: add `docs/lead-enrichment.md` (setup, costs, troubleshooting) and update
`docs/lead-maturing-flow.md` (steps 4–5 and the automation table). A
`apify-enricher/.env.example` with names only, no values. No root
`DEPLOYMENT.md` (the repo keeps docs in `docs/`).

Deploy order (each after approval):

```bash
supabase db push --dry-run && supabase db push
supabase gen types typescript --project-id fjscqsatzsmfivpczaud > src/integrations/supabase/types.ts
supabase functions deploy batch-enricher
supabase functions deploy apify-webhook
cd apify-enricher && apify push
# then set the Vault secrets; the cron job starts by itself
```

---

## Suggested PR split

1. `feat(enrichment): queue table, claim RPC and cron` (migration + types)
2. `feat(enrichment): batch-enricher and apify-webhook functions`
3. `feat(enrichment): apify-enricher actor`
4. `feat(raw-leads): lookup results in lead details`
5. `docs(enrichment): setup and maturing flow update`

## Risks to watch

- **Wrong numbers cost CS calls.** Results are suggestions; Forward stays a
  human click (except the optional single-Strong-match fill).
- **Blocks and layout changes.** If the source site changes its HTML or blocks
  the proxy, runs fail. Watch the failed rate; selectors live only in
  `parser.js`.
- **Cost.** ~325 lookups a day plus retries. Apify compute + proxy usage;
  the monthly cap stops runs when reached.
- **Calling rules.** US TCPA / Do Not Call rules apply to numbers found this
  way. Keep the source and date with each number (`enriched_at`, run id).
- **Database IO.** Keep the big table out of Realtime and out of the hot path;
  the claim RPC must use the index.
