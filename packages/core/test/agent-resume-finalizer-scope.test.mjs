// agent-resume: the workspace fingerprint (Stop hook, detached SessionEnd finalizer) reads the user's repo and never
// writes to it. A plain `git status` refreshes a stat-dirty index and rewrites .git/index as a side effect (taking
// index.lock while the user's own git command may need it); the fingerprint must not.
import { after } from "node:test";
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { captureWorkspaceFingerprint } from "agent-recall-core";

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, stdio: ["ignore", "pipe", "ignore"] });
const sha = (p) => crypto.createHash("sha1").update(fs.readFileSync(p)).digest("hex");

/** A committed repo whose index is stat-stale but content-clean: what a plain `git status` would rewrite. */
function staleRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ar-ws-ro-"));
  dirs.push(repo);
  git(repo, "init", "-q");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  git(repo, "add", "a.txt");
  git(repo, "commit", "-q", "-m", "init");
  const past = new Date(Date.now() - 3600e3);
  fs.utimesSync(path.join(repo, "a.txt"), past, past);
  return repo;
}

describe("workspace fingerprint is read-only on the user's repo", () => {
  it("does not rewrite a stat-stale .git/index and leaves no index.lock", () => {
    const repo = staleRepo();
    const index = path.join(repo, ".git", "index");
    const before = sha(index);
    const ws = captureWorkspaceFingerprint(repo);
    assert.equal(ws.dirty_count, 0, JSON.stringify(ws));
    assert.equal(sha(index), before, "the fingerprint rewrote .git/index");
    assert.ok(!fs.existsSync(path.join(repo, ".git", "index.lock")));
  });

  it("control: a plain `git status` in the same state does rewrite the index (the test above is not vacuous)", () => {
    const repo = staleRepo();
    const index = path.join(repo, ".git", "index");
    const before = sha(index);
    execFileSync("git", ["status", "--porcelain"], { cwd: repo, stdio: ["ignore", "pipe", "ignore"] });
    assert.notEqual(sha(index), before);
  });
});
