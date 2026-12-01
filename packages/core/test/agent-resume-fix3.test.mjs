// agent-resume P1 — fix round 3 (lane A re-review N1–N6). Red-first.
import { beforeEach, afterEach } from "node:test";
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { execFileSync } from "node:child_process";
import {
  setRoot, resetRoot, isDangerousCommand, sideEffectToolMatcher, cwdProjectIdentity, ingestHookEvent, readActionLog,
  holderAlive, classifyAction, recordsForHookEvent, computeOpenActions, reconcileOpenIntentsFromTranscript,
} from "agent-recall-core";

describe("N1: danger table unwraps wrappers and closes the gaps", () => {
  const DANGER = [
    "bash -c 'git push origin main'", `sh -c "npm publish"`, "zsh -c 'rm -rf src'", "timeout 60 git push", "nice -n 10 git push",
    "ls | xargs rm -rf", "find . -name x -exec rm -rf {} \;", "ssh prod 'rm -rf /var/www/app'", "echo 'DROP TABLE users;' | psql",
    "bash deploy.sh", "sh ./scripts/deploy.sh", "source ./deploy.sh",
    "rm -rf node_modules/../src", "rm -rf /tmp/../x", "rm -rf dist/../..",
    "git -C repo push", "git -C ../x push origin main", "pnpm -r publish", "cargo publish", "twine upload dist/*", "docker push img:1",
    "gem push x.gem", "kubectl apply -f k.yaml", "ansible-playbook site.yml", "aws deploy create-deployment --application-name a",
  ];
  const SAFE = ["cat deploy.log", "rm -rf node_modules", "rm -rf dist build .next", "rm -rf /tmp/ar-x", "rm -f a.txt", "npm install --force", "git fetch --force",
    `grep -r "DROP TABLE" migrations`, "git status", "ls deploy/", "echo deploy", "tail -f deploy.log", "npm test", "git commit -m 'deploy fix'",
    "bash -c 'npm test'", "timeout 60 make build", "find . -name '*.log' -exec cat {} \;", "kubectl get pods"];
  for (const c of DANGER) it(`danger: ${c}`, () => assert.equal(isDangerousCommand(c), true));
  for (const c of SAFE) it(`safe: ${c}`, () => assert.equal(isDangerousCommand(c), false));
});

describe("N2: MCP read-verb exclusion fails closed", () => {
  const re = new RegExp(sideEffectToolMatcher());
  const WRITE = ["delete_list", "update_status", "set_status", "create_view", "reset_count", "mark_read", "send_info", "search_replace",
    "find_and_replace", "fetch_and_store", "get_or_create_issue", "notion-fetch",
    "query"]; // lane G input-aware MCP: `query` can carry SQL (INSERT…) → the PreToolUse hook must fire; effect-key reads the input
  for (const t of WRITE) it(`side effect: mcp__x__${t}`, () => assert.ok(re.test(`mcp__x__${t}`)));
  for (const t of ["SendMessage", "CronCreate", "CronDelete", "EnterWorktree", "ExitWorktree", "Workflow"]) it(`side effect: ${t}`, () => assert.ok(re.test(t)));
  for (const t of ["list_issues", "get_file", "search", "recall", "read_page", "get_issue_comments"]) it(`read-only: mcp__x__${t}`, () => assert.ok(!re.test(`mcp__x__${t}`)));
});

describe("N3: a worktree maps to its main repo even under a dot-dir", () => {
  let home, oldHome;
  beforeEach(() => { oldHome = process.env.HOME; home = fs.mkdtempSync(path.join(os.tmpdir(), "ar-fix3-home-")); process.env.HOME = home; });
  afterEach(() => { process.env.HOME = oldHome; fs.rmSync(home, { recursive: true, force: true }); });
  it("<home>/w/repo-n3/.claude/worktrees/lane → repo-n3 (mint)", () => {
    const repo = path.join(home, "w", "repo-n3");
    fs.mkdirSync(repo, { recursive: true });
    const g = (...a) => execFileSync("git", ["-C", repo, "-c", "user.email=t@example.test", "-c", "user.name=t", ...a], { stdio: "ignore" });
    g("init", "-q"); g("commit", "-q", "--allow-empty", "-m", "init");
    const wt = path.join(repo, ".claude", "worktrees", "lane");
    g("worktree", "add", "-q", wt);
    assert.deepEqual(cwdProjectIdentity(wt), { name: "repo-n3", mint: true });
  });
});

describe("N4: no hash key → in_sha 'no-key' (never a plain hash)", () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-fix3-")); setRoot(root); });
  afterEach(() => { resetRoot(); fs.rmSync(root, { recursive: true, force: true }); });
  it("an unusable .action-key yields in_sha no-key", () => {
    fs.mkdirSync(path.join(root, ".action-key")); // a directory where the key file should be
    ingestHookEvent({ session_id: "n4sid", hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t", tool_input: { command: "make" } }, { noHostLookup: true });
    assert.equal(readActionLog("n4sid").records[0].in_sha, "no-key");
  });
});

describe("N6: Linux same boot_id = same machine → ESRCH is dead at once, whatever the hostname", () => {
  it("hostname differs, boot_id prefix matches, pid gone → dead (row 1), not the 30-min TTL", () => {
    const deps = { platform: "linux", hostname: () => "renamed", now: () => Date.parse("2026-11-30T12:00:00Z"),
      kill0: () => { throw Object.assign(new Error("ESRCH"), { code: "ESRCH" }); },
      readFile: (p) => (p.endsWith("boot_id") ? "bootA\n" : ""), readlink: () => "", ps: () => "" };
    const v = holderAlive({ host_session_id: "s", hostname: "old", host_pid: 4321, host_pid_start: "bootA:99", heartbeat: "2026-11-30T11:59:00Z" }, false, deps);
    assert.deepEqual([v.alive, v.row], [false, 1]);
  });
});

describe("MED-6 + 修订 #26 (ADV-G2-redesign rows 1, 2, 13)", () => {
  for (const srv of ["agent-recall", "agent-recall-hosted"]) {
    for (const tool of ["recall", "check", "session_start", "session_end", "remember"]) {
      it(`class: mcp__${srv}__${tool} → lifecycle`, () => assert.equal(classifyAction(`mcp__${srv}__${tool}`, {}).cls, "lifecycle"));
    }
  }
  it("class: mcp__agent-recall__session_start({release:true}) → lifecycle, no intent", () => {
    assert.equal(classifyAction("mcp__agent-recall__session_start", { release: true }).cls, "lifecycle");
    assert.deepEqual(recordsForHookEvent({ session_id: "s", hook_event_name: "PreToolUse", tool_name: "mcp__agent-recall__session_start", tool_use_id: "t", tool_input: { release: true } }), []);
  });
  it("class: mcp__agent-recall-hosted__check → lifecycle", () => assert.equal(classifyAction("mcp__agent-recall-hosted__check", {}).cls, "lifecycle"));
  for (const t of ["mcp__x__session_startish", "mcp__x__session_start", "mcp__github__check_run_create", "mcp__other__remember_card", "mcp__x__recall_and_delete"]) {
    it(`still external: ${t}`, () => assert.equal(classifyAction(t, {}).cls, "external"));
  }
  for (const c of ["git fetch origin", "git -C x pull --rebase", "git pull", "git fetch --all --prune"]) {
    it(`class: ${c} → external_read`, () => { const r = classifyAction("Bash", { command: c }); assert.equal(r.cls, "external"); assert.equal(r.externalRead, true); });
  }
  it("git push stays a write (not external_read)", () => assert.equal(classifyAction("Bash", { command: "git -C x push" }).externalRead, false));
});

describe("denied calls without PostToolBatch (lane G finding / ADV row 13)", () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-fix3-deny-")); setRoot(root); });
  afterEach(() => { resetRoot(); fs.rmSync(root, { recursive: true, force: true }); });
  const pre = { session_id: "deny-sid", hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "toolu_deny", tool_input: { command: "git push origin main" } };
  const rec = (ev, extra) => ({ v: 1, ts: "2026-11-30T10:00:00Z", pid: 1, ev, ...extra });
  it("open-actions: G2-denied call not open (guard record with decision deny closes it)", () => {
    const intent = rec("intent", { tool: "Bash", cls: "external", tool_use_id: "toolu_deny", in_sha: "a" });
    assert.equal(computeOpenActions([intent, rec("guard", { tool_use_id: "toolu_deny", reason: "G2:deny", x: { rule: "G2", decision: "deny" } })]).length, 0);
    assert.equal(computeOpenActions([intent, rec("guard", { tool_use_id: "toolu_deny", reason: "G2:ask", x: { rule: "G2", decision: "ask" } })]).length, 1, "ask may be approved → stays open");
    assert.equal(computeOpenActions([intent, rec("guard", { tool_use_id: "toolu_deny", x: { rule: "G3", decision: "context" } })]).length, 1);
  });
  it("a denial by anyone else: the transcript's tool_result closes the intent at reconcile time", () => {
    ingestHookEvent(pre, { noHostLookup: true });
    const tp = path.join(root, "t.jsonl");
    fs.writeFileSync(tp, [
      JSON.stringify({ type: "assistant", message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_deny", name: "Bash", input: {} }] } }),
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_deny", is_error: true, content: "Permission to use Bash has been denied." }] } }),
    ].join("\n") + "\n");
    assert.equal(reconcileOpenIntentsFromTranscript("deny-sid", tp), 1);
    const recs = readActionLog("deny-sid").records;
    assert.equal(computeOpenActions(recs).length, 0);
    const r = recs.find((x) => x.ev === "denied" && x.tool_use_id === "toolu_deny"); // R3-1: a distinct record, never `result`
    assert.equal(r.x.source, "transcript");
    assert.equal(reconcileOpenIntentsFromTranscript("deny-sid", tp), 0, "idempotent");
  });
  it("an intent with NO tool_result in the transcript stays open (killed mid-tool is not hidden)", () => {
    ingestHookEvent(pre, { noHostLookup: true });
    const tp = path.join(root, "t.jsonl");
    fs.writeFileSync(tp, JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_deny", name: "Bash", input: {} }] } }) + "\n");
    assert.equal(reconcileOpenIntentsFromTranscript("deny-sid", tp), 0);
    assert.equal(computeOpenActions(readActionLog("deny-sid").records).length, 1);
  });
});

