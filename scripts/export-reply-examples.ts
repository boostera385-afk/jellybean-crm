/**
 * Export the fixes a CS lead approved in "Teach the AI" as evaluation cases.
 *
 *   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
 *     bun run scripts/export-reply-examples.ts <out-dir> [--fine-tune]
 *
 * Writes, in <out-dir>:
 *   tune.json   cases from about 4 in 5 leads: what the AI may learn from;
 *   test.json   cases from the other leads, held out, for judging a change;
 *   fine-tune.jsonl (with --fine-tune) every approved fix in OpenAI's chat
 *               fine-tuning format. Nothing is uploaded and no job is started:
 *               fine-tuning is a paid, separate decision for later.
 *
 * Each case carries the questions CS settled on (`expectedKeys`) and hides its
 * own fix from the review step (`holdOut`). Replay a set with:
 *   OPENAI_API_KEY=... bun run scripts/smoke-compose-live.ts <out-dir>/test.json
 *
 * Read-only. Names are masked and phone numbers and emails replaced, but the
 * posts can still identify a customer: keep the output out of git and share
 * it only with people allowed to see CS leads.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  isHeldOut,
  toEvalCase,
  toFineTuneLine,
  type ApprovedExport,
} from "../supabase/functions/_shared/cs-compose-eval.ts";
import { CS_REVIEW_PROMPT } from "../supabase/functions/_shared/cs-compose-review.ts";

const [outDir, ...flags] = process.argv.slice(2);
if (!outDir)
  throw new Error("usage: bun run scripts/export-reply-examples.ts <out-dir> [--fine-tune]");
const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) throw new Error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY");

const res = await fetch(`${url}/rest/v1/rpc/cs_approved_reply_examples`, {
  method: "POST",
  headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
  body: JSON.stringify({ p_limit: 500 }),
});
if (!res.ok) throw new Error(`Could not read approved fixes (${res.status})`);
const rows = (await res.json()) as ApprovedExport[];

const tune = rows.filter((row) => !isHeldOut(row.lead_id)).map(toEvalCase);
const test = rows.filter((row) => isHeldOut(row.lead_id)).map(toEvalCase);
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "tune.json"), JSON.stringify(tune, null, 2));
writeFileSync(join(outDir, "test.json"), JSON.stringify(test, null, 2));
if (flags.includes("--fine-tune"))
  writeFileSync(
    join(outDir, "fine-tune.jsonl"),
    rows.map((row) => toFineTuneLine(row, CS_REVIEW_PROMPT)).join("\n") + "\n",
  );
console.log(
  `${rows.length} approved fixes: ${tune.length} tuning cases, ${test.length} held-out test cases` +
    (rows.length < 300
      ? ". Fine-tuning needs a few hundred; keep teaching from examples for now."
      : "."),
);
