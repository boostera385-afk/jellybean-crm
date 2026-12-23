// JellyJar — which CRM profile (Browser Profiles) this Incogniton profile is.
//
// The CRM download carries every active profile's name and Account area
// (JELLYJAR_CRM_PROFILES, see apply-crm-config.js), so nobody has to type them.
// Loaded in both the background worker and the popup.

function jellyJarProfileKey(name) {
  return String(name == null ? "" : name)
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** The one CRM profile with exactly this name, or null. */
function findJellyJarProfile(name, profiles) {
  const key = jellyJarProfileKey(name);
  if (!key || !Array.isArray(profiles)) return null;
  const hits = profiles.filter((p) => jellyJarProfileKey(p && p.name) === key);
  return hits.length === 1 ? hits[0] : null;
}

/** Fills an empty Account area from the CRM. A saved area is never changed. */
function withJellyJarProfileArea(config, profiles) {
  if (String((config && config.accountArea) || "").trim()) return config;
  const profile = findJellyJarProfile(config && config.incogAccountName, profiles);
  return profile && profile.area ? { ...config, accountArea: profile.area } : config;
}

/**
 * The config with the profile detected from the logged-in Nextdoor name, or
 * null when nothing should change: a name is already saved, or the detected
 * names don't point to exactly one CRM profile.
 */
function withDetectedJellyJarProfile(config, names, profiles) {
  if (String((config && config.incogAccountName) || "").trim()) return null;
  const hits = new Set(
    (Array.isArray(names) ? names : [])
      .map((name) => findJellyJarProfile(name, profiles))
      .filter(Boolean),
  );
  if (hits.size !== 1) return null;
  const profile = [...hits][0];
  return withJellyJarProfileArea({ ...config, incogAccountName: profile.name }, profiles);
}
