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
 Automatic lookup of Yes leads                 automatic (every 2 minutes)
      │
      ▼
 Claim Yes leads                               one click
      │
      ▼
 1. Read the post, check it is a real lead     manual, assisted
 2. Find a number on Nextdoor                  manual
 3. Check the name and place                   manual, assisted
 4. Check the automatic lookup, else search    assisted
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
- The AI check runs every minute, in groups of 10 (a smaller group once a post has
  waited 5 minutes), and marks each post Yes or No. Usually one
  to five minutes from capture to decision.
- **Nothing to do here.** If Yes leads stop arriving, check the extension is
  running and the `raw-leads-ai-sweep` job in Supabase.

### Claim (one click)

- Yes leads wait about 5 minutes to be claimed, then about 20 minutes in the
  claimer's queue. Claiming many at once is why the second wait is long.
- Leads that show only a first name and last initial ("Jane D.") are claimed
  last and carry a **Last initial only** badge. About 96% of them end not
  found, so work them after full-name leads.
- Leads that have a phone already are claimed first.

### Set aside (automatic)

Yes leads with no phone that the CRM can't work are moved to the **Set aside**
tab instead of the queue, with the reason on the lead:

- **Sponsored:** the "neighborhood" is a sponsor line ("Sponsored by …"), so it
  is an ad, not a neighbor.
- **Business:** the name is a business or public body (LLC, Roofing, City of,
  Police and similar words, or digits).
- **Initial only:** first name and last initial only ("Jane D.").

In the 30 days checked, 2,177 Yes leads matched and only 19 of them were ever
forwarded. A set-aside lead is never deleted: open it and press **Back to
queue** to work it anyway. Leads that already have a phone are never set aside.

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
- **Numbers on file for the same name.** When the lead has no phone, the dialog
  lists up to 3 numbers forwarded before for the same name in the same state,
  with the earlier lead's area and date. Nothing is filled in by itself: press a
  number to use it, then check it. When more than 3 different numbers match, the
  name is too common and nothing is shown.

### 4. Check the automatic lookup, else search (assisted)

- The **Automatic lookup** box in Lead Details shows the people found for the
  lead, ranked **Strong / Possible / Weak** (see "Automatic lookup" below).
  Click a number to put it in the phone box.
- When it found nobody, only weak matches, or the lead was not searched, search
  by hand:
- Press **Search** next to the name. It opens TruePeopleSearch with the name and
  the poster's city filled in: the neighborhood when it is "City, ST", then
  Poster City, then the extension's Account Area.
- Do not use macro or auto-click extensions (UI.Vision, iMacros, Tampermonkey
  and similar) on the site; the automatic lookup is the supported way.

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

**Paste helper.** Select the search results page (Ctrl+A, Ctrl+C) and paste it
into **Paste results** in the dialog. The CRM reads the people, their ages,
places and phones, and ranks them against the lead's name and city as
**Strong**, **Possible** or **Weak**, with the reasons (same last name, same
city and so on). Press a phone to put it in the phone box. Nothing is sent
anywhere and nothing is filled by itself; the pick is still yours.

### 6. Check the number (manual, assisted)

- The Forward dialog now warns when a number **cannot be a real US number**:
  wrong length, an area code or middle part starting with 0 or 1, a service
  code like 411 or 911, an unused area code, 555-01xx, or all one digit. This
  runs in the browser with no outside service. The automatic fill above uses
  the same rule, so it never fills such a number.
- It also warns when the same number was forwarded in the last 30 days. It is only
  a warning: a customer can have a new job.
- **Check line** (next to the phone box) asks Veriphone for the number's line
  type and carrier, for example "Mobile · T-Mobile" or "Internet phone (VoIP) ·
  Google Voice". VoIP, landline and invalid results show in amber. Each number
  is checked once and remembered for 180 days, so checking it again costs
  nothing.
- The same button also asks **IPQualityScore** whether the line is **active**,
  for example "Active · high confidence" or "Not active". The confidence shown
  is the one IPQualityScore returns; the CRM never makes one up. When it can't
  tell, the dialog says so. Each number is checked once and remembered for 30
  days.
- Veriphone **cannot tell whether a phone is switched on or in service**; the
  IPQualityScore part of the check covers that. Treat both as hints, not proof.
- The check only runs when someone presses the button, because the free plan
  allows about 1,000 checks a month and the team forwards about 1,000 leads a
  week. When the month's checks are used up the button says so and the rest of
  the dialog works as before.

#### Maturing Chrome extension (retired)

The Maturing extension and its **Open in Maturing** button are no longer used.
The automatic lookup box in Lead Details replaces them. If the button still
shows, remove the extension in `chrome://extensions`.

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

#### Setting up the IPQualityScore key (admin, once)

1. Create a free account at ipqualityscore.com and copy the API key from its
   account settings.
2. In the same **Edge Functions → Secrets** page, add a secret named
   `IPQS_API_KEY` with that key. Optional: add `IPQS_MONTHLY_LIMIT` with your
   plan's monthly lookups (default 1000).
3. The key stays on the server and is never logged. Without it, the active-line
   part of Check line says it isn't set up and the Veriphone part still works.

### Forward

- Press **Forward**. The lead moves to CS with the number.

### Keyboard shortcuts and next lead

| Keys  | Action    |
| ----- | --------- |
| Alt+F | Forward   |
| Alt+N | Not found |
| Alt+D | Duplicate |
| Alt+W | Wrong     |

Tick **Open next lead** in the dialog to open the next lead in the list after
Not found, Wrong or Duplicate. The choice is remembered in the browser.

### JellyJar 7.4.0 (capture clean-up)

- Names are cleaned before they are sent: "Jane Doe · 2h ago" or a name glued
  to a "City, ST" becomes "Jane Doe". The server does the same clean-up, and
  keeps the original under "Account Name (as captured)".
- Sponsored posts are skipped and logged as "sponsored_post".
- A run can't start without the **Account area** (the city the profile
  searches). About 57% of captures in the last 14 days had none, which left the
  lookup without a city.

### JellyJar 7.5.0 (version tracking)

- A run also can't start without the **Incogniton profile name**, typed exactly
  as in Incogniton. JellyJar sends its version with it, and Browser Profiles
  shows each profile's version, when it was last seen and a **JellyJar to
  update** tab.
- JellyJar is an unpacked extension in each Incogniton profile, so every
  profile is updated by hand: replace the files in the same folder and press
  **Reload** in each profile, never Remove. Step by step:
  `integrations/chrome-extension/README.md`, "Updating JellyJar in the
  Incogniton profiles".
- From 7.6.0 both fields are filled in from Browser Profiles where possible, and
  leaving them empty no longer stops a run.
- The **Extension v…** button on Browser Profiles opens a download window with
  the version inside the stored file, what is new and the update steps.

### Adding or removing a service

A service is captured and accepted only when it is in both places:

1. **Raw Leads → AI prompt**, the "Included services" list. Keep
   `FROZEN_LEAD_PROMPT` in `src/lib/raw-leads-ai.functions.ts` (the backup used
   when the saved prompt can't be loaded) in step with it.
2. **Browser Profiles → Extension settings**, the searches and include keywords.
   Profiles pick these up only after JellyJar is downloaded and reloaded.

Sliding, patio and glass doors were added this way on 2026-12-23.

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

| Step                            | Status                                   | Why                                           |
| ------------------------------- | ---------------------------------------- | --------------------------------------------- |
| Capture                         | automatic                                | JellyJar                                      |
| Yes/No                          | automatic                                | AI check every minute                         |
| Number in post text             | automatic                                | already in the webhook                        |
| Known number from earlier leads | automatic                                | database trigger, this change                 |
| Poster's city                   | automatic                                | learned map, this change                      |
| Initial-only names              | flagged, claimed last                    | this change                                   |
| Impossible numbers              | flagged in the dialog, never auto-filled | offline rule, this change                     |
| Nextdoor lookup                 | manual; Maturing opens the post          | number is on the poster's profile             |
| People lookup                   | automatic for Yes leads, manual fallback | Apify run, results ranked; see below          |
| Picking the person              | manual                                   | needs judgment; checklist above               |
| Line type and carrier           | on demand (Check line)                   | Veriphone free plan, cached, capped per month |
| Number in service               | on demand (Check line)                   | IPQualityScore free plan, cached, capped      |
| Ads, businesses, initial-only   | set aside automatically                  | this change; Back to queue undoes it          |
| Numbers for the same name       | suggested, never auto-filled             | this change                                   |
| Picking from search results     | ranked from pasted results               | paste helper, this change                     |

## Automatic lookup

1. When a lead is marked **Yes** and has no phone, no category and is not a
   duplicate, the database queues it (`lead_enrichments`, status _queued_).
   No leads are never looked up.
2. Every 2 minutes the queued leads fill the free places: up to 8 Apify runs at
   once (secret `ENRICHMENT_MAX_RUNS`), with 1 lead in each (secret
   `ENRICHMENT_BATCH_SIZE`). On Apify's free plan the Actor loads only about 3
   pages a minute, all runs together; a paid plan runs at full speed. At most
   800 automatic lookups start per UTC day (secret
   `LEAD_ENRICHMENT_DAILY_LIMIT`), so one bad day can't use up the month's
   credit. Each is searched as
   "First Last, City, ST" (the same name and place as the Search button).
   Leads that cannot be searched are marked **Not searched**: one-word names,
   last initial only, business names, or no city or state.
3. When the run ends, the people found are saved with the lead. The list shows
   a badge next to the name: _Lookup: strong match_, _possible match_, _weak
   match only_, _no match_, _Looking up…_ or _Lookup failed_.
4. **Smart pick (Strong matches only).** As soon as the results arrive, the
   CRM picks the number to use and checks it:
   - **Strong** now means exact first and last name **and** living in the
     poster's city now (or in the poster's state when the lead has no city).
     A same-name person in another state is never Strong, and when two
     different people match equally well both show as Possible.
   - **Landlines and pagers are never used.** Wireless numbers come first,
     then numbers of unknown type, then VoIP. Numbers CS already marked
     wrong number, undeliverable, wrong lead or service provider are skipped.
   - The first number is checked with IPQualityScore. If it is not active,
     invalid or a landline, the next one is checked (up to 3). The first
     active number wins.
   - The list shows **Ready: strong + active** for these leads
     (**strong + wireless** when the number was not checked for activity), and the
     **Ready** filter shows only them. A Strong match whose numbers are all
     inactive shows **Strong, no active mobile**.
   - Opening the lead fills the phone box with that number and says why
     ("Wireless · Active · T-Mobile · skipped 1 inactive number"). The check
     was already done, so it costs nothing again. Typing or picking another
     number is never overwritten. **Nothing is forwarded automatically:** read
     the post and press Forward.
5. **Retries with a wait.** A failed lookup is tried up to 3 times: 10, 30
   then 60 minutes apart. When Apify or the site is busy (HTTP 402, 429, 5xx
   or no answer) the run doesn't start; the leads go back to the queue for 10
   minutes and no try is spent. When at least 3 lookups, and 3 in 10, failed in
   the last 15 minutes, only 2 runs go at once and each loads fewer pages, until
   the failures pass. A run
   that times out keeps the people it already found; only the leads it never
   answered are tried again. **Look up again** in the box starts a new one at
   once and resets the tries (admin, sub_admin and maturing).
   - **No credit.** When Apify refuses our account (HTTP 401 or 403, or 402 for
     usage), no try is spent. Admins see a warning, the AI mature bot reserves
     nothing and the team can claim every lead. One run at a time tests Apify,
     and lookups resume by themselves as soon as one starts.
   - **Missed leads.** Leads closed as "Number not found" during such a stop
     (last 7 days) are searched once when the queue is empty. A Ready result
     (Strong match, usable phone) goes to the AI mature bot, which sends it to CS.
   - **People without a phone.** When a search finds people but no phone at all,
     it is tried once more, and the answer is not kept in the People Book.
6. **How many people.** The box says how many people TruePeopleSearch
   returned ("TruePeopleSearch: 3 people found"), and says plainly when there
   were none ("TruePeopleSearch: no one found for this name and place").
7. **People Book.** Every search (name + city + state) and the people it found
   are kept in `public.people_book`. When the same person posts again, the
   lookup is answered from the book at once: no Apify run, no cost. The box
   then says "People Book (an earlier search, nothing spent)". People found
   are reused for 90 days, "no one found" for 14 days, then searched again.
   **Look up again** always searches afresh. Searches unused for 12 months
   are deleted nightly. The book is service-role only: there is no screen to
   browse or export it.
   - **Saved people.** Everyone a search returns is also saved on their own in
     `public.people_directory` (name, current city, first number). When a new
     lead's name and city match exactly one of them as a Strong match, with a
     usable number found in the last 90 days, the lead is answered from there:
     no Apify run, no cost. The box says "Saved people (found in another search,
     nothing spent)". The AI mature bot does not send these by itself, unless CS
     history confirms the number, because we may not have saved a second person
     with that name in that city.
   - **People Directory page** (`/app/people-directory`; admin, sub_admin and
     maturing). Search the saved people by name, city or full phone number, free of
     charge. Opening a person shows all numbers with what CS said, addresses,
     emails and the profile link. Admin and sub_admin also have
     **Show all**, which lists everyone 25 at a time, by newest or by name, with the
     state and mobile filters. The page also lists JellyBean leads
     (`people_directory_leads`, rebuilt nightly) and, for admin and sub_admin,
     Marshmallow customers (`people_directory_customers`, imported by hand). The
     automatic lookup never uses those two. A person with the same name and number
     is listed once per search, and a number's type is known only from a paid lookup. There is no export. Searches and opened people
     are recorded in Activity, without the search text. An admin can remove a
     person; the directory then never saves them again.
   - **Wrong people.** The lookup service sometimes answers with strangers:
     nobody has the lead's first or last name. The lead then shows **Lookup:
     wrong people**, and the answer is not saved or reused. Admins see a warning
     when over 25% of a day's searches (20 or more) end like this.
   - **Open profile.** Each person found since January 2027 has a link to their
     TruePeopleSearch page, to check a doubtful match by eye.
8. **Verified and bad numbers.** CS results teach the lookup. A number CS
   reached a customer on in the last 12 months (interested, not interested,
   follow-up, already got someone...) shows a **Verified** chip and is picked
   first, with no check needed; such a Strong lead shows **Ready: strong +
   verified**. A number whose latest CS result was wrong number,
   undeliverable, wrong person, wrong lead or service provider shows **CS: bad
   number** and is never picked.
9. **Active-line check problems are shown.** When IPQualityScore can't answer
   (key not set, key rejected, monthly limit used, service down), the reason is
   saved on the lead and shown in the box, and Veriphone gives the line type
   instead (its own cap: `VERIPHONE_AUTO_MONTHLY_LIMIT`, default 600 a month),
   so a landline is still never picked. Veriphone can't say a line is active,
   so those leads are not Ready.
10. **Weak and Possible numbers ask first.** Forwarding a looked-up number from
    a Weak or Possible match asks for a confirmation. A box with only Weak
    matches says to search by hand.
11. **Ready leads are claimed first,** right after leads that already have a
    phone.
12. **Health.** Admins and sub-admins see a banner on Raw Leads when over 20%
    of the last hour's lookups failed, no results came for 30 minutes while
    leads wait, or the active-line check has failed all day. Settings shows
    the same figures, and Reports shows the CS results of looked-up numbers by
    match strength and how many lookups the People Book answered.
13. Clicking a found number fills the phone box. When that number is forwarded,
    the lead's **Phone Source** is set to _Automatic lookup_.

Rules:

- A found person can be someone else with the same name (the top result for
  one test lead was a namesake in another state). Nothing is filled in or
  forwarded automatically; always run **Check line** first.
- **Who found the number.** Each forwarded lead records where its number came
  from (`qualified_leads.number_source`, set by the database): _Automatic
  lookup_, _Post text_, _Earlier lead_ or _Found by hand_. Forwarded Leads and
  CS Leads show a **Auto lookup** chip (with the match strength) and Forwarded
  Leads can filter by it. Reports has an **Automatic lookup** card: lookups,
  numbers found, and the CS outcome of looked-up numbers next to the others.
  The operator who forwarded is still shown as "Forwarded by".
- The **Lookup found** filter (Raw Leads toolbar) shows only leads whose
  lookup found people.
- Limits: 10,000 lookups a month and at most $1 per run. Results older than
  90 days are deleted.
- **On/off switch:** Settings > General > **Automatic lookup** (admin;
  sub*admin sees it on their Settings page). Off stops new automatic lookups
  at once, so nothing is spent; operators can still use **Look up** on one
  lead. Turning it back on skips leads that waited more than 48 hours (they
  show \_Not searched*). Every change is in the activity log.
- Setup and secrets: `CLAUDE_BUILD_PLAN.md`, Phases 2 and 3.

## Active-line check off for now (December 2026)

IPQualityScore's free plan is used up, so the automatic active-line check is
**off** (`AUTO_ACTIVE_CHECK` in `supabase/functions/_shared/lookup-pick.ts`).
While it is off:

- The smart pick doesn't call IPQualityScore. Veriphone still gives the line
  type (within its own cap), so a landline is never picked.
- A Strong match's best **wireless** number counts as **Ready** and is filled in
  when Lead Details opens. Opening a lead no longer calls IPQualityScore.
- The "active-line check is not working" warning is gone from the Raw Leads
  banner and the Settings summary.
- **Check line** still asks IPQualityScore when someone presses it.

To turn it back on, set `AUTO_ACTIVE_CHECK = true`, deploy `apify-webhook` and
`batch-enricher`, and add the warning back in `lookupHealthWarnings`.

## AI mature bot

A bot maturing user, **ND Ai mature 21 Dec** (`aimature@gmail.com`), that
forwards leads by itself so its CS results can be compared with the team's.

- **Switch and limit:** Settings > General > **AI mature** (admin;
  sub_admin sees it on their Settings page). Off by default. The limit is
  per Pakistan day (60 since 28 December 2026): the bot stops when it is reached
  and starts again at midnight. The count starts the first
  time it is turned on; only leads looked up after that are used.
- **Every 2 minutes** (pg_cron job `ai-mature-bot`, only while on) it looks at
  up to 10 unworked, unclaimed Yes leads whose automatic lookup finished:
  - **Strong match with a usable number** (active, CS-verified or wireless):
    the AI picks the service (from the services the team used in the last 90
    days) and writes a one-line context. The lead is forwarded to CS as the bot,
    with reference ND and the area from the lead. It is routed to CS by state or
    service like any lead, and copied to Google Sheets.
  - **Number CS already confirmed** (a customer replied on it, or CS recorded a
    real answer such as interested or already got someone, in the last 12
    months, for the same name and place): forwarded with no line check, even for
    a Possible or Weak match, and also when the CRM filled the number in from an
    earlier lead. "Converted" alone does not count, because most of those leads
    have no reply recorded. A number CS ever marked bad is never sent.
  - **Everything else** (Weak, Possible, no match, VoIP or no mobile, number
    forwarded in the last 48 hours, post already forwarded): left in the queue
    for the team, untouched, with the reason recorded.
- **Old leads (backlog):** leads the team closed as "Number not found" although
  a good number is known. Nothing is sent until they are queued in SQL. The
  first call only counts, the second queues them:
  `SELECT public.ai_mature_queue_backlog('confirmed', 10);`
  `SELECT public.ai_mature_queue_backlog('confirmed', 10, false);`
  Use `'strong'` for Ready lookup numbers never used in CS. The bot then sends
  them with the same checks. They have `source = 'backlog'`, do not count toward
  the limit, and have their own column in the report. To cancel queued ones,
  delete their rows from `public.ai_mature_backlog`.
- **Reserved fresh leads:** until the day's limit is reached, a fresh Yes lead is assigned to it the moment
  its lookup is queued (a job every 20 seconds catches any it missed), so other maturing users don't see
  them. A lead goes back to the team when the bot leaves it for them, when its
  lookup can't finish, after 20 minutes, or when the bot reaches the
  day's limit or is turned off. Leads a person claimed are never touched.
  So the team never runs out of work: with fewer than 5 free Yes leads, the bot
  gives back its oldest leads that have waited 10 minutes for their lookup. It can
  still send one of those while nobody has claimed it.
- **The whole record:** every lead the bot looked at has one row in
  `public.ai_mature_decisions` (forwarded or left for the team, and why).
- **Active numbers:** while the automatic active-line check is off, a Strong
  match with a wireless number counts as active and is sent.
- **Who sent it:** the lead is created by the bot user. Forwarded Leads, the CS
  Pipeline and "Leads forwarded per user" mark it **Auto · AI Mature**.
  Admins can filter Forwarded Leads by **Auto transferred**.
- **Comparison:** Reports > **AI mature vs team**, with a day by day table
  (Strong found, sent, left for the team, CS results). It shows CS results
  (reached, interested, bad number, wrong lead, each status) for the bot's
  forwards, the team's forwards of Strong looked-up numbers (the fair match),
  all of the team's forwards, and the leads the bot left for the team, with what
  the team did with them.
- Code: `supabase/functions/ai-mature-bot`, `supabase/functions/_shared/ai-mature-bot.ts`,
  `supabase/migrations/20261222130000_ai_mature_bot.sql`,
  `supabase/migrations/20261222150000_ai_mature_trusted_numbers.sql`,
  `supabase/migrations/20261228160000_ai_mature_daily_limit.sql`. The cron job reuses
  the lookup's Vault secrets (`lead_enrichment_url` with `/batch-enricher`
  replaced by `/ai-mature-bot`, and `lead_enrichment_key`).

### Test: bot vs team

Settings > AI mature > **Start test** (admin). While it runs, each fresh Yes lead the bot
could take goes to the group with fewer leads:

- **Bot group:** reserved for the bot as usual. What it can't use goes back to the team and
  still counts in the bot group.
- **Team group:** the bot never touches these, even after the test ends.

Aim for 100 leads each. Nothing stops the test by itself, whatever the wrong-people rate:
an admin presses **Stop test**. Reports > AI mature vs team shows both groups next to
29-31 December 2026 (before Apify's paid plan). Times count from the AI's Yes. The Apify
cost is an estimate from its price list. CS results need about 2 days.

Tables: `ai_mature_tests`, `ai_mature_test_leads`. Functions: `ai_mature_test_set`,
`report_ai_mature_test`.

## Next improvements

Ranked by expected time saved; none built yet. Smaller claim batches and a
"next lead" option are partly covered by Open next lead.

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
- Set aside, suggestions and claim order:
  `supabase/migrations/20261217140000_maturing_set_aside_and_number_suggestions.sql`
  - New category `set_aside` on `raw_lead_cache` (check constraint, counts,
    reports). Reason from `private.raw_lead_set_aside_reason`, set by
    `private.tg_raw_lead_cache_set_aside` (BEFORE INSERT OR UPDATE OF lead),
    saved as data "Set Aside Reason".
  - `public.raw_lead_phone_suggestions(p_raw_id)`: up to 3 numbers forwarded for
    the same name key and state, bad CS outcomes excluded.
  - `public.phone_active_checks`: IPQualityScore cache (service role only).
- Active-line check: Edge Function `supabase/functions/ipqs-check`, helpers in
  `supabase/functions/_shared/ipqs.ts`. The key is part of the request URL, so
  the URL is never logged.
- Reliability, People Book and verdicts:
  `supabase/migrations/20261221120000_lead_lookup_robust_people_book.sql`
  - `claim_leads_for_enrichment(batch_size, max_runs)`: back-off
    (`next_attempt_at`), 3 tries, run cap, advisory lock.
  - `public.people_book` with `people_book_save` / `people_book_touch`
    (service role only) and the nightly `people-book-cleanup` job.
  - `lead_lookup_number_verdicts` (service role), `lead_lookup_phone_verdicts`
    (Lead Details chips), `lead_lookup_health` (admin banner),
    `report_lead_lookup` by match strength.
  - Shared code: `supabase/functions/_shared/smart-pick-run.ts` (smart pick for
    both functions), `line-type-check.ts` (Veriphone fallback),
    `enrichment-db.ts` (the queries). Backfill:
    `scripts/backfill-people-book.ts`.
- Wrong people and saved people:
  `supabase/migrations/20270102100000_lead_lookup_wrong_people.sql` and
  `supabase/migrations/20270102110000_people_directory.sql` (service role only,
  nightly `people-directory-cleanup` job). Page access, search and removal:
  `supabase/migrations/20270102130000_people_directory_page.sql`
  (**Show all** and sorting: `20270102150000_people_directory_show_all.sql`; CRM leads and
  customers: `20270102170000_people_directory_crm_people.sql`; one row per
  person: `20270102190000_people_directory_list_once.sql`). Rules:
  `supabase/functions/_shared/people-directory.ts`. The first fill is
  `scripts/backfill-people-directory.ts`.
- Paste helper: `src/lib/people-match.ts`. Capture clean-up:
  `src/lib/capture-cleanup.ts`, used by `src/lib/nextdoor-leads-webhook.ts`.
- Optional Chrome extension: `integrations/chrome-extension/Maturing/`. Its
  content scripts connect the open CRM dialog to the lookup pages; its side
  panel uses the signed-in CRM UI, never a privileged webhook or service key.
