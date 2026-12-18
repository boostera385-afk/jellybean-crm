---
name: supabase-deploy
description: Apply JellyBean database migrations and deploy Supabase edge functions to project fjscqsatzsmfivpczaud with the Supabase CLI. Use only after the user has approved applying migrations or deploying functions, or asks for it directly.
---

# Supabase deploy

Project ref: `fjscqsatzsmfivpczaud` · URL: `https://fjscqsatzsmfivpczaud.supabase.co`

**Precondition:** the user approved this deployment in the conversation, or
asked for it directly. If not, stop and ask, listing exactly what would be
applied or deployed.

## 0. Setup check (once per PC)

- `supabase --version`. If it's missing, ask before installing
  (`scoop install supabase`, or `npm i -g supabase --allow-scripts=supabase`).
- Not logged in? Ask the user to run `! supabase login` (interactive).
- Not linked? `supabase link --project-ref fjscqsatzsmfivpczaud`.
  It may ask for the database password; the user types it, never you.

## 1. Migrations

1. `supabase migration list --remote`: show which local migrations are not yet applied.
   If the remote has migrations that are missing locally, **stop and report**.
   Don't run `migration repair` without approval.
2. `supabase db push --dry-run --remote`: show the user the exact list.
3. If the list matches what was approved, run `supabase db push --remote --yes`. If it
   contains anything unexpected, stop and ask.
4. Run `supabase migration list --remote` again to confirm.
5. If the schema changed:
   `supabase gen types typescript --remote=fjscqsatzsmfivpczaud --schema public > src/integrations/supabase/types.ts`,
   then `bunx tsc --noEmit`, and commit the types on the task's branch.

Never: edit an applied migration, `db reset --linked`, `--include-all`, or
destructive SQL on production data without specific approval.

## 2. Edge functions

1. List the changed functions: `git diff --name-only origin/main -- supabase/functions`.
   A change in `_shared/` affects every function that imports it, so check
   with `grep -rl "_shared/<file>" supabase/functions`.
2. Type check if Deno is available: `deno check supabase/functions/<name>/index.ts`.
3. Deploy each one: `supabase functions deploy <name>`. The `verify_jwt`
   setting comes from `supabase/config.toml`. Don't override it with flags.
4. Needed secrets: `supabase secrets list` (names only). If one is missing,
   tell the user its name and let them set the value. Never print or invent
   secret values.

## 3. Report

Say what was applied and deployed, with the before and after of
`migration list`, plus anything skipped or still pending.
