// agent-resume P2-1 (golden briefing, caps, drop order, protocol length), P2-5 (VERIFY list runnable on fixtures),
// P2-2 core part (resume without claim is read-only) and the candidate selection of SPEC §2.1.
import { beforeEach, afterEach } from "node:test";
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  setRoot, resetRoot, appendActionRecord, updateActionMeta, fileSha, taskIdForSid, readLease, claimsDir, taskRecordPath, claimLease, ensureTaskRecord,
  RESUME_PROTOCOL_TEXT, RESUME_MAX_CHARS, renderResumeBriefing, verifyLines, sessionStartResume, listResumableTasks, resumablePointerLines,
  resolveOwnHost, _resetOwnHostCacheForTests, ingestHookEvent, renewLeaseForEvent, readActionLog,
  hooksSeenForHost, writeClaimNonce, bindClaimFromHook, readTaskRecord, readTaskLineage, holderForSid, confirmTentativeClaim, resumeProtocolText, readActionMeta,
} from "agent-recall-core";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN = path.join(HERE, "fixtures", "agent-resume", "resume-briefing.golden.txt");
const NONCE = /⟦(\/?)agentrecall:memory:[0-9a-f]{16}⟧/g;
const norm = (t) => t.replace(NONCE, "⟦$1agentrecall:memory:N⟧");

/** A fixed briefing fixture (no clock, no fs). */
function data(over = {}) {
  return {
    task_id: "t_20261130_abcdef", title: "Fix the cache key bug in the loader", goal: "Fix the cache key bug in the loader and ship it behind the flag",
    done_when: [], plan: [], last_sid: "a1b2c3d4-0000-4000-8000-000000000001", host: "claude-code",
    end_reason: "killed_mid_tool", end_confidence: "high", end_signals: ["open-intent"], ended_ago: "2h ago", claim: "none",
    open_actions: [
      { tool: "Edit", cls: "file_write", in: "src/loader.ts bytes=120", in_sha: "1111111111111111", pre_sha: "aaaaaaaaaaaaaaaa", started: "2026-11-30T10:01:00.000Z", orphan_possible: true },
      { tool: "Bash", cls: "exec", in: "npm run migrate", in_sha: "2222222222222222", started: "2026-11-30T10:02:00.000Z", orphan_possible: true },
      { tool: "mcp__linear__save_issue", cls: "external", in: "{\"title\":\"cache\"}", in_sha: "3333333333333333", started: "2026-11-30T10:03:00.000Z", orphan_possible: true },
    ],
    recent_writes: [{ tool: "Write", cls: "file_write", in: "src/keys.ts bytes=40", pre_sha: "absent", post_sha: "bbbbbbbbbbbbbbbb" }],
    ws_recorded: { branch: "feat/cache", head: "0123456789abcdef", dirty_count: 2 },
    failed: [{ tool: "Bash", in: "npm test", err: "exit=1 out:2 failing" }],
    recent: [
      { ts: "2026-11-30T09:58:00.000Z", ok: true, tool: "Write", in: "src/keys.ts bytes=40" },
      { ts: "2026-11-30T09:59:00.000Z", ok: false, tool: "Bash", in: "npm test" },
    ],
    last_prompt: "keep going, then run the migration",
    pointers: [["action log", "~/.agent-recall/action-log/a1b2c3d4.jsonl"]],
    ...over,
  };
}
const HARD = ["", "⛔ HARD RULES (always follow, no exceptions):", "  [P0] Never push without the owner saying yes."];

describe("P2-1 briefing render", () => {
  it("protocol text is ≤ 1,300 characters and is the SPEC §2.3 wording", () => {
    assert.ok(RESUME_PROTOCOL_TEXT.length <= 1300, `protocol ${RESUME_PROTOCOL_TEXT.length}`);
    assert.match(RESUME_PROTOCOL_TEXT, /^HANDOFF PROTOCOL — you are resuming someone else's interrupted work\./);
    assert.match(RESUME_PROTOCOL_TEXT, /AGENT_RECALL_RESUME_UNATTENDED=1/);
  });
  it("golden: header + banner and protocol OUTSIDE the fence, sections 1a-10 inside, in SPEC order", () => {
    const r = renderResumeBriefing(data(), { format: "text", hardRuleLines: HARD });
    assert.equal(r.cut, false);
    const t = norm(r.text);
    if (process.env.AR_WRITE_GOLDEN === "1") fs.writeFileSync(GOLDEN, t); // reviewed by hand, then committed
    assert.equal(t, fs.readFileSync(GOLDEN, "utf-8"));
    const fenceAt = t.indexOf("⟦agentrecall:memory:N⟧");
    assert.ok(t.indexOf("HANDOFF PROTOCOL") < fenceAt && t.indexOf("⚠ UNVERIFIED") < fenceAt);
    const order = ["HARD RULES", "## GOAL", "## PLAN", "## INTERRUPTED ACTIONS + VERIFY", "## END REASON", "## WORKSPACE", "## FAILED PATHS", "## RECENT STEPS", "## LAST USER INSTRUCTION", "## POINTERS"];
    const idx = order.map((k) => t.indexOf(k));
    assert.deepEqual(idx, [...idx].sort((a, b) => a - b), JSON.stringify(idx));
    assert.ok(idx.every((i) => i > fenceAt));
  });
  it("LOW: the UNVERIFIED banner is never dropped, however long the header line", () => {
    const r = renderResumeBriefing(data({ claim: "x".repeat(400), title: "y".repeat(300) }), { format: "hook" });
    assert.match(r.text, /^[^\n]*\n⚠ UNVERIFIED: below is memory, not fact\. Run the VERIFY list before acting\.\n/);
    assert.ok(r.text.split("\n")[0].length <= 350 - 76);
  });
  it("oversize fixture: hook ≤ 9,500 / text ≤ 12,000; drop order 8 → 7 → done plan → 10 → 9 → 1a; 0/1/2/4/5 never dropped", () => {
    const long = (n, s) => Array.from({ length: n }, (_, i) => `${s} ${i} ${"x".repeat(110)}`);
    const big = data({
      plan: [...long(20, "finished step").map((text) => ({ text, status: "done" })), { text: "the next step", status: "todo" }],
      failed: long(5, "fail").map((x) => ({ tool: "Bash", in: x, err: "exit=1" })),
      recent: long(12, "step").map((x, i) => ({ ts: `2026-11-30T09:${String(10 + i).padStart(2, "0")}:00.000Z`, ok: true, tool: "Bash", in: x })),
      last_prompt: "y".repeat(500), pointers: long(5, "ptr").map((x) => ["p", x]),
    });
    const hard = ["", "⛔ HARD RULES (always follow, no exceptions):", ...long(120, "rule").map((x) => `  [P0] ${x}`)];
    for (const format of ["hook", "text"]) {
      const r = renderResumeBriefing(big, { format, hardRuleLines: hard });
      assert.ok(r.text.length <= RESUME_MAX_CHARS[format], `${format} ${r.text.length}`);
      assert.equal(r.cut, true);
      for (const keep of ["AgentRecall RESUME — task t_20261130_abcdef", "HANDOFF PROTOCOL", "## GOAL", "## INTERRUPTED ACTIONS + VERIFY", "## END REASON"]) assert.ok(r.text.includes(keep), `${format} lost ${keep}`);
      const order = ["recent steps", "failed paths", "done plan items", "pointers", "last instruction", "HARD RULES"];
      assert.deepEqual(r.dropped, order.slice(0, r.dropped.length), r.dropped.join());
      assert.ok(r.dropped.includes("HARD RULES"), "the 120 long P0s force 1a cuts");
      assert.ok(r.hiddenHardRules > 0);
      assert.match(r.text, /\n⛔ \d+ more HARD RULES did not fit; call session_start\(\) to load them all\.$/);
      assert.match(r.text, /… resume briefing cut to \d+ characters \(dropped: recent steps/);
    }
    // only the recent steps over → only they go, oldest first
    const r2 = renderResumeBriefing(data({ recent: long(12, "step").map((x, i) => ({ ts: `2026-11-30T09:${String(10 + i).padStart(2, "0")}:00.000Z`, ok: true, tool: "Bash", in: x })) }),
      { format: "hook", hardRuleLines: [...HARD, ...long(60, "rule").map((x) => `  [P0] ${x}`)] });
    if (r2.cut) assert.equal(r2.dropped[0], "recent steps");
  });
});

describe("P2-5 VERIFY list", () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-verify-")); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (line) => execFileSync("sh", ["-c", line.split("  #")[0].trim()], { cwd: dir, encoding: "utf-8" }).trim();

  it("the file_write hash command runs on the fixture and tells NOT-applied (pre) from applied (post)", () => {
    // repo-relative path (MED-3: run from the recorded repo root, whatever the agent's cwd)
    const f = path.join(dir, "sub", "a b.txt");
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, "old content\n");
    const pre = fileSha(f);
    fs.writeFileSync(f, "new content\n");
    const post = fileSha(f);
    const open = [{ tool: "Edit", cls: "file_write", in: "sub/a b.txt bytes=12", in_sha: "x", pre_sha: pre, started: "2026-11-30T10:00:00.000Z", orphan_possible: true }];
    const lines = verifyLines(open, [{ tool: "Write", cls: "file_write", in: "sub/a b.txt bytes=12", pre_sha: pre, post_sha: post }], { repoRoot: dir });
    const cmd = lines.find((l) => l.includes("{ sha256sum"));
    assert.ok(cmd, lines.join("\n"));
    assert.equal(run(cmd), post, "applied state → post hash");
    fs.writeFileSync(f, "old content\n");
    assert.equal(run(cmd), pre, "not applied → pre hash");
    const done = lines.find((l) => l.startsWith("- done Write"));
    assert.equal(run(done.slice(done.indexOf("→ ") + 2)), pre);
    // live (hook path): the state is evaluated inline
    assert.match(verifyLines(open, [], { repoRoot: dir, live: true }).join("\n"), /now: == pre → NOT applied/);
    fs.writeFileSync(f, "new content\n");
    assert.match(verifyLines([], [{ tool: "Write", cls: "file_write", in: "sub/a b.txt bytes=12", pre_sha: pre, post_sha: post }], { repoRoot: dir, live: true }).join("\n"), /now: == post → applied/);
  });
  it("MED-3: ~/ paths expand ($HOME, not a quoted ~); repo-relative paths cd to the recorded repo first", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ar-home-"));
    fs.mkdirSync(path.join(home, "proj"), { recursive: true });
    fs.writeFileSync(path.join(home, "proj", "a b.txt"), "home file\n");
    const h = fileSha(path.join(home, "proj", "a b.txt"), "/nonexistent-home");
    const base = { in_sha: "x", started: "2026-11-30T10:00:00.000Z", orphan_possible: true, tool: "Write", cls: "file_write" };
    const homeLine = verifyLines([{ ...base, in: "~/proj/a b.txt bytes=10", pre_sha: "absent" }], []).find((l) => l.includes("sha256sum"));
    assert.match(homeLine, /"\$HOME"\/'proj\/a b\.txt'/);
    assert.equal(execFileSync("sh", ["-c", homeLine.split("  #")[0].trim()], { cwd: dir, env: { ...process.env, HOME: home }, encoding: "utf-8" }).trim(), h);
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "a.txt"), "repo file\n");
    const relLine = verifyLines([{ ...base, in: "src/a.txt bytes=10", pre_sha: "absent" }], [], { repoRoot: dir }).find((l) => l.includes("sha256sum"));
    assert.ok(relLine.trim().startsWith(`( cd '${dir}' && `), relLine); // review 2 LOW: a subshell — the agent's shell cwd stays put
    assert.equal(execFileSync("sh", ["-c", relLine.split("  #")[0].trim()], { cwd: os.tmpdir(), encoding: "utf-8" }).trim(), fileSha(path.join(dir, "src", "a.txt")));
    fs.rmSync(home, { recursive: true, force: true });
  });
  it("MED-3: a bare name not found in the repo is 'path not recorded', never 'NOT applied'; control chars are stripped", () => {
    const base = { in_sha: "x", started: "2026-11-30T10:00:00.000Z", orphan_possible: true, tool: "Write", cls: "file_write" };
    const out = verifyLines([{ ...base, in: "notes.md bytes=5", pre_sha: "absent" }], [], { repoRoot: dir, cwd: dir, live: true }).join("\n");
    assert.match(out, /path not recorded/);
    assert.ok(!/NOT applied\)/.test(out), out);
    const ctl = verifyLines([{ ...base, in: "bad\u0007name\u001b[31m.txt bytes=1", pre_sha: "absent" }], []).join("\n");
    assert.ok(!/[\u0000-\u001f\u007f]/.test(ctl.replace(/\n/g, "")), JSON.stringify(ctl));
  });
  it("exec → runnable pgrep; external → 'check remote state; if impossible, ask'; secret path → git diff, no hash", () => {
    const base = { in_sha: "x", started: "2026-11-30T10:00:00.000Z", orphan_possible: true };
    const lines = verifyLines([
      { ...base, tool: "Bash", cls: "exec", in: "sleep 0.1 && echo (done)" },
      { ...base, tool: "Bash", cls: "external", in: "curl -X POST https://api.example.invalid/deploy" },
      { ...base, tool: "Write", cls: "file_write", in: "<secret-path> bytes=3", pre_sha: "skipped-secret-path" },
    ], []);
    const pg = lines.find((l) => l.trim().startsWith("pgrep"));
    execFileSync("sh", ["-c", `${pg.split("  #")[0].trim()} || true`]); // syntactically valid shell + regex
    assert.ok(lines.some((l) => /external: curl -X POST .* — check remote state; if impossible, ask/.test(l)));
    assert.ok(lines.some((l) => /git diff --stat {2}# secret path/.test(l)));
    assert.ok(!lines.some((l) => /sha256sum '<secret-path>'/.test(l)));
    assert.ok(lines.every((l) => !/sha256sum/.test(l) || /\|\| shasum -a 256/.test(l)), "portable hash command (Linux + macOS)");
  });
});

// ── store-backed selection + read-only ─────────────────────────────────────
const SLUG = "resume-proj";
let root;
function finalizedSession(sid, { end = "killed_mid_tool", agoMs = 3600e3, prompt = "please fix the loader", slug = SLUG, intents = [], open = 0, unknown = 0 } = {}) {
  const ended = new Date(Date.now() - agoMs).toISOString();
  updateActionMeta(sid, () => ({ sid, host: "claude-code", host_session_id: sid, hostname: os.hostname(), host_pid: null, host_pid_start: null, transcript_path: null,
    cwd0: "/home/u/w/repo", git_root: null, worktree: null, project_slug: slug, task_id: null, started: new Date(Date.now() - agoMs - 600e3).toISOString(),
    last_event: ended, finalized_at: ended, end_reason: end, end_signals: ["open-intent"], revision: 1 }));
  appendActionRecord(sid, { ev: "session_start", reason: "startup", ts: new Date(Date.now() - agoMs - 600e3).toISOString() });
  appendActionRecord(sid, { ev: "prompt", in: prompt });
  for (const it of intents) appendActionRecord(sid, it);
  appendActionRecord(sid, { ev: "finalized", reason: end, x: { rev: 1, row: "7", confidence: "high", open, unknown, signals: ["open-intent"] } });
}
const startedOf = (agoMs = 3600e3) => new Date(Date.now() - agoMs - 600e3).toISOString();
function snapshot(dir) {
  const m = {};
  (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else m[path.relative(dir, p)] = crypto.createHash("md5").update(fs.readFileSync(p)).digest("hex"); } })(dir);
  return m;
}

describe("selection + read-only (§2.1, P2-2)", () => {
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-resume-sel-")); setRoot(root); });
  afterEach(() => { resetRoot(); fs.rmSync(root, { recursive: true, force: true }); });

  it("normal / declared:done / > 72 h / other project are not resumable; one candidate → its briefing", () => {
    finalizedSession("s-normal", { end: "normal" });
    finalizedSession("s-old", { agoMs: 73 * 3600e3 });
    finalizedSession("s-other", { slug: "other-proj" });
    assert.equal(sessionStartResume({ slug: SLUG }).kind, "none");
    finalizedSession("s-killed", { intents: [{ ev: "intent", tool: "Bash", cls: "exec", tool_use_id: "tu1", in: "npm run migrate", in_sha: "abababababababab" }] });
    const out = sessionStartResume({ slug: SLUG });
    assert.equal(out.kind, "briefing");
    assert.equal(out.candidates.length, 1);
    assert.equal(out.task_id, out.candidates[0].task_id);
    assert.equal(out.task_id.slice(-6), taskIdForSid("s-killed").slice(-6), "derived from the root sid");
    assert.match(out.text, /^AgentRecall RESUME — task t_\d{8}_[a-z2-7]{6} · please fix the loader · last sid s-killed \(claude-code\) · ended killed_mid_tool/);
    assert.match(out.text, /pgrep -af 'npm run migrate'/);
  });
  // Orchestrator rule 2026-11-30 (RESUMABLE pointer): /clear sessions are never candidates (decision #16 inherits the
  // task); a /exit session (user_exit) only with open actions or an unfinished declared plan.
  it("rule: a session that ended with /clear (cleared) is not resumable", () => {
    finalizedSession("s-cleared", { end: "cleared", open: 1 });
    assert.equal(listResumableTasks({ slug: SLUG }).length, 0);
    assert.equal(sessionStartResume({ slug: SLUG }).kind, "none");
  });
  it("rule: /exit (user_exit) with no open action and no unfinished plan is not resumable", () => {
    finalizedSession("s-exit-clean", { end: "user_exit" });
    assert.equal(listResumableTasks({ slug: SLUG }).length, 0);
  });
  it("rule: /exit (user_exit) with an open or result-unknown action IS resumable", () => {
    finalizedSession("s-exit-open", { end: "user_exit", open: 1 });
    finalizedSession("s-exit-unknown", { end: "user_exit", unknown: 1, prompt: "second" });
    assert.deepEqual(listResumableTasks({ slug: SLUG }).map((c) => c.root_sid).sort(), ["s-exit-open", "s-exit-unknown"]);
  });
  it("rule: /exit (user_exit) with an unfinished declared plan IS resumable; a fully done plan is not", () => {
    finalizedSession("s-exit-plan", { end: "user_exit" });
    const id = taskIdForSid("s-exit-plan", startedOf());
    const rec = (plan) => ({ v: 1, kind: "task", task_id: id, project: SLUG, origin: "session", root_sid: "s-exit-plan", sids: ["s-exit-plan"], worktree: null,
      title: "t", status: "open", created: startedOf(), updated: startedOf(), plan });
    fs.mkdirSync(path.dirname(taskRecordPath(SLUG, id)), { recursive: true });
    fs.writeFileSync(taskRecordPath(SLUG, id), JSON.stringify(rec([{ text: "a", status: "done" }, { text: "b", status: "todo" }])));
    assert.deepEqual(listResumableTasks({ slug: SLUG }).map((c) => c.task_id), [id]);
    fs.writeFileSync(taskRecordPath(SLUG, id), JSON.stringify(rec([{ text: "a", status: "done" }, { text: "b", status: "dropped" }])));
    assert.equal(listResumableTasks({ slug: SLUG }).length, 0);
  });
  it("HIGH-1: the caller's own lease (matched by host pid + start time, no sid) reads 'held by you' / 'tentative'", () => {
    finalizedSession("s-own");
    const id = listResumableTasks({ slug: SLUG })[0].task_id;
    const me = { host: "claude-code", host_session_id: "hook-sid-own", hostname: os.hostname(), host_pid: 777001, host_pid_start: "boot:5" };
    claimLease(SLUG, id, me, { record: false });
    const own = { pid: 777001, start: "boot:5" };
    assert.match(sessionStartResume({ slug: SLUG, ownHost: own }).text, /· claim: held by you\n/);
    assert.ok(!/held by live/.test(sessionStartResume({ slug: SLUG, ownHost: own }).text));
    claimLease(SLUG, id, me, { mode: "tentative", force: true, reason: "test", record: false });
    assert.match(sessionStartResume({ slug: SLUG, ownHost: own }).text, /· claim: (tentative|held by you)\n/);
    assert.doesNotMatch(sessionStartResume({ slug: SLUG, ownHost: { pid: 777001, start: "boot:OTHER" } }).text.split("\n")[0], /claim: (held by you|tentative)/, "same pid, other start time ≠ own");
  });
  for (const end of ["normal", "user_exit"]) {
    it(`HIGH-2: a tentative-only member that ends ${end} does not decide the task — it stays listed`, () => {
      finalizedSession("s-root", { intents: [{ ev: "intent", tool: "Bash", cls: "exec", tool_use_id: "k1", in: "npm run migrate" }] });
      const id = listResumableTasks({ slug: SLUG })[0].task_id;
      ensureTaskRecord(SLUG, { task_id: id, root_sid: "s-root", addSids: ["s-tent"] });
      finalizedSession("s-tent", { end, agoMs: 60e3, prompt: "unrelated question" });
      updateActionMeta("s-tent", (m) => ({ ...m, task_id: id, task_slug: SLUG }));
      appendActionRecord("s-tent", { ev: "claim", reason: "ok", x: { task_id: id, outcome: "claimed", via: "hook-start", tentative: 1 } });
      const c = listResumableTasks({ slug: SLUG });
      assert.equal(c.length, 1);
      assert.equal(c[0].task_id, id);
      assert.equal(c[0].end_reason, "killed_mid_tool");
    });
  }
  for (const end of ["normal", "user_exit"]) {
    it(`review 2 LOW: a member with only an explicit claim (no side effect) that ends ${end} does not decide the task`, () => {
      finalizedSession("s-root2", { intents: [{ ev: "intent", tool: "Bash", cls: "exec", tool_use_id: "k2", in: "npm run migrate" }] });
      const id = listResumableTasks({ slug: SLUG })[0].task_id;
      ensureTaskRecord(SLUG, { task_id: id, root_sid: "s-root2", addSids: ["s-claimer"] });
      finalizedSession("s-claimer", { end, agoMs: 60e3, prompt: "resume it" });
      updateActionMeta("s-claimer", (m) => ({ ...m, task_id: id, task_slug: SLUG }));
      appendActionRecord("s-claimer", { ev: "claim", reason: "ok", x: { task_id: id, outcome: "claimed", via: "hook" } });
      appendActionRecord("s-claimer", { ev: "claim", reason: "ok", x: { task_id: id, outcome: "clear-handover", prev: "x" } });
      const c = listResumableTasks({ slug: SLUG });
      assert.deepEqual(c.map((x) => [x.task_id, x.end_reason]), [[id, "killed_mid_tool"]]);
    });
  }
  it("review 2 LOW: own lease still held by the pre-/clear sid → 'clear pending — yours: claim:true to inherit'", () => {
    finalizedSession("s-cp");
    const id = listResumableTasks({ slug: SLUG })[0].task_id;
    claimLease(SLUG, id, { host: "claude-code", host_session_id: "pre-clear-sid", hostname: os.hostname(), host_pid: 888001, host_pid_start: "boot:8" }, { record: false });
    appendActionRecord("pre-clear-sid", { ev: "session_end", reason: "clear" });
    const t = sessionStartResume({ slug: SLUG, ownHost: { pid: 888001, start: "boot:8" } }).text;
    assert.match(t.split("\n")[0], /· claim: clear pending — yours: claim:true to inherit$/);
    assert.equal(sessionStartResume({ slug: SLUG, task_id: id, claim: true, ownHost: { pid: 888001, start: "boot:8" } }).kind, "briefing", "own clear-pending lease is not pre-refused");
  });
  it("review 3 LOW: no host process found (ownHost null) → the pending note says the binding needs AgentRecall hooks", () => {
    finalizedSession("s-nohost");
    const unknown = sessionStartResume({ slug: SLUG, claim: true, ownHost: null }).text;
    assert.match(unknown, /\nclaim_nonce: [a-z2-7]{16} \(pending — bound by the PostToolUse hook of this call, else by your next side-effect action within 120 s\) \(only if this host runs AgentRecall hooks\)\n/);
    fs.rmSync(claimsDir(), { recursive: true, force: true });
    const hookPath = sessionStartResume({ slug: SLUG, claim: true }).text; // hook path / host known: no caveat
    assert.ok(!/only if this host runs AgentRecall hooks/.test(hookPath));
  });
  it("review 3 LOW: the host lookup runs once per process (cached), however many resume calls", () => {
    _resetOwnHostCacheForTests();
    let calls = 0;
    const tree = { 4101: 4100, 4100: 1 };
    const deps = { platform: "linux", hostname: () => os.hostname(), now: () => Date.now(), kill0: () => {}, readlink: (p) => (p.includes("/4100/") ? "/usr/bin/claude" : "/bin/sh"),
      ps: () => { calls++; return ""; },
      readFile: (p) => {
        calls++;
        if (p.endsWith("boot_id")) return "boot-X\n";
        const pid = Number(/\/proc\/(\d+)\//.exec(p)?.[1]);
        if (p.endsWith("/cmdline")) return pid === 4100 ? "claude\0" : "sh\0-c\0node\0";
        return `${pid} (${pid === 4100 ? "claude" : "sh"}) S ${tree[pid]} 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 777 0 0`;
      } };
    const a = resolveOwnHost(4101, deps);
    assert.deepEqual(a, { pid: 4100, start: "boot-X:777" });
    const before = calls;
    assert.ok(before > 0);
    assert.deepEqual(resolveOwnHost(4101, deps), a);
    assert.equal(calls, before, "second call reads no /proc and spawns no ps");
    _resetOwnHostCacheForTests();
  });
  for (const [server, env] of [["agent-recall", undefined], ["ar", "ar"]]) {
    it(`N-MED-2: a tentative session that calls mcp__${server}__session_start (Pre+Post) stays tentative and does not decide the task${env ? " (AGENT_RECALL_MCP_SERVERS=ar)" : ""}`, () => {
      const prev = process.env.AGENT_RECALL_MCP_SERVERS;
      if (env) process.env.AGENT_RECALL_MCP_SERVERS = env; else delete process.env.AGENT_RECALL_MCP_SERVERS;
      try {
        finalizedSession("s-root3", { intents: [{ ev: "intent", tool: "Bash", cls: "exec", tool_use_id: "k3", in: "npm run migrate" }] });
        const id = listResumableTasks({ slug: SLUG })[0].task_id;
        const sid = "s-tent3";
        updateActionMeta(sid, () => ({ sid, host: "claude-code", host_session_id: sid, hostname: os.hostname(), host_pid: null, host_pid_start: null, transcript_path: null,
          cwd0: "/home/u/w/repo", git_root: null, worktree: null, project_slug: SLUG, task_id: null, started: new Date().toISOString(),
          last_event: new Date().toISOString(), finalized_at: null, end_reason: null, end_signals: [], revision: 0 }));
        appendActionRecord(sid, { ev: "prompt", in: "unrelated question" });
        assert.ok(claimLease(SLUG, id, { host: "claude-code", host_session_id: sid, hostname: os.hostname(), host_pid: null, host_pid_start: null }, { mode: "tentative", via: "hook-start" }).ok);
        const tool = `mcp__${server}__session_start`;
        ingestHookEvent({ session_id: sid, hook_event_name: "PreToolUse", cwd: "/home/u/w/repo", tool_name: tool, tool_use_id: "u1", tool_input: { mode: "resume" } }, { noHostLookup: true });
        ingestHookEvent({ session_id: sid, hook_event_name: "PostToolUse", cwd: "/home/u/w/repo", tool_name: tool, tool_use_id: "u1", tool_input: { mode: "resume" }, tool_response: [{ type: "text", text: "AgentRecall RESUME — …" }] }, { noHostLookup: true });
        assert.equal(readLease(SLUG, id).state, "tentative", "reading the briefing is not a side effect");
        assert.ok(!readActionLog(sid).records.some((r) => r.ev === "intent"), "lifecycle tools write no intent");
        // the session then ends (/exit) without acting → the task is still listed, decided by the killed root
        updateActionMeta(sid, (m) => ({ ...m, finalized_at: new Date().toISOString(), end_reason: "user_exit" }));
        appendActionRecord(sid, { ev: "finalized", reason: "user_exit", x: { rev: 1, open: 0, unknown: 0 } });
        assert.deepEqual(listResumableTasks({ slug: SLUG }).map((c) => [c.task_id, c.end_reason]), [[id, "killed_mid_tool"]]);
      } finally { if (prev === undefined) delete process.env.AGENT_RECALL_MCP_SERVERS; else process.env.AGENT_RECALL_MCP_SERVERS = prev; }
    });
  }
  it("lane A round 3: an intent marked x.unsure (refused construct, classed external) counts as a side effect", () => {
    finalizedSession("s-root4", { intents: [{ ev: "intent", tool: "Bash", cls: "exec", tool_use_id: "k4", in: "npm run migrate" }] });
    const id = listResumableTasks({ slug: SLUG })[0].task_id;
    claimLease(SLUG, id, { host: "claude-code", host_session_id: "s-unsure", hostname: os.hostname(), host_pid: null, host_pid_start: null }, { mode: "tentative", record: false });
    updateActionMeta("s-unsure", () => ({ sid: "s-unsure", host: "claude-code", host_session_id: "s-unsure", hostname: os.hostname(), host_pid: null, host_pid_start: null, transcript_path: null,
      cwd0: "/home/u/w/repo", git_root: null, worktree: null, project_slug: SLUG, task_id: id, task_slug: SLUG, started: new Date().toISOString(),
      last_event: new Date().toISOString(), finalized_at: null, end_reason: null, end_signals: [], revision: 0 }));
    const unsure = { ev: "intent", tool: "Bash", cls: "external", tool_use_id: "q1", in: "eval \"$X\"", x: { unsure: 1 } };
    appendActionRecord("s-unsure", unsure);
    // seam MED-3: a bare intent no longer confirms inside the renewal (the guard has not decided yet) …
    assert.notEqual(renewLeaseForEvent("s-unsure", [unsure]), "confirmed");
    assert.equal(readLease(SLUG, id).state, "tentative");
    // … the step after an allowing guard does, and an x.unsure intent counts as acting
    assert.equal(confirmTentativeClaim("s-unsure"), true);
    assert.equal(readLease(SLUG, id).state, "held");
  });
  it("MED-1: claim on a task a LIVE session holds is refused on the MCP side (no nonce); wording names the binding hook", () => {
    finalizedSession("s-busy");
    const id = listResumableTasks({ slug: SLUG })[0].task_id;
    updateActionMeta("live-holder", () => ({ sid: "live-holder", host: "claude-code", host_session_id: "live-holder", hostname: os.hostname(), host_pid: null, host_pid_start: null,
      transcript_path: null, cwd0: "/home/u/w/repo", git_root: null, worktree: null, project_slug: SLUG, task_id: null, started: new Date().toISOString(),
      last_event: new Date().toISOString(), finalized_at: null, end_reason: null, end_signals: [], revision: 0 }));
    appendActionRecord("live-holder", { ev: "prompt", in: "working" });
    claimLease(SLUG, id, { host: "claude-code", host_session_id: "live-holder", hostname: os.hostname(), host_pid: null, host_pid_start: null }, { record: false });
    // decision #96 review: the MCP side found its host (another process); with no host and no sid the hook decides instead
    const r = sessionStartResume({ slug: SLUG, task_id: id, claim: true, ownHost: { pid: 777003, start: "boot:Z" } });
    assert.equal(r.kind, "error");
    assert.match(r.text, /held by live claude-code live-hol/);
    assert.ok(!fs.existsSync(claimsDir()) || fs.readdirSync(claimsDir()).length === 0);
  });
  it("MED-1/MED-4: the pending note names the binding hook; without hooks the claim is 'degraded' and writes no nonce", () => {
    finalizedSession("s-p");
    const ok = sessionStartResume({ slug: SLUG, claim: true, hooksActive: true });
    assert.match(ok.text, /claim_nonce: [a-z2-7]{16} \(pending — bound by the PostToolUse hook of this call, else by your next side-effect action within 120 s\)/);
    fs.rmSync(claimsDir(), { recursive: true, force: true });
    const deg = sessionStartResume({ slug: SLUG, claim: true, hooksActive: false });
    assert.match(deg.text, /degraded — claim cannot take effect: AgentRecall hooks are not registered in this host/);
    assert.ok(!fs.existsSync(claimsDir()) || fs.readdirSync(claimsDir()).length === 0);
  });
  it("LOW: a lease taken by force shows 'stolen' in the next briefing", () => {
    finalizedSession("s-st");
    const id = listResumableTasks({ slug: SLUG })[0].task_id;
    claimLease(SLUG, id, { host: "claude-code", host_session_id: "victim-1", hostname: os.hostname(), host_pid: null, host_pid_start: null }, { record: false });
    claimLease(SLUG, id, { host: "claude-code", host_session_id: "thief-01", hostname: os.hostname(), host_pid: null, host_pid_start: null }, { force: true, reason: "owner said", record: false });
    assert.match(sessionStartResume({ slug: SLUG, task_id: id }).text, /stolen from victim-1 \(owner said\)/);
  });
  it("several candidates and no selector → a list of ≤ 5, never an auto-pick; task_id / sid select", () => {
    finalizedSession("s-a", { prompt: "first task" });
    finalizedSession("s-b", { prompt: "second task", agoMs: 1800e3 });
    const out = sessionStartResume({ slug: SLUG });
    assert.equal(out.kind, "candidates");
    assert.equal(out.candidates.length, 2);
    assert.match(out.text, /pick one: session_start\(\{mode:"resume", task_id:"<id>"\}\)/);
    const id = out.candidates.find((c) => c.root_sid === "s-a").task_id;
    assert.equal(sessionStartResume({ slug: SLUG, task_id: id }).task_id, id);
    assert.equal(sessionStartResume({ slug: SLUG, sid: "s-b" }).kind, "briefing");
    assert.equal(sessionStartResume({ slug: SLUG, task_id: "t_20200101_aaaaaa" }).kind, "error");
    assert.equal(sessionStartResume({ slug: SLUG, task_id: "../etc" }).kind, "error");
    const ptr = resumablePointerLines(listResumableTasks({ slug: SLUG }));
    assert.ok(ptr.length <= 3);
    assert.match(ptr[0], /^RESUMABLE: 2 interrupted tasks here/);
  });
  it("P2-2: resume without claim leaves the store byte-identical; claim writes exactly one nonce file", () => {
    finalizedSession("s-ro");
    const before = snapshot(root);
    sessionStartResume({ slug: SLUG });
    sessionStartResume({ slug: SLUG, sid: "s-ro" });
    assert.deepEqual(snapshot(root), before);
    const out = sessionStartResume({ slug: SLUG, claim: true });
    assert.match(out.text, /\nclaim_nonce: [a-z2-7]{16} \(pending — bound by the PostToolUse hook of this call/);
    const after = snapshot(root);
    const added = Object.keys(after).filter((k) => !(k in before));
    assert.deepEqual(added, [path.join("claims", `${out.claim_nonce}.json`)]);
    assert.equal(readLease(SLUG, out.task_id), null, "the MCP side never writes the lease");
    assert.equal(fs.statSync(path.join(claimsDir(), `${out.claim_nonce}.json`)).mode & 0o777, 0o600);
    assert.equal(sessionStartResume({ slug: SLUG, claim: true, release: true }).kind, "error");
    assert.equal(sessionStartResume({ slug: SLUG, claim: true, force: true }).kind, "error", "force needs a reason");
  });
});

// ── R-SEAM-review-1: red tests, mirrors in both directions ───────────────────────────────────────────────────
describe("seam review 1 — membership, hooks evidence, protocol text", () => {
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-resume-seam-")); setRoot(root); });
  afterEach(() => { resetRoot(); fs.rmSync(root, { recursive: true, force: true }); });

  it("HIGH: hooksSeenForHost needs an ar-hook event of this host — a full-CLI (3.6.1 registration) session is not enough", () => {
    const own = { pid: 777123, start: "boot:9" };
    ingestHookEvent({ session_id: "h-old", hook_event_name: "SessionStart", source: "startup", cwd: "/tmp" }, { event: "SessionStart", noHostLookup: true });
    updateActionMeta("h-old", (m) => ({ ...m, host_pid: own.pid, host_pid_start: own.start }));
    assert.equal(hooksSeenForHost(own), false, "only hook-start (full CLI) ran");
    ingestHookEvent({ session_id: "h-old", hook_event_name: "PreToolUse", cwd: "/tmp", tool_name: "mcp__agent-recall__session_start", tool_use_id: "t1", tool_input: { mode: "resume", claim: true } },
      { event: "PreToolUse", noHostLookup: true, entry: "ar-hook" });
    assert.equal(hooksSeenForHost(own), true, "ar-hook ran for this host (even for a record-less lifecycle call)");
    assert.equal(hooksSeenForHost({ pid: own.pid, start: "boot:OTHER" }), false, "another process");
  });

  it("MED-2: release:true leaves task.sids and the lineage — the decliner's unrelated work and normal end leave the task listed; mirror: without release it decides", () => {
    finalizedSession("s-root3", { intents: [{ ev: "intent", tool: "Bash", cls: "exec", tool_use_id: "k3", in: "npm run migrate" }] });
    const id = listResumableTasks({ slug: SLUG })[0].task_id;
    const work = (sid) => appendActionRecord(sid, { ev: "intent", tool: "Bash", cls: "exec", tool_use_id: `u-${sid}`, in: "npm run lint:fix" });
    const decline = (sid, release) => {
      finalizedSession(sid, { end: "normal", agoMs: 60e3, prompt: "unrelated question" });
      updateActionMeta(sid, (m) => ({ ...m, task_id: id, task_slug: SLUG }));
      claimLease(SLUG, id, holderForSid(sid), { mode: "tentative", force: true, reason: "test", record: false });
      ensureTaskRecord(SLUG, { task_id: id, root_sid: "s-root3", addSids: [sid] });
      if (!release) { work(sid); return; } // a member that acted on the task
      const rel = writeClaimNonce({ action: "release", task_id: id, slug: SLUG, root_sid: "s-root3" });
      const r = bindClaimFromHook({ session_id: sid, hook_event_name: "PostToolUse", tool_name: "mcp__agent-recall__session_start", tool_use_id: "toolu_rel",
        tool_input: { mode: "resume", release: true }, tool_response: [{ type: "text", text: `claim_nonce: ${rel.nonce}` }] });
      assert.equal(r.release, "released");
      work(sid); // its unrelated work happens AFTER declining (seam-2 MED-2: it never acted while bound)
    };
    decline("s-dec", true);
    assert.ok(!readTaskRecord(SLUG, id).sids.includes("s-dec"), "left the task record");
    assert.ok(!(readTaskLineage(id, SLUG)?.lineage ?? []).includes("s-dec"), "not in the lineage");
    assert.deepEqual(listResumableTasks({ slug: SLUG }).map((c) => [c.task_id, c.end_reason]), [[id, "killed_mid_tool"]]);
    decline("s-stay", false);
    assert.ok(readTaskRecord(SLUG, id).sids.includes("s-stay"));
    assert.deepEqual(listResumableTasks({ slug: SLUG }).map((c) => c.task_id), [], "a member that acted and ended normally decides the task");
  });

  it("MED-4: the P2 protocol names only shipped APIs (no session_end({task}) / end_state); mirror: claim and release are still named", () => {
    for (const t of [RESUME_PROTOCOL_TEXT, resumeProtocolText(false), resumeProtocolText(true)]) {
      assert.doesNotMatch(t, /session_end\(\{task|end_state/);
      assert.match(t, /session_start\(\{mode:"resume", task_id:"<id>", claim:true\}\)/);
      assert.match(t, /release:true/);
    }
  });

  it("LOW 10: one unattended rule renders the protocol line — interactive WAITs for the human; unattended does not", () => {
    assert.match(resumeProtocolText(false), /WAIT for the human/);
    assert.doesNotMatch(resumeProtocolText(true), /WAIT for the human/);
    assert.match(resumeProtocolText(true), /unattended/i);
  });
});

describe("seam-2 LOW-6: the MCP-path protocol line reads the unattended flag a hook stamped into the meta", () => {
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-resume-ua-")); setRoot(root); });
  afterEach(() => { resetRoot(); fs.rmSync(root, { recursive: true, force: true }); });
  it("ingest stamps meta.unattended from the hook's env (1 under claude -p / the env var, 0 otherwise)", () => {
    const prev = process.env.CLAUDE_CODE_ENTRYPOINT;
    try {
      process.env.CLAUDE_CODE_ENTRYPOINT = "sdk-cli";
      ingestHookEvent({ session_id: "ua-1", hook_event_name: "SessionStart", source: "startup", cwd: "/tmp" }, { event: "SessionStart", noHostLookup: true });
      assert.equal(readActionMeta("ua-1").unattended, 1);
      process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
      ingestHookEvent({ session_id: "ua-2", hook_event_name: "SessionStart", source: "startup", cwd: "/tmp" }, { event: "SessionStart", noHostLookup: true });
      assert.equal(readActionMeta("ua-2").unattended, 0);
    } finally { if (prev === undefined) delete process.env.CLAUDE_CODE_ENTRYPOINT; else process.env.CLAUDE_CODE_ENTRYPOINT = prev; }
  });
  it("the briefing for a host whose hook stamped unattended:1 does not WAIT; mirror: unattended:0 WAITs", () => {
    finalizedSession("s-ua-root");
    const own = { pid: 777321, start: "boot:3" };
    const stamp = (v) => updateActionMeta("h-ua", () => ({ sid: "h-ua", host: "claude-code", host_session_id: "h-ua", hostname: os.hostname(), host_pid: own.pid, host_pid_start: own.start,
      transcript_path: null, cwd0: "/tmp", git_root: null, worktree: null, project_slug: SLUG, task_id: null, started: new Date().toISOString(), last_event: new Date().toISOString(),
      finalized_at: null, end_reason: null, end_signals: [], revision: 0, unattended: v }));
    stamp(1);
    assert.doesNotMatch(sessionStartResume({ slug: SLUG, ownHost: own }).text, /WAIT for the human/);
    stamp(0);
    assert.match(sessionStartResume({ slug: SLUG, ownHost: own }).text, /WAIT for the human/);
  });
});

