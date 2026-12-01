// Repo identity from the filesystem (coordinator, pre-PR): `gitRootsOf` walks up from cwd to the first `.git` — a
// directory (toplevel = its parent, common dir = it) or a file `gitdir: <path>` (linked worktree / submodule; common
// dir = <gitdir>/commondir when present, else the gitdir). No process on the hot path; a `git rev-parse` spawn only
// when the parse fails (or GIT_DIR / GIT_COMMON_DIR / GIT_WORK_TREE are set in the env).
import { after } from "node:test";
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { gitRootsOf, fsGitRoots } from "agent-recall-core";

const tmp = [];
after(() => { for (const d of tmp) fs.rmSync(d, { recursive: true, force: true }); });
const mk = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); tmp.push(d); return d; };
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.email=t@example.test", "-c", "user.name=t", "-c", "protocol.file.allow=always", ...a], { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
const real = (p) => fs.realpathSync(p);
/** What git itself says (the reference the fs parse must equal). */
function revParse(cwd) {
  const [top, common] = git(cwd, "rev-parse", "--show-toplevel", "--git-common-dir").trim().split("\n");
  return { toplevel: real(top), commonDir: real(path.isAbsolute(common) ? common : path.resolve(cwd, common)) };
}
const norm = (r) => r && { toplevel: real(r.toplevel), commonDir: real(r.commonDir) };
function repo() {
  const d = mk("ar-roots-");
  git(d, "init", "-q"); fs.writeFileSync(path.join(d, "f"), "x"); git(d, "add", "f"); git(d, "commit", "-qm", "c");
  return d;
}

describe("fsGitRoots equals `git rev-parse --show-toplevel --git-common-dir`", () => {
  it("main checkout (toplevel and a subdirectory)", () => {
    const d = repo();
    fs.mkdirSync(path.join(d, "a", "b"), { recursive: true });
    for (const cwd of [d, path.join(d, "a", "b")]) assert.deepEqual(norm(fsGitRoots(cwd)), revParse(cwd), cwd);
  });
  it("linked worktree: toplevel = the worktree, common dir = the main .git", () => {
    const d = repo();
    const wt = path.join(d, ".claude", "worktrees", "x");
    git(d, "worktree", "add", "-q", wt);
    assert.deepEqual(norm(fsGitRoots(wt)), revParse(wt));
    assert.equal(real(fsGitRoots(wt).commonDir), real(path.join(d, ".git")));
  });
  it("submodule: its own module dir, not the superproject's .git", () => {
    const sub = repo(), sup = repo();
    git(sup, "submodule", "add", "-q", sub, "mod");
    const cwd = path.join(sup, "mod");
    assert.deepEqual(norm(fsGitRoots(cwd)), revParse(cwd));
    assert.equal(real(fsGitRoots(cwd).commonDir), real(path.join(sup, ".git", "modules", "mod")));
  });
});

describe("mirrors", () => {
  it("a directory outside any repo → null (gitRootsOf too)", () => {
    const d = mk("ar-roots-none-");
    assert.equal(fsGitRoots(d), null);
    assert.equal(gitRootsOf(d), null);
  });
  it("a nested repo → the inner repo", () => {
    const outer = repo();
    const inner = path.join(outer, "vendor", "inner");
    fs.mkdirSync(inner, { recursive: true });
    git(inner, "init", "-q");
    assert.equal(real(fsGitRoots(inner).toplevel), real(inner));
    assert.equal(real(fsGitRoots(inner).commonDir), real(path.join(inner, ".git")));
  });
  it("a hanging `git` on PATH does not slow gitRootsOf down for a parseable repo (no spawn)", () => {
    const d = repo();
    const stub = mk("ar-slow-git-");
    fs.writeFileSync(path.join(stub, "git"), "#!/bin/sh\nsleep 2\nexit 1\n", { mode: 0o755 });
    const prev = process.env.PATH;
    process.env.PATH = `${stub}${path.delimiter}${prev}`;
    try {
      const t0 = Date.now();
      const r = gitRootsOf(d);
      assert.ok(Date.now() - t0 < 500);
      assert.equal(real(r.toplevel), real(d));
    } finally { process.env.PATH = prev; }
  });
});
