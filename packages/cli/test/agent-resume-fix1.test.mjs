// agent-resume P1 — fix round 1 (lane A review), CLI side. Red-first tests.
import { after } from "node:test";
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpDir, cleanupTmp, runCli } from "./helpers/run-cli.mjs";
import { setRoot, resetRoot, readActionLog, readActionMeta, appendActionRecord, updateActionMeta, acquireSidLock } from "agent-recall-core";
import { finalizeSession, scanAndFinalize } from "../dist/utils/finalize.js";

after(cleanupTmp);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAST = path.join(HERE, "..", "dist", "hook-fast.js");
function withRoot(root, fn) { setRoot(root); try { return fn(); } finally { resetRoot(); } }

function seed(root, sid, { sessionEnd = true } = {}) {
  const tpath = path.join(tmpDir("ar-fx-tr-"), `${sid}.jsonl`);
  fs.writeFileSync(tpath, [JSON.stringify({ type: "user", cwd: "/tmp/x", message: { role: "user", content: "fix the parser" } }),
    JSON.stringify({ type: "assistant", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "fixed" }] } })].join("\n") + "\n");
  withRoot(root, () => {
    appendActionRecord(sid, { ev: "prompt", in: "fix the parser" });
    appendActionRecord(sid, { ev: "turn_end" });
    if (sessionEnd) appendActionRecord(sid, { ev: "session_end", reason: "other" });
    updateActionMeta(sid, () => ({ sid, host: "claude-code", host_session_id: sid, hostname: "h", host_pid: null, host_pid_start: null, transcript_path: tpath,
      cwd0: process.cwd(), git_root: null, worktree: null, project_slug: null, task_id: null, started: new Date().toISOString(), last_event: new Date().toISOString(),
      finalized_at: null, end_reason: null, end_signals: [], revision: 0 }));
  });
  return tpath;
}

describe("M2: the `finalized` record is appended after the archive/card", () => {
  it("finalized.ts >= archive mtime and it is the last record", () => {
    const root = tmpDir("ar-fx-m2-");
    const sid = "m2m2m2m2-0000-4000-8000-000000000002";
    seed(root, sid);
    const r = withRoot(root, () => finalizeSession(sid, { project: "fxproj" }));
    assert.equal(r.status, "finalized");
    const recs = withRoot(root, () => readActionLog(sid).records);
    const fin = recs[recs.length - 1];
    assert.equal(fin.ev, "finalized");
    assert.ok(Date.parse(fin.ts) >= Math.floor(fs.statSync(r.archive).mtimeMs), `${fin.ts} vs ${new Date(fs.statSync(r.archive).mtimeMs).toISOString()}`);
  });
  it("a closing record without meta.finalized_at is repaired (no endless re-scan)", () => {
    const root = tmpDir("ar-fx-m2b-");
    const sid = "m2m2m2m2-0000-4000-8000-00000000000b";
    seed(root, sid);
    withRoot(root, () => appendActionRecord(sid, { ev: "finalized", reason: "normal", x: { rev: 1 } }));
    assert.equal(withRoot(root, () => finalizeSession(sid)).status, "already");
    assert.ok(withRoot(root, () => readActionMeta(sid)).finalized_at);
  });
});

describe("M3: the hook-start scan respects its budget per sid and skips the fingerprint", () => {
  it("budget 0 → nothing finalized; normal budget → finalized without ws", () => {
    const root = tmpDir("ar-fx-m3-");
    const sid = "m3m3m3m3-0000-4000-8000-000000000003";
    seed(root, sid);
    assert.equal(withRoot(root, () => scanAndFinalize({ budgetMs: 0 })).finalized.length, 0);
    assert.equal(withRoot(root, () => scanAndFinalize({ budgetMs: 1000 })).finalized.length, 1);
    const fin = withRoot(root, () => readActionLog(sid).records).find((r) => r.ev === "finalized");
    assert.equal(fin.ws, undefined);
  });
});

describe("LOW: the save-intent checkpoint takes the finalize lock without waiting", () => {
  it("lock held → checkpoint returns locked", () => {
    const root = tmpDir("ar-fx-ck-");
    const sid = "ckckckck-0000-4000-8000-00000000000c";
    seed(root, sid, { sessionEnd: false });
    const rel = withRoot(root, () => acquireSidLock(sid, "finalize"));
    try { assert.equal(withRoot(root, () => finalizeSession(sid, { checkpoint: true })).status, "locked"); } finally { withRoot(root, () => rel()); }
  });
});

describe("M6: ar-hook serves hook-session-end (SessionEnd 1.5 s budget)", () => {
  it("under sh -c: writes session_end, the detached finalizer finalizes, and the hook returns well under 1.5 s", async () => {
    const root = tmpDir("ar-fx-m6-");
    const home = tmpDir("ar-fx-home-");
    const sid = "m6m6m6m6-0000-4000-8000-000000000006";
    const tpath = seed(root, sid, { sessionEnd: false });
    const payload = JSON.stringify({ session_id: sid, transcript_path: tpath, hook_event_name: "SessionEnd", reason: "prompt_input_exit" });
    const t0 = Date.now();
    const code = await new Promise((resolve) => {
      const c = spawn("sh", ["-c", `"${process.execPath}" "${FAST}" --root "${root}" hook-session-end`], { env: { ...process.env, HOME: home }, stdio: ["pipe", "ignore", "ignore"] });
      c.on("exit", resolve); c.stdin.end(payload);
    });
    const wall = Date.now() - t0;
    assert.equal(code, 0);
    assert.ok(wall < 1500, `wall ${wall} ms`);
    assert.ok(withRoot(root, () => readActionLog(sid).records).some((r) => r.ev === "session_end"));
    const t1 = Date.now();
    while (Date.now() - t1 < 8000 && !withRoot(root, () => readActionMeta(sid))?.finalized_at) await new Promise((r) => setTimeout(r, 100));
    assert.equal(withRoot(root, () => readActionMeta(sid)).end_reason, "user_exit");
  });
});
