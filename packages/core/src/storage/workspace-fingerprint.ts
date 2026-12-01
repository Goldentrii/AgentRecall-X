/**
 * workspace-fingerprint.ts — pointer-only snapshot of the git workspace (agent-resume SPEC §1.5).
 * Truth is always a LIVE `git` at resume time; this is a drift signal. 800 ms budget, never throws.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { privatizePath } from "./action-class.js";
import type { WorkspaceFingerprint } from "./action-log.js";

export const WS_TIMEOUT_MS = 800;

/**
 * GIT_OPTIONAL_LOCKS=0: read-only on the user's repo. A plain `git status` refreshes a stat-stale index and rewrites
 * .git/index (taking index.lock) as a side effect; this runs in the Stop hook and in the detached finalizer, which
 * must write nothing outside the AgentRecall root nor hold the lock the user's own git command needs.
 */
function git(cwd: string, args: string[], timeout: number): string {
  return execFileSync("git", args, { cwd, timeout, encoding: "utf-8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 4 * 1024 * 1024 });
}

export interface GitRoots { toplevel: string; commonDir: string }

const realOr = (p: string): string => { try { return fs.realpathSync(p); } catch { return p; } };

/**
 * Repo toplevel + common dir from the FILESYSTEM — no process (coordinator, pre-PR: a 300 ms `git rev-parse` timed out
 * on a loaded machine, repo identity became null and the redo guard failed open). Walk up from realpath(cwd) to the
 * first `.git`: a directory → toplevel = its parent, common dir = it; a file `gitdir: <path>` (linked worktree or
 * submodule; relative to the file's directory) → common dir = `<gitdir>/<commondir>` when that file exists, else the
 * gitdir itself. Returns null when no `.git` exists up to the root, undefined when the layout cannot be parsed (inside
 * a git dir, a `.git` without HEAD, an unreadable or malformed file) — then the caller asks git.
 */
export function fsGitRoots(cwd: string): GitRoots | null | undefined {
  let dir: string;
  try { dir = fs.realpathSync(cwd); } catch { return undefined; }
  for (let guard = 0; guard < 256; guard++) {
    if (path.basename(dir) === ".git") return undefined; // inside a git dir: git's own rules apply
    const dotgit = path.join(dir, ".git");
    let st: fs.Stats | null = null;
    try { st = fs.statSync(dotgit); } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
    }
    if (st) {
      try {
        if (st.isDirectory()) return fs.existsSync(path.join(dotgit, "HEAD")) ? { toplevel: dir, commonDir: dotgit } : undefined;
        if (!st.isFile()) return undefined;
        const m = /^gitdir:[ \t]*(.+?)[ \t]*$/m.exec(fs.readFileSync(dotgit, "utf-8"));
        if (!m) return undefined;
        const gitdir = realOr(path.resolve(dir, m[1]));
        if (!fs.existsSync(path.join(gitdir, "HEAD"))) return undefined;
        let common = gitdir;
        try { const c = fs.readFileSync(path.join(gitdir, "commondir"), "utf-8").trim(); if (c) common = realOr(path.resolve(gitdir, c)); } catch { /* no commondir: the gitdir */ }
        return { toplevel: dir, commonDir: common };
      } catch { return undefined; }
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return undefined;
}

/** Fallback spawn timeout: only reached when the filesystem parse cannot decide. */
export const GIT_ROOTS_SPAWN_TIMEOUT_MS = 1500;
const spawnCache = new Map<string, GitRoots>();

/**
 * Repo toplevel + common dir for `cwd`, or null (not a repo / git missing / timeout). ONE resolver for every caller
 * (ingest enrichment, the redo guard's repo identity, the workspace fingerprint, project identity, resume): the
 * filesystem parse first; `git rev-parse` only when it cannot decide, or when GIT_DIR / GIT_COMMON_DIR /
 * GIT_WORK_TREE are set in this process's env (git's own rules then). Spawn results are cached per cwd per process.
 */
export function gitRootsOf(cwd: string, timeout = GIT_ROOTS_SPAWN_TIMEOUT_MS): GitRoots | null {
  const envGit = process.env["GIT_DIR"] || process.env["GIT_COMMON_DIR"] || process.env["GIT_WORK_TREE"];
  if (!envGit) {
    const r = fsGitRoots(cwd);
    if (r !== undefined) return r;
  }
  const key = `${cwd}\0${envGit ?? ""}`;
  const hit = spawnCache.get(key);
  if (hit) return hit;
  try {
    const [top, common] = git(cwd, ["rev-parse", "--show-toplevel", "--git-common-dir"], timeout).trim().split("\n");
    if (!top) return null;
    const commonAbs = common ? (path.isAbsolute(common) ? common : path.resolve(cwd, common)) : path.join(top, ".git");
    const out = { toplevel: top, commonDir: commonAbs };
    spawnCache.set(key, out);
    return out;
  } catch { return null; }
}

export function captureWorkspaceFingerprint(cwd: string, opts: { timeoutMs?: number; home?: string } = {}): WorkspaceFingerprint {
  const t0 = Date.now();
  const budget = opts.timeoutMs ?? WS_TIMEOUT_MS;
  const captured_at = new Date().toISOString();
  try {
    const roots = gitRootsOf(cwd, budget);
    if (!roots) return { captured_at, error: "not-a-git-repo" };
    const left = budget - (Date.now() - t0);
    if (left <= 0) return { captured_at, timeout: true };
    const out = git(cwd, ["status", "--porcelain=v2", "-b"], left);
    const ws: WorkspaceFingerprint = { captured_at };
    const mainRoot = path.basename(roots.commonDir) === ".git" ? path.dirname(roots.commonDir) : roots.commonDir;
    ws.git_root = privatizePath(mainRoot, { home: opts.home });
    if (path.resolve(mainRoot) !== path.resolve(roots.toplevel)) ws.worktree = privatizePath(roots.toplevel, { home: opts.home });
    const dirty: string[] = [];
    for (const line of out.split("\n")) {
      if (line.startsWith("# branch.oid ")) ws.head = line.slice(13, 25);
      else if (line.startsWith("# branch.head ")) ws.branch = line.slice(14);
      else if (line.startsWith("# branch.upstream ")) ws.upstream = line.slice(18);
      else if (line.startsWith("# branch.ab ")) {
        const m = /\+(\d+) -(\d+)/.exec(line);
        if (m) { ws.ahead = Number(m[1]); ws.behind = Number(m[2]); }
      } else if (line && !line.startsWith("#")) {
        const p = line.split(/\s/).pop() ?? "";
        dirty.push(p);
      }
    }
    ws.dirty_count = dirty.length;
    ws.dirty_paths = dirty.slice(0, 10).map((p) => privatizePath(p, { home: opts.home }).slice(0, 200));
    return ws;
  } catch (e) {
    const code = (e as { code?: string; signal?: string })?.code;
    return (code === "ETIMEDOUT" || (e as { signal?: string })?.signal === "SIGTERM") ? { captured_at, timeout: true } : { captured_at, error: "git-failed" };
  }
}
