/**
 * hygiene-cli.test.mjs — `ar hygiene` CLI wiring.
 *
 * The core scan/baseline logic is exhaustively unit-tested in
 * packages/core/test/hygiene.test.mjs; this file only proves the CLI wiring:
 * flag parsing, JSON vs human output shape, --project scoping, exit codes,
 * and the --baseline-update write path.
 */

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "dist", "index.js");
const TEST_ROOT = path.join(os.tmpdir(), "ar-hygiene-cli-test-" + process.pid + "-" + Date.now());

/** Run `ar [--root TEST_ROOT] <args>`. Never rejects — captures exit code directly. */
function runAr(...args) {
  return new Promise((resolve) => {
    const child = spawn("node", [CLI, "--root", TEST_ROOT, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    const out = [];
    const err = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("close", (code) => {
      resolve({
        stdout: Buffer.concat(out).toString("utf-8"),
        stderr: Buffer.concat(err).toString("utf-8"),
        exitCode: code ?? 1,
      });
    });
  });
}

function mkProjectDir(name) {
  const dir = path.join(TEST_ROOT, "projects", name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

describe("ar hygiene (CLI wiring)", () => {
  after(() => {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it("--help mentions hygiene", async () => {
    const { stdout } = await runAr("--help");
    assert.match(stdout, /ar hygiene/);
    assert.match(stdout, /--baseline-update/);
  });

  it("clean store -> --json grade clean, exit 0, no baseline file written", async () => {
    fs.mkdirSync(TEST_ROOT, { recursive: true });
    const { stdout, exitCode } = await runAr("hygiene", "--json");
    assert.equal(exitCode, 0);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.grade, "clean");
    assert.deepEqual(parsed.fresh, []);
    assert.equal(parsed.baseline_updated, false);
    assert.ok(!fs.existsSync(path.join(TEST_ROOT, "hygiene-baseline.json")), "a bare scan must never write the baseline");
  });

  it("human mode renders a grade banner and 'no baseline yet' hint on a clean store", async () => {
    const { stdout, exitCode } = await runAr("hygiene");
    assert.equal(exitCode, 0);
    assert.match(stdout, /hygiene: CLEAN/);
    assert.match(stdout, /no baseline yet/);
  });

  it("a fresh RED finding (secret pattern) -> exit 1, surfaced under NEW findings", async () => {
    fs.writeFileSync(path.join(TEST_ROOT, "leaked.json"), '{"key":"sk-abcdefghijklmnopqrstuvwxyz012345"}', "utf-8");
    const { stdout, exitCode } = await runAr("hygiene", "--json");
    assert.equal(exitCode, 1, "a NEW red finding must exit 1 (cron-friendly)");
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.grade, "red");
    assert.ok(parsed.fresh.some((f) => f.check === "root-secret-patterns"));
    // Never echo the raw secret anywhere in the JSON payload.
    assert.ok(!stdout.includes("sk-abcdefghijklmnopqrstuvwxyz012345"));
  });

  it("human mode renders the finding + agent_instruction, still exit 1", async () => {
    const { stdout, exitCode } = await runAr("hygiene");
    assert.equal(exitCode, 1);
    assert.match(stdout, /hygiene: RED/);
    assert.match(stdout, /root-secret-patterns/);
    assert.match(stdout, /agent_instruction:/);
  });

  it("--baseline-update seeds the baseline, always exits 0, and writes hygiene-baseline.json", async () => {
    const { stdout, exitCode } = await runAr("hygiene", "--baseline-update");
    assert.equal(exitCode, 0, "seeding the baseline must never itself fail the run");
    assert.match(stdout, /baseline recorded/);
    const baselinePath = path.join(TEST_ROOT, "hygiene-baseline.json");
    assert.ok(fs.existsSync(baselinePath));
    const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf-8"));
    assert.ok(Array.isArray(baseline.stable_ids));
    assert.ok(baseline.stable_ids.length >= 1);
  });

  it("after --baseline-update, a bare run against the SAME store reports zero fresh findings", async () => {
    const { stdout, exitCode } = await runAr("hygiene", "--json");
    assert.equal(exitCode, 0, "a fully-baselined red finding must not fail the run");
    const parsed = JSON.parse(stdout);
    assert.deepEqual(parsed.fresh, []);
    assert.ok(parsed.known_count >= 1);
  });

  it("a NEW junk project dir after baselining -> exactly one fresh finding", async () => {
    mkProjectDir("this-project-does-not-exist");
    const { stdout, exitCode } = await runAr("hygiene", "--json");
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.fresh.length, 1, JSON.stringify(parsed.fresh));
    assert.equal(parsed.fresh[0].check, "junk-project-dirs");
    // Yellow-only fresh finding must NOT fail the run.
    assert.equal(exitCode, 0);
  });

  it("--project scopes fresh/known findings to that project's path prefix", async () => {
    mkProjectDir("scoped-proj-a");
    fs.mkdirSync(path.join(TEST_ROOT, "projects", "scoped-proj-a", "corrections"), { recursive: true });
    fs.writeFileSync(
      path.join(TEST_ROOT, "projects", "scoped-proj-a", "corrections", "2026-07-01--rule.json"),
      "{}",
    );
    const { stdout } = await runAr("--project", "scoped-proj-a", "hygiene", "--json");
    const parsed = JSON.parse(stdout);
    for (const f of [...parsed.fresh]) {
      assert.match(f.path, /^projects\/scoped-proj-a/);
    }
    assert.ok(parsed.fresh.some((f) => f.check === "missing-corrections-index"));
    // The unrelated pre-existing root-secret-patterns / junk-project-dirs
    // findings from earlier tests must be scoped OUT.
    assert.ok(!parsed.fresh.some((f) => f.check === "root-secret-patterns"));
  });
});

// ---------------------------------------------------------------------------
// B2b — `ar hygiene --scrub-raw [--apply]`: backfill for raw transcript dumps
// written before write-time secret scrubbing existed. Dry-run by DEFAULT,
// counts only — it must never print a secret value.
// ---------------------------------------------------------------------------
describe("ar hygiene --scrub-raw (B2b backfill)", () => {
  const ROOT2 = path.join(os.tmpdir(), "ar-scrub-raw-cli-" + process.pid + "-" + Date.now());
  const SK = "sk-" + "testRAW0a1b2c3d4e5f6g7h8i9";
  const GHP = "ghp_" + "TESTFAKERAW0123456789abcdefghij";
  const rawDir = path.join(ROOT2, "projects", "legacy-proj", "journal", "archive", "raw");
  const stagedDir = path.join(ROOT2, "_unclaimed", "s-1", "journal", "archive", "raw");
  const dirty = path.join(rawDir, "2026-01-01--legacy-1.md");
  const clean = path.join(rawDir, "2026-01-02--legacy-2.md");
  const staged = path.join(stagedDir, "2026-01-03--s-1.md");
  const runAr2 = (...args) => new Promise((resolve) => {
    const child = spawn("node", [CLI, "--root", ROOT2, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    const out = []; const err = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("close", (code) => resolve({ stdout: Buffer.concat(out).toString("utf-8"), stderr: Buffer.concat(err).toString("utf-8"), exitCode: code ?? 1 }));
  });
  const legacyBody = [
    JSON.stringify({ type: "user", message: { content: `use ${SK} please` } }),
    JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `pushed with ${GHP}` }] } }),
  ].join("\n");

  after(() => fs.rmSync(ROOT2, { recursive: true, force: true }));

  it("dry-run (default): reports counts, rewrites nothing, prints no secret", async () => {
    fs.mkdirSync(rawDir, { recursive: true });
    fs.mkdirSync(stagedDir, { recursive: true });
    fs.writeFileSync(dirty, `---\nproject: legacy-proj\nsessionId: legacy-1\nsource: hook-archive\n---\n${legacyBody}`);
    fs.writeFileSync(clean, "---\nproject: legacy-proj\nsessionId: legacy-2\n---\nnothing secret here\n");
    fs.writeFileSync(staged, `---\nproject: auto\nsessionId: s-1\n---\nstaged ${SK}\n`);
    const before = [dirty, clean, staged].map((f) => fs.readFileSync(f, "utf-8"));

    const { stdout, stderr, exitCode } = await runAr2("hygiene", "--scrub-raw");
    assert.equal(exitCode, 0, stderr);
    assert.match(stdout, /dry-run/i);
    assert.match(stdout, /3 raw file/);
    assert.match(stdout, /2 (hold|contain)/);
    assert.match(stdout, /--apply/);
    for (const s of [SK, GHP]) assert.ok(!stdout.includes(s) && !stderr.includes(s), "never print a secret value");
    assert.deepEqual([dirty, clean, staged].map((f) => fs.readFileSync(f, "utf-8")), before, "dry-run changes nothing");
  });

  it("--json dry-run returns the count object", async () => {
    const { stdout, exitCode } = await runAr2("hygiene", "--scrub-raw", "--json");
    assert.equal(exitCode, 0);
    const r = JSON.parse(stdout);
    assert.equal(r.apply, false);
    assert.equal(r.scanned, 3);
    assert.equal(r.withSecrets, 2);
    assert.equal(r.redactions, 3);
    assert.equal(r.rewritten, 0);
    assert.ok(!stdout.includes(SK));
  });

  it("--apply rewrites only the dirty files, records secretsRedacted, keeps JSONL valid; a second --apply finds nothing", async () => {
    const cleanBefore = fs.readFileSync(clean, "utf-8");
    const { stdout, exitCode } = await runAr2("hygiene", "--scrub-raw", "--apply", "--json");
    assert.equal(exitCode, 0);
    const r = JSON.parse(stdout);
    assert.equal(r.apply, true);
    assert.equal(r.rewritten, 2);
    assert.ok(!stdout.includes(SK) && !stdout.includes(GHP));

    const d = fs.readFileSync(dirty, "utf-8");
    assert.ok(!d.includes(SK) && !d.includes(GHP), "secrets gone from disk");
    assert.match(d, /^secretsRedacted: 2$/m);
    assert.match(d, /^project: legacy-proj$/m, "frontmatter kept");
    for (const l of d.split("\n").filter((x) => x.startsWith("{"))) assert.doesNotThrow(() => JSON.parse(l));
    assert.ok(!fs.readFileSync(staged, "utf-8").includes(SK), "_unclaimed staged dumps are covered too");
    assert.equal(fs.readFileSync(clean, "utf-8"), cleanBefore, "a clean file is never rewritten");

    const again = JSON.parse((await runAr2("hygiene", "--scrub-raw", "--apply", "--json")).stdout);
    assert.equal(again.withSecrets, 0);
    assert.equal(again.rewritten, 0);
  });
});
