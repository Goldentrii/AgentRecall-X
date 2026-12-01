#!/usr/bin/env node
// agent-resume P1-6 (SPEC §6 P1-6 as rewritten 2026-11-30): latency of the synchronous per-tool hooks on the REAL
// path. Claude Code runs every command hook as `sh -c '<command>'`; the registered command uses the ABSOLUTE node
// path (`ar hook-settings`), so each call here is `sh -c '<abs node> <hook-fast.js> …'`.
// Store pre-seeded with 40 historical sessions. 3 runs; per run N mixed side-effect calls (Bash / Write
// alternating) on an existing session: PreToolUse, PostToolUse and their per-call sum. Reported separately (not in
// the p95): first event of a new sid, danger-table commands (rules/corrections check), SessionEnd.
// Floor = `sh -c '<abs node> -e ""'` in the same run. AR_HOOK_TIMING phases (median of 60 calls) at the end.
// usage: node scripts/agent-resume/pretool-latency.mjs [N=200] [RUNS=3]   (repo root, after `npm run build`)
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { removeTree } from "../test-helpers/teardown.mjs";

const N = Number(process.argv[2] ?? 200);
const RUNS = Number(process.argv[3] ?? 3);
const FAST = path.resolve("packages/cli/dist/hook-fast.js");
const NODE = process.execPath;
const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
const home = fs.mkdtempSync(path.join(os.tmpdir(), "ar-latency-home-"));
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ar-latency-work-"));
const env = { ...process.env, HOME: home };
for (const k of ["CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "SESSION_ID", "AGENT_RECALL_ROOT", "AR_HOOK_TIMING"]) delete env[k];

function seedStore(root) {
  const dir = path.join(root, "action-log");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const t0 = Date.now() - 10 * 86400e3;
  for (let s = 0; s < 40; s++) {
    const sid = `hist-${String(s).padStart(2, "0")}-0000-4000-8000-000000000000`;
    const lines = [];
    for (let i = 0; i < 50; i++) {
      const ts = new Date(t0 + s * 3600e3 + i * 1000).toISOString();
      lines.push(JSON.stringify({ v: 1, ts, pid: 1, ev: i % 2 ? "result" : "intent", host: "claude-code", tool_use_id: `toolu_${s}_${i >> 1}`, tool: "Bash", cls: "exec", in: `make step-${i}`, in_sha: (s * 1000 + i).toString(16).padStart(16, "0") }));
    }
    lines.push(JSON.stringify({ v: 1, ts: new Date(t0 + s * 3600e3 + 60e3).toISOString(), pid: 1, ev: "finalized", reason: "normal", x: { rev: 1 } }));
    fs.writeFileSync(path.join(dir, `${sid}.jsonl`), lines.join("\n") + "\n", { mode: 0o600 });
    fs.writeFileSync(path.join(dir, `${sid}.meta.json`), JSON.stringify({ sid, host: "claude-code", host_session_id: sid, hostname: os.hostname(), host_pid: null, host_pid_start: null,
      transcript_path: null, cwd0: work, git_root: null, worktree: null, project_slug: null, task_id: null, started: new Date(t0).toISOString(), last_event: new Date(t0).toISOString(),
      finalized_at: new Date(t0 + s * 3600e3 + 60e3).toISOString(), end_reason: "normal", end_signals: [], revision: 1 }), { mode: 0o600 });
  }
}

function run1(cmdline, input, extraEnv) {
  const t0 = process.hrtime.bigint();
  const r = spawnSync("sh", ["-c", cmdline], { input, env: extraEnv ? { ...env, ...extraEnv } : env, stdio: ["pipe", "ignore", "pipe"] });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  if (r.status !== 0) throw new Error(`exit ${r.status}: ${cmdline}`);
  return { ms, stderr: r.stderr?.toString() ?? "" };
}
// Cleanup never fails a run: the SessionEnd calls start detached finalizers that may still be writing (lane C);
// removeTree (shared with the test suites) waits for them, then removes with retries.

const stats = (arr) => {
  const ms = [...arr].sort((a, b) => a - b);
  const p = (x) => ms[Math.min(ms.length - 1, Math.ceil(x * ms.length) - 1)];
  return { n: ms.length, p50: +p(0.5).toFixed(1), p95: +p(0.95).toFixed(1), max: +ms[ms.length - 1].toFixed(1) };
};
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return +s[Math.floor(s.length / 2)].toFixed(1); };

const tool = (sid, i, ev) => {
  const base = { session_id: sid, hook_event_name: ev, cwd: work, tool_use_id: `toolu_${i}`, transcript_path: path.join(work, "t.jsonl") };
  return i % 2 === 0
    ? { ...base, tool_name: "Bash", tool_input: { command: `npm run build -- --step ${i}`, description: "build" }, ...(ev === "PostToolUse" ? { tool_response: { stdout: "ok ".repeat(50), stderr: "", interrupted: false } } : {}) }
    : { ...base, tool_name: "Write", tool_input: { file_path: path.join(work, `f${i}.txt`), content: "x".repeat(2000) }, ...(ev === "PostToolUse" ? { tool_response: { type: "create" } } : {}) };
};

const runs = [];
let timingRoot;
for (let r = 0; r < RUNS; r++) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-latency-"));
  seedStore(root);
  const hook = (sub) => `${q(NODE)} ${q(FAST)} --root ${q(root)} ${sub}`;
  const sid = `lat-run${r}-0000-4000-8000-000000000000`;
  run1(hook("hook-action"), JSON.stringify({ session_id: sid, hook_event_name: "Stop", cwd: work }), undefined); // session exists (as after SessionStart)
  const floor = [], pre = [], post = [], both = [];
  for (let i = 0; i < N; i++) {
    floor.push(run1(`${q(NODE)} -e ""`, "").ms);
    const a = run1(hook("hook-pretool"), JSON.stringify(tool(sid, i, "PreToolUse"))).ms;
    const b = run1(hook("hook-action"), JSON.stringify(tool(sid, i, "PostToolUse"))).ms;
    pre.push(a); post.push(b); both.push(a + b);
  }
  const first = [], danger = [], end = [];
  for (let i = 0; i < 20; i++) {
    first.push(run1(hook("hook-pretool"), JSON.stringify(tool(`new-${r}-${i}-0000-4000-8000-000000000000`, i * 2, "PreToolUse"))).ms);
    danger.push(run1(hook("hook-pretool"), JSON.stringify({ ...tool(sid, 10000 + i, "PreToolUse"), tool_name: "Bash", tool_input: { command: "git push origin main --force" } })).ms);
    end.push(run1(hook("hook-session-end"), JSON.stringify({ session_id: `end-${r}-${i}-0000-4000-8000-000000000000`, hook_event_name: "SessionEnd", reason: "other", cwd: work })).ms);
  }
  runs.push({ floor: stats(floor), pre: stats(pre), post: stats(post), pre_plus_post: stats(both), first_event: stats(first), danger: stats(danger), session_end: stats(end) });
  if (r === RUNS - 1) timingRoot = root; else await removeTree(root);
}

// per-phase timing (AR_HOOK_TIMING=1), steady-state Bash PreToolUse
const phases = {};
for (let i = 0; i < 60; i++) {
  const { stderr } = run1(`${q(NODE)} ${q(FAST)} --root ${q(timingRoot)} hook-pretool`, JSON.stringify(tool("lat-run0-0000-4000-8000-000000000000", 20000 + i * 2, "PreToolUse")), { AR_HOOK_TIMING: "1" });
  const line = stderr.split("\n").find((l) => l.includes("ar_hook_timing"));
  if (!line) continue;
  for (const [k, v] of Object.entries(JSON.parse(line).ar_hook_timing)) if (typeof v === "number") (phases[k] ??= []).push(v);
}
const phaseMedian = Object.fromEntries(Object.entries(phases).map(([k, v]) => [k, median(v)]));

const med = (key, f = "p95") => median(runs.map((x) => x[key][f]));
const summary = {
  floor_p95: med("floor"), pre_p95: med("pre"), post_p95: med("post"), pre_plus_post_p95: med("pre_plus_post"),
  pre_over_floor_p95: +(med("pre") - med("floor")).toFixed(1),
  first_event_max: Math.max(...runs.map((x) => x.first_event.max)), danger_max: Math.max(...runs.map((x) => x.danger.max)), session_end_max: Math.max(...runs.map((x) => x.session_end.max)),
};
const verdict = {
  pre_p95_le_300: summary.pre_p95 <= 300, pre_over_floor_le_180: summary.pre_over_floor_p95 <= 180, pre_plus_post_le_500: summary.pre_plus_post_p95 <= 500,
  first_event_max_le_1500: summary.first_event_max <= 1500, danger_max_le_1500: summary.danger_max <= 1500,
};
console.log(JSON.stringify({ host: os.hostname().slice(0, 3) + "***", platform: process.platform, node: process.version, load: os.loadavg().map((x) => +x.toFixed(2)),
  via: "sh -c '<abs node> hook-fast.js …'", store: "40 historical sessions", n_per_run: N, runs: RUNS, summary_median_of_runs: summary, verdict, phases_median_ms: phaseMedian, per_run: runs }, null, 1));
await removeTree([timingRoot, home, work]);
