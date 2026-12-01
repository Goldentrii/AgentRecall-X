// agent-resume P2 at the MCP tool: mode "resume" (SPEC §2.1), P2-2 read-only without claim, the claim nonce as the
// only write, parameter refusals, and the regression pin: without mode "resume" the output is byte-identical to 3.6.1.
//
// Golden files: test/fixtures/session-start-default-3.6.1.{text,hook}.txt were written by THIS file with
// AR_WRITE_GOLDEN=1 against the 3.6.1 build (origin/main f29bb56 + lane A, whose diff does not touch session_start).
import { it, describe } from "node:test";
import { describe as describePosix } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { fileURLToPath } from "node:url";

for (const k of Object.keys(process.env)) if (k.startsWith("CLAUDE_CODE_") || k === "CLAUDECODE") delete process.env[k];
delete process.env.AR_AB_ENABLED;
delete process.env.AGENT_RECALL_SESSION_START_MAX_BYTES;
const { register } = await import("../dist/tools/session-start.js");
const { buildServer } = await import("../dist/build-server.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const core = await import("agent-recall-core");

/** The real server (read-only tools run under deferred bookkeeping, as in production). */
async function openServer() {
  const server = buildServer({ tier: "B", full: true, extras: true });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "resume-test", version: "0.0.0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  return {
    call: (args, meta) => client.callTool({ name: "session_start", arguments: args, ...(meta ? { _meta: meta } : {}) }),
    close: async () => { await client.close(); await server.close(); },
  };
}

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const WRITE = process.env.AR_WRITE_GOLDEN === "1";
/** A golden as written on POSIX (a Windows checkout may add CR). */
const golden = (f) => fs.readFileSync(f, "utf-8").replace(/\r\n/g, "\n");
const norm = (t) => t.replace(/⟦(\/?)agentrecall:memory:[0-9a-f]{16}⟧/g, "⟦$1agentrecall:memory:N⟧").replace(/\d{4}-\d{2}-\d{2}/g, "DATE").replace(/ \[(?:gate|nudge|watch)\]($|(?=\\n))/gm, " [tier]");

function captured() {
  let def, handler;
  register({ registerTool: (_n, d, h) => { def = d; handler = h; } });
  return { def, handler };
}
const textOf = (res) => res.content.map((c) => c.text).join("\n");

async function withStore(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-mcp-resume-"));
  core.setRoot(root);
  try {
    const slug = "resume-mcp", dir = path.join(root, "projects", slug, "corrections");
    core.writeIdentityCard("# Owner\n- terse");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "2026-11-27-p0.json"), JSON.stringify({ id: "2026-11-27-p0", date: "2026-11-27", severity: "p0", project: slug, rule: "Never push without the owner saying yes.", tags: [], active: true, proof_count: 1, proof_confidence: 1 }));
    core.writeStateCard(slug, core.mergeStateCard({ previous: null, session: "s", state: { goal: "Ship B4" } }).card);
    return await fn(captured(), slug, root);
  } finally { core.resetRoot(); fs.rmSync(root, { recursive: true, force: true }); }
}

function killedSession(sid, slug) {
  const ended = new Date(Date.now() - 3600e3).toISOString();
  core.updateActionMeta(sid, () => ({ sid, host: "claude-code", host_session_id: sid, hostname: os.hostname(), host_pid: null, host_pid_start: null, transcript_path: null,
    cwd0: "/home/u/w/repo", git_root: null, worktree: null, project_slug: slug, task_id: null, started: new Date(Date.now() - 4000e3).toISOString(),
    last_event: ended, finalized_at: ended, end_reason: "killed_mid_tool", end_signals: [], revision: 1 }));
  core.appendActionRecord(sid, { ev: "prompt", in: "migrate the cache table" });
  core.appendActionRecord(sid, { ev: "intent", tool: "Bash", cls: "exec", tool_use_id: "tu-1", in: "npm run migrate", in_sha: "abababababababab" });
}
function snapshot(dir) {
  const m = {};
  (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else m[path.relative(dir, p)] = crypto.createHash("md5").update(fs.readFileSync(p)).digest("hex"); } })(dir);
  return m;
}

describe("decision #80: resume is POSIX-only — on Windows mode 'resume' is refused (runs everywhere via AGENT_RECALL_TEST_PLATFORM)", () => {
  it("mode 'resume' (and a claim) → refused with an agent_instruction, no claim file; mirror: the default cards output is unchanged", async () => {
    if (WRITE) return;
    await withStore(async ({ handler }, slug, root) => {
      killedSession("sid-killed-w", slug);
      const prev = process.env.AGENT_RECALL_TEST_PLATFORM;
      process.env.AGENT_RECALL_TEST_PLATFORM = "win32";
      try {
        for (const args of [{ mode: "resume" }, { mode: "resume", claim: true }]) {
          const res = await handler({ project: slug, verbose: false, ...args });
          assert.equal(res.isError, true);
          assert.match(JSON.parse(textOf(res)).agent_instruction, /not yet supported on Windows/);
        }
        assert.ok(!fs.existsSync(path.join(root, "claims")));
        assert.equal(norm(textOf(await handler({ project: slug, verbose: false }))), golden(path.join(FIX, "session-start-default-3.6.1.text.txt")));
      } finally { if (prev === undefined) delete process.env.AGENT_RECALL_TEST_PLATFORM; else process.env.AGENT_RECALL_TEST_PLATFORM = prev; }
    });
  });
  it("INFO-4 (seam review 4): the description and the mode schema say mode 'resume' is macOS/Linux", () => {
    const { def } = captured();
    assert.match(def.description, /mode='resume' \(macOS\/Linux\)/);
    assert.match(def.inputSchema.mode.description, /'resume' \(macOS\/Linux\)/);
  });
});

describe("regression: no mode 'resume' → byte-identical to 3.6.1", () => {
  it("default text and format:'hook' outputs equal the 3.6.1 goldens", async () => {
    await withStore(async ({ handler }, slug) => {
      const text = norm(textOf(await handler({ project: slug, verbose: false })));
      const hook = norm(textOf(await handler({ project: slug, verbose: false, format: "hook", hookEvent: "SessionStart" })));
      const files = { text: path.join(FIX, "session-start-default-3.6.1.text.txt"), hook: path.join(FIX, "session-start-default-3.6.1.hook.txt") };
      if (WRITE) { fs.mkdirSync(FIX, { recursive: true }); fs.writeFileSync(files.text, text); fs.writeFileSync(files.hook, hook); return; }
      assert.equal(text, golden(files.text));
      assert.equal(hook, golden(files.hook));
    });
  });
  it("a resumable session in the store does not change the default output either", async () => {
    if (WRITE) return;
    await withStore(async ({ handler }, slug) => {
      killedSession("sid-killed-1", slug);
      assert.equal(norm(textOf(await handler({ project: slug, verbose: false }))), golden(path.join(FIX, "session-start-default-3.6.1.text.txt")));
    });
  });
});

/**
 * Start the real stdio server under a stand-in host process named `claude` (it matches the host signatures):
 * `wrapped` = through `sh -c` (the process shape of `npx -y agent-recall-mcp`: claude → npm/sh → node server);
 * otherwise as a direct child of the host. Returns the MCP client and the host's pid + start time.
 */
async function launchUnderHost(root, wrapped) {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const ENTRY = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-host-shape-"));
  const host = path.join(dir, "claude");
  fs.writeFileSync(host, wrapped ? `#!/bin/sh\n/bin/sh -c '${process.execPath} ${ENTRY}; :'\n` : `#!/bin/sh\n${process.execPath} ${ENTRY}\n:\n`, { mode: 0o755 });
  const transport = new StdioClientTransport({ command: host, args: [], env: { AGENT_RECALL_ROOT: root, AR_HOST: "codex", HOME: dir } });
  const client = new Client({ name: "host-shape", version: "0.0.0" }, { capabilities: {} });
  await client.connect(transport);
  const hostPid = transport.pid;
  return { client, hostPid, hostStart: core.readProcessStart(hostPid), close: async () => { await client.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

describePosix("N-HIGH-1: launched through a wrapper (npx / sh between Claude Code and the server)", () => {
  it("own lease → 'held by you'; hooks present → claim writes a nonce, never 'degraded'", async () => {
    if (WRITE) return;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-npx-root-"));
    core.setRoot(root);
    try {
      const slug = "npx-shape";
      killedSession("sid-npx-1", slug);
      const { client, hostPid, hostStart, close } = await launchUnderHost(root, true);
      try {
        assert.ok(hostStart, "host start time readable");
        // a hook recorded a session of the host process (ar_hook evidence is added below)
        core.updateActionMeta("hook-sid-npx", () => ({ sid: "hook-sid-npx", host: "claude-code", host_session_id: "hook-sid-npx", hostname: os.hostname(), host_pid: hostPid, host_pid_start: hostStart, transcript_path: null,
          cwd0: "/home/u/w/repo", git_root: null, worktree: null, project_slug: slug, task_id: null, started: new Date().toISOString(), last_event: new Date().toISOString(), finalized_at: null, end_reason: null, end_signals: [], revision: 0 }));
        const first = textOf(await client.callTool({ name: "session_start", arguments: { project: slug, mode: "resume" } }));
        const id = /task (t_\d{8}_[a-z2-7]{6})/.exec(first)[1];
        assert.ok(core.claimLease(slug, id, { host: "claude-code", host_session_id: "hook-sid-npx", hostname: os.hostname(), host_pid: hostPid, host_pid_start: hostStart }, { record: false }).ok);
        const again = textOf(await client.callTool({ name: "session_start", arguments: { project: slug, mode: "resume" } }));
        assert.match(again.split("\n")[0], /· claim: held by you$/);
        // seam review 1 HIGH: a meta of this host written only by the 3.6.1 hooks (full CLI) is no evidence — degraded
        const legacy = textOf(await client.callTool({ name: "session_start", arguments: { project: slug, mode: "resume", claim: true } }));
        assert.match(legacy, /claim: degraded/, "only the legacy hooks recorded this host");
        // the NEW hooks ran for this host (`ar-hook` marks the meta) → the claim writes a nonce
        core.updateActionMeta("hook-sid-npx", (m) => ({ ...m, ar_hook: 1 }));
        const claim = textOf(await client.callTool({ name: "session_start", arguments: { project: slug, mode: "resume", claim: true } }));
        assert.ok(!/degraded/.test(claim), claim.split("\n").slice(0, 3).join("\n"));
        assert.match(claim, /\nclaim_nonce: [a-z2-7]{16} \(pending/);
      } finally { await close(); }
    } finally { core.resetRoot(); fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("direct child of the host: no hook ever seen for it → claim is 'degraded' and writes no nonce; no host found → never 'degraded'", async () => {
    if (WRITE) return;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-direct-root-"));
    core.setRoot(root);
    try {
      const slug = "direct-shape";
      killedSession("sid-direct-1", slug);
      const { client, close } = await launchUnderHost(root, false);
      try {
        const t = textOf(await client.callTool({ name: "session_start", arguments: { project: slug, mode: "resume", claim: true } }));
        assert.match(t, /claim: degraded — claim cannot take effect: AgentRecall hooks are not registered in this host/);
        assert.ok(!fs.existsSync(path.join(root, "claims")));
      } finally { await close(); }
    } finally { core.resetRoot(); fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describePosix("mode 'resume'", () => {
  it("schema: mode accepts 'resume'; task_id / sid are regex-checked", () => {
    const { def } = captured();
    assert.equal(def.inputSchema.mode.safeParse("resume").success, true);
    assert.equal(def.inputSchema.task_id.safeParse("t_20261130_abcdef").success, true);
    assert.equal(def.inputSchema.task_id.safeParse("../../etc").success, false);
    assert.equal(def.inputSchema.sid.safeParse("a/b").success, false);
    assert.match(def.description, /mode='resume'/);
  });
  it("briefing with the HARD RULES of the cards briefing; P2-2: the store stays byte-identical", async () => {
    if (WRITE) return;
    await withStore(async ({ handler }, slug, root) => {
      killedSession("sid-killed-2", slug);
      const h = await openServer();
      const before = snapshot(root);
      const res = await h.call({ project: slug, mode: "resume" });
      const after = snapshot(root); // before close: a shutdown flush of deferred bookkeeping is not this call's write
      await h.close();
      assert.notEqual(res.isError, true, textOf(res));
      const t = textOf(res);
      assert.match(t, /^AgentRecall RESUME — task t_\d{8}_[a-z2-7]{6} · migrate the cache table/);
      assert.match(t, /HANDOFF PROTOCOL/);
      assert.match(t, /Never push without the owner saying yes\./);
      assert.match(t, /pgrep -af 'npm run migrate'/);
      assert.ok(t.length <= 12_000);
      assert.deepEqual(after, before);
    });
  });
  it("claim:true writes only the nonce file (tagged with the call's toolUseId) and names it in the text", async () => {
    if (WRITE) return;
    await withStore(async ({ handler }, slug, root) => {
      killedSession("sid-killed-3", slug);
      // hooks are registered for this host: a hook already recorded a session of the MCP server's parent process
      core.updateActionMeta("hook-sid-host", () => ({ sid: "hook-sid-host", host: "claude-code", host_session_id: "hook-sid-host", hostname: os.hostname(), host_pid: process.ppid, host_pid_start: core.readProcessStart(process.ppid), transcript_path: null,
        cwd0: "/home/u/w/repo", git_root: null, worktree: null, project_slug: slug, task_id: null, started: new Date().toISOString(), last_event: new Date().toISOString(), finalized_at: null, end_reason: null, end_signals: [], revision: 0 }));
      const h = await openServer();
      const before = snapshot(root);
      const res = await h.call({ project: slug, mode: "resume", claim: true }, { "claudecode/toolUseId": "toolu_e1_0_1" });
      const after = snapshot(root);
      await h.close();
      const m = /claim_nonce: ([a-z2-7]{16})/.exec(textOf(res));
      assert.ok(m, textOf(res));
      const added = Object.keys(after).filter((k) => !(k in before));
      assert.deepEqual(Object.keys(before).filter((k) => after[k] !== before[k]), [], "nothing else changed");
      assert.deepEqual(added, [path.join("claims", `${m[1]}.json`)]);
      assert.equal(JSON.parse(fs.readFileSync(path.join(root, "claims", `${m[1]}.json`), "utf-8")).tool_use_id, "toolu_e1_0_1");
    });
  });
  it("format:'hook' wraps the resume briefing as hook JSON under 9,500 characters", async () => {
    if (WRITE) return;
    await withStore(async ({ handler }, slug) => {
      killedSession("sid-killed-4", slug);
      const res = await handler({ project: slug, verbose: false, mode: "resume", format: "hook", hookEvent: "SessionStart" });
      const ctx = JSON.parse(textOf(res)).hookSpecificOutput.additionalContext;
      assert.match(ctx, /^AgentRecall RESUME — task /);
      assert.ok(ctx.length <= 9_500);
    });
  });
  it("review 2: no host process found (not under Claude Code / Codex) → hooks unknown → the claim stays pending, never 'degraded'", async () => {
    if (WRITE) return;
    await withStore(async ({ handler }, slug, root) => {
      killedSession("sid-killed-8", slug);
      const t = textOf(await handler({ project: slug, verbose: false, mode: "resume", claim: true }));
      assert.ok(!/degraded/.test(t));
      assert.match(t, /\nclaim_nonce: [a-z2-7]{16} \(pending/);
      assert.equal(fs.readdirSync(path.join(root, "claims")).length, 1);
    });
  });
  it("HIGH-1: after its own claim, a re-call shows 'held by you' (or 'tentative'), never a live holder → STOP (direct child of the host)", async () => {
    if (WRITE) return;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-high1-root-"));
    core.setRoot(root);
    try {
      const slug = "high1-shape";
      killedSession("sid-killed-6", slug);
      const { client, hostPid, hostStart, close } = await launchUnderHost(root, false);
      try {
        const first = textOf(await client.callTool({ name: "session_start", arguments: { project: slug, mode: "resume" } }));
        const id = /task (t_\d{8}_[a-z2-7]{6})/.exec(first)[1];
        // the hook bound the claim to this host session: holder = the host process, same start time
        assert.ok(core.claimLease(slug, id, { host: "claude-code", host_session_id: "hook-sid-mine", hostname: os.hostname(), host_pid: hostPid, host_pid_start: hostStart }, { record: false }).ok);
        const again = textOf(await client.callTool({ name: "session_start", arguments: { project: slug, mode: "resume" } }));
        assert.match(again, /· claim: (held by you|tentative)\n/);
        assert.ok(!/held by live/.test(again), again.split("\n")[0]);
      } finally { await close(); }
    } finally { core.resetRoot(); fs.rmSync(root, { recursive: true, force: true }); }
  });
  it("MED-5: under a hosted tenant, mode 'resume' is refused (local-only until P6): no git work, no claim file", async () => {
    if (WRITE) return;
    await withStore(async ({ handler }, slug, root) => {
      killedSession("sid-killed-7", slug);
      const res = await core.withTenant({ root, sid: "abcdef12", defaultProject: slug }, () => handler({ project: slug, verbose: false, mode: "resume", claim: true }));
      assert.equal(res.isError, true);
      assert.match(JSON.parse(textOf(res)).agent_instruction, /local-only until P6/);
      assert.ok(!fs.existsSync(path.join(root, "claims")));
    });
  });
  it("refusals carry an agent_instruction: resume params without mode, claim+release, force without reason, claim in hook format", async () => {
    if (WRITE) return;
    await withStore(async ({ handler }, slug) => {
      killedSession("sid-killed-5", slug);
      for (const args of [{ claim: true }, { mode: "cards", task_id: "t_20261130_abcdef" }, { mode: "resume", claim: true, release: true }, { mode: "resume", claim: true, force: true }, { mode: "resume", format: "hook", claim: true }]) {
        const res = await handler({ project: slug, verbose: false, ...args });
        assert.equal(res.isError, true, JSON.stringify(args));
        assert.ok(JSON.parse(textOf(res)).agent_instruction, JSON.stringify(args));
      }
    });
  });
});
