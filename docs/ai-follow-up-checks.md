# AI follow-up checks

Two checks to do after the AI changes of 31 December 2026. All queries only read data. Run them in the Supabase SQL Editor.

## 1. AI usage and cost: 2 to 3 January 2027

**Question:** how much did we save, and what still uses the most tokens?

Starting numbers, from the OpenAI dashboard for 25 to 31 December 2026 (about 7 days):

| CRM         | Requests | Total tokens |  Cost |
| ----------- | -------: | -----------: | ----: |
| Jelly Bean  |    7,453 |   12,583,266 | $7.15 |
| Marshmallow |    6,021 |    8,902,089 | $1.36 |

Run this in **each** project (Jelly Bean `fjscqsatzsmfivpczaud`, Marshmallow `kxiqholnmhkwhdkhtopp`):

```sql
SELECT feature, model, sum(calls) AS calls, sum(failed_calls) AS failed,
  sum(input_tokens) AS input_tokens, sum(output_tokens) AS output_tokens
FROM public.ai_usage_daily
WHERE day >= DATE '2027-01-01'
GROUP BY 1, 2 ORDER BY 5 DESC;
```

- Compare **per day**, not totals, and remember that holidays bring fewer leads.
- The log holds tokens, not money. Take the cost from the OpenAI dashboard.
- Marshmallow: `lead_tech_status` should be close to zero when no technician chat changed. It was about 384 calls a day before the fix.
- About 2,500 Marshmallow calls that week were never explained. The biggest feature in this list is the place to look.
- `cs_compose_eval_low` and `cs_compose_eval_medium` are tests, not daily use.

## 2. Do drafts need fewer corrections? About 14 January 2027

**Question:** does CS change the AI's questions less often since composer v3.14 (live 31 December 2026)?

```sql
SELECT r.prompt_version, CASE WHEN grouping(coalesce(r.stages->>'teamRule', 'no rule')) = 1 THEN 'ALL' ELSE coalesce(r.stages->>'teamRule', 'no rule') END AS rule,
  count(*) AS approved,
  count(*) FILTER (WHERE 'questions' = ANY(v.changed_parts)) AS questions_changed,
  round(100.0 * count(*) FILTER (WHERE 'questions' = ANY(v.changed_parts)) / count(*)) AS pct
FROM private.cs_reply_reviews v
JOIN public.cs_compose_runs r ON r.id = v.run_id
WHERE r.prompt_version LIKE '%v3.13%' OR r.prompt_version LIKE '%v3.14%'
GROUP BY GROUPING SETS ((r.prompt_version, coalesce(r.stages->>'teamRule', 'no rule')), (r.prompt_version))
ORDER BY 1, 3 DESC;
```

Starting numbers: composer v3.13, replies CS approved by 31 December 2026.

| Rule                           | Approved | Questions changed by CS | Share |
| ------------------------------ | -------: | ----------------------: | ----: |
| **All drafts**                 |      356 |                     149 |   42% |
| Moving                         |       28 |                      11 |   39% |
| Gutter cleaning                |       11 |                       5 |   45% |
| Appliance not named            |        7 |                       6 |   86% |
| Appliance repair (unchanged)   |       62 |                      21 |   34% |
| Furniture assembly (unchanged) |        8 |                       2 |   25% |
| No team rule (unchanged)       |      173 |                      90 |   52% |

**How to decide**

- Wait for at least 30 approved v3.14 replies in a rule before judging it. Below that, a few replies change the share too much.
- **Working:** moving, gutter cleaning and appliance not named are clearly below the starting share. Keep v3.14.
- **Not working:** a rule is the same or worse. Read what CS changed, then adjust or remove that rule's `reviewKeeps` in `supabase/functions/_shared/cs-team-corrections.ts`.

**Look at next**

1. **Furniture assembly.** From 15 to 30 December CS changed 9 of the 12 drafts where the AI review had replaced the rule's questions, but only 1 of 27 where it had not. If that continues, give it the same protection.
2. **Jobs with no team rule.** The largest group and the second highest share (52%). Find the services CS corrects most and write rules for them.

Replay any new rule on approved replies before release, as in `composer-improvement-model-for-ai.md`. A window cleaning guard looked right but made drafts worse, and only the replay showed it.

## Keep as it is

- One draft box, the green edit marks and the saved edits. These records are what makes check 2 possible.
- The draft review stays on medium effort. Low passed 15 of 22 team corrections in both runs, medium 16 of 22.
- OpenAI auto top-up or a low-balance alert should be on. Without credits all AI features stop.
