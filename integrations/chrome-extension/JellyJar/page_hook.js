(function () {
  if (window.__ndPageHookInstalled) return;
  window.__ndPageHookInstalled = true;

  function normalizePostUrl(url) {
    try {
      const u = new URL(String(url || ""), location.origin);
      const host = (u.hostname || "").toLowerCase();
      if (!(host === "nextdoor.com" || host.endsWith(".nextdoor.com"))) return "";
      const path = (u.pathname || "").replace(/\/+$/g, "");
      if (!path.startsWith("/p/")) return "";
      return `${u.origin}${path}`;
    } catch {
      return "";
    }
  }

  function deepFindPostUrls(obj, found) {
    if (!obj) return found;

    if (typeof obj === "string") {
      const matches = obj.match(
        /https?:\/\/(?:www\.)?(?:[\w-]+\.)?nextdoor\.com\/p\/[A-Za-z0-9_-]+(?:\?[^"'\\s<>]*)?/gi,
      );
      if (matches) found.push(...matches);
      return found;
    }

    if (Array.isArray(obj)) {
      for (const item of obj) deepFindPostUrls(item, found);
      return found;
    }

    if (typeof obj === "object") {
      for (const key of Object.keys(obj)) {
        deepFindPostUrls(obj[key], found);
      }
    }

    return found;
  }

  function emitUrls(rawUrls) {
    if (!rawUrls || !rawUrls.length) return;

    const cleanUrls = [];
    const seen = new Set();

    for (const raw of rawUrls) {
      const clean = normalizePostUrl(raw);
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      cleanUrls.push(clean);
    }

    if (!cleanUrls.length) return;

    window.postMessage(
      {
        source: "nd-page-hook",
        type: "ND_POST_URLS_FOUND",
        urls: cleanUrls,
      },
      "*",
    );
  }

  // The logged-in user's own name. Only objects Nextdoor labels as the current
  // user count, never post authors, so another person's name is not picked up.
  const OWN_USER_KEYS = new Set([
    "me",
    "viewer",
    "currentuser",
    "current_user",
    "loggedinuser",
    "logged_in_user",
  ]);
  const sentOwnNames = new Set();

  function nameOf(value) {
    if (typeof value === "string") return value.replace(/\s+/g, " ").trim();
    if (!value || typeof value !== "object") return "";
    const full = value.displayName || value.display_name || value.fullName || value.full_name;
    if (typeof full === "string") return nameOf(full);
    const first = value.firstName || value.first_name || value.givenName || value.given_name;
    const last = value.lastName || value.last_name || value.familyName || value.family_name;
    if (typeof first === "string" && typeof last === "string") return nameOf(`${first} ${last}`);
    return value.name ? nameOf(value.name) : "";
  }

  function findOwnNames(obj, found, depth) {
    if (!obj || typeof obj !== "object" || depth > 12) return found;
    for (const key of Object.keys(obj)) {
      const value = obj[key];
      if (!value || typeof value !== "object") continue;
      if (OWN_USER_KEYS.has(key.toLowerCase())) {
        for (const candidate of [value, value.user, value.profile]) {
          const name = nameOf(candidate);
          if (name && name.length <= 80) found.add(name);
        }
      }
      findOwnNames(value, found, depth + 1);
    }
    return found;
  }

  function emitOwnNames(payload) {
    const names = [...findOwnNames(payload, new Set(), 0)].filter((n) => !sentOwnNames.has(n));
    if (!names.length) return;
    names.forEach((n) => sentOwnNames.add(n));
    window.postMessage({ source: "nd-page-hook", type: "ND_OWN_NAMES_FOUND", names }, "*");
  }

  // Data the page was served with, before any request the hook can see.
  function inspectInlineData() {
    for (const el of document.querySelectorAll('script[type="application/json"]')) {
      try {
        emitOwnNames(JSON.parse(el.textContent || ""));
      } catch {}
    }
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", inspectInlineData, { once: true });
  } else {
    inspectInlineData();
  }

  function inspectPayload(payload) {
    try {
      emitOwnNames(payload);
    } catch {}
    try {
      const found = deepFindPostUrls(payload, []);
      if (found.length) emitUrls(found);
    } catch {}
  }

  const origFetch = window.fetch;
  window.fetch = async function (...args) {
    const res = await origFetch.apply(this, args);

    try {
      const clone = res.clone();
      const ct = clone.headers.get("content-type") || "";

      if (ct.includes("application/json")) {
        clone
          .json()
          .then(inspectPayload)
          .catch(() => {});
      } else {
        clone
          .text()
          .then(inspectPayload)
          .catch(() => {});
      }
    } catch {}

    return res;
  };

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__ndTrackedUrl = url;
    return origOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener("load", function () {
      try {
        const ct = this.getResponseHeader("content-type") || "";
        if (ct.includes("application/json") && typeof this.responseText === "string") {
          inspectPayload(JSON.parse(this.responseText));
        } else if (typeof this.responseText === "string") {
          inspectPayload(this.responseText);
        }
      } catch {}
    });

    return origSend.apply(this, args);
  };
})();
