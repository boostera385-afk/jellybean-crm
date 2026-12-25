# Duplicate handling

How the CRM keeps the same Nextdoor post from appearing twice, without losing a
real second request from the same customer.

## The rules

| Case                                                      | What happens                                      |
| --------------------------------------------------------- | ------------------------------------------------- |
| Same post ID                                              | Not saved again. JellyJar marks it as sent.       |
| Same name, area and full text, new post ID, within 7 days | Saved in **Duplicate**, linked to the first post. |
| Same customer, any other text (even one word different)   | A new lead, in **New**.                           |
| Same name in another area                                 | Treated as another person.                        |
| Same text, but shorter than 30 characters                 | A new lead. It says too little to judge.          |
| No post ID in the link, but the same link                 | Saved in **Duplicate** for review.                |

Two different posts by one customer, such as a door repair and later painting,
are **two leads**. Both stay.

Capital letters, punctuation and extra spaces don't count as a difference.

## Where it happens

1. **JellyJar** remembers the posts each profile already sent, and doesn't send
   them again. Another profile can still send the same post.
2. **The webhook** (`src/lib/nextdoor-leads-webhook.ts`, rules in
   `src/lib/nextdoor-duplicates.ts`) looks up the post ID in Raw Leads and in the
   CS Pipeline, then looks for reposts.
3. **The database** has the last word. `raw_lead_cache.row_key` is unique, and is
   `post:<post ID>` for new rows. If two profiles send one post at the same
   moment, both checks find nothing, but only one row can be saved.

Rows saved before this change have the full link as `row_key`. They are still
found through `canonical_post_id`. Don't change the format of `row_key`: older
copies would no longer be refused.

## The same customer, another post

Raw Leads shows a small **Posted before** label when the same name and area posted
something else in the last 90 days. Hover over it, or open the lead, to see how
many posts, what happened to the latest one, and its text. It says _maybe_ the
same customer, because two people can share a name. It never hides, moves or
blocks a lead.

## Forwarding to CS

- **One CS lead per raw lead.** The database refuses the second one
  (`uq_qualified_leads_one_per_raw_lead`), also for drafts and the AI bot. The
  second person sees "Already forwarded to CS". Leads forwarded before migration
  `20261225190000_one_cs_lead_per_raw_lead.sql` are left as they are.
- **Two different posts by one customer** can both be forwarded.
- **Same phone number:** a warning when it was sent to CS in the last 30 days. It
  never blocks. The AI bot keeps its own 48-hour rule.

## When a check fails

The webhook saves nothing and answers with an error. JellyJar keeps the posts and
sends them again later. A failed check never counts as "no duplicate found".

## Reviewing the Duplicate section

In **Raw Leads → Duplicate**, press the red **Duplicate Lead** label to see the first
post. If it is a real new request, open the lead and forward it as usual. Nothing is
deleted automatically.

A repost is only compared with the first post, not with other copies. So a
customer who still asks after 7 days shows up as a new lead again.

## Checking that it works

Same post saved more than once, last 7 days. This should be 0:

```sql
select count(*) - count(distinct canonical_post_id) as extra_rows
from public.raw_lead_cache
where canonical_post_id is not null
  and created_at > now() - interval '7 days';
```

What the webhook did, last day:

```sql
select sum((metadata->>'added')::int) as added,
       sum((metadata->>'post_id_skipped_keys')::int) as already_known,
       sum((metadata->>'db_skipped_keys')::int) as refused_by_database
from public.activity_logs
where action = 'webhook_success' and created_at > now() - interval '1 day';
```
