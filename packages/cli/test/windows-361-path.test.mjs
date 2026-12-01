// Decision #80 (owner-delegated): the agent-resume features are POSIX-only in this release; on Windows every resume
// path is a no-op and the default paths keep the exact 3.6.1 behaviour. These tests run the Windows code paths on
// any OS through AGENT_RECALL_TEST_PLATFORM=win32 (core resumeSupported()), with a mirror on the POSIX path (skipped on a
// real Windows host).
//  - hook-start / hook-end: the 3.6.1 bodies — global `.hook-start-lock` / `.hook-end-lock`, the raw archive written
//    at the first Stop, no `action-log/`, no finalizer (`ar finalize` → "unsupported").
//  - ar-hook: no action log, no redo guard (a repeated POST is never stopped); hook-session-end spawns nothing.
//  - the legacy `ar hook-pretool` advisory triggers on the 3.6.1 regex (`rm -rf node_modules` matches it again).
import { it, describe, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpDir, cleanupTmp } from "./helpers/run-cli.mjs";

after(cleanupTmp);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "dist", "index.js");
const FAST = path.join(HERE, "..", "dist", "hook-fast.js");
const WIN = { AGENT_RECALL_TEST_PLATFORM: "win32" };
// The POSIX mirrors need a POSIX host: the switch makes POSIX look like Windows, never the other way round.
const MIRROR = process.platform === "win32" && "POSIX mirror needs a POSIX host";

function run(entry, root, args, stdin, env = {}) {
  return new Promise((resolve) => {
    const home = tmpDir("ar-w361-home-");
    const base = { ...process.env, HOME: home, USERPROFILE: home, ...env };
    for (const k of ["CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "SESSION_ID", "AGENT_RECALL_ROOT", "AGENT_RECALL_RESUME_UNATTENDED", "CLAUDE_CODE_ENTRYPOINT", "AR_AB_ENABLED", "AR_AB_FORCE", "AGENT_RECALL_TEST_PLATFORM"]) if (!(k in env)) delete base[k];
    const c = spawn(process.execPath, [entry, "--root", root, ...args], { env: base });
    let stdout = "", stderr = "";
    c.stdout.on("data", (d) => (stdout += d)); c.stderr.on("data", (d) => (stderr += d));
    c.on("close", (code) => resolve({ code, stdout, stderr }));
    c.stdin.end(stdin);
  });
}
function transcript(sid) {
  const d = tmpDir("ar-w361-tr-");
  const p = path.join(d, `${sid}.jsonl`);
  fs.writeFileSync(p, [
    JSON.stringify({ type: "user", cwd: "/tmp/x", message: { content: "Please refactor the parser module" } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Done — refactored the parser." }] } }),
  ].join("\n") + "\n");
  return p;
}
const rawFiles = (root, slug) => { const d = path.join(root, "projects", slug, "journal", "archive", "raw"); return fs.existsSync(d) ? fs.readdirSync(d) : []; };
const POST = "curl -sS -X POST https://deploy.example.test/api/release -d v=1";
const bash = (sid, command, id, cwd) => JSON.stringify({ session_id: sid, hook_event_name: "PreToolUse", cwd, tool_name: "Bash", tool_use_id: id, tool_input: { command } });

describe("decision #80: the Windows path is 3.6.1", () => {
  it("hook-start + hook-end (Windows): global 3.6.1 locks, the raw archive at the first Stop, no action log; `ar finalize` is unsupported", async () => {
    const root = tmpDir("ar-w361-");
    const sid = "aaaa0001-2345-6789-abcd-ef0123456789";
    const tp = transcript(sid);
    assert.equal((await run(CLI, root, ["--project", "w361", "hook-start"], JSON.stringify({ session_id: sid, source: "startup", transcript_path: tp }), WIN)).code, 0);
    assert.equal(fs.readFileSync(path.join(root, ".hook-start-lock"), "utf-8").trim(), sid);
    assert.equal((await run(CLI, root, ["--project", "w361", "hook-end"], JSON.stringify({ session_id: sid, transcript_path: tp }), WIN)).code, 0);
    assert.equal(fs.readFileSync(path.join(root, ".hook-end-lock"), "utf-8").trim(), `${sid}-end`);
    assert.ok(rawFiles(root, "w361").length >= 1, "3.6.1 archives at the first Stop");
    assert.equal(fs.existsSync(path.join(root, "action-log")), false, "no action log on Windows");
    assert.equal(fs.existsSync(path.join(root, ".locks", `${sid}.start`)), false);
    assert.equal(JSON.parse((await run(CLI, root, ["finalize", sid], "", WIN)).stdout).status, "unsupported");
  });
  it("mirror (POSIX): Stop writes no archive (the finalizer does) and the action log exists", { skip: MIRROR }, async () => {
    const root = tmpDir("ar-w361-p-");
    const sid = "aaaa0002-2345-6789-abcd-ef0123456789";
    const tp = transcript(sid);
    await run(CLI, root, ["--project", "w361p", "hook-start"], JSON.stringify({ session_id: sid, source: "startup", transcript_path: tp }));
    await run(CLI, root, ["--project", "w361p", "hook-end"], JSON.stringify({ session_id: sid, transcript_path: tp }));
    assert.equal(rawFiles(root, "w361p").length, 0);
    assert.equal(fs.existsSync(path.join(root, "action-log")), true);
  });
  /** A POST recorded by session A, then the same POST from session B (unattended): B's PreToolUse output. */
  async function repeatedPost(env) {
    const root = tmpDir("ar-w361-g-"), cwd = tmpDir("ar-w361-wd-");
    await run(FAST, root, ["hook-pretool"], bash("sess-A", POST, "a1", cwd), env);
    await run(FAST, root, ["hook-action"], JSON.stringify({ session_id: "sess-A", cwd, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "a1", tool_input: { command: POST }, tool_response: { stdout: "ok", stderr: "", interrupted: false } }), env);
    return { root, b: await run(FAST, root, ["hook-pretool"], bash("sess-B", POST, "b1", cwd), { ...env, AGENT_RECALL_RESUME_UNATTENDED: "1" }) };
  }
  it("ar-hook (Windows): no intent, no guard — a repeated POST is never stopped", async () => {
    const { root, b } = await repeatedPost(WIN);
    assert.equal(b.stdout, "");
    assert.equal(fs.existsSync(path.join(root, "action-log")), false);
  });
  it("mirror (POSIX): ar-hook stops the repeated POST", { skip: MIRROR }, async () => {
    const { b } = await repeatedPost({});
    assert.equal(JSON.parse(b.stdout).hookSpecificOutput.permissionDecision, "deny");
  });
  /** The legacy full-CLI `ar hook-pretool` on `rm -rf node_modules`, with a matching correction in the store. */
  async function legacyAdvisory(env) {
    const proj = "w361-adv", root = tmpDir("ar-w361-a-");
    const dir = path.join(root, "projects", proj, "corrections");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "2026-08-19-rm-rule.json"), JSON.stringify({ id: "2026-08-19-rm-rule", date: "2026-08-19", severity: "p0", project: proj,
      rule: "never delete node_modules with rm -rf during a release", tags: ["node_modules", "rm"], active: true, authoritative: true, proof_count: 3, proof_confidence: 1 }, null, 2));
    const r = await run(CLI, root, ["--project", proj, "hook-pretool"], JSON.stringify({ tool_input: { command: "rm -rf node_modules" } }), env);
    assert.equal(r.code, 0);
    return r.stdout;
  }
  it("the legacy `ar hook-pretool` advisory triggers on the 3.6.1 regex on Windows (`rm -rf node_modules`)", async () => {
    const out = await legacyAdvisory(WIN);
    assert.match(out, /Pre-action check: rm -rf node_modules/);
  });
  it("mirror (POSIX): the narrowed table does not trigger on `rm -rf node_modules`", { skip: MIRROR }, async () => {
    const out = await legacyAdvisory({});
    assert.doesNotMatch(out, /Pre-action check: rm -rf node_modules/);
  });
  /** The JSON block between a README's markers (a Windows checkout may add CR). */
  const readmeBlock = (marker) => {
    const readme = fs.readFileSync(path.join(HERE, "..", "..", "..", "README.md"), "utf-8").replace(/\r\n/g, "\n");
    const m = new RegExp(`<!-- ${marker}:start -->[\\s\\S]*?\`\`\`json\\n([\\s\\S]*?)\\n\`\`\`[\\s\\S]*?<!-- ${marker}:end -->`).exec(readme);
    assert.ok(m, `README block ${marker}`);
    return JSON.parse(m[1]);
  };
  it("`ar hook-settings` (Windows, seam-4 LOW-2): the README's Windows block — the 3.6.1 block — and the note on stderr", async () => {
    const r = await run(CLI, tmpDir("ar-w361-hs-"), ["hook-settings"], "", WIN);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), readmeBlock("ar-hook-settings-windows"));
    assert.match(r.stderr, /Windows: keep the 3\.6\.1 hook block \(resume is macOS\/Linux only\)/);
    assert.ok(!/ar-hook|hook-session-end/.test(r.stdout), r.stdout);
  });
  it("mirror (POSIX): `ar hook-settings` prints the resume block, no Windows note", { skip: MIRROR }, async () => {
    const r = await run(CLI, tmpDir("ar-w361-hs-"), ["hook-settings"], "");
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /Windows/);
    assert.match(JSON.parse(r.stdout).hooks.SessionEnd[0].hooks[0].command, /hook-fast\.js"? hook-session-end$/);
    assert.notDeepEqual(JSON.parse(r.stdout), readmeBlock("ar-hook-settings-windows"));
  });
});
