// agent-resume P2 through the built CLI hooks:
//  P2-4 hook-start: startup → ≤ 3 RESUMABLE lines only (decision #1); worktree marker → tentative claim (H3);
//       source "resume" → full briefing (even though the per-sid dedupe lock exists); /clear → lease hand-over (#16);
//       compact → re-injected briefing for a held task; no candidate → output byte-identical to 3.6.1 (golden).
//  P2-6 ar-hook: PostToolUse of mcp__*__session_start binds the claim nonce to the hook session_id (H2);
//       N3 2b: the next side-effect PreToolUse consumes a nonce of THIS session's MCP child only; lease_lost record.
import { after, describe as describeAll, it as itAll } from "node:test";
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runCli, tmpDir, cleanupTmp } from "./helpers/run-cli.mjs";
import * as core from "agent-recall-core";

after(cleanupTmp);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAST = path.join(HERE, "..", "dist", "hook-fast.js");
const GOLDEN = path.join(HERE, "fixtures", "hook-start-startup-3.6.1.txt");
const WRITE = process.env.AR_WRITE_GOLDEN === "1";
const SLUG = "resume-cli";
const norm = (t) => t.replace(/⟦(\/?)agentrecall:memory:[0-9a-f]{16}⟧/g, "⟦$1agentrecall:memory:N⟧").replace(/\d{4}-\d{2}-\d{2}/g, "DATE").replace(/ \[(?:gate|nudge|watch)\]$/gm, " [tier]");
function withRoot(root, fn) { core.setRoot(root); try { return fn(); } finally { core.resetRoot(); } }

function seedStore(root) {
  withRoot(root, () => {
    const dir = path.join(root, "projects", SLUG, "corrections");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "2026-11-27-p0.json"), JSON.stringify({ id: "2026-11-27-p0", date: "2026-11-27", severity: "p0", project: SLUG, rule: "Never push without the owner saying yes.", tags: [], active: true, proof_count: 1, proof_confidence: 1 }));
    core.writeStateCard(SLUG, core.mergeStateCard({ previous: null, session: "s", state: { goal: "Ship B4" } }).card);
  });
}
function gitRepo() {
  const d = tmpDir("ar-repo-");
  execFileSync("git", ["init", "-q", d]);
  return fs.realpathSync(d);
}
/** A finalized, interrupted session of SLUG (killed mid `npm run migrate`). */
function killedSession(root, sid, cwd, over = {}) {
  withRoot(root, () => {
    const ended = new Date(Date.now() - 3600e3).toISOString();
    core.updateActionMeta(sid, () => ({ sid, host: "claude-code", host_session_id: sid, hostname: os.hostname(), host_pid: null, host_pid_start: null, transcript_path: null,
      cwd0: cwd, git_root: cwd, worktree: null, project_slug: SLUG, task_id: null, started: new Date(Date.now() - 4000e3).toISOString(),
      last_event: ended, finalized_at: ended, end_reason: "killed_mid_tool", end_signals: ["open-intent"], revision: 1, ...over }));
    core.appendActionRecord(sid, { ev: "session_start", reason: "startup" });
    core.appendActionRecord(sid, { ev: "prompt", in: "migrate the cache table" });
    core.appendActionRecord(sid, { ev: "intent", tool: "Bash", cls: "exec", tool_use_id: "tu-k", in: "npm run migrate", in_sha: "abababababababab" });
    core.appendActionRecord(sid, { ev: "finalized", reason: "killed_mid_tool", x: { rev: 1, row: "7", confidence: "high", signals: ["open-intent"] } });
  });
  return withRoot(root, () => core.listResumableTasks({ slug: SLUG, includeAll: true }).find((c) => c.sids.includes(sid)));
}
const start = (root, sid, source, cwd, env) => runCli(root, ["--project", SLUG, "hook-start"], { stdin: JSON.stringify({ session_id: sid, source, cwd, hook_event_name: "SessionStart" }), env });
function fast(root, args, payload) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [FAST, "--root", root, ...args], { env: { ...process.env, AGENT_RECALL_ROOT: "" } });
    let out = "", err = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (err += d));
    c.on("close", (code) => resolve({ code, stdout: out, stderr: err }));
    c.stdin.end(JSON.stringify(payload));
  });
}

describeAll("P2-4 hook-start", () => { // the 3.6.1 golden below runs everywhere; the resume tests skip on Windows
  itAll("no resumable task → output byte-identical to 3.6.1 (golden; also the Windows path, decision #80)", async () => {
    const root = tmpDir("ar-p24-g-"); seedStore(root);
    const r = await start(root, "g0g0g0g0-0000-4000-8000-000000000000", "startup", gitRepo());
    assert.equal(r.code, 0, r.stderr);
    if (WRITE) { fs.mkdirSync(path.dirname(GOLDEN), { recursive: true }); fs.writeFileSync(GOLDEN, norm(r.stdout)); return; }
    assert.equal(norm(r.stdout), fs.readFileSync(GOLDEN, "utf-8").replace(/\r\n/g, "\n")); // a Windows checkout may add CR
  });
  it("startup with an interrupted task → cards briefing + ≤ 3 RESUMABLE lines, never the full briefing", async () => {
    if (WRITE) return;
    const root = tmpDir("ar-p24-s-"); seedStore(root);
    const repo = gitRepo();
    killedSession(root, "dead0001-0000-4000-8000-000000000001", repo);
    const r = await start(root, "new00001-0000-4000-8000-000000000001", "startup", repo);
    assert.equal(r.code, 0, r.stderr);
    const golden = fs.readFileSync(GOLDEN, "utf-8").replace(/\r\n/g, "\n");
    const out = norm(r.stdout);
    // LOW (review): the pointer sits right after the preamble, BEFORE the cards fence — inside a 2,000-char preview
    const fenceAt = out.indexOf("⟦agentrecall:memory:N⟧");
    const extra = out.slice(0, fenceAt).trimEnd().split("\n");
    assert.ok(extra.length <= 3, extra.join("\n"));
    assert.match(extra[0], /^RESUMABLE: 1 interrupted task here/);
    assert.match(extra[1], /t_\d{8}_[a-z2-7]{6} · "migrate the cache table" · killed_mid_tool/);
    assert.equal(out.slice(fenceAt), golden, "the cards part is unchanged");
    assert.ok(!/HANDOFF PROTOCOL/.test(r.stdout));
  });
  it("H3: worktree marker → the one resumable task with a dead holder is TENTATIVELY claimed for the new session", async () => {
    if (WRITE) return;
    const root = tmpDir("ar-p24-t-"); seedStore(root);
    const repo = gitRepo();
    const c = killedSession(root, "dead0002-0000-4000-8000-000000000002", repo);
    withRoot(root, () => core.writeWorktreeMarker(repo, { task_id: c.task_id, slug: SLUG, by_sid: "dead0002-0000-4000-8000-000000000002" }));
    assert.ok(fs.existsSync(path.join(repo, ".git", "agent-recall-task")), "marker inside .git (never in the work tree)");
    const sid = "new00002-0000-4000-8000-000000000002";
    const r = await start(root, sid, "startup", repo);
    assert.match(r.stdout, /RESUMABLE \(tentatively claimed for this session\) — run session_start\(\{mode:"resume"\}\) for the briefing, or release:true to decline/);
    const l = withRoot(root, () => core.readLease(SLUG, c.task_id));
    assert.deepEqual([l.state, l.holder.host_session_id], ["tentative", sid]);
  });
  it("H3 negative: the marker's task is held by a LIVE session → no claim, plain pointer", async () => {
    if (WRITE) return;
    const root = tmpDir("ar-p24-n-"); seedStore(root);
    const repo = gitRepo();
    const c = killedSession(root, "dead0003-0000-4000-8000-000000000003", repo);
    withRoot(root, () => {
      core.ensureTaskRecord(SLUG, { task_id: c.task_id, root_sid: c.root_sid });
      core.updateActionMeta("live0003", () => ({ sid: "live0003", host: "claude-code", host_session_id: "live0003", hostname: os.hostname(), host_pid: null, host_pid_start: null, transcript_path: null, cwd0: repo, git_root: repo, worktree: null, project_slug: SLUG, task_id: null, started: new Date().toISOString(), last_event: new Date().toISOString(), finalized_at: null, end_reason: null, end_signals: [], revision: 0 }));
      core.appendActionRecord("live0003", { ev: "prompt", in: "working" });
      assert.equal(core.claimLease(SLUG, c.task_id, core.holderForSid("live0003")).ok, true);
      core.writeWorktreeMarker(repo, { task_id: c.task_id, slug: SLUG, by_sid: "live0003" });
    });
    const r = await start(root, "new00003-0000-4000-8000-000000000003", "startup", repo);
    assert.ok(!/tentatively claimed/.test(r.stdout));
    assert.equal(withRoot(root, () => core.readLease(SLUG, c.task_id)).holder.host_session_id, "live0003");
  });
  it("source 'resume' (claude --resume, same sid, dedupe lock present) → the full resume briefing instead of cards", async () => {
    if (WRITE) return;
    const root = tmpDir("ar-p24-r-"); seedStore(root);
    const repo = gitRepo();
    const sid = "dead0004-0000-4000-8000-000000000004";
    killedSession(root, sid, repo);
    fs.mkdirSync(path.join(root, ".locks"), { recursive: true });
    fs.writeFileSync(path.join(root, ".locks", `${sid}.start`), sid); // the sid's first start already ran
    const r = await start(root, sid, "resume", repo);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^AgentRecall RESUME — task t_\d{8}_[a-z2-7]{6} · migrate the cache table/);
    assert.match(r.stdout, /HANDOFF PROTOCOL/);
    assert.match(r.stdout, /Never push without the owner saying yes/);
    assert.match(r.stdout, /live now: /, "hook path checks the workspace live");
    assert.ok(r.stdout.length <= 9_600);
    assert.ok(!/AgentRecall — resume-cli/.test(r.stdout), "resume replaces cards (L1)");
  });
  it("source 'resume' of a session that ended normally → silent, as before", async () => {
    if (WRITE) return;
    const root = tmpDir("ar-p24-rn-"); seedStore(root);
    const sid = "norm0005-0000-4000-8000-000000000005";
    killedSession(root, sid, gitRepo(), { end_reason: "normal" });
    fs.mkdirSync(path.join(root, ".locks"), { recursive: true });
    fs.writeFileSync(path.join(root, ".locks", `${sid}.start`), sid);
    const r = await start(root, sid, "resume", "/tmp");
    assert.equal(r.stdout, "");
  });
  it("decision #16: /clear inherits the task — lease handed to the new sid inside the lock, briefing with the unbind line", async () => {
    if (WRITE) return;
    const root = tmpDir("ar-p24-c-"); seedStore(root);
    const repo = gitRepo();
    const c = killedSession(root, "dead0006-0000-4000-8000-000000000006", repo);
    const oldSid = "held0006-0000-4000-8000-000000000006";
    withRoot(root, () => {
      core.ensureTaskRecord(SLUG, { task_id: c.task_id, root_sid: c.root_sid });
      core.updateActionMeta(oldSid, () => ({ sid: oldSid, host: "claude-code", host_session_id: oldSid, hostname: os.hostname(), host_pid: process.pid, host_pid_start: core.readProcessStart(process.pid), transcript_path: null, cwd0: repo, git_root: repo, worktree: null, project_slug: SLUG, task_id: null, started: new Date().toISOString(), last_event: new Date().toISOString(), finalized_at: null, end_reason: null, end_signals: [], revision: 0 }));
      core.appendActionRecord(oldSid, { ev: "prompt", in: "continue the migration" });
      assert.equal(core.claimLease(SLUG, c.task_id, core.holderForSid(oldSid)).ok, true);
      core.appendActionRecord(oldSid, { ev: "session_end", reason: "clear" });
    });
    const newSid = "post0006-0000-4000-8000-000000000006";
    // /clear keeps the process: the new sid's meta carries the same host pid + start (MED-2 matches on that)
    withRoot(root, () => core.updateActionMeta(newSid, () => ({ sid: newSid, host: "claude-code", host_session_id: newSid, hostname: os.hostname(), host_pid: process.pid, host_pid_start: core.readProcessStart(process.pid), transcript_path: null, cwd0: "/somewhere/else", git_root: null, worktree: null, project_slug: SLUG, task_id: null, started: new Date().toISOString(), last_event: new Date().toISOString(), finalized_at: null, end_reason: null, end_signals: [], revision: 0 })));
    const r = await start(root, newSid, "clear", repo);
    assert.match(r.stdout, /inherited task t_\d{8}_[a-z2-7]{6} across \/clear — session_start\(\{mode:"resume", release:true\}\) to drop it/);
    const l = withRoot(root, () => core.readLease(SLUG, c.task_id));
    assert.equal(l.holder.host_session_id, newSid);
    assert.equal(l.holder.host_pid, process.pid);
    assert.equal(l.history.at(-1).ev, "clear-handover");
    // compact afterwards → the briefing is re-injected for the held task
    const k = await start(root, newSid, "compact", repo);
    assert.match(k.stdout, /^AgentRecall RESUME — task /);
  });
  it("MED-7: `claude --resume` right after a SIGKILL (own sid never finalized) → briefing from the actions before the new start", async () => {
    if (WRITE) return;
    const root = tmpDir("ar-p24-k-"); seedStore(root);
    const repo = gitRepo();
    const sid = "kill0009-0000-4000-8000-000000000009";
    withRoot(root, () => {
      core.updateActionMeta(sid, () => ({ sid, host: "claude-code", host_session_id: sid, hostname: os.hostname(), host_pid: 2147483646, host_pid_start: "boot:1", transcript_path: null, cwd0: repo, git_root: repo, worktree: null, project_slug: SLUG, task_id: null, started: new Date(Date.now() - 600e3).toISOString(), last_event: new Date().toISOString(), finalized_at: null, end_reason: null, end_signals: [], revision: 0 }));
      core.appendActionRecord(sid, { ev: "session_start", reason: "startup" });
      core.appendActionRecord(sid, { ev: "prompt", in: "migrate the cache table" });
      core.appendActionRecord(sid, { ev: "intent", tool: "Bash", cls: "exec", tool_use_id: "tu-kk", in: "npm run migrate", in_sha: "abababababababab" });
    });
    fs.mkdirSync(path.join(root, ".locks"), { recursive: true });
    fs.writeFileSync(path.join(root, ".locks", `${sid}.start`), sid);
    const r = await start(root, sid, "resume", repo);
    assert.match(r.stdout, /^AgentRecall RESUME — task t_\d{8}_[a-z2-7]{6} · migrate the cache table · last sid kill0009 \(claude-code\) · ended killed_mid_tool/);
    assert.match(r.stdout, /pgrep -af 'npm run migrate'/);
  });
  it("LOW: the F5 hook-health line precedes the resume briefing too", async () => {
    if (WRITE) return;
    const root = tmpDir("ar-p24-f5-"); seedStore(root);
    const repo = gitRepo();
    const sid = "dead0011-0000-4000-8000-000000000011";
    killedSession(root, sid, repo);
    withRoot(root, () => core.recordHookFailure("test-hook", new Error("synthetic failure")));
    fs.mkdirSync(path.join(root, ".locks"), { recursive: true });
    fs.writeFileSync(path.join(root, ".locks", `${sid}.start`), sid);
    const r = await start(root, sid, "resume", repo);
    assert.match(r.stdout, /^⚠️ AgentRecall: \d+ hook failure/);
    assert.match(r.stdout, /\nAgentRecall RESUME — task /);
  });
  // P1-14 (SPEC review 3 #1): a sid that held the task, ended and was finalized (lease released, sid still bound),
  // then `claude --resume <sid>` (same sid, dedupe lock present).
  function finalizedBoundHolder(root, repo, sid) {
    const c = killedSession(root, `root${sid.slice(4)}`, repo);
    withRoot(root, () => {
      core.updateActionMeta(sid, () => ({ sid, host: "claude-code", host_session_id: sid, hostname: os.hostname(), host_pid: 2147483000, host_pid_start: "boot:old", transcript_path: null, cwd0: repo, git_root: repo, worktree: null, project_slug: SLUG, task_id: null, started: new Date(Date.now() - 3000e3).toISOString(), last_event: new Date().toISOString(), finalized_at: null, end_reason: null, end_signals: [], revision: 0 }));
      core.appendActionRecord(sid, { ev: "prompt", in: "migrate the cache table" });
      assert.equal(core.claimLease(SLUG, c.task_id, core.holderForSid(sid)).ok, true);
      core.ensureTaskRecord(SLUG, { task_id: c.task_id, root_sid: c.root_sid, addSids: [sid] });
      core.appendActionRecord(sid, { ev: "intent", tool: "Bash", cls: "exec", tool_use_id: "tq", in: "npm run migrate" });
      core.appendActionRecord(sid, { ev: "session_end", reason: "prompt_input_exit" });
      assert.equal(core.leaseOnFinalize(sid), "released");
      core.updateActionMeta(sid, (m) => ({ ...m, finalized_at: new Date().toISOString(), end_reason: "user_exit" }));
      core.appendActionRecord(sid, { ev: "finalized", reason: "user_exit", x: { rev: 1, open: 1, unknown: 0 } });
    });
    fs.mkdirSync(path.join(root, ".locks"), { recursive: true });
    fs.writeFileSync(path.join(root, ".locks", `${sid}.start`), sid);
    return c;
  }
  it("P1-14: finalize → `--resume` of the same sid → the lease is held by that sid again; an outsider claim without force is refused", async () => {
    if (WRITE) return;
    const root = tmpDir("ar-p114-"); seedStore(root);
    const repo = gitRepo();
    const sid = "s114-0000-4000-8000-000000000114";
    const c = finalizedBoundHolder(root, repo, sid);
    const r = await start(root, sid, "resume", repo);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^AgentRecall RESUME — task t_\d{8}_[a-z2-7]{6} .* · claim: held by you\n/);
    const l = withRoot(root, () => core.readLease(SLUG, c.task_id));
    assert.deepEqual([l.state, l.holder.host_session_id, l.history.at(-1).ev], ["held", sid, "resumed"]);
    const out = withRoot(root, () => core.claimLease(SLUG, c.task_id, { host: "claude-code", host_session_id: "outs0114", hostname: os.hostname(), host_pid: null, host_pid_start: null }));
    assert.deepEqual([out.ok, out.outcome], [false, "refused"]);
  });
  it("P1-14 mirror: an outsider claimed after the finalize → `--resume` does not steal it; the briefing says held by live outsider, STOP", async () => {
    if (WRITE) return;
    const root = tmpDir("ar-p114m-"); seedStore(root);
    const repo = gitRepo();
    const sid = "m114-0000-4000-8000-000000000114";
    const c = finalizedBoundHolder(root, repo, sid);
    withRoot(root, () => {
      core.updateActionMeta("outsider114", () => ({ sid: "outsider114", host: "claude-code", host_session_id: "outsider114", hostname: os.hostname(), host_pid: null, host_pid_start: null, transcript_path: null, cwd0: repo, git_root: repo, worktree: null, project_slug: SLUG, task_id: null, started: new Date().toISOString(), last_event: new Date().toISOString(), finalized_at: null, end_reason: null, end_signals: [], revision: 0 }));
      core.appendActionRecord("outsider114", { ev: "prompt", in: "taking over" });
      assert.equal(core.claimLease(SLUG, c.task_id, core.holderForSid("outsider114")).outcome, "claimed");
    });
    const r = await start(root, sid, "resume", repo);
    assert.match(r.stdout, /· claim: held by live claude-code outsider\n/);
    assert.match(r.stdout, /⛔ task t_\d{8}_[a-z2-7]{6} is held by live claude-code outsider — STOP and report; do not continue it\./);
    assert.equal(withRoot(root, () => core.readLease(SLUG, c.task_id)).holder.host_session_id, "outsider114");
  });
  it("review LOW: a lease that is clear-pending for ANOTHER process → the resumed briefing says STOP too", async () => {
    if (WRITE) return;
    const root = tmpDir("ar-p114c-"); seedStore(root);
    const repo = gitRepo();
    const sid = "c114-0000-4000-8000-000000000114";
    const c = finalizedBoundHolder(root, repo, sid);
    withRoot(root, () => {
      core.updateActionMeta("other114", () => ({ sid: "other114", host: "claude-code", host_session_id: "other114", hostname: os.hostname(), host_pid: 2147483100, host_pid_start: "boot:o", transcript_path: null, cwd0: repo, git_root: repo, worktree: null, project_slug: SLUG, task_id: null, started: new Date().toISOString(), last_event: new Date().toISOString(), finalized_at: null, end_reason: null, end_signals: [], revision: 0 }));
      core.appendActionRecord("other114", { ev: "prompt", in: "work" });
      assert.equal(core.claimLease(SLUG, c.task_id, core.holderForSid("other114")).outcome, "claimed");
      core.appendActionRecord("other114", { ev: "session_end", reason: "clear" }); // other process just ran /clear
    });
    const r = await start(root, sid, "resume", repo);
    assert.match(r.stdout, /⛔ task t_\d{8}_[a-z2-7]{6} is clear pending \(claude-code other114\) — STOP and report; do not continue it\./);
    assert.equal(withRoot(root, () => core.readLease(SLUG, c.task_id)).holder.host_session_id, "other114");
  });
  it("AGENT_RECALL_SESSION_START_MODE=resume → the resume entry instead of cards", async () => {
    if (WRITE) return;
    const root = tmpDir("ar-p24-m-"); seedStore(root);
    const repo = gitRepo();
    killedSession(root, "dead0007-0000-4000-8000-000000000007", repo);
    const r = await start(root, "new00007-0000-4000-8000-000000000007", "startup", repo, { AGENT_RECALL_SESSION_START_MODE: "resume" });
    assert.match(r.stdout, /^AgentRecall RESUME — task /);
    assert.equal(r.stderr.includes("is not cards|full"), false);
  });
});

describe("P2-6 ar-hook claim binding", () => {
  function setup() {
    const root = tmpDir("ar-p26-"); seedStore(root);
    const repo = gitRepo();
    const c = killedSession(root, "dead0010-0000-4000-8000-000000000010", repo);
    return { root, repo, c };
  }
  it("PostToolUse of mcp__agent-recall__session_start binds the nonce to the hook session_id (not the MCP sid)", async () => {
    if (WRITE) return;
    const { root, repo, c } = setup();
    const n = withRoot(root, () => core.writeClaimNonce({ action: "claim", task_id: c.task_id, slug: SLUG, root_sid: c.root_sid, tool_use_id: "toolu_bind_1" }));
    const sid = "hook0010-0000-4000-8000-000000000010";
    const r = await fast(root, ["hook-action", "--event", "PostToolUse"], { session_id: sid, hook_event_name: "PostToolUse", cwd: repo, tool_name: "mcp__agent-recall__session_start", tool_use_id: "toolu_bind_1",
      tool_input: { mode: "resume", claim: true }, tool_response: [{ type: "text", text: `AgentRecall RESUME — …\nclaim_nonce: ${n.nonce} (pending — bound by your next hook event)` }] });
    assert.equal(r.code, 0, r.stderr);
    const l = withRoot(root, () => core.readLease(SLUG, c.task_id));
    assert.equal(l.holder.host_session_id, sid);
    assert.equal(fs.existsSync(path.join(root, "claims", `${n.nonce}.json`)), false);
    assert.ok(fs.readFileSync(path.join(repo, ".git", "agent-recall-task"), "utf-8").includes(c.task_id), "claim writes the worktree marker");
  });
  it("N3 (b)(c): with no PostToolUse binding, the next side-effect PreToolUse consumes ONLY a nonce from its own host's MCP child", async () => {
    if (WRITE) return;
    const { root, repo, c } = setup();
    const sid = "pre00011-0000-4000-8000-000000000011";
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" }); // stands in for this host's MCP server
    try {
      await new Promise((res) => setTimeout(res, 150));
      withRoot(root, () => core.updateActionMeta(sid, () => ({ sid, host: "claude-code", host_session_id: sid, hostname: os.hostname(), host_pid: process.pid, host_pid_start: core.readProcessStart(process.pid), transcript_path: null, cwd0: repo, git_root: repo, worktree: null, project_slug: SLUG, task_id: null, started: new Date().toISOString(), last_event: new Date().toISOString(), finalized_at: null, end_reason: null, end_signals: [], revision: 0 })));
      const other = withRoot(root, () => core.writeClaimNonce({ action: "claim", task_id: c.task_id, slug: SLUG, root_sid: c.root_sid, mcp_pid: process.ppid }));
      const own = withRoot(root, () => core.writeClaimNonce({ action: "claim", task_id: c.task_id, slug: SLUG, root_sid: c.root_sid, mcp_pid: child.pid }));
      const r = await fast(root, ["hook-pretool"], { session_id: sid, hook_event_name: "PreToolUse", cwd: repo, tool_name: "Bash", tool_use_id: "toolu_p1", tool_input: { command: "make build" } });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(withRoot(root, () => core.readLease(SLUG, c.task_id)).holder.host_session_id, sid);
      assert.equal(fs.existsSync(path.join(root, "claims", `${own.nonce}.json`)), false, "own nonce consumed");
      assert.equal(fs.existsSync(path.join(root, "claims", `${other.nonce}.json`)), true, "another session's nonce untouched");
      const recs = withRoot(root, () => core.readActionLog(sid).records);
      assert.ok(recs.some((x) => x.ev === "claim" && x.x?.via === "pretool"));
    } finally { child.kill("SIGKILL"); }
  });
  it("MED-1: the binding hook answers with additionalContext — 'claim REFUSED … STOP' or 'claim bound'", async () => {
    if (WRITE) return;
    const { root, repo, c } = setup();
    withRoot(root, () => {
      core.updateActionMeta("live0013", () => ({ sid: "live0013", host: "claude-code", host_session_id: "live0013", hostname: os.hostname(), host_pid: null, host_pid_start: null, transcript_path: null, cwd0: repo, git_root: repo, worktree: null, project_slug: SLUG, task_id: null, started: new Date().toISOString(), last_event: new Date().toISOString(), finalized_at: null, end_reason: null, end_signals: [], revision: 0 }));
      core.appendActionRecord("live0013", { ev: "prompt", in: "busy" });
      core.claimLease(SLUG, c.task_id, core.holderForSid("live0013"));
    });
    const n = withRoot(root, () => core.writeClaimNonce({ action: "claim", task_id: c.task_id, slug: SLUG, root_sid: c.root_sid }));
    const r = await fast(root, ["hook-action", "--event", "PostToolUse"], { session_id: "hook0013", hook_event_name: "PostToolUse", cwd: repo, tool_name: "mcp__agent-recall__session_start", tool_use_id: "t13", tool_input: {}, tool_response: [{ type: "text", text: `claim_nonce: ${n.nonce}` }] });
    const out = JSON.parse(r.stdout);
    assert.equal(out.hookSpecificOutput.hookEventName, "PostToolUse");
    assert.match(out.hookSpecificOutput.additionalContext, /claim REFUSED — task t_\d{8}_[a-z2-7]{6} is held by live claude-code live0013; STOP/);
  });
  it("MED-4: the full CLI hook-action binds the same way; hook-ambient (UserPromptSubmit) consumes a pending nonce of its own host", async () => {
    if (WRITE) return;
    const { root, repo, c } = setup();
    const n = withRoot(root, () => core.writeClaimNonce({ action: "claim", task_id: c.task_id, slug: SLUG, root_sid: c.root_sid }));
    const r = await runCli(root, ["--project", SLUG, "hook-action", "--event", "PostToolUse"], { stdin: JSON.stringify({ session_id: "full0014", hook_event_name: "PostToolUse", cwd: repo, tool_name: "mcp__agent-recall__session_start", tool_use_id: "t14", tool_input: {}, tool_response: [{ type: "text", text: `claim_nonce: ${n.nonce}` }] }) });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(withRoot(root, () => core.readLease(SLUG, c.task_id)).holder.host_session_id, "full0014");
    assert.match(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /claim bound/);
    withRoot(root, () => core.releaseLease(SLUG, c.task_id, "full0014"));
    const sid = "amb00014-0000-4000-8000-000000000014";
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    try {
      await new Promise((res) => setTimeout(res, 150));
      withRoot(root, () => core.updateActionMeta(sid, () => ({ sid, host: "claude-code", host_session_id: sid, hostname: os.hostname(), host_pid: process.pid, host_pid_start: core.readProcessStart(process.pid), transcript_path: null, cwd0: repo, git_root: repo, worktree: null, project_slug: SLUG, task_id: null, started: new Date().toISOString(), last_event: new Date().toISOString(), finalized_at: null, end_reason: null, end_signals: [], revision: 0 })));
      withRoot(root, () => core.writeClaimNonce({ action: "claim", task_id: c.task_id, slug: SLUG, root_sid: c.root_sid, mcp_pid: child.pid }));
      const a = await runCli(root, ["--project", SLUG, "hook-ambient"], { stdin: JSON.stringify({ session_id: sid, hook_event_name: "UserPromptSubmit", cwd: repo, prompt: "go on" }) });
      assert.equal(a.code, 0, a.stderr);
      assert.equal(withRoot(root, () => core.readLease(SLUG, c.task_id)).holder.host_session_id, sid);
    } finally { child.kill("SIGKILL"); }
  });
  it("MED-6: hook-settings — each session tool hits exactly one PostToolUse group and it is synchronous", async () => {
    if (WRITE) return;
    const r = await runCli(tmpDir("ar-hs-"), ["hook-settings"]);
    const post = JSON.parse(r.stdout).hooks.PostToolUse;
    for (const tool of ["mcp__agent-recall__session_start", "mcp__agent-recall__session_end", "mcp__agent-recall-hosted__session_start", "Bash", "Read", "mcp__agent-recall__recall", "mcp__linear__save_issue"]) {
      const hits = post.filter((g) => new RegExp(g.matcher).test(tool));
      assert.equal(hits.length, 1, `${tool} matches ${hits.length} groups`);
      if (/__session_(start|end)$/.test(tool)) assert.ok(!hits[0].hooks[0].async, `${tool} must bind synchronously`);
    }
  });
  it("lease lost: the old holder's next side-effect PreToolUse writes lease_lost and warns on stderr", async () => {
    if (WRITE) return;
    const { root, repo, c } = setup();
    const a = "olda0012-0000-4000-8000-000000000012", b = "newb0012-0000-4000-8000-000000000012";
    withRoot(root, () => {
      for (const s of [a, b]) {
        core.updateActionMeta(s, () => ({ sid: s, host: "claude-code", host_session_id: s, hostname: os.hostname(), host_pid: null, host_pid_start: null, transcript_path: null, cwd0: repo, git_root: repo, worktree: null, project_slug: SLUG, task_id: null, started: new Date().toISOString(), last_event: new Date().toISOString(), finalized_at: null, end_reason: null, end_signals: [], revision: 0 }));
        core.appendActionRecord(s, { ev: "prompt", in: "x" });
      }
      core.claimLease(SLUG, c.task_id, core.holderForSid(a));
      core.claimLease(SLUG, c.task_id, core.holderForSid(b), { force: true, reason: "owner reassigned" });
    });
    const r = await fast(root, ["hook-pretool"], { session_id: a, hook_event_name: "PreToolUse", cwd: repo, tool_name: "Bash", tool_use_id: "toolu_l1", tool_input: { command: "make deploy-prep" } });
    assert.equal(r.code, 0);
    assert.match(r.stderr, /is now held by claude-code newb0012; stop working on it/);
    assert.ok(withRoot(root, () => core.readActionLog(a).records).some((x) => x.ev === "lease_lost"));
  });
});
