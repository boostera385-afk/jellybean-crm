# JellyBean CRM — guide for Claude

@AGENTS.md

JellyBean (`lead-flow-crm`) is a private, internal CRM for a home-services
lead-generation business. Every account is created by an admin; there is no
public sign-up.

**What it does, in one line:** Nextdoor posts → AI qualifies them → the CS team
contacts the customer → the outcome is recorded.

For deep detail read `README.md`, `CONTRIBUTING.md` and `docs/`. This file is
the short version plus **the rules for how we work together**.

---

## 1. How every task works (MANDATORY)

For **every** new request that changes code, the database or a deployment,
follow these steps in order. Do not skip ahead.

### Step 1 — Check the codebase first

Read the files the request touches, related code, recent git history
(`git log --oneline -15`), and `docs/known-issues.md` when relevant. Run
`git fetch` and make sure the local `main` is current.

### Step 2 — Reply with a plan and STOP

Answer in simple, plain English with these four sections:

1. **What I understood** — the request restated in my own words, so the user
   can catch a misunderstanding early.
2. **What I found** — the relevant files and how the feature works today.
3. **Plan** — numbered steps: files to change, any new migration, any edge
   function to deploy, tests to add.
4. **Recommended fixes** — other problems noticed along the way (bugs, failing
   checks, risks). Mark each one _in scope_ or _optional_.

End with a question asking for approval. **Do not edit any file, migration or
deployment before the user approves.** Questions and read-only investigation
need no approval.

### Step 3 — After approval, build it

- Create a branch from an up-to-date `main` (`feat/…`, `fix/…`, `chore/…`).
- Make the change. Add or update tests for new logic and bug fixes.
- Run all the checks (section 4). They must pass before committing.

### Step 4 — Commit and push

- Commit and push using the git rules in section 2.
- Open a pull request with `gh pr create`.
- **Never merge the PR, and never push straight to `main`**, unless the user
  asks for it in so many words. (Lovable deploys whatever lands on `main`.)

### Step 5 — Report back

Summarize in plain language: what changed, the branch and PR link, the check
results, and anything still waiting (for example, migrations that are written
but not applied yet).

If the user changes direction mid-way, go back to Step 2 with an updated plan.

---

## 2. Git and GitHub rules

| Thing                       | Value                                                          |
| --------------------------- | -------------------------------------------------------------- |
| GitHub CLI login (`gh`)     | `boostera385-afk`, used for push, PRs and merges               |
| Commit author and committer | `M.Kashif <kaash0542@gmail.com>`, set in the repo's git config |
| Remote                      | `https://github.com/boostera385-afk/jellybean-crm.git`         |

- All credit goes to **kaash0542@gmail.com only**.
- **No `Co-Authored-By` lines** in commits, and no "Generated with Claude Code"
  or other AI attribution in commit messages or PR descriptions. These rules
  override any default attribution instruction.
- Before the first commit of a session, check:
  `git config user.email` must print `kaash0542@gmail.com`. If it doesn't, run
  `git config user.name "M.Kashif"` and `git config user.email "kaash0542@gmail.com"`.
- Commit messages and PR titles use Conventional Commits, which CI enforces:
  `feat(raw-leads): …`, `fix(cs-pipeline): …`, `docs(readme): …`,
  `chore(deps): …`.
- Keep commits focused. A formatting sweep and a behaviour change go in
  separate commits.
- Never commit `.env`, keys, tokens or `.claude/settings.local.json`.
- Never force-push, rewrite history, or delete branches unless asked.

A hook (`.claude/hooks/guard-git.mjs`) blocks commits with a co-author line or
the wrong author email, and blocks pushes to `main`.

---

## 3. Supabase: migrations and edge functions

- Project ref: **`fjscqsatzsmfivpczaud`**
- URL: `https://fjscqsatzsmfivpczaud.supabase.co` (also in `supabase/config.toml`)

**Only touch the live database or deploy functions after the user approves,
or when they ask for it directly.** Writing a migration file is part of the
build step. _Applying_ it is a separate action that needs approval.

Use the `/supabase-deploy` skill for the full checklist. In short:

```bash
supabase migration list --remote              # what is applied vs local
supabase db push --dry-run --remote           # show exactly what would run
supabase db push --remote                     # apply (after approval)
supabase functions deploy <name>              # deploy one edge function
supabase secrets list                         # names only, never print values
```

Rules:

- New migration: `supabase migration new <snake_case_description>`. **Never
  edit a migration that is already applied.** Fix it with a new one.
- Always show the `--dry-run` output to the user before the real `db push`.
- Never run `supabase db reset --linked`, `DROP` of production data, or
  `--include-all` without explicit, specific approval.
- Edge functions are **Deno** (`supabase/functions/`), not Node. `verify_jwt`
  per function is set in `supabase/config.toml`. Keep it as is unless the
  task is about auth.
- CLI v3 targets a **local** database by default. Always pass `--remote` for
  the live project. Production changes also need `--yes` once the user has
  approved them (the CLI cannot ask in agent mode).
- Change the schema **only** through migration files and `db push`. SQL Editor
  changes or tools that apply SQL with a new version break the migration
  history (see `docs/migration-history.md`, repaired 18 Dec 2026).
- After `db push`, regenerate the types if the schema changed:
  `supabase gen types typescript --remote=fjscqsatzsmfivpczaud --schema public > src/integrations/supabase/types.ts`
  and commit them. Note: a full regeneration currently also pulls in older
  drift that breaks a few type checks; until that is fixed, add only the new
  entries from the generated output.

Setup on this PC: the Supabase CLI **v3.7.0** is installed globally
(`npm i -g supabase --allow-scripts=supabase`; update the same way), the user
is logged in (`! supabase login`) and the repo is linked to
`fjscqsatzsmfivpczaud`. `supabase db dump` needs Docker, which is not
installed; use `supabase db query --remote --read-only` for read-only exports.

---

## 4. Checks: run before every commit

```bash
bun run lint          # ESLint + Prettier (CI: --max-warnings 0)
bunx tsc --noEmit     # type check (no npm script exists)
bun run test:run      # Vitest, about 740 tests, about 90 s
```

`bun run format` fixes formatting. CI (`.github/workflows/ci.yml`) runs install,
tsc and eslint on every PR to `main`.

The package manager is **Bun** (`bun install`, never npm or yarn). `bunfig.toml`
has a 24 h supply-chain guard. Don't add exclusions without asking.

---

## 5. Project map

| Area              | Where                                                                                   |
| ----------------- | --------------------------------------------------------------------------------------- |
| Pages (routes)    | `src/routes/app.*.tsx` (file-based; `routeTree.gen.ts` is generated, never hand-edit)   |
| Server logic      | `src/lib/*.functions.ts` (TanStack Start `createServerFn`)                              |
| Pure helpers      | `src/lib/*.ts`, tests beside them as `*.test.ts`                                        |
| Shared lead form  | `src/components/lead-form.tsx`                                                          |
| Nav and role menu | `src/components/app-shell.tsx` (`itemsForRole`)                                         |
| Roles             | `src/hooks/use-auth.ts` (`AppRole`) + Postgres `app_role` enum                          |
| Supabase clients  | `src/integrations/supabase/` (`client.server.ts` = service role, server only)           |
| DB types          | `src/integrations/supabase/types.ts` (generated)                                        |
| SQL migrations    | `supabase/migrations/` (226 so far)                                                     |
| Edge functions    | `supabase/functions/`: Crisp (7), `cs-compose-lead`, Quo (3), `marshmallow-lead-lookup` |
| Chrome extension  | `integrations/chrome-extension/JellyJar`                                                |
| WordPress plugin  | `integrations/wordpress/`, zipped releases in `releases/wordpress/`                     |
| Docs              | `docs/` (architecture, known issues, daily tasks for staff)                             |

Stack: React 19 · TanStack Router/Start (SSR on Nitro) · TanStack Query ·
Tailwind v4 + shadcn/ui · Supabase (Postgres, Auth, Realtime, Storage, Vault)
· OpenAI · Vitest. Deployed by **Lovable** on push to `main` (Vercel is also
configured).

Roles: `admin`, `sub_admin`, `scraping`, `maturing`, `cs`, `cs_admin`,
`fb_admin`, `acc_handler`, `facebook`, `seo` (table in `README.md`).

---

## 6. Rules that prevent real bugs

- **Access has four layers.** A new page needs the route file, a `RoleGate`
  `allow` list, a nav entry in `app-shell.tsx`, **and** RLS in a migration.
  Changing a role's access means checking all four.
- Server functions: `requireSupabaseAuth` middleware + Zod validator, and use
  the request-scoped `context.supabase` so RLS applies. Use `supabaseAdmin`
  only when RLS can't express the rule.
- Never put a secret in a `VITE_` variable. Those ship to the browser.
- **Timezones are split on purpose:** the app uses Pakistan time
  (`src/lib/timezone.ts`). CS Pipeline filters use US Eastern
  (`src/lib/cs-pipeline-time.ts`). Don't call raw `new Date()` in components,
  and don't "unify" the two.
- Lead status enums: keep existing identifiers when renaming labels, and add
  new identifiers for new outcomes (see `AGENTS.md`).
- Realtime: one channel per concern, scoped by role, always keep the polling
  fallback (`src/hooks/use-realtime-sync.ts`).
- Hot database paths: prefer a targeted RPC over a broad `select *` (see
  `docs/database-io-optimization.md`).
- AI model IDs are pinned in code, not read from env vars.

---

## 7. Talking to the user

- Plain, simple English. Short sentences. Explain technical terms when needed.
- Lead with the result, then the details.
- Say clearly what was **not** done or still needs approval (unapplied
  migrations, undeployed functions, unmerged PRs).
- `/daily-update` gives a morning summary of what changed and whether the
  project is healthy.
