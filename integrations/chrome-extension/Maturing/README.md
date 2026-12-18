# Maturing

A separate Manifest V3 extension alongside JellyJar, using the same background
worker/content-script architecture. JellyJar continues capturing posts; this
extension assists a signed-in maturing operator with a **single lead at a time**.

## Install locally

1. Open `chrome://extensions`, turn on Developer mode, choose **Load unpacked**,
   and select this directory.
2. Sign in at `https://jellybean-crm.lovable.app/app/raw-leads` (or localhost).
3. Click the **Maturing toolbar icon** to open its side panel. Open a lead's
   **Lead Details** dialog and click **Open in Maturing** to connect that lead.
4. The extension opens its prefilled TruePeopleSearch results and, if present,
   the Nextdoor post. Reopen either source from the side panel as needed. Solve
   any CAPTCHA and compare names, location, and context yourself. Highlight a
   phone number on either site and click **Use selected number** in its small
   on-page control, or enter a number in the side panel. The on-page control
   shows only while a lead is open in Maturing (for up to 2 hours), names that
   lead, and can be hidden with its × button; ordinary browsing on those sites
   shows nothing.
5. Return to CRM, verify the filled number and person, use **Check line** if
   appropriate, and choose Forward / Not found / Wrong in the normal CRM UI.

The extension needs no API key and never calls the lead-capture webhook: it
fills the authenticated CRM form, preserving the CRM's duplicate checks and
forwarding workflow. It does not search pages unattended, solve CAPTCHA, pick
people, or submit leads. The site terms described in
`docs/lead-maturing-flow.md` should be reviewed before expanding automation.

The CRM host is intentionally restricted to the production lovable.app domain
and localhost. If production moves to another domain, update both the
`host_permissions` and CRM `content_scripts.matches` in `manifest.json`, plus
`isCrmUrl` in `background.js`; do not use a broad all-sites CRM permission.

The icon uses JellyJar's bean/tile shape in teal and amber, with matching
16/32/48/128 px assets for Chrome. The distinct colors distinguish the
capture extension from the maturing extension in the toolbar. Clicking the
Maturing icon opens the side panel instead of a popup.

Run the background-worker checks with:

```sh
node --test integrations/chrome-extension/Maturing/background.test.cjs
```
