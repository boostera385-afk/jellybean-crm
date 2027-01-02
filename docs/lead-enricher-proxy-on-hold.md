# Lead enricher and automatic proxies: on hold

**Status: postponed on 2026-12-31 by management. Not needed for now.**
**Do not merge the `scraper` branch or PR #102 into `main`.**

## What is on hold

Our own people lookup in `integrations/apify/lead-enricher/`, including the
automatic proxy handling (`src/proxies.js`): it rotates proxies, rests blocked
ones and stops when none is free.

| Item                | Value                                             |
| ------------------- | ------------------------------------------------- |
| Branch              | `scraper`                                         |
| Pull request        | #102 (draft)                                      |
| Last feature commit | `542520a`, automatic proxy rest and lead outcomes |
| In `main`?          | No, none of this branch's commits are in `main`   |

## What this means

- Production does not use this code. Its setup is described in
  [`lead-enrichment-production.md`](lead-enrichment-production.md).
- Nothing needs to be rolled back.
- The code stays on the branch so the work is not lost.
- Until the work is resumed: no live runs, no `apify push`, no merge.

## To resume later

1. Get approval to restart the work.
2. Bring `scraper` up to date with `main` and run all the checks again.
3. Get separate approval for a live test with about 10 test leads.
4. Add CRM support for the `not_attempted` status, so those leads do not use up
   a retry.
5. Review PR #102 again before any merge.
