// The CRM tab remains the only authenticated writer. No service-role key or
// Supabase token is stored in the extension.
const SESSION_KEY = "maturingSession";

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

function isCrmUrl(url) {
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === "https:" && parsed.hostname === "jellybean-crm.lovable.app") ||
      (parsed.protocol === "http:" && ["localhost", "127.0.0.1"].includes(parsed.hostname))
    );
  } catch {
    return false;
  }
}

function lookupKind(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return null;
    if (parsed.hostname === "www.truepeoplesearch.com") return "people";
    if (parsed.hostname === "nextdoor.com" || parsed.hostname.endsWith(".nextdoor.com")) {
      return "post";
    }
  } catch {
    // Invalid URLs are not opened.
  }
  return null;
}

function phoneNumber(value) {
  let digits = String(value || "").replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) digits = digits.slice(1);
  if (
    digits.length !== 10 ||
    !/^[2-9]\d{2}[2-9]\d{6}$/.test(digits) ||
    /^(\d)\1{9}$/.test(digits) ||
    digits.slice(1, 3) === "11" ||
    digits.slice(4, 6) === "11" ||
    digits[1] === "9" ||
    (digits.slice(3, 6) === "555" && digits.slice(6, 8) === "01")
  )
    return null;
  return digits;
}

const SESSION_MAX_AGE_MS = 2 * 60 * 60 * 1000;

async function activeSession() {
  const stored = await chrome.storage.session.get(SESSION_KEY);
  const session = stored[SESSION_KEY];
  if (!session || Date.now() - session.startedAt > SESSION_MAX_AGE_MS) return null;
  return session;
}

async function fillCrmPhone(selection) {
  const number = phoneNumber(selection);
  if (!number) throw new Error("Enter one plausible 10-digit US number.");
  const session = await activeSession();
  if (!session) {
    throw new Error("Open a lead from CRM again to begin a new lookup.");
  }
  const result = await chrome.tabs.sendMessage(session.crmTabId, {
    type: "FILL_SUGGESTED_PHONE",
    name: session.name,
    number,
  });
  if (!result?.ok) throw new Error(result?.message || "Reopen that lead in CRM first.");
  await chrome.storage.session.set({
    [SESSION_KEY]: { ...session, lastPhone: number },
  });
  await chrome.tabs.update(session.crmTabId, { active: true });
  return "Number entered in CRM. Check the person and number before forwarding.";
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type === "START_LOOKUP") {
    (async () => {
      if (!sender.tab?.id || !isCrmUrl(sender.tab.url)) {
        throw new Error("Start from the signed-in JellyBean CRM tab.");
      }
      const name = String(message.name || "")
        .trim()
        .slice(0, 120);
      const peopleUrl = String(message.peopleUrl || "");
      const postUrl = String(message.postUrl || "");
      if (!name || lookupKind(peopleUrl) !== "people") {
        throw new Error("This lead needs a name and a valid people-search link.");
      }
      if (postUrl && lookupKind(postUrl) !== "post") {
        throw new Error("The Nextdoor post link is invalid.");
      }
      const session = {
        crmTabId: sender.tab.id,
        name,
        peopleUrl,
        postUrl,
        startedAt: Date.now(),
      };
      // A content-script message sent by a button click can retain the user
      // gesture. If Chrome declines to open it, the toolbar icon still does.
      if (sender.tab.windowId != null) {
        try {
          await chrome.sidePanel.open({ windowId: sender.tab.windowId });
        } catch {
          /* The user can open it from the Maturing toolbar icon. */
        }
      }
      await chrome.storage.session.set({ [SESSION_KEY]: session });
      await chrome.tabs.create({ url: peopleUrl, active: true });
      if (postUrl) await chrome.tabs.create({ url: postUrl, active: false });
      return "Search opened. Choose a number yourself on either site.";
    })().then(
      (message) => respond({ ok: true, message }),
      (error) => respond({ ok: false, message: error.message }),
    );
    return true;
  }

  // The on-page control asks this before it shows itself, so it appears only
  // while a lead is open in Maturing. It learns the lead's name and nothing else.
  if (message?.type === "SESSION_STATUS") {
    (async () => {
      if (!sender.tab?.url || !lookupKind(sender.tab.url)) return { active: false };
      const session = await activeSession();
      return session ? { active: true, name: session.name } : { active: false };
    })().then(respond, () => respond({ active: false }));
    return true;
  }

  if (message?.type === "USE_SELECTED_PHONE") {
    (async () => {
      if (!sender.tab?.url || !lookupKind(sender.tab.url)) {
        throw new Error("Choose a number on Nextdoor or TruePeopleSearch.");
      }
      return fillCrmPhone(message.selection);
    })().then(
      (message) => respond({ ok: true, message }),
      (error) => respond({ ok: false, message: error.message }),
    );
    return true;
  }

  if (message?.type === "ENTER_PHONE") {
    (async () => {
      if (sender.url !== chrome.runtime.getURL("sidepanel.html")) {
        throw new Error("Enter a number from the Maturing side panel.");
      }
      return fillCrmPhone(message.number);
    })().then(
      (message) => respond({ ok: true, message }),
      (error) => respond({ ok: false, message: error.message }),
    );
    return true;
  }
});
