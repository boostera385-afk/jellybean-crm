import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { csvCell, exportRun, openStore, toCsv } from "./store.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "enricher-store-"));

test("stores a run and its results in SQLite", async () => {
  const dir = tmp();
  const store = await openStore(path.join(dir, "results.sqlite"));
  try {
    store.startRun({ runId: "r1", startedAt: "t0", mode: "dry-run", leadsFile: "x.json" });
    store.addResult("r1", { leadId: "a", status: "planned", searchUrl: "https://e/x" });
    store.addResult("r1", { leadId: "b", status: "rejected", error: "no_name" });
    store.finishRun("r1", "t1", { planned: 1 });
    const rows = store.results("r1");
    assert.deepEqual(
      rows.map((r) => [r.lead_id, r.status, r.candidates, r.error]),
      [
        ["a", "planned", "[]", null],
        ["b", "rejected", "[]", "no_name"],
      ],
    );
    assert.throws(() => store.addResult("r1", { leadId: "c", status: "maybe" }), /Unknown status/);
  } finally {
    store.close();
  }
});

test("CSV cells are quoted and spreadsheet formulas are neutralised", () => {
  assert.equal(csvCell(null), "");
  assert.equal(csvCell("plain"), "plain");
  assert.equal(csvCell('a,"b"'), '"a,""b"""');
  assert.equal(csvCell("=HYPERLINK(1)"), "'=HYPERLINK(1)");
  assert.equal(csvCell("-1+2"), "'-1+2");
  assert.equal(csvCell([{ x: 1 }]), '"[{""x"":1}]"');
  assert.equal(
    toCsv([{ leadId: "a", status: "planned", ms: 0 }]),
    "leadId,status,reason,searchUrl,candidates,error,ms,bytes\r\na,planned,,,,,0,\r\n",
  );
});

test("exports JSON and CSV files", () => {
  const dir = tmp();
  const { jsonPath, csvPath } = exportRun(dir, { runId: "r1" }, [
    { leadId: "a", status: "planned" },
  ]);
  assert.equal(JSON.parse(fs.readFileSync(jsonPath, "utf8")).results[0].leadId, "a");
  assert.match(fs.readFileSync(csvPath, "utf8"), /^leadId,status/);
});
