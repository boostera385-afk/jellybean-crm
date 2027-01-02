// Local result storage for development runs: one SQLite database for every
// run, plus a JSON and a CSV export per run. Uses Node's built-in node:sqlite
// (Node 22.13 or newer), so nothing extra is installed on Windows or Linux.
// Never connects anywhere: files only.

import fs from "node:fs";
import path from "node:path";

/**
 * Every status a stored lead can have: the lookup outcomes (src/run-state.js)
 * plus "planned" (dry run: validated, URL built, nothing loaded) and
 * "rejected" (invalid input, never searched).
 */
export const RESULT_STATUSES = [
  "planned",
  "success",
  "not_found",
  "blocked",
  "failed",
  "not_attempted",
  "rejected",
];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  run_id      TEXT PRIMARY KEY,
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  mode        TEXT NOT NULL,
  leads_file  TEXT NOT NULL,
  summary     TEXT
);
CREATE TABLE IF NOT EXISTS results (
  run_id     TEXT NOT NULL REFERENCES runs(run_id),
  lead_id    TEXT,
  status     TEXT NOT NULL,
  search_url TEXT,
  candidates TEXT NOT NULL DEFAULT '[]',
  reason     TEXT,
  error      TEXT,
  ms         INTEGER NOT NULL DEFAULT 0,
  bytes      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (run_id, lead_id)
);
`;

async function sqlite() {
  try {
    return await import("node:sqlite");
  } catch {
    throw new Error(
      `node:sqlite is not available in Node ${process.version}. Use Node 22.13 or newer.`,
    );
  }
}

/** Opens (or creates) the SQLite database and returns a small writer. */
export async function openStore(dbPath) {
  const { DatabaseSync } = await sqlite();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA);
  // Databases created before the reason column existed get it added.
  const columns = db
    .prepare("PRAGMA table_info(results)")
    .all()
    .map((c) => c.name);
  if (!columns.includes("reason")) db.exec("ALTER TABLE results ADD COLUMN reason TEXT");
  const insertRun = db.prepare(
    "INSERT INTO runs (run_id, started_at, mode, leads_file) VALUES (?, ?, ?, ?)",
  );
  const finishRun = db.prepare("UPDATE runs SET finished_at = ?, summary = ? WHERE run_id = ?");
  const insertResult = db.prepare(
    `INSERT INTO results (run_id, lead_id, status, search_url, candidates, reason, error, ms, bytes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  return {
    startRun({ runId, startedAt, mode, leadsFile }) {
      insertRun.run(runId, startedAt, mode, leadsFile);
    },
    addResult(runId, r) {
      if (!RESULT_STATUSES.includes(r.status)) throw new Error(`Unknown status: ${r.status}`);
      insertResult.run(
        runId,
        r.leadId ?? null,
        r.status,
        r.searchUrl ?? null,
        JSON.stringify(r.candidates ?? []),
        r.reason ?? null,
        r.error ?? null,
        r.ms ?? 0,
        r.bytes ?? 0,
      );
    },
    finishRun(runId, finishedAt, summary) {
      finishRun.run(finishedAt, JSON.stringify(summary), runId);
    },
    results(runId) {
      return db
        .prepare("SELECT * FROM results WHERE run_id = ? ORDER BY rowid")
        .all(runId)
        .map((row) => ({ ...row }));
    },
    close() {
      db.close();
    },
  };
}

const CSV_COLUMNS = [
  "leadId",
  "status",
  "reason",
  "searchUrl",
  "candidates",
  "error",
  "ms",
  "bytes",
];

/** One CSV cell: quoted when needed; formula-like text is neutralised for spreadsheets. */
export function csvCell(value) {
  let s = value == null ? "" : typeof value === "string" ? value : JSON.stringify(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV text (header + one line per result), CRLF line ends for Excel. */
export function toCsv(results) {
  const lines = [CSV_COLUMNS.join(",")];
  for (const r of results) lines.push(CSV_COLUMNS.map((c) => csvCell(r[c])).join(","));
  return `${lines.join("\r\n")}\r\n`;
}

/** Writes results.json and results.csv into dir. Returns their paths. */
export function exportRun(dir, run, results) {
  fs.mkdirSync(dir, { recursive: true });
  const jsonPath = path.join(dir, "results.json");
  const csvPath = path.join(dir, "results.csv");
  fs.writeFileSync(jsonPath, `${JSON.stringify({ ...run, results }, null, 2)}\n`);
  fs.writeFileSync(csvPath, toCsv(results));
  return { jsonPath, csvPath };
}
