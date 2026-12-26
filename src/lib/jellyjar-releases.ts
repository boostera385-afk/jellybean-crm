// What changed in each JellyJar version, shown in the CRM's download window.
// Add an entry when raising `version` in JellyJar/manifest.json (a test checks
// that the latest version has one).
import { compareVersions, LATEST_JELLYJAR_VERSION } from "@/lib/extension-heartbeat";

export const JELLYJAR_RELEASE_NOTES: Record<string, string[]> = {
  "7.9.0": [
    "Tries a search that did not load once more, then goes on with the next one. The run log names it.",
    "Trims old saved data by itself at the start of an Auto Run. Nobody has to press Clear Data or Reset.",
    "Reports how many posts were new, already in the CRM or seen before.",
  ],
  "7.8.2": [
    "Starts each search rotation with Garage Door, then runs the remaining keywords in order.",
  ],
  "7.8.1": [
    "Auto Run starts at the first keyword with fresh session counters and keeps any posts still waiting to sync.",
  ],
  "7.8.0": [
    'Stops at once when Nextdoor says "Throttled, wait", and does not search again before the wait is over.',
    "Pauses 1 minute between two searches, so a full round takes about 25 minutes.",
  ],
  "7.7.0": [
    "Works with Auto Run: the Bridge opens the profile, and JellyJar starts by itself.",
    "Gets the profile name and Account area from the Bridge. Nobody has to pick them.",
    "Reports progress, a Nextdoor login or check, and when all posts are sent.",
  ],
  "7.6.0": [
    "Fills in the Account area from Browser Profiles, and the profile name when it recognises the Nextdoor account.",
    "If it can't tell, pick the profile once from a list. No typing.",
    "An empty profile name or Account area no longer stops a run.",
    "From now on it reloads itself after its files are replaced, once no run is active.",
  ],
  "7.5.0": [
    "Shows its version in the popup and reports it to Browser Profiles.",
    "A new run needs the Incogniton profile name, typed exactly as in Incogniton.",
  ],
  "7.4.0": [
    "Cleans up names before they are sent, and skips sponsored posts.",
    "A new run needs the Account area (the city this profile searches).",
  ],
};

export type StoredVersionCheck = "ok" | "older" | "newer" | "unknown";

/** How the zip operators download compares with the version this CRM expects. */
export function checkStoredVersion(
  stored: string | null,
  latest = LATEST_JELLYJAR_VERSION,
): StoredVersionCheck {
  if (!stored) return "unknown";
  const d = compareVersions(stored, latest);
  return d === 0 ? "ok" : d < 0 ? "older" : "newer";
}
