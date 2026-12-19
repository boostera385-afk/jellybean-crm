// Static guard: the enricher's code has no way to reach the CRM. It must not
// import a Supabase client or call a Supabase / Edge Function URL, and the
// local dev runner must not load network or browser code at all.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function codeFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!["node_modules", "out", "storage"].includes(entry.name)) out.push(...codeFiles(rel));
    } else if (/\.(c|m)?js$/.test(entry.name) && !/\.check\.js$/.test(entry.name)) {
      out.push(rel);
    }
  }
  return out;
}

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("no code imports a Supabase client or calls the CRM", () => {
  const files = [...codeFiles("src"), ...codeFiles("dev")];
  assert.ok(files.length >= 5, "expected to scan the source files");
  for (const rel of files) {
    const text = read(rel);
    assert.doesNotMatch(text, /@supabase\//, `${rel} imports a Supabase package`);
    assert.doesNotMatch(text, /supabase\.(co|in)\b/i, `${rel} has a Supabase URL`);
    assert.doesNotMatch(text, /functions\/v1/, `${rel} calls an Edge Function`);
  }
});

test("the dev runner and its helpers load no network or browser code", () => {
  const files = [...codeFiles("dev"), "src/config.js", "src/leads.js", "src/search.js"];
  for (const rel of files) {
    const text = read(rel);
    assert.doesNotMatch(
      text,
      /from\s+["'](node:)?(http|https|net|tls|dgram)["']/,
      `${rel} imports a network module`,
    );
    assert.doesNotMatch(
      text,
      /from\s+["'](apify|crawlee|playwright)["']/,
      `${rel} imports crawler code`,
    );
    assert.doesNotMatch(text, /\bfetch\s*\(/, `${rel} calls fetch`);
  }
});

test("package.json has no Supabase dependency", () => {
  const pkg = JSON.parse(read("package.json"));
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  assert.ok(!Object.keys(deps).some((d) => d.includes("supabase")));
});
