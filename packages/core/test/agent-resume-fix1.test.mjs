// agent-resume P1 — fix round 1 (lane A review). One red-first test per finding.
import { beforeEach, afterEach } from "node:test";
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  setRoot, resetRoot, appendActionRecord, readActionLog, updateActionMeta, actionLogPath, serializeActionRecord, ACTION_ROTATE_BYTES,
  wmAppend, rescueOrphanedWorkingMemory, inferEndReason, computeOpenActions, recordsForHookEvent, ingestHookEvent, holderAlive,
  safeSid, resolveSessionProject, lastLifecycleIsEnd, lastActivityIso, pruneActionLogs,
} from "agent-recall-core";

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-fix1-")); setRoot(root); });
afterEach(() => { resetRoot(); fs.rmSync(root, { recursive: true, force: true }); });
const rec = (ev, extra = {}, n = 0) => ({ v: 1, ts: new Date(Date.parse("2026-11-30T10:00:00Z") + n * 1000).toISOString(), pid: 1, ev, ...extra });

describe("H1: WM rescue skips sids with an unfinalized action log (SPEC §1.6-5)", () => {
  it("a live session idle > 1 h with an unfinalized action log gets NO _unclaimed rescue card", () => {
    const sid = "h1h1h1h1-0000-4000-8000-000000000001";
    wmAppend(sid, { ts: new Date().toISOString(), prompt: "please refactor the payment module carefully", cwd: "/home/u/w" });
    appendActionRecord(sid, { ev: "prompt", in: "please refactor" });
    updateActionMeta(sid, () => ({ sid, finalized_at: null, last_event: new Date().toISOString() }));
    const old = new Date(Date.now() - 2 * 3600e3);
    for (const f of fs.readdirSync(path.join(root, "working-memory"))) fs.utimesSync(path.join(root, "working-memory", f), old, old);
    rescueOrphanedWorkingMemory();
    assert.ok(!fs.existsSync(path.join(root, "_unclaimed", sid)), "no rescue card for an action-logged, unfinalized sid");
    assert.ok(fs.existsSync(path.join(root, "working-memory", `${sid}.jsonl`)), "WM kept for the finalizer");
  });
  it("control: a WM-only sid (no action log) is still rescued", () => {
    const sid = "h1h1h1h1-0000-4000-8000-000000000002";
    wmAppend(sid, { ts: new Date().toISOString(), prompt: "please refactor the payment module carefully", cwd: "/home/u/w" });
    const old = new Date(Date.now() - 2 * 3600e3);
    for (const f of fs.readdirSync(path.join(root, "working-memory"))) fs.utimesSync(path.join(root, "working-memory", f), old, old);
    rescueOrphanedWorkingMemory();
    assert.ok(!fs.existsSync(path.join(root, "working-memory", `${sid}.jsonl`)), "rescued and deleted");
  });
});

describe("M1: the rotated copy of the first prompt is tagged and ignored by the window/lifecycle logic", () => {
  it("rotation tags the copy x.rotated_copy=1", () => {
    const sid = "m1m1m1m1-0000-4000-8000-000000000001";
    appendActionRecord(sid, { ev: "prompt", in: "first instruction" });
    const per = Buffer.byteLength(serializeActionRecord({ ev: "result", out: "z".repeat(380) }));
    for (let i = 0; i < Math.ceil(ACTION_ROTATE_BYTES / per) + 5; i++) appendActionRecord(sid, { ev: "result", out: "z".repeat(380) });
    const first = JSON.parse(fs.readFileSync(actionLogPath(sid), "utf-8").split("\n")[0]);
    assert.equal(first.ev, "prompt");
    assert.equal(first.x?.rotated_copy, 1);
  });
  it("a rotated copy after session_end does not reopen the window, lifecycle, or heartbeat", () => {
    const records = [rec("prompt", { in: "a" }, 1), rec("turn_end", {}, 2), rec("session_end", { reason: "prompt_input_exit" }, 3),
      rec("prompt", { in: "a", x: { rotated_copy: 1 } }, 4)];
    assert.equal(lastLifecycleIsEnd(records), true);
    assert.equal(inferEndReason({ records, transcript: [], alive: false }).end_reason, "user_exit");
    assert.equal(lastActivityIso("x", records), records[2].ts);
  });
});

describe("M4: row 7 / open_actions only count intents after the last turn_end", () => {
  it("an unclosed intent from an earlier turn is 'result unknown', not open, and does not make a later idle kill killed_mid_tool", () => {
    const records = [rec("prompt", { in: "a" }, 1), rec("intent", { tool: "Bash", cls: "exec", tool_use_id: "t_old", in: "make", in_sha: "x" }, 2),
      rec("turn_end", {}, 3), rec("prompt", { in: "b" }, 4), rec("turn_end", {}, 5)];
    const r = inferEndReason({ records, transcript: [], alive: false });
    assert.notEqual(r.end_reason, "killed_mid_tool");
    assert.equal(r.open_actions.length, 0);
    assert.deepEqual(r.unknown_actions.map((a) => a.tool_use_id), ["t_old"]);
  });
});

describe("M5: in_sha is keyed (HMAC) and secret paths are not hashed", () => {
  it("ingest writes an in_sha that is NOT the plain sha256 of the input; a 0600 per-install key exists", () => {
    const input = { command: "make build" };
    ingestHookEvent({ session_id: "m5sid", hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t1", tool_input: input }, { noHostLookup: true });
    const [intent] = readActionLog("m5sid").records;
    const plain = crypto.createHash("sha256").update(JSON.stringify({ command: "make build" })).digest("hex").slice(0, 16);
    assert.match(intent.in_sha, /^[0-9a-f]{16}$/);
    assert.notEqual(intent.in_sha, plain);
    const key = path.join(root, ".action-key");
    assert.ok(fs.existsSync(key));
    assert.equal(fs.statSync(key).mode & 0o777, 0o600);
    ingestHookEvent({ session_id: "m5sid", hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t2", tool_input: input }, { noHostLookup: true });
    assert.equal(readActionLog("m5sid").records[1].in_sha, intent.in_sha, "stable for the same input");
  });
  it("a file_write to a secret path records in_sha = skipped-secret-path", () => {
    const [intent] = recordsForHookEvent({ session_id: "s", hook_event_name: "PreToolUse", tool_name: "Write", tool_use_id: "t", tool_input: { file_path: "/home/u/w/.env", content: "A=" + "b" } }, { home: "/home/u" });
    assert.equal(intent.in_sha, "skipped-secret-path");
  });
});

describe("M7: same pid + same start time is alive even if the hostname changed", () => {
  it("hostname flip (macOS network rename) does not make a live holder dead", () => {
    const deps = { platform: "linux", hostname: () => "new-name", now: () => Date.parse("2026-11-30T12:00:00Z"), kill0: () => {},
      readFile: (p) => (p.endsWith("boot_id") ? "B" : "1 (claude) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 42 0 0"), readlink: () => "", ps: () => "" };
    const v = holderAlive({ host_session_id: "s", hostname: "old-name", host_pid: 1234, host_pid_start: "B:42", heartbeat: "2026-11-30T10:00:00Z" }, false, deps);
    assert.equal(v.alive, true);
  });
});

describe("M8: slug minting from a cwd is git-only and never from $HOME / zone roots / dot-dirs", () => {
  let home, oldHome;
  beforeEach(() => { oldHome = process.env.HOME; home = fs.mkdtempSync(path.join(os.tmpdir(), "ar-fix1-home-")); process.env.HOME = home; });
  afterEach(() => { process.env.HOME = oldHome; fs.rmSync(home, { recursive: true, force: true }); });
  const resolveFor = (cwd) => resolveSessionProject(JSON.stringify({ type: "user", cwd, message: { role: "user", content: "hi" } }), "");
  it("a non-git dir under $HOME does not mint a slug", () => {
    const d = path.join(home, "scratchpad-m8"); fs.mkdirSync(d);
    assert.equal(resolveFor(d).slug, "auto");
  });
  it("git repos at $HOME, a zone root or a dot-dir are excluded; a normal repo mints", () => {
    for (const rel of [".claude", "Projects", "Downloads"]) {
      const d = path.join(home, rel); fs.mkdirSync(d, { recursive: true }); execFileSync("git", ["init", "-q", d]);
      assert.equal(resolveFor(d).slug, "auto", rel);
    }
    const ok = path.join(home, "Projects", "repo-m8"); fs.mkdirSync(ok, { recursive: true }); execFileSync("git", ["init", "-q", ok]);
    assert.equal(resolveFor(ok).slug, "repo-m8");
  });
});

describe("LOW", () => {
  it("sids with a dot are rejected", () => { assert.equal(safeSid("a.b"), null); assert.equal(safeSid("abc-123"), "abc-123"); });
  it("bg_open with the same tool_use_id closes the intent; an intent whose bg_open never arrived stays open", () => {
    const pre = { session_id: "s", hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "tb", tool_input: { command: "sleep 60", run_in_background: true } };
    const post = { ...pre, hook_event_name: "PostToolUse", tool_response: { backgroundTaskId: "bg1" } };
    const r1 = [...recordsForHookEvent(pre), ...recordsForHookEvent(post)].map((x, i) => ({ v: 1, ts: `2026-11-30T10:00:0${i}Z`, pid: 1, ...x }));
    assert.deepEqual(computeOpenActions(r1).map((x) => x.ev), ["bg_open"]);
    const r2 = recordsForHookEvent(pre).map((x) => ({ v: 1, ts: "2026-11-30T10:00:00Z", pid: 1, ...x }));
    assert.deepEqual(computeOpenActions(r2).map((x) => x.ev), ["intent"]);
  });
  it("retention also prunes stale .locks/<sid>.start|.end markers", () => {
    const locks = path.join(root, ".locks"); fs.mkdirSync(locks, { recursive: true });
    const old = new Date(Date.parse("2026-10-01T00:00:00Z"));
    for (const f of ["oldsid.start", "oldsid.end"]) { fs.writeFileSync(path.join(locks, f), "x"); fs.utimesSync(path.join(locks, f), old, old); }
    fs.writeFileSync(path.join(locks, "newsid.start"), "x");
    pruneActionLogs({ now: Date.parse("2026-11-30T12:00:00Z") });
    assert.deepEqual(fs.readdirSync(locks).sort(), ["newsid.start"]);
  });
});

describe("M10 support: per-tool first events defer git roots + the host walk to the next enriching event", () => {
  it("PreToolUse-created meta is enriched=false; the next Stop enriches it", () => {
    const sid = "m10m10m1-0000-4000-8000-000000000010";
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ar-fix1-repo-"));
    execFileSync("git", ["init", "-q", repo]);
    ingestHookEvent({ session_id: sid, hook_event_name: "PreToolUse", cwd: repo, tool_name: "Bash", tool_use_id: "t", tool_input: { command: "make" } }, { noHostLookup: true });
    let m = JSON.parse(fs.readFileSync(path.join(root, "action-log", `${sid}.meta.json`), "utf-8"));
    assert.equal(m.enriched, false);
    assert.equal(m.git_root, null);
    ingestHookEvent({ session_id: sid, hook_event_name: "Stop", cwd: repo }, { noHostLookup: true, event: "Stop" });
    m = JSON.parse(fs.readFileSync(path.join(root, "action-log", `${sid}.meta.json`), "utf-8"));
    assert.equal(m.enriched, true);
    assert.equal(fs.realpathSync(m.git_root), fs.realpathSync(repo));
    fs.rmSync(repo, { recursive: true, force: true });
  });
});

describe("in_sha ignores cosmetic keys (orchestrator note; aligned with lane G db94dd0)", () => {
  it("Bash description / timeout / run_in_background do not change in_sha; the command does; Task description too", () => {
    const sha = (tool, input) => recordsForHookEvent({ session_id: "s", hook_event_name: "PreToolUse", tool_name: tool, tool_use_id: "t", tool_input: input })[0].in_sha;
    const a = sha("Bash", { command: "./deploy.sh prod", description: "deploy" });
    assert.equal(sha("Bash", { command: "./deploy.sh prod", description: "retry the deploy", timeout: 600000 }), a);
    assert.equal(sha("Bash", { command: "./deploy.sh prod", run_in_background: true }), a);
    assert.notEqual(sha("Bash", { command: "./deploy.sh staging", description: "deploy" }), a);
    assert.equal(sha("Task", { prompt: "do x", subagent_type: "g", description: "one" }), sha("Task", { prompt: "do x", subagent_type: "g", description: "two" }));
    assert.notEqual(sha("mcp__gh__create_issue", { title: "t", description: "a" }), sha("mcp__gh__create_issue", { title: "t", description: "b" }), "MCP description carries meaning");
  });
});
