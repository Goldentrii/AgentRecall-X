/**
 * usage-report.test.mjs — `ar usage-report <transcript-dir> <session-id> [--json]`.
 * Spawns the built CLI against a synthetic transcript tree; the memory store must never be opened or created.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { runCli, tmpDir, cleanupTmp } from "./helpers/run-cli.mjs";

const SID = "11111111-2222-3333-4444-555555555555";
let transcriptRoot, projDir, storeRoot, env;

const line = (id, model, ts, u) => JSON.stringify({ type: "assistant", timestamp: ts, message: { id, role: "assistant", model, usage: u } });

before(() => {
  transcriptRoot = tmpDir("ar-usage-cli-tr-");
  projDir = path.join(transcriptRoot, "proj");
  fs.mkdirSync(path.join(projDir, SID, "subagents"), { recursive: true });
  fs.writeFileSync(path.join(projDir, `${SID}.jsonl`), [
    line("a", "claude-opus-4", "2026-11-01T10:00:00Z", { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 50 }),
    line("b", "claude-opus-4", "2026-11-01T10:01:00Z", { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 2000, output_tokens: 20 }),
  ].join("\n") + "\n");
  fs.writeFileSync(path.join(projDir, SID, "subagents", "agent-1.jsonl"),
    line("s", "claude-sonnet-4", "2026-11-01T10:02:00Z", { input_tokens: 2, cache_creation_input_tokens: 20, cache_read_input_tokens: 200, output_tokens: 10 }) + "\n");
  // a store root that does not exist yet: the command must not create it
  storeRoot = path.join(tmpDir("ar-usage-cli-store-"), "never-created");
  env = { AGENT_RECALL_TRANSCRIPT_ROOT: transcriptRoot };
});
after(() => cleanupTmp());

describe("ar usage-report", () => {
  it("prints the plain-text table by default, exits 0, and does not create the memory store", async () => {
    const r = await runCli(storeRoot, ["usage-report", projDir, SID], { env });
    assert.equal(r.code, 0, r.stderr);
    for (const s of ["By model", "By role and model", "Cache", "Rates", "claude-opus-4", "claude-sonnet-4", "3,417"]) assert.ok(r.stdout.includes(s), `stdout lacks ${s}\n${r.stdout}`);
    assert.match(r.stdout, /files read: 2; API responses counted: 3/);
    assert.equal(fs.existsSync(storeRoot), false, "usage-report must not open or create the memory store");
  });

  it("--json prints the report plus a compact usage object", async () => {
    const r = await runCli(storeRoot, ["usage-report", projDir, SID, "--json"], { env });
    assert.equal(r.code, 0, r.stderr);
    const p = JSON.parse(r.stdout);
    assert.equal(p.success, true);
    assert.equal(p.totals.requests, 3);
    assert.equal(p.usage.session_id, SID);
    assert.equal(p.usage.totals.total, p.totals.total);
    assert.equal(fs.existsSync(storeRoot), false);
  });

  it("a bad session id exits non-zero with an agent_instruction line on stderr and nothing on stdout", async () => {
    const r = await runCli(storeRoot, ["usage-report", projDir, "../x"], { env });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /^agent_instruction: .{20,}/m);
    assert.match(r.stderr, /invalid_session_id/);
    assert.equal(r.stdout, "");
  });

  it("a dir outside the allowed transcript root is refused", async () => {
    const other = tmpDir("ar-usage-cli-other-");
    const r = await runCli(storeRoot, ["usage-report", other, SID], { env });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /transcript_dir_not_allowed/);
    assert.match(r.stderr, /^agent_instruction: /m);
  });

  it("missing arguments exit non-zero with an agent_instruction naming the usage", async () => {
    const r = await runCli(storeRoot, ["usage-report"], { env });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /^agent_instruction: .*usage-report <transcript-dir> <session-id>/m);
  });

  it("is listed in --help", async () => {
    const r = await runCli(storeRoot, ["--help"], { env });
    assert.ok(r.stdout.includes("ar usage-report"));
  });
});
