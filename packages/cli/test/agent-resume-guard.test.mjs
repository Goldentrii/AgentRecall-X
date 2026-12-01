// agent-resume P1-12 (c)(d) + 修订 #26 through the BUILT hook entry `ar-hook hook-pretool` (seam review 1 HIGH: the legacy
// full-CLI `ar hook-pretool` is the 3.6.1 advisory only — no guard; see agent-resume-seam.test.mjs):
//  session A runs a successful `curl -X POST`; session B (same workspace, A's liveness unproven → predecessor)
//  repeats it → PreToolUse prints the decision JSON (ask; deny when unattended); a blind retry stays blocked; after a
//  same-origin external_read verify whose batch closed, the retry passes and a guard override is logged. Read-only
//  commands print nothing. A repeated `git push` gets advice only, and stdout stays ONE JSON document.
import { after } from "node:test";
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpDir, cleanupTmp } from "./helpers/run-cli.mjs";
import { setRoot, resetRoot, readActionLog } from "agent-recall-core";

after(cleanupTmp);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAST = path.join(HERE, "..", "dist", "hook-fast.js");
const CLI = path.join(HERE, "..", "dist", "index.js");

function run(entry, root, args, stdin, env = {}) {
  return new Promise((resolve) => {
    const home = tmpDir("ar-guard-home-");
    const base = { ...process.env, HOME: home, USERPROFILE: home };
    for (const k of ["CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "SESSION_ID", "AGENT_RECALL_ROOT", "AGENT_RECALL_GUARD_UNATTENDED", "AGENT_RECALL_RESUME_UNATTENDED", "CLAUDE_CODE_ENTRYPOINT"]) delete base[k]; // review-2 LOW h
    const c = spawn(process.execPath, [entry, "--root", root, ...args], { env: { ...base, ...env } });
    let stdout = "", stderr = "";
    c.stdout.on("data", (d) => (stdout += d)); c.stderr.on("data", (d) => (stderr += d));
    c.on("close", (code) => resolve({ code, stdout, stderr }));
    c.stdin.end(stdin);
  });
}
const records = (root, sid) => { setRoot(root); try { return readActionLog(sid).records; } finally { resetRoot(); } };

const POST = "curl -sS -X POST https://deploy.example.test/api/release -d v=1";
const GET = "curl -sS https://deploy.example.test/api/status";
let n = 0;
function hooks(entry, root, cwd, env) {
  const base = (sid, command, id) => ({ session_id: sid, cwd, tool_name: "Bash", tool_use_id: id, tool_input: { command } });
  const preCmd = entry === FAST ? ["hook-pretool"] : ["--project", "guard-e2e", "hook-pretool"];
  return {
    pre: async (sid, command) => {
      const id = `toolu_g${++n}`;
      const r = await run(entry, root, preCmd, JSON.stringify({ ...base(sid, command, id), hook_event_name: "PreToolUse" }), env);
      assert.equal(r.code, 0, r.stderr);
      return { id, out: r.stdout.trim() ? JSON.parse(r.stdout) : null, raw: r.stdout };
    },
    post: async (sid, command, id) => {
      const r = await run(FAST, root, ["hook-action"], JSON.stringify({ ...base(sid, command, id), hook_event_name: "PostToolUse", tool_response: { stdout: "ok", stderr: "", interrupted: false } }), env);
      assert.equal(r.code, 0, r.stderr);
    },
    batch: async (sid, command, id) => {
      const r = await run(FAST, root, ["hook-action"], JSON.stringify({ session_id: sid, cwd, hook_event_name: "PostToolBatch", tool_calls: [{ tool_name: "Bash", tool_input: { command }, tool_use_id: id, tool_response: "ok" }] }), env);
      assert.equal(r.code, 0, r.stderr);
    },
  };
}

for (const [label, entry] of [["ar-hook", FAST]]) {
  describe(`P1-12 (c)(d) via ${label}`, () => {
    it("repeat of a successful POST → ask; blind retry → ask; GET verify then retry → allowed + override", async () => {
      const root = tmpDir("ar-guard-"), cwd = tmpDir("ar-guard-wd-");
      const h = hooks(entry, root, cwd);
      const a = await h.pre("sess-A", POST);
      assert.equal(a.out, null, "first POST is not stopped");
      await h.post("sess-A", POST, a.id);

      const b1 = await h.pre("sess-B", POST);
      assert.equal(b1.out.hookSpecificOutput.hookEventName, "PreToolUse");
      assert.equal(b1.out.hookSpecificOutput.permissionDecision, "ask");
      assert.match(b1.out.hookSpecificOutput.permissionDecisionReason, /G2.*same external action succeeded/);

      assert.equal((await h.pre("sess-B", POST)).out.hookSpecificOutput.permissionDecision, "ask", "blind retry");
      const v = await h.pre("sess-B", GET);
      assert.equal(v.out, null, "external_read verify prints nothing");
      await h.post("sess-B", GET, v.id);
      await h.batch("sess-B", GET, v.id);
      const b3 = await h.pre("sess-B", POST);
      assert.equal(b3.out, null, "retry after verify passes");
      const g = records(root, "sess-B").filter((r) => r.ev === "guard");
      assert.deepEqual(g.map((r) => `${r.x.rule}:${r.x.decision}${r.x.override ? ":override" : ""}`), ["G2:ask", "G2:ask", "G2:allow:override"]);
    });
    it("unattended → deny; read-only commands print nothing", async () => {
      const root = tmpDir("ar-guard-"), cwd = tmpDir("ar-guard-wd-");
      const h = hooks(entry, root, cwd, { AGENT_RECALL_RESUME_UNATTENDED: "1" });
      const a = await h.pre("sess-A", POST);
      await h.post("sess-A", POST, a.id);
      assert.equal((await h.pre("sess-B", POST)).out.hookSpecificOutput.permissionDecision, "deny");
      for (const c of ["git status", "ls -la", "cat README.md"]) assert.equal((await h.pre("sess-B", c)).raw, "", c);
    });
  });
}

describe("one JSON document on stdout", () => {
  it("a repeated `git push` by a successor gets advice only (no ask) and prints exactly one JSON object", async () => {
    const root = tmpDir("ar-guard-"), cwd = tmpDir("ar-guard-wd-");
    const h = hooks(FAST, root, cwd);
    const a = await h.pre("sess-A", "git push origin feat-x");
    assert.equal(a.raw.trim() === "" || !a.raw.trim().startsWith("{"), true, "no decision on the first push");
    await h.post("sess-A", "git push origin feat-x", a.id);
    const b = await h.pre("sess-B", "git push origin feat-x");
    assert.doesNotThrow(() => JSON.parse(b.raw));
    const o = JSON.parse(b.raw).hookSpecificOutput;
    assert.equal(o.permissionDecision, undefined);
    assert.match(o.additionalContext, /G2/);
  });
});
