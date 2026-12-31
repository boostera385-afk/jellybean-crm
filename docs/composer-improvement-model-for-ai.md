# Composer Improvement Model for AI

- **Date:** 15 December 2026
- **Scope:** First customer replies in the JellyBean CS Pipeline
- **Implementation:** [PR #76](https://github.com/boostera385-afk/jellybean-crm/pull/76)

The goal is to improve AI drafts using what Customer Service corrects and what customers actually receive. The CRM keeps the original AI draft, the CS-approved reply, and the Quo delivery evidence as separate records. Feedback is saved for weekly or monthly review; it does not immediately change the live composer.

## CS workflow

1. Open the lead in **CS Pipeline → Review reply**. Generate a draft if needed. The card opens the same editor used in the lead drawer.
2. Review or edit the reply in **one text box**. Added or replaced words are marked in green. Removed wording is visible in **History & Quo delivery**. The copied reply is plain text.
3. There is nothing to score or tag. Approving saves the AI draft, the final text, the word-level changes, and which parts of the draft changed (greeting, job description, questions or visit wording), worked out by the server.
4. Click **Approve & copy**. The CRM saves the approval before copying. Send the approved text in Quo, then use **History & Quo delivery** to link the actual outgoing message. If the wording changed in Quo, the CRM flags the difference.
5. Templates show only on a lead with no AI draft, so a template never counts as a fix to the AI. A reply saved with no AI draft is recorded separately and does not count as an AI correction.

The CRM approval applies to the version reviewed. Editing after approval requires a new approval. Regenerating keeps earlier approved versions in history. A stale approval is rejected instead of replacing a newer version.

Each changed part points at part of the composer:

| Part changed       | Points at                                   |
| ------------------ | ------------------------------------------- |
| Greeting and names | Greeting: the customer's and sender's names |
| Job description    | Opening: the AI's description of the job    |
| Questions          | Question list and team rules for this job   |
| Visit wording      | Ending: visit or free estimate wording      |
| Whole reply        | The draft didn't follow the usual layout    |

**Reply quality → Where to fix** adds these up across services, most common first. Reviews saved before 16 December 2026 keep the score and reasons CS picked by hand, and are listed as earlier reviews.

### Free estimate visits

The free estimate is offered only under the team's conditions, not on every job. Every garage door lead gets "a free estimate visit", whatever the garage door job (confirmed by CS on 15 Dec 2026); every other service says "a visit". The conditions live in `FREE_ESTIMATE_RULES` in `supabase/functions/_shared/cs-composer.ts`, and a matching run records `free_estimate_<rule id>` in its warnings. To add a condition, add a rule with a test.

### Score out of 10 (earlier reviews only)

CS no longer scores drafts. Reviews saved before 16 December 2026 carry this score; new reviews are judged by what CS changed.

| Criterion                                                                | Right | Partly right | Wrong |
| ------------------------------------------------------------------------ | ----: | -----------: | ----: |
| Service accuracy: correct job, item, and relevant customer facts         |     4 |            2 |     0 |
| Question choice: useful missing details, without repeating known answers |     4 |            2 |     0 |
| Wording: clear, natural, and ready for first contact                     |     2 |            1 |     0 |

The score describes the original draft, not the edited reply. Changing one wrong service or promise can matter more than rewriting an entire sentence for tone.

## What the database records

| Record       | What it is used for                                                                                                                                                                                                                                                                    |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AI draft     | Preserves the original text, exact compose run, service, and input snapshot. The run records the model and composer policy version. The snapshot prevents later lead edits from being mistaken for information AI already had.                                                         |
| CS review    | Preserves the approved text, word-level changes, reviewer and timestamp, and review outcome (as is or edited). Earlier reviews also keep a score and reason tags. Saving a review updates the CRM reply in the same operation. Retrying the same approval does not create a duplicate. |
| Quo evidence | Links the review to a specific outbound Quo message. Quo supplies the actual text and delivery status. Copying or approving cannot mark a reply sent or delivered.                                                                                                                     |

The review tables are private. Use authorized, redacted examples for tuning. The saved source text can still contain names, phone numbers, addresses, or other identifiers even though dedicated phone fields and attachment URLs are not copied.

### Which examples count

- **Approved as-is and delivered with matching text:** a positive example of a draft that worked without edits.
- **Approved with edits and delivered with matching text:** a correction example. Compare what the model had available, what it wrote, and what CS actually sent.
- **Quo text differs from the approval:** review separately. The CRM edit is not the same as the final sent edit.
- **Delivery unverified or failed:** useful for diagnosing the workflow, but not evidence of the customer's delivered reply. Keep ambiguous shared-lead messages out of the confirmed set.
- **Verified manual first reply:** a separate reference for CS style and question priorities. No recorded AI run is not proof that a reply was manually written.

## Teach the AI

Every reply CS edits before approving teaches the AI automatically; no one has to approve it. Only the latest approval of each draft counts.

**CS Pipeline → Teach the AI** (admins and CS admins) lists those fixes, newest first, under **Teaching the AI**. Removed words are struck through, added words are green, and the card says whether Quo delivered the same text. Choose **Skip** when a fix only fits that one lead, or when the Quo text differs and you're not sure which is right. **Teach again** undoes a skip.

When the composer checks a new draft, it shows the review model up to 6 corrected drafts for the same kind of job. CS fixes rank first when they are about the same kind of job, then the 22 seed corrections. Names are masked, and a fix that holds a number, email or link, or isn't in the usual first-reply form, is never used (the card says so).

Each compose run also saves what every step produced (`cs_compose_runs.stages`): the model's opening, the catalogue's questions, a team rule, the fitted questions, and what the review changed with how many approved fixes it saw. Use it to trace a low score to the step that caused it.

### Held-out evaluation and fine-tuning

`scripts/export-reply-examples.ts` exports approved fixes as evaluation cases, split by lead into `tune.json` (about 4 in 5 leads) and `test.json` (held out). Each case hides its own fix from the review step and checks that the draft asks the same kinds of question CS settled on. Replay the held-out set with `scripts/smoke-compose-live.ts` before changing live rules. The team-correction fixtures hide their own seed correction the same way.

`--fine-tune` also writes `fine-tune.jsonl` in OpenAI's chat fine-tuning format. Nothing is uploaded and no job is started. Fine-tuning is paid and needs a few hundred approved fixes; until then, teaching from examples is the free route.

## Weekly and monthly improvement

| When                           | CS and CRM actions                                                                                                                                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First 7–10 days after rollout  | Compare unchanged vs. edited approvals, what CS changed, delivery coverage, and the most common reasons by service. Look at counts as well as percentages.                                              |
| Every week                     | Use **CS Pipeline → Reply quality → Last 7 days**. Have a CS lead confirm recurring issues and approve anonymized examples. Separate factual mistakes and redundant questions from wording preferences. |
| Each month                     | Use **Last 30 days** to compare services and composer versions. Prioritize recurring issues with enough examples, then tune the question catalogue, service-specific rules, or review examples.         |
| When a serious pattern appears | Review it sooner. Confirm it against real examples and run the same checks before changing live rules.                                                                                                  |

Review counts are **approval revisions**, not unique customers. Track exact delivered matches separately from approvals when judging what actually reached customers. Customer replies can help assess usefulness, but lack of a reply is not proof the draft was wrong.

### Before changing live composer rules

1. Keep a separate set of CS-reviewed cases for evaluation. Keep examples from the same customer or conversation together so the same lead does not inform both tuning and testing.
2. Compare the current and proposed drafts for service accuracy, unanswered questions, unsupported claims, and wording. Include examples accepted as-is, edited examples, and missing-draft cases.
3. Replay the [question selection evaluation](../scripts/eval-ask-catalogue.ts) and run the [composer tests](../src/lib/cs-composer.test.ts). Check that new rules do not reintroduce answered questions or unapproved promises.
4. Keep the change versioned and compare the next review period. Revert the rule change if it makes the reviewed outcomes worse.

Start with catalogue, rules, and approved examples. Consider fine-tuning the model only if those changes leave a recurring, measurable error.

## Rollout record — 15 December 2026

- The one-box composer interface and database functions were confirmed on the live CRM. At the verification point, one draft had been generated and saved through the new tracking path. No new approvals or Quo links had yet been recorded, so delivery was not verified end to end.
- The [database migration](../supabase/migrations/20261215100000_cs_reply_reviews.sql) was applied through the Supabase SQL Editor. The schema was verified; the CLI migration-history entry was not present at the check. Reconcile the entry before a future CLI migration push rather than rerunning the SQL.
- The dark-mode follow-up removes the input background that was hiding the green edits and adds a brighter highlight and underline. It was checked in Chrome in both themes and was not deployed at the time of this record.

## Tuning record — 15 December 2026

Composer `2026-12-15.catalogue-v3.12-tuned-from-cs-fixes` was tuned from 2,038 drafts CS fixed between 18 November and 15 December (`cs_compose_corrections`). Only the question rules and review examples changed; no model was fine-tuned.

Leads were split by `md5(lead_id)`: about three quarters to find patterns, one quarter held out. On the held-out quarter, the share of drafts asking the same questions CS sent:

| Job                             |     Before |       After |
| ------------------------------- | ---------: | ----------: |
| Light install, lights owned     |       0/19 |       19/19 |
| Drywall repair                  |       4/27 |       23/27 |
| Garage door                     |       6/50 |       38/50 |
| Appliance repair, brand unknown |       7/26 |       15/26 |
| Appliance repair, brand known   |       4/15 |        7/15 |
| **Total**                       | **21/137** | **102/137** |

- Gutter rules were left as they were: the held-out quarter showed no gain (4/10 both ways).
- Furniture assembly got a rule (pictures and address) from the tuning leads; the held-out quarter had one case, so it is not measured.
- The opening sentence comes from the model and could not be replayed offline. CS shortened it in 912 fixes; the review step now sees up to 400 saved fixes instead of the newest 80, which covered only about two days.
- Since 16 December, new fixes are saved in `private.cs_reply_reviews`, not `cs_compose_corrections`. Repeat this check with `scripts/export-reply-examples.ts` once those build up.

## Tuning record — 25 December 2026

Composer `2026-12-25.catalogue-v3.13-short-openings` was tuned from 1,701 drafts matched to the first Quo message CS sent between 15 and 25 December. CS sent 60.6% of them unchanged. Leads were split with `isHeldOut` (1,386 for finding patterns, 315 held out).

**Openings.** How much detail CS keeps depends on the trade, so only six trades are shortened (`supabase/functions/_shared/cs-opening.ts`). Detail kept by CS: moving 1 of 41, junk removal 0 of 11, lights 3 of 21, painting 12 of 69, gutter 14 of 42, drywall 5 of 15; but appliance 170 of 193 and garage door 46 of 53. Separate jobs, brands, interior or exterior, cabinets and the stories of a gutter job are kept.

**Questions.** CS asks for the issue only when the post names no fault or part. More ways of describing a fault are now recognised ("went out", "making noise", "stop working").

Replayed on the held-out leads, without calling the AI:

| Check                                                |  Before |   After |
| ---------------------------------------------------- | ------: | ------: |
| Opening matches what CS sent                         | 241/315 | 268/315 |
| Appliance questions match CS, before the review step |   22/44 |   34/44 |
| Garage door questions match CS, before the review    |   10/16 |   13/16 |

- Of the 43 held-out openings that changed, 33 now match CS and 6 that CS had sent as written no longer do.
- The review step already added the issue question to many v3.12 drafts: after it, 35 of 44 appliance and 12 of 16 garage door drafts matched. The question gain in live drafts will be smaller than the table.
- The two prompt changes need an OpenAI key to replay and were **not** measured here. Compare v3.13 with v3.12 on live replies for at least two similar weeks.
- CS often cuts a real second job ("gutter cleaning and gutter guard installation"). The composer keeps both on purpose.

## Tuning record — 31 December 2026

Composer `2026-12-31.catalogue-v3.14-kept-team-questions` stops the review step from dropping three team questions. Evidence: replies CS approved from 15 to 30 December where the review had replaced a team rule's questions (`private.cs_reply_reviews`). Replayed without calling the AI, counting the same kinds of question (and, on moves, "items" and both addresses) as a match:

| Rule                | Matched CS before |     After |
| ------------------- | ----------------: | --------: |
| Moving              |             23/47 |     35/47 |
| Gutter cleaning     |              1/16 |      8/16 |
| Appliance not named |              2/17 |     13/17 |
| **Total**           |         **26/80** | **56/80** |

- Four moving replies got worse: CS had kept the named item ("the shed").
- The guards were written after reading these same replies, so the live gain may be smaller. Check it against new approved replies around 14 January 2027: see `ai-follow-up-checks.md`.
- A guard for window cleaning was tried and removed: it lowered 4/4 to 2/4.
- Lower reasoning effort for the review was also tested on the 22 team corrections: 15/22 in both runs, against 16/22 with medium. Medium stays.
