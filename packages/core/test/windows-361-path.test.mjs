// Decision #80 (owner-delegated): the agent-resume features are POSIX-only in this release; on Windows the resume
// paths are no-ops and the default paths keep the exact 3.6.1 behaviour. Run through AGENT_RECALL_TEST_PLATFORM=win32
// (core resumeSupported()), each with a POSIX mirror (skipped on a real Windows host).
import { it, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { setRoot, resetRoot, resumeSupported, ingestHookEvent, runRedoGuard, cwdProjectIdentity, pretoolTriggers, pruneActionLogs } from "agent-recall-core";

let root, prev;
const asWindows = () => { process.env.AGENT_RECALL_TEST_PLATFORM = "win32"; };
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-w361-core-")); setRoot(root); prev = process.env.AGENT_RECALL_TEST_PLATFORM; delete process.env.AGENT_RECALL_TEST_PLATFORM; });
afterEach(() => { if (prev === undefined) delete process.env.AGENT_RECALL_TEST_PLATFORM; else process.env.AGENT_RECALL_TEST_PLATFORM = prev; resetRoot(); fs.rmSync(root, { recursive: true, force: true }); });

const pre = (sid, command) => ({ session_id: sid, hook_event_name: "PreToolUse", cwd: root, tool_name: "Bash", tool_use_id: `t-${sid}`, tool_input: { command } });

// The POSIX mirrors need a POSIX host: the switch makes POSIX look like Windows, never the other way round (a real
// Windows runner has no POSIX path). The Windows halves run everywhere.
const MIRROR = process.platform === "win32" && "POSIX mirror needs a POSIX host";

describe("decision #80: one platform gate (resumeSupported)", () => {
  it("Windows: ingest writes nothing, the guard is NONE, pruning does nothing", () => {
    asWindows();
    assert.equal(resumeSupported(), false);
    const ing = ingestHookEvent(pre("win-1", "npm run build"), { noHostLookup: true });
    assert.deepEqual([ing.sid, ing.written], [null, 0]);
    assert.equal(fs.existsSync(path.join(root, "action-log", "win-1.meta.json")), false);
    assert.equal(runRedoGuard(pre("win-1", "npm run build"), { sid: "win-1", records: [{ ev: "intent", cls: "exec", tool: "Bash" }] }).decision, null);
    assert.deepEqual(pruneActionLogs(), { pruned: [], kept: 0 });
  });
  it("mirror (POSIX): ingest writes the intent", { skip: MIRROR }, () => {
    assert.equal(resumeSupported(), true);
    assert.ok(ingestHookEvent(pre("posix-1", "npm run build"), { noHostLookup: true }).written > 0);
  });
  it("Windows: no F4 cwd identity (3.6.1 cwd signal)", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ar-w361-repo-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: repo });
      asWindows();
      assert.equal(cwdProjectIdentity(repo), null);
    } finally { fs.rmSync(repo, { recursive: true, force: true }); }
  });
  it("mirror (POSIX): a git repo outside ~/Projects mints its name", { skip: MIRROR }, () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ar-w361-repo-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: repo });
      assert.equal(cwdProjectIdentity(repo)?.name, path.basename(repo));
    } finally { fs.rmSync(repo, { recursive: true, force: true }); }
  });
  it("Windows: the advisory trigger is the 3.6.1 regex", () => {
    asWindows();
    assert.equal(pretoolTriggers("rm -rf node_modules"), true);
    assert.equal(pretoolTriggers("cat deploy.log"), true);
    assert.equal(pretoolTriggers("ls -la"), false);
  });
  it("mirror (POSIX): the narrowed danger table", { skip: MIRROR }, () => {
    assert.equal(pretoolTriggers("rm -rf node_modules"), false);
    assert.equal(pretoolTriggers("cat deploy.log"), false);
    assert.equal(pretoolTriggers("git push origin main --force"), true);
  });
  it("INFO-5: the test switch only turns resume OFF — on a Windows host no value turns it on", () => {
    const real = Object.getOwnPropertyDescriptor(process, "platform");
    try {
      Object.defineProperty(process, "platform", { ...real, value: "win32" });
      for (const v of [undefined, "", "linux", "darwin"]) {
        if (v === undefined) delete process.env.AGENT_RECALL_TEST_PLATFORM; else process.env.AGENT_RECALL_TEST_PLATFORM = v;
        assert.equal(resumeSupported(), false, `win32 host, switch=${v}`);
      }
      Object.defineProperty(process, "platform", { ...real, value: "linux" });
      delete process.env.AGENT_RECALL_TEST_PLATFORM;
      assert.equal(resumeSupported(), true, "mirror: a POSIX host without the switch");
      process.env.AGENT_RECALL_TEST_PLATFORM = "win32";
      assert.equal(resumeSupported(), false, "mirror: a POSIX host with the switch");
    } finally { Object.defineProperty(process, "platform", real); }
  });
});
