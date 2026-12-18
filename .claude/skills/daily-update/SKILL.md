---
name: daily-update
description: Morning catch-up for JellyBean. Pulls the latest main, explains in plain English what changed since last time (code, migrations, edge functions, dependencies), checks project health, and lists open PRs. Use when the user says "daily update", "what changed", "catch me up" or "/daily-update".
---

# Daily update

Read-only except for fast-forwarding `main` and `bun install`. Never commit,
push, migrate or deploy here.

## Steps

1. **Sync**
   - `git status --short`. If there are uncommitted changes or you're not on
     `main`, say so and don't switch branches. Report from `origin/main`
     instead.
   - `git fetch --prune origin`
   - Record `git rev-parse HEAD` as OLD, then `git pull --ff-only origin main`,
     and record NEW.
   - If `bun.lock` or `package.json` changed between OLD and NEW, run
     `bun install`.

2. **What changed** (between OLD and NEW; if nothing changed, cover the last 24 h)
   - `git log --format='%h %ad %an %s' --date=short OLD..NEW`
   - New or changed migrations: `git diff --name-status OLD NEW -- supabase/migrations`
   - Changed edge functions: `git diff --name-only OLD NEW -- supabase/functions`
   - Group by area (Raw Leads, CS Pipeline, Crisp, Quo, Maturing, Facebook, …)
     using the commit scope.

3. **Supabase state** (only if the CLI is installed and linked; skip quietly otherwise)
   - `supabase migration list`. Flag any local migration that is **not
     applied** remotely. Don't apply it; offer to.

4. **Health**
   - `bun run lint`, `bunx tsc --noEmit`, `bun run test:run`. Report pass or
     fail with counts, and name the failing files or tests.
   - `gh pr list --state open` and `gh run list --branch main --limit 3`.

5. **Report**, in simple English, this shape:

   ```
   ## Daily update: <date>
   **In short:** one or two sentences.

   ### What changed
   - <area>: <plain-language summary> (<sha>)

   ### Database & functions
   - New migrations: … (applied? yes/no/unknown)
   - Edge functions changed: … (need deploy? …)

   ### Health
   | Check | Result |
   | Lint | ✅/❌ … |
   | Types | … |
   | Tests | … |
   | CI on main | … |

   ### Open PRs
   ### Suggested next steps (need your approval)
   ```

   Suggestions are only proposals. Follow the plan-and-approve workflow in
   CLAUDE.md before acting on any of them.
