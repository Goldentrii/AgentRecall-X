/**
 * Journal and palace directory path resolution.
 *
 * Security: every project-name sanitizer strips dots (preventing ".." traversal)
 * AND verifies the resolved path stays under root with a trailing-separator check
 * (preventing `~/.agent-recallEVIL` prefix bypass).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getRoot, getLegacyRoot, isTenantScoped } from "../types.js";
import { normalizeProjectSlug, sanitizeName, PROJECT_SLUG_MAX_BYTES } from "./sanitize.js";
import { getSessionId } from "./session.js";
import { resolveProjectAlias } from "./project-aliases.js";

// ---------------------------------------------------------------------------
// _unclaimed staging namespace (fix5, 2026-09-11 — eval-standard S5 plan #5)
// ---------------------------------------------------------------------------

/**
 * Root-level staging namespace for writes whose project resolution FAILED or
 * carried zero confidence. Lives at `<AR_ROOT>/_unclaimed/` — deliberately a
 * SIBLING of `projects/`, never inside it, so every scan that enumerates
 * `projects/` (recall corpus, listAllProjects, the scoreboard script's
 * ghost-dir census, ar-sync-status.py's wholesale registry regen) is
 * structurally blind to it. The leading `_` is the same BY-NAME reserved-
 * namespace convention the rest of the store already uses for infrastructure
 * (`_index.md`, `_archive/`, fix4's `_pending/`/`_quarantine/` class):
 * class-not-instance — one underscore rule, not one branch per known dir.
 */
export const UNCLAIMED_DIRNAME = "_unclaimed";

/**
 * The staging SENTINEL slug `resolveProject()` returns when resolution fails
 * (blocked cwd, deny-listed detection, zero-confidence guess). It is NOT a
 * valid project slug on purpose (`isValidProjectSlug` rejects the `_`
 * prefix), so nothing downstream can register it into a cwd-allowlist or
 * treat it as a real project — and `projectSubPath()` below routes every
 * path built for it into `_unclaimed/<session>/` instead of `projects/`,
 * which is the single choke point that closes ALL ~20 project-dir writers
 * at once (journal, palace, corrections, digest, handoff, …) without
 * per-writer gates.
 */
export const UNCLAIMED_PROJECT = "_unclaimed";

/** Is this slug the staging sentinel? (Exact match — never a prefix test.) */
export function isUnclaimedProject(project: string | undefined | null): boolean {
  return project === UNCLAIMED_PROJECT;
}

/** `<AR_ROOT>/_unclaimed` — the staging namespace root. */
export function unclaimedRootDir(): string {
  return path.join(getRoot(), UNCLAIMED_DIRNAME);
}

/**
 * Per-session staging subdir: `<AR_ROOT>/_unclaimed/<sid>`. `sid` is
 * UNTRUSTED (may arrive from hook stdin) → sanitized with the same
 * `sanitizeSlug` grammar every other sid-derived path in this package uses.
 */
export function unclaimedSessionDir(sid: string): string {
  // fix5 review LOW-6 (2026-09-11): `sanitizeSlug` preserves leading
  // underscores, so a hook-stdin sid like "_archive" would stage INTO the
  // reserved `_`-prefixed infrastructure namespace — excluded BY NAME from
  // session enumeration, hence invisible to the count line, `ar claim
  // --list`, and the TTL sweep forever (a silent hiding spot). Strip the
  // reserved prefix so every staged session dir is enumerable.
  const safe = sanitizeSlug(sid).replace(/^[_.]+/, "") || "unnamed";
  const resolved = path.join(unclaimedRootDir(), safe);
  assertInsideRoot(resolved, getRoot(), `_unclaimed/${sid}`);
  return resolved;
}

// ---------------------------------------------------------------------------
// User scope (v3.6 Wave 2) — rules that apply in every project of one store
// ---------------------------------------------------------------------------

/**
 * The user-scope SENTINEL. Like `_unclaimed` it is not a valid project slug (`_` prefix), and
 * `resolveProject()` refuses it outright, so no tool's `project` argument can ever address the user
 * scope — only `human_correction.scope: "user"` (check) and the owner's confirm path do, by passing
 * this constant internally. `projectSubPath()` routes it to `<root>/user/corrections/...`, which is
 * the one choke point that lets every corrections/pending function work for the user scope unchanged.
 */
export const USER_SCOPE_PROJECT = "_user";
/** `<root>/user` — sibling of `projects/`, so nothing that enumerates `projects/` ever sees it. */
export const USER_SCOPE_DIRNAME = "user";
/** The only subtree the user scope may hold. */
const USER_SCOPE_SUBDIR = "corrections";

/** Is this slug the user-scope sentinel? (Exact match — never a prefix or case-folded test.) */
export function isUserScopeProject(project: string | undefined | null): boolean {
  return project === USER_SCOPE_PROJECT;
}

/** `<root>/user/<segments...>`, jailed inside `<root>/user` (assertInsideRoot). */
export function userSubPath(...segments: string[]): string {
  const root = getRoot();
  const base = path.resolve(root, USER_SCOPE_DIRNAME);
  const resolved = path.resolve(base, ...segments);
  assertInsideRoot(resolved, root, `${USER_SCOPE_DIRNAME}/${segments.join("/")}`);
  assertInsideRoot(resolved, base, `${USER_SCOPE_DIRNAME}/${segments.join("/")}`);
  return resolved;
}

/**
 * Whether user-scope rules are read and written. Always on inside a tenant scope (hosted); locally
 * opt-in with AGENT_RECALL_USER_RULES=1, so a local store without the variable behaves exactly as before.
 */
export function userScopeEnabled(): boolean {
  return isTenantScoped() || process.env.AGENT_RECALL_USER_RULES === "1";
}

/**
 * Sanitize a project name for safe use in path.join().
 *
 * naming-v2 spec §2 (bug #1 — case-fold divergence): now lowercases + NFC +
 * byte-caps via the shared sanitizer, instead of the old char-slice that
 * preserved case. Strips ALL non-alphanumeric chars (including dots) to
 * prevent ".." traversal, same as before.
 *
 * This function is PURE (no filesystem access) — it does not know whether a
 * differently-cased directory for this project already exists on disk. Path
 * builders below call `resolveProjectDirName()` to apply the v2
 * EXISTING-DIR-REUSE rule on top of this before touching the filesystem.
 *
 * Exported so other modules (bootstrap, etc.) share the same hardened slug
 * grammar instead of rolling their own. Future-proofing against drift.
 *
 * B1 (2026-11-27): this IS `normalizeProjectSlug` — 64-byte cap (was 100) and a
 * trailing ".md" dropped — so every NEW project directory matches the one shared
 * PROJECT_SLUG_RE that hosted import accepts. Existing longer / ".md" / mixed-case
 * directories are never renamed: `pickProjectDirEntry` keeps resolving them.
 */
export function sanitizeProject(project: string): string {
  if (!project) return "unnamed";
  return normalizeProjectSlug(project);
}

/**
 * v2 EXISTING-DIR REUSE RULE (naming-v2 spec §2, bug #1).
 *
 * `sanitizeProject` now lowercases, which would otherwise SPLIT an existing
 * project directory the moment a caller passes a differently-cased name:
 * "projects/AgentRecall" and "projects/agentrecall" are ONE inode on
 * default (case-insensitive) APFS but become two silently-diverging
 * directories on any case-sensitive filesystem (Linux prod, ext4 Docker, CI).
 *
 * Before resolving a project's directory, check whether a dir already
 * exists under `projects/` that matches the sanitized slug
 * case-INSENSITIVELY — if so, reuse that dir's EXACT on-disk casing for both
 * reads and writes. Only a genuinely brand-new project (no existing dir
 * under any casing) gets the new lowercased slug. This is a NEW-WRITES-ONLY
 * concern in spirit (no existing file is ever renamed) — it just prevents
 * new writes for an old project from starting a second, diverging directory.
 *
 * F1 fix (independent review, 2026-07-20): when MORE THAN ONE case-variant
 * directory already exists for the same sanitized slug (e.g. both
 * "AgentRecall" AND "agentrecall" already diverged on disk before this file
 * shipped, or on a case-sensitive filesystem where two callers raced), the
 * old `entries.find()` returned whichever entry `readdirSync()` happened to
 * list first — filesystem/OS-dependent, NON-DETERMINISTIC across machines
 * and even across repeated calls on some platforms. Resolution order is now:
 *   1. An EXACT (byte-for-byte) match for the sanitized name wins outright —
 *      no ambiguity to resolve.
 *   2. Exactly one case-insensitive match — use it (the common case).
 *   3. Multiple case-variant matches — pick the LEXICOGRAPHICALLY FIRST
 *      (deterministic across machines and process restarts) and emit a
 *      one-line warning to stderr (never stdout — this runs under MCP
 *      stdio, and writing to stdout would corrupt the JSON-RPC stream)
 *      naming every variant found plus the one picked. Best-effort: a
 *      failed warning write must never throw.
 *
 * Best-effort: any fs error (missing root, permissions) falls through to the
 * plain sanitized slug — a directory resolver must never throw.
 */
export interface CaseVariantResolution {
  /** The entry to actually use. */
  picked: string;
  /** Every case-insensitive match found (sorted when `ambiguous`). */
  variants: string[];
  /** true when MORE THAN ONE case-variant matched and a pick had to be made. */
  ambiguous: boolean;
}

/**
 * Pure resolution logic (F1 fix, independent review 2026-07-20), extracted
 * from `resolveProjectDirName` so the exact/ambiguous/lexicographic-pick
 * decision is unit-testable against a plain string array — real directories
 * differing only by case cannot be fabricated for a test on the default
 * case-insensitive-but-case-preserving filesystem this suite runs on (macOS
 * APFS: a second `mkdirSync` for a case-variant of an existing dir silently
 * collides with the first). `entries` is whatever `fs.readdirSync()` returned
 * for `projects/`. Returns `null` when nothing matches (caller falls back to
 * the plain sanitized slug — a brand-new project).
 */
/** `_`/`.`-prefixed entries are infrastructure (`_archived_*`, `_quarantine`), never a project's legacy spelling. */
const RESERVED_ENTRY_RE = /^[_.]/;

/** A ".md"-suffixed dir name: a filename that leaked into a slug — an identity-invalid project name. */
const MD_SUFFIX_RE = /\.md$/i;

/** A dir name the v2 sanitizer (2026-07-20 until B1: lowercase, 100-byte cap) produced verbatim. */
const isV2DirName = (n: string): boolean => sanitizeName(n, 100) === n;

/**
 * B1 (2026-11-27): names B1 STOPPED accepting as slugs whose existing dirs must
 * stay reachable — but ONLY by their exact name. One row per class; a valid
 * name (even a stale pre-v2 spelling like "my_proj") is never in this table, so
 * it keeps exact-slug-first resolution (review HIGH, fix round 1).
 */
const EXACT_NAME_ONLY: ReadonlyArray<(name: string) => boolean> = [
  (n) => MD_SUFFIX_RE.test(n), // "acme-quarterly-notes.md"
  // 65–100-byte dirs the v2 sanitizer (2026-07-20 → B1) created, list-derived dirs. Only a name that
  // IS such a v2 dir name: a pre-v2 fork ("My_Long_…", case and "_" kept) is not, so it can never
  // out-rank its v2 sibling (re-review LOW, fix round 2).
  (n) => Buffer.byteLength(n, "utf-8") > PROJECT_SLUG_MAX_BYTES && isV2DirName(n),
];

/**
 * B1 read-compat (2026-11-27): which existing entries are spellings of `sanitized`,
 * strongest first. A tier that matches decides; ties inside a tier go
 * lexicographic (F1). The last tier keeps legacy non-conforming dirs readable
 * after `sanitizeProject` started capping at 64: an entry whose OWN sanitized
 * form is `sanitized` ("my_proj", a 96-char list-derived dir) is that
 * project's directory. A ".md" dir is never a stand-in for a VALID name (review
 * MEDIUM-1): writes — and the cwd-allowlist — would land under an invalid
 * name that auto-detection then refuses. Extend these tables; do not add branches.
 */
const DIR_MATCH_TIERS: ReadonlyArray<(entry: string, sanitized: string) => boolean> = [
  (e, s) => e === s, // exact: F1 convergence on case-sensitive filesystems
  (e, s) => e.toLowerCase() === s.toLowerCase(), // case variant ("AgentRecall")
  (e, s) => !MD_SUFFIX_RE.test(e) && isV2DirName(e) && sanitizeProject(e) === s, // v2 long dir (65–100 B) before its pre-v2 forks
  (e, s) => !MD_SUFFIX_RE.test(e) && sanitizeProject(e) === s, // legacy spelling ("my_proj", "My_Long_…")
];

export function pickProjectDirEntry(sanitized: string, entries: string[], raw?: string): CaseVariantResolution | null {
  const candidates = entries.filter((e) => !RESERVED_ENTRY_RE.test(e));
  // A caller naming an EXACT_NAME_ONLY legacy dir byte-for-byte ("foo.md"
  // while "foo" also exists) gets that dir. Every other raw name goes through
  // the tiers, exact slug first (F1 convergence; a stale "my_proj" never
  // beats a live "my-proj").
  if (raw !== undefined && raw !== sanitized && EXACT_NAME_ONLY.some((p) => p(raw)) && candidates.includes(raw)) {
    return { picked: raw, variants: [raw], ambiguous: false };
  }
  for (const tier of DIR_MATCH_TIERS) {
    const matches = candidates.filter((e) => tier(e, sanitized));
    if (matches.length === 1) return { picked: matches[0], variants: matches, ambiguous: false };
    if (matches.length > 1) {
      // Multiple variants for the same slug — deterministic lexicographic pick.
      const sorted = [...matches].sort();
      return { picked: sorted[0], variants: sorted, ambiguous: true };
    }
  }
  return null;
}

/**
 * The project directory name for `project` under `root`, AFTER following an owner-created project alias
 * (storage/project-aliases.ts: a merged-away slug lands in the project it was merged into). Defence in depth:
 * resolveProject already maps explicit slugs; this catches call sites that build a path from a raw slug (deferred
 * bookkeeping queued under the old name, legacy bypasses). Read-only. project-merge and store-doctor, which must see
 * the alias SOURCE directory itself, use resolveProjectDirNameRaw / projectSubPathNoAlias.
 */
export function resolveProjectDirName(root: string, project: string): string {
  return resolveProjectDirNameRaw(root, resolveProjectAlias(project, root).slug);
}

/** resolveProjectDirName without the alias step: the directory this exact name maps to. */
export function resolveProjectDirNameRaw(root: string, project: string): string {
  const sanitized = sanitizeProject(project);
  try {
    const projectsRoot = path.join(root, "projects");
    const entries = fs.readdirSync(projectsRoot);
    const resolution = pickProjectDirEntry(sanitized, entries, project);
    if (!resolution) return sanitized;

    if (resolution.ambiguous) {
      try {
        process.stderr.write(
          `[agent-recall] WARNING: ${resolution.variants.length} case-variant project directories found for ` +
          `"${sanitized}" (${resolution.variants.join(", ")}) — using "${resolution.picked}" deterministically. ` +
          `Consider merging these directories.\n`
        );
      } catch {
        // a failed diagnostic write must never break resolution
      }
    }
    return resolution.picked;
  } catch {
    return sanitized;
  }
}

/**
 * Pure grouping logic for `listCaseVariantForks` — extracted for the same
 * fs-free testability reason as `pickProjectDirEntry` above.
 */
export function groupCaseVariantForks(entries: string[]): Array<{ project: string; variants: string[] }> {
  const buckets = new Map<string, string[]>();
  for (const entry of entries) {
    const key = entry.toLowerCase();
    const arr = buckets.get(key);
    if (arr) arr.push(entry);
    else buckets.set(key, [entry]);
  }
  const forks: Array<{ project: string; variants: string[] }> = [];
  for (const [project, variants] of buckets) {
    if (variants.length > 1) forks.push({ project, variants: [...variants].sort() });
  }
  return forks.sort((a, b) => a.project.localeCompare(b.project));
}

/**
 * Read-only diagnostic (F1 follow-up, independent review 2026-07-20): scan
 * `root/projects` for every sanitized-slug bucket that has MORE THAN ONE
 * on-disk case-variant directory. Exported for a future store-doctor
 * command to surface/merge these forks — NOT wired to any write path today.
 * Never throws; returns [] on any fs error or when there is no fork.
 */
export function listCaseVariantForks(root: string): Array<{ project: string; variants: string[] }> {
  try {
    const projectsRoot = path.join(root, "projects");
    const entries = fs.readdirSync(projectsRoot);
    return groupCaseVariantForks(entries);
  } catch {
    return [];
  }
}

/**
 * Check that `resolved` is strictly inside `root` (rejects prefix matches like
 * "/foo/bar" being inside "/foo/ba"). Throws if not.
 */
function assertInsideRoot(resolved: string, root: string, project: string): void {
  // `resolved` comes out of path.resolve() (native, normalized separators);
  // `root` is the raw getRoot() string, which on Windows may carry mixed
  // separators (e.g. an AGENT_RECALL_ROOT set from a POSIX-style shell).
  // Resolve it too, or the startsWith jail rejects every legitimate path.
  const normRoot = path.resolve(root);
  const rootWithSep = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  if (!resolved.startsWith(rootWithSep) && resolved !== normRoot) {
    throw new Error(`Invalid project name (path escape): ${project}`);
  }
}

/**
 * Canonical directory name for all per-project storage under the
 * AgentRecall root. Exported (F2 fix, independent review 2026-07-20) so no
 * OTHER module ever needs to inline the literal "projects" — every call site
 * that did was a call-site divergence risk: routing a project-specific
 * sub-path through a hand-rolled `path.join(root, "projects", <slug>, ...)`
 * silently skips the resolveProjectDirName EXISTING-DIR reuse rule above,
 * reintroducing the exact case-fold-split bug this file exists to prevent.
 * `projectsRootDir()` / `projectSubPath()` below are the two sanctioned ways
 * to reference this segment from anywhere else in the package.
 */
export const PROJECTS_DIRNAME = "projects";

/**
 * The root directory containing every project's storage (read-only
 * enumeration use only — e.g. `fs.readdirSync(projectsRootDir())` to list
 * all known project slugs). Callers that already HOLD a specific on-disk
 * slug (from such a readdir) should join directly against this — there is
 * no case-fold-divergence risk when the slug came FROM disk. Callers that
 * have a caller-SUPPLIED project name and want ITS directory must use
 * `projectSubPath()` instead, so the EXISTING-DIR reuse rule applies.
 */
export function projectsRootDir(): string {
  return path.join(getRoot(), PROJECTS_DIRNAME);
}

/**
 * Resolve an absolute path under a project's directory, applying the v2
 * EXISTING-DIR reuse rule (resolveProjectDirName) and the path-escape guard
 * (assertInsideRoot) exactly once. This is the ONE sanctioned way for any
 * module outside this file to build a project-specific path — every
 * `journalDir`/`palaceDir`/etc. helper below is defined in terms of it.
 *
 * `projectSubPath(project)` (no extra segments) returns the project's own
 * root directory (`projects/<safe>`).
 */
export function projectSubPath(project: string, ...segments: string[]): string {
  // fix5 (2026-09-11) — staging-sentinel routing. This is THE creation-
  // invariant choke point: every project-dir writer in this package builds
  // its paths here (the F2 projects-literal guard forbids bypassing it), so
  // routing the sentinel to `_unclaimed/<session>/` at this single seam
  // means a failed/zero-confidence resolution can never mkdir
  // `projects/<garbage>` through ANY of them — journal, palace, corrections,
  // digest, handoff, all covered at once, including writers added later.
  // Reads route identically, so a staged session's own write→read round trip
  // (remember → recall within one unresolved session) keeps working.
  //
  // Deliberately NOT `sanitizeProject`-first: `sanitizeName` strips the `_`
  // prefix ("_unclaimed" → "unclaimed"), which would silently mint a
  // projects/unclaimed/ dir — exactly the class this sentinel exists to kill.
  if (isUnclaimedProject(project)) {
    const resolved = path.join(unclaimedSessionDir(getSessionId()), ...segments);
    assertInsideRoot(resolved, getRoot(), project);
    return resolved;
  }
  // v3.6 user scope: the sentinel routes to `<root>/user/corrections/...` and nowhere else. Any other first
  // segment (journal, palace, digest, the project root itself, ...) throws, so a writer that is handed the
  // sentinel by mistake fails loudly instead of creating a user-scope file outside corrections/.
  if (isUserScopeProject(project)) {
    if (segments[0] !== USER_SCOPE_SUBDIR) {
      throw new Error(`The user scope stores corrections only (asked for "${segments[0] ?? ""}")`);
    }
    const resolved = userSubPath(...segments);
    assertInsideRoot(resolved, path.resolve(getRoot(), USER_SCOPE_DIRNAME, USER_SCOPE_SUBDIR), project);
    return resolved;
  }
  const root = getRoot();
  const safe = resolveProjectDirName(root, project);
  const resolved = path.join(root, PROJECTS_DIRNAME, safe, ...segments);
  assertInsideRoot(resolved, root, project);
  return resolved;
}

/**
 * projectSubPath WITHOUT following a project alias — for project-merge (which empties the alias source directory
 * after the alias exists) and store-doctor (which reports an alias source directory that reappeared). Sentinels are
 * refused: they never have a project directory. Same EXISTING-DIR reuse rule and root jail as projectSubPath.
 */
export function projectSubPathNoAlias(project: string, ...segments: string[]): string {
  if (isUnclaimedProject(project) || isUserScopeProject(project)) {
    throw new Error(`projectSubPathNoAlias: "${project}" is a sentinel, not a project`);
  }
  const root = getRoot();
  const safe = resolveProjectDirNameRaw(root, project);
  const base = path.join(root, PROJECTS_DIRNAME, safe);
  const resolved = path.join(base, ...segments);
  assertInsideRoot(base, path.join(root, PROJECTS_DIRNAME), project);
  assertInsideRoot(resolved, root, project);
  return resolved;
}

/** Does `project` (no alias followed) have a directory under projects/? Never throws. */
export function rawProjectDirExists(project: string): boolean {
  try {
    return fs.statSync(projectSubPathNoAlias(project)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolve the journal directory for a project.
 * For writes, always use the new location.
 */
export function journalDir(project: string): string {
  return projectSubPath(project, "journal");
}

/**
 * Find all journal directories for a project (new + legacy fallback).
 *
 * @param includeArchive — when true, includes journal/archive/ so recall
 * and backlink resolution can reach rollup-archived entries (P0-2 fix).
 * Defaults to false so counting paths (session_start, dashboard_export)
 * don't inflate session counts with archived entries (v3.4.26 fix).
 *
 * F4 (continuity wave, 2026-07-31): journal/archive/raw/ (the lossless
 * hook-archive verbatim tier written by archiveSession()) is DELIBERATELY
 * NEVER included here, even when includeArchive=true — this used to be
 * pushed unconditionally (Wave 2), which made it an ACCIDENTAL, unlabeled
 * 4th journal source for every includeArchive=true caller (journalSearch,
 * readJournalFile's backlink resolution). Two concrete problems that caused:
 *   1. Filename collision: raw dumps are named `${date}--${sessionId}.md`
 *      (archive-write.ts), the SAME `${date}--` prefix convention
 *      smart-named journal files use (`YYYY-MM-DD--{saveType}--{lines}L--
 *      {slug}.md`). readJournalFile's date-prefix matcher can't tell them
 *      apart, so a raw dump for a date could be silently concatenated into
 *      (or returned AS) that date's "journal" content.
 *   2. Noise: raw dumps are unstructured transcript slices (hook stdin
 *      records, tool_use/tool_result blocks, hook-boilerplate) — treating
 *      them as curated journal prose by default surfaced low-value noise
 *      on every recall (empirically confirmed: `ar search --include-palace`
 *      hit raw text this way; see reports/2026-07-31-continuity-fixture.md
 *      §4 Test 1).
 * The gated, labeled replacement is smartRecall's explicit low-confidence
 * "archive" source (tools-logic/smart-recall.ts) plus drill-down.ts's
 * `VerbatimKey kind:"archive"` branch. Any caller that intentionally wants
 * raw/ content should use `archiveRawDir(project)` directly instead of
 * `journalDirs(project, true)`.
 */
export function journalDirs(project: string, includeArchive = false): string[] {
  const dirs: string[] = [];
  const primary = journalDir(project);
  if (fs.existsSync(primary)) dirs.push(primary);

  // Archive: journal/archive/ holds ROLLUP entries moved by journalRollup
  // (weekly summaries + individual entries that aged out) — unchanged.
  // Only included when caller explicitly requests it (recall, readJournalFile,
  // journalSearch). Excluded by default so session counting doesn't inflate.
  // journal/archive/raw/ is intentionally NOT pushed here — see doc comment above.
  if (includeArchive) {
    const archiveDir = path.join(primary, "archive");
    if (fs.existsSync(archiveDir)) dirs.push(archiveDir);
  }

  // Legacy: ~/.claude/projects/*/memory/journal/
  const legacyRoot = getLegacyRoot();
  if (fs.existsSync(legacyRoot)) {
    try {
      const entries = fs.readdirSync(legacyRoot);
      for (const entry of entries) {
        if (entry.includes(project)) {
          const legacyJournal = path.join(
            legacyRoot,
            entry,
            "memory",
            "journal"
          );
          if (fs.existsSync(legacyJournal)) {
            dirs.push(legacyJournal);
          }
        }
      }
    } catch {
      // ignore
    }
  }

  return dirs;
}

/**
 * Resolve the palace directory for a project.
 */
export function palaceDir(project: string): string {
  return projectSubPath(project, "palace");
}

/**
 * Resolve a room directory within a project's palace.
 */
export function roomDir(project: string, roomSlug: string): string {
  const safeSlug = roomSlug.replace(/[^a-zA-Z0-9_\-]/g, "-");
  const resolved = path.join(palaceDir(project), "rooms", safeSlug);
  assertInsideRoot(resolved, getRoot(), `${project}/${roomSlug}`);
  return resolved;
}

/**
 * Sanitize a slug (room, topic, etc.) for safe use in path.join().
 * Strips path separators, dots, and non-alphanumeric characters except _ -
 * Matches roomDir() regex — no dots allowed (prevents ".." traversal).
 */
export function sanitizeSlug(input: string): string {
  if (!input) return "unnamed";
  const safe = input
    .replace(/[^a-zA-Z0-9_\-]/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100);
  return safe || "unnamed";
}

/**
 * Resolve the digest directory for a project.
 */
export function digestDir(project: string): string {
  return projectSubPath(project, "digest");
}

/**
 * Resolve the lossless raw-archive directory for a project (Wave 2).
 *
 * journal/archive/raw holds the mechanical, judgment-free verbatim session
 * dumps written on every session end. This is the "never lost" floor under
 * the lossy compression tier (awareness / palace skills).
 */
export function archiveRawDir(project: string): string {
  return projectSubPath(project, "journal", "archive", "raw");
}

/**
 * Resolve the personal-tier directory for a project (Wave 5).
 *
 * projects/<slug>/personal/ holds the corrections-derived behavioral profile
 * (Blind Spots) — the highest-sensitivity artifact. It is registered in
 * classification.ts (`/personal/` marker) as personal so it is EXCLUDED from
 * Supabase sync and the future git mirror by default (Decision #6). Never
 * scanned by autoBackfill (which only walks journal + palace/rooms).
 */
export function personalDir(project: string): string {
  return projectSubPath(project, "personal");
}

/**
 * v3.6.1 craft synergy — `<AR_ROOT>/craft-ingest`, the bookkeeping directory of
 * `ar corrections ingest-craft`. A sibling of `projects/` (never inside it), so
 * no project enumeration ever sees it.
 */
export const CRAFT_INGEST_DIRNAME = "craft-ingest";

export function craftIngestDir(): string {
  return path.join(getRoot(), CRAFT_INGEST_DIRNAME);
}

/**
 * `<AR_ROOT>/craft-ingest/consumed.jsonl` — append-only log of consumed
 * agent-craft outbox semantic keys (the ingest idempotency ledger).
 */
export function craftIngestConsumedPath(): string {
  return path.join(craftIngestDir(), "consumed.jsonl");
}

/**
 * Resolve the global (cross-project) digest directory.
 */
export function digestGlobalDir(): string {
  return path.join(getRoot(), "digest-global");
}
