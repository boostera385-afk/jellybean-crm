import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_LEADS, prepareLeads } from "./leads.js";

test("keeps valid leads in order with their search URL", () => {
  const { leads, rejected } = prepareLeads([
    { leadId: "a1", name: " Jane Doe ", location: "Austin, TX" },
    { leadId: "b2", name: "John Roe" },
  ]);
  assert.deepEqual(rejected, []);
  assert.deepEqual(leads, [
    {
      leadId: "a1",
      name: "Jane Doe",
      location: "Austin, TX",
      searchUrl:
        "https://www.truepeoplesearch.com/results?name=Jane%20Doe&citystatezip=Austin%2C%20TX",
    },
    {
      leadId: "b2",
      name: "John Roe",
      location: "",
      searchUrl: "https://www.truepeoplesearch.com/results?name=John%20Roe",
    },
  ]);
});

test("rejects bad ids, blank names and repeats, with the reason", () => {
  const { leads, rejected } = prepareLeads([
    { leadId: "ok", name: "Jane Doe" },
    { leadId: "ok", name: "Jane Again" },
    { leadId: "bad id!", name: "X Y" },
    { name: "No Id" },
    { leadId: "blank", name: "   " },
    null,
  ]);
  assert.equal(leads.length, 1);
  assert.deepEqual(
    rejected.map((r) => [r.index, r.reason]),
    [
      [1, "duplicate_lead_id"],
      [2, "invalid_lead_id"],
      [3, "invalid_lead_id"],
      [4, "no_name"],
      [5, "invalid_lead_id"],
    ],
  );
});

test("caps a run at the same limit as the Actor", () => {
  const input = Array.from({ length: MAX_LEADS + 2 }, (_, i) => ({ leadId: `l${i}`, name: "A B" }));
  const { leads, rejected } = prepareLeads(input);
  assert.equal(leads.length, MAX_LEADS);
  assert.deepEqual(
    rejected.map((r) => r.reason),
    ["over_limit", "over_limit"],
  );
});

test("non-array input gives nothing to search", () => {
  assert.deepEqual(prepareLeads({ leads: [] }), { leads: [], rejected: [] });
});
