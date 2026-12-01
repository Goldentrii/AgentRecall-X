// Integration-seam review 1 (R-SEAM-review-1) through the BUILT entries:
//  HIGH (a): the legacy full-CLI `ar hook-pretool` (the 3.6.1 registration: Bash PreToolUse + hook-start + hook-end, NO
//    PostToolUse) keeps EXACT 3.6.1 behaviour — the advisory only: no intent, no guard, no lease. Intents, the redo guard
//    and the lease run only from `ar-hook` (the new registration). Golden: the 3.6.1 build's stdout for a seeded
//    correction (fixtures/hook-pretool-3.6.1.txt, fence nonce normalised).
//  HIGH (half-registered scenario 1): session A on the 3.6.1 registration runs `npm run build`; session B on the new
//    registration runs it too → no G3 advisory. Mirror: both on the new registration → B gets nothing either (A closed).
//  LOW 5: one `lease_lost` writer — a G5-denied call through ar-hook leaves exactly one lease_lost record.
import { after, describe as describeAll, it as itAll } from "node:test";
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpDir, cleanupTmp } from "./helpers/run-cli.mjs";
import { setRoot, resetRoot, readActionLog, updateActionMeta } from "agent-recall-core";

after(cleanupTmp);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAST = path.join(HERE, "..", "dist", "hook-fast.js");
const CLI = path.join(HERE, "..", "dist", "index.js");
const GOLDEN = fs.readFileSync(path.join(HERE, "fixtures", "hook-pretool-3.6.1.txt"), "utf-8").replace(/\r\n/g, "\n"); // a Windows checkout may add CR
const norm = (t) => t.replace(/⟦(\/?)agentrecall:memory:[0-9a-f]{16}⟧/g, "⟦$1agentrecall:memory:N⟧");

function run(entry, root, args, stdin, env = {}) {
  return new Promise((resolve) => {
    const home = tmpDir("ar-seam-home-");
    const base = { ...process.env, HOME: home, USERPROFILE: home, ...env };
    for (const k of ["CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "SESSION_ID", "AGENT_RECALL_ROOT", "AGENT_RECALL_GUARD_UNATTENDED", "AGENT_RECALL_RESUME_UNATTENDED", "CLAUDE_CODE_ENTRYPOINT", "AR_AB_ENABLED", "AR_AB_FORCE"]) if (!(k in env)) delete base[k];
    const c = spawn(process.execPath, [entry, "--root", root, ...args], { env: base });
    let stdout = "", stderr = "";
    c.stdout.on("data", (d) => (stdout += d)); c.stderr.on("data", (d) => (stderr += d));
    c.on("close", (code) => resolve({ code, stdout, stderr }));
    c.stdin.end(stdin);
  });
}
const records = (root, sid) => { setRoot(root); try { return readActionLog(sid).records; } finally { resetRoot(); } };
const PROJ = "pretool-golden";
function seedCorrection(root) {
  const dir = path.join(root, "projects", PROJ, "corrections");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "2026-08-19-golden-rule.json"), JSON.stringify({ id: "2026-08-19-golden-rule", date: "2026-08-19", severity: "p0", project: PROJ,
    rule: "never push --force to a shared branch without approval", tags: ["push", "force"], active: true, authoritative: true, proof_count: 3, proof_confidence: 1 }, null, 2));
}
const bash = (sid, command, id, cwd, extra = {}) => JSON.stringify({ session_id: sid, hook_event_name: "PreToolUse", cwd, tool_name: "Bash", tool_use_id: id, tool_input: { command }, ...extra });
const POST = "curl -sS -X POST https://deploy.example.test/api/release -d v=1";

describeAll("seam HIGH (a): the legacy full-CLI `ar hook-pretool` is the 3.6.1 hook", () => { // the golden runs everywhere
  itAll("golden: a dangerous command with a matching correction prints exactly the 3.6.1 advisory; no action log is written", async () => {
    const root = tmpDir("ar-seam-"), cwd = tmpDir("ar-seam-wd-");
    seedCorrection(root);
    const r = await run(CLI, root, ["--project", PROJ, "hook-pretool"], bash("gold-s1", "git push origin main --force", "t1", cwd));
    assert.equal(r.code, 0, r.stderr);
    assert.equal(norm(r.stdout), GOLDEN);
    assert.deepEqual(records(root, "gold-s1"), [], "no intent / no record from the legacy entry");
    assert.equal(fs.existsSync(path.join(root, "action-log", "gold-s1.meta.json")), false, "no meta either");
  });
  it("a plain command prints nothing and writes nothing; a repeat of a predecessor's POST is NOT guarded by the legacy entry", async () => {
    const root = tmpDir("ar-seam-"), cwd = tmpDir("ar-seam-wd-");
    assert.equal((await run(CLI, root, ["hook-pretool"], bash("old-s1", "npm run build", "t1", cwd))).stdout, "");
    assert.deepEqual(records(root, "old-s1"), []);
    // A on the new registration: a successful POST
    await run(FAST, root, ["hook-pretool"], bash("sess-A", POST, "a1", cwd));
    await run(FAST, root, ["hook-action"], JSON.stringify({ session_id: "sess-A", cwd, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "a1", tool_input: { command: POST }, tool_response: { stdout: "ok", stderr: "", interrupted: false } }));
    const legacy = await run(CLI, root, ["hook-pretool"], bash("sess-B", POST, "b1", cwd), { AGENT_RECALL_RESUME_UNATTENDED: "1" });
    assert.equal(legacy.stdout, "", "no decision JSON from the legacy entry");
    assert.deepEqual(records(root, "sess-B"), []);
    // mirror: the same call through ar-hook IS guarded
    const fast = await run(FAST, root, ["hook-pretool"], bash("sess-B", POST, "b2", cwd), { AGENT_RECALL_RESUME_UNATTENDED: "1" });
    assert.equal(JSON.parse(fast.stdout).hookSpecificOutput.permissionDecision, "deny");
    assert.ok(records(root, "sess-B").some((x) => x.ev === "intent"), "ar-hook writes the intent");
  });
});

describe("seam HIGH: half-registered scenario 1 (3.6.1 hooks in A, new hooks in B)", () => {
  it("A `npm run build` via the legacy entry, B `npm run build` via ar-hook → no G3 advisory; mirror: A on the new hooks (closed) → nothing", async () => {
    const root = tmpDir("ar-seam-"), cwd = tmpDir("ar-seam-wd-");
    await run(CLI, root, ["hook-start"], JSON.stringify({ session_id: "half-A", cwd, hook_event_name: "SessionStart", source: "startup" }));
    await run(CLI, root, ["hook-pretool"], bash("half-A", "npm run build", "h1", cwd));
    const b = await run(FAST, root, ["hook-pretool"], bash("half-B", "npm run build", "h2", cwd));
    assert.equal(b.stdout, "", `no advisory/decision for B: ${b.stdout}`);
    const root2 = tmpDir("ar-seam-"), cwd2 = tmpDir("ar-seam-wd-");
    await run(FAST, root2, ["hook-pretool"], bash("full-A", "npm run build", "f1", cwd2));
    await run(FAST, root2, ["hook-action"], JSON.stringify({ session_id: "full-A", cwd: cwd2, hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "f1", tool_input: { command: "npm run build" }, tool_response: { stdout: "built", stderr: "", interrupted: false } }));
    assert.equal((await run(FAST, root2, ["hook-pretool"], bash("full-B", "npm run build", "f2", cwd2))).stdout, "");
  });
});

describe("seam LOW 5: one lease_lost writer", () => {
  it("a G5-denied external write through ar-hook leaves exactly one lease_lost record", async () => {
    const root = tmpDir("ar-seam-"), cwd = tmpDir("ar-seam-wd-");
    const TASK = "t_20261201_seamll";
    const dir = path.join(root, "projects", "proj", "tasks", TASK);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "task.json"), JSON.stringify({ v: 1, kind: "task", task_id: TASK, project: "proj", origin: "session", root_sid: "ll-B", sids: ["ll-B"] }));
    const now = new Date().toISOString();
    fs.writeFileSync(path.join(dir, "lease.json"), JSON.stringify({ v: 1, task_id: TASK, slug: "proj", state: "held", acquired: now, heartbeat: now, history: [],
      holder: { host: "claude-code", host_session_id: "OTHER-HOLDER-1", hostname: os.hostname(), host_pid: null, host_pid_start: null } }));
    await run(FAST, root, ["hook-pretool"], bash("ll-B", "ls", "l0", cwd));
    setRoot(root); try { updateActionMeta("ll-B", (m) => ({ ...m, task_id: TASK, task_slug: "proj", task_dir: dir })); } finally { resetRoot(); }
    const r = await run(FAST, root, ["hook-pretool"], bash("ll-B", POST, "l1", cwd));
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "deny");
    assert.equal(records(root, "ll-B").filter((x) => x.ev === "lease_lost").length, 1);
  });
});

describe("seam LOW 8: hook-settings builds the session-tool matcher from lane A's lifecycle allowlist", () => {
  it("the sync session group names AgentRecall's servers, not any server's session_*", async () => {
    const r = await run(CLI, tmpDir("ar-seam-hs-"), ["hook-settings"], "");
    const post = JSON.parse(r.stdout).hooks.PostToolUse;
    const session = post.find((g) => /session_/.test(g.matcher) && !g.hooks[0].async && /agent-recall/.test(g.matcher));
    assert.ok(session, "a sync group built from the allowlist");
    assert.doesNotMatch(session.matcher, /mcp__\.\*__session/, "no any-server wildcard");
  });
});

describe("seam-2 LOW-7: the README hook block IS the `ar hook-settings` output", () => {
  it("the block between the ar-hook-settings markers equals the printed block (paths normalised to <node> / <ar>)", async () => {
    const r = await run(CLI, tmpDir("ar-seam-hs2-"), ["hook-settings"], "", { AGENT_RECALL_MCP_SERVERS: "" });
    const normCmd = (c) => c.replace(/^(\S+) (\S+)\/(index\.js|hook-fast\.js) /, "<node> <ar>/$3 ");
    const walk = (v) => Array.isArray(v) ? v.map(walk) : v && typeof v === "object"
      ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "command" && typeof x === "string" ? normCmd(x) : walk(x)])) : v;
    const printed = walk(JSON.parse(r.stdout));
    const readme = fs.readFileSync(path.join(HERE, "..", "..", "..", "README.md"), "utf-8");
    const m = /<!-- ar-hook-settings:start -->[\s\S]*?```json\n([\s\S]*?)\n```[\s\S]*?<!-- ar-hook-settings:end -->/.exec(readme);
    assert.ok(m, "README markers + json block");
    assert.deepEqual(JSON.parse(m[1]), printed);
    assert.match(readme, /\| `ar hook-pretool` \| PreToolUse \(legacy 3\.6\.1 block\)/, "the legacy entry keeps its row");
    assert.match(readme, /AGENT_RECALL_MCP_SERVERS=.*in the environment the \*\*hooks\*\* run in/, "LOW-8: where the variable must be set");
  });
});

