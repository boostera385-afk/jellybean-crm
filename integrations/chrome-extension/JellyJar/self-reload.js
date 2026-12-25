// JellyJar — reloads itself when the files in its folder were replaced, so
// nobody has to press Reload on the JellyJar card in every profile.
//
// Checked once a minute (background.js). It never interrupts a run, and waits
// until the files are the same on two checks, so a half-copied folder is not
// loaded. Each new set of files is tried once: a reload that doesn't take can't
// turn into a loop.

const SELF_RELOAD_KEY = "nd_self_reload";
const SELF_RELOAD_FILES = [
  "manifest.json",
  "crm-config.js",
  "apply-crm-config.js",
  "defaults.js",
  "include-defaults.js",
  "profile-match.js",
  "self-reload.js",
  "bridge-link.js",
  "background.js",
  "content.js",
  "page_hook.js",
  "popup.js",
  "popup-ui.html",
];

/** When the CRM wrote this crm-config.js, or "" for the source repository's. */
function crmConfigStamp(text) {
  const match = /"generatedAt":\s*"([^"]*)"/.exec(String(text || ""));
  return match ? match[1] : "";
}

/**
 * What the folder holds now: { stamp, fingerprint }, or null when a file is
 * missing or the manifest is incomplete (still being copied).
 */
async function readFolderState(readFile) {
  try {
    const texts = await Promise.all(SELF_RELOAD_FILES.map(readFile));
    const version = String(JSON.parse(texts[0]).version || "");
    if (!version) return null;
    let hash = 5381;
    for (const text of texts) {
      if (!text) return null;
      for (let i = 0; i < text.length; i += 1) hash = (hash * 33 + text.charCodeAt(i)) >>> 0;
      hash = (hash * 33 + text.length) >>> 0;
    }
    return { stamp: `${version}|${crmConfigStamp(texts[1])}`, fingerprint: String(hash) };
  } catch {
    return null;
  }
}

/**
 * What to do about the folder: "reload", "wait" (remember it, look again) or
 * "none". `saved` is what the last check stored.
 */
function decideSelfReload(loadedStamp, folder, saved, busy) {
  if (!folder || folder.stamp === loadedStamp) return "none";
  if (saved && saved.tried === folder.fingerprint) return "none";
  if (busy || !saved || saved.seen !== folder.fingerprint) return "wait";
  return "reload";
}
