// agent-resume: the detached SessionEnd finalizer (`ar finalize <sid>`, started by `hook-session-end` from both the
// full CLI and `ar-hook`) writes only under the configured AgentRecall root, whether the root came from --root or
// from AGENT_RECALL_ROOT. HOME is an empty sandbox, AGENT_RECALL_ROOT a decoy when --root is given, and the session's
// cwd a git repo with a stat-stale index; after the finalizer has run, all of them are byte-identical.
// Also: the shared test teardown (helpers/run-cli.mjs cleanupTmp) waits for such background writers.
import { after } from "node:test";
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpDir, cleanupTmp } from "./helpers/run-cli.mjs";
import { setRoot, resetRoot, readActionMeta } from "agent-recall-core";

after(cleanupTmp);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "dist", "index.js");
const FAST = path.join(HERE, "..", "dist", "hook-fast.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const metaOf = (root, sid) => { setRoot(root); try { return readActionMeta(sid); } finally { resetRoot(); } };

/** Every path under dir (directories end in "/") → content hash. */
function tree(dir) {
  const m = {};
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name), rel = path.relative(dir, p);
      if (e.isDirectory()) { m[rel + "/"] = ""; walk(p); } else m[rel] = crypto.createHash("sha1").update(fs.readFileSync(p)).digest("hex");
    }
  })(dir);
  return m;
}

/** Committed repo, index stat-stale but content-clean: a plain `git status` would rewrite .git/index. */
function staleRepo() {
  const repo = path.join(tmpDir("ar-fs-repo-"), "repo");
  fs.mkdirSync(repo);
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { cwd: repo, stdio: ["ignore", "pipe", "ignore"] });
  git("init", "-q");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "init");
  const past = new Date(Date.now() - 3600e3);
  fs.utimesSync(path.join(repo, "a.txt"), past, past);
  return repo;
}

function cleanEnv(extra) {
  const e = { ...process.env };
  for (const k of Object.keys(e)) if (k.startsWith("CLAUDE_CODE_") || k === "CLAUDECODE") delete e[k];
  for (const k of ["CLAUDE_SESSION_ID", "SESSION_ID", "AGENT_RECALL_ROOT", "AR_AB_ENABLED"]) delete e[k];
  return { ...e, ...extra };
}

function runHook(entry, args, env, stdin) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [entry, ...args], { env, stdio: ["pipe", "ignore", "pipe"] });
    let err = "";
    c.stderr.on("data", (d) => (err += d));
    c.on("close", (code) => resolve({ code, err }));
    c.stdin.end(stdin);
  });
}

describe("SessionEnd: the detached finalizer writes only under the configured root", () => {
  const cases = [["ar", CLI, "--root"], ["ar", CLI, "env"], ["ar-hook", FAST, "--root"], ["ar-hook", FAST, "env"]];
  cases.forEach(([name, entry, how], i) => {
    it(`${name} hook-session-end, root from ${how === "--root" ? "--root (AGENT_RECALL_ROOT = decoy)" : "AGENT_RECALL_ROOT"}`, async () => {
      const root = tmpDir("ar-fs-root-"), home = tmpDir("ar-fs-home-"), decoy = tmpDir("ar-fs-decoy-"), tdir = tmpDir("ar-fs-tr-");
      const repo = staleRepo();
      const sid = `f5f5f5f5-0000-4000-8000-00000000000${i}`;
      const tpath = path.join(tdir, `${sid}.jsonl`);
      fs.writeFileSync(tpath, [
        JSON.stringify({ type: "user", cwd: repo, message: { role: "user", content: "tidy the parser module" } }),
        JSON.stringify({ type: "assistant", cwd: repo, message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done tidying" }] } }),
      ].join("\n") + "\n");
      const outside = () => ({ home: tree(home), decoy: tree(decoy), git: tree(path.join(repo, ".git")), transcript: tree(tdir) });
      const before = outside();
      const env = cleanEnv({ HOME: home, USERPROFILE: home, AGENT_RECALL_ROOT: how === "--root" ? decoy : root });
      const payload = JSON.stringify({ session_id: sid, transcript_path: tpath, cwd: repo, hook_event_name: "SessionEnd", reason: "prompt_input_exit" });
      const r = await runHook(entry, [...(how === "--root" ? ["--root", root] : []), "hook-session-end"], env, payload);
      assert.equal(r.code, 0, r.err);
      const t0 = Date.now();
      while (Date.now() - t0 < 15_000 && !metaOf(root, sid)?.finalized_at) await sleep(100);
      assert.ok(metaOf(root, sid)?.finalized_at, "the detached finalizer finalized the sid under the root");
      assert.deepEqual(outside(), before, "a write landed outside the root");
    });
  });
});

describe("test teardown waits for background writers", () => {
  it("cleanupTmp: a detached process still writing into a temp dir does not recreate it after cleanup", async () => {
    const d = tmpDir("ar-fs-late-");
    // A stand-in for a detached finalizer: names the dir in its argv and writes into it 400 ms later.
    const code = "setTimeout(() => { const fs = require('fs'); fs.mkdirSync(process.argv[1] + '/late', { recursive: true }); fs.writeFileSync(process.argv[1] + '/late/x', '1'); }, 400)";
    spawn(process.execPath, ["-e", code, d], { detached: true, stdio: "ignore" }).unref();
    await sleep(100); // the writer is up
    await cleanupTmp();
    await sleep(800); // past the writer's write
    assert.ok(!fs.existsSync(d), `left behind: ${fs.existsSync(d) ? JSON.stringify(Object.keys(tree(d))) : ""}`);
  });
});
