#!/usr/bin/env node
// agent-resume P2: latency of the per-tool-call hooks WITH the P2 work on their path (budget p95 ≤ 120 ms, SPEC §1.3):
//   pretool_bound   — `ar-hook hook-pretool` for a sid bound to a task whose lease it holds (renewal read + nonce scan)
//   post_bound      — `ar-hook hook-action --event PostToolUse` (Bash result) for that sid
//   post_session_tool — PostToolUse of mcp__agent-recall__session_start carrying a claim nonce (the binding path)
// usage: node scripts/agent-resume/resume-hook-latency.mjs [N=200]   (repo root, after `npm run build`)
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const N = Number(process.argv[2] ?? 200);
const FAST = path.resolve("packages/cli/dist/hook-fast.js");
const core = await import(path.resolve("packages/core/dist/index.js"));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-p2lat-"));
const home = fs.mkdtempSync(path.join(os.tmpdir(), "ar-p2lat-home-"));
const env = { ...process.env, HOME: home };
for (const k of ["CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "SESSION_ID", "AGENT_RECALL_ROOT"]) delete env[k];

core.setRoot(root);
const slug = "lat-proj", sid = "lat-bound-0000-4000-8000-000000000001";
const task = core.taskIdForSid("lat-root-0000", new Date().toISOString());
core.ensureTaskRecord(slug, { task_id: task, root_sid: "lat-root-0000" });
core.updateActionMeta(sid, () => ({ sid, host: "claude-code", host_session_id: sid, hostname: os.hostname(), host_pid: null, host_pid_start: null, transcript_path: null,
  cwd0: process.cwd(), git_root: null, worktree: null, project_slug: slug, task_id: null, started: new Date().toISOString(), last_event: new Date().toISOString(),
  finalized_at: null, end_reason: null, end_signals: [], revision: 0 }));
if (!core.claimLease(slug, task, core.holderForSid(sid)).ok) throw new Error("setup claim failed");

function measure(args, inputFor) {
  const ms = [];
  for (let i = 0; i < N; i++) {
    const input = inputFor(i);
    const t0 = process.hrtime.bigint();
    const r = spawnSync(process.execPath, args, { input, env, stdio: ["pipe", "ignore", "ignore"] });
    ms.push(Number(process.hrtime.bigint() - t0) / 1e6);
    if (r.status !== 0) throw new Error(`exit ${r.status}`);
  }
  ms.sort((a, b) => a - b);
  const q = (p) => ms[Math.min(ms.length - 1, Math.ceil(p * ms.length) - 1)].toFixed(1);
  return { n: N, p50: q(0.5), p95: q(0.95), max: ms[ms.length - 1].toFixed(1) };
}
const base = (i, extra) => JSON.stringify({ session_id: sid, cwd: process.cwd(), tool_use_id: `toolu_${i}`, ...extra });
const floor = measure(["-e", ""], () => "");
const pre = measure([FAST, "--root", root, "hook-pretool"], (i) => base(i, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: `npm run build -- --step ${i}` } }));
const post = measure([FAST, "--root", root, "hook-action", "--event", "PostToolUse"], (i) => base(i, { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: `npm run build -- --step ${i}` }, tool_response: { stdout: "ok", exit_code: 0 } }));
const bindHit = (() => {
  const ms = [];
  for (let i = 0; i < N; i++) {
    const n = core.writeClaimNonce({ action: "claim", task_id: task, slug, root_sid: "lat-root-0000" }).nonce;
    const input = base(`h${i}`, { hook_event_name: "PostToolUse", tool_name: "mcp__agent-recall__session_start", tool_input: { mode: "resume", claim: true }, tool_response: [{ type: "text", text: `claim_nonce: ${n}` }] });
    const t0 = process.hrtime.bigint();
    spawnSync(process.execPath, [FAST, "--root", root, "hook-action", "--event", "PostToolUse"], { input, env, stdio: ["pipe", "ignore", "ignore"] });
    ms.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  ms.sort((a, b) => a - b);
  const q = (p) => ms[Math.min(ms.length - 1, Math.ceil(p * ms.length) - 1)].toFixed(1);
  return { n: N, p50: q(0.5), p95: q(0.95), max: ms[ms.length - 1].toFixed(1) };
})();
console.log(JSON.stringify({ node: process.version, load: os.loadavg()[0].toFixed(2), floor_node_e: floor, pretool_bound: pre, post_bound: post,
  post_session_tool_bind: bindHit, lease_holder_is_bound_sid: core.readLease(slug, task).holder?.host_session_id !== undefined, budget_p95_ms: 120 }, null, 1));
fs.rmSync(root, { recursive: true, force: true });
fs.rmSync(home, { recursive: true, force: true });
