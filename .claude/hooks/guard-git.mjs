// PreToolUse guard for git in this repo (see CLAUDE.md §2).
// Blocks: co-author / AI attribution in commits, commits under the wrong
// author email, and pushes straight to main/master.
// Exit code 2 blocks the tool call and shows the message to Claude.
import { execSync } from "node:child_process";

const REQUIRED_EMAIL = "kaash0542@gmail.com";

let raw = "";
for await (const chunk of process.stdin) raw += chunk;

let cmd = "";
let cwd = process.cwd();
try {
  const input = JSON.parse(raw);
  cmd = String(input?.tool_input?.command ?? "");
  if (input?.cwd) cwd = input.cwd;
} catch {
  process.exit(0);
}

function block(msg) {
  process.stderr.write(`Blocked by .claude/hooks/guard-git.mjs: ${msg}\n`);
  process.exit(2);
}

if (/\bgit\b[^|;&]*\bcommit\b/.test(cmd)) {
  if (/co-authored-by/i.test(cmd) || /noreply@anthropic\.com/i.test(cmd)) {
    block(
      "no Co-Authored-By or AI attribution lines in commits. Credit goes to kaash0542@gmail.com only.",
    );
  }
  if (/generated with \[?claude code/i.test(cmd)) {
    block("no 'Generated with Claude Code' line in commit messages.");
  }
  let email = "";
  try {
    email = execSync("git config user.email", { cwd, encoding: "utf8" }).trim();
  } catch {
    // Not a repo or no email set: fall through to the check below.
  }
  if (email.toLowerCase() !== REQUIRED_EMAIL && !/--author/.test(cmd)) {
    block(
      `git user.email is "${email || "(unset)"}". Run: git config user.name "M.Kashif" && git config user.email "${REQUIRED_EMAIL}"`,
    );
  }
}

if (
  /\bgh\s+pr\s+(create|edit)\b/.test(cmd) &&
  /generated with \[?claude code|co-authored-by/i.test(cmd)
) {
  block("no AI attribution in PR descriptions.");
}

if (/\bgit\b[^|;&]*\bpush\b/.test(cmd)) {
  // Explicit main/master target, e.g. `git push origin main` or `HEAD:main`.
  if (/(\s|:)(main|master)(\s|$)/.test(cmd)) {
    block(
      "never push straight to main. Push a branch and open a PR (CLAUDE.md §1, step 4), unless the user explicitly asked to push to main.",
    );
  }
  // Bare `git push` while on main.
  try {
    const branch = execSync("git rev-parse --abbrev-ref HEAD", { cwd, encoding: "utf8" }).trim();
    if ((branch === "main" || branch === "master") && !/\s(origin|upstream)\s+\S+/.test(cmd)) {
      block("you are on main. Create a feature branch first.");
    }
  } catch {
    // ignore
  }
}

process.exit(0);
