// Nothing is collected from the page until the operator selects a number and
// presses the button. CAPTCHA and identity decisions remain with the operator.
// The control shows only while a lead is open in Maturing, so ordinary
// browsing on Nextdoor or TruePeopleSearch is left alone.
(() => {
  let panel = null;
  let dismissed = false;

  function build() {
    const box = document.createElement("div");
    box.style.cssText =
      "position:fixed;right:16px;bottom:16px;z-index:2147483647;background:#fff;color:#171717;border:1px solid #aaa;box-shadow:0 3px 16px #0004;border-radius:8px;padding:12px;max-width:280px;font:13px/1.4 system-ui,sans-serif";
    const header = document.createElement("div");
    header.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px";
    const title = document.createElement("strong");
    title.textContent = "Maturing";
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "×";
    close.setAttribute("aria-label", "Hide Maturing on this page");
    close.style.cssText =
      "background:none;border:0;font-size:18px;line-height:1;cursor:pointer;color:#555;padding:0 2px";
    close.addEventListener("click", () => {
      dismissed = true;
      box.remove();
      panel = null;
    });
    header.append(title, close);
    const lead = document.createElement("p");
    lead.dataset.role = "lead";
    lead.style.margin = "6px 0 0";
    const hint = document.createElement("p");
    hint.textContent = "Select a phone number on this page, then send it to the open CRM lead.";
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Use selected number";
    button.style.cssText =
      "background:#0f766e;color:white;border:0;border-radius:5px;padding:7px 10px;cursor:pointer";
    const status = document.createElement("p");
    status.setAttribute("role", "status");
    status.style.marginBottom = "0";
    button.addEventListener("click", () => {
      const selection = window.getSelection()?.toString().trim() || "";
      if (!selection) {
        status.textContent = "Select the number in the page first.";
        return;
      }
      button.disabled = true;
      chrome.runtime.sendMessage({ type: "USE_SELECTED_PHONE", selection }, (response) => {
        button.disabled = false;
        status.textContent =
          response?.message || chrome.runtime.lastError?.message || "Could not send number.";
      });
    });
    box.append(header, lead, hint, button, status);
    return box;
  }

  function refresh() {
    if (dismissed) return;
    chrome.runtime.sendMessage({ type: "SESSION_STATUS" }, (response) => {
      if (chrome.runtime.lastError || !response?.active) {
        panel?.remove();
        panel = null;
        return;
      }
      if (!panel) {
        panel = build();
        (document.body || document.documentElement).append(panel);
      }
      panel.querySelector('[data-role="lead"]').textContent = `Lead: ${response.name}`;
    });
  }

  refresh();
  // A lookup started after this page loaded shows up when the tab is viewed.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refresh();
  });
})();
