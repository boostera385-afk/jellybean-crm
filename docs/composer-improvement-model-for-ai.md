# Composer Improvement Model for AI

- **Date:** 15 December 2026
- **Scope:** First customer replies in the JellyBean CS Pipeline
- **Implementation:** [PR #76](https://github.com/boostera385-afk/jellybean-crm/pull/76)

The goal is to improve AI drafts using what Customer Service corrects and what customers actually receive. The CRM keeps the original AI draft, the CS-approved reply, and the Quo delivery evidence as separate records. Feedback is saved for weekly or monthly review; it does not immediately change the live composer.

## CS workflow

1. Open the lead in **CS Pipeline → Review reply**. Generate a draft if needed. The card opens the same editor used in the lead drawer.
2. Review or edit the reply in **one text box**. Added or replaced words are marked in green. Removed wording is visible in **History & Quo delivery**. The copied reply is plain text.
3. **Score the original AI draft**, even if it needs no edits. If you make changes, select why: wrong service, missed detail, already answered, wrong question, wording or tone, or other. Explain changes marked **Other**.
4. Click **Approve & copy**. The CRM saves the approval before copying. Send the approved text in Quo, then use **History & Quo delivery** to link the actual outgoing message. If the wording changed in Quo, the CRM flags the difference.
5. If you write from scratch, use **Write manually**. Manual replies are recorded separately and do not count as AI approvals or AI corrections.

The CRM approval applies to the version reviewed. Editing after approval requires a new approval. Regenerating keeps earlier approved versions in history. A stale approval is rejected instead of replacing a newer version.

Hover an edit reason, or read the line under the boxes, to see when to pick it. The reasons map to parts of the composer:

| Reason           | Points at                                 |
| ---------------- | ----------------------------------------- |
| Wrong service    | Opening: the AI's description of the job  |
| Missed detail    | Opening: the AI's description of the job  |
| Already answered | Answer check: what the post already says  |
| Wrong question   | Question list and team rules for this job |
| Wording or tone  | Wording and polish                        |
| Other            | Read the notes                            |

**Reply quality → Where to fix** adds these up across services, most common first.

### Free estimate visits

The free estimate is offered only under the team's conditions, not on every job. Every garage door lead gets "a free estimate visit", whatever the garage door job (confirmed by CS on 15 Dec 2026); every other service says "a visit". The conditions live in `FREE_ESTIMATE_RULES` in `supabase/functions/_shared/cs-composer.ts`, and a matching run records `free_estimate_<rule id>` in its warnings. To add a condition, add a rule with a test.

### Score out of 10

| Criterion                                                                | Right | Partly right | Wrong |
| ------------------------------------------------------------------------ | ----: | -----------: | ----: |
| Service accuracy: correct job, item, and relevant customer facts         |     4 |            2 |     0 |
| Question choice: useful missing details, without repeating known answers |     4 |            2 |     0 |
| Wording: clear, natural, and ready for first contact                     |     2 |            1 |     0 |

The score describes the original draft, not the edited reply. Changing one wrong service or promise can matter more than rewriting an entire sentence for tone.

## What the database records

| Record       | What it is used for                                                                                                                                                                                                                                      |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AI draft     | Preserves the original text, exact compose run, service, and input snapshot. The run records the model and composer policy version. The snapshot prevents later lead edits from being mistaken for information AI already had.                           |
| CS review    | Preserves the approved text, word-level changes, reviewer and timestamp, score and rubric version, reason tags, and review outcome. Saving a review updates the CRM reply in the same operation. Retrying the same approval does not create a duplicate. |
| Quo evidence | Links the review to a specific outbound Quo message. Quo supplies the actual text and delivery status. Copying or approving cannot mark a reply sent or delivered.                                                                                       |

The review tables are private. Use authorized, redacted examples for tuning. The saved source text can still contain names, phone numbers, addresses, or other identifiers even though dedicated phone fields and attachment URLs are not copied.

### Which examples count

- **Approved as-is and delivered with matching text:** a positive example of a draft that worked without edits.
- **Approved with edits and delivered with matching text:** a correction example. Compare what the model had available, what it wrote, and what CS actually sent.
- **Quo text differs from the approval:** review separately. The CRM edit is not the same as the final sent edit.
- **Delivery unverified or failed:** useful for diagnosing the workflow, but not evidence of the customer's delivered reply. Keep ambiguous shared-lead messages out of the confirmed set.
- **Verified manual first reply:** a separate reference for CS style and question priorities. No recorded AI run is not proof that a reply was manually written.

## Teach the AI

**CS Pipeline → Teach the AI** (admins and CS admins) lists every reply CS edited before approving, newest first. Only the latest approval of each draft is listed.

1. Read the change: removed words are struck through, added words are green. The card says whether Quo delivered the same text.
2. Choose **Use to teach** when the fix is right for any customer with this kind of job. Choose **Skip** when it only fits this lead, or when the Quo text differs and you're not sure which is right.
3. Approved fixes move to **Teaching the AI**. **Stop teaching** moves one back to **To check**.

When the composer checks a new draft, it shows the review model up to 6 corrected drafts for the same kind of job. Approved fixes rank first when they are about the same kind of job, then earlier saved corrections, then the 22 seed corrections. Names are masked, and a fix that holds a number, email or link, or isn't in the usual first-reply form, is never used (the card says so and disables **Use to teach**). Nothing is learned without a CS lead's tap.

Each compose run also saves what every step produced (`cs_compose_runs.stages`): the model's opening, the catalogue's questions, a team rule, the fitted questions, and what the review changed with how many approved fixes it saw. Use it to trace a low score to the step that caused it.

### Held-out evaluation and fine-tuning

`scripts/export-reply-examples.ts` exports approved fixes as evaluation cases, split by lead into `tune.json` (about 4 in 5 leads) and `test.json` (held out). Each case hides its own fix from the review step and checks that the draft asks the same kinds of question CS settled on. Replay the held-out set with `scripts/smoke-compose-live.ts` before changing live rules. The team-correction fixtures hide their own seed correction the same way.

`--fine-tune` also writes `fine-tune.jsonl` in OpenAI's chat fine-tuning format. Nothing is uploaded and no job is started. Fine-tuning is paid and needs a few hundred approved fixes; until then, teaching from examples is the free route.

## Weekly and monthly improvement

| When                           | CS and CRM actions                                                                                                                                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| First 7–10 days after rollout  | Compare unchanged vs. edited approvals, score by criterion, delivery coverage, and the most common reasons by service. Look at counts as well as percentages.                                           |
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
