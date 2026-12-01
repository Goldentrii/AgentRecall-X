// agent-resume P1 — fix round 2 (latency decision): danger-pattern table + side-effect hook matcher. Red-first.
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import { isDangerousCommand, sideEffectToolMatcher } from "agent-recall-core";

describe("danger table (narrowed PRETOOL_DANGER_RE) — both directions", () => {
  const DANGER = ["npm publish", "pnpm publish --access public", "yarn npm publish", "git push origin main", "git push --force", "cd app && git push",
    "rm -rf /", "rm -rf ~", "rm -rf $HOME", "rm -rf src", "sudo rm -fr /var/lib/x", "rm -r -f ./*", "rm --recursive --force docs",
    `psql -c "DROP TABLE users"`, "mysql -e 'drop database prod'", `sqlite3 a.db "TRUNCATE TABLE t"`,
    "./deploy.sh prod", "scripts/release-prod.sh", "make deploy", "vercel deploy --prod", "vercel --prod", "firebase deploy", "gcloud app deploy", "fly deploy"];
  const SAFE = ["cat deploy.log", "rm -rf node_modules", "rm -rf dist build .next", "rm -rf /tmp/ar-x", "rm -f a.txt", "npm install --force", "git fetch --force",
    `grep -r "DROP TABLE" migrations`, "git status", "ls deploy/", "echo deploy", "tail -f deploy.log", "npm test", "git commit -m 'deploy fix'"];
  for (const c of DANGER) it(`danger: ${c}`, () => assert.equal(isDangerousCommand(c), true));
  for (const c of SAFE) it(`safe: ${c}`, () => assert.equal(isDangerousCommand(c), false));
});

describe("side-effect PreToolUse matcher (read-only MCP tools excluded)", () => {
  const re = new RegExp(sideEffectToolMatcher());
  for (const t of ["Bash", "Write", "Edit", "MultiEdit", "NotebookEdit", "Task", "Agent", "TaskStop", "WebFetch", "mcp__github__create_issue", "mcp__agent-recall__session_end", "mcp__x__send_message"]) {
    it(`matches ${t}`, () => assert.ok(re.test(t)));
  }
  for (const t of ["Read", "Grep", "Glob", "LS", "WebSearch", "TodoWrite", "mcp__agent-recall__recall", "mcp__github__list_issues", "mcp__x__get_file", "mcp__x__search", "BashOutput"]) {
    it(`does not match ${t}`, () => assert.ok(!re.test(t)));
  }
});
