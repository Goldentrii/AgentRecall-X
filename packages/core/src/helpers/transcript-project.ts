/**
 * transcript-project.ts — Claude Code transcript text/project helpers shared
 * between the CLI's transcript-reader.ts (session-card summarization) and
 * core's transcript-audit.ts (evolution p1a, injection-outcome adjudication).
 *
 * MOVED HERE (not duplicated) from packages/cli/src/utils/transcript-reader.ts
 * on 2026-09-17: transcript-audit.ts lives in packages/core (agent-recall-core
 * has no dependency on agent-recall-cli — cli depends on core, never the
 * reverse), so it cannot import resolveSessionProject() from the cli package.
 * This module is the shared home; packages/cli/src/utils/transcript-reader.ts
 * now re-exports resolveSessionProject from "agent-recall-core" instead of
 * defining its own copy, so there is exactly ONE implementation.
 *
 * F1 — unified, claim-not-generate project namer
 * ---------------------------------------------------------------------------
 * The old namer (transcript-reader.ts's still-local `extractProjectSlug`) has
 * no threshold and no boilerplate exclusion: a frequency count over the RAW
 * head/tail text is trivially dominated by hook-injected startup content
 * (folder-lint file lists, the MEMORY.md index dump injected as a
 * system-reminder, etc.) that mentions `/Users/<user>/Projects/<name>` paths
 * having nothing to do with the actual conversation. Confirmed empirically
 * against the 2026-07-31 continuity incident: it misdirected forensics onto
 * two unrelated sessions purely via this boilerplate (see
 * reports/2026-07-31-continuity-fixture.md).
 *
 * resolveSessionProject() replaces frequency-only voting with three signals,
 * combined under a claim-not-generate policy: prefer routing to a project
 * that ALREADY EXISTS in the store; only allow minting a brand-new slug when
 * strongly corroborated by both content AND an on-disk `~/Projects/<name>`.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { slugForDetectedName } from "../storage/project.js";
import { projectsRootDir } from "../storage/paths.js";
import { execFileSync } from "node:child_process";
import { gitRootsOf } from "../storage/workspace-fingerprint.js";
import { resumeSupported } from "../storage/action-log.js";

// ---------------------------------------------------------------------------
// Message extraction (also used by transcript-audit.ts's own full-file scan)
// ---------------------------------------------------------------------------

export const SYSTEM_PREFIXES = [
  /^dangerously-skip/i,
  /^<local-command/,
  /^<command-name/,
  /^<command-message/,
  /^<command-args/,
  /^<system-reminder/,
  /^<user-prompt-submit/,
];

export function isSystemText(text: string): boolean {
  const t = text.trimStart();
  return SYSTEM_PREFIXES.some((re) => re.test(t));
}

export function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    for (const c of content) {
      if (
        c &&
        typeof c === "object" &&
        (c as Record<string, unknown>).type === "text"
      ) {
        return String((c as Record<string, unknown>).text ?? "");
      }
    }
  }
  return "";
}

/** Records whose text is hook stdout/boilerplate, never real conversation content. */
export function isBoilerplateRecord(rec: Record<string, unknown>): boolean {
  return rec.type === "attachment";
}

// ---------------------------------------------------------------------------
// Project identification (F1)
// ---------------------------------------------------------------------------

/** Parse JSON lines, silently skipping malformed lines (common at head/tail boundaries). */
function parseLines(text: string): unknown[] {
  const out: unknown[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed));
    } catch {
      /* skip */
    }
  }
  return out;
}

/** A candidate project slug with its combined signal count. */
export interface ProjectCandidate {
  slug: string;
  count: number;
}

export interface ResolvedSessionProject {
  /** The resolved slug, an existing/gated new slug, or "auto" when nothing qualifies. */
  slug: string;
  /** top_count / total_candidate_counts across all signals; 0 when slug === "auto". */
  confidence: number;
  /** Every candidate seen, merged across signals, ranked by count desc — kept
   *  even when not selected, so a low-confidence resolution is re-fileable
   *  later (recorded verbatim in the session card, F3). */
  candidates: ProjectCandidate[];
}

function bumpCount(counts: Map<string, number>, slug: string, by = 1): void {
  counts.set(slug, (counts.get(slug) ?? 0) + by);
}

/** Signal 1: cwd field frequency, restricted to paths under ~/Projects/<name>. */
const CWD_PROJECT_RE = /^\/Users\/[^/]+\/(?:[Pp]rojects?)\/([^/]+)/;

/**
 * F4 (agent-resume §1.7): a cwd outside `/Users/<u>/Projects/<name>` (Linux `/home/…`, any other layout) is
 * resolved through git → main-repo identity (worktrees map back via the common dir; remote basename first,
 * toplevel basename second) → a non-git dir under $HOME (≠ $HOME) by basename → nothing (stays _unclaimed).
 * Memoised per cwd; each git call is capped at 300 ms. Never throws.
 */
/** Directories that are never a project identity of their own (fix round 1 M8; owner decision pending). */
const ZONE_ROOTS = ["Projects", "Downloads", "Desktop", "Documents"];

function excludedDir(dir: string, home: string): boolean {
  const abs = path.resolve(dir);
  if (home && abs === path.resolve(home)) return true;
  if (home && ZONE_ROOTS.some((z) => abs === path.join(home, z))) return true;
  const rel = home ? path.relative(home, abs) : "";
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel) && rel.split(path.sep).some((seg) => seg.startsWith("."))) return true; // ~/.claude, ~/.config/…
  return false;
}

export interface CwdIdentity { name: string; /** may create a NEW project slug (git identity only) */ mint: boolean }
const cwdIdMemo = new Map<string, CwdIdentity | null>();

/**
 * F4 (agent-resume §1.7, narrowed in fix round 1 M8): a cwd outside `/Users/<u>/Projects/<name>` resolves through
 * git → main-repo identity (worktrees map back via the common dir; remote basename, else toplevel basename) —
 * and only a git identity may MINT a new slug. Excluded entirely: $HOME itself, the zone roots
 * (~/Projects, ~/Downloads, ~/Desktop, ~/Documents) and anything inside a dot-dir (~/.claude, ~/.config …).
 * Non-git dirs under $HOME are a candidate by basename on Linux only, and never mint (they must match an
 * existing project). Memoised per (HOME, cwd); repo roots come from the filesystem (gitRootsOf), the remote lookup
 * is a git call capped at 300 ms. Never throws.
 */
export function cwdProjectIdentity(cwd: string): CwdIdentity | null {
  if (!resumeSupported()) return null; // decision #80: Windows keeps the 3.6.1 cwd signal (no F4)
  const home = os.homedir();
  const key = `${home}\0${cwd}`;
  if (cwdIdMemo.has(key)) return cwdIdMemo.get(key) ?? null;
  let id: CwdIdentity | null = null;
  try {
    const roots = gitRootsOf(cwd); // filesystem parse; a git spawn only when it cannot decide
    if (roots) {
      const mainRoot = path.basename(roots.commonDir) === ".git" ? path.dirname(roots.commonDir) : roots.toplevel;
      // The MAIN repo root decides (SPEC §1.7: a worktree maps to its main repo) — a worktree checked out under
      // <repo>/.claude/worktrees/<lane> is NOT a dot-dir identity of its own (fix round 3 N3).
      if (!excludedDir(mainRoot, home)) {
        let remote = "";
        try {
          remote = execFileSync("git", ["config", "--get", "remote.origin.url"], { cwd: mainRoot, timeout: 300, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        } catch { /* no remote */ }
        const name = (remote && path.basename(remote, ".git")) || path.basename(mainRoot);
        if (name) id = { name, mint: true };
      }
    } else if (process.platform === "linux" && home) {
      const rel = path.relative(home, cwd);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel) && !excludedDir(cwd, home) && fs.existsSync(cwd)) {
        id = { name: path.basename(cwd), mint: false };
      }
    }
  } catch { id = null; }
  cwdIdMemo.set(key, id);
  return id;
}

/** Name-only view (transcript-reader's projectGuess fallback). */
export function cwdProjectName(cwd: string): string | null {
  return cwdProjectIdentity(cwd)?.name ?? null;
}

function cwdSignal(lines: unknown[], verified?: Set<string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const d of lines) {
    if (!d || typeof d !== "object") continue;
    const cwd = (d as Record<string, unknown>).cwd;
    if (typeof cwd !== "string") continue;
    const m = CWD_PROJECT_RE.exec(cwd);
    if (m) { bumpCount(counts, m[1].replace(/[`'".,;)>]+$/, "")); continue; }
    const id = path.isAbsolute(cwd) ? cwdProjectIdentity(cwd) : null;
    if (!id) continue;
    bumpCount(counts, id.name);
    if (id.mint) verified?.add(id.name);
  }
  return counts;
}

/**
 * Signal 2: content scan restricted to real user/assistant message text —
 * hook `attachment` records (boilerplate) and system-reminder-prefixed text
 * are excluded before the regex ever sees them.
 */
const PROJECT_RE = /\/Users\/[^/]+\/(?:[Pp]rojects?)\/([^/",\\\s`]+)/g;

function contentSignal(lines: unknown[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const d of lines) {
    if (!d || typeof d !== "object") continue;
    const rec = d as Record<string, unknown>;
    if (isBoilerplateRecord(rec)) continue;
    if (rec.type !== "user" && rec.type !== "assistant") continue;
    const msg = rec.message as Record<string, unknown> | undefined;
    const text = textFromContent(msg?.content);
    if (!text || isSystemText(text)) continue;

    PROJECT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = PROJECT_RE.exec(text)) !== null) {
      bumpCount(counts, m[1].replace(/[`'".,;)>]+$/, ""));
    }
  }
  return counts;
}

/**
 * Slugs that already have a project directory under AR_ROOT/projects.
 * Routed through projectsRootDir() (F2 guard, projects-literal-bypass-guard.test.mjs)
 * rather than a raw path.join(getRoot(), "projects") literal — this file lives
 * in packages/core/src, where that guard scans every source file.
 */
function listExistingProjectSlugs(): Set<string> {
  try {
    const projectsDir = projectsRootDir();
    if (!fs.existsSync(projectsDir)) return new Set();
    return new Set(
      fs
        .readdirSync(projectsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name),
    );
  } catch {
    return new Set();
  }
}

/**
 * Unified, claim-not-generate project namer (F1).
 *
 * Merges the cwd signal (Signal 1) and the boilerplate-excluded content scan
 * (Signal 2), then resolves under a claim-not-generate policy (Signal 3):
 *   - Scan merged candidates in rank order; the first one that already has an
 *     on-disk project directory wins outright ("prefer an existing slug").
 *   - Otherwise, the single top-ranked candidate may mint a BRAND-NEW slug
 *     only if it clears both bars: content-signal count >= 3 (a real project
 *     is mentioned in actual dialogue repeatedly, not once via noise) AND a
 *     matching `~/Projects/<name>` directory exists on disk.
 *   - Otherwise: "auto" (confidence 0) — never invent a slug from a single
 *     weak hit.
 * Every candidate is mapped through `slugForDetectedName` before it can be
 * selected (no deny-list bypass): invalid candidates are skipped, never
 * selected, though they remain visible in `candidates` for transparency; a
 * shape-only one ("My App", a >64-byte folder) is selected as its normalized
 * slug, matched against on-disk dirs mapped the same way (B1 fix round 1).
 */
export function resolveSessionProject(headText: string, tailText: string): ResolvedSessionProject {
  const lines = [...parseLines(headText), ...parseLines(tailText)];

  const verifiedCwd = new Set<string>();
  const cwdCounts = cwdSignal(lines, verifiedCwd);
  const contentCounts = contentSignal(lines);

  const merged = new Map<string, number>();
  for (const [slug, c] of cwdCounts) bumpCount(merged, slug, c);
  for (const [slug, c] of contentCounts) bumpCount(merged, slug, c);

  const ranked: ProjectCandidate[] = [...merged.entries()]
    .map(([slug, count]) => ({ slug, count }))
    .sort((a, b) => b.count - a.count);

  const totalCount = ranked.reduce((sum, c) => sum + c.count, 0);
  const confidenceOf = (count: number): number => (totalCount > 0 ? count / totalCount : 0);

  // On-disk dir names mapped the SAME way candidates are (a 65–100-byte pre-B1
  // dir is found by its normalized slug; a "*.md" dir maps to nothing).
  const existingSlugs = new Set(
    [...listExistingProjectSlugs()].map(slugForDetectedName).filter((s): s is string => s !== null),
  );

  // Prefer an existing (already-on-disk) slug — scan the FULL ranked list,
  // not just the top candidate, so a strong-but-second-place existing match
  // still wins over a noisier top candidate that has no home on disk.
  for (const cand of ranked) {
    const slug = slugForDetectedName(cand.slug);
    if (slug === null) continue;
    if (existingSlugs.has(slug)) {
      return { slug, confidence: confidenceOf(cand.count), candidates: ranked };
    }
  }

  // No existing match anywhere in the ranking — the top candidate may mint a
  // brand-new slug, but only when strongly corroborated (never generate from
  // a single boilerplate-adjacent hit).
  const top = ranked.find((c) => slugForDetectedName(c.slug) !== null);
  if (top) {
    const contentOnlyCount = contentCounts.get(top.slug) ?? 0;
    const projectsHomeDir = path.join(os.homedir(), "Projects", top.slug); // the folder's real name
    // F4 / M8: only a cwd that resolved through git (outside $HOME, zone roots and dot-dirs) may mint.
    if ((contentOnlyCount >= 3 && fs.existsSync(projectsHomeDir)) || verifiedCwd.has(top.slug)) {
      return { slug: slugForDetectedName(top.slug) as string, confidence: confidenceOf(top.count), candidates: ranked };
    }
  }

  return { slug: "auto", confidence: 0, candidates: ranked };
}
