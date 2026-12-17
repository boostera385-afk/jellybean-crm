// Nothing is collected from the page until the operator selects a number and
// presses the button. CAPTCHA and identity decisions remain with the operator.
(() => {
  const panel = document.createElement("div");
  panel.style.cssText =
    "position:fixed;right:16px;bottom:16px;z-index:2147483647;background:#fff;color:#171717;border:1px solid #aaa;box-shadow:0 3px 16px #0004;border-radius:8px;padding:12px;max-width:280px;font:13px/1.4 system-ui,sans-serif";
  const title = document.createElement("strong");
  title.textContent = "Maturing";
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
  panel.append(title, hint, button, status);
  (document.body || document.documentElement).append(panel);
})();
