# Lead maturing flow

How a raw Nextdoor lead becomes a forwarded lead with a checked phone number,
step by step: who does each step, how long it takes, and what the CRM does for
you. Written for the maturing team and for developers.

Figures are medians from live data, 10 to 17 December 2026 (about 3,400 Yes
leads a week, worked by two people).

---

## The flow at a glance

```
 JellyJar captures a Nextdoor post            automatic
      │
      ▼
 AI decides Yes or No                          automatic (every minute)
      │
      ▼
 Claim Yes leads                               one click
      │
      ▼
 1. Read the post, check it is a real lead     manual, assisted
 2. Find a number on Nextdoor                  manual
 3. Check the name and place                   manual, assisted
 4. Search TruePeopleSearch                    manual, assisted
 5. Pick the right person                      manual
 6. Check the number is active                 manual, assisted
      │
      ▼
 Forward / Not found / Wrong                   one click
```

A lead is "mature" when it has a number that belongs to the poster and is
likely in service. About 33% of Yes leads end forwarded, 62% end not found and
5% are wrong (the AI said Yes but it is not a lead).

---

## Step by step

### 0. Capture and the Yes/No check (automatic)

- JellyJar, the Chrome extension, reads Nextdoor search results and sends each
  post to the CRM. Stored in under a second.
- The AI check runs every minute and marks each post Yes or No. About one
  minute from capture to decision.
- **Nothing to do here.** If Yes leads stop arriving, check the extension is
  running and the `raw-leads-ai-sweep` job in Supabase.

### Claim (one click)

- Yes leads wait about 5 minutes to be claimed, then about 20 minutes in the
  claimer's queue. Claiming many at once is why the second wait is long.
- Leads that show only a first name and last initial ("Jane D.") are claimed
  last and carry a **Last initial only** badge. About 96% of them end not
  found, so work them after full-name leads.

### 1. Read the post (manual, assisted)

- Is it a request for a service we cover? If not, press **Wrong**.
- If the post itself contains a number, the CRM has already filled it in
  (Phone Source "Post text").

### 2. Find a number on Nextdoor (manual)

- Open the lead link and look in the post and comments for a number.
- Most posts have none; move on to step 3.
- **Kept manual on purpose.** Nextdoor's member agreement does not allow
  automated collection, so the CRM does not crawl profiles or posts.

### 3. Check the name and place (manual, assisted)

The CRM now does most of this before you open the lead:

- **Known number.** If the same name and neighborhood were forwarded before
  with exactly one good number, the CRM fills it in (Phone Source "Earlier
  lead, same name and place"). Numbers later marked wrong number or
  undeliverable are never reused, and nothing is filled when two different
  numbers are on record. When a lead is forwarded, other waiting leads from the
  same person (last 14 days) get the number too. **Still check it** before
  forwarding, as the notice in the dialog says.
- **Poster's city.** The neighborhood is already "City, ST" for about 78% of
  Yes leads. For plain neighborhood names ("Oak Hills"), the CRM learns the city
  from earlier qualified leads and saves it as Poster City. The map is rebuilt
  every night at 03:35 UTC and only keeps a city when at least 80% of that
  neighborhood's leads were in it.
- **Name quality.** First name + last initial gets the badge (see Claim).

### 4. Search TruePeopleSearch (manual, assisted)

- Press **Search** next to the name. It opens TruePeopleSearch with the name and
  the poster's city filled in: the neighborhood when it is "City, ST", then
  Poster City, then the extension's Account Area.
- **Kept manual on purpose.** TruePeopleSearch does not allow automated
  searching and uses bot checks. Do not use macro or auto-click extensions
  (UI.Vision, iMacros, Tampermonkey and similar) on it.

### 5. Pick the right person (manual)

When the search shows several people, check in this order:

1. **Exact first and last name.** Middle names and initials may differ.
2. **City.** Current address in the poster's city first, then nearby cities.
3. **Age.** Prefer an adult who fits the post (a homeowner asking for a
   roofer is rarely 19).
4. **Phone type and recency.** Prefer a wireless number listed first or marked
   as recent.
5. **Still two or more equally good matches:** mark **Not found** rather than
   guess. A wrong number costs CS a call and the customer a bad first contact.

### 6. Check the number (manual, assisted)

- The Forward dialog now warns when a number **cannot be a real US number**:
  wrong length, an area code or middle part starting with 0 or 1, a service
  code like 411 or 911, an unused area code, 555-01xx, or all one digit. This
  runs in the browser with no outside service. The automatic fill above uses
  the same rule, so it never fills such a number.
- It also warns when the same number was forwarded in the last 48 hours.
- **Check line** (next to the phone box) asks Veriphone for the number's line
  type and carrier, for example "Mobile · T-Mobile" or "Internet phone (VoIP) ·
  Google Voice". VoIP, landline and invalid results show in amber. Each number
  is checked once and remembered for 180 days, so checking it again costs
  nothing.
- Veriphone **cannot tell whether a phone is switched on or in service**; no
  free service can. Treat the result as a hint about the kind of line. Keep
  using the site you use today if you need more.
- The check only runs when someone presses the button, because the free plan
  allows about 1,000 checks a month and the team forwards about 1,000 leads a
  week. When the month's checks are used up the button says so and the rest of
  the dialog works as before.

#### Optional Maturing Chrome extension

The separate **Maturing** extension helps with one lead at a time. To install
it locally, open `chrome://extensions`, enable Developer mode, choose **Load
unpacked**, and select `integrations/chrome-extension/Maturing`. It does not
replace JellyJar or require a separate CRM API key.

1. Sign in to the CRM, open **Raw Leads**, and open a lead's **Lead Details**
   dialog. Click the Maturing toolbar icon to show its side panel.
2. Click **Open in Maturing** next to the TruePeopleSearch link in the dialog.
   The extension connects the currently open lead to its side panel and opens
   the prefilled people search and the Nextdoor post when there is a link.
3. Review both sites yourself, including any CAPTCHA. Select a number on the
   page and click **Use selected number**, or type it into the side panel.
   Keep the same lead's Details dialog open: the extension fills that phone
   field but does not forward the lead.
4. Confirm that the number belongs to the poster, use **Check line** if useful,
   and choose Forward / Not found / Wrong in the usual CRM flow.

This is a human-reviewed form-filling aid, **not** an unattended scraper,
CAPTCHA solver, person matcher, or auto-forwarder. The Nextdoor and
TruePeopleSearch restrictions in steps 2 and 4 still apply. If the extension
was just loaded or reloaded, refresh the CRM tab to make its button appear.

#### Setting up the Veriphone key (admin, once)

1. Create a free account at veriphone.io and copy the API key from its
   dashboard.
2. In Supabase, open **Edge Functions → Secrets** (Project Settings → Edge
   Functions) for this project and add a secret named `VERIPHONE_API_KEY` with
   that key. Optional: add `VERIPHONE_MONTHLY_LIMIT` with your plan's monthly
   checks (default 1000).
3. The key stays on the server. It is never sent to the browser or saved in the
   repository. Without it, Check line says the check isn't set up and nothing
   else changes.

### Forward

- Press **Forward**. The lead moves to CS with the number.

---

## Where the time goes

| Step                           | Median time  | Notes                             |
| ------------------------------ | ------------ | --------------------------------- |
| Capture to AI decision         | about 1 min  | automatic                         |
| Waiting to be claimed          | 5 min        |                                   |
| Waiting in the claimer's queue | 18 to 20 min | longer when claiming many at once |
| Hands-on, forwarded lead       | 57 to 88 s   | steps 1 to 6                      |
| Hands-on, not-found lead       | 20 to 27 s   | most of the week's work           |
| Capture to forwarded           | 31 min       | what the customer waits           |

About 70 to 75 hours of maturing a week, most of it on leads that end not
found.

---

## What is automated, and what is not

| Step                            | Status                                   | Why                                               |
| ------------------------------- | ---------------------------------------- | ------------------------------------------------- |
| Capture                         | automatic                                | JellyJar                                          |
| Yes/No                          | automatic                                | AI check every minute                             |
| Number in post text             | automatic                                | already in the webhook                            |
| Known number from earlier leads | automatic                                | database trigger, this change                     |
| Poster's city                   | automatic                                | learned map, this change                          |
| Initial-only names              | flagged, claimed last                    | this change                                       |
| Impossible numbers              | flagged in the dialog, never auto-filled | offline rule, this change                         |
| Nextdoor lookup                 | manual; Maturing opens the post          | Nextdoor's terms forbid automated collection      |
| TruePeopleSearch lookup         | manual; Maturing opens the prefilled link | site forbids automated searching, uses bot checks |
| Picking the person              | manual                                   | needs judgment; checklist above                   |
| Line type and carrier           | on demand (Check line)                   | Veriphone free plan, cached, capped per month     |
| Number in service               | manual                                   | no free service can tell this                     |

## Next improvements

Ranked by expected time saved; none built yet.

1. **Profile links from JellyJar search cards.** Turns on phone reuse by
   profile, which exists in the webhook but never fires because search-mode
   leads carry no profile link. Read Nextdoor's member agreement first.
2. **Prefill Service and Context** from the AI check and merge the two Forward
   dialogs (10 to 20 s per forward).
3. **Faster page:** 200 rows, update only the changed row, one call per
   forward, use the search indexes (search takes 3.4 s today).
4. **Smaller claim batches** or "next lead", to cut the 20-minute queue wait.
5. **Move AI "No" posts out of New automatically** (about 27,800 a week moved
   by hand).

## For developers

- Migration: `supabase/migrations/20261217113036_raw_lead_known_phone_and_city.sql`
  - `private.tg_raw_lead_cache_fill_known` (BEFORE INSERT OR UPDATE OF lead on
    `raw_lead_cache`): known phone and Poster City.
  - `private.tg_qualified_leads_fill_waiting_raw` (AFTER INSERT on
    `qualified_leads`): fills the same person's waiting leads.
  - `private.refresh_raw_lead_neighborhood_cities()`, run nightly by pg_cron
    job `raw-lead-neighborhood-cities`.
  - `public.assign_raw_leads_to_me` claims initial-only names last.
- Front end: `src/lib/people-lookup.ts` (search link, initial-only check),
  `src/lib/phone-validity.ts` (impossible-number check),
  `src/routes/app.raw-leads.tsx`.
- Line check: Edge Function `supabase/functions/veriphone-check` (JWT plus a Raw
  Leads role), helpers in `supabase/functions/_shared/veriphone.ts`, cache table
  `public.phone_line_checks` in
  `supabase/migrations/20261217113114_phone_line_checks.sql` (service role
  only). Monthly cap counts this table's rows checked since the start of the
  UTC month.
- Optional Chrome extension: `integrations/chrome-extension/Maturing/`. Its
  content scripts connect the open CRM dialog to the lookup pages; its side
  panel uses the signed-in CRM UI, never a privileged webhook or service key.
