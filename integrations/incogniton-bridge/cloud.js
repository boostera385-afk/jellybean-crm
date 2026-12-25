/** Talks to the CRM: connecting this PC, reporting, and fetching new versions. */

const CRM = "https://jellybean-crm.lovable.app";
const FAST_MS = 5_000;
const SLOW_MS = 15_000;
const MAX_WAIT_MS = 60_000;

class CrmError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function createCloud({ url = CRM, config, runner, info, log, fetchFn = fetch }) {
  let timer = null;
  let running = null;
  let failures = 0;

  async function request(body, timeoutMs = 20_000) {
    const { key } = config.read();
    const res = await fetchFn(`${url}/api/public/bridge`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new CrmError(data.error || `The CRM answered ${res.status}.`, res.status);
    return data;
  }

  /** One report and its answer. The CRM being away never stops a run here. */
  async function sync() {
    const { key } = config.read();
    if (!key) return;
    const { revs, ...report } = runner.report();
    try {
      const reply = await request({ action: "sync", ...report, status: await info() });
      failures = 0;
      // The key may have changed while waiting (this PC was connected again).
      if (config.read().key !== key) return;
      runner.reported({ ...report, revs });
      runner.receive(reply);
    } catch (err) {
      failures += 1;
      if (err.status === 401 && config.read().key === key) {
        log("This PC was disconnected in the CRM");
        config.save({ key: null, pc: null });
        runner.receive({ run: null });
      } else if (failures === 1) log(`✗ CRM: ${err.message}`);
    }
  }

  function schedule(ms) {
    clearTimeout(timer);
    timer = setTimeout(loop, ms);
  }
  async function loop() {
    running = running || sync().finally(() => (running = null));
    await running;
    const wait = runner.run || !runner.idle ? FAST_MS : SLOW_MS;
    schedule(Math.min(MAX_WAIT_MS, wait * 2 ** Math.min(failures, 4)));
  }

  return {
    request,
    sync,
    start: () => schedule(0),
    stop: () => clearTimeout(timer),
    async pair(code, version) {
      const { key, pc } = await request({ action: "pair", code, version });
      if (!key || !pc) throw new Error("The CRM did not accept the code.");
      config.save({ key, pc });
      schedule(0);
      return pc;
    },
  };
}

module.exports = { CRM, createCloud };
