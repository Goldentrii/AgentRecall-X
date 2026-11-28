// packages/cli/test/hook-end-archive.test.mjs
//
// Wave 2 — hook-end rewire. The Stop hook must:
//  - exit 0 on empty/blank stdin without throwing (no crash into the Stop turn)
//  - archive a verbatim raw dump for a session even when no captures exist,
//    given a real transcript_path on stdin (mechanical, judgment-free floor)
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "dist", "index.js");
const TEST_ROOT = path.join(os.tmpdir(), "ar-hookend-test-" + Date.now());

/** Run the CLI with the given args, piping `stdin` in, resolving with {code,stdout,stderr}. */
function runHook(args, stdin) {
  return new Promise((resolve) => {
    // Wave 4: hook-end auto-consumes the agent-craft outbox. Point it at a path
    // that never exists so these tests can never read a real ~/.agent-craft.
    const env = { ...process.env, AGENT_CRAFT_AR_OUTBOX_PATH: path.join(TEST_ROOT, "no-such-craft-outbox.jsonl") };
    delete env.AGENT_CRAFT_HOME;
    const child = spawn("node", [CLI, "--root", TEST_ROOT, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    if (stdin !== undefined) child.stdin.write(stdin);
    child.stdin.end();
  });
}

describe("hook-end archive (Wave 2)", () => {
  after(() => {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it("empty stdin → exit 0, no throw", async () => {
    const { code, stderr } = await runHook(["--project", "hookend-empty", "hook-end"], "");
    assert.equal(code, 0, `expected clean exit, stderr=${stderr}`);
    assert.ok(!/TypeError|ReferenceError|is not a function/.test(stderr), `unexpected crash: ${stderr}`);
  });

  it("blank/whitespace stdin → exit 0, no throw", async () => {
    const { code, stderr } = await runHook(["--project", "hookend-blank", "hook-end"], "   \n  ");
    assert.equal(code, 0, `expected clean exit, stderr=${stderr}`);
    assert.ok(!/TypeError|ReferenceError/.test(stderr), `unexpected crash: ${stderr}`);
  });

  it("a zero-capture session with a transcript_path leaves a verbatim raw file", async () => {
    // Build a fake Claude Code transcript .jsonl.
    const sid = "abcdef01-2345-6789-abcd-ef0123456789";
    const tDir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-transcript-"));
    const transcriptPath = path.join(tDir, sid + ".jsonl");
    const lines = [
      JSON.stringify({ type: "user", cwd: "/tmp/x", message: { content: "Please refactor the parser module" } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Done — refactored the parser." }] } }),
    ];
    fs.writeFileSync(transcriptPath, lines.join("\n") + "\n");

    const payload = JSON.stringify({ transcript_path: transcriptPath, session_id: sid });
    const { code, stderr } = await runHook(["--project", "hookend-archive", "hook-end"], payload);
    assert.equal(code, 0, `expected clean exit, stderr=${stderr}`);
    // agent-resume §1.6 (F1): Stop only appends turn_end; the archive/card come from the finalizer (SessionEnd → `ar finalize`).
    await runHook(["--project", "hookend-archive", "finalize", sid, "--force"], "");

    const rawDir = path.join(TEST_ROOT, "projects", "hookend-archive", "journal", "archive", "raw");
    assert.ok(fs.existsSync(rawDir), `raw archive dir should exist; stderr=${stderr}`);
    const files = fs.readdirSync(rawDir).filter((f) => f.endsWith(".md"));
    assert.ok(files.length >= 1, "at least one verbatim raw file should be written");
    const body = fs.readFileSync(path.join(rawDir, files[0]), "utf-8");
    assert.ok(body.includes("refactor"), "the raw dump should contain the transcript content");

    fs.rmSync(tDir, { recursive: true, force: true });
  });

  it("B2: secrets in the transcript never reach the raw archive file on disk (hook-end e2e)", async () => {
    const sid = "b2e2e000-2345-6789-abcd-ef0123456789";
    const SK = "sk-" + "testE2E0a1b2c3d4e5f6g7h8i9";
    const AKIA = "AKIA" + "TESTFAKEE2E00009";
    const tDir = fs.mkdtempSync(path.join(os.tmpdir(), "ar-transcript-b2-"));
    const transcriptPath = path.join(tDir, sid + ".jsonl");
    const lines = [
      JSON.stringify({ type: "user", cwd: "/tmp/x", message: { content: `Please wire the client with ${SK}` } }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `Configured AWS ${AKIA}; parser untouched.` }] } }),
    ];
    fs.writeFileSync(transcriptPath, lines.join("\n") + "\n");

    const payload = JSON.stringify({ transcript_path: transcriptPath, session_id: sid });
    const { code, stderr } = await runHook(["--project", "hookend-b2", "hook-end"], payload);
    assert.equal(code, 0, `expected clean exit, stderr=${stderr}`);
    // agent-resume §1.6 (F1): Stop only appends turn_end; the archive/card come from the finalizer (SessionEnd → `ar finalize`).
    await runHook(["--project", "hookend-b2", "finalize", sid, "--force"], "");

    const rawDir = path.join(TEST_ROOT, "projects", "hookend-b2", "journal", "archive", "raw");
    const files = fs.readdirSync(rawDir).filter((f) => f.endsWith(".md"));
    assert.equal(files.length, 1, "one raw file");
    const body = fs.readFileSync(path.join(rawDir, files[0]), "utf-8");
    assert.ok(!body.includes(SK) && !body.includes(AKIA), "no secret on disk");
    assert.ok(body.includes("Please wire the client with"), "the rest of the transcript is kept");
    assert.match(body, /^secretsRedacted: 2$/m, "frontmatter records the redactions");
    for (const l of body.split("---\n").slice(2).join("---\n").split("\n").filter((x) => x.startsWith("{"))) {
      assert.doesNotThrow(() => JSON.parse(l), `JSONL line still parses: ${l}`);
    }
    fs.rmSync(tDir, { recursive: true, force: true });
  });
});
