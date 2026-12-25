# JellyJar Chrome extension

Captures Nextdoor posts and sends them to the CRM at
`/api/public/nextdoor-leads` (see `JellyJar/CRM_WEBHOOK_CONTRACT.md`).

JellyJar is **not** on the Chrome Web Store. It runs as an **unpacked**
extension inside each Incogniton browser profile, loaded from a folder on the
PC. So it never updates by itself: every profile has to be updated by hand
when a new version is released (see below).

## Searches and keywords come from the CRM

Admins edit what the extension searches in **Browser Profiles → Extension
settings** (table `public.extension_settings`):

- **Searches**: each one is a Nextdoor search (service name, search terms, run
  time in seconds). The extension runs the ones that are on, in order, once per run.
- **Include keywords**: a post must contain one of these to be captured.
- **Exclude keywords**: posts containing any of these are skipped.

**Extension v…** on that page opens the download window. It reads the version
from the stored `crm-downloads/JellyJar.zip` itself, warns when that is not the
latest version, and shows what is new and how to update. **Download** writes the
saved settings into `JellyJar/crm-config.js` and saves the zip with its version
in the name, like `JellyJar-7.5.0.zip` (the folder inside is still `JellyJar`).
So:

- A new download always has the current settings.
- An installed extension keeps its settings until it is downloaded and loaded
  again. Changing settings in the CRM does not update it.
- Keyword edits made in the extension popup stay until a download with newer
  CRM settings is loaded; that download replaces them.

In this repository `crm-config.js` is `null`, so a copy loaded straight from
here uses the built-in searches and keyword lists (`background.js`,
`defaults.js`, `include-defaults.js`).

## The profile name and Account area fill themselves in (from 7.6.0)

The CRM download carries the active Browser Profiles' names and Account areas,
and nothing else about them. JellyJar uses that list:

- **Account area**: filled in when the profile name is saved and the area is
  empty. A saved area is never changed, except when you pick another profile.
- **Incogniton profile name**: filled in when the logged-in Nextdoor name is
  exactly the name of one CRM profile. Otherwise pick it once from the list in
  the popup.

Empty fields don't stop a run (7.4.0 and 7.5.0 did). Without the name, the CRM
can't tell which profile sent the posts, and it shows as **Not reporting**.
Both are saved inside the profile and survive a Reload.

After adding profiles in the CRM, download JellyJar again to get the new names.

## It reloads itself (from 7.6.0)

After the files in its folder are replaced, JellyJar reloads itself within about
two minutes. It waits while a run is active or paused, and while the files are
still being copied. Moving **to** 7.6.0 still needs one last manual Reload in
every profile, because older versions can't do this.

**Keep Developer mode on** at `chrome://extensions` in every profile. With it
off, Chrome turns JellyJar off when it reloads. Switching it back on should bring
JellyJar back; if not, press Reload on its card.

## Which version each profile runs

From 7.5.0 JellyJar sends its version, profile name and Account area with
every request. **Browser Profiles** shows, per profile:

- a **JellyJar** column: `v7.5.0` (green), `v7.5.0 · update to v7.6.0` or
  `Older than 7.5.0` (amber), or **Not reporting** (grey: no capture in 7
  days, or the name typed in JellyJar doesn't match the profile name);
- when it was last seen and how many posts it captured today;
- a **JellyJar to update** tab listing the profiles that need an update.

"Latest" is the version in `JellyJar/manifest.json` of the deployed CRM, so
after merging a version bump every profile shows as out of date until the new
zip is released (below) and the PCs have updated. Reports are stored in `public.extension_heartbeats`
(migration `20261222120000_extension_heartbeats.sql`).

## Auto Run (from 7.7.0)

In a profile that the Bridge opened, JellyJar gets its profile name and Account
area from the Bridge, starts by itself, runs the searches once, and reports its
progress (`bridge-link.js`). The Bridge asks for it every 5 seconds through the
local debugging port Incogniton opens for each profile
(`integrations/incogniton-bridge/browser.js`), because a profile with a proxy
can't reach this PC. Without a proxy JellyJar also reports by itself to
`http://127.0.0.1:27842/agent`. It also reports when Nextdoor shows a login page or a check.
In a profile opened by hand it does nothing extra.

**Nextdoor's limit (from 7.8.0).** When the page says "Throttled, wait 3600
seconds", JellyJar stops, reports it, and refuses to start before the wait is
over. There is 1 minute between two searches. The CRM leaves a profile out of
new runs while it is limited, and for 4 hours after its last round
(`supabase/migrations/20261225150000_nextdoor_state.sql`).

**Logins.** People log in. A logged-out profile pops up in the CRM and stays
marked on Browser Profiles until it works again. The CRM never stores Nextdoor
passwords; a password saved in the profile's own browser can fill the form.

## Updating JellyJar in the Incogniton profiles

A PC connected under **Browser Profiles → Auto Run** updates JellyJar by itself
while no profile of a run is open. The rest of this section is for other PCs,
and for the first install in a profile.

Chrome remembers an unpacked extension **by its folder path**. Its saved
settings (Incogniton profile name, Account area, popup edits) belong to that
path. So the rule is: **same folder, new files, press Reload. Never Remove.**

### First time on a PC: one fixed folder

1. Make one folder for JellyJar, for example `C:\JellyJar\`.
2. In Browser Profiles press **Extension** and unzip the download there, so
   you have `C:\JellyJar\JellyJar\manifest.json`.
3. In each Incogniton profile: open `chrome://extensions`, turn on
   **Developer mode**, press **Load unpacked** and pick
   `C:\JellyJar\JellyJar`.
4. Open Nextdoor, then the JellyJar popup. If **Incogniton profile name** is
   empty, pick the profile from the list; the Account area follows.

A profile that already loads JellyJar from another folder can keep it: just
update that folder instead (its path shows on the JellyJar card under
"Loaded from"). Moving a profile to a new folder loses its saved fields.

### Every update, with one click (any Bridge from 1.1.0)

On a PC with the new Bridge, press **Update all profiles** in Browser Profiles,
then **Update this PC**. The CRM sends the latest JellyJar, with the current
searches, keywords and profile list, to the Bridge, which replaces the files in
the JellyJar folders chosen on that PC. Profiles on 7.6.0 or later reload
themselves within about two minutes, once their run ends. Press Start again.

One click updates one PC. Set up the Bridge once per PC: see
[`integrations/incogniton-bridge/README.txt`](../incogniton-bridge/README.txt).

### Every update, by hand

1. **Close all Incogniton profiles** on the PC.
2. In Browser Profiles press **Extension** to download the new version (it
   carries the team's current searches and keywords).
3. Unzip it and **replace the files** in the same folder
   (`C:\JellyJar\JellyJar`). Keep the folder path and name.
4. Open **one** profile, go to `chrome://extensions`, and press **Reload**
   (the round arrow) on the JellyJar card. Do **not** press Remove.
5. Check the card shows the new version, then open the popup: the profile
   name and Account area should still be there.
6. Start a run and check new leads arrive in Raw Leads, and the profile turns
   green in the **JellyJar** column of Browser Profiles.
7. Repeat steps 4 to 6 in every other profile on the PC. Each Incogniton
   profile is its own browser, so each one needs its own Reload.

If Incogniton dropped the extension from a profile (some setups don't keep
unpacked extensions), use **Load unpacked** again on the **same** folder: the
path is the same, so it is the same extension and the saved fields come back.

### When something looks wrong

| You see                                   | Do this                                                                                     |
| ----------------------------------------- | ------------------------------------------------------------------------------------------- |
| "Add the … name" or "Add the … area"      | That is 7.4.0 or 7.5.0. Update to 7.6.0, or type the field and Start again.                 |
| The profile list in the popup is empty    | The files didn't come from the CRM. Download them from Browser Profiles.                    |
| Two JellyJar cards                        | One was loaded from another folder. Keep the one under your fixed folder, remove the other. |
| Profile still "Not reporting" after a run | The popup name doesn't match Browser Profiles. Fix the spelling in the popup.               |
| Card shows an old version after Reload    | The files weren't replaced in the folder this card loads from. Check "Loaded from".         |

## Releasing a new version (admin)

1. Raise `version` in `JellyJar/manifest.json`, add its "What's new" lines to
   `src/lib/jellyjar-releases.ts`, and merge.
2. The **Release downloads** GitHub workflow tests, builds and uploads
   `JellyJar.zip`, `incogniton-bridge.zip` and `release.json` (their SHA-256) to
   `crm-downloads`. It needs the repository secret `SUPABASE_SERVICE_ROLE_KEY`.
3. Without that secret: run `node scripts/build-downloads.mjs dist-downloads` and
   upload the **three** files yourself. A zip that doesn't match `release.json`
   is not handed to connected PCs.
4. **Check what is served**: press **Extension** in Browser Profiles. The window
   shows the version inside the stored file, with a warning if it is not the
   latest. The bucket has
   Storage Object Versioning (Public Alpha) on, and its version list in the
   dashboard has shown copies that were not the file being served.
5. Update every profile (above).
