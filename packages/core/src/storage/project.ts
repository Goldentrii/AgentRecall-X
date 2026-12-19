/**
 * Project detection and listing.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getLegacyRoot, getTenantContext, isTenantScoped } from "../types.js";
import { projectsRootDir, UNCLAIMED_PROJECT, isUnclaimedProject, isUserScopeProject } from "./paths.js";
import { normalizeProjectSlug, PROJECT_SLUG_MAX_BYTES, PROJECT_SLUG_ONE_ONLY, PROJECT_SLUG_RE, projectSlugSuggestion } from "./sanitize.js";
import { bookkeep, inReadScope } from "./deferred-bookkeeping.js";
import { resolveProjectAlias } from "./project-aliases.js";
import type { ProjectInfo } from "../types.js";

const execFileAsync = promisify(execFile);

/**
 * Common directory names that are not valid project slugs.
 * These appear as cwd basename when the agent is not inside a project.
 */
const BLOCKED_SLUGS = new Set([
  "Downloads", "Projects", "default", "Documents", "Desktop",
  "tmp", "node_modules", "dist", "src", ".aam", "phase-1",
]);

// ── Slug validation ──────────────────────────────────────────────────────────

/**
 * Deny-list of generic words that are clearly not project names.
 * Checked case-insensitively.
 */
const SLUG_DENY_LIST = new Set([
  "build", "runtime", "palace", "mcp", "default",
  "phase-1", "monitor", "test",
  // fix5 (2026-09-11): the literal "auto" is the resolve-me API sentinel
  // (`resolveProject` special-cases it BEFORE this list is consulted), never
  // a legitimate project name — yet through v3.4.48 it passed this gate, so
  // card/rescue writers that fell back to a literal "auto" slug materialized
  // the projects/auto/ dumping ground (422+ journals on the live store).
  // Same deny-class as "default"; adding the row here closes every gate that
  // consults isValidProjectSlug at once (class-not-instance).
  "auto",
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** What a caller may type: case and "." are allowed here (the directory is normalized on write). */
const SLUG_CHARSET_RE = /^[A-Za-z0-9._-]+$/;

/**
 * The slug rules, as a table (class-not-instance: a new rule is a new row).
 * `shape` rules are about spelling only — a name failing nothing else still
 * has a well-defined normalized slug; `identity` rules mean "not a project".
 * Deny-list and UUID rows also look at the NORMALIZED form, so "auto-" /
 * "phase_1" cannot slip past as the directory "auto" / "phase-1".
 * B1 (2026-11-27) added the two shape rows: list strings ("a b c") and >64-byte
 * names used to pass and became 95-char dirs + cwd-allowlist entries.
 */
type SlugRule = readonly [problem: string, kind: "shape" | "identity", fails: (raw: string, norm: () => string) => boolean];
const SLUG_RULES: readonly SlugRule[] = [
  ["empty", "identity", (s) => !s],
  ["charset: only letters, digits, '.', '_' and '-' (no spaces or lists)", "shape", (s) => !SLUG_CHARSET_RE.test(s)],
  [`longer than ${PROJECT_SLUG_MAX_BYTES} bytes`, "shape", (s) => Buffer.byteLength(s, "utf-8") > PROJECT_SLUG_MAX_BYTES],
  ["UUID", "identity", (s, n) => UUID_RE.test(s) || UUID_RE.test(n())],
  [".md suffix", "identity", (s) => /\.md$/i.test(s)],
  ["_ prefix (reserved)", "identity", (s) => s.startsWith("_")],
  [". prefix (hidden)", "identity", (s) => s.startsWith(".")],
  ["path traversal", "identity", (s) => s.includes("..") || s.includes("/") || s.includes("\\")],
  ["reserved word", "identity", (s, n) => SLUG_DENY_LIST.has(s.toLowerCase()) || SLUG_DENY_LIST.has(n())],
  ["no letter", "identity", (s) => !/[a-zA-Z]/.test(s)],
];

function failingSlugRules(slug: string): SlugRule[] {
  const s = typeof slug === "string" ? slug : "";
  let norm: string | undefined;
  const n = (): string => (norm ??= normalizeProjectSlug(s));
  return SLUG_RULES.filter(([, , fails]) => fails(s, n));
}

/** The first slug rule `slug` breaks, or null when it is a valid project slug. */
export function projectSlugProblem(slug: string): string | null {
  return failingSlugRules(slug)[0]?.[0] ?? null;
}

/**
 * Validate whether a string is a legitimate project slug (see SLUG_RULES):
 * at most PROJECT_SLUG_MAX_BYTES of `[A-Za-z0-9._-]`, at least one letter, not a
 * UUID, not `*.md`, not `_`/`.`-prefixed, no traversal, not a reserved word —
 * and its normalized form (the directory name) is not reserved either.
 * Invariant (property-tested): valid ⇒ `normalizeProjectSlug(slug)` matches
 * PROJECT_SLUG_RE and is itself valid.
 */
export function isValidProjectSlug(slug: string): boolean {
  return failingSlugRules(slug).length === 0;
}

/**
 * THE mapping from an auto-DETECTED name (cwd basename, git remote, env var,
 * transcript cwd, working-memory cwd) to a project slug — every detector uses
 * this one helper (review MEDIUM-2, fix round 1), so "My App" means `my-app`
 * on every path (MCP, hook-end, orphan rescue, the live continuity line):
 *   - a valid slug → itself (unchanged, case kept);
 *   - breaks ONLY `shape` rules (spaces, non-ASCII, >64 bytes) → its normalized
 *     slug, the same directory the pre-B1 sanitizer created for it;
 *   - breaks an `identity` rule (UUID, *.md, _/. prefix, reserved, no letter) → null.
 * Explicit slugs never go through this: they are rejected (resolveProject).
 */
export function slugForDetectedName(name: string): string | null {
  const failing = failingSlugRules(name);
  if (failing.length === 0) return name;
  if (failing.some(([, kind]) => kind !== "shape")) return null;
  const n = normalizeProjectSlug(name);
  return isValidProjectSlug(n) ? n : null;
}

/**
 * This directory's own git identity, or null when it is not (recognizably)
 * a git repo. Prefers the remote origin's basename (matches a fork/clone's
 * intended project name even when the local directory is named differently);
 * falls back to the toplevel directory's own basename for a git repo with no
 * remote configured yet. Never throws.
 *
 * Factored out of `detectProject` (CRITICAL-3 fix, red-team 2026-08-18) so
 * BOTH call sites that need "does this exact directory have its own git
 * identity, and what is it" — the cwd-allowlist ancestor-match gate below,
 * and step 3's own git-detection fallback — share one implementation instead
 * of two independently-drifting `execFile` calls.
 */
async function detectGitIdentity(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["config", "--get", "remote.origin.url"], { cwd, timeout: 3000 });
    const remote = stdout.trim();
    if (remote) {
      const name = path.basename(remote, ".git");
      if (name) return name;
    }
  } catch {
    // fall through to toplevel basename
  }
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], { cwd, timeout: 3000 });
    const root = stdout.trim();
    if (root) return path.basename(root);
  } catch {
    // not a git repo (or git unavailable) at this cwd
  }
  return null;
}

/**
 * The git toplevel DIRECTORY for `cwd` (its own `.git` root, walked
 * upward), as an absolute path — or null when `cwd` is not inside a git
 * repo (or git is unavailable).
 *
 * CRITICAL-2 regression fix (2026-08-20): distinct from `detectGitIdentity`
 * above, which returns a NAME derived from the remote or the toplevel
 * basename. The ancestor-match gate in `detectProject` needs the actual
 * DIRECTORY the toplevel resolves to, to tell "cwd is merely a
 * subdirectory of the SAME repo the cwd-allowlist override was registered
 * for" apart from "cwd is inside a genuinely different, nested repo" — a
 * NAME comparison alone conflates the two whenever the override's slug
 * deliberately disagrees with the git remote name (the override's entire
 * reason for existing — see cwd-allowlist.ts's header comment).
 */
async function detectGitToplevel(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--show-toplevel"], { cwd, timeout: 3000 });
    const root = stdout.trim();
    return root || null;
  } catch {
    return null;
  }
}

/**
 * Does `dir` look like a genuine project root, as opposed to a parent/
 * staging directory a caller merely happened to be sitting in? Checked
 * directly at `dir` — never a parent — same discipline `isValidProjectSlug`
 * already applies to slugs: an identity gate, not a heuristic that widens
 * with proximity to a real project.
 *
 * CRITICAL-3 fix (red-team, 2026-08-18): `resolveProject` used to register
 * `process.cwd()` into a project's cwd-allowlist for ANY explicit slug, with
 * no check that the cwd was itself recognizable as a project — so one
 * ordinary `ar write "..." --project X` run from a shallow/parent directory
 * (e.g. `~/Projects`, a monorepo root, `~/Desktop`) permanently annexed
 * every distinctly-identified git repo nested underneath it into `X`
 * (`findProjectByCwd`'s longest-prefix match then outranked git-remote
 * detection in `detectProject`, forever, with no expiry). `.git` covers both
 * a real repo directory and a git WORKTREE (whose `.git` is a plain file
 * pointing at the real gitdir, not a directory — `fs.existsSync` covers
 * either shape).
 */
function isProjectRoot(dir: string): boolean {
  try {
    return fs.existsSync(path.join(dir, ".git")) || fs.existsSync(path.join(dir, "package.json"));
  } catch {
    return false;
  }
}

/**
 * Auto-detect project slug from environment, git, or cwd.
 * No caching — each call re-detects from the current environment.
 * Use AGENT_RECALL_PROJECT env var for a stable override across calls.
 */
export async function detectProject(): Promise<string> {
  // 0. Hosted multi-tenant mode: the server's env and cwd say nothing about
  // the remote agent's project, so "auto" resolves to the tenant's default.
  const tenant = getTenantContext();
  if (tenant) return tenant.defaultProject;

  // 1. Env var — stable explicit override
  if (process.env.AGENT_RECALL_PROJECT) {
    return process.env.AGENT_RECALL_PROJECT;
  }

  const cwd = process.cwd();

  // 2. cwd-allowlist match — explicit per-project mapping wins over
  // heuristics, for an EXACT registration. Solves the wrong-project-routing
  // bug where ~/Projects/prismma-web loaded `prismma` (video gen) instead of
  // `prismma-gateway`.
  //
  // CRITICAL-3 fix (red-team, 2026-08-18): an EXACT allowlist match (the
  // registered path IS `cwd`) is still trusted outright — that is the
  // legitimate override case above. An ANCESTOR match (the registered path
  // is a strict PARENT of `cwd`) is weaker evidence: it must yield to this
  // directory's OWN git identity when it has one and it disagrees, so a
  // broad allowlist entry registered for a shallow/parent directory (whether
  // freshly blocked by `isProjectRoot` below, or a legacy entry that predates
  // this fix) can never silently outrank a distinctly-identified git repo
  // nested underneath it.
  let gitIdentityFromGate: string | null = null;
  try {
    const { findProjectByCwdWithExactness, normalizePath, pathCompareKey } = await import("./cwd-allowlist.js");
    const hit = findProjectByCwdWithExactness(cwd);
    if (hit) {
      if (hit.exact) return hit.slug;

      // Directory-identity check (CRITICAL-2 regression fix, 2026-08-20 —
      // reports/2026-08-20-identity-trust-review.md): the ORIGINAL
      // ancestor-vs-exact gate compared `ownGit` (a NAME derived from cwd's
      // git remote/toplevel BASENAME) against `hit.slug` — but `hit.slug`
      // is precisely the value an override exists to DISAGREE with (e.g.
      // "prismma-gateway" vs the raw remote name "prismma"). That name
      // comparison meant ANY session run from a subdirectory of an
      // overridden root fell through to raw git identity instead of
      // inheriting the override, reproducing the exact prismma-web/prismma
      // cross-contamination incident this allowlist exists to prevent — for
      // the single most common calling pattern (a subdirectory of the repo
      // root, not the literal root itself).
      //
      // Fix: compare DIRECTORY identity, not name identity. If `cwd`'s own
      // git toplevel resolves to `hit.matchedPath` itself, `cwd` is merely a
      // deeper directory INSIDE the same repo the override was registered
      // for — the ancestor match wins outright, exactly like an exact
      // match, regardless of what the remote name says. Only when `cwd`'s
      // own git toplevel resolves to a genuinely DIFFERENT directory (a
      // nested, distinct repo — CRITICAL-3's actual annexation scenario)
      // does git identity get a chance to override the ancestor claim.
      // Compare via normalizePath + pathCompareKey (CI windows-latest fix,
      // 2026-10-12): git may return a different-but-equivalent spelling of
      // the same directory than the allowlist stored — an 8.3 short-name
      // alias (GitHub's TEMP is C:\Users\RUNNER~1\…) or a case variation
      // (NTFS is case-insensitive). realpath.native canonicalizes both
      // sides; the key folds case on win32. A raw string compare here sent
      // every short-name/case-differing session to raw git identity.
      const ownToplevel = await detectGitToplevel(cwd);
      if (ownToplevel && pathCompareKey(normalizePath(ownToplevel)) === pathCompareKey(hit.matchedPath)) {
        return hit.slug;
      }

      const ownGit = await detectGitIdentity(cwd);
      if (!ownGit || ownGit === hit.slug) return hit.slug;
      gitIdentityFromGate = ownGit; // reuse below — avoid a second `git` shell-out
    }
  } catch {
    // never let allowlist scan break detection
  }

  // 3. Git repo name (async) — reuses the identity resolved above when the
  // ancestor-match gate already computed it.
  const gitIdentity = gitIdentityFromGate ?? (await detectGitIdentity(cwd));
  if (gitIdentity) return gitIdentity;

  // 4. package.json name
  const pkgPath = path.join(cwd, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
      if (pkg.name) return (pkg.name as string).replace(/^@[^/]+\//, "");
    } catch {
      // fall through
    }
  }

  // 5. Basename of cwd — but check if it looks like the home directory username
  const candidate = path.basename(cwd);
  const homeDir = process.env.HOME ?? process.env.USERPROFILE ?? "";
  const homeBasename = homeDir ? path.basename(homeDir) : "";

  if (candidate && candidate !== homeBasename) {
    if (BLOCKED_SLUGS.has(candidate) || candidate.length < 2) {
      throw new Error(
        `Cannot auto-detect project: cwd basename "${candidate}" is a common system directory. ` +
        `Set AGENT_RECALL_PROJECT env var or pass project explicitly to specify a project.`
      );
    }
    return candidate;
  }

  // 6. cwd resolved to home dir username — try package.json in parent dirs
  let searchDir = cwd;
  for (let i = 0; i < 3; i++) {
    const pkg = path.join(searchDir, "package.json");
    if (fs.existsSync(pkg)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pkg, "utf-8"));
        if (parsed.name) return (parsed.name as string).replace(/^@[^/]+\//, "");
      } catch { /* fall through */ }
    }
    const parent = path.dirname(searchDir);
    if (parent === searchDir) break;
    searchDir = parent;
  }

  // 7. Final fallback: use the directory name even if it matches username
  return candidate || "default";
}

/**
 * fix5 (2026-09-11) — record provenance for a staged (failed) resolution.
 * Fire-and-forget and NEVER throws/rejects: provenance is metadata about a
 * failure, and it must never turn a working staged write into a broken one.
 * Uses a dynamic import (the same pattern this file already uses for
 * cwd-allowlist.js) so the unclaimed module's own static import of
 * `isValidProjectSlug` from THIS file never forms a static cycle.
 */
async function stageFailedResolution(reason: string, candidate: string | null): Promise<void> {
  try {
    const { recordUnclaimedProvenance } = await import("./unclaimed.js");
    const { getSessionId } = await import("./session.js");
    const provenance = {
      cwd: isTenantScoped() ? "(hosted)" : process.cwd(),
      reason,
      slug_candidates: candidate ? [{ slug: candidate, count: 1 }] : [],
      slug_confidence: 0,
    };
    const sid = getSessionId();
    await bookkeep({ key: `unclaimed:${sid}`, apply: () => { recordUnclaimedProvenance(sid, provenance); } });
  } catch {
    // provenance is best-effort — never let it break resolution
  }
}

/**
 * Resolve "auto" project to actual slug.
 *
 * When a caller passes an explicit slug we auto-register the current cwd
 * into that project's cwd-allowlist (idempotent), so future calls from the
 * same directory route correctly without needing the explicit slug. This is
 * the migration path for existing projects — the allowlist fills itself over
 * normal use.
 *
 * Slug validation: if an explicit slug fails `isValidProjectSlug()` AND no
 * project directory already exists for it, resolution throws — preventing
 * garbage slugs from creating new directories. Existing (already-on-disk)
 * invalid slugs still resolve so reads of legacy data don't break.
 */
export async function resolveProject(project: string | undefined): Promise<string> {
  // fix5 (2026-09-11): the staging sentinel round-trips. A caller that
  // already holds a staged resolution (e.g. `ar saveall` for a session with
  // no project guess) must be able to pass it back through the normal
  // resolution seam without tripping the invalid-slug throw below — the
  // sentinel is deliberately NOT a valid slug so nothing else accepts it.
  // No allowlist registration, no dir probe: it is not a project.
  if (isUnclaimedProject(project)) return UNCLAIMED_PROJECT;

  // v3.6 user scope: the user-scope sentinel is never a project. A tool's `project` argument must not be able to
  // address the user scope (only check's human_correction.scope does, internally), so it is refused here even
  // if a `projects/_user` directory were planted on disk.
  if (isUserScopeProject(project)) {
    throw new Error(
      `Invalid project slug "${project}": it names the user scope, which is not a project. ` +
      `To record a rule for every project, pass human_correction.scope "user" to check.`,
    );
  }

  // Hosted: one spelling per project. Hosted slugs are lowercase-only (PROJECT_SLUG_RE, the server's PROJECT_RE,
  // TenantContext.lastProject), but an explicit argument used to pass through with its own case, so
  // "AgentRecall-X" and "agentrecall-x" became two directories on the case-sensitive server, and the mixed-case one
  // was invisible to tenantProjectSlugs (routing, /review). Fold case here, before any path use; refuse anything
  // else that is not a hosted slug instead of creating a directory hosted listing can never see.
  if (isTenantScoped() && project !== undefined) project = canonicalTenantSlug(project);

  if (!project || project === "auto") {
    // v3.6 Wave 3 — hosted only: "auto" is routed by evidence strength (routeTenantProject below) instead of always
    // landing in the tenant's default project. The local stdio path below is untouched.
    if (isTenantScoped()) return (await routeTenantProject(undefined)).slug;
    // fix5 (2026-09-11, eval-standard S5 plan #5): a FAILED auto-detection no
    // longer throws, and an INVALID auto-detected slug no longer resolves to
    // a legacy junk dir — both return the staging sentinel instead, so the
    // caller's write routes to `_unclaimed/<session>/` (projectSubPath's
    // sentinel seam) and can NEVER materialize `projects/<garbage>`. This
    // removes the old existing-dir escape hatch FOR AUTO-DETECTION ONLY: it
    // let new writes keep landing in `default/`-class dumping grounds just
    // because the dir already existed. Ghost/legacy dirs remain fully
    // readable when EXPLICITLY scoped (the explicit-slug branch below is
    // unchanged) — the eval's gq20 relies on exactly that.
    let detected: string;
    try {
      detected = await detectProject();
    } catch {
      await stageFailedResolution("detect-failed", null);
      return UNCLAIMED_PROJECT;
    }
    const slug = slugForDetectedName(detected);
    if (slug === null) {
      await stageFailedResolution(`invalid-detected:${detected}`, detected);
      return UNCLAIMED_PROJECT;
    }
    return slug;
  }

  // Owner-created project alias (storage/project-aliases.ts): a slug merged into another project resolves to that
  // project, BEFORE the existence probes and the "valid slug returned as-is" return below — otherwise the next write
  // under the old name would re-create its directory. Read-only lookup.
  const aliased = resolveProjectAlias(project);
  if (aliased.via !== undefined) project = aliased.slug;

  // Explicit slug: validate before allowing new directory creation
  if (!isValidProjectSlug(project)) {
    // See comment above — deliberately raw, not routed through resolveProjectDirName.
    const projectDir = path.join(projectsRootDir(), project);
    // v3.6: the existing-dir escape hatch only covers a directory directly under projects/. A slug such as
    // "../user" joins to `<root>/user` (the user scope), which exists once a user rule does; it must not count.
    const rel = path.relative(projectsRootDir(), projectDir);
    // Exactly ONE path segment: "user/corrections" would otherwise count once a real project named "user" has
    // corrections (projects/user/corrections exists) and resolve to a nested slug.
    const directChild = rel !== "" && !path.isAbsolute(rel) && rel !== ".." && !/[\\/]/.test(rel);
    if (!directChild || !fs.existsSync(projectDir)) {
      // review LOW (fix round 1): still a rejection, but when the name only
      // breaks shape rules and its normalized project already exists, say so.
      const suggested = slugForDetectedName(project);
      let hint = "";
      try {
        // The suggested slug's OWN dir only — never one reached through legacy-spelling
        // resolution (a list string normalizes onto the 96-char junk dir's slug; re-review
        // MEDIUM, fix round 2).
        if (suggested !== null && fs.existsSync(path.join(projectsRootDir(), suggested))) hint = ` Use "${suggested}".`;
      } catch {
        // a hint is best-effort; the rejection below must still happen
      }
      throw new Error(
        `Invalid project slug "${project}" (${projectSlugProblem(project)}). Slugs are at most ` +
        `${PROJECT_SLUG_MAX_BYTES} bytes of letters, digits, "_" or "-", contain at least one letter, ` +
        `and cannot be UUIDs, end with .md, start with _ or ., or be a reserved word ` +
        `(${[...SLUG_DENY_LIST].join(", ")}). Pass exactly one project slug (a list of projects is not a slug).${hint}`
      );
    }
    // Existing dir — allow resolution for backward compat but skip allowlist registration
    return project;
  }

  // CRITICAL-3 fix (red-team, 2026-08-18): only register `cwd` into the
  // allowlist when this EXACT directory is itself a recognizable project
  // root (`isProjectRoot`, above). The explicit write still resolves to
  // `project` unconditionally either way — this gate only controls the SIDE
  // EFFECT of teaching the allowlist about this cwd for FUTURE "auto" calls.
  // Without it, a single write from a parent/staging directory permanently
  // annexed every distinctly-identified git repo nested underneath it (see
  // `isProjectRoot`'s doc comment for the full repro).
  try {
    const cwd = process.cwd();
    // Hosted: the server's cwd is not the agent's — never teach a tenant's allowlist about it.
    if (!isTenantScoped() && isProjectRoot(cwd)) {
      // Teaching the allowlist is bookkeeping: a read must not register a directory. The write is queued, but
      // the registration is visible to this process's next "auto" resolution at once (notePendingCwd), so
      // deferring it never changes what a following read resolves to.
      if (inReadScope()) {
        const { notePendingCwd } = await import("./cwd-allowlist.js");
        notePendingCwd(project, cwd);
      }
      await bookkeep({ key: `cwd:${project}:${cwd}`, apply: async () => {
        const { addCwdToAllowlist } = await import("./cwd-allowlist.js");
        addCwdToAllowlist(project, cwd);
      } });
    }
  } catch {
    // never let allowlist write break resolution
  }
  return project;
}

// ── Hosted project routing by evidence strength (v3.6 Wave 3) ────────────────

/** How a hosted request's project was chosen, strongest evidence first. Echoed by session_start as `routed_by`. */
export type RoutedBy = "explicit" | "context" | "last_project" | "recency" | "default" | "none";
export interface ProjectRoute { slug: string; routed_by: RoutedBy }

/**
 * The hosted spelling of an explicit project argument: trimmed and lowercased. Empty (after trimming) stays empty,
 * which resolveProject treats as "auto". Throws, with the slug the caller probably meant, when the folded value is
 * still not a hosted slug — never maps it silently, so two different names can never merge into one project by
 * accident. The one exception is explicit: an alias the OWNER created (`project merge`, storage/project-aliases.ts),
 * which resolveProject follows after this fold.
 * The shape is the one shared PROJECT_SLUG_RE (storage/sanitize.ts); the explicit-slug rules of isValidProjectSlug
 * (deny-list, UUIDs, at least one letter) still run after it in resolveProject.
 */
export function canonicalTenantSlug(project: string): string {
  if (typeof project !== "string") throw new Error("Invalid project slug: a project must be a string, or \"auto\".");
  const folded = project.trim().toLowerCase();
  if (folded === "" || folded === "auto" || PROJECT_SLUG_RE.test(folded)) return folded;
  // The hint comes from the one normalizer, and never for a list or a name it would have to truncate (slug re-review).
  const suggestion = projectSlugSuggestion(folded);
  throw new Error(
    `Invalid project slug "${project.slice(0, 100)}" for the hosted server: use 1-${PROJECT_SLUG_MAX_BYTES} lowercase letters, digits, ` +
    `"-" or "_", starting with a letter or digit` + (suggestion !== null ? ` (for example "${suggestion}")` : "") +
    `, or pass "auto". ${PROJECT_SLUG_ONE_ONLY}.`,
  );
}

/** Upper bound on project directories considered per routing decision (a hosted tenant has a handful). */
const ROUTE_SCAN_MAX = 200;
/** A context match needs at least this score (a slug-token hit counts 2, a goal/next word 1) and a unique winner. */
const CONTEXT_MIN_SCORE = 2;
const ROUTE_STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "onto", "over", "about", "what", "when", "where", "which",
  "work", "working", "project", "session", "start", "continue", "resume", "please", "today", "need", "want", "let",
  "fix", "add", "make", "use", "using", "new", "now", "then", "should", "will", "can", "are", "was", "were", "has",
  "have", "not", "but", "all", "any", "our", "your", "you", "its", "via", "main", "auto",
]);

/** Significant lowercase words of `text` (ASCII alnum runs ≥3 chars, or any CJK run ≥2), stopwords out. */
export function significantWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.toLowerCase().matchAll(/[a-z0-9]{3,}|[\u3040-\u30ff\u3400-\u9fff]{2,}/g)) {
    if (!ROUTE_STOPWORDS.has(m[0])) out.add(m[0]);
  }
  return out;
}

/**
 * The tenant's own project slugs on disk (valid hosted slugs only, `_`-namespace excluded). Never throws.
 * Hosted slug shape = the one shared PROJECT_SLUG_RE (storage/sanitize.ts, also the server's PROJECT_RE); a tenant
 * directory not matching it (a legacy AgentRecall / foo.md / >64-byte name) is never a routing target, and neither is
 * the source of a project alias (a merged-away project whose directory came back).
 */
export function tenantProjectSlugs(): string[] {
  try {
    const dir = projectsRootDir();
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && PROJECT_SLUG_RE.test(e.name) && isValidProjectSlug(e.name))
      .map((e) => e.name)
      // An alias source is never a routing target, even when its directory reappeared (`ar project merge` sweeps it).
      .filter((slug) => resolveProjectAlias(slug).slug === slug)
      .sort()
      .slice(0, ROUTE_SCAN_MAX);
  } catch {
    return [];
  }
}

/** The unique project whose slug/goal/next shares the most significant words with `context`, or null (tie, too weak, or no context). */
async function routeByContext(context: string | undefined, slugs: string[]): Promise<string | null> {
  const words = significantWords(context ?? "");
  if (words.size === 0 || slugs.length === 0) return null;
  const { readStateCard } = await import("./state-card.js");
  let best: string | null = null;
  let bestScore = 0;
  let tie = false;
  for (const slug of slugs) {
    let score = 0;
    for (const w of significantWords(slug.replace(/[-_]+/g, " "))) if (words.has(w)) score += 2;
    const card = readStateCard(slug);
    if (card) for (const w of significantWords(`${card.goal} ${card.next}`)) if (words.has(w)) score += 1;
    if (score > bestScore) { best = slug; bestScore = score; tie = false; }
    else if (score === bestScore && score > 0) tie = true;
  }
  return best !== null && !tie && bestScore >= CONTEXT_MIN_SCORE ? best : null;
}

/** The newest recency-index entry that names an existing tenant project, or null. */
async function routeByRecency(slugs: string[]): Promise<string | null> {
  const { readRecentSessions } = await import("./recency-index.js");
  const known = new Set(slugs);
  for (const e of readRecentSessions(50)) {
    // An entry written under a slug that was later merged away names the project it was merged into.
    const slug = typeof e.slug === "string" ? resolveProjectAlias(e.slug).slug : e.slug;
    if (known.has(slug)) return slug;
  }
  return null;
}

/**
 * HOSTED ONLY (`isTenantScoped()`): choose the project of a request by evidence strength — never a blind default.
 *   1. explicit `project` (anything but absent/"auto") → resolveProject, unchanged;
 *   2. `context` (session_start) sharing significant words with exactly one project's slug/goal/next;
 *   3. the credential's `last_project` (the server's activity record, via TenantContext.lastProject), when that
 *      project exists in THIS tenant;
 *   4. the newest recency-index entry naming an existing project;
 *   5. a tenant with no project yet, or exactly one, has nothing to choose between → that project / the default
 *      (`routed_by: "default"`, a bootstrap rather than a guess);
 *   6. otherwise `routed_by: "none"` and the `_unclaimed` staging sentinel: a low-confidence write is staged for an
 *      explicit claim, never dropped into `main`.
 * Every candidate comes from the tenant's own root (getRoot() is the tenant root inside withTenant), so routing can
 * never name another tenant's project. Throws outside a tenant scope: local stdio resolution never goes through here.
 */
export async function routeTenantProject(project: string | undefined, context?: string): Promise<ProjectRoute> {
  const tenant = getTenantContext();
  if (!tenant) throw new Error("routeTenantProject: hosted (tenant-scoped) requests only");
  // Fold first, so "AUTO" or "  " routes by evidence like "auto" instead of being labelled an explicit choice.
  const explicit = project === undefined ? "" : canonicalTenantSlug(project);
  if (explicit && explicit !== "auto") return { slug: await resolveProject(explicit), routed_by: "explicit" };
  const slugs = tenantProjectSlugs();
  try {
    const byContext = await routeByContext(context, slugs);
    if (byContext) return { slug: byContext, routed_by: "context" };
  } catch { /* a weak signal that fails is no signal */ }
  // The credential's last project may name a slug that was merged away since: follow the owner's alias.
  const lastProject = tenant.lastProject ? resolveProjectAlias(tenant.lastProject).slug : undefined;
  if (lastProject && slugs.includes(lastProject)) return { slug: lastProject, routed_by: "last_project" };
  try {
    const byRecency = await routeByRecency(slugs);
    if (byRecency) return { slug: byRecency, routed_by: "recency" };
  } catch { /* idem */ }
  if (slugs.length === 0) return { slug: tenant.defaultProject, routed_by: "default" };
  if (slugs.length === 1) return { slug: slugs[0], routed_by: "default" };
  return { slug: UNCLAIMED_PROJECT, routed_by: "none" };
}

/**
 * Returns true if a filename is a journal entry (legacy or smart-named).
 * Excludes log/capture files and index files.
 */
function isJournalFile(f: string): boolean {
  if (!f.endsWith(".md")) return false;
  if (f === "index.md") return false;
  if (f.includes("-log.md") || f.includes("--capture--")) return false;
  return /^\d{4}-\d{2}-\d{2}/.test(f);
}

/**
 * List all projects (from both new and legacy locations).
 */
export function listAllProjects(): ProjectInfo[] {
  const projects = new Map<string, ProjectInfo>();

  // New location
  const projectsDir = projectsRootDir();
  if (fs.existsSync(projectsDir)) {
    // fix5 (2026-09-11): exclude the reserved `_` namespace BY NAME (leading
    // underscore — the same class rule fix4 applies to `_pending/`/`_index.md`
    // infra files, class-not-instance). `_unclaimed/` lives at the store ROOT
    // and never appears here in normal operation; this guard is the
    // belt-and-braces for an external script (registry regen, a manual copy)
    // dropping an underscore dir INSIDE projects/ — it must never enumerate
    // as a project.
    const dirs = fs.readdirSync(projectsDir).filter((d) => !d.startsWith("_"));
    for (const slug of dirs) {
      const jDir = path.join(projectsDir, slug, "journal");
      if (fs.existsSync(jDir)) {
        const files = fs.readdirSync(jDir).filter(isJournalFile);
        if (files.length > 0) {
          files.sort().reverse();
          projects.set(slug, {
            slug,
            lastEntry: files[0].slice(0, 10),
            entryCount: files.length,
          });
        }
      }
    }
  }

  // Legacy location
  const legacyRoot = getLegacyRoot();
  if (fs.existsSync(legacyRoot)) {
    try {
      const entries = fs.readdirSync(legacyRoot);
      for (const entry of entries) {
        const journalPath = path.join(legacyRoot, entry, "memory", "journal");
        if (fs.existsSync(journalPath)) {
          const parts = entry.split("-").filter(Boolean);
          const slug = parts[parts.length - 1] || entry;

          if (!projects.has(slug)) {
            const files = fs.readdirSync(journalPath).filter(isJournalFile);
            if (files.length > 0) {
              files.sort().reverse();
              projects.set(slug, {
                slug,
                lastEntry: files[0].slice(0, 10),
                entryCount: files.length,
              });
            }
          }
        }
      }
    } catch {
      // ignore
    }
  }

  const result = Array.from(projects.values());
  result.sort((a, b) => b.lastEntry.localeCompare(a.lastEntry));
  return result;
}
