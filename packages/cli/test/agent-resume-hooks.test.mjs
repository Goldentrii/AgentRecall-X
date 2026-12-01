// agent-resume P1 e2e through the built CLI hooks:
//  P1-2 replay of REAL Claude Code 2.1.332 hook payloads (R2 runs, scrubbed) → intent/result pairing + end_reason
//  P1-3 F1: 3 turns → the finalized card/archive carries turn 3
//  P1-4 F4: a Linux-style git repo cwd resolves a slug, nothing new in _unclaimed
//  P1-7 / P1-10(a,b): SIGKILLed holder → next hook-start finalizes it (killed_mid_tool), idempotent; live idle holder untouched
//  P1-8: stdin never closes → exit 0 + hook-health row; unwritable store → exit 0 + hook-health row
import { after } from "node:test";
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runCli, tmpDir, cleanupTmp } from "./helpers/run-cli.mjs";
import { setRoot, resetRoot, readActionLog, readActionMeta, updateActionMeta, readProcessStart, computeOpenActions } from "agent-recall-core";

after(cleanupTmp);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "dist", "index.js");
const FIX = JSON.parse(fs.readFileSync(path.join(HERE, "..", "..", "core", "test", "fixtures", "agent-resume", "r2-runs.json"), "utf-8"));

const CMD = {
  SessionStart: "hook-start", UserPromptSubmit: "hook-ambient", PreToolUse: "hook-pretool", Stop: "hook-end", SessionEnd: "hook-session-end",
  PostToolUse: "hook-action", PostToolUseFailure: "hook-action", PostToolBatch: "hook-action", StopFailure: "hook-action",
  PreCompact: "hook-action", SubagentStop: "hook-action", PostCompact: "hook-action",
};
function withRoot(root, fn) { setRoot(root); try { return fn(); } finally { resetRoot(); } }
const FAST_TOP = path.join(HERE, "..", "dist", "hook-fast.js");
/** `ar-hook` (the light entry the new registration uses) with an isolated HOME. */
function runFastTop(root, args, stdin) {
  return new Promise((resolve) => {
    const env = { ...process.env, HOME: tmpDir("ar-fast-home-") };
    for (const k of ["CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "SESSION_ID", "AGENT_RECALL_ROOT"]) delete env[k];
    const c = spawn(process.execPath, [FAST_TOP, "--root", root, ...args], { env });
    let stdout = "", stderr = "";
    c.stdout.on("data", (d) => (stdout += d)); c.stderr.on("data", (d) => (stderr += d));
    c.on("close", (code) => resolve({ code, stdout, stderr }));
    c.stdin.end(stdin);
  });
}
const log = (root, sid) => withRoot(root, () => readActionLog(sid).records);
const meta = (root, sid) => withRoot(root, () => readActionMeta(sid));

async function replay(root, runName) {
  const run = FIX[runName];
  const tdir = tmpDir("ar-tr-");
  const sids = [...new Set(run.hooks.map((h) => h.session_id))];
  const tpath = path.join(tdir, `${sids[sids.length - 1]}.jsonl`);
  fs.writeFileSync(tpath, run.transcript.map((r) => JSON.stringify(r)).join("\n") + "\n");
  for (const h of run.hooks) {
    const cmd = CMD[h.hook_event_name];
    if (!cmd) continue;
    // seam review 1 HIGH: PreToolUse goes through `ar-hook` as the `ar hook-settings` registration does (the legacy
    // full-CLI hook-pretool is the 3.6.1 advisory and writes no intent)
    const stdin = JSON.stringify({ ...h, transcript_path: tpath });
    const r = cmd === "hook-pretool" ? await runFastTop(root, ["--project", "replay", cmd], stdin) : await runCli(root, ["--project", "replay", cmd], { stdin });
    assert.equal(r.code, 0, `${runName} ${h.hook_event_name}: ${r.stderr}`);
  }
  return sids;
}
async function waitFor(pred, ms = 4000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (pred()) return true; await new Promise((r) => setTimeout(r, 100)); }
  return pred();
}
const finalize = async (root, sid, extra = []) => JSON.parse((await runCli(root, ["--project", "replay", "finalize", sid, ...extra])).stdout || "{}");

describe("P1-2: replay of real hook payloads", () => {
  for (const [run, want, openN] of [["E1-normal", "normal", 0], ["E7-toolfail", "normal", 0], ["E8-blocked", "normal", 0], ["E3-rate_limit", "rate_limit", 0]]) {
    it(`${run}: SessionEnd → detached finalize → end_reason ${want}, ${openN} open intents`, async () => {
      const root = tmpDir("ar-replay-");
      const [sid] = await replay(root, run);
      const recs = log(root, sid);
      assert.equal(computeOpenActions(recs).length, openN);
      if (!(await waitFor(() => meta(root, sid)?.finalized_at))) await finalize(root, sid); // detached child raced/was slow
      assert.equal(meta(root, sid).end_reason, want);
      for (const intent of recs.filter((r) => r.ev === "intent")) {
        assert.ok(recs.some((r) => r.ev !== "intent" && r.tool_use_id === intent.tool_use_id), `intent ${intent.tool_use_id} closed`);
      }
    });
  }
  it("E2-sigKILL: exactly 1 open intent; no SessionEnd → not finalized while liveness is unknown; --force → killed_mid_tool", async () => {
    const root = tmpDir("ar-replay-");
    const [sid] = await replay(root, "E2-sigKILL");
    assert.equal(computeOpenActions(log(root, sid)).length, 1);
    assert.equal((await finalize(root, sid)).status, "alive", "no host pid → 6 h time-only window → not dead yet");
    const r = await finalize(root, sid, ["--force"]);
    assert.equal(r.status, "finalized");
    assert.equal(r.end_reason, "killed_mid_tool");
  });
});

function transcriptLine(type, text, extra = {}) {
  return JSON.stringify(type === "user"
    ? { type, cwd: "/tmp/x", message: { role: "user", content: text }, ...extra }
    : { type, message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text }] }, ...extra });
}

describe("P1-3: F1 — the archive and card describe the LAST turn, not the first", () => {
  it("3 turns, then SessionEnd → finalize → card + archive contain the turn-3 answer; hook-end no longer archives", async () => {
    const root = tmpDir("ar-f1-");
    const sid = "f1f1f1f1-0000-4000-8000-000000000003";
    const tpath = path.join(tmpDir("ar-tr-"), `${sid}.jsonl`);
    fs.writeFileSync(tpath, "");
    for (const n of ["ONE", "TWO", "THREE"]) {
      fs.appendFileSync(tpath, transcriptLine("user", `please do step ${n.toLowerCase()} of the refactor`) + "\n");
      await runCli(root, ["--project", "f1proj", "hook-ambient"], { stdin: JSON.stringify({ session_id: sid, transcript_path: tpath, prompt: `please do step ${n.toLowerCase()} of the refactor`, hook_event_name: "UserPromptSubmit" }) });
      fs.appendFileSync(tpath, transcriptLine("assistant", `TURN-${n}-ANSWER finished step`) + "\n" + JSON.stringify({ type: "system", subtype: "stop_hook_summary" }) + "\n");
      const r = await runCli(root, ["--project", "f1proj", "hook-end"], { stdin: JSON.stringify({ session_id: sid, transcript_path: tpath, hook_event_name: "Stop", last_assistant_message: `TURN-${n}-ANSWER` }) });
      assert.equal(r.code, 0, r.stderr);
    }
    const raw = path.join(root, "projects", "f1proj", "journal", "archive", "raw");
    assert.ok(!fs.existsSync(raw) || fs.readdirSync(raw).length === 0, "Stop alone writes no archive any more");
    assert.equal(log(root, sid).filter((r) => r.ev === "turn_end").length, 3);
    await runCli(root, ["--project", "f1proj", "hook-session-end"], { stdin: JSON.stringify({ session_id: sid, transcript_path: tpath, hook_event_name: "SessionEnd", reason: "prompt_input_exit" }) });
    if (!(await waitFor(() => meta(root, sid)?.finalized_at))) await runCli(root, ["--project", "f1proj", "finalize", sid]);
    assert.equal(meta(root, sid).end_reason, "user_exit");
    const files = fs.readdirSync(raw).filter((f) => f.includes(sid));
    assert.equal(files.length, 1, fs.readdirSync(raw).join(","));
    const archive = fs.readFileSync(path.join(raw, files[0]), "utf-8");
    assert.match(archive, /TURN-THREE-ANSWER/);
    assert.match(archive, /^endReason: user_exit$/m);
    const jdir = path.join(root, "projects", "f1proj", "journal");
    const card = fs.readdirSync(jdir).find((f) => f.includes("--card--"));
    const cardText = fs.readFileSync(path.join(jdir, card), "utf-8");
    assert.match(cardText, /TURN-THREE-ANSWER|step three/);
    assert.match(cardText, /end_reason: user_exit/);
    // idempotent: a second finalize is a no-op
    assert.equal(JSON.parse((await runCli(root, ["--project", "f1proj", "finalize", sid])).stdout).status, "already");
    assert.equal(fs.readdirSync(raw).filter((f) => f.includes(sid)).length, 1);
  });
});

describe("P1-4: F4 — Linux-style path in a git repo resolves a slug", () => {
  it("cwd = <tmp>/home/u/w/repo-f4 (git repo, no ~/Projects) → card under projects/repo-f4, 0 new in _unclaimed", async () => {
    const root = tmpDir("ar-f4-");
    const repo = path.join(tmpDir("ar-f4-home-"), "home", "u", "w", "repo-f4");
    fs.mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q", repo]);
    const sid = "f4f4f4f4-0000-4000-8000-000000000004";
    const tpath = path.join(tmpDir("ar-tr-"), `${sid}.jsonl`);
    fs.writeFileSync(tpath, [JSON.stringify({ type: "user", cwd: repo, message: { role: "user", content: "fix the flaky parser test" } }),
      JSON.stringify({ type: "assistant", cwd: repo, message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "fixed" }] } })].join("\n") + "\n");
    await runCli(root, ["hook-end"], { stdin: JSON.stringify({ session_id: sid, transcript_path: tpath, cwd: repo, hook_event_name: "Stop" }) });
    await runCli(root, ["hook-session-end"], { stdin: JSON.stringify({ session_id: sid, transcript_path: tpath, cwd: repo, hook_event_name: "SessionEnd", reason: "other" }) });
    if (!(await waitFor(() => meta(root, sid)?.finalized_at))) await runCli(root, ["finalize", sid]);
    assert.ok(fs.existsSync(path.join(root, "projects", "repo-f4", "journal")), `projects: ${fs.existsSync(path.join(root, "projects")) ? fs.readdirSync(path.join(root, "projects")) : "-"}`);
    assert.ok(!fs.existsSync(path.join(root, "_unclaimed")) || fs.readdirSync(path.join(root, "_unclaimed")).filter((d) => !d.startsWith("_")).length === 0);
  });
});

describe("P1-7 / P1-10(a,b): liveness-driven finalize from the next hook-start", () => {
  async function seedHolder(root, sid, holderPid, startOverride) {
    const tpath = path.join(tmpDir("ar-tr-"), `${sid}.jsonl`);
    fs.writeFileSync(tpath, [JSON.stringify({ type: "user", cwd: "/tmp/x", message: { role: "user", content: "run the long build" } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_k", name: "Bash", input: { command: "sleep 600" } }] } })].join("\n") + "\n");
    await runCli(root, ["hook-ambient"], { stdin: JSON.stringify({ session_id: sid, transcript_path: tpath, prompt: "run the long build", hook_event_name: "UserPromptSubmit" }) });
    // seam review 1 HIGH: intents come from `ar-hook` only (the legacy full-CLI hook-pretool is the 3.6.1 advisory)
    await runFastTop(root, ["hook-pretool"], JSON.stringify({ session_id: sid, transcript_path: tpath, hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "toolu_k", tool_input: { command: "sleep 600" } }));
    withRoot(root, () => updateActionMeta(sid, (cur) => ({ ...cur, host_pid: holderPid, host_pid_start: startOverride ?? readProcessStart(holderPid) })));
  }
  it("(a) holder SIGKILLed → the next hook-start finalizes it as killed_mid_tool within its 1 s scan; finalize twice is idempotent", async () => {
    const root = tmpDir("ar-kill-");
    const holder = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    await new Promise((r) => setTimeout(r, 150));
    const sid = "k1k1k1k1-0000-4000-8000-00000000000a";
    await seedHolder(root, sid, holder.pid);
    holder.kill("SIGKILL");
    await new Promise((r) => holder.on("exit", r));
    const t0 = Date.now();
    const r = await runCli(root, ["hook-start"], { stdin: JSON.stringify({ session_id: "other-session-b", source: "startup", hook_event_name: "SessionStart" }) });
    const wall = Date.now() - t0;
    assert.equal(r.code, 0, r.stderr);
    const m = meta(root, sid);
    assert.ok(m.finalized_at, "finalized by the scan, no 10-min wait");
    assert.equal(m.end_reason, "killed_mid_tool");
    const fin = log(root, sid).filter((x) => x.ev === "finalized");
    assert.equal(fin.length, 1);
    assert.equal(fin[0].x.open, 1);
    assert.ok(wall < 5000, `hook-start wall ${wall} ms`);
    assert.equal(JSON.parse((await runCli(root, ["finalize", sid])).stdout).status, "already");
    assert.equal(log(root, sid).filter((x) => x.ev === "finalized").length, 1);
  });
  it("(b) holder alive but idle 2 h → hook-start leaves it alone; finalize without --force refuses", async () => {
    const root = tmpDir("ar-alive-");
    const holder = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    try {
      await new Promise((r) => setTimeout(r, 150));
      const sid = "a1a1a1a1-0000-4000-8000-00000000000b";
      await seedHolder(root, sid, holder.pid);
      const old = new Date(Date.now() - 2 * 3600e3);
      for (const f of fs.readdirSync(path.join(root, "action-log"))) fs.utimesSync(path.join(root, "action-log", f), old, old);
      await runCli(root, ["hook-start"], { stdin: JSON.stringify({ session_id: "other-session-c", source: "startup", hook_event_name: "SessionStart" }) });
      assert.equal(meta(root, sid).finalized_at, null);
      assert.equal(JSON.parse((await runCli(root, ["finalize", sid])).stdout).status, "alive");
    } finally { holder.kill("SIGKILL"); }
  });
  it("(c) pid reused (alive pid, different start time) → finalized as dead", async () => {
    const root = tmpDir("ar-reuse-");
    const sid = "c1c1c1c1-0000-4000-8000-00000000000c";
    await seedHolder(root, sid, process.pid, "boot-x:1");
    await runCli(root, ["hook-start"], { stdin: JSON.stringify({ session_id: "other-session-d", source: "startup", hook_event_name: "SessionStart" }) });
    assert.ok(meta(root, sid).finalized_at);
  });
});

describe("P1-8: error paths exit 0 and are recorded", () => {
  it("stdin that never closes → hook-action exits 0 after the 2 s read timeout, hook-health records it", async () => {
    const root = tmpDir("ar-stdin-");
    const home = tmpDir("ar-home-");
    const child = spawn(process.execPath, [CLI, "--root", root, "hook-action"], { env: { ...process.env, HOME: home }, stdio: ["pipe", "ignore", "ignore"] });
    child.stdin.write('{"session_id":"s-open"');
    const code = await new Promise((r) => child.on("exit", r));
    child.stdin.destroy();
    assert.equal(code, 0);
    assert.match(fs.readFileSync(path.join(root, "hook-health.jsonl"), "utf-8"), /"hook":"hook-stdin"/);
  });
  it("store unwritable (action-log is a file) → ar-hook hook-pretool exits 0, records hook-health action-log", async () => {
    const root = tmpDir("ar-full-");
    fs.writeFileSync(path.join(root, "action-log"), "not a dir");
    const r = await runFastTop(root, ["hook-pretool"], JSON.stringify({ session_id: "s-full", hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t1", tool_input: { command: "make" } }));
    assert.equal(r.code, 0);
    assert.match(fs.readFileSync(path.join(root, "hook-health.jsonl"), "utf-8"), /action-(log|meta)/);
  });
});

describe("P1-6: ar-hook light entry", () => {
  const FAST = path.join(HERE, "..", "dist", "hook-fast.js");
  const runFast = (root, args, stdin) => new Promise((resolve) => {
    const home = tmpDir("ar-fast-home-");
    const env = { ...process.env, HOME: home };
    for (const k of ["CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "SESSION_ID", "AGENT_RECALL_ROOT"]) delete env[k];
    const c = spawn(process.execPath, [FAST, "--root", root, ...args], { env });
    let stdout = "", stderr = "";
    c.stdout.on("data", (d) => (stdout += d)); c.stderr.on("data", (d) => (stderr += d));
    c.on("close", (code) => resolve({ code, stdout, stderr }));
    c.stdin.end(stdin);
  });
  it("hook-pretool writes exactly one intent (also on the danger path that hands over to the full CLI with --no-action)", async () => {
    const root = tmpDir("ar-fast-");
    const mk = (id, command) => JSON.stringify({ session_id: "fast-sid", hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: id, tool_input: { command } });
    assert.equal((await runFast(root, ["hook-pretool"], mk("t1", "make build"))).code, 0);
    assert.equal((await runFast(root, ["hook-pretool"], mk("t2", "git push origin main"))).code, 0);
    const intents = log(root, "fast-sid").filter((r) => r.ev === "intent");
    assert.deepEqual(intents.map((r) => r.tool_use_id), ["t1", "t2"]);
    assert.equal(intents[1].cls, "external");
  });
  it("hook-action records PostToolUse results; empty or broken stdin exits 0", async () => {
    const root = tmpDir("ar-fast-");
    await runFast(root, ["hook-action"], JSON.stringify({ session_id: "fast-sid2", hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "t9", tool_input: { command: "make" }, tool_response: { stdout: "ok" } }));
    assert.equal(log(root, "fast-sid2").filter((r) => r.ev === "result").length, 1);
    assert.equal((await runFast(root, ["hook-action"], "")).code, 0);
    assert.equal((await runFast(root, ["hook-action"], "{not json")).code, 0);
  });
});
