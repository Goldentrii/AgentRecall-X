// agent-resume P1-12 + SPEC §2.6 修订 #26 (ADV-G2-redesign fix items 5–11, 14) — PreToolUse redo guard on a real temp store.
// G2/G3/G4 compare the effect key `ek` against the PREDECESSOR set (own records before the resume boundary, task
// lineage, other not-provably-alive sids of the same repo within 7 d); the current session's own repeats are never
// blocked. Test names follow the advisor's fix list verbatim.
import { beforeEach, afterEach } from "node:test";
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { execFileSync } from "node:child_process";
import {
  setRoot, resetRoot, ingestHookEvent, updateActionMeta, readActionLog, readActionMeta, appendActionRecord,
  runRedoGuard, isIdempotentCommand, GUARD_RULES, parseLstart, readProcessTable, effectKey, actionHashKey, computeOpenActions,
  NORMAL_END_REASONS, NOT_RESUMABLE_END_REASONS, CONDITIONAL_END_REASONS, readLineageAt, actedIntents, hasActed,
  claimLease, ensureTaskRecord, holderForSid, writeClaimNonce, bindClaimFromHook, readTaskRecord,
} from "agent-recall-core";

let root, cwd;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-guard-"));
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ar-guard-wd-"));
  setRoot(root);
});
afterEach(() => { resetRoot(); fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(cwd, { recursive: true, force: true }); });

const T0 = Date.now();
const DEAD_PID = 4_000_001;
const errno = (code) => Object.assign(new Error(code), { code });
/** Liveness: DEAD_PID is gone (ESRCH); every other pid exists with a stable start time. */
function liveness(over = {}) {
  return {
    platform: "linux", hostname: () => os.hostname(), now: () => Date.now(),
    kill0: (pid) => { if (pid === DEAD_PID) throw errno("ESRCH"); },
    readFile: (p) => (p.endsWith("boot_id") ? "boot-A\n" : "77 (claude) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 5555 0 0"),
    readlink: () => "/usr/bin/claude", ps: () => "", ...over,
  };
}
const LIVE_PID = 4_000_002;
const deps = (over = {}) => ({ liveness: liveness(), procs: () => [], lease: () => null, lineage: () => [], hostPid: () => null, unattended: false, ...over });

let n = 0;
const ids = () => `toolu_${++n}`;
function pre(sid, tool, input, id = ids(), dir = cwd) {
  const p = { session_id: sid, hook_event_name: "PreToolUse", cwd: dir, tool_name: tool, tool_input: input, tool_use_id: id };
  // intents come from `ar-hook` only (seam review 1 HIGH): the entry marks the meta (ar_hook evidence)
  return { p, ing: ingestHookEvent(p, { event: "PreToolUse", noHostLookup: true, entry: "ar-hook" }) };
}
/** An intent written WITHOUT ar-hook (an earlier build's legacy full-CLI entry; no PostToolUse ever closes it). */
function preLegacy(sid, tool, input, id = ids(), dir = cwd) {
  const p = { session_id: sid, hook_event_name: "PreToolUse", cwd: dir, tool_name: tool, tool_input: input, tool_use_id: id };
  return { p, ing: ingestHookEvent(p, { event: "PreToolUse", noHostLookup: true }) };
}
function post(sid, tool, input, id, resp = { stdout: "ok", exit_code: 0 }, dir = cwd) {
  ingestHookEvent({ session_id: sid, hook_event_name: "PostToolUse", cwd: dir, tool_name: tool, tool_input: input, tool_use_id: id, tool_response: resp }, { noHostLookup: true });
}
function fail(sid, tool, input, id, error) {
  ingestHookEvent({ session_id: sid, hook_event_name: "PostToolUseFailure", cwd, tool_name: tool, tool_input: input, tool_use_id: id, error }, { noHostLookup: true });
}
function batch(sid, tool, input, id, resp = "ok") {
  ingestHookEvent({ session_id: sid, hook_event_name: "PostToolBatch", cwd, tool_calls: [{ tool_name: tool, tool_input: input, tool_use_id: id, tool_response: resp }] }, { noHostLookup: true });
}
const lifecycle = (sid, ev, extra = {}, dir = cwd) => ingestHookEvent({ session_id: sid, hook_event_name: ev, cwd: dir, ...extra }, { noHostLookup: true });
/** A full successful call: PreToolUse (+ guard) then PostToolUse. */
function call(sid, tool, input, d = deps(), resp, dir = cwd) {
  const { p, ing } = pre(sid, tool, input, ids(), dir);
  const g = runRedoGuard(p, ing, d);
  if (g.decision !== "deny" && g.decision !== "ask") { post(sid, tool, input, p.tool_use_id, resp, dir); batch(sid, tool, input, p.tool_use_id); }
  return g;
}
function guardOnly(sid, tool, input, d = deps(), dir = cwd) {
  const { p, ing } = pre(sid, tool, input, ids(), dir);
  return runRedoGuard(p, ing, d);
}
/** A completed verification: PreToolUse + PostToolUse + PostToolBatch. */
function verify(sid, tool, input, withBatch = true) {
  const { p } = pre(sid, tool, input);
  post(sid, tool, input, p.tool_use_id);
  if (withBatch) batch(sid, tool, input, p.tool_use_id);
}
/** A git repo with one commit and a linked worktree; metas enriched through SessionStart. */
function repoWithWorktree() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ar-guard-repo-"));
  const g = (...a) => execFileSync("git", ["-c", "user.email=t@example.test", "-c", "user.name=t", ...a], { cwd: repo, stdio: "ignore" });
  g("init", "-q"); fs.writeFileSync(path.join(repo, "f"), "x"); g("add", "f"); g("commit", "-qm", "c");
  const wt = path.join(repo, ".claude", "worktrees", "b");
  g("worktree", "add", "-q", wt);
  return { repo, wt, cleanup: () => fs.rmSync(repo, { recursive: true, force: true }) };
}
const setPid = (sid, pid) => updateActionMeta(sid, (m) => ({ ...m, host_pid: pid, host_pid_start: "boot-A:5555" }));
const guards = (sid) => readActionLog(sid).records.filter((r) => r.ev === "guard");

const POST = { command: "curl -sS -X POST https://deploy.example.test/api/release -d 'v=1'" };
const GET = { command: "curl -sS https://deploy.example.test/api/status" };
const GET_OTHER = { command: "curl -sS https://other.example.test/api/status" };
const decisionOf = (g) => g.output?.hookSpecificOutput?.permissionDecision ?? null;
const contextOf = (g) => g.output?.hookSpecificOutput?.additionalContext ?? "";

describe("rule table", () => {
  it("has exactly G1-G5, each a row with a decision", () => {
    assert.deepEqual(GUARD_RULES.map((r) => r.rule), ["G5", "G1", "G2", "G4", "G3"]);
    for (const r of GUARD_RULES) assert.match(r.decision, /^(deny|block|context|lease)$/);
  });
});

describe("G1 already applied (file_write)", () => {
  it("+ the same Write whose effect is present in the file → deny", () => {
    const f = path.join(cwd, "out.txt");
    const input = { file_path: f, content: "hello" };
    const { p, ing } = pre("A", "Write", input);
    fs.writeFileSync(f, "hello");
    post("A", "Write", input, p.tool_use_id);
    assert.equal(runRedoGuard(p, ing, deps()).decision, null, "the first call itself is never stopped");
    const g = guardOnly("B", "Write", input);
    assert.equal(g.decision, "deny");
    assert.equal(g.hits[0].rule, "G1");
    assert.match(g.output.hookSpecificOutput.permissionDecisionReason, /already applied .* do not redo/);
    assert.equal(g.output.hookSpecificOutput.permissionDecision, "deny");
  });
  it("- the file changed since (hash differs) → allowed", () => {
    const f = path.join(cwd, "out.txt");
    const input = { file_path: f, content: "hello" };
    const { p } = pre("A", "Write", input);
    fs.writeFileSync(f, "hello");
    post("A", "Write", input, p.tool_use_id);
    fs.writeFileSync(f, "someone else");
    assert.equal(guardOnly("B", "Write", input).decision, null);
  });
  it("- a secret path has no hash → never G1", () => {
    const f = path.join(cwd, ".env");
    const input = { file_path: f, content: "A=1" };
    const { p } = pre("A", "Write", input);
    fs.writeFileSync(f, "A=1");
    post("A", "Write", input, p.tool_use_id);
    assert.equal(guardOnly("B", "Write", input).decision, null);
  });
});

describe("item 5 — predecessor set (G2 scope)", () => {
  it("G2: same-session repeat → no decision", () => {
    call("A", "Bash", POST);
    const g = guardOnly("A", "Bash", POST);
    assert.equal(g.decision, null);
    assert.equal(g.output, null);
  });
  it("G2: git push twice same session → no decision", () => {
    call("A", "Bash", { command: "git push origin main" });
    assert.equal(guardOnly("A", "Bash", { command: "git push origin main" }).output, null);
  });
  it("G2: --resume same sid, success before session_start(resume) → ask/deny", () => {
    call("A", "Bash", POST);
    lifecycle("A", "SessionStart", { source: "resume" });
    assert.equal(guardOnly("A", "Bash", POST).decision, "ask");
    assert.equal(guardOnly("A", "Bash", POST, deps({ unattended: true })).decision, "deny");
  });
  it("G2: /clear successor → ask/deny", () => {
    call("A", "Bash", POST);
    setPid("A", LIVE_PID); // /clear keeps the process alive …
    lifecycle("A", "SessionEnd", { reason: "clear" }); // … but the old sid ended
    assert.equal(guardOnly("B", "Bash", POST).decision, "ask");
  });
  it("G2: other worktree same repo → ask/deny", () => {
    const r = repoWithWorktree();
    try {
      lifecycle("A", "SessionStart", { source: "startup" }, r.repo);
      call("A", "Bash", POST, deps(), undefined, r.repo);
      lifecycle("B", "SessionStart", { source: "startup" }, r.wt);
      assert.equal(guardOnly("B", "Bash", POST, deps(), r.wt).decision, "ask");
    } finally { r.cleanup(); }
  });
  it("G2: other worktree same repo, with a `git` that hangs (loaded machine) → still ask: repo identity comes from the filesystem", () => {
    const r = repoWithWorktree();
    const stub = fs.mkdtempSync(path.join(os.tmpdir(), "ar-slow-git-"));
    fs.writeFileSync(path.join(stub, "git"), "#!/bin/sh\nsleep 2\nexit 1\n", { mode: 0o755 });
    const prevPath = process.env.PATH;
    process.env.PATH = `${stub}${path.delimiter}${prevPath}`;
    try {
      lifecycle("A", "SessionStart", { source: "startup" }, r.repo);
      call("A", "Bash", POST, deps(), undefined, r.repo);
      lifecycle("B", "SessionStart", { source: "startup" }, r.wt);
      const t0 = Date.now();
      assert.equal(guardOnly("B", "Bash", POST, deps(), r.wt).decision, "ask");
      assert.ok(Date.now() - t0 < 1500, "no git spawn on the hot path");
    } finally { process.env.PATH = prevPath; fs.rmSync(stub, { recursive: true, force: true }); r.cleanup(); }
  });
  it("G2: provably-alive sibling → context only", () => {
    call("A", "Bash", POST);
    setPid("A", LIVE_PID);
    const g = guardOnly("B", "Bash", POST);
    assert.equal(g.decision, null);
    assert.equal(decisionOf(g), null);
    assert.match(contextOf(g), /G2.*live session/);
  });
  it("G2: killed predecessor without host_pid, 10 min ago → counts", () => {
    call("A", "Bash", POST); // host_pid null (uncertain liveness) → predecessor for the guard
    assert.equal(guardOnly("B", "Bash", POST, deps({ now: () => Date.now() + 10 * 60e3 })).decision, "ask");
  });
  it("G2: stolen-from live holder → counts", () => {
    call("A", "Bash", POST);
    setPid("A", LIVE_PID); // provably alive …
    assert.equal(guardOnly("B", "Bash", POST, deps({ lineage: () => ["A"] })).decision, "ask"); // … but in the task lineage
  });
  it("G2: heuristic prior 8 d → none; lineage prior 20 d → counts", () => {
    call("A", "Bash", POST);
    const d8 = () => Date.now() + 8 * 86400e3, d20 = () => Date.now() + 20 * 86400e3;
    assert.equal(guardOnly("B", "Bash", POST, deps({ now: d8 })).output, null);
    assert.equal(guardOnly("C", "Bash", POST, deps({ now: d20, lineage: () => ["A"] })).decision, "ask");
  });
  it("G2: post-compaction repeat → context only", () => {
    call("A", "Bash", POST);
    lifecycle("A", "PreCompact", { trigger: "auto" });
    const g = guardOnly("A", "Bash", POST);
    assert.equal(g.decision, null);
    assert.match(contextOf(g), /G2.*before (the )?compaction/);
  });
});

describe("item 6 — G2 on ek and row strength", () => {
  it("G2: wrapper-varied POST by predecessor → block", () => {
    call("A", "Bash", { command: "curl -sS -X POST https://deploy.example.test/api/release -d 'v=1'", description: "deploy" });
    const g = guardOnly("B", "Bash", { command: "cd repo && env X=1 bash -c \"curl -XPOST -d v=1 -sS 'https://deploy.example.test/api/release'\"", description: "retry" });
    assert.equal(g.decision, "ask");
    assert.equal(g.hits[0].rule, "G2");
  });
  it("G2: predecessor push same ref+sha → context, no ask", () => {
    call("A", "Bash", { command: "git push origin main" });
    const g = guardOnly("B", "Bash", { command: "git push origin main" });
    assert.equal(g.decision, null);
    assert.equal(decisionOf(g), null);
    assert.match(contextOf(g), /G2/);
  });
  it("G2: ssh vm npm test rerun → no decision", () => {
    call("A", "Bash", { command: "ssh vm 'cd r && npm test'" });
    assert.equal(guardOnly("B", "Bash", { command: "ssh vm 'cd r && npm test'" }).output, null);
  });
  it("G2: repeated lifecycle release → no decision", () => {
    const t = "mcp__agent-recall__session_start", inp = { mode: "resume", release: true };
    call("A", t, inp);
    const g = guardOnly("B", t, inp);
    assert.equal(g.output, null);
    assert.equal(guardOnly("B", t, inp, deps({ lease: () => ({ task_id: "t_20261130_abcdef", holder_host: "claude-code", holder_sid: "OTHER" }) })).output, null, "G5 ignores lifecycle");
  });
  it("G2: external_read repeated never triggers G2; a failed prior is not a prior", () => {
    call("A", "Bash", GET);
    assert.equal(guardOnly("B", "Bash", GET).output, null);
    const { p } = pre("C", "Bash", { command: "curl -X POST https://deploy.example.test/api/other" });
    fail("C", "Bash", { command: "curl -X POST https://deploy.example.test/api/other" }, p.tool_use_id, "Exit code 22\ncurl: (22) 500");
    assert.equal(guardOnly("D", "Bash", { command: "curl -X POST https://deploy.example.test/api/other" }).output, null);
  });
  it("every G2 decision writes a guard record carrying ek", () => {
    call("A", "Bash", POST);
    guardOnly("B", "Bash", POST);
    const g = guards("B");
    assert.equal(g.length, 1);
    assert.deepEqual([g[0].x.rule, g[0].x.decision], ["G2", "ask"]);
    assert.match(g[0].ek, /^curl-write:/);
  });
});

describe("item 7 — verify (P5)", () => {
  const blockB = () => { call("A", "Bash", POST); assert.equal(guardOnly("B", "Bash", POST).decision, "ask"); };
  it("verify: mcp__agent-recall__check after block → still blocked", () => {
    blockB();
    verify("B", "mcp__agent-recall__check", { action: "deploy" });
    assert.equal(guardOnly("B", "Bash", POST).decision, "ask");
  });
  it("verify: GET other host → still blocked", () => {
    blockB();
    verify("B", "Bash", GET_OTHER);
    assert.equal(guardOnly("B", "Bash", POST).decision, "ask");
  });
  it("verify: GET same origin, batch closed → override", () => {
    blockB();
    verify("B", "Bash", GET);
    const g = guardOnly("B", "Bash", POST);
    assert.equal(g.decision, null);
    const ov = guards("B").filter((r) => r.x?.override);
    assert.equal(ov.length, 1);
    assert.ok(ov[0].x.verify_ts && ov[0].x.verify_id);
  });
  it("verify: verify+retry in one message (no batch yet) → blocked", () => {
    blockB();
    verify("B", "Bash", GET, false);
    assert.equal(guardOnly("B", "Bash", POST).decision, "ask");
  });
  it("verify: overridden retry fails → next retry needs new verify", () => {
    blockB();
    verify("B", "Bash", GET);
    const { p, ing } = pre("B", "Bash", POST);
    assert.equal(runRedoGuard(p, ing, deps()).decision, null, "override");
    fail("B", "Bash", POST, p.tool_use_id, "Exit code 7\ncurl: (7) refused");
    assert.equal(guardOnly("B", "Bash", POST).decision, "ask", "the verify was consumed");
    verify("B", "Bash", GET);
    assert.equal(guardOnly("B", "Bash", POST).decision, null, "new verify → override");
  });
  it("verify: pre-resume override does not carry over", () => {
    blockB();
    verify("B", "Bash", GET);
    lifecycle("B", "SessionStart", { source: "resume" });
    assert.equal(guardOnly("B", "Bash", POST).decision, "ask");
  });
  it("verify: MCP read of the same server counts (result only, no intent)", () => {
    // server name without a write-verb token: lane A's matcher reads write verbs anywhere in the name (fail closed)
    call("A", "mcp__relsvc__create_release", { v: 1 });
    assert.equal(guardOnly("B", "mcp__relsvc__create_release", { v: 1 }).decision, "ask");
    const id = ids();
    post("B", "mcp__relsvc__get_release", { v: 1 }, id);
    batch("B", "mcp__relsvc__get_release", { v: 1 }, id);
    assert.equal(guardOnly("B", "mcp__relsvc__create_release", { v: 1 }).decision, null);
  });
});

describe("item 8 — G4 orphan", () => {
  const MIG = { command: "./migrate.sh" };
  function deadOpen(cmd = MIG) {
    const { p } = pre("A", "Bash", cmd);
    setPid("A", DEAD_PID);
    return Date.parse(readActionLog("A").records.find((r) => r.tool_use_id === p.tool_use_id).ts);
  }
  const proc = (over) => ({ pid: 4242, ppid: 1, start: null, args: "/bin/bash ./migrate.sh", ...over });
  it("G4: ./migrate.sh orphan ppid 1 → deny", () => {
    deadOpen();
    const g = guardOnly("B", "Bash", MIG, deps({ procs: () => [proc({})] }));
    assert.equal(g.decision, "deny");
    assert.equal(g.hits[0].rule, "G4");
    assert.match(g.output.hookSpecificOutput.permissionDecisionReason, /orphan .* still running \(pid 4242\)/);
  });
  it("G4: cd r && ./migrate.sh matches orphan", () => {
    deadOpen();
    assert.equal(guardOnly("B", "Bash", { command: "cd r && ./migrate.sh" }, deps({ procs: () => [proc({})] })).decision, "deny");
  });
  it("G4: ppid-1 daemon started before intent → allow", () => {
    const t = deadOpen();
    const g = guardOnly("B", "Bash", MIG, deps({ procs: () => [proc({ start: t - 60_000 })] }));
    assert.equal(g.decision, null);
    assert.deepEqual(g.hits.map((h) => h.rule), ["G3"]);
  });
  it("G4: started after the intent (subreaper, ppid ≠ 1) → deny; a descendant of the current host → allow", () => {
    const t = deadOpen();
    assert.equal(guardOnly("B", "Bash", MIG, deps({ procs: () => [proc({ ppid: 3333, start: t + 2000 })] })).decision, "deny");
    const tree = () => [{ pid: 5000, ppid: 1, start: 0, args: "claude" }, { pid: 5001, ppid: 5000, start: 0, args: "bash" }, proc({ ppid: 5001, start: t + 2000 })];
    assert.equal(guardOnly("C", "Bash", MIG, deps({ procs: tree, hostPid: () => 5000 })).decision, null);
  });
  it("G4: process table unreadable → never deny; holder alive → never deny", () => {
    deadOpen();
    assert.equal(guardOnly("B", "Bash", MIG, deps({ procs: () => null })).decision, null);
    setPid("B", LIVE_PID); // B's own call is in flight, not interrupted
    setPid("A", LIVE_PID);
    assert.equal(guardOnly("C", "Bash", MIG, deps({ procs: () => [proc({})] })).decision, null);
  });
  it("review-2 MED / G-D24: G4 denies only a provably dead holder; uncertain liveness → G3 context naming the pid", () => {
    pre("A", "Bash", MIG); // A has no host pid → liveness uncertain (a parallel lane, maybe)
    const g = guardOnly("B", "Bash", MIG, deps({ procs: () => [proc({})] }));
    assert.equal(g.decision, null);
    assert.match(contextOf(g), /G3.*pid 4242/);
  });
  it("review-2 LOW c: the orphan match is a whole command, not a substring (make ≠ cmake)", () => {
    deadOpen({ command: "make" });
    assert.equal(guardOnly("B", "Bash", { command: "make" }, deps({ procs: () => [proc({ args: "/usr/bin/cmake --build ." })] })).decision, null);
    assert.equal(guardOnly("C", "Bash", { command: "make" }, deps({ procs: () => [proc({ args: "/usr/bin/make -j4" })] })).decision, "deny");
  });
  it("review-3 MED-2: --resume after SIGKILL during ./migrate.sh, with a live orphan → G4 deny", () => {
    pre("A", "Bash", MIG);
    setPid("A", DEAD_PID); // the killed host
    ingestHookEvent({ session_id: "A", hook_event_name: "SessionStart", cwd, source: "resume" }, { deps: liveness() }); // new process
    assert.equal(readActionMeta("A").prev_host_pid, DEAD_PID, "the resume refresh keeps the previous host");
    const g = guardOnly("A", "Bash", MIG, deps({ procs: () => [proc({})] }));
    assert.equal(g.decision, "deny");
    assert.equal(g.hits[0].rule, "G4");
  });
  it("review-3 MED-2 mirror: the previous host is still alive → no deny (G3 context)", () => {
    pre("A", "Bash", MIG);
    setPid("A", LIVE_PID);
    ingestHookEvent({ session_id: "A", hook_event_name: "SessionStart", cwd, source: "resume" }, { deps: liveness() });
    const g = guardOnly("A", "Bash", MIG, deps({ procs: () => [proc({})] }));
    assert.equal(g.decision, null);
  });
  it("parseLstart: macOS padded day", () => {
    assert.equal(parseLstart("Tue Dec  1 09:05:03 2026"), Date.UTC(2026, 11, 1, 9, 5, 3));
    assert.equal(parseLstart("Mon Nov 30 23:59:59 2026"), Date.UTC(2026, 10, 30, 23, 59, 59));
    assert.equal(parseLstart("garbage"), null);
  });
  it("readProcessTable: Linux procps line", () => {
    const ps = () => "    1     0 Mon Nov 30 08:00:00 2026 /sbin/init\n 4242     1 Tue Dec  1 09:05:03 2026 /bin/bash ./migrate.sh --env prod\n";
    const rows = readProcessTable({ ...liveness(), ps });
    assert.deepEqual(rows[1], { pid: 4242, ppid: 1, start: Date.UTC(2026, 11, 1, 9, 5, 3), args: "/bin/bash ./migrate.sh --env prod" });
  });
});

describe("item 5/G3 — interrupted actions of predecessors", () => {
  it("G3: B(iii) repeats killed-mid POST → context", () => {
    const r = repoWithWorktree();
    try {
      lifecycle("A", "SessionStart", { source: "startup" }, r.repo);
      pre("A", "Bash", POST, ids(), r.repo); // killed mid-POST: open intent, no result
      lifecycle("B", "SessionStart", { source: "startup" }, r.wt);
      const g = guardOnly("B", "Bash", POST, deps(), r.wt);
      assert.equal(g.decision, null);
      assert.match(contextOf(g), /G3.*outcome unknown.*VERIFY first/);
    } finally { r.cleanup(); }
  });
  it("G3: the open intent of a provably-alive sibling is in flight, not interrupted → nothing", () => {
    pre("A", "Bash", { command: "node scripts/seed-local.mjs" });
    setPid("A", LIVE_PID);
    assert.equal(guardOnly("B", "Bash", { command: "node scripts/seed-local.mjs" }).output, null);
  });
  it("G3 context path privatized", () => {
    const deep = path.join(cwd, "very", "private", "dir", "file.txt");
    pre("A", "Write", { file_path: deep, content: "x" });
    setPid("A", DEAD_PID);
    const g = guardOnly("B", "Write", { file_path: deep, content: "x" });
    const ctx = contextOf(g);
    assert.match(ctx, /G3/);
    assert.ok(!ctx.includes(cwd), "no absolute path in the context");
    assert.match(ctx, /file\.txt/);
    const secret = "sk-ant-api03-" + "Q".repeat(40) + "AbCd";
    pre("C", "Bash", { command: `node job.mjs --token ${secret}` });
    setPid("C", DEAD_PID);
    const ctx2 = contextOf(guardOnly("D", "Bash", { command: `node job.mjs --token ${secret}` }));
    assert.match(ctx2, /G3/);
    assert.ok(!ctx2.includes(secret) && !ctx2.includes("sk-ant-api03-QQ"), "no secret, not even a prefix, in the context");
  });
});

describe("item 9 — P6 outcome unknown", () => {
  const P = { command: "curl -X POST https://deploy.example.test/api/release -d v=2" };
  it("P6: predecessor POST exit=28 → G3 context", () => {
    const { p } = pre("A", "Bash", P);
    fail("A", "Bash", P, p.tool_use_id, "Exit code 28\ncurl: (28) Operation timed out");
    const g = guardOnly("B", "Bash", P);
    assert.equal(g.decision, null);
    assert.match(contextOf(g), /G3.*outcome unknown/);
  });
  it("P6: exit=7 → none", () => {
    const { p } = pre("A", "Bash", P);
    fail("A", "Bash", P, p.tool_use_id, "Exit code 7\ncurl: (7) Failed to connect");
    assert.equal(guardOnly("B", "Bash", P).output, null);
  });
  it("P6: same-session timeout retry → context, no block", () => {
    const { p } = pre("A", "Bash", P);
    fail("A", "Bash", P, p.tool_use_id, "Exit code 28\ncurl: (28) Operation timed out");
    const g = guardOnly("A", "Bash", P);
    assert.equal(g.decision, null);
    assert.match(contextOf(g), /G3.*outcome unknown/);
  });
});

describe("item 10 — unattended switch", () => {
  it("unattended: AGENT_RECALL_RESUME_UNATTENDED=1 → G2 deny", () => {
    call("A", "Bash", POST);
    const d = deps();
    delete d.unattended;
    const old = { r: process.env.AGENT_RECALL_RESUME_UNATTENDED, g: process.env.AGENT_RECALL_GUARD_UNATTENDED };
    try {
      delete process.env.AGENT_RECALL_GUARD_UNATTENDED;
      process.env.AGENT_RECALL_RESUME_UNATTENDED = "1";
      const g = guardOnly("B", "Bash", POST, d);
      assert.equal(g.decision, "deny");
      assert.match(g.output.hookSpecificOutput.permissionDecisionReason, /if you cannot verify, stop and report blocked/);
      delete process.env.AGENT_RECALL_RESUME_UNATTENDED;
      process.env.AGENT_RECALL_GUARD_UNATTENDED = "1";
      assert.equal(guardOnly("C", "Bash", POST, d).decision, "deny", "old name kept as an alias");
      delete process.env.AGENT_RECALL_GUARD_UNATTENDED;
      assert.match(guardOnly("D", "Bash", POST, d).output.hookSpecificOutput.permissionDecisionReason, /if impossible, ask/);
    } finally {
      for (const [k, v] of [["AGENT_RECALL_RESUME_UNATTENDED", old.r], ["AGENT_RECALL_GUARD_UNATTENDED", old.g]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });
});

describe("coordinator R3-6 / isSuccess", () => {
  it("guard: ask under -p → call not open", () => {
    call("A", "Bash", POST);
    const d = deps();
    delete d.unattended;
    const old = { e: process.env.CLAUDE_CODE_ENTRYPOINT, r: process.env.AGENT_RECALL_RESUME_UNATTENDED, g: process.env.AGENT_RECALL_GUARD_UNATTENDED };
    try {
      delete process.env.AGENT_RECALL_RESUME_UNATTENDED; delete process.env.AGENT_RECALL_GUARD_UNATTENDED;
      process.env.CLAUDE_CODE_ENTRYPOINT = "sdk-cli"; // what `claude -p` runs as
      const { p, ing } = pre("B", "Bash", POST);
      const g = runRedoGuard({ ...p, permission_mode: "default" }, ing, d);
      assert.equal(g.decision, "deny", "nobody can answer an ask under -p → deny, and deny is what gets recorded");
      const rec = guards("B")[0];
      assert.equal(rec.x.decision, "deny");
      assert.equal(rec.x.mode, "default");
      assert.equal(computeOpenActions(readActionLog("B").records).filter((r) => r.tool_use_id === p.tool_use_id).length, 0);
      process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
      assert.equal(guardOnly("C", "Bash", POST, d).decision, "ask", "interactive → ask");
    } finally {
      for (const [k, v] of [["CLAUDE_CODE_ENTRYPOINT", old.e], ["AGENT_RECALL_RESUME_UNATTENDED", old.r], ["AGENT_RECALL_GUARD_UNATTENDED", old.g]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });
  it("G2: prior result status denied → not a prior", () => {
    const { p } = pre("A", "Bash", POST);
    post("A", "Bash", POST, p.tool_use_id, { status: "denied" });
    const noG2 = (g) => !g.hits.some((h) => h.rule === "G2"); // B's own blocked attempt stays open (no pid) → G3 for B3 is fine
    assert.ok(noG2(guardOnly("B", "Bash", POST)));
    const r = pre("A3", "Bash", POST);
    post("A3", "Bash", POST, r.p.tool_use_id, { status: "denied", stdout: "partial" });
    assert.ok(noG2(guardOnly("B3", "Bash", POST)), "status denied next to stdout is still not a prior");
    const q = pre("A2", "Bash", POST);
    post("A2", "Bash", POST, q.p.tool_use_id, { status: "completed", stdout: "ok" });
    assert.equal(guardOnly("B2", "Bash", POST).decision, "ask", "status completed is a prior");
  });
});

describe("review-2 — records and scope", () => {
  it("H5: background external write → unknown while running; a completed task-notification makes it a G2 prior", () => {
    const BG = { command: "curl -sS -X POST https://deploy.example.test/api/release -d v=9", run_in_background: true };
    const { p } = pre("A", "Bash", BG);
    post("A", "Bash", BG, p.tool_use_id, { backgroundTaskId: "bgA1" });
    const e = readActionMeta("A").effects ?? [];
    assert.equal(e.filter((x) => x.u === 1).length, 1, "bg_open of a block row → {ek, u:1}");
    lifecycle("A", "UserPromptSubmit", { prompt: "<task-notification>\n<task-id>bgA1</task-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>" });
    assert.equal(guardOnly("C", "Bash", { command: BG.command }).decision, "ask");
  });
  it("review-3 LOW: a TaskStop / failed notification of the job is outcome-unknown (G3), never a success; mirror: completed → G2", () => {
    const BG = { command: "./deploy.sh prod", run_in_background: true };
    const { p } = pre("A", "Bash", BG);
    post("A", "Bash", BG, p.tool_use_id, { backgroundTaskId: "bgA2" });
    const id = ids();
    pre("A", "TaskStop", { task_id: "bgA2" }, id);
    post("A", "TaskStop", { task_id: "bgA2" }, id, { message: "stopped" });
    let g = guardOnly("C", "Bash", { command: "./deploy.sh prod" });
    assert.equal(g.decision, null);
    assert.match(contextOf(g), /G3.*outcome unknown/);
    const BG2 = { command: "./deploy.sh staging", run_in_background: true };
    const q = pre("A", "Bash", BG2);
    post("A", "Bash", BG2, q.p.tool_use_id, { backgroundTaskId: "bgA3" });
    lifecycle("A", "UserPromptSubmit", { prompt: "<task-notification>\n<task-id>bgA3</task-id>\n<status>failed</status>\n<summary>exit 1</summary>\n</task-notification>" });
    g = guardOnly("D", "Bash", { command: "./deploy.sh staging" });
    assert.equal(g.decision, null, "failed notification → unknown, not a prior");
  });
  it("MED: the same-repo filter runs before the 20-sid cap (25 newer sids from other repos)", () => {
    pre("A", "Bash", POST); // killed mid-POST in this repo
    const past = new Date(Date.now() - 3600e3);
    fs.utimesSync(path.join(root, "action-log", "A.jsonl"), past, past);
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "ar-guard-other-"));
    try {
      for (let i = 0; i < 25; i++) pre(`O${i}`, "Bash", { command: `make x${i}` }, ids(), other);
      assert.match(contextOf(guardOnly("B", "Bash", POST)), /G3/);
    } finally { fs.rmSync(other, { recursive: true, force: true }); }
  });
  it("MED: meta.effects dedupes by ek and evicts context / unknown entries before block entries", () => {
    call("A", "Bash", POST);
    for (let i = 0; i < 4; i++) call("A", "Bash", POST);
    for (let i = 0; i < 230; i++) call("A", "mcp__websearch__web_search", { q: `q${i}` });
    const eff = readActionMeta("A").effects;
    assert.ok(eff.length <= 200, `${eff.length} entries`);
    assert.equal(eff.filter((e) => e.row === "curl-write").length, 1, "one entry per ek");
    assert.equal(guardOnly("B", "Bash", POST).decision, "ask", "the early block prior survived 230 context rows");
  });
  it("MED: no usable key → sentinel ek; the guard never matches on it", () => {
    fs.writeFileSync(path.join(root, ".action-key"), "short"); // < 16 bytes → unusable (lane A N4)
    call("A", "Bash", POST);
    assert.equal(readActionLog("A").records.find((r) => r.ev === "intent").ek, "curl-write:no-key");
    assert.equal(guardOnly("B", "Bash", POST).output, null);
  });
  it("LOW f: a lost resumed_at falls back to the last session_start(resume) in the log", () => {
    call("A", "Bash", POST);
    lifecycle("A", "SessionStart", { source: "resume" });
    updateActionMeta("A", (m) => ({ ...m, resumed_at: null })); // the meta lock was lost when the boundary was noted
    assert.equal(guardOnly("A", "Bash", POST).decision, "ask");
  });
});

describe("review-3 LOWs (guard)", () => {
  it("dedupe keeps the max ts: a later unknown attempt refreshes the 7-day sibling window", () => {
    const { p } = pre("A", "Bash", POST);
    post("A", "Bash", POST, p.tool_use_id);
    const t1 = readActionMeta("A").effects[0].ts;
    updateActionMeta("A", (m) => ({ ...m, effects: m.effects.map((e) => ({ ...e, ts: new Date(Date.parse(t1) - 6.5 * 86400e3).toISOString() })) })); // old success
    const q = pre("A", "Bash", POST);
    fail("A", "Bash", POST, q.p.tool_use_id, "Exit code 28\ncurl: (28) timeout"); // a recent unknown attempt of the same ek
    const e = readActionMeta("A").effects;
    assert.equal(e.length, 1);
    assert.ok(Date.now() - Date.parse(e[0].ts) < 3600e3, "ts = the latest attempt");
    assert.equal(guardOnly("B", "Bash", POST, deps({ now: () => Date.now() + 2 * 86400e3 })).decision, "ask", "still a prior 2 days later");
  });
  it("meta-only prefilter: an un-enriched sibling in a repo subdir matches, one outside the repo does not (mirror)", () => {
    const r = repoWithWorktree();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ar-guard-out-"));
    try {
      fs.mkdirSync(path.join(r.repo, "sub"));
      lifecycle("B", "SessionStart", { source: "startup" }, r.repo); // B enriched (git root)
      call("A", "Bash", POST, deps(), undefined, path.join(r.repo, "sub")); // A un-enriched, inside the repo
      call("Z", "Bash", POST, deps(), undefined, outside); // Z un-enriched, outside
      const g = guardOnly("B", "Bash", POST, deps(), r.repo);
      assert.equal(g.decision, "ask");
      assert.ok(!g.output.hookSpecificOutput.permissionDecisionReason.includes("(Z"), "Z is another repo");
    } finally { r.cleanup(); fs.rmSync(outside, { recursive: true, force: true }); }
  });
});

describe("item 5(ii) lineage via meta.task_dir, G5 from the real lease, fallback (iii) restriction", () => {
  const TASK = "t_20261201_abcdef";
  function bindTask(sid, sids, holder) {
    const dir = path.join(root, "projects", "proj", "tasks", TASK);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ v: 1, kind: "task", task_id: TASK, project: "proj", origin: "session", root_sid: sids[0], sids }));
    if (holder) {
      const now = new Date().toISOString();
      fs.writeFileSync(path.join(dir, "lease.json"), JSON.stringify({ v: 1, task_id: TASK, slug: "proj", state: "held", acquired: now, heartbeat: now, history: [],
        holder: { host: "claude-code", host_session_id: holder, hostname: os.hostname(), host_pid: null, host_pid_start: null } }));
    }
    updateActionMeta(sid, (m) => ({ ...m, task_id: TASK, task_slug: "proj", task_dir: dir }));
    return dir;
  }
  const noLineage = () => { const d = deps(); delete d.lineage; delete d.lease; return d; };
  it("5(ii): a provably-alive predecessor in the task lineage (task.json sids, read via meta.task_dir) counts → ask", () => {
    call("A", "Bash", POST);
    setPid("A", LIVE_PID);
    pre("B", "Bash", { command: "node x.mjs" });
    const dir = bindTask("B", ["A", "B"]);
    assert.deepEqual(readLineageAt(dir).lineage.sort(), ["A", "B"]);
    assert.equal(guardOnly("B", "Bash", POST, noLineage()).decision, "ask");
  });
  it("5(ii) mirror: not in the lineage → the alive sibling only gets context", () => {
    call("A", "Bash", POST);
    setPid("A", LIVE_PID);
    pre("B", "Bash", { command: "node x.mjs" });
    bindTask("B", ["B"]);
    const g = guardOnly("B", "Bash", POST, noLineage());
    assert.equal(g.decision, null);
    assert.match(contextOf(g), /G2.*live session/);
  });
  it("G5 from the real lease: another holder → an external write is denied; mirror: own lease → no G5", () => {
    pre("B", "Bash", { command: "node x.mjs" });
    bindTask("B", ["B"], "OTHER-SESSION-1");
    const g = guardOnly("B", "Bash", POST, noLineage());
    assert.equal(g.decision, "deny");
    assert.equal(g.hits[0].rule, "G5");
    bindTask("B", ["B"], "B");
    assert.ok(!guardOnly("B", "Bash", POST, noLineage()).hits.some((h) => h.rule === "G5"));
  });
  it("(iii): a normally-ended session of another task → context only; mirrors: killed → ask, normal end with open actions → ask", () => {
    const P = (v) => ({ command: `curl -sS -X POST https://deploy.example.test/api/release -d v=${v}` });
    const fin = (sid, reason) => updateActionMeta(sid, (m) => ({ ...m, finalized_at: new Date(Date.now() + 1000).toISOString(), end_reason: reason }));
    call("A", "Bash", P(1)); fin("A", "normal");
    const g = guardOnly("B", "Bash", P(1));
    assert.equal(g.decision, null);
    assert.match(contextOf(g), /G2.*ended normally/);
    call("K", "Bash", P(2)); fin("K", "killed_mid_tool");
    assert.equal(guardOnly("B2", "Bash", P(2)).decision, "ask");
    call("O", "Bash", P(3)); pre("O", "Bash", { command: "./migrate.sh" }); fin("O", "normal"); // an open intent left behind
    assert.equal(guardOnly("B3", "Bash", P(3)).decision, "ask");
    call("U", "Bash", P(4)); fin("U", "user_exit");
    assert.equal(guardOnly("B4", "Bash", P(4)).decision, null, "user_exit is a normal end too");
  });
  it("NORMAL_END_REASONS stays consistent with lane C's resumable-end sets (drift guard)", () => {
    for (const r of NORMAL_END_REASONS) assert.ok(NOT_RESUMABLE_END_REASONS.has(r) || CONDITIONAL_END_REASONS.has(r), r);
    assert.ok(!NORMAL_END_REASONS.has("possibly_live"), "uncertain liveness is never a normal end");
  });
});

describe("review-4 MED-1 — HTTP-client MCP writes are G2 subjects", () => {
  const U = "https://deploy.example.test/api/release";
  it("fetch_url with method POST + body by a predecessor → ask; mirror: a plain GET fetch repeated → no block", () => {
    call("A", "mcp__web__fetch_url", { url: U, method: "POST", body: "{\"v\":1}" });
    assert.ok(readActionLog("A").records.some((r) => r.ev === "intent" && r.tool === "mcp__web__fetch_url"), "an intent was written");
    assert.equal(guardOnly("B", "mcp__web__fetch_url", { url: U, method: "POST", body: "{\"v\":1}" }).decision, "ask");
    call("C", "mcp__web__fetch_url", { url: `${U}/status` });
    assert.equal(guardOnly("D", "mcp__web__fetch_url", { url: `${U}/status` }).decision, null);
  });
  it("review-5 LOW-1: after the block, a fetch_url GET on the same server is the verify → override; mirror: a GET on another server is not", () => {
    call("A", "mcp__web__fetch_url", { url: U, method: "POST", body: "{\"v\":1}" });
    assert.equal(guardOnly("B", "mcp__web__fetch_url", { url: U, method: "POST", body: "{\"v\":1}" }).decision, "ask");
    verify("B", "mcp__other__fetch_url", { url: `${U}/status` });
    assert.equal(guardOnly("B", "mcp__web__fetch_url", { url: U, method: "POST", body: "{\"v\":1}" }).decision, "ask", "another server is no verify");
    verify("B", "mcp__web__fetch_url", { url: `${U}/status` });
    assert.equal(guardOnly("B", "mcp__web__fetch_url", { url: U, method: "POST", body: "{\"v\":1}" }).decision, null, "same-server GET → override");
  });
});

describe("item 11 — G2 lookup via meta.effects", () => {
  it("G2 lookup: success in segment 0 of 3×2 MB predecessor → found", () => {
    call("A", "Bash", POST);
    const pad = "p".repeat(390);
    for (let i = 0; i < 4200; i++) appendActionRecord("A", { ev: "result", tool: "Bash", cls: "exec", tool_use_id: `toolu_pad_${i}`, in: pad, out: pad, err: pad });
    const segs = fs.readdirSync(path.join(root, "action-log")).filter((f) => f.startsWith("A.") && f.endsWith(".jsonl"));
    assert.ok(segs.length >= 3, `rotated into ${segs.length} segments`);
    assert.equal(guardOnly("B", "Bash", POST).decision, "ask");
  });
});

describe("G5 lease not held", () => {
  const lease = () => ({ task_id: "t_20261130_abcdef", holder_host: "claude-code", holder_sid: "OTHER-SESSION-1234" });
  it("+ external write while another session holds the task → deny + lease_lost record", () => {
    const g = guardOnly("B", "Bash", POST, deps({ lease }));
    assert.equal(g.decision, "deny");
    assert.equal(g.hits[0].rule, "G5");
    assert.match(g.output.hookSpecificOutput.permissionDecisionReason, /task t_20261130_abcdef is now held by claude-code OTHER-SE; stop working on it/);
    // seam LOW 5: ONE lease_lost writer — lane C's renewal step in the hook entry (agent-resume-seam cli test), not G5
    assert.equal(readActionLog("B").records.filter((r) => r.ev === "lease_lost").length, 0);
  });
  it("+ other side effects → additionalContext only", () => {
    const g = guardOnly("B", "Bash", { command: "npm run build" }, deps({ lease }));
    assert.equal(g.decision, null);
    assert.match(g.output.hookSpecificOutput.additionalContext, /stop working on it/);
  });
  it("- lease held by this session, or no lease store → nothing", () => {
    assert.equal(guardOnly("B", "Bash", POST, deps({ lease: () => ({ ...lease(), holder_sid: "B" }) })).hits.length, 0);
    assert.equal(guardOnly("B", "Bash", POST, deps({ lease: () => null })).hits.length, 0);
  });
});

describe("idempotent commands are never stopped", () => {
  it("read class and test commands → no decision even when repeated from a dead session", () => {
    for (const cmd of ["npm test", "npm run test -- --grep x", "pytest -q tests/", "node --test test/a.test.mjs", "go test ./...", "cargo test", "npm test 2>&1 | tail -20"]) {
      assert.equal(isIdempotentCommand(cmd), true, cmd);
      pre("A", "Bash", { command: cmd });
    }
    setPid("A", DEAD_PID);
    for (const cmd of ["npm test", "pytest -q tests/", "npm test 2>&1 | tail -20"]) {
      const g = guardOnly("B", "Bash", { command: cmd }, deps({ procs: () => [{ pid: 9, ppid: 1, start: 0, args: cmd }] }));
      assert.equal(g.hits.length, 0, cmd);
      assert.equal(g.output, null, cmd);
    }
    for (const t of [["Read", { file_path: path.join(cwd, "x") }], ["Grep", { pattern: "x" }], ["Bash", { command: "git status" }], ["Bash", { command: "ls -la" }]]) {
      assert.equal(guardOnly("B", t[0], t[1]).output, null, JSON.stringify(t));
    }
  });
  it("a test command chained with a deploy is NOT idempotent", () => {
    assert.equal(isIdempotentCommand("npm test && ./deploy.sh"), false);
    assert.equal(isIdempotentCommand("npm test; curl -X POST https://x.test"), false);
  });
});

describe("in_sha sentinels", () => {
  it("a non-hash in_sha (e.g. skipped-secret-path, shared by unrelated calls) never matches G1-G4", () => {
    const S = "skipped-secret-path";
    const f = path.join(cwd, ".env");
    pre("A", "Write", { file_path: f, content: "A=1" }); // creates A's meta (same workspace)
    appendActionRecord("A", { ev: "intent", tool: "Write", cls: "file_write", tool_use_id: "toolu_sent1", in_sha: S, pre_sha: S });
    setPid("A", DEAD_PID);
    const p = { session_id: "B", hook_event_name: "PreToolUse", cwd, tool_name: "Write", tool_input: { file_path: f, content: "B=2" }, tool_use_id: "toolu_sent2" };
    const ing = ingestHookEvent(p, { event: "PreToolUse", noHostLookup: true });
    const forged = { ...ing, records: [{ ev: "intent", tool: "Write", cls: "file_write", tool_use_id: "toolu_sent2", in_sha: S, pre_sha: S }] };
    assert.equal(runRedoGuard(p, forged, deps()).hits.length, 0);
  });
});

describe("fail open on internal errors", () => {
  it("a throwing dependency never blocks and never throws", () => {
    call("A", "Bash", POST);
    const { p, ing } = pre("B", "Bash", POST);
    const g = runRedoGuard(p, ing, deps({ lease: () => { throw new Error("boom"); } }));
    assert.equal(g.decision, null);
    assert.equal(g.output, null);
  });
  it("no intent (read tool / unknown sid) → null output", () => {
    const p = { session_id: "B", hook_event_name: "PreToolUse", cwd, tool_name: "Read", tool_input: { file_path: "/x" }, tool_use_id: ids() };
    assert.equal(runRedoGuard(p, ingestHookEvent(p, { event: "PreToolUse", noHostLookup: true }), deps()).output, null);
    assert.equal(runRedoGuard({}, { sid: null, written: 0, meta: null }, deps()).output, null);
  });
});

describe("review-5 LOW-2 — G5 with a PROVABLY dead holder gives the claim hint, never a deny", () => {
  const T = "t_20261201_abcdef";
  const leaseOf = (holder) => () => ({ task_id: T, holder_host: "claude-code", holder_sid: "OTHER-SESSION-1234",
    holder: { hostname: os.hostname(), heartbeat: new Date().toISOString(), host_pid: null, host_pid_start: null, ...holder } });
  const HINT = /holder OTHER-SE is dead — claim it with session_start\(\{mode:"resume", claim:true\}\)/;
  it("holder pid gone (row 1) → context with the claim hint, no deny", () => {
    const g = guardOnly("B", "Bash", POST, deps({ lease: leaseOf({ host_pid: DEAD_PID, host_pid_start: "boot-A:5555" }) }));
    assert.equal(g.decision, null);
    assert.equal(g.hits[0].rule, "G5");
    assert.match(contextOf(g), HINT);
  });
  it("holder finalized (row 0: session_end last) → context with the claim hint", () => {
    pre("OTHER-SESSION-1234", "Bash", { command: "node x.mjs" }); // a real meta first (a bare object is not a meta)
    updateActionMeta("OTHER-SESSION-1234", (m) => ({ ...m, finalized_at: new Date(Date.now() + 1000).toISOString(), end_reason: "killed_mid_tool" }));
    assert.ok(readActionMeta("OTHER-SESSION-1234")?.finalized_at, "holder meta finalized");
    const g = guardOnly("B", "Bash", POST, deps({ lease: leaseOf({ host_pid: LIVE_PID, host_pid_start: "boot-A:5555" }) }));
    assert.equal(g.decision, null);
    assert.match(contextOf(g), HINT);
  });
  it("mirror: a live holder (pid + start match) or an unknown pid → still deny", () => {
    const live = guardOnly("B", "Bash", POST, deps({ lease: leaseOf({ host_pid: LIVE_PID, host_pid_start: "boot-A:5555" }) }));
    assert.equal(live.decision, "deny");
    assert.doesNotMatch(live.output.hookSpecificOutput.permissionDecisionReason, /is dead/);
    assert.equal(guardOnly("B2", "Bash", POST, deps({ lease: leaseOf({}) })).decision, "deny", "no pid → not provably dead");
  });
  it("from the real lease file: a dead holder pid → context; mirror: a live holder pid → deny", () => {
    const dir = path.join(root, "projects", "proj", "tasks", T);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ v: 1, kind: "task", task_id: T, project: "proj", origin: "session", root_sid: "B", sids: ["B"] }));
    const writeLease = (pid) => { const now = new Date().toISOString(); fs.writeFileSync(path.join(dir, "lease.json"), JSON.stringify({ v: 1, task_id: T, slug: "proj", state: "held", acquired: now, heartbeat: now, history: [],
      holder: { host: "claude-code", host_session_id: "OTHER-SESSION-1234", hostname: os.hostname(), host_pid: pid, host_pid_start: "boot-A:5555" } })); };
    pre("B", "Bash", { command: "node x.mjs" });
    updateActionMeta("B", (m) => ({ ...m, task_id: T, task_slug: "proj", task_dir: dir }));
    const real = () => { const d = deps(); delete d.lineage; delete d.lease; return d; };
    writeLease(DEAD_PID);
    const g = guardOnly("B", "Bash", POST, real());
    assert.equal(g.decision, null);
    assert.match(contextOf(g), HINT);
    writeLease(LIVE_PID);
    assert.equal(guardOnly("B", "Bash", POST, real()).decision, "deny");
  });
});

// ── R-SEAM-review-1: red tests, mirrors in both directions ───────────────────────────────────────────────────
describe("seam HIGH (b): a predecessor with intents but no closing record of any kind is ignored", () => {
  /** A fully-registered session leaves closing records (a PostToolUse result of an earlier call). */
  const warm = (sid) => call(sid, "Bash", { command: "node warm-up.mjs" });
  it("scenario 1: A only ever wrote intents (`npm run build`, no PostToolUse) → B `npm run build` gets no G3; mirror: A had closings → G3", () => {
    const BUILD = { command: "npm run build" };
    preLegacy("A", "Bash", BUILD);
    lifecycle("A", "Stop"); // its turn ended (hook-end); nothing ever closed the intent
    assert.equal(guardOnly("B", "Bash", BUILD).hits.length, 0, "half-registered predecessor ignored");
    warm("A2");
    pre("A2", "Bash", BUILD); // killed mid-build: this intent never closed
    assert.deepEqual(guardOnly("B2", "Bash", BUILD).hits.map((h) => h.rule), ["G3"]);
    // pendulum mirror: a NEW-registration session (ar-hook evidence) killed in its very first call has nothing closed yet
    pre("A3", "Bash", BUILD);
    assert.deepEqual(guardOnly("B3", "Bash", BUILD).hits.map((h) => h.rule), ["G3"], "first-call kill of an ar-hook session still counts");
  });
  it("scenario 2: A normal-finalized with only an intent of `./serve.sh`, a later ./serve.sh runs → B is not denied; mirror: killed A with closings → G4 deny", () => {
    const SERVE = { command: "./serve.sh" };
    const fin = (sid, reason) => updateActionMeta(sid, (m) => ({ ...m, finalized_at: new Date(Date.now() + 1000).toISOString(), end_reason: reason }));
    const { p } = preLegacy("A", "Bash", SERVE);
    lifecycle("A", "Stop");
    fin("A", "normal");
    const t = Date.parse(readActionLog("A").records.find((r) => r.tool_use_id === p.tool_use_id).ts);
    const procs = () => [{ pid: 4343, ppid: 1, start: t + 2000, args: "/bin/sh ./serve.sh" }];
    const g = guardOnly("B", "Bash", SERVE, deps({ procs }));
    assert.equal(g.decision, null);
    assert.ok(!g.hits.some((h) => h.rule === "G4" || h.rule === "G3"), JSON.stringify(g.hits.map((h) => h.rule)));
    warm("K");
    const k = pre("K", "Bash", SERVE);
    setPid("K", DEAD_PID);
    const tk = Date.parse(readActionLog("K").records.find((r) => r.tool_use_id === k.p.tool_use_id).ts);
    const g2 = guardOnly("B2", "Bash", SERVE, deps({ procs: () => [{ pid: 4344, ppid: 1, start: tk + 2000, args: "/bin/sh ./serve.sh" }] }));
    assert.equal(g2.decision, "deny");
    assert.equal(g2.hits[0].rule, "G4");
  });
});

describe("seam MED-3: one 'acted' rule; a tentative claim is confirmed only after the guard lets the call run", () => {
  const T = "t_20261201_actedq";
  function tentative(holder) {
    const dir = path.join(root, "projects", "proj", "tasks", T);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ v: 1, kind: "task", task_id: T, project: "proj", origin: "session", root_sid: "A", sids: ["A", holder] }));
    const now = new Date().toISOString();
    fs.writeFileSync(path.join(dir, "lease.json"), JSON.stringify({ v: 1, task_id: T, slug: "proj", state: "tentative", acquired: now, heartbeat: now, history: [],
      holder: { host: "claude-code", host_session_id: holder, hostname: os.hostname(), host_pid: null, host_pid_start: null } }));
    pre(holder, "Bash", { command: "ls" });
    updateActionMeta(holder, (m) => ({ ...m, task_id: T, task_slug: "proj", task_dir: dir }));
    return () => JSON.parse(fs.readFileSync(path.join(dir, "lease.json"), "utf-8")).state;
  }
  const real = (over = {}) => { const d = deps(over); delete d.lineage; delete d.lease; return d; };
  it("actedIntents: an intent closed by a guard deny or a `denied` record did not act; mirror: an open or result-closed intent did", () => {
    const recs = [
      { ev: "intent", tool_use_id: "a" }, { ev: "guard", tool_use_id: "a", x: { decision: "deny" } },
      { ev: "intent", tool_use_id: "b" }, { ev: "denied", tool_use_id: "b" },
      { ev: "intent", tool_use_id: "c" }, { ev: "guard", tool_use_id: "c", x: { decision: "ask" } }, { ev: "interrupt", tool_use_id: "c" },
      { ev: "intent", tool_use_id: "c2" }, { ev: "guard", tool_use_id: "c2", x: { decision: "ask" } }, { ev: "result", tool_use_id: "c2" },
      { ev: "intent", tool_use_id: "c3" }, { ev: "guard", tool_use_id: "c3", x: { decision: "ask" } }, // approved, killed mid-run: open
      { ev: "intent", tool_use_id: "c4" }, { ev: "guard", tool_use_id: "c4", x: { decision: "ask" } }, { ev: "batch", tool_use_id: "c4" },
      { ev: "intent", tool_use_id: "d" }, { ev: "result", tool_use_id: "d" },
      { ev: "intent", tool_use_id: "e" },
    ];
    // seam-2 LOW-4 / seam-3 LOW-2: a guard-ASK intent did NOT act only when an interrupt / batch closed it with no result
    // (declined); an asked intent that stays open may have run (approved, then killed) → acted
    assert.deepEqual(actedIntents(recs).map((r) => r.tool_use_id), ["c2", "c3", "d", "e"]);
    assert.equal(hasActed(recs.slice(0, 4)), false);
    assert.equal(hasActed(recs), true);
  });
  it("the first action is a G2-denied redo → the claim stays tentative and the session did not act; mirror: an allowed first action confirms it", () => {
    call("A", "Bash", POST);
    const stateB = tentative("B");
    const { p, ing } = pre("B", "Bash", POST);
    const g = runRedoGuard(p, ing, real({ unattended: true }));
    assert.equal(g.decision, "deny");
    assert.equal(stateB(), "tentative", "a denied redo is not acting on the task");
    assert.equal(hasActed(readActionLog("B").records), false);
    const stateC = tentative("C");
    const c = pre("C", "Bash", { command: "npm run build" });
    assert.equal(runRedoGuard(c.p, c.ing, real()).decision, null);
    assert.equal(stateC(), "held", "an allowed side effect confirms the tentative claim (after the guard)");
  });
});

describe("seam LOW 11 — G3's VERIFY step is lane C's VERIFY generator", () => {
  it("file_write: the recorded pre-hash check (not `git diff --`); mirrors: exec → the pgrep line, external → remote check + row hint", () => {
    const f = path.join(cwd, "app.conf");
    fs.writeFileSync(f, "a\n");
    const EDIT = { file_path: f, old_string: "a", new_string: "b" };
    call("K", "Bash", { command: "node warm-up.mjs" });
    pre("K", "Edit", EDIT);
    setPid("K", DEAD_PID);
    const g = guardOnly("B", "Edit", EDIT);
    assert.deepEqual(g.hits.map((h) => h.rule), ["G3"]);
    assert.match(contextOf(g), /sha256sum|shasum/);
    assert.doesNotMatch(contextOf(g), /git diff -- /);
    pre("K", "Bash", { command: "npm run build" }); // exec class (lane A)
    assert.match(contextOf(guardOnly("B2", "Bash", { command: "npm run build" })), /pgrep -af 'npm run build'/);
    pre("K", "Bash", { command: "./migrate.sh" }); // an unknown script is external (lane A, fail closed)
    assert.match(contextOf(guardOnly("B3", "Bash", { command: "./migrate.sh" })), /check remote state; if impossible, ask \(e\.g\. /);
  });
});

// ── R-SEAM-review-2: red tests, mirrors in both directions ───────────────────────────────────────────────────
describe("seam-2 MED-1: an open intent is trusted only with a closing record in its session, or when it was in flight", () => {
  const BUILD = { command: "npm run build" }, SERVE = { command: "./serve.sh" };
  const fin = (sid, reason) => updateActionMeta(sid, (m) => ({ ...m, finalized_at: new Date(Date.now() + 1000).toISOString(), end_reason: reason }));
  const intentTs = (sid, id) => Date.parse(readActionLog(sid).records.find((r) => r.tool_use_id === id).ts);
  it("P4 (ar-hook PreToolUse, NO PostToolUse, the turn ended): no G3 for a repeated build, no G4 for a later unrelated ./serve.sh", () => {
    pre("A", "Bash", BUILD); // ar-hook evidence — no longer the discriminator
    lifecycle("A", "Stop");
    assert.equal(guardOnly("B", "Bash", BUILD).hits.length, 0);
    const { p } = pre("A4", "Bash", SERVE);
    lifecycle("A4", "Stop");
    fin("A4", "normal");
    const t = intentTs("A4", p.tool_use_id);
    const g = guardOnly("B4", "Bash", SERVE, deps({ procs: () => [{ pid: 4545, ppid: 1, start: t + 2000, args: "/bin/sh ./serve.sh" }] }));
    assert.equal(g.decision, null);
    assert.equal(g.hits.length, 0, JSON.stringify(g.hits.map((h) => h.rule)));
  });
  it("mirror P3 (full registration, killed in its first call: the intent is after the last turn_end) → G3; with a live orphan → G4 deny", () => {
    pre("K", "Bash", BUILD);
    assert.deepEqual(guardOnly("B", "Bash", BUILD).hits.map((h) => h.rule), ["G3"]);
    const { p } = pre("K2", "Bash", SERVE);
    setPid("K2", DEAD_PID);
    const t = intentTs("K2", p.tool_use_id);
    const g = guardOnly("B2", "Bash", SERVE, deps({ procs: () => [{ pid: 4546, ppid: 1, start: t + 2000, args: "/bin/sh ./serve.sh" }] }));
    assert.equal(g.decision, "deny");
    assert.equal(g.hits[0].rule, "G4");
  });
  it("mirror: a session with closing records keeps every open intent trusted, even one before a turn_end", () => {
    call("W", "Bash", { command: "node warm-up.mjs" });
    pre("W", "Bash", BUILD);
    lifecycle("W", "Stop");
    assert.deepEqual(guardOnly("B5", "Bash", BUILD).hits.map((h) => h.rule), ["G3"]);
  });
});

describe("seam-2 MED-2: release drops only a member that never acted while bound to the task", () => {
  const T = "t_20261201_relact";
  const rel = (sid) => {
    const n = writeClaimNonce({ action: "release", task_id: T, slug: "proj", root_sid: "A" });
    return bindClaimFromHook({ session_id: sid, hook_event_name: "PostToolUse", tool_name: "mcp__agent-recall__session_start", tool_use_id: `toolu_rel_${sid}`,
      tool_input: { mode: "resume", release: true }, tool_response: [{ type: "text", text: `claim_nonce: ${n.nonce}` }] });
  };
  const join = (sid) => {
    pre(sid, "Bash", { command: "ls" });
    assert.ok(claimLease("proj", T, holderForSid(sid)).ok, sid);
    ensureTaskRecord("proj", { task_id: T, root_sid: "A", addSids: [sid] });
  };
  it("B claims T, does an external write, releases → stays a member (lineage); C's identical redo → G2 ask", () => {
    pre("A", "Bash", { command: "ls" });
    ensureTaskRecord("proj", { task_id: T, root_sid: "A" });
    join("B");
    call("B", "Bash", POST);
    assert.equal(rel("B").release, "released");
    assert.ok(readTaskRecord("proj", T).sids.includes("B"), "acted while bound → stays");
    join("C");
    const d = deps(); delete d.lineage; delete d.lease;
    assert.equal(guardOnly("C", "Bash", POST, d).decision, "ask");
  });
  it("mirror: a member that never acted while bound is removed on release", () => {
    pre("A", "Bash", { command: "ls" });
    ensureTaskRecord("proj", { task_id: T, root_sid: "A" });
    join("D");
    assert.equal(rel("D").release, "released");
    assert.ok(!readTaskRecord("proj", T).sids.includes("D"));
  });
});

// ── R-SEAM-review-3: red tests, mirrors in both directions ───────────────────────────────────────────────────
describe("seam-3 LOW-1: closing evidence is per TOOL", () => {
  const BUILD = { command: "npm run build" }, SERVE = { command: "./serve.sh" };
  const fin = (sid, reason) => updateActionMeta(sid, (m) => ({ ...m, finalized_at: new Date(Date.now() + 1000).toISOString(), end_reason: reason }));
  const wrote = (sid) => { const f = path.join(cwd, `${sid}.txt`); const w = pre(sid, "Write", { file_path: f, content: "x" }); post(sid, "Write", { file_path: f, content: "x" }, w.p.tool_use_id); };
  it("P5 (PostToolUse covers only Write): a completed npm run build → no G3; a later unrelated ./serve.sh after a normal end → no G4", () => {
    wrote("A");
    pre("A", "Bash", BUILD);
    lifecycle("A", "Stop");
    assert.equal(guardOnly("B", "Bash", BUILD).hits.length, 0);
    wrote("A5");
    const { p } = pre("A5", "Bash", SERVE);
    lifecycle("A5", "Stop");
    fin("A5", "normal");
    const t = Date.parse(readActionLog("A5").records.find((r) => r.tool_use_id === p.tool_use_id).ts);
    const g = guardOnly("B5", "Bash", SERVE, deps({ procs: () => [{ pid: 4547, ppid: 1, start: t + 2000, args: "/bin/sh ./serve.sh" }] }));
    assert.equal(g.decision, null);
    assert.equal(g.hits.length, 0, JSON.stringify(g.hits.map((h) => h.rule)));
  });
  it("mirror: a Bash result in the session keeps its earlier open Bash intent trusted (G3); P3 (in flight) still fires", () => {
    call("W", "Bash", { command: "node warm-up.mjs" });
    pre("W", "Bash", BUILD);
    lifecycle("W", "Stop");
    assert.deepEqual(guardOnly("B", "Bash", BUILD).hits.map((h) => h.rule), ["G3"]);
    pre("K", "Bash", { command: "make release" });
    assert.deepEqual(guardOnly("B2", "Bash", { command: "make release" }).hits.map((h) => h.rule), ["G3"]);
  });
});

describe("seam-3 LOW-3: one dead-holder rule (lane C's holder verdict) for claims, renewal and G5", () => {
  const T = "t_20261201_verdct";
  function realLease(holder, extra = {}, pid = LIVE_PID) {
    const dir = path.join(root, "projects", "proj", "tasks", T);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ v: 1, kind: "task", task_id: T, project: "proj", origin: "session", root_sid: "B", sids: ["B"] }));
    const now = new Date().toISOString();
    fs.writeFileSync(path.join(dir, "lease.json"), JSON.stringify({ v: 1, task_id: T, slug: "proj", state: "held", acquired: now, heartbeat: now, history: [],
      holder: { host: "claude-code", host_session_id: holder, hostname: os.hostname(), host_pid: pid, host_pid_start: "boot-A:5555" }, ...extra }));
    pre("B", "Bash", { command: "ls" });
    updateActionMeta("B", (m) => ({ ...m, task_id: T, task_slug: "proj", task_dir: dir }));
  }
  const real = () => { const d = deps(); delete d.lineage; delete d.lease; return d; };
  it("(a) clear-pending window: G5 never says 'claim it' (the claim would be refused), even with the holder's pid gone", () => {
    realLease("OTHER-CLEAR-1", { clear_pending_since: new Date().toISOString() }, DEAD_PID);
    appendActionRecord("OTHER-CLEAR-1", { ev: "session_end", reason: "clear" });
    const g = guardOnly("B", "Bash", POST, real());
    assert.equal(g.decision, "deny");
    assert.doesNotMatch(g.output.hookSpecificOutput.permissionDecisionReason, /is dead/);
  });
  it("(b) after session_end, before finalize, pid still alive: G5 says 'claim it' (a claim would take it over); mirror: no session_end → deny", () => {
    realLease("OTHER-ENDED-1");
    appendActionRecord("OTHER-ENDED-1", { ev: "session_end", reason: "prompt_input_exit" });
    const g = guardOnly("B", "Bash", POST, real());
    assert.equal(g.decision, null);
    assert.match(g.output.hookSpecificOutput.additionalContext, /holder OTHER-EN is dead — claim it/);
    realLease("OTHER-LIVE-1");
    appendActionRecord("OTHER-LIVE-1", { ev: "prompt", in: "still working" });
    assert.equal(guardOnly("B", "Bash", POST, real()).decision, "deny", "the bound session B, now with a live holder");
  });
});

