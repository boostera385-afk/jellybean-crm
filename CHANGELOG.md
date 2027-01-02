# Changelog

All notable changes to JellyBean, newest first.

This file exists so changes can be **reviewed in groups** rather than as one
large diff. Each release lists review units: what changed, why, the risk, and
how to verify it independently.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions
follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

### Added

- **OpenAI models: ready for the 14 January shutdown.** Quo status can move to a new model with one
  setting (`AI_STATUS_MODEL`), without a deploy. Until it is set, nothing changes. Draft reviews get
  a larger answer limit, so long ones are no longer cut off and lost. See
  `docs/ai-follow-up-checks.md`.
- **AI mature test: bot vs team.** An admin starts it in Settings. New Yes leads then go in
  turn to the bot and the team, and Reports shows time, matches, wrong people, cost and CS
  results side by side. It runs until an admin stops it. Apply `ai_mature_test` first.
- **People Directory: clearer numbers.** Each total says what it counts, "With a mobile" is
  now **Confirmed mobile**, numbers without a type say "Type unknown", and a person with
  the same name and number in two cities is listed once. Apply
  `people_directory_list_once` first.
- **People Directory: our own leads.** JellyBean leads with a full name, city and a number
  CS has not marked bad are listed too, updated nightly, and Marshmallow customers for
  admin and sub*admin. New source and CS reached filters. \_Risk:* more personal data on
  one page; the new tables are closed to the browser and the automatic lookup never uses
  them. Apply `people_directory_crm_people` first.
- **People Directory: Show all** (admin, sub*admin): lists every saved person, 25 a page,
  sorted by newest or name, with first, last and page number buttons. \_Risk:* the whole
  list can be browsed, so other roles are refused by the database and every page opened
  is recorded. Apply `people_directory_show_all` first.
- **People Directory page** (Operations menu; admin, sub*admin, maturing): totals, and a
  free search of the saved people by name, city or full number. Admins can remove a
  person for good. \_Risk:* it shows personal data, so there is no export, the tables stay
  closed to the browser and every search is recorded. _Verify:_ sign in as CS: no menu
  entry, and the address shows "Restricted". Apply `people_directory_page` first.

- **Saved people are checked before paying for a search**: every person a lookup
  returns is saved by name and city (`people_directory`). A new lead with exactly one
  Strong match there is answered at no cost. Lead Details also links each person to
  their TruePeopleSearch profile. _Risk:_ low; the AI mature bot does not send these by
  itself. Few leads match at first. _Verify:_ Reports, "Answered at no cost".

### Fixed

- **Wrong people are no longer trusted**: since 23 December the lookup service often
  returns strangers. Such answers are labelled "Lookup: wrong people", are not reused,
  and admins are warned above 25% a day. The cause is at the service; this does not
  stop the charges. _Risk:_ low. _Verify:_ the Raw Leads banner.

- **Drafts keep the team's own questions** (composer v3.14): the AI review step could
  replace a team rule's question, and CS put it back almost every time. It can no longer
  drop the house size or stories on gutter jobs, "which appliance" until one is named, or
  "the items" on a move. Other fixes by the review stay. The draft box, green edit marks
  and saved edits are unchanged. _Risk:_ low; CS sometimes keeps a named moving item.
  _Verify:_ replayed on 80 CS-approved replies, matches went from 26 to 56.

- **Clear message when OpenAI credits run out**: Raw Leads showed the provider's raw
  error again about every second, and drafts only said they failed. Both now say the
  credits have run out. An open Raw Leads page rests 15 minutes after that error (one
  minute after any other), and drafts are not asked for twice. Sorting starts again by
  itself after a top-up. _Risk:_ low. _Verify:_ unit tests; credits must be empty to
  see it live.

- **Fewer, fuller AI sorting calls**: each call carries the whole prompt, and calls held
  about 6 posts on average. The scheduled check now sends full groups of 10, and a
  smaller group only when a post has waited 5 minutes. _Risk:_ in quiet hours a post can
  get its Yes/No up to about 5 minutes later. _Verify:_ `ai_usage_daily` shows fewer
  `raw_leads` calls per sorted post.

- **AI mature reserves a lead at once**: a quick click could claim a new Yes lead in
  the 20 seconds before the bot reserved it. It is now reserved in the same step as
  the AI's yes. Leads a person already claimed are left alone. So the team keeps work,
  a lead the bot can't use goes back at once, slow lookups go back after 10 minutes
  when fewer than 5 Yes leads are free, and none is held longer than 20 minutes.
  _Risk:_ the reservation runs while a lead is saved; an error there is only logged.
  _Verify:_ new Yes leads waiting for a lookup belong to the bot user.

- **Auto Run on Incogniton 4.x** (Bridge 2.3.0, JellyJar 7.9.0): profiles opened but
  JellyJar never started. 4.x gives the debugging port only in the launch answer,
  which older Bridges didn't ask for. The Bridge now asks for it, finds it in the
  running browser when the answer is late, and loads its own JellyJar copy
  (`C:\ProgramData\JellyBean\JellyJar`) into every profile. It knows all 4.x statuses,
  leaves out profiles open on another PC, starts two at a time, reports a missing
  JellyJar in about 25 seconds and names a broken proxy. JellyJar tries a search
  that didn't load once more and trims old data by itself. The CRM shows each PC's
  Incogniton version. _Risk:_ the Bridge's copy has its own sent-posts memory, so
  each profile's first run sends some known posts again; the CRM skips them.
  _Verify:_ run one real profile on a 4.x PC, then a group of three.

### Added

- **AI usage log**: every OpenAI call saves its feature, model, tokens and result in
  `ai_usage_log` (no customer text; kept 90 days), with daily totals in
  `ai_usage_daily`. Migration `20261231120000`. _Risk:_ none to the AI features: a
  failed save is ignored. _Verify:_ `select * from ai_usage_daily`.

- **AI mature every day, and marked as automatic**: the bot stopped for good after
  100 leads. Its limit is now per Pakistan day (60), reserving follows the same
  limit, and reserved leads are held 45 minutes. Leads it sends carry an
  **Auto · AI Mature** mark, and Reports show the bot user always and day by day.
  _Risk:_ applying the migration starts the bot again if its switch is on.
  _Verify:_ Settings > AI mature counts today's leads; the marks show in CS Pipeline.

- **Auto Run without a person** (migration `20261228140000_auto_run_by_itself.sql`,
  Bridge 2.4.0): the next group starts when the last one has no waiting profile
  left. A pause made by the Bridge ends by itself, up to 3 times in a row. At the
  end of a plan's day nothing stays open, so the next day starts fresh. A launch by
  hand starts the 4 hour rest too, and gives that profile the current JellyJar and
  its CRM name. A login page must stay 20 seconds before a person is asked. Memory
  is counted in GB per profile. The page shows the time per profile, group and
  round, a plan can hold all profiles without a group, and there is a summary of
  the last 7 days. _Risk:_ apply the migration before the merge, as the page reads
  its new columns; older Bridges keep working. Two runs can be open side by side on
  a PC, and a profile launched in the CRM now has a local debugging port, as in Auto
  Run. _Verify:_ run two small groups on one PC, and see the second start while the
  last profile of the first is still working.
- **Auto Run plans** (migration `20261226080000_auto_cycles.sql`, Bridge 2.2.0):
  pick groups or profiles, their order and a PC, and they run one after the other
  by themselves, in a cycle or once a day. Default: 12:00 to 22:00 Pakistan time,
  Sunday off. The 4 hour rest stays. A failed profile never stops the plan; a
  group where nobody worked pauses it. Popups and Windows messages tell when a
  group had failures, the plan is paused or its PC is offline. A profile that
  needs a login is left out until the next day. While a PC has a plan, its daily
  run is off. _Risk:_ the plan opens real profiles without a person; Pause or
  Stop ends that. _Verify:_ plan two small groups and watch one round.

### Changed

- **Shorter first replies for CS** (composer v3.13, `cs-compose-lead`): the
  opening names the job only for moving, junk removal, lights, painting, gutter
  and drywall, where CS cut the extra detail nearly every time. Garage door and
  appliance openings keep the fault. A garage door or appliance post that names
  no fault or part is now asked what the issue is. The review step learns from
  the newest 400 CS fixes instead of 80 (about one day). A wrong Service label
  no longer sets the job or a free estimate. _Risk:_ a few openings lose detail
  CS would have kept. _Verify:_ compare v3.13 with v3.12 in CS Pipeline → Reply
  quality after a week.

### Fixed

- **An updated profile no longer looks outdated**: a profile's version only
  changes when it next sends posts, so closed profiles kept "update to v7.8.0"
  after Update all profiles. They now say "v7.7.0 at last run" and "v7.8.0 loads
  next time it opens on" the PC, when Auto Run last opened them on a PC whose
  JellyJar files are all the latest. "Seen" is now "Last report".
- **The same post is saved once**: two profiles that sent one post at the same
  moment both got it saved (624 extra rows in 14 days). New rows use the post ID
  as their unique key, so the database refuses the copy. A repost (same person,
  area and text within 7 days) goes to Duplicate, and a different post by the
  same customer stays a new lead. If a duplicate check fails, nothing is saved and
  JellyJar sends again. See `docs/duplicate-handling.md`. _Risk:_ a problem with
  the lookups delays new leads instead of letting copies in. _Verify:_ the query
  at the end of that document returns 0 for new days.
- **A raw lead is forwarded once** (migration
  `20261225190000_one_cs_lead_per_raw_lead.sql`): a double click or two people at
  once made two CS leads. The database now refuses the second one, for new leads
  only, and the CRM says "Already forwarded to CS". Drafts are tied to their raw
  lead too. The phone warning looks back 30 days instead of 48 hours.
- **Nextdoor's limit is noticed** (JellyJar 7.8.0, Bridge 2.1.0, migration
  `20261225150000_nextdoor_state.sql`): on "Throttled, wait 3600 seconds"
  JellyJar stops, Auto Run closes the profile and shows until when it must stay
  closed, and new runs leave it out until then. Two limited profiles within 30
  minutes pause the run. JellyJar pauses 1 minute between searches, and a
  profile rests 4 hours between two rounds, also in the daily run.
- **Logins stay visible**: a profile that Nextdoor logged out, or asks for a
  check, is marked on Browser Profiles until it works again, also after the run.
- **Auto Run in profiles with a proxy** (Bridge 2.0.1): Incogniton sends every
  request through the proxy, so JellyJar never reached the Bridge and the profile
  stayed at "Waiting for JellyJar". The Bridge now asks JellyJar itself, through
  the profile's local debugging port. Connected PCs update by themselves.

### Changed

- **Auto Run is easier to read**: one set of status colours (blue working, green
  done, amber needs a person, red failed, grey waiting), number tiles, groups by
  priority with Select all, and a bar that moves with every search. Run all asks
  first. Table headings sit exactly above their values, in every table with this
  style. The other Browser Profiles tabs use the same colours.

### Added

- **Posted before** (Raw Leads): a label when maybe the same customer posted
  something else in the last 90 days, with the latest post and what happened to
  it. It never hides or moves a lead. Needs the migration above.
- **Auto Run** (Browser Profiles): pick groups or profiles, or Run all, and one
  click opens, runs, checks and closes them on a connected PC, as many at a time
  as the PC can take. Problems are retried first, then pop up in the CRM with
  Try again / I fixed it / Skip. Needs migration `20261225120000_auto_run.sql`,
  Bridge 2.0.0 and JellyJar 7.7.0. _Risk:_ the Bridge downloads its own updates;
  it takes them only from the CRM, checks a fingerprint and undoes a broken one.
  _Verify:_ connect one PC, run one profile, then one group.
- **Launch waits until the profile is open** (with Bridge 2.0.0), up to 3 tries,
  so a group no longer opens faster than Incogniton can follow.
- **Release downloads** workflow: builds the JellyJar and Bridge zips after a
  merge and uploads them. Needs the repository secret
  `SUPABASE_SERVICE_ROLE_KEY`; without it nothing is uploaded.
- **JellyJar column** (Browser Profiles): profiles launched in the last 7 days
  without a report now show "Launched, no report" instead of "Not reporting". A
  yellow badge opens Update all profiles. Posts sent without a profile name are
  counted per version (`extension_unnamed_reports`) instead of being ignored.
  Needs migration `20261225090000_extension_unnamed_reports.sql`; until it is
  applied, only that count is missing.
  - **Verify:** `bunx vitest run src/lib/extension-heartbeat.test.ts src/lib/extension-heartbeats-sql.test.ts`.
- **Update all profiles** (Browser Profiles) and **Bridge 1.1.0**: one click
  replaces JellyJar's files on this PC. The Bridge source now lives in
  `integrations/incogniton-bridge/`. It takes updates only from the live CRM
  address, writes only to JellyJar folders chosen in its installer, and puts the
  old files back if an update fails. Its installer and uninstaller now stop only
  the Bridge. Each PC needs the new Bridge installed once.
  - **Verify:** `bunx vitest run src/lib/incogniton-bridge.test.ts`.
- **JellyJar 7.6.0**: the Account area comes from Browser Profiles, and so does
  the profile name when the logged-in Nextdoor name is exactly one profile's.
  Otherwise it is picked once from a list. Empty fields no longer stop a run.
  It also reloads itself after its files are replaced, once no run is active.
  Upload the 7.6.0 zip before merging, or every profile shows as out of date.
  - **Verify:** `bunx vitest run src/lib/jellyjar-profile.test.ts`.
- **JellyJar download window** (Browser Profiles): the **Extension** button shows
  the version and opens a window with the version read from the stored zip, its
  upload date, what is new, profile counts and the update steps. It warns when
  the stored zip is not the latest version. Downloads are named with the
  version, like `JellyJar-7.5.0.zip`. The backup lead prompt also accepts
  sliding, patio and glass door work, like the saved one.
  - **Verify:** `bunx vitest run src/lib/extension-download.test.ts`, then press
    **Extension** on Browser Profiles.
- **No manual scoring** (CS Pipeline): the reply box is one box. CS edits the
  AI draft and taps **Approve & copy**; the score boxes, the "What did you
  change?" checkboxes and **Write manually** are gone, and templates show only
  on a lead with no AI draft. The server records the draft, the final text,
  the word-level changes and which parts changed (`changed_parts`:
  greeting, opening, questions, ending, other). **Reply quality → Where to
  fix** counts the parts. Every edited approval now teaches the AI
  automatically; **Teach the AI** is only for skipping a fix.
  - **Migration:** `20261216110000_cs_reply_auto_review.sql` adds
    `changed_parts`, lets new reviews have no score (rubric version 2), adds
    `cs_save_reply`, and updates the state, summary, queue and examples RPCs.
    Earlier reviews keep their scores and reasons. Apply it before deploying
    the app, which calls `cs_save_reply`.
  - **Verify:** `bun run test:composer` (includes a PGlite test of the
    migration on top of the earlier two).
- **Teach the AI** (CS Pipeline, admins and CS admins): every reply CS edited
  before approving waits for a CS lead to choose **Use to teach** or **Skip**.
  Approved fixes become examples for the composer's review step, ranked first
  for the same kind of job (`cs_approved_reply_examples`,
  `approvedExamples` in `cs-compose-examples.ts`).
  - **Migration:** `20261216100000_cs_reply_examples.sql` adds
    `private.cs_reply_examples`, three RPCs, and `stages` / `review_model` on
    `cs_compose_runs`. The Edge Function works before it is applied: examples
    and stages are best effort.
  - **Verify:** `bun run test:composer` (includes a PGlite test of the RPCs).
- Each compose run saves what every step produced (`stages`) and the review
  model, so a low score can be traced to its step.
- `scripts/export-reply-examples.ts` exports approved fixes as tuning and
  held-out test cases, split by lead, and optionally as fine-tuning JSONL
  (no upload, no job). Evaluation cases hide their own answer from the review
  step, and `expectedKeys` checks the draft asks what CS asked.

### Fixed

- CS changes in the reply box are easier to see in dark mode: the green
  highlight is brighter and every change is underlined, in both themes.
- The green edit highlight in the reply box now actually shows. The app's
  global input style painted every textarea with an `!important` background,
  which covered the highlight layer under the reply box (74% in dark mode,
  80% in light), so edits looked almost unmarked. The reply box opts out with
  `data-highlight-editor` and draws the input background on its frame
  instead. Under the box, CS also sees **Your edits: N words added, M
  removed** and **See what changed**, which shows the draft with additions
  marked and removals struck out (also used in the history). Verify: open a
  lead with an AI draft in dark and light mode, type a few words, and check
  they show green with an underline.
- On a lead with **no AI draft**, edits in the reply box now show in green
  too, compared with the saved reply or the template CS picked. These
  replies still save as manual, so they never teach the AI. Verify: open a
  lead that says "No AI draft yet", pick a template or edit the saved text,
  and check the new words show green.

### Changed

- **Composer tuned from CS fixes** (`2026-12-15.catalogue-v3.12-tuned-from-cs-fixes`):
  the question rules now ask what CS sent in 2,038 fixed drafts. Drywall asks
  pictures and address; garage door asks availability and address (or whether
  they have the part, for a replacement); appliance repair asks the brand and
  address, or availability when the brand is known; light install with lights
  owned asks when to do it; new furniture assembly rule. The review step sees
  up to 400 saved fixes (was 80). On held-out leads, drafts matching CS's
  questions went from 21/137 to 102/137.
  - **Risk:** openings are unchanged and untested offline; gutter rules unchanged.
  - **Verify:** `bun run test:composer`.
- Free estimate visits follow `FREE_ESTIMATE_RULES` (`cs-composer.ts`). CS
  confirmed on 15 Dec 2026 that every garage door lead gets "a free estimate
  visit", whatever the garage door job, as in the team's corrected replies;
  every other service says "a visit". A matching run records
  `free_estimate_garage_door` in its warnings. Composer version
  `2026-12-15.catalogue-v3.11-garage-door-free-estimate`.
  - **Risk:** low; only the last words of a reply change.
  - **Verify:** `bun run test:composer`.
- The composer's offline tests run in CI (`bun run test:composer`).
- A compose run records `style_preferences_skipped` when saved style notes
  belong to an older composer version, instead of dropping them silently.
- CS Pipeline: each edit reason explains when to pick it, and **Reply quality**
  shows **Where to fix**: the reasons across services, most common first, with
  the part of the composer each one points at.

### Added

- CS first-reply composer learns from the team's corrections.
  - **Team question pairs** (`cs-team-corrections.ts`): for 15 kinds of job
    (carpet/rug, drywall, appliance repair, dryer vent, windows, ceiling fan,
    lights, garage door, gutters, moving, siding, popcorn ceiling, picture
    hanging...) the reply asks what the team corrected drafts to ask, and the
    model can no longer swap those questions for the address or availability.
  - **Review step** (`cs-compose-review.ts`): a stronger model
    (`gpt-5.4-mini`) reads the finished reply against the customer's post and
    fixes the opening and questions, guided by corrected drafts for the same
    kind of job. Every fix is checked like the rest of the pipeline (no new
    words, prices, promises or already-answered questions); a refused part
    keeps the draft's own version, and a failed call sends the draft as is.
  - **Corrections are saved** (`cs_compose_corrections` + trigger): each AI
    draft is stored beside the text the agent keeps in Marketing Notes, names
    masked, and edited ones become review examples. Set `status = 'rejected'`
    to drop one.
  - **Regression set**: `scripts/fixtures/cs-team-corrections.json`, the 22
    corrected leads, for `scripts/smoke-compose-live.ts`.
  - **From 15 days of delivered replies** (2,899 messages): garage door
    replies now end "free estimate visit", as ~95% of the team's did; gutter
    cleaning asks single or double story first (34% replied vs 6% for the
    size of the house); and phrasings the detector missed ("our own lights",
    "isnt cooling", "not spinning", "shaking", "popped off", "single level
    house") now count as answered, so ~170 kinds of re-asked questions stop.
  - Risk: one more model call per draft (cost, a few seconds). Verify: apply
    the migration, deploy `cs-compose-lead`, run the smoke script on the
    fixture, and check `warnings` for `review_*` on a few drafts.

### Changed

- Raw-leads AI prompt: the saved rule "if someone is recommending a guy or
  company is a straight NO" was also catching posts ASKING for a
  recommendation ("Can anyone recommend a garage door repair company?"), so
  about 220 a month were marked No. Offering/advertising and praising a
  provider stay NO; asking for a recommendation for an included service is
  YES, with examples. The included-services list is unchanged. The built-in
  fallback prompt now mirrors the saved one (previous prompt kept as
  shared_state lead_ai_prompt_backup_20261105). Applies to new posts only;
  posts already classified are not re-checked.

- New CS status "Old Leads" (`old_lead`, a new enum identifier). The 3,597
  leads still in "New to contact" more than two months after they were created
  (11 Jun - 3 Sep 2026) were moved to it, each with a status-history entry.
  It has its own pipeline tab, a Reports colour and a Google Sheets label.

- CS compose (`2026-11-05.catalogue-v3.5-polished`): every composed draft now
  gets a model-free clean-up pass for the slips found in a month of real
  drafts: "share picture of" -> "share a picture of", "let me know do you" ->
  "let me know if you", lowercased brands and "christmas", double spaces,
  "what the issue you facing", agreement slips ("as its stopped"), "service"
  said twice and doubled small words. Both composer prompts now also ask for
  correct grammar and normal capitalisation.
- The lead card and drawer warn when a draft's "Hi \_\_\_" does not match the
  customer's name (mostly hand-written drafts, or a name edited after
  composing). It only warns; the text is never changed.

- AI status (policy `quo-auto-v7`, same `gpt-4.1-mini` model) now reads what a
  customer means instead of requiring explicit wording: "already got that
  fixed", "we're all set", "my husband did it" are already_got_someone, a
  question about price or timing is interest, and replies are read against the
  question they answer. It returns review only when the meaning is genuinely
  unclear. The confidence floor moves from 0.85 to 0.8 to match the prompt's
  scale. Every automated lead is re-read once under v7.
- The AI no longer overwrites a status a person chose: it may change a status
  only when it is Delivered, was set by the AI, or was never set by a person.
  This applies to classified runs and to the 6h no-reply flip.

- Completed Quo calls now mark leads as called. Call deliveries were being
  dropped because their numbers were not where message events keep them, and a
  call placed after the customer's first reply was never recorded
  (`quo_last_call_at`). Verify: call a lead, its "not called yet" badge clears.
- The AI badge on a status now reads "AI updated status"; a status set by a
  person shows "by <name>" instead.
- New status history: a History button on each lead card, table row and the
  lead drawer opens every status the lead has had, who changed it (AI or the
  person) and when. Backfilled from activity logs and AI runs.
- AI pipeline automation applies only to leads created from 4 Nov 2026 (PKT).
  The 669 older leads the AI had changed were restored to the status a person
  last set, automation is off for older leads, and they show the AI comparison
  chip next to the manual status again, as before.
- The scheduled "no reply after 6h" flip is now recorded as an AI change, not
  as a human edit.

- Added a Quo `call.completed` API subscription so completed outbound calls
  remove the incorrect “not called yet” state on matching CS leads.
- Reports now states explicitly that automatic AI status updates started on
  November 4, 2026.
- CS Pipeline AI status is now guarded automation instead of comparison-only:
  a person must select Delivered once, after which Quo/AI may update the
  existing status and marks it with an AI badge.
- Human status changes remove AI provenance; results completed after a newer
  human decision are rejected as stale.
- Inconclusive or failed classifications keep the current status and enter the
  new filter-aware Needs Review section.
- Updated the Reports wording and in-app Quo documentation to describe the live
  automation, one-minute sweep, and uncapped queue accurately.

### Security

- The Google Sheets settings can be changed only by admins and sub admins.
  The save function behind the Google Sheets page accepted calls from anyone,
  and the webhook address it saves receives every new lead's name and number.
  The never-applied `20260907120000_save_google_sheets_config_rpc.sql` is
  rewritten the same way before it is ever applied.
  - **Verify:** save the webhook address on the Google Sheets page as an admin.

### Database

- Added status provenance, automation-gate, and review columns to
  `qualified_leads`, plus a partial Needs Review index.
- Updated the fenced Quo completion, webhook queue, no-reply transition, and CS
  count functions without changing any existing `cs_status` enum identifier.
- `docs/migration-history.md` records how the live migration history differs
  from the repo, and the repair to run before any `supabase db push`. The
  history itself was left unchanged.
- Added two migrations that were applied and recorded live but never
  committed: `20260909110551_processed_leads_export_security_invoker.sql` and
  `20261023064126_quo_ai_claim_inbox_match.sql`. Both are already applied.

---

## 2026-10-01 — Documentation rewrite, type fixes, CI green

First CI-green state. Three commits, eight review units.

| Commit    | Type          | Files |         Net |
| --------- | ------------- | ----: | ----------: |
| `7c08ad6` | `style(lint)` |    20 | +338 / −260 |
| `c591d29` | `fix(types)`  |    11 | +306 / −180 |
| `38fceaa` | `docs`        |     7 | +1596 / −74 |

### Outcome

| Gate                             | Before        | After       |
| -------------------------------- | ------------- | ----------- |
| `bunx tsc --noEmit`              | 34 errors     | **0**       |
| `bunx eslint . --max-warnings 0` | 35 warnings   | **0**       |
| `bun run test:run`               | 46 / 46       | 46 / 46     |
| `bun run build`                  | not run in CI | passes      |
| **CI**                           | **failure**   | **success** |

No database migration. No environment variable added or removed. No change to
RLS, authentication, or the lead lifecycle.

---

### Review unit 1 — `docs`: README rewrite

**Files:** `README.md`, `.env.example`, `.lovable/plan.md`

The README described a system that no longer matched the code.

| Claimed               | Actual                                                                 |
| --------------------- | ---------------------------------------------------------------------- |
| Role `processor`      | Renamed `maturing` in migration `20260619183000`                       |
| 8 roles               | 9 — `cs_admin` was missing entirely                                    |
| AI model `gpt-5-nano` | `gpt-5.4-nano-2026-03-17` (classification), `gpt-4o-mini` (rephrasing) |
| Crisp integration     | Not mentioned at all — 4 edge functions, 5 tables, 11 server functions |
| —                     | Access-code second factor for non-admins not mentioned                 |
| —                     | Supabase Vault credential storage not mentioned                        |
| —                     | PKT / Eastern / UTC timezone split not mentioned                       |

`.env.example` gaps closed: `VITE_GOOGLE_SHEETS_WEBHOOK_URL` is read by
`google-sheets-sync.ts` but was undocumented; `OPENAI_MODEL` and
`VITE_SUPABASE_PROJECT_ID` are declared but read by no code, now flagged as such.

`.lovable/plan.md` is an 8-stage performance plan that was never started. Now
carries a banner listing what it proposed versus what actually exists, so it
cannot be mistaken for a description of the system.

**Risk:** none — documentation only.

---

### Review unit 2 — `docs`: new technical documentation

**Files:** `docs/architecture.md`, `docs/backend-verification.md`, `docs/known-issues.md`, `CONTRIBUTING.md`

- **`architecture.md`** — request lifecycle, auth propagation, the four
  independent authorization layers, caching config, realtime channel rules, the
  domain model, and conventions for new code.
- **`backend-verification.md`** — read-only production audit of the live Supabase
  project. Method, evidence, and reproduction commands.
- **`known-issues.md`** — prioritised P1–P8 defect register plus a record of
  everything resolved and why.
- **`CONTRIBUTING.md`** — workflow, conventions, review checklist.

**Risk:** none.

---

### Review unit 3 — `fix(types)`: the `TS2589` generic collapse

**Files:** `src/lib/crisp.functions.ts`

The single highest-leverage fix; **caused roughly 30 of the 34 errors**.

`assertCrispAccess` and `assertAdmin` declared their own structural Supabase
client type. TypeScript therefore had to structurally compare that shape against
`SupabaseClient<Database>`, which forced instantiation of the entire generated
schema (~1,718 lines: 24 tables, 3 views, ~40 functions, 3 enums) and exhausted
the compiler's instantiation budget.

```text
error TS2589: Type instantiation is excessively deep and possibly infinite.
```

Every `TS2345` elsewhere in the file was the same generic collapsing one level up.

**Fix:** both guards now accept the client as `unknown` and narrow once through a
shared `fetchCallerRoles` helper, so accepting a client costs no structural
comparison. A deliberately shallow `RoleQueryClient` type documents the single
query performed. **No `any` introduced.**

**Risk:** low. Access control logic is unchanged — same roles, same rejection
message. Verify by attempting Crisp Chat as `maturing` and confirming it is still
refused.

---

### Review unit 4 — `fix(types)`: untyped Crisp payloads

**Files:** `src/routes/app.crisp-chat.tsx`, `src/lib/crisp.server.ts`

The highest **real-world** risk in the set, because customer attachments are
involved.

`MessageRecord.raw_payload` was `Record<string, unknown>`, so a
`typeof x === "object"` guard narrowed to bare `object` and reading `.url`,
`.size` or `.duration` failed to compile. A mistyped attachment field silently
drops a customer's photo.

**Fix:** explicit `CrispAttachmentContent` and `CrispRawPayload` shapes, narrowed
once into a local `attachmentContent` reused for the later `duration` read.
`parseMessageContent` now narrows `raw` before reading `.text` / `.name`.

**Risk:** low, but visually verifiable. Confirm customer image and file
attachments still render, and voice notes still show "(Ns)".

---

### Review unit 5 — `fix(types)`: `QueryBuilder` shape

**Files:** `src/lib/crisp.server.ts`

`.data` / `.error` were destructured from a `QueryBuilder` type that modelled
only chaining. PostgREST builders are **both** chainable and thenable, so
`QueryBuilder` is now an `interface` extending `PromiseLike<…>`.

This also fixes runtime typing for the bulk message upsert.

**Risk:** low.

---

### Review unit 6 — `fix(types)`: literal shape mismatches

**Files:** `src/lib/crisp.functions.ts`, `src/components/crisp-message-notifier.tsx`, `src/lib/nextdoor-leads-webhook.ts`

- Crisp API response cast to the `Json` column type (which is what `res.json()`
  actually returns).
- `crisp-message-notifier.tsx`: `conversation_id` is `string | undefined` but is
  used both to fetch the conversation and to build the alert. Added a real guard
  (`if (!newMsg?.id || !newMsg.conversation_id) return;`) rather than a cast —
  an alert with no conversation cannot be actioned, so dropping it is correct.
- `nextdoor-leads-webhook.ts`: declared `data?: Record<string, string> | null`
  while the column is JSONB. `data` was never read from those rows, so the unused
  field was dropped instead of cast.

**Risk:** low. The notifier guard means a message with no `conversation_id` no
longer raises a toast — correct, but it is a behaviour change worth noting.

---

### Review unit 7 — `fix(types)`: Deno edge functions

**Files:** `supabase/functions/deno.json` (new), `supabase/functions/crisp-sync-history/index.ts`, `tsconfig.json`

Edge Functions are Deno, not Node. They had no `deno.json`, so editors
misdiagnosed them — the giveaway was diagnostics pointing at VS Code's own
`lib.scripthost.d.ts`. Underneath that noise were **genuine** errors:
`messagesList` is `Record<string, unknown>[]`, so `timestamp` was `unknown` and
the code did arithmetic and `new Date()` on it.

- Added `supabase/functions/deno.json` with Deno compiler options.
- Explicitly excluded `supabase/` from the app `tsconfig.json`.
- Added a `toTimestamp()` coercion helper handling epoch ms, numeric strings and
  ISO strings.

Side benefit: `toTimestamp` removes the literal string `"undefined"` from
generated Crisp message IDs, which could previously have collided.

**Risk:** low-medium — this is production sync code. The coercion is strictly more
robust than `x.timestamp || 0`. **Recommend one manual sync run** and a check that
`crisp_messages.sent_at` is still correct and messages are still in order.

---

### Review unit 8 — `style(lint)`: memoisation, imports, fast refresh

**Files:** 20 — `app.analytics.tsx`, `app.reports.tsx`, `app.crisp-chat.tsx`, `app.cs-leads.tsx`, `app.submit-lead.tsx`, `lead-form.tsx`, `confirm-dialog.tsx`, `lead-attachments.tsx`, `app.forwarded-leads.tsx`, `app.raw-leads.tsx`, `app.lead-assignment.tsx`, `drafts-dialog.tsx`, `service-assignment-tab.tsx`, `settings/crm-updates-tab.tsx`, 3 new modules

**8a — 14 real performance fixes.** Values like `x.data ?? []` allocate a fresh
array every render, so dependent `useMemo`s **never memoised** and recomputed on
every render. Affected `series`, `prevSeries`, `csBuckets`, `forwarders`,
`deptRows`, `rawRows`, `rawUsers`, `allProfiles`. Analytics and Reports should
feel noticeably snappier.

**8b — 2 genuine missing dependencies.** `isFacebook` is a boolean primitive;
`qc` is the context QueryClient singleton whose identity is fixed for the app
lifetime, so the mount-once Realtime subscription at `app.cs-leads.tsx` still
runs exactly once.

**8c — 5 deliberate suppressions in `app.crisp-chat.tsx`.** `loadConversations`,
`loadMessages`, `loadNotes`, `loadWorkspaces`, `loadWorkspaceCounts` are plain
`async` functions with a new identity every render. The page already mirrors
mutable state into refs to keep these effects mount-once. Adding them as
dependencies would re-run those effects **every render** — for the effect at
line 891 that means rebuilding the Supabase Realtime channel and 30 s poll
interval each render. `app.cs-leads.tsx` carries an explicit comment that a
duplicate Realtime subscription would **double message billing for every CS
user**. Obeying the rule here is actively harmful, so each site is suppressed
with a comment explaining why.

> **Follow-up:** stabilise the loaders with `useCallback` so the rule can be
> satisfied honestly. Needs `convPage` mirrored to a ref, and browser
> verification of infinite scroll. Tracked in `docs/known-issues.md`.

**8d — 14 fast-refresh hygiene fixes.** Non-component exports moved out of
component modules so Fast Refresh works correctly in development.

| New module                           | Contents                                                       | Importers updated |
| ------------------------------------ | -------------------------------------------------------------- | ----------------: |
| `components/confirm-dialog-store.ts` | `confirmDialog`, `confirmDiscardUnsaved`, types, pending store |                 7 |
| `lib/lead-form-utils.ts`             | `formatPhoneInput`, `uploadLeadImages`                         |                 2 |
| `lib/lead-attachments.ts`            | `toStoragePath`, `useSignedLeadUrls` (split from `.tsx`)       |                 2 |

Eight file-local exports in `app.crisp-chat.tsx` and `app.reports.tsx` were dead
`export` keywords — nothing imported them, so the keyword was simply removed.

**Risk:** low for 8a, 8b, 8d. **8c is deliberate no-op** — current behaviour
preserved exactly.

---

### Duplications found and deliberately NOT fixed

Worth a product decision rather than a silent code change.

| Duplication                       | Detail                                                                | Why left                                                                                                                      |
| --------------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `CS_LABELS` defined 3×            | `app.reports.tsx`, `app.analytics.tsx`, `app.index.tsx`               | **Not identical** — coverage and casing differ (`"Wrong Number"` vs `"Wrong number"`). Consolidating changes rendered labels. |
| `isCrispMaskedMessage` defined 3× | `app.crisp-chat.tsx`, `crisp-message-notifier.tsx`, `crisp.server.ts` | Bodies equivalent, but two copies are client-side and one server-side. A shared import needs care.                            |
| `formatPhoneInput` defined 2×     | `lead-form.tsx` (now `lib/lead-form-utils.ts`), `app.raw-leads.tsx`   | Local copy in `app.raw-leads.tsx` kept to avoid widening that file's diff.                                                    |

---

### Verification performed

| Check | Command                          | Result             |
| ----- | -------------------------------- | ------------------ |
| Types | `bunx tsc --noEmit`              | 0 errors           |
| Lint  | `bunx eslint . --max-warnings 0` | 0 warnings, exit 0 |
| Tests | `bun run test:run`               | 46 / 46            |
| Build | `bun run build`                  | succeeds           |
| CI    | GitHub Actions                   | **success**        |

### Recommended manual checks before release

Not covered by automated tests — no component, integration, or E2E layer exists.

1. **Crisp attachments** — customer image, file, and voice-note render correctly.
2. **Crisp history sync** — run one sync; confirm `sent_at` values and message order.
3. **Confirm dialogs** — `confirmDialog` and "discard unsaved changes" still work
   on Raw Leads, Forwarded Leads, Lead Assignment, Drafts, and the Users tab.
4. **Lead attachments** — image upload and thumbnail on the lead form and Manual Lead.
5. **Analytics and Reports** — charts and totals unchanged.
6. **Realtime** — open CS Pipeline in two browsers; a new incoming message should
   appear in both without duplicate toasts.

---

## Earlier work

Pre-2026-10-01 history is in `git log`. Notable prior milestones:

- `20260914` — pending-lead reminders and CS Pipeline routing
- `20260911` — bulk "assign N leads to me" and duplicate auto-routing
- `20260829` — database I/O optimisation (see `docs/database-io-optimization.md`)
- `20260818` — Crisp multi-workspace support with Vault-backed credentials
- `20260722` — service-based CS assignment routing
