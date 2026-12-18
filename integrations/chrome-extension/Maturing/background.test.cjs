const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function worker() {
  let handler;
  const opened = [];
  const panels = [];
  const sent = [];
  const stored = {};
  const chrome = {
    runtime: {
      onMessage: {
        addListener(listener) {
          handler = listener;
        },
      },
      getURL(file) {
        return `chrome-extension://test/${file}`;
      },
    },
    sidePanel: {
      setPanelBehavior() {},
      async open(value) {
        panels.push(value);
      },
    },
    storage: {
      session: {
        async set(value) {
          Object.assign(stored, value);
        },
        async get(key) {
          return { [key]: stored[key] };
        },
      },
    },
    tabs: {
      async create(value) {
        opened.push(value);
      },
      async sendMessage(tabId, value) {
        sent.push({ tabId, value });
        return { ok: true };
      },
      async update() {},
    },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "background.js"), "utf8"), {
    chrome,
    URL,
    Date,
    String,
  });
  function message(data, tab, url) {
    return new Promise((resolve) => {
      const asynchronous = handler(data, { tab, url }, resolve);
      assert.equal(asynchronous, true);
    });
  }
  return { message, opened, panels, sent, stored };
}

const crm = { id: 42, windowId: 7, url: "https://jellybean-crm.lovable.app/app/raw-leads" };
const people = { id: 50, url: "https://www.truepeoplesearch.com/results?name=Jane" };

test("opens only allowlisted lookups from a CRM tab", async () => {
  const app = worker();
  const result = await app.message(
    {
      type: "START_LOOKUP",
      name: "Jane Doe",
      peopleUrl: people.url,
      postUrl: "https://nextdoor.com/p/example",
    },
    crm,
  );
  assert.equal(result.ok, true);
  assert.equal(app.opened.length, 2);
  assert.equal(app.panels.length, 1);
  assert.equal(app.stored.maturingSession.peopleUrl, people.url);
  assert.equal(
    (
      await app.message(
        {
          type: "START_LOOKUP",
          name: "Jane Doe",
          peopleUrl: "https://www.truepeoplesearch.com.evil.test/results",
        },
        crm,
      )
    ).ok,
    false,
  );
  assert.equal(
    (
      await app.message(
        {
          type: "START_LOOKUP",
          name: "Jane Doe",
          peopleUrl: people.url,
        },
        people,
      )
    ).ok,
    false,
  );
});

test("only a selected plausible number reaches the active CRM lead", async () => {
  const app = worker();
  await app.message(
    {
      type: "START_LOOKUP",
      name: "Jane Doe",
      peopleUrl: people.url,
    },
    crm,
  );
  assert.equal(
    (
      await app.message(
        {
          type: "USE_SELECTED_PHONE",
          selection: "(415) 555-2671",
        },
        people,
      )
    ).ok,
    true,
  );
  assert.equal(app.sent.length, 1);
  assert.equal(app.sent[0].tabId, 42);
  assert.equal(app.sent[0].value.name, "Jane Doe");
  assert.equal(app.sent[0].value.number, "4155552671");
  assert.equal(
    (
      await app.message(
        {
          type: "USE_SELECTED_PHONE",
          selection: "1-415-555-0132",
        },
        people,
      )
    ).ok,
    false,
  );
  assert.equal(
    (
      await app.message(
        {
          type: "USE_SELECTED_PHONE",
          selection: "415-555-2671",
        },
        { id: 77, url: "https://example.com" },
      )
    ).ok,
    false,
  );
  assert.equal(app.sent.length, 1);
});

test("side panel may enter a number but a web page cannot impersonate it", async () => {
  const app = worker();
  await app.message(
    {
      type: "START_LOOKUP",
      name: "Jane Doe",
      peopleUrl: people.url,
    },
    crm,
  );
  assert.equal(
    (
      await app.message(
        {
          type: "ENTER_PHONE",
          number: "4155552671",
        },
        undefined,
        "https://example.com/sidepanel.html",
      )
    ).ok,
    false,
  );
  assert.equal(app.sent.length, 0);
  assert.equal(
    (
      await app.message(
        {
          type: "ENTER_PHONE",
          number: "4155552671",
        },
        undefined,
        "chrome-extension://test/sidepanel.html",
      )
    ).ok,
    true,
  );
  assert.equal(app.sent.length, 1);
  assert.equal(app.stored.maturingSession.lastPhone, "4155552671");
});

test("the on-page control shows only on lookup sites while a lead is open", async () => {
  const app = worker();
  const status = async (tab) =>
    JSON.parse(JSON.stringify(await app.message({ type: "SESSION_STATUS" }, tab)));
  assert.deepEqual(await status(people), { active: false });
  await app.message({ type: "START_LOOKUP", name: "Jane Doe", peopleUrl: people.url }, crm);
  assert.deepEqual(await status(people), {
    active: true,
    name: "Jane Doe",
  });
  assert.deepEqual(await status({ id: 9, url: "https://example.com/" }), { active: false });
  app.stored.maturingSession.startedAt = Date.now() - 3 * 60 * 60 * 1000;
  assert.deepEqual(await status(people), { active: false });
});
