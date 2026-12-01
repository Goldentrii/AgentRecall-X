// agent-resume P1-5 (secret corpus → 0 hits; scrub throw → stub), P1-8 (error paths never throw + recorded),
// P1-13 (50 parallel writers × 20 lines, stale locks), rotation, retention (§1.10).
import { beforeEach, afterEach } from "node:test";
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  setRoot, resetRoot, appendActionRecord, readActionLog, serializeActionRecord, _setActionLogScrubbersForTests, actionLogPath,
  updateActionMeta, readActionMeta, acquireSidLock, pruneActionLogs, ingestHookEvent, ACTION_LINE_MAX_BYTES, ACTION_ROTATE_BYTES,
} from "agent-recall-core";

const CORE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-actionlog-")); setRoot(root); });
afterEach(() => { _setActionLogScrubbersForTests(); resetRoot(); fs.rmSync(root, { recursive: true, force: true }); });

function grepRoot(dir, needles) {
  const hits = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) hits.push(...grepRoot(p, needles));
    else { const t = fs.readFileSync(p, "utf-8"); for (const n of needles) if (t.includes(n)) hits.push(`${p}: ${n.slice(0, 12)}…`); }
  }
  return hits;
}

// Synthetic secrets, assembled at runtime (never a literal token in the repo).
const SECRETS = [
  "sk-ant-api03-" + "Q".repeat(40) + "AbCd",
  "ghp_" + "a1B2c3D4e5".repeat(4).slice(0, 36),
  "AKIA" + "IOSFODNN7EXAMPLQ",
  "xoxb-" + "123456789012-" + "abcdefghijklmnopqrstuvwx",
  "-----BEGIN " + "RSA PRIVATE KEY-----\nMIIE" + "x".repeat(60),
];

describe("scrub on every write (P1-5)", () => {
  it("secrets seeded into Bash commands, stdout, errors and prompts never land under <root>", () => {
    const sid = "sid-secret";
    for (const s of SECRETS) {
      const p = { session_id: sid, cwd: "/home/u/w", tool_use_id: "toolu_1", tool_name: "Bash" };
      ingestHookEvent({ ...p, hook_event_name: "UserPromptSubmit", prompt: `use key ${s} please` }, { noHostLookup: true });
      ingestHookEvent({ ...p, hook_event_name: "PreToolUse", tool_input: { command: `curl -H 'Authorization: Bearer ${s}' https://x.test` } }, { noHostLookup: true });
      ingestHookEvent({ ...p, hook_event_name: "PostToolUse", tool_input: { command: "env" }, tool_response: { stdout: `TOKEN=${s}`, stderr: s } }, { noHostLookup: true });
      ingestHookEvent({ ...p, hook_event_name: "PostToolUseFailure", tool_input: { command: "x" }, error: `failed with ${s}` }, { noHostLookup: true });
      ingestHookEvent({ ...p, hook_event_name: "Stop", last_assistant_message: `the key is ${s}` }, { noHostLookup: true });
    }
    assert.ok(readActionLog(sid).records.length >= 20);
    assert.deepEqual(grepRoot(root, SECRETS.map((s) => (s.includes("\n") ? s.split("\n")[1] : s))), []);
  });
  it("a scrubber that throws produces the stub {v,ts,pid,ev,tool,cls,redacted:true}, never the raw text", () => {
    _setActionLogScrubbersForTests(() => { throw new Error("boom"); });
    appendActionRecord("sid-stub", { ev: "intent", tool: "Bash", cls: "exec", in: "raw " + SECRETS[0], tool_use_id: "toolu_9" });
    const [rec] = readActionLog("sid-stub").records;
    assert.equal(rec.redacted, true);
    assert.equal(rec.tool, "Bash");
    assert.equal(rec.in, undefined);
    assert.ok(!fs.readFileSync(actionLogPath("sid-stub"), "utf-8").includes("raw "));
    _setActionLogScrubbersForTests(undefined, () => { throw new Error("line boom"); });
    appendActionRecord("sid-stub", { ev: "result", tool: "Bash", cls: "exec", out: "x" });
    assert.equal(readActionLog("sid-stub").records[1].redacted, true);
  });
  it("lines are capped at 2,048 B and stay valid JSON", () => {
    const line = serializeActionRecord({ ev: "turn_end", in: "x".repeat(5000), out: "y".repeat(5000), err: "z".repeat(5000), ws: { dirty_paths: Array(10).fill("p".repeat(200)) }, x: { a: "q".repeat(3000) } });
    assert.ok(Buffer.byteLength(line) <= ACTION_LINE_MAX_BYTES);
    assert.equal(JSON.parse(line).ev, "turn_end");
  });
  it("files are 0600 and the dir 0700", () => {
    appendActionRecord("sid-perm", { ev: "prompt", in: "x" });
    assert.equal(fs.statSync(actionLogPath("sid-perm")).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(actionLogPath("sid-perm"))).mode & 0o777, 0o700);
  });
  it("unsafe sids are rejected (no path traversal)", () => {
    assert.equal(appendActionRecord("../../etc/x", { ev: "prompt", in: "x" }), false);
    assert.equal(appendActionRecord("a/b", { ev: "prompt", in: "x" }), false);
  });
});

describe("error paths (P1-8)", () => {
  it("unwritable root: append returns false, never throws, and records a hook failure", () => {
    const ro = path.join(root, "ro");
    fs.mkdirSync(ro);
    fs.writeFileSync(path.join(ro, "action-log"), "a file where the dir should be");
    setRoot(ro);
    assert.equal(appendActionRecord("sid-ro", { ev: "prompt", in: "x" }), false);
    const health = fs.readFileSync(path.join(ro, "hook-health.jsonl"), "utf-8");
    assert.match(health, /"hook":"action-log"/);
  });
});

describe("concurrency (P1-13)", () => {
  it("50 parallel processes × 20 lines on one sid → 1,000 parseable lines, no half lines, valid meta", async () => {
    const script = `
      import { setRoot, ingestHookEvent } from ${JSON.stringify(CORE)};
      setRoot(process.argv[1]);
      for (let i = 0; i < 20; i++) ingestHookEvent({ session_id: "sid-par", hook_event_name: "PreToolUse", cwd: "/home/u/w", tool_name: "Bash",
        tool_use_id: "t" + process.pid + "-" + i, tool_input: { command: "make build-" + i + " " + "x".repeat(i * 50) } }, { noHostLookup: true });`;
    await Promise.all(Array.from({ length: 50 }, () => new Promise((res, rej) => {
      const c = spawn(process.execPath, ["--input-type=module", "-e", script, root], { stdio: "ignore" });
      c.on("exit", (code) => (code === 0 ? res() : rej(new Error("child exit " + code))));
    })));
    const text = fs.readFileSync(actionLogPath("sid-par"), "utf-8");
    const lines = text.split("\n").filter(Boolean);
    assert.equal(lines.length, 1000);
    for (const l of lines) JSON.parse(l);
    assert.equal(readActionLog("sid-par").bad, 0);
    const meta = readActionMeta("sid-par");
    assert.equal(meta.sid, "sid-par");
  });
  it("a stale lock (dead pid, or older than 30 s) is taken over on the next acquire", () => {
    const lockDir = path.join(root, ".locks");
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(path.join(lockDir, "sid-l.meta"), JSON.stringify({ pid: 2147483646, hostname: os.hostname(), ts: new Date().toISOString() }));
    const rel = acquireSidLock("sid-l", "meta");
    assert.ok(rel, "dead-pid lock taken over");
    rel();
    fs.writeFileSync(path.join(lockDir, "sid-l.meta"), JSON.stringify({ pid: process.pid + 1, hostname: "other-host", ts: new Date(Date.now() - 31_000).toISOString() }));
    const rel2 = acquireSidLock("sid-l", "meta");
    assert.ok(rel2, "aged lock taken over");
    assert.equal(acquireSidLock("sid-l", "meta"), null, "a live, fresh lock is NOT taken over");
    rel2();
  });
  it("meta update under a held lock gives up (false) without throwing", () => {
    const rel = acquireSidLock("sid-busy", "meta");
    assert.equal(updateActionMeta("sid-busy", () => ({ sid: "sid-busy" })), false);
    rel();
  });
});

describe("rotation (§1.1 capacity)", () => {
  it("rotates at 2 MB, keeps ≤ 3 segments and copies the first prompt into the new segment", () => {
    const sid = "sid-rot";
    appendActionRecord(sid, { ev: "prompt", in: "the very first instruction" });
    const big = "z".repeat(380);
    const per = Buffer.byteLength(serializeActionRecord({ ev: "result", out: big }));
    const n = Math.ceil((ACTION_ROTATE_BYTES * 3.2) / per);
    for (let i = 0; i < n; i++) appendActionRecord(sid, { ev: "result", out: big });
    assert.ok(fs.existsSync(actionLogPath(sid, 1)));
    assert.ok(fs.existsSync(actionLogPath(sid, 2)));
    assert.ok(!fs.existsSync(actionLogPath(sid, 3)));
    assert.match(fs.readFileSync(actionLogPath(sid), "utf-8").split("\n")[0], /the very first instruction/);
  });
});

describe("retention (§1.10, decision #6: 30 days)", () => {
  it("prunes logs finalized > 30 days ago with a manifest; keeps unfinalized and recent ones", () => {
    const now = Date.parse("2026-11-30T12:00:00Z");
    const mk = (sid, finalized_at) => {
      appendActionRecord(sid, { ev: "prompt", in: "x" });
      updateActionMeta(sid, () => ({ sid, finalized_at, last_event: "2026-10-01T00:00:00Z" }));
    };
    mk("sid-old", "2026-10-30T11:59:00Z"); // 31 days
    mk("sid-new", "2026-11-01T12:00:01Z"); // 28.99 days
    mk("sid-open", null);
    const r = pruneActionLogs({ now });
    assert.deepEqual(r.pruned, ["sid-old"]);
    assert.ok(!fs.existsSync(actionLogPath("sid-old")));
    assert.ok(fs.existsSync(actionLogPath("sid-new")) && fs.existsSync(actionLogPath("sid-open")));
    const manifest = fs.readFileSync(path.join(root, "action-log", "_pruned.jsonl"), "utf-8");
    assert.match(manifest, /"sid":"sid-old"/);
    assert.ok(!manifest.includes('"in"'));
  });
});
