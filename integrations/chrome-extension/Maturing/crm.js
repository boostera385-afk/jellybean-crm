// Deliberately uses the authenticated CRM UI rather than a privileged API.
// Only the lead currently open in the detail dialog can receive a suggestion.
(() => {
  const BUTTON_ID = "jellybean-maturing-start";
  const NOTICE_ID = "jellybean-maturing-notice";

  function dialog() {
    return [...document.querySelectorAll('[role="dialog"]')].find((element) =>
      [...element.querySelectorAll("h1,h2,h3")].some(
        (heading) => heading.textContent?.trim() === "Lead Details",
      ),
    );
  }

  function field(root, label) {
    const node = [...root.querySelectorAll("label")].find(
      (element) => element.textContent?.trim() === label,
    );
    return node?.parentElement?.querySelector("div:not(:has(label))")?.textContent?.trim() || "";
  }

  function notice(root, text) {
    let node = root.querySelector(`#${NOTICE_ID}`);
    if (!node) {
      node = document.createElement("p");
      node.id = NOTICE_ID;
      node.style.cssText = "font-size:12px;margin:8px 0;color:inherit";
      root.querySelector(`#${BUTTON_ID}`)?.after(node);
    }
    if (node) node.textContent = text;
  }

  function installButton() {
    const root = dialog();
    if (!root || root.querySelector(`#${BUTTON_ID}`)) return;
    const people = [...root.querySelectorAll("a[href]")].find((link) => {
      try {
        return new URL(link.href).hostname === "www.truepeoplesearch.com";
      } catch {
        return false;
      }
    });
    if (!people) return;
    const button = document.createElement("button");
    button.id = BUTTON_ID;
    button.type = "button";
    button.textContent = "Open in Maturing";
    button.style.cssText =
      "display:block;margin:8px 0;padding:6px 10px;border:1px solid currentColor;border-radius:6px;cursor:pointer;background:transparent;color:inherit;font-size:12px";
    button.addEventListener("click", () => {
      const current = dialog();
      if (!current) return;
      const name = field(current, "Account Name");
      const post = [...current.querySelectorAll("a[href]")].find((link) =>
        link.textContent?.includes("Open original post"),
      );
      chrome.runtime.sendMessage(
        {
          type: "START_LOOKUP",
          name,
          peopleUrl: people.href,
          postUrl: post?.href || "",
        },
        (response) =>
          notice(
            current,
            response?.message || chrome.runtime.lastError?.message || "Could not open lookup.",
          ),
      );
    });
    people.after(button);
  }

  let queued = false;
  const observer = new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      installButton();
    });
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  installButton();

  chrome.runtime.onMessage.addListener((message, _sender, respond) => {
    if (message?.type !== "FILL_SUGGESTED_PHONE") return;
    const root = dialog();
    if (!root || field(root, "Account Name") !== message.name) {
      respond({ ok: false, message: "Open the same lead's Details dialog in CRM first." });
      return;
    }
    const label = [...root.querySelectorAll("label")].find(
      (element) => element.textContent?.trim() === "Phone Number",
    );
    const input = label?.parentElement?.querySelector("input");
    if (!input || !/^\d{10}$/.test(message.number)) {
      respond({ ok: false, message: "The phone field is unavailable." });
      return;
    }
    if (input.value.trim() && !confirm("Replace the phone already entered for this lead?")) {
      respond({ ok: false, message: "Existing phone was kept." });
      return;
    }
    const formatted = message.number.replace(/(\d{3})(\d{3})(\d{4})/, "($1) $2-$3");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, formatted);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
    notice(root, "Number suggested by Maturing. Verify the person and number before forwarding.");
    respond({ ok: true });
  });
})();
