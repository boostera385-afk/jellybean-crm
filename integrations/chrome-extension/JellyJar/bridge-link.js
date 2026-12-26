// JellyJar — Auto Run: works for the Bridge program on this PC.
//
// When the Bridge has opened this profile, it says which CRM profile this is
// and to start. JellyJar then runs its searches once and keeps reporting: how
// far it is, how many posts wait to be sent, and whether Nextdoor asks to log
// in. Without a Bridge, or in a profile opened by hand, nothing happens here.
//
// Loaded in the background worker only (background.js).

const BRIDGE_URL = "http://127.0.0.1:27842/agent";
const BRIDGE_RUN_KEY = "nd_bridge_run";
const BRIDGE_SESSION_KEY = "nd_bridge_session";
const ALARM_BRIDGE = "nd_bridge_alarm";
const BRIDGE_FAST_MS = 10_000;
const BRIDGE_START_MS = 3 * 60_000;

const LIMIT_KEY = "nd_limited_until";
const LIMIT_TEXT = /throttled,?\s*(?:please\s*)?wait\s+(\d+)\s*seconds?|too many requests/i;
const LIMIT_DEFAULT_S = 3600;

let bridgeBusy = null;
let bridgeTimer = null;
let bridgeInstalling = Promise.resolve();
let bridgeStarting = null;
let bridgeSessionId = null;

/** What the Nextdoor tab shows: "ok", "logged_out", "verify" or "no_tab". */
function nextdoorPageState(tab) {
  if (!tab) return "no_tab";
  let path = "";
  try {
    path = new URL(tab.url || "").pathname.toLowerCase();
  } catch {
    return "no_tab";
  }
  const title = String(tab.title || "");
  if (/^\/(log_?in|sign_?in|logout)(\/|$)/.test(path)) return "logged_out";
  if (/(^|\/)(verify|verification|challenge|captcha|checkpoint)([/_-]|$)/.test(path)) {
    return "verify";
  }
  if (/just a moment|attention required|access denied|are you (a )?human/i.test(title)) {
    return "verify";
  }
  // Signed-in people are sent on to their feed; only others stay on the front page.
  if (path === "/" && tab.status === "complete") return "logged_out";
  return "ok";
}

/** Seconds left of the wait Nextdoor asked for; 0 when there is none. */
async function limitedSeconds() {
  const { [LIMIT_KEY]: until = 0 } = await storageGet({ [LIMIT_KEY]: 0 });
  return Math.max(0, Math.ceil((Number(until) - Date.now()) / 1000));
}

/** The wait on the page, in seconds. Such a page holds that one line and nothing else. */
async function readLimit(tab) {
  if (!tab || !tab.id) return 0;
  try {
    const reading = chrome.scripting.executeScript({
      target: { tabId: tab.id },
      injectImmediately: true,
      func: () => {
        const text = (document.body && document.body.innerText) || "";
        return text.length < 300 ? text : "";
      },
    });
    const late = new Promise((done) => setTimeout(done, 3_000, []));
    const [frame] = await Promise.race([reading, late]);
    const match = LIMIT_TEXT.exec((frame && frame.result) || "");
    if (!match) return 0;
    return Math.min(86_400, Math.max(60, Number(match[1]) || LIMIT_DEFAULT_S));
  } catch {
    return 0; // the page is loading or closed
  }
}

/** Stops searching at once when Nextdoor limits this profile. Returns the seconds to wait. */
async function stopWhenLimited() {
  let left = await limitedSeconds();
  if (!left) {
    left = await readLimit((await queryPrimaryNextdoorTabs())[0]);
    if (!left) return 0;
    await storageSet({ [LIMIT_KEY]: Date.now() + left * 1000 });
  }
  const run = await getBridgeRun();
  if (run && ["starting", "running"].includes(run.phase)) {
    await storageSet({ [BRIDGE_RUN_KEY]: { ...run, phase: "limited" } });
  }
  if ((await getAutoState()).running) await stopAllRunsNow();
  return left;
}

/** One id per opened browser: it is gone when the profile closes. */
function bridgeSession() {
  bridgeSessionId ||= (async () => {
    const area = chrome.storage.session;
    const { [BRIDGE_SESSION_KEY]: saved } = await area.get(BRIDGE_SESSION_KEY);
    if (saved) return saved;
    const id = crypto.randomUUID();
    await area.set({ [BRIDGE_SESSION_KEY]: id });
    return id;
  })().catch((err) => {
    bridgeSessionId = null;
    throw err;
  });
  return bridgeSessionId;
}

async function getBridgeRun() {
  const { [BRIDGE_RUN_KEY]: run = null } = await storageGet({ [BRIDGE_RUN_KEY]: null });
  return run;
}

/** Called when all searches of the rotation are done (continueAutoCycle). */
async function finishBridgeRun() {
  const run = await getBridgeRun();
  if (!run || run.phase !== "running" || (await getAutoState()).bridgeRunKey !== run.key) return;
  await storageSet({ [BRIDGE_RUN_KEY]: { ...run, phase: "finished" } });
  void bridgeCheckin();
}

async function bridgeReport() {
  const limited = await stopWhenLimited();
  const [config, autoState, queue, stats, tabs, session, saved] = await Promise.all([
    getConfig(),
    getAutoState(),
    getSheetsQueue(),
    getStats(),
    queryPrimaryNextdoorTabs(),
    bridgeSession(),
    getBridgeRun(),
  ]);
  let run = saved;
  if (
    run?.phase === "running" &&
    (autoState.bridgeRunKey !== run.key || (!autoState.running && !autoState.paused))
  ) {
    run = { ...run, phase: "stopped" };
  }
  // The worker was stopped by the browser halfway through starting.
  if (run && run.phase === "starting" && Date.now() - run.startedAt > BRIDGE_START_MS) {
    run = { ...run, phase: "error", error: "The run did not start in time." };
  }
  const label = cleanTextValue(autoState.currentSourceLabel || "");
  const total = getCycleSegments(config).length;
  const step = `${Number(autoState.currentSegmentIndex || 0) + 1} of ${total}`;
  const tab = tabs[0] || null;
  return {
    session,
    version: chrome.runtime.getManifest().version,
    profile: cleanTextValue(config.incogAccountName || ""),
    page: limited ? "limited" : nextdoorPageState(tab),
    limited,
    // The page only, never what is in its address after the "?".
    pageUrl: tab ? String(tab.url || "").split(/[?#]/)[0] : "",
    // While a batch is being sent its counts aren't in yet.
    queue: queue.length || Number(sheetsFlushInProgress),
    run: run && {
      key: run.key,
      phase: run.phase,
      error: run.error || "",
      progress: autoState.paused
        ? "Paused in JellyJar"
        : label
          ? `${step} · ${label}${autoState.error ? ` (${autoState.error})` : ""}`
          : "",
      posts: Number(stats.sessionCaptured || 0),
      duplicates: Number(stats.sessionDuplicates || 0),
      added: Number(stats.sessionSynced || 0),
      known: Number(stats.skippedReasons?.duplicate || 0),
      missed: autoState.missedSearches || [],
      scanned: Number((stats.scanDiagnostics && stats.scanDiagnostics.scanned) || 0),
    },
  };
}

/** Runs the search rotation once, as this CRM profile. */
function startBridgeRun(key, profile) {
  if (!key || bridgeStarting) return bridgeStarting;
  bridgeStarting = beginBridgeRun(key, profile).finally(() => {
    bridgeStarting = null;
  });
  return bridgeStarting;
}

async function beginBridgeRun(key, profile) {
  const old = await getBridgeRun();
  if (old && old.key === key) return;
  const run = { key, phase: "starting", startedAt: Date.now() };
  await storageSet({ [BRIDGE_RUN_KEY]: run });
  try {
    await bridgeInstalling; // an update first stops all runs
    await withRunControl(async () => {
      if (await limitedSeconds()) throw new Error("nextdoor_limit");
      const savedConfig = await getConfig();
      const config = {
        ...savedConfig,
        incogAccountName: cleanTextValue(profile.name),
        accountArea: cleanTextValue(profile.area) || savedConfig.accountArea || "",
        // Only a search rotation has an end.
        sourceMode: "search",
        searchPlanMode: "rotation",
      };
      if (!hasActiveFilters(config)) throw new Error("no_filters_enabled");
      await stopAllRunsNow();
      await trimOldData();
      await storageSet({ [CONFIG_KEY]: config });
      if (!(await queryNextdoorTabs()).length) {
        const tab = await chrome.tabs.create({ url: getCycleSegments(config)[0].searchUrl });
        await waitForTabComplete(tab.id);
      }
      const result = await startAutoCycle(true, key);
      if (result?.ok === false) throw new Error(result.error || "not_started");
      await storageSet({ [BRIDGE_RUN_KEY]: { ...run, phase: "running" } });
    });
  } catch (err) {
    const error = String((err && err.message) || err).slice(0, 200);
    await storageSet({ [BRIDGE_RUN_KEY]: { ...run, phase: "error", error } });
  }
}

/** Reports to the Bridge and does what it answers. Never throws. */
function bridgeCheckin() {
  bridgeBusy =
    bridgeBusy ||
    (async () => {
      try {
        const report = await bridgeReport();
        const res = await fetch(BRIDGE_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(report),
        });
        if (!res.ok) return;
        const reply = await res.json();
        if (!reply || !reply.profile) return; // not a profile the Bridge opened
        // The alarm comes every 30 seconds at best; more often while it matters.
        clearTimeout(bridgeTimer);
        bridgeTimer = setTimeout(bridgeCheckin, BRIDGE_FAST_MS);
        if (reply.command === "start") void startBridgeRun(reply.key, reply.profile);
        if (reply.command === "send") void flushSheetsQueue();
      } catch {
        // No Bridge on this PC, or it is restarting.
      } finally {
        bridgeBusy = null;
      }
    })();
  return bridgeBusy;
}

function watchBridge() {
  chrome.alarms.create(ALARM_BRIDGE, { periodInMinutes: 0.5 });
  void bridgeCheckin();
}
