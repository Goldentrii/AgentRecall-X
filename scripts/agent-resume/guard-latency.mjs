#!/usr/bin/env node
// agent-resume P1-6 / P1-12: latency of the SYNC PreToolUse hook WITH the redo guard, measured on the real hook
// path `sh -c 'node …/hook-fast.js --root <root> hook-pretool'` (Claude Code runs every command hook through sh).
// usage: node scripts/agent-resume/guard-latency.mjs [N=200] [PRIOR_SESSIONS=40] [MB_PER_PRIOR=0] [RUNS=1]
//        (repo root, after `npm run build`). MB_PER_PRIOR pads every prior session's log to that size (ADV item 11:
//        40 sids × 2 MB) with filler records; the guard's G2 reads metas, G1/G3/G4 read capped tails.
//
// Store is pre-populated like a busy workspace: PRIOR_SESSIONS earlier sessions in the SAME git workspace, each
// with ~300 records (intents/results), so the guard's scope scan reads real files. The call mix per round of 20:
//   11 Bash exec (unique) · 3 Write (unique content, real file) · 2 Bash external POST (unique) ·
//   2 first-event calls (new sid → meta create + git roots + host lookup) · 2 G2 hits (repeat of a prior POST)
// Prints p50 / p95 / max overall and per kind, plus the `sh -c 'node -e ""'` floor.
import { spawnSync, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const N = Number(process.argv[2] ?? 200);
const PRIOR = Number(process.argv[3] ?? 40);
const MB_PER = Number(process.argv[4] ?? 0);
const RUNS = Number(process.argv[5] ?? 1);
const FAST = path.resolve("packages/cli/dist/hook-fast.js");
const core = await import(pathToFileURL(path.resolve("packages/core/dist/index.js")).href);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-glat-"));
const home = fs.mkdtempSync(path.join(os.tmpdir(), "ar-glat-home-"));
const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ar-glat-repo-"));
execFileSync("git", ["init", "-q", repo]);
const env = { ...process.env, HOME: home };
for (const k of ["CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "SESSION_ID", "AGENT_RECALL_ROOT", "AGENT_RECALL_GUARD_UNATTENDED"]) delete env[k];

// ── populate: PRIOR sessions × ~300 records in the same workspace ─────────
core.setRoot(root);
const priorPosts = [];
for (let s = 0; s < PRIOR; s++) {
  const sid = `prior-${s}`;
  const base = { session_id: sid, cwd: repo, tool_name: "Bash" };
  for (let i = 0; i < 150; i++) {
    const command = i % 10 === 0 ? `curl -sS -X POST https://api.example.test/v1/items -d n=${s}-${i}` : `npm run build -- --step ${s}-${i}`;
    const id = `toolu_p${s}_${i}`;
    core.ingestHookEvent({ ...base, hook_event_name: "PreToolUse", tool_use_id: id, tool_input: { command } }, { event: "PreToolUse", noHostLookup: true });
    core.ingestHookEvent({ ...base, hook_event_name: "PostToolUse", tool_use_id: id, tool_input: { command }, tool_response: { stdout: "ok" } }, { noHostLookup: true });
    if (i % 10 === 0) priorPosts.push(command);
  }
}
core.resetRoot();
if (MB_PER > 0) {
  // pad each prior log to MB_PER MB (below the 2 MB rotation point when MB_PER = 2) with realistic filler lines
  const filler = (i) => JSON.stringify({ v: 1, ts: new Date(Date.now() - 86400e3).toISOString(), pid: 1, ev: i % 2 ? "result" : "intent", host: "claude-code", tool_use_id: `toolu_f${i}`, tool: "Bash", cls: "exec", in: `npm run build -- --filler ${i} ${"x".repeat(300)}`, in_sha: (i * 7919).toString(16).padStart(16, "0").slice(-16), out: "y".repeat(400) }) + "\n";
  for (let s = 0; s < PRIOR; s++) {
    const f = path.join(root, "action-log", `prior-${s}.jsonl`);
    const target = Math.floor(MB_PER * 1024 * 1024 * 0.95);
    const cur = fs.statSync(f).size;
    const chunk = [];
    let bytes = cur, i = 0;
    while (bytes < target) { const l = filler(s * 100000 + i++); chunk.push(l); bytes += Buffer.byteLength(l); }
    // filler goes BEFORE the real records' tail position? No: append — the real POSTs then sit deep in the file,
    // which is exactly the case where only meta.effects (not a tail scan) can find them.
    fs.appendFileSync(f, chunk.join(""));
  }
}
const storeBytes = fs.readdirSync(path.join(root, "action-log")).reduce((n, f) => n + fs.statSync(path.join(root, "action-log", f)).size, 0);

function time(cmdline, input) {
  const t0 = process.hrtime.bigint();
  const r = spawnSync("sh", ["-c", cmdline], { input, env, stdio: ["pipe", "pipe", "ignore"], encoding: "utf-8" });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  if (r.status !== 0) throw new Error(`exit ${r.status}`);
  return { ms, out: r.stdout };
}
const stats = (arr) => {
  const ms = [...arr].sort((a, b) => a - b);
  const q = (p) => ms[Math.min(ms.length - 1, Math.ceil(p * ms.length) - 1)].toFixed(1);
  return { n: ms.length, p50: q(0.5), p95: q(0.95), max: ms[ms.length - 1].toFixed(1) };
};


const runs = [];
for (let run = 0; run < RUNS; run++) {
const floor = [];
for (let i = 0; i < N; i++) floor.push(time(`${JSON.stringify(process.execPath)} -e ""`, "").ms);
const KINDS = ["exec", "exec", "exec", "exec", "exec", "exec", "exec", "exec", "exec", "exec", "exec", "write", "write", "write", "post", "post", "first", "first", "g2hit", "g2hit"];
const per = {}; const all = []; let decisions = 0; let newSid = run * 1000;
const hookCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(FAST)} --root ${JSON.stringify(root)} hook-pretool`;
for (let i = 0; i < N; i++) {
  const kind = KINDS[i % KINDS.length];
  const sid = kind === "first" ? `fresh-${newSid++}` : "live-session";
  let tool = "Bash", input;
  if (kind === "exec") input = { command: `node scripts/task.mjs --n ${i}` };
  else if (kind === "post") input = { command: `curl -sS -X POST https://api.example.test/v1/new -d n=${i}` };
  // repeats of POSTs from the NEWEST prior sessions (the scope is the 40 most recent sessions of the workspace)
  else if (kind === "g2hit") input = { command: priorPosts[priorPosts.length - 1 - (i % 60)] };
  else if (kind === "first") input = { command: `make step-${i}` };
  else { tool = "Write"; input = { file_path: path.join(repo, `f${i}.txt`), content: `body ${i}` }; }
  const payload = JSON.stringify({ session_id: sid, hook_event_name: "PreToolUse", cwd: repo, tool_name: tool, tool_use_id: `toolu_m${i}`, tool_input: input });
  const r = time(hookCmd, payload);
  if (r.out.includes("permissionDecision")) decisions++;
  (per[kind] ??= []).push(r.ms); all.push(r.ms);
}
runs.push({ floor: stats(floor), all: stats(all), per_kind: Object.fromEntries(Object.entries(per).map(([k, v]) => [k, stats(v)])), decisions });
}
const med = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
console.log(JSON.stringify({
  host: os.hostname().slice(0, 3) + "***", node: process.version, load: os.loadavg()[0].toFixed(2),
  path: "sh -c 'node hook-fast.js --root <root> hook-pretool'", prior_sessions: PRIOR, store_bytes: storeBytes,
  mb_per_prior: MB_PER, runs: RUNS,
  floor_sh_node_e: runs[runs.length - 1].floor, guarded_pretool_all: runs[runs.length - 1].all,
  per_kind: runs[runs.length - 1].per_kind, g2_decisions_printed: runs[runs.length - 1].decisions,
  median_of_runs: { floor_p95: med(runs.map((r) => +r.floor.p95)), pre_p95: med(runs.map((r) => +r.all.p95)) },
  per_run_p95: runs.map((r) => ({ floor: r.floor.p95, pre: r.all.p95, decisions: r.decisions })),
  budget: "SPEC P1-6: pre p95 <= 300 ms and <= floor + 180 ms",
}, null, 1));
for (const d of [root, home, repo]) fs.rmSync(d, { recursive: true, force: true });
