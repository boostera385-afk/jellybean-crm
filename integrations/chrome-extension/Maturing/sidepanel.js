const SESSION_KEY = "maturingSession";
const $ = (id) => document.getElementById(id);
let current = null;

function status(text) {
  $("status").textContent = text;
}

function render(session) {
  current = session && Date.now() - session.startedAt < 2 * 60 * 60 * 1000
    ? session : null;
  $("lead-name").textContent = current?.name || "No lead selected";
  $("lead-hint").hidden = Boolean(current);
  $("workflow").hidden = !current;
  $("phone-section").hidden = !current;
  $("open-crm").hidden = !current;
  $("open-post").disabled = !current?.postUrl;
  $("last-phone").hidden = !current?.lastPhone;
  $("last-phone").textContent = current?.lastPhone
    ? `Last suggested: ${current.lastPhone}`
    : "";
}

chrome.storage.session.get(SESSION_KEY).then((value) => render(value[SESSION_KEY]));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" && changes[SESSION_KEY]) {
    render(changes[SESSION_KEY].newValue);
    status("");
  }
});

async function openUrl(url) {
  if (!current || !url) return;
  try { await chrome.tabs.create({ url }); }
  catch { status("Could not open the lookup tab."); }
}
$("open-people").addEventListener("click", () => openUrl(current?.peopleUrl));
$("open-post").addEventListener("click", () => openUrl(current?.postUrl));
$("open-crm").addEventListener("click", async () => {
  if (!current) return;
  try { await chrome.tabs.update(current.crmTabId, { active: true }); }
  catch { status("CRM tab was closed. Reopen the lead to continue."); }
});
$("phone-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  chrome.runtime.sendMessage(
    { type: "ENTER_PHONE", number: $("phone").value },
    (response) => {
      button.disabled = false;
      status(response?.message || chrome.runtime.lastError?.message || "Could not fill CRM.");
      if (response?.ok) $("phone").value = "";
    },
  );
});
