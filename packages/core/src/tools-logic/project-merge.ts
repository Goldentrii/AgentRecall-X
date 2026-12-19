/**
 * project-merge.ts — merge project A ("from") into project B ("into"), owner-only, dry-run by default.
 *
 *   planProjectMerge({from, into})        read-only: the ordered list of operations, collisions, the correction
 *                                         id-map, warnings and blockers. Changes NOTHING.
 *   applyProjectMerge({from, into})       backup → verify → alias from→into → wait → phases → final check.
 *   undoProjectMerge({mergeId, force})    restore the pre-merge state from the backup.
 *   listProjectMerges()                   every merge recorded under <root>/_merge-backups/.
 *
 * NEVER LOSE DATA, NEVER GUESS:
 *   - default rule: move when the destination does not exist; NEVER overwrite. A colliding item without a specific
 *     rule goes to projects/<into>/_merged-from/<from>/<relative path> ("keep-aside") and is listed for the owner.
 *   - a full copy of both project directories and of every root file the plan rewrites is taken and verified
 *     byte-for-byte BEFORE anything is touched (<root>/_merge-backups/<merge-id>/). Backups are never deleted.
 *   - every write and every file move goes through an ops ledger (ops-done.jsonl in the backup dir: INTENT before,
 *     APPLIED after; see OpsLedger). A re-run after a failure never re-applies an APPLIED step, whatever the
 *     destination holds by then, and a source is removed only while its bytes are unchanged — so a crash followed by
 *     live writes to the target can neither double an append/counter nor lose the live write.
 *   - a failure appends {phase, status:"failed", error} to merge-log.json BEFORE it is rethrown; the alias and the
 *     backup stay in place.
 *   - completion records a manifest (relPath → sha256 of every file of both project directories); a strict undo
 *     restores only when the live tree still equals it exactly.
 *
 * LOCK ORDER (filelock.ts header): "project-merge" is the outermost lock and is held for the whole apply/undo. Inside
 * it, each phase takes only its own project locks, `<kind>-<into>` before `<kind>-<from>`, and releases them before
 * the next phase. The journal phase holds the journal writers' four locks (journal-day-<into>, journal-day-<from>,
 * journal-capture-day-<into>, journal-capture-day-<from>); undo holds every per-project lock of both projects
 * (projectLocks(), into's then from's). Helpers that take a lock themselves (updatePalaceIndex, updateHabits,
 * mutateAwarenessState, setProjectAlias, ...) are only ever called while NO lock of the same name is held.
 *
 * Paths for `from` are always built WITHOUT the alias (projectSubPathNoAlias): once the alias exists, every
 * alias-aware helper would read `into` instead.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { getRoot, toDisplayPath } from "../types.js";
import { PROJECT_SLUG_RE } from "../storage/sanitize.js";
import { isValidProjectSlug } from "../storage/project.js";
import {
  projectSubPathNoAlias, rawProjectDirExists, PROJECTS_DIRNAME, sanitizeProject,
} from "../storage/paths.js";
import {
  readProjectAliases, resolveProjectAlias, setProjectAlias, repointProjectAliases, restoreProjectAliasTargets,
  removeProjectAlias, PROJECT_ALIAS_CACHE_TTL_MS, PROJECT_ALIASES_FILE, resetProjectAliasCache, isAliasableSlug,
} from "../storage/project-aliases.js";
import { withLock } from "../storage/filelock.js";
import { ensureDir, renameAtomic, readTextFileTolerant, writeJsonAtomic } from "../storage/fs-utils.js";
import {
  distillRuleIdentity, fullRuleOf, regenerateCorrectionsIndex, computeLedgerDivergence,
  replayCorrectionCounters, type CorrectionRecord, type CorrectionOutcome,
} from "../storage/corrections.js";
import { PENDING_CAP } from "../storage/pending.js";
import { updatePalaceIndex, readPalaceIndex } from "../palace/index-manager.js";
import { regenerateRoomsIndex, countRoomEntries, listRooms } from "../palace/rooms.js";
import { updateIndex, regenerateJournalIndex } from "../helpers/journal-files.js";
import { parseFrontmatter } from "../storage/frontmatter.js";
import { readInsightsIndex, writeInsightsIndex } from "../palace/insights-index.js";
import { mutateAwarenessState, mutateAwarenessArchive, readAwarenessState, readAwarenessArchive } from "../palace/awareness.js";
import { updateHabits, readHabits, habitsPath, mergeObservations, mergeCites, type Habit } from "../storage/habits.js";

// ─── constants ───────────────────────────────────────────────────────────────

/** Store-root directory holding one folder per merge (backup + merge-log.json). Never enumerated as a project. */
export const MERGE_BACKUP_DIRNAME = "_merge-backups";
/** Directory inside the TARGET project where colliding items of the merged project are kept aside. */
export const MERGED_FROM_DIRNAME = "_merged-from";
/** A merge id: UTC compact timestamp + 8 hex. Validated before it ever reaches path.join. */
export const MERGE_ID_RE = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;
const MERGE_LOCK = "project-merge";
const LOG_FILE = "merge-log.json";
const LEDGER_FILE = "ops-done.jsonl";
const SENTINELS = new Set(["_user", "_unclaimed"]);

export type MergePhase =
  | "journal" | "palace" | "corrections" | "pending" | "state-card" | "digest" | "misc" | "root-files" | "rebuilds";
export const MERGE_PHASES: readonly MergePhase[] = [
  "journal", "palace", "corrections", "pending", "state-card", "digest", "misc", "root-files", "rebuilds",
];
export type MergeOpKind = "move" | "append" | "merge" | "rewrite" | "rebuild" | "keep-aside" | "skip";
export type StateCardChoice = "newer" | "from" | "into";

export interface MergeOp {
  phase: MergePhase | "alias";
  kind: MergeOpKind;
  /** Source, relative to the store root (forward slashes). */
  path: string;
  /** Destination, relative to the store root, when there is one. */
  to?: string;
  detail: string;
}

export interface ProjectMergePlan {
  from: string;
  into: string;
  /** merge: from has a directory; sweep: alias exists already and the directory came back; resume: an interrupted merge; noop: nothing to do. */
  mode: "merge" | "sweep" | "resume" | "noop";
  state_card: StateCardChoice;
  ops: MergeOp[];
  /** Items that collide without a specific rule — kept aside, listed for the owner. */
  collisions: string[];
  warnings: string[];
  /** Non-empty = the merge is refused until the owner resolves each one. */
  blockers: string[];
  /** Correction id of every moved `from` record → its id in `into`. */
  id_map: Record<string, string>;
  /** Pending (staged) row ids that had to change. */
  pending_id_map: Record<string, string>;
  /** Aliases X → from that the merge re-points to X → into. */
  alias_repoints: string[];
  /** Root files (relative) the merge rewrites; each one is in the backup. */
  root_files: string[];
  /** What the backup will hold: both project directories plus the rewritten root files. Counts toward the store's quota. */
  backup_estimate: { bytes: number; files: number };
  /** Store files that mention projects but are deliberately left as they are. */
  not_rewritten: string[];
  /** Where colliding items go. */
  keep_aside_dir: string;
  /** Set when resuming an interrupted merge. */
  resume_merge_id?: string;
}

export interface MergeFinalCheck {
  index_drift: string[];
  ledger_divergence_new: string[];
  ledger_divergence_preexisting: string[];
  malformed_outcome_rows: number;
}

export interface ProjectMergeResult {
  status: "completed" | "nothing-to-do";
  merge_id?: string;
  from: string;
  into: string;
  backup_dir?: string;
  plan: ProjectMergePlan;
  /** Files still in projects/<from> after the merge (the directory is kept when this is non-empty). */
  leftovers: string[];
  from_dir_removed: boolean;
  final_check?: MergeFinalCheck;
  /**
   * Files in projects/<into> written by something other than the merge while it ran (between the backup and the
   * end): kept as they are, not in the backup. A strict undo refuses while this is non-empty; --force keeps them aside.
   */
  concurrent_writes?: ConcurrentWrite[];
}

export interface ConcurrentWrite {
  /** Path from the store root (projects/<into>/...). */
  rel: string;
  hash: string | null;
  /** added: a new file; changed: an existing file changed; merged: changed before the merge combined it with `from`. */
  how: "added" | "changed" | "merged";
}

export interface UndoProjectMergeResult {
  merge_id: string;
  mode: "strict" | "force";
  restored: string[];
  not_restored: string[];
  displaced_to: string;
}

export interface ProjectMergeSummary {
  merge_id: string;
  from: string;
  into: string;
  status: string;
  started: string;
  completed?: string;
  undone?: string;
}

/** A refusal with a stable code and the next step for an agent or the owner. */
export class ProjectMergeError extends Error {
  readonly code: string;
  readonly agent_instruction: string;
  constructor(code: string, message: string, agentInstruction: string) {
    super(`${message} agent_instruction: ${agentInstruction}`);
    this.name = "ProjectMergeError";
    this.code = code;
    this.agent_instruction = agentInstruction;
  }
}

/** Test seam: called at named points of an apply; a hook that throws simulates a crash there. */
export type MergeFaultHook = (point: string) => void;

export interface ProjectMergeInput {
  from: string;
  into: string;
  stateCard?: StateCardChoice;
}

export interface ApplyProjectMergeInput extends ProjectMergeInput {
  /** Clock for ids, timestamps and the "newer state card" choice (tests). File-age checks use the real clock. */
  now?: Date;
  /** How long to wait after writing the alias so other processes pick it up. Default 2 × the alias cache TTL. */
  settleMs?: number;
  /** Test-only fault injection. */
  faultHook?: MergeFaultHook;
}

// ─── small fs helpers ────────────────────────────────────────────────────────

const sha = (b: Buffer | string): string => crypto.createHash("sha256").update(b).digest("hex");
const hashFile = (p: string): string | null => {
  try { return sha(fs.readFileSync(p)); } catch { return null; }
};
const exists = (p: string): boolean => {
  try { fs.lstatSync(p); return true; } catch { return false; }
};
const isDir = (p: string): boolean => {
  try { return fs.lstatSync(p).isDirectory(); } catch { return false; }
};
const isFile = (p: string): boolean => {
  try { return fs.lstatSync(p).isFile(); } catch { return false; }
};
function readdirSorted(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch {
    return [];
  }
}
function sameBytes(a: string, b: string): boolean {
  try {
    const sa = fs.statSync(a), sb = fs.statSync(b);
    if (sa.size !== sb.size) return false;
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
}
/** Every regular file under `dir`, relative, sorted. Symlinks and specials are reported in `skipped`. */
function walkFiles(dir: string, skipped?: string[]): string[] {
  const out: string[] = [];
  (function rec(d: string, rel: string): void {
    for (const e of readdirSorted(d)) {
      const abs = path.join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) { skipped?.push(r); continue; }
      if (e.isDirectory()) rec(abs, r);
      else if (e.isFile()) out.push(r);
      else skipped?.push(r);
    }
  })(dir, "");
  return out;
}
/** Hard-link `src` to `dst`, never overwriting (EEXIST throws); no hard links on this file system → exclusive copy that keeps mtime. */
function linkNoOverwrite(src: string, dst: string): void {
  ensureDir(path.dirname(dst));
  try {
    fs.linkSync(src, dst);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw new Error(`refusing to overwrite ${dst}`);
    const st = fs.statSync(src);
    fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
    try { fs.utimesSync(dst, st.atime, st.mtime); } catch { /* bytes are what matter */ }
  }
}
/** Same file (hard links of one inode)? False when the file system reports no inode numbers. */
function sameInode(a: string, b: string): boolean {
  try {
    const sa = fs.statSync(a, { bigint: true }), sb = fs.statSync(b, { bigint: true });
    return sa.ino !== 0n && sa.ino === sb.ino && sa.dev === sb.dev;
  } catch {
    return false;
  }
}
function removeIfExists(p: string): void {
  try { fs.unlinkSync(p); } catch { /* gone */ }
}
/** Remove every empty directory under (and including) `dir`, bottom-up. */
function pruneEmptyDirs(dir: string): void {
  if (!isDir(dir)) return;
  for (const e of readdirSorted(dir)) if (e.isDirectory()) pruneEmptyDirs(path.join(dir, e.name));
  try { if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir); } catch { /* keep */ }
}
/** "name.ext" → "name.2.ext", "name.3.ext" ... until free. */
function freeVariant(dst: string): string {
  if (!exists(dst)) return dst;
  const dir = path.dirname(dst), base = path.basename(dst);
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base, ext = dot > 0 ? base.slice(dot) : "";
  for (let n = 2; ; n++) {
    const c = path.join(dir, `${stem}.${n}${ext}`);
    if (!exists(c)) return c;
  }
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
function compactUtc(d: Date): string {
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}
function stripFrontmatter(text: string): string {
  const t = text.replace(/^﻿/, "");
  const m = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(t);
  return m ? t.slice(m[0].length) : t;
}
function readJson<T>(p: string): T | null {
  try { return JSON.parse(readTextFileTolerant(p)) as T; } catch { return null; }
}
function parseJsonl(p: string): Array<{ raw: string; obj: Record<string, unknown> | null }> {
  let text: string;
  try { text = fs.readFileSync(p, "utf-8"); } catch { return []; }
  const out: Array<{ raw: string; obj: Record<string, unknown> | null }> = [];
  for (const line of text.split("\n")) {
    const raw = line.replace(/\r$/, "");
    if (!raw.trim()) continue;
    let obj: Record<string, unknown> | null = null;
    try {
      const v = JSON.parse(raw);
      obj = v && typeof v === "object" && !Array.isArray(v) ? v : null;
    } catch { obj = null; }
    out.push({ raw, obj });
  }
  return out;
}
const withTrailingNewline = (s: string): string => (s === "" || s.endsWith("\n") ? s : s + "\n");

/** A dictionary with no prototype: ids such as "constructor" or "__proto__" are plain keys. */
type Dict = Record<string, string>;
const dict = (from?: Record<string, unknown> | null): Dict => {
  const d = Object.create(null) as Dict;
  if (from && typeof from === "object") for (const [k, v] of Object.entries(from)) if (typeof v === "string") d[k] = v;
  return d;
};
const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const own = <T>(o: Record<string, T>, k: string): T | undefined => (hasOwn(o, k) ? o[k] : undefined);

// ─── ops ledger (crash-safe writes and moves) ───────────────────────────────

/**
 * Every write and every file move of an apply goes through this ledger (ops-done.jsonl in the backup dir):
 *
 *   stage tmp (deterministic name) → INTENT {key, kind, dest, tmp, src:[{rel, hash}], dest_pre, hash}
 *   → rename (content merge into an existing file) | link (new file, never overwriting) tmp → dest → unlink tmp
 *   → APPLIED {key} → remove each source ONLY IF its hash still equals the recorded one (else it stays, reported)
 *
 * On a re-run, per key (settle()):
 *   APPLIED                 → done: never re-run, whatever the destination holds now (only the source check repeats)
 *   INTENT, tmp still there → the rename/link did not happen (a link: unless dest IS the staged file) → tmp discarded,
 *                             the step is decided again from the CURRENT destination and source
 *   INTENT, tmp gone        → the rename/link happened → APPLIED is written, then the source check
 *   no INTENT               → not started (a stray tmp is deleted before staging)
 * A failed link (EEXIST) leaves the tmp in place, so "tmp gone" always means the step happened.
 * A content merge whose destination changed between its read and the rename (a writer that takes no lock) is
 * withdrawn: VOID {key} is recorded, the tmp is discarded and the merge is recomputed from the new content.
 * Unparsable lines (a record torn by a crash mid-append) are skipped; every append starts on a fresh line.
 */
interface LedgerIntent {
  key: string;
  kind: "rename" | "link";
  dest: string;
  /** null: nothing had to be written (the merged content was already there). */
  tmp: string | null;
  src: Array<{ rel: string; hash: string | null }>;
  dest_pre: string | null;
  hash: string | null;
  /** A consolidation: the `from` record files whose counters this write folded in. */
  members?: string[];
}

class OpsLedger {
  private readonly file: string;
  private readonly intents = new Map<string, LedgerIntent>();
  private readonly applied = new Set<string>();
  /** `valid(rel)`: a path read back from the ledger is used only when it lies inside one of the two project dirs. */
  constructor(dir: string, valid: (rel: string) => boolean) {
    this.file = path.join(dir, LEDGER_FILE);
    for (const { obj } of parseJsonl(this.file)) {
      if (!obj || typeof obj.key !== "string") continue;
      if (obj.t === "applied") { this.applied.add(obj.key); continue; }
      if (obj.t === "void") { if (!this.applied.has(obj.key)) this.intents.delete(obj.key); continue; }
      if (obj.t !== "intent" || (obj.kind !== "rename" && obj.kind !== "link")) continue;
      if (typeof obj.dest !== "string" || !valid(obj.dest)) continue;
      if (obj.tmp !== null && (typeof obj.tmp !== "string" || !valid(obj.tmp))) continue;
      if (!Array.isArray(obj.src)) continue;
      const src: LedgerIntent["src"] = [];
      for (const s of obj.src as unknown[]) {
        const o = s as { rel?: unknown; hash?: unknown } | null;
        if (o && typeof o.rel === "string" && valid(o.rel) && (o.hash === null || typeof o.hash === "string")) src.push({ rel: o.rel, hash: o.hash });
      }
      const members = Array.isArray(obj.members) ? (obj.members as unknown[]).filter((m): m is string => typeof m === "string") : undefined;
      this.intents.set(obj.key, {
        key: obj.key, kind: obj.kind, dest: obj.dest, tmp: obj.tmp as string | null, src,
        dest_pre: typeof obj.dest_pre === "string" ? obj.dest_pre : null, hash: typeof obj.hash === "string" ? obj.hash : null,
        ...(members ? { members } : {}),
      });
    }
  }
  intent(key: string): LedgerIntent | undefined { return this.intents.get(key); }
  isApplied(key: string): boolean { return this.applied.has(key); }
  /** Every intent whose step completed (APPLIED), for the completion check of what the merge itself wrote. */
  appliedIntents(): LedgerIntent[] { return [...this.intents.values()].filter((i) => this.applied.has(i.key)); }
  /** Append one record on a line of its own: a line torn by a crash mid-append is closed first, so it cannot swallow this one. */
  private append(rec: Record<string, unknown>): void {
    let lead = "";
    try {
      const size = fs.statSync(this.file).size;
      if (size > 0) {
        const fd = fs.openSync(this.file, "r");
        try {
          const b = Buffer.alloc(1);
          fs.readSync(fd, b, 0, 1, size - 1);
          if (b[0] !== 0x0a) lead = "\n";
        } finally { fs.closeSync(fd); }
      }
    } catch { /* no ledger yet */ }
    fs.appendFileSync(this.file, lead + JSON.stringify(rec) + "\n", "utf-8");
  }
  recordIntent(i: LedgerIntent): void {
    this.append({ t: "intent", ...i });
    this.intents.set(i.key, i);
  }
  /** Withdraw an intent whose rename did not happen (its destination changed under it). */
  voidIntent(key: string): void {
    this.append({ t: "void", key });
    this.intents.delete(key);
  }
  markApplied(key: string): void {
    if (this.applied.has(key)) return;
    this.append({ t: "applied", key });
    this.applied.add(key);
  }
}

// ─── context ─────────────────────────────────────────────────────────────────

interface Ctx {
  root: string;
  from: string;
  into: string;
  fromDir: string;
  intoDir: string;
  keepAsideDir: string;
  apply: boolean;
  stateCard: StateCardChoice;
  now: Date;
  ledger: OpsLedger | null;
  fault?: MergeFaultHook;
  ops: MergeOp[];
  collisions: string[];
  warnings: string[];
  blockers: string[];
  idMap: Dict;
  pendingIdMap: Dict;
  phase: MergePhase;
  /** Pre-merge ids of `into` + mapped `from` corrections whose counters already diverged from the ledger. */
  preDivergence?: string[];
}

function relOf(ctx: Ctx, abs: string): string {
  return path.relative(ctx.root, abs).split(path.sep).join("/");
}
function absOf(ctx: Ctx, rel: string): string {
  return path.join(ctx.root, ...rel.split("/"));
}
function op(ctx: Ctx, kind: MergeOpKind, src: string, dst: string | undefined, detail: string): void {
  ctx.ops.push({ phase: ctx.phase, kind, path: relOf(ctx, src), ...(dst ? { to: relOf(ctx, dst) } : {}), detail });
}
function fault(ctx: Ctx, point: string): void {
  if (ctx.apply && ctx.fault) ctx.fault(`${ctx.phase}:${point}`);
}
function warnOnce(ctx: Ctx, msg: string): void {
  if (!ctx.warnings.includes(msg)) ctx.warnings.push(msg);
}
/** The staging file of a ledger key: deterministic, next to its destination. */
function tmpFor(dest: string, key: string): string {
  return `${dest}.merge-tmp-${sha(key).slice(0, 12)}`;
}

/**
 * Resolve what an interrupted run left for `key` (see OpsLedger). "applied": the physical step happened and APPLIED is
 * now recorded; "redo": it did not (the tmp was discarded); "none": never started. Always "none" in a dry-run.
 */
/**
 * A ledger path passes no symlink or junction below its project directory. ledgerPathCheck is lexical only; this is
 * checked on disk right before an unlink driven by a ledger path, so a component swapped for a link (pointing
 * outside the store) can never make the merge delete a file there.
 */
function linkFreeRel(ctx: Ctx, rel: string): boolean {
  const abs = path.resolve(absOf(ctx, rel));
  for (const base of [ctx.fromDir, ctx.intoDir].map((d) => path.resolve(d))) {
    const inner = path.relative(base, abs);
    if (inner === "" || inner.startsWith("..") || path.isAbsolute(inner)) continue;
    let cur = base;
    for (const seg of inner.split(path.sep)) {
      cur = path.join(cur, seg);
      let st: fs.Stats;
      try { st = fs.lstatSync(cur); } catch { return true; } // the rest does not exist: nothing to follow
      if (st.isSymbolicLink()) return false;
    }
    return true;
  }
  return false;
}
function refusedLinkPath(ctx: Ctx, rel: string): void {
  warnOnce(ctx, `not removed: ${rel} — a folder on its path is a symlink or junction now; the merge never deletes through one. Check it by hand.`);
}

function settle(ctx: Ctx, key: string): "applied" | "redo" | "none" {
  const L = ctx.ledger;
  if (!ctx.apply || !L) return "none";
  if (L.isApplied(key)) return "applied";
  const it = L.intent(key);
  if (!it) return "none";
  if (it.tmp === null) { L.markApplied(key); return "applied"; }
  if (!linkFreeRel(ctx, it.tmp) || !linkFreeRel(ctx, it.dest)) {
    refusedLinkPath(ctx, it.tmp);
    throw new Error(`ledger entry ${JSON.stringify(key.slice(0, 200))} refused: a folder on its path is a symlink or junction; remove the link, then run the merge again`);
  }
  const tmp = absOf(ctx, it.tmp), dest = absOf(ctx, it.dest);
  if (!exists(tmp)) { L.markApplied(key); return "applied"; }
  if (it.kind === "link" && exists(dest) && (sameInode(tmp, dest) || hashFile(dest) === it.hash)) {
    removeIfExists(tmp);
    L.markApplied(key);
    return "applied";
  }
  removeIfExists(tmp);
  return "redo";
}

/** After APPLIED: remove each recorded source whose bytes are unchanged; a changed one stays where it is and is reported. */
function finishSources(ctx: Ctx, key: string): void {
  const it = ctx.ledger?.intent(key);
  if (!it) return;
  const dest = absOf(ctx, it.dest);
  for (const s of it.src) {
    if (!linkFreeRel(ctx, s.rel)) { refusedLinkPath(ctx, s.rel); continue; }
    const p = absOf(ctx, s.rel);
    if (!exists(p)) continue;
    // A plain move links the source to the destination: until the source name is removed they are ONE file, so a
    // live write to the destination shows through the source too. Removing that name loses nothing.
    if (hashFile(p) === s.hash || (it.kind === "link" && sameInode(p, dest))) removeIfExists(p);
    else warnOnce(ctx, `kept in place: ${s.rel} changed after it was merged; the merged copy is in "${ctx.into}" — compare the two and remove the old one by hand`);
  }
}

/** `key` completed in an earlier run (sources re-checked): the caller must not decide it again. */
function alreadyDone(ctx: Ctx, key: string): boolean {
  if (settle(ctx, key) !== "applied") return false;
  finishSources(ctx, key);
  return true;
}

/**
 * Content merge into a file through the ops ledger (rename). An APPLIED key is never re-run; otherwise `compute` runs
 * on the CURRENT destination, the result is staged, recorded, renamed into place, marked APPLIED, then the sources go
 * (each only if unchanged). `compute` returning null means "nothing to change".
 */
/** How often a content merge is recomputed when its destination keeps changing under it before the phase fails. */
const RACE_ATTEMPTS = 3;

function mergeWrite(ctx: Ctx, key: string, dest: string, compute: () => string | Buffer | null, srcs: string[], members?: string[]): void {
  if (!ctx.apply || !ctx.ledger) return;
  const L = ctx.ledger;
  if (alreadyDone(ctx, key)) return;
  const tmp = tmpFor(dest, key);
  const rel = relOf(ctx, dest);
  for (let attempt = 1; attempt <= RACE_ATTEMPTS; attempt++) {
    removeIfExists(tmp);
    // `pre` is what compute() reads. Many files have writers that take no lock (state card, room topics, graph.json,
    // behavior-policies.json, cwd-allowlist.json, skills, pipeline): if the destination changes before the rename,
    // that write would be overwritten — so the step is withdrawn and recomputed from the new content instead.
    const pre = hashFile(dest);
    const src = srcs.map((s) => ({ rel: relOf(ctx, s), hash: hashFile(s) }));
    const content = compute();
    if (content !== null) {
      ensureDir(path.dirname(dest));
      let mode = 0o600;
      try { mode = fs.statSync(dest).mode & 0o777; } catch { /* new file */ }
      fs.writeFileSync(tmp, content, { mode });
    }
    L.recordIntent({
      key, kind: "rename", dest: rel, tmp: content === null ? null : relOf(ctx, tmp), src,
      dest_pre: pre, hash: content === null ? null : sha(content), ...(members ? { members } : {}),
    });
    fault(ctx, `ledger:${key}`);
    if (hashFile(dest) !== pre) {
      L.voidIntent(key);
      removeIfExists(tmp);
      warnOnce(ctx, `${rel} was written by something else while the merge combined it; the merge recomputed it from the new content (nothing overwritten)`);
      continue;
    }
    if (content !== null) renameAtomic(tmp, dest);
    fault(ctx, `renamed:${key}`);
    L.markApplied(key);
    fault(ctx, `written:${key}`);
    finishSources(ctx, key);
    return;
  }
  throw new Error(`${rel} kept changing while the merge combined it (${RACE_ATTEMPTS} attempts); nothing was overwritten. Run the merge again to resume`);
}

/** Stage `content` (or a hard link of `linkFrom`) and link it to a NEW `dest` through the ledger; then the sources go. */
function linkThrough(ctx: Ctx, key: string, dest: string, staged: { content: string | Buffer; mode: number } | { linkFrom: string }, srcs: string[]): void {
  const L = ctx.ledger!;
  const tmp = tmpFor(dest, key);
  removeIfExists(tmp);
  ensureDir(path.dirname(dest));
  const src = srcs.map((s) => ({ rel: relOf(ctx, s), hash: hashFile(s) }));
  if ("linkFrom" in staged) linkNoOverwrite(staged.linkFrom, tmp);
  else fs.writeFileSync(tmp, staged.content, { mode: staged.mode });
  L.recordIntent({ key, kind: "link", dest: relOf(ctx, dest), tmp: relOf(ctx, tmp), src, dest_pre: hashFile(dest), hash: hashFile(tmp) });
  fault(ctx, `ledger:${key}`);
  linkNoOverwrite(tmp, dest); // EEXIST throws and leaves tmp: the re-run sees "not linked"
  removeIfExists(tmp);
  fault(ctx, `moved:${key}`);
  L.markApplied(key);
  finishSources(ctx, key);
}

/**
 * Move-with-rewrite of `src` to a NEW destination (content changed, e.g. a correction's `project` field), through the
 * ledger. A re-run of an APPLIED key only re-checks the source.
 */
function writeMove(ctx: Ctx, key: string, src: string | null, dest: string, content: string): void {
  if (!ctx.apply || !ctx.ledger) return;
  if (alreadyDone(ctx, key)) return;
  let mode = 0o600;
  if (src) try { mode = fs.statSync(src).mode & 0o777; } catch { /* keep default */ }
  linkThrough(ctx, key, dest, { content, mode }, src ? [src] : []);
}

/** The ledger key of a plain file move. */
const moveKey = (ctx: Ctx, src: string): string => `move:${relOf(ctx, src)}`;

/** A plain move of `src` to a destination that does not exist, through the ledger (never overwrites). */
function moveFile(ctx: Ctx, src: string, dst: string): void {
  if (!ctx.apply || !ctx.ledger) return;
  linkThrough(ctx, moveKey(ctx, src), dst, { linkFrom: src }, [src]);
}

/** The keep-aside destination for a `from`-relative path. */
function keepAsidePath(ctx: Ctx, relInProject: string): string {
  return path.join(ctx.keepAsideDir, ...relInProject.split("/"));
}

/** Put `src` aside under _merged-from (identical copy already there → just drop the source). */
function keepAside(ctx: Ctx, src: string, relInProject: string, why: string): void {
  if (alreadyDone(ctx, moveKey(ctx, src))) return;
  const target = keepAsidePath(ctx, relInProject);
  if (exists(target) && sameBytes(src, target)) {
    op(ctx, "skip", src, target, `already kept aside (${why})`);
    if (ctx.apply) removeIfExists(src);
    return;
  }
  const dst = freeVariant(target);
  op(ctx, "keep-aside", src, dst, why);
  ctx.collisions.push(relOf(ctx, src));
  moveFile(ctx, src, dst);
}

/** THE default rule for one file: move if absent, drop if byte-identical, else keep aside. */
function placeFile(ctx: Ctx, src: string, dst: string, relInProject: string): void {
  if (alreadyDone(ctx, moveKey(ctx, src))) return;
  if (!exists(dst)) {
    op(ctx, "move", src, dst, "");
    moveFile(ctx, src, dst);
    return;
  }
  if (sameBytes(src, dst)) {
    op(ctx, "skip", src, dst, "identical file already in place");
    if (ctx.apply) removeIfExists(src);
    return;
  }
  keepAside(ctx, src, relInProject, "a different file with this name already exists");
}

/** The default rule for a whole subtree (directory absent at the destination → one rename). */
function placeTree(ctx: Ctx, srcDir: string, dstDir: string, relInProject: string): void {
  if (!exists(dstDir)) {
    op(ctx, "move", srcDir, dstDir, "directory");
    if (ctx.apply) {
      ensureDir(path.dirname(dstDir));
      fs.renameSync(srcDir, dstDir);
    }
    return;
  }
  const skipped: string[] = [];
  for (const r of walkFiles(srcDir, skipped)) {
    placeFile(ctx, path.join(srcDir, ...r.split("/")), path.join(dstDir, ...r.split("/")), `${relInProject}/${r}`);
  }
  for (const s of skipped) ctx.warnings.push(`not moved (symlink or special file): ${relOf(ctx, path.join(srcDir, s))}`);
}

/** A derived file: not moved, rebuilt from the merged sources (it stays in the backup). */
function rebuildOnly(ctx: Ctx, src: string, what: string): void {
  op(ctx, "rebuild", src, undefined, what);
  if (ctx.apply) {
    if (isDir(src)) fs.rmSync(src, { recursive: true, force: true });
    else removeIfExists(src);
  }
}

// ─── phase: journal ─────────────────────────────────────────────────────────

const JOURNAL_INDEX_FILES = new Set(["index.md", "index.jsonl", "_index.md"]);

function appendMarker(from: string, relName: string, body: string): string {
  return `<!-- agent-recall: merged from project "${from}" (${relName}, sha256:${sha(body).slice(0, 12)}) -->`;
}

/**
 * The journal writers' own locks, for both projects: journal-write.ts takes `journal-day-<slug>` and
 * journal-capture.ts `journal-capture-day-<slug>` around their read-modify-write of the day files. The phase holds all
 * four (into before from, day before capture-day; no writer nests them) so a concurrent write is never lost.
 */
async function withJournalLocks(ctx: Ctx, fn: () => void): Promise<void> {
  if (!ctx.apply) { fn(); return; }
  const i = sanitizeProject(ctx.into), f = sanitizeProject(ctx.from);
  await withLock(`journal-day-${i}`, () => withLock(`journal-day-${f}`, () =>
    withLock(`journal-capture-day-${i}`, () => withLock(`journal-capture-day-${f}`, fn))));
}

async function phaseJournal(ctx: Ctx): Promise<void> {
  const src = path.join(ctx.fromDir, "journal");
  const dst = path.join(ctx.intoDir, "journal");
  if (!isDir(src)) return;
  await withJournalLocks(ctx, () => phaseJournalLocked(ctx, src, dst));
}

function phaseJournalLocked(ctx: Ctx, src: string, dst: string): void {
  for (const e of readdirSorted(src)) {
    const abs = path.join(src, e.name);
    const target = path.join(dst, e.name);
    if (e.isDirectory()) {
      if (e.name === "archive") phaseJournalArchive(ctx, abs, target);
      else placeTree(ctx, abs, target, `journal/${e.name}`);
      continue;
    }
    if (!e.isFile()) { ctx.warnings.push(`not moved (symlink or special file): ${relOf(ctx, abs)}`); continue; }
    if (JOURNAL_INDEX_FILES.has(e.name)) { rebuildOnly(ctx, abs, "journal index, rebuilt from the merged entries"); continue; }
    if (!e.name.endsWith(".md") || !exists(target)) { placeFile(ctx, abs, target, `journal/${e.name}`); continue; }
    if (sameBytes(abs, target)) { placeFile(ctx, abs, target, `journal/${e.name}`); continue; }
    // Same file name, different content: append the source body under a separator and a provenance line.
    const body = stripFrontmatter(readTextFileTolerant(abs)).replace(/^\s+/, "");
    const marker = appendMarker(ctx.from, `journal/${e.name}`, body);
    const current = readTextFileTolerant(target);
    if (current.includes(marker)) {
      op(ctx, "skip", abs, target, "already appended");
      if (ctx.apply) removeIfExists(abs);
      continue;
    }
    op(ctx, "append", abs, target, "same file name: source body appended (frontmatter dropped)");
    mergeWrite(ctx, `journal/${e.name}`, target, () => {
      const cur = readTextFileTolerant(target);
      const b = stripFrontmatter(readTextFileTolerant(abs)).replace(/^\s+/, "");
      const m = appendMarker(ctx.from, `journal/${e.name}`, b);
      if (cur.includes(m)) return null;
      return `${withTrailingNewline(cur)}\n---\n\n${m}\n\n${withTrailingNewline(b)}`;
    }, [abs]);
  }
}

/**
 * journal/archive/**: default rule, except raw/.consumed.json. Its `lastConsumedAt` is a high-water mark compared
 * with segment mtimes (archive-prune.ts: a segment is prunable once consumed). Moved segments keep their mtimes, so
 * taking the NEWER marker could mark the other project's unconsumed segments consumed and prunable. The merged marker
 * is therefore the OLDER one (null — "nothing consumed yet" — when either side is null).
 */
function phaseJournalArchive(ctx: Ctx, srcDir: string, dstDir: string): void {
  const skipped: string[] = [];
  for (const r of walkFiles(srcDir, skipped)) {
    const abs = path.join(srcDir, ...r.split("/"));
    const target = path.join(dstDir, ...r.split("/"));
    if (r === "raw/.consumed.json" && exists(target) && !sameBytes(abs, target)) {
      const a = readJson<{ lastConsumedOffset?: unknown; lastConsumedAt?: unknown }>(abs);
      const b = readJson<{ lastConsumedOffset?: unknown; lastConsumedAt?: unknown }>(target);
      if (!a || !b) { keepAside(ctx, abs, `journal/archive/${r}`, "unreadable consume marker"); continue; }
      op(ctx, "merge", abs, target, "raw-archive consume marker: the older lastConsumedAt is kept (never marks unconsumed segments consumed)");
      mergeWrite(ctx, `journal/archive/${r}`, target, () => {
        const x = readJson<{ lastConsumedAt?: unknown }>(abs) ?? a, y = readJson<{ lastConsumedAt?: unknown }>(target) ?? b;
        const ta = typeof x.lastConsumedAt === "string" ? Date.parse(x.lastConsumedAt) : NaN;
        const tb = typeof y.lastConsumedAt === "string" ? Date.parse(y.lastConsumedAt) : NaN;
        return JSON.stringify({ ...y, lastConsumedAt: Number.isFinite(ta) && Number.isFinite(tb) ? (ta <= tb ? x.lastConsumedAt : y.lastConsumedAt) : null }, null, 2);
      }, [abs]);
      continue;
    }
    placeFile(ctx, abs, target, `journal/archive/${r}`);
  }
  for (const s of skipped) ctx.warnings.push(`not moved (symlink or special file): ${relOf(ctx, path.join(srcDir, s))}`);
}

// ─── phase: palace ──────────────────────────────────────────────────────────

/** `### ` entry blocks of a palace markdown file: from a `### ` line up to the next heading of level 1-3 or EOF. */
export function palaceEntryBlocks(text: string): string[] {
  const blocks: string[] = [];
  let cur: string[] | null = null;
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    if (/^### /.test(line)) {
      if (cur) blocks.push(cur.join("\n").trim());
      cur = [line];
    } else if (/^#{1,2} /.test(line)) {
      if (cur) blocks.push(cur.join("\n").trim());
      cur = null;
    } else if (cur) {
      cur.push(line);
    }
  }
  if (cur) blocks.push(cur.join("\n").trim());
  return blocks.filter((b) => b.length > 0);
}

function missingBlocks(srcText: string, dstText: string): string[] {
  const dst = dstText.replace(/\r\n/g, "\n");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const b of palaceEntryBlocks(srcText)) {
    if (dst.includes(b) || seen.has(b)) continue;
    seen.add(b);
    out.push(b);
  }
  return out;
}

async function phasePalace(ctx: Ctx): Promise<void> {
  const src = path.join(ctx.fromDir, "palace");
  const dst = path.join(ctx.intoDir, "palace");
  if (!isDir(src)) return;
  for (const e of readdirSorted(src)) {
    const abs = path.join(src, e.name);
    const target = path.join(dst, e.name);
    const rel = `palace/${e.name}`;
    if (e.isDirectory()) {
      if (e.name === "rooms") await palaceRooms(ctx, abs, target);
      else if (e.name === "pipeline") await palaceOrdinals(ctx, abs, target, "pipeline");
      else if (e.name === "skills") await palaceOrdinals(ctx, abs, target, "skills");
      else placeTree(ctx, abs, target, rel);
      continue;
    }
    if (!e.isFile()) { ctx.warnings.push(`not moved (symlink or special file): ${relOf(ctx, abs)}`); continue; }
    if (e.name === "palace-index.json") { rebuildOnly(ctx, abs, "palace index, rebuilt from the merged rooms"); continue; }
    if (!exists(target) || sameBytes(abs, target)) { placeFile(ctx, abs, target, rel); continue; }
    if (e.name === "identity.md") { keepAside(ctx, abs, rel, `"${ctx.into}" keeps its own identity.md`); continue; }
    if (e.name === "graph.json") { mergeJsonFile(ctx, abs, target, rel, mergeGraph, "edges unioned, duplicates dropped"); continue; }
    if (e.name === "behavior-policies.json") { mergeJsonFile(ctx, abs, target, rel, mergePolicies, "rules concatenated; same name+when+do merged (hits summed)"); continue; }
    if (e.name === "cwd-allowlist.json") { mergeJsonFile(ctx, abs, target, rel, mergeAllowlist, "paths unioned"); continue; }
    placeFile(ctx, abs, target, rel);
  }
}

function mergeJsonFile(
  ctx: Ctx, abs: string, target: string, rel: string,
  merge: (into: unknown, from: unknown) => unknown | null, detail: string,
): void {
  const a = readJson<unknown>(abs), b = readJson<unknown>(target);
  const probe = a !== null && b !== null ? merge(b, a) : null;
  if (probe === null) { keepAside(ctx, abs, rel, "could not be merged (unreadable or unexpected shape)"); return; }
  op(ctx, "merge", abs, target, detail);
  mergeWrite(ctx, rel, target, () => {
    const cur = readJson<unknown>(target);
    const fresh = cur === null ? null : merge(cur, readJson<unknown>(abs));
    return fresh === null ? null : JSON.stringify(fresh, null, 2);
  }, [abs]);
}

function mergeGraph(into: unknown, from: unknown): unknown | null {
  const ie = (into as { edges?: unknown })?.edges, fe = (from as { edges?: unknown })?.edges;
  if (!Array.isArray(ie) || !Array.isArray(fe)) return null;
  const key = (x: Record<string, unknown>): string => `${x.from}\u0000${x.to}\u0000${x.type}`;
  const seen = new Set(ie.filter((x) => x && typeof x === "object").map((x) => key(x as Record<string, unknown>)));
  const edges = [...ie];
  for (const x of fe) {
    if (!x || typeof x !== "object") continue;
    const k = key(x as Record<string, unknown>);
    if (seen.has(k)) continue;
    seen.add(k);
    edges.push(x);
  }
  return { ...(into as object), edges };
}

function mergePolicies(into: unknown, from: unknown): unknown | null {
  const ir = (into as { rules?: unknown })?.rules, fr = (from as { rules?: unknown })?.rules;
  if (!Array.isArray(ir) || !Array.isArray(fr)) return null;
  const rules = ir.map((r) => ({ ...(r as object) })) as Array<Record<string, unknown>>;
  const ids = new Set(rules.map((r) => String(r.id)));
  for (const raw of fr) {
    if (!raw || typeof raw !== "object") continue;
    const r = { ...(raw as Record<string, unknown>) };
    const twin = rules.find((x) => x.name === r.name && x.when === r.when && x.do === r.do);
    if (twin) {
      twin.hits = (Number(twin.hits) || 0) + (Number(r.hits) || 0);
      continue;
    }
    if (ids.has(String(r.id))) {
      let n = 2;
      while (ids.has(`${r.id}-m${n}`)) n++;
      r.id = `${r.id}-m${n}`;
    }
    ids.add(String(r.id));
    rules.push(r);
  }
  return { ...(into as object), rules };
}

function mergeAllowlist(into: unknown, from: unknown): unknown | null {
  const ip = (into as { paths?: unknown })?.paths, fp = (from as { paths?: unknown })?.paths;
  if (!Array.isArray(ip) || !Array.isArray(fp)) return null;
  return { ...(into as object), paths: Array.from(new Set([...ip, ...fp].filter((p) => typeof p === "string"))) };
}

async function palaceRooms(ctx: Ctx, srcRooms: string, dstRooms: string): Promise<void> {
  for (const e of readdirSorted(srcRooms)) {
    const abs = path.join(srcRooms, e.name);
    const target = path.join(dstRooms, e.name);
    const rel = `palace/rooms/${e.name}`;
    if (!e.isDirectory()) {
      if (e.name === "_index.md") rebuildOnly(ctx, abs, "rooms index, rebuilt");
      else if (e.isFile()) placeFile(ctx, abs, target, rel);
      else ctx.warnings.push(`not moved (symlink or special file): ${relOf(ctx, abs)}`);
      continue;
    }
    if (!exists(target)) { placeTree(ctx, abs, target, rel); continue; }
    const run = async (): Promise<void> => {
      for (const f of readdirSorted(abs)) {
        const fAbs = path.join(abs, f.name);
        const fTarget = path.join(target, f.name);
        const fRel = `${rel}/${f.name}`;
        if (f.isDirectory()) { placeTree(ctx, fAbs, fTarget, fRel); continue; }
        if (!f.isFile()) { ctx.warnings.push(`not moved (symlink or special file): ${relOf(ctx, fAbs)}`); continue; }
        if (!exists(fTarget) || sameBytes(fAbs, fTarget)) { placeFile(ctx, fAbs, fTarget, fRel); continue; }
        if (f.name === "_room.json") {
          const a = readJson<Record<string, unknown>>(fAbs), b = readJson<Record<string, unknown>>(fTarget);
          if (!a || !b) { keepAside(ctx, fAbs, fRel, "unreadable room metadata"); continue; }
          op(ctx, "merge", fAbs, fTarget, `room metadata: "${ctx.into}" kept; created = earlier, updated = later, salience = max`);
          mergeWrite(ctx, fRel, fTarget, () => {
            const cur = readJson<Record<string, unknown>>(fTarget) ?? b;
            const a2 = readJson<Record<string, unknown>>(fAbs) ?? a;
            const pick = (x: unknown, y: unknown, older: boolean): unknown => {
              const tx = typeof x === "string" ? Date.parse(x) : NaN, ty = typeof y === "string" ? Date.parse(y) : NaN;
              if (!Number.isFinite(tx)) return y;
              if (!Number.isFinite(ty)) return x;
              return older ? (tx <= ty ? x : y) : (tx >= ty ? x : y);
            };
            const sal = Math.max(Number(cur.salience) || 0, Number(a2.salience) || 0);
            return JSON.stringify({ ...cur, created: pick(cur.created, a2.created, true), updated: pick(cur.updated, a2.updated, false), salience: sal }, null, 2);
          }, [fAbs]);
          continue;
        }
        if (f.name.endsWith(".md")) {
          const add = missingBlocks(readTextFileTolerant(fAbs), readTextFileTolerant(fTarget));
          if (add.length === 0) {
            op(ctx, "skip", fAbs, fTarget, "every entry already present");
            if (ctx.apply) removeIfExists(fAbs);
            continue;
          }
          op(ctx, "append", fAbs, fTarget, `${add.length} entr${add.length === 1 ? "y" : "ies"} not already present appended`);
          mergeWrite(ctx, fRel, fTarget, () => {
            const cur = readTextFileTolerant(fTarget);
            const blocks = missingBlocks(readTextFileTolerant(fAbs), cur);
            if (blocks.length === 0) return null;
            const head = f.name === "README.md" && !cur.includes("## Memories") ? "\n## Memories\n" : "";
            return withTrailingNewline(cur) + head + blocks.map((b) => `\n${b}\n`).join("");
          }, [fAbs]);
          continue;
        }
        placeFile(ctx, fAbs, fTarget, fRel);
      }
    };
    if (ctx.apply) await withLock(`room-${ctx.into}-${e.name}`, run);
    else await run();
  }
}

/** pipeline/ and skills/: ordinal files of `from` appended after `into`'s highest ordinal, order preserved. */
async function palaceOrdinals(ctx: Ctx, srcDir: string, dstDir: string, kind: "pipeline" | "skills"): Promise<void> {
  const ORD = /^(\d+)--?/;
  const run = (): void => {
    const orderOf = (dir: string, name: string): number => {
      let n = Number(ORD.exec(name)?.[1] ?? 0) || 0;
      if (kind === "pipeline") {
        const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readTextFileTolerant(path.join(dir, name)));
        const m = fm ? /^order:\s*(\d+)\s*$/m.exec(fm[1]) : null;
        if (m) n = Math.max(n, Number(m[1]));
      }
      return n;
    };
    const norm = (t: string): string => t.replace(/\r\n/g, "\n").replace(/^order:.*$/m, "");
    const dstNames = isDir(dstDir) ? readdirSorted(dstDir).filter((x) => x.isFile() && x.name.endsWith(".md") && ORD.test(x.name)).map((x) => x.name) : [];
    let max = dstNames.reduce((m, n) => Math.max(m, orderOf(dstDir, n)), 0);
    const dstNorm = new Set(dstNames.map((n) => norm(readTextFileTolerant(path.join(dstDir, n)))));
    const srcEntries = readdirSorted(srcDir);
    const ordinal = srcEntries.filter((x) => x.isFile() && x.name.endsWith(".md") && ORD.test(x.name))
      .map((x) => ({ name: x.name, order: orderOf(srcDir, x.name) }))
      .sort((a, b) => a.order - b.order || (a.name < b.name ? -1 : 1));
    for (const s of ordinal) {
      const abs = path.join(srcDir, s.name);
      if (alreadyDone(ctx, `ordinal:${relOf(ctx, abs)}`)) continue;
      const text = readTextFileTolerant(abs);
      if (dstNorm.has(norm(text))) {
        op(ctx, "skip", abs, undefined, `already in ${ctx.into}'s ${kind}`);
        if (ctx.apply) removeIfExists(abs);
        continue;
      }
      if (dstNames.length === 0 && !exists(path.join(dstDir, s.name))) {
        // into has no ordinal file at all: keep the original numbering.
        placeFile(ctx, abs, path.join(dstDir, s.name), `palace/${kind}/${s.name}`);
        continue;
      }
      max += 1;
      const rest = s.name.replace(ORD, "");
      let target = path.join(dstDir, `${String(max).padStart(4, "0")}--${rest}`);
      while (exists(target)) { max += 1; target = path.join(dstDir, `${String(max).padStart(4, "0")}--${rest}`); }
      const content = kind === "pipeline" ? text.replace(/^(---\r?\n[\s\S]*?)^order:.*$/m, `$1order: ${max}`) : text;
      op(ctx, "move", abs, target, `renumbered ${s.order} → ${max} (after ${ctx.into}'s ${kind})`);
      writeMove(ctx, `ordinal:${relOf(ctx, abs)}`, abs, target, content);
      dstNorm.add(norm(content));
    }
    for (const x of srcEntries) {
      if (ordinal.some((o) => o.name === x.name)) continue;
      const abs = path.join(srcDir, x.name);
      if (x.isDirectory()) placeTree(ctx, abs, path.join(dstDir, x.name), `palace/${kind}/${x.name}`);
      else if (x.isFile()) placeFile(ctx, abs, path.join(dstDir, x.name), `palace/${kind}/${x.name}`);
    }
  };
  if (ctx.apply && kind === "pipeline") {
    await withLock(`pipeline-${ctx.into}`, () => withLock(`pipeline-${ctx.from}`, run));
  } else run();
}

// ─── phase: corrections ─────────────────────────────────────────────────────

interface RawRec { file: string; rec: CorrectionRecord }

function readRawRecords(dir: string, onBad?: (file: string) => void): RawRec[] {
  const out: RawRec[] = [];
  for (const e of readdirSorted(dir)) {
    if (!e.isFile() || !e.name.endsWith(".json") || e.name.startsWith("_")) continue;
    const rec = readJson<CorrectionRecord>(path.join(dir, e.name));
    if (rec && typeof rec === "object" && typeof rec.id === "string" && rec.id) out.push({ file: e.name, rec });
    else onBad?.(e.name);
  }
  return out;
}

const COUNT_FIELDS = ["retrieved_count", "heeded_count", "recurrence_count", "not_violated_count", "predicted_count", "predict_hits"] as const;
const LAST_FIELDS = ["last_retrieved", "last_outcome", "last_predicted"] as const;
const identityOf = (r: CorrectionRecord): string => distillRuleIdentity(fullRuleOf(r));
const kindOf = (r: CorrectionRecord): string => r.kind ?? "correction";
const activeOf = (r: CorrectionRecord): boolean => r.active !== false;
const sevRank = (s: unknown): number => (s === "p0" ? 0 : s === "p1" ? 1 : 2);

/**
 * Fold `from` records into the matching `into` record: counters and proof_count summed, tags/applies_when unioned,
 * the stronger severity, merged_from extended. Derived fields are then taken from a replay of the COMBINED ledger
 * when the replay reproduces the summed counters (so the merge never adds ledger divergence); otherwise they are
 * recomputed from the sums and a warning names the record.
 */
function consolidate(into: CorrectionRecord, froms: CorrectionRecord[], events: CorrectionOutcome[], warn: (m: string) => void): CorrectionRecord {
  const m: Record<string, unknown> = { ...into };
  for (const f of froms) {
    for (const k of COUNT_FIELDS) {
      const a = m[k] as number | undefined, b = f[k] as number | undefined;
      if (a !== undefined || b !== undefined) m[k] = (a ?? 0) + (b ?? 0);
    }
    for (const k of LAST_FIELDS) {
      const a = m[k] as string | undefined, b = f[k] as string | undefined;
      if (b !== undefined && (a === undefined || Date.parse(b) > Date.parse(a))) m[k] = b;
    }
    m.proof_count = ((m.proof_count as number | undefined) ?? 1) + (f.proof_count ?? 1);
    m.tags = Array.from(new Set([...((m.tags as string[]) ?? []), ...(f.tags ?? [])]));
    if (m.applies_when || f.applies_when) m.applies_when = Array.from(new Set([...((m.applies_when as string[]) ?? []), ...(f.applies_when ?? [])]));
    if (sevRank(f.severity) < sevRank(m.severity)) m.severity = f.severity;
    if (f.weight !== undefined) m.weight = Math.max((m.weight as number | undefined) ?? 0, f.weight);
    if (f.authoritative) m.authoritative = true;
    m.merged_from = Array.from(new Set([...((m.merged_from as string[]) ?? []), ...(f.id !== into.id ? [f.id] : []), ...(f.merged_from ?? [])]));
    if (JSON.stringify(m.authored_by ?? null) !== JSON.stringify(f.authored_by ?? null)) delete m.authored_by;
    if (!m.failure_class && f.failure_class && f.failure_class !== "other") m.failure_class = f.failure_class;
  }
  const rec = m as unknown as CorrectionRecord;
  const replay = replayCorrectionCounters(events, rec);
  const sameCounts = replay !== null && COUNT_FIELDS.every((k) => ((replay[k] as number | undefined) ?? 0) === ((m[k] as number | undefined) ?? 0));
  if (replay !== null && sameCounts) {
    for (const [k, v] of Object.entries(replay)) {
      if (v === undefined) delete m[k];
      else m[k] = v;
    }
    return rec;
  }
  if (replay !== null) warn(`correction "${into.id}": the summed counters do not match the combined outcome ledger (one side already diverged, or kept counters without ledger history); derived fields recomputed from the sums. Run \`ar outcomes rebuild --project <into>\` to see the difference.`);
  const r = (m.retrieved_count as number | undefined) ?? 0, h = (m.heeded_count as number | undefined) ?? 0, c = (m.recurrence_count as number | undefined) ?? 0;
  if (r > 0) m.precision = Math.min(1, Number((h / r).toFixed(3)));
  const pc = (m.predicted_count as number | undefined) ?? 0, ph = (m.predict_hits as number | undefined) ?? 0;
  if (Math.max(pc, ph) > 0) m.predict_precision = Math.min(1, Number((ph / Math.max(pc, ph)).toFixed(3)));
  if (h + c > 0) m.proof_confidence = Number(((h + 1) / (h + c + 2)).toFixed(3));
  return rec;
}

function correctionFileFor(dir: string, file: string, newId: string, taken: Set<string>): string {
  if (!taken.has(file) && !exists(path.join(dir, file))) return file;
  const base = file.replace(/\.json$/, "");
  const h = sha(newId).slice(0, 8);
  let name = `${base}-${h}.json`;
  for (let n = 2; taken.has(name) || exists(path.join(dir, name)); n++) name = `${base}-${h}-${n}.json`;
  return name;
}

async function phaseCorrections(ctx: Ctx): Promise<void> {
  const src = path.join(ctx.fromDir, "corrections");
  const dst = path.join(ctx.intoDir, "corrections");
  if (!isDir(src)) return;
  const run = (): void => {
    const intoRecs = readRawRecords(dst);
    // A record whose move (or keep-aside after a consolidation) completed in an interrupted run is never decided
    // again — that would fold it into its own copy or store it a second time as "<id>-2". Its source is only
    // re-checked (removed when unchanged).
    const unreadable = new Set<string>();
    const fromRecs = readRawRecords(src, (f) => {
      unreadable.add(f);
      keepAside(ctx, path.join(src, f), `corrections/${f}`, "unreadable correction record");
    }).filter((x) => !alreadyDone(ctx, `corrections/move/${x.file}`) && !alreadyDone(ctx, moveKey(ctx, path.join(src, x.file))));
    const fromLedger = parseJsonl(path.join(src, "_outcomes.jsonl"));
    const intoLedger = parseJsonl(path.join(dst, "_outcomes.jsonl"));
    const intoEvents = new Map<string, CorrectionOutcome[]>();
    for (const { obj } of intoLedger) {
      if (!obj || typeof obj.correction_id !== "string") continue;
      const arr = intoEvents.get(obj.correction_id) ?? [];
      arr.push(obj as unknown as CorrectionOutcome);
      intoEvents.set(obj.correction_id, arr);
    }
    const taken = new Set<string>([...intoRecs.map((r) => r.rec.id), ...intoEvents.keys()]);
    const takenFiles = new Set<string>(intoRecs.map((r) => r.file));

    // Pass 1: decide every record (consolidate / rename / move) and build the id-map.
    type Decision = { r: RawRec; kind: "consolidate" | "rename" | "move"; finalId: string; target?: RawRec };
    const decisions: Decision[] = [];
    for (const r of fromRecs) {
      const ident = identityOf(r.rec);
      const match = ident
        ? intoRecs.find((i) => kindOf(i.rec) === kindOf(r.rec) && activeOf(i.rec) === activeOf(r.rec) && identityOf(i.rec) === ident)
        : undefined;
      let d: Decision;
      if (match) d = { r, kind: "consolidate", finalId: match.rec.id, target: match };
      else if (taken.has(r.rec.id)) {
        let n = 2;
        while (taken.has(`${r.rec.id}-${n}`)) n++;
        d = { r, kind: "rename", finalId: `${r.rec.id}-${n}` };
      } else d = { r, kind: "move", finalId: r.rec.id };
      if (d.kind !== "consolidate") taken.add(d.finalId);
      const prev = own(ctx.idMap, r.rec.id);
      if (prev === undefined) ctx.idMap[r.rec.id] = d.finalId;
      else if (prev !== d.finalId) ctx.warnings.push(`two "${ctx.from}" records share id "${r.rec.id}"; its outcome history follows the first one ("${prev}")`);
      decisions.push(d);
    }
    // Outcome rows for ids with no record in `from` keep their id unless `into` uses it.
    const orphanMap = dict();
    for (const { obj } of fromLedger) {
      const id = obj && typeof obj.correction_id === "string" ? obj.correction_id : undefined;
      if (!id || hasOwn(ctx.idMap, id) || hasOwn(orphanMap, id)) continue;
      if (taken.has(id)) {
        let n = 2;
        while (taken.has(`${id}-${n}`)) n++;
        orphanMap[id] = `${id}-${n}`;
        taken.add(orphanMap[id]);
      } else {
        orphanMap[id] = id;
        taken.add(id);
      }
    }
    const mapId = (id: string): string => own(ctx.idMap, id) ?? own(orphanMap, id) ?? id;
    const mappedFromEvents = new Map<string, CorrectionOutcome[]>();
    for (const { obj } of fromLedger) {
      if (!obj || typeof obj.correction_id !== "string") continue;
      const id = mapId(obj.correction_id);
      const arr = mappedFromEvents.get(id) ?? [];
      arr.push({ ...(obj as unknown as CorrectionOutcome), correction_id: id, project: ctx.into });
      mappedFromEvents.set(id, arr);
    }

    // Pass 2: write. Consolidations first (grouped per target record).
    const groups = new Map<string, Decision[]>();
    for (const d of decisions) if (d.kind === "consolidate") groups.set(d.target!.file, [...(groups.get(d.target!.file) ?? []), d]);
    for (const [file, ds] of groups) {
      const target = ds[0].target!;
      const destAbs = path.join(dst, file);
      for (const d of ds) {
        op(ctx, "merge", path.join(src, d.r.file), destAbs,
          `same rule as "${target.rec.id}": counters summed, tags unioned; the original record is kept aside`);
      }
      const events = [...(intoEvents.get(target.rec.id) ?? []), ...(mappedFromEvents.get(target.rec.id) ?? [])];
      const ckey = `corrections/consolidate/${file}`;
      mergeWrite(ctx, ckey, destAbs, () => {
        const cur = readJson<CorrectionRecord>(destAbs) ?? target.rec;
        const merged = consolidate(cur, ds.map((d) => ({ ...d.r.rec })), events, (m) => ctx.warnings.push(m));
        return JSON.stringify(merged, null, 2);
      }, [], ds.map((d) => d.r.file));
      // A consolidation that completed in an earlier run is never redone; a `from` record with the same rule that was
      // not part of it (it arrived after that run) is only kept aside — say so, its counters are not in the live record.
      const members = ctx.ledger?.intent(ckey)?.members;
      for (const d of ds) {
        const s = path.join(src, d.r.file);
        if (!exists(s) || alreadyDone(ctx, moveKey(ctx, s))) continue;
        const aside = freeVariant(keepAsidePath(ctx, `corrections/${d.r.file}`));
        if (ctx.apply && members && !members.includes(d.r.file)) {
          warnOnce(ctx, `not merged: ${relOf(ctx, s)} ("${d.r.rec.id}") has the same rule as "${target.rec.id}" but arrived after that record ` +
            `was consolidated; it is kept aside as ${relOf(ctx, aside)} and its counters are NOT in ${relOf(ctx, destAbs)} — add them by hand if they matter`);
        }
        moveFile(ctx, s, aside);
      }
    }
    for (const d of decisions) {
      if (d.kind === "consolidate") continue;
      const s = path.join(src, d.r.file);
      const file = correctionFileFor(dst, d.r.file, d.finalId, takenFiles);
      takenFiles.add(file);
      const rec: CorrectionRecord = { ...d.r.rec, id: d.finalId, project: ctx.into };
      if (rec.superseded_by) rec.superseded_by = mapId(rec.superseded_by);
      if (rec.merged_from) rec.merged_from = rec.merged_from.map(mapId);
      op(ctx, d.kind === "rename" ? "rewrite" : "move", s, path.join(dst, file),
        d.kind === "rename" ? `id "${d.r.rec.id}" is taken in "${ctx.into}": stored as "${d.finalId}"` : "project field rewritten");
      writeMove(ctx, `corrections/move/${d.r.file}`, s, path.join(dst, file), JSON.stringify(rec, null, 2));
      fault(ctx, `record:${d.r.file}`);
    }

    // Ledgers: mapped and appended (one rewrite each, ledger-guarded).
    for (const name of ["_outcomes.jsonl", "_rejected.jsonl", "_ab_arms.jsonl"]) {
      const s = path.join(src, name);
      if (!isFile(s)) continue;
      const mapLines = (): string[] => parseJsonl(s).map(({ raw, obj }) => {
        if (!obj || name === "_ab_arms.jsonl") return raw; // A/B rows are keyed by session_key, not correction id
        const o: Record<string, unknown> = { ...obj };
        if (o.project === ctx.from) o.project = ctx.into;
        if (name === "_outcomes.jsonl" && typeof o.correction_id === "string") o.correction_id = mapId(o.correction_id);
        return JSON.stringify(o);
      });
      const n = parseJsonl(s).length;
      const t = path.join(dst, name);
      op(ctx, "append", s, t, name === "_outcomes.jsonl" ? `${n} outcome row(s): correction ids mapped, project rewritten` : `${n} row(s) appended`);
      mergeWrite(ctx, `corrections/${name}`, t, () => {
        let cur = "";
        try { cur = fs.readFileSync(t, "utf-8"); } catch { /* new */ }
        const mapped = mapLines();
        return withTrailingNewline(cur) + (mapped.length ? mapped.join("\n") + "\n" : "");
      }, [s]);
    }

    // Everything else in corrections/ except the staging area (pending phase) and the derived index.
    for (const e of readdirSorted(src)) {
      const abs = path.join(src, e.name);
      if (e.name === "_pending" && e.isDirectory()) continue;
      if (e.name === "_index.md") { rebuildOnly(ctx, abs, "corrections index, rebuilt"); continue; }
      if (["_outcomes.jsonl", "_rejected.jsonl", "_ab_arms.jsonl"].includes(e.name)) continue;
      if (e.isFile() && e.name.endsWith(".json") && !e.name.startsWith("_")) {
        // handled above (still here in a dry-run, or a changed source kept in place)
        if (fromRecs.some((r) => r.file === e.name) || unreadable.has(e.name)) continue;
        if (ctx.ledger?.isApplied(`corrections/move/${e.name}`) || ctx.ledger?.isApplied(moveKey(ctx, abs))) continue;
      }
      if (e.isDirectory()) placeTree(ctx, abs, path.join(dst, e.name), `corrections/${e.name}`);
      else if (e.isFile()) placeFile(ctx, abs, path.join(dst, e.name), `corrections/${e.name}`);
    }
    if (ctx.apply) regenerateCorrectionsIndex(ctx.into);
  };
  if (ctx.apply) await withLock(`corrections-${ctx.into}`, () => withLock(`corrections-${ctx.from}`, run));
  else run();
}

// ─── phase: pending ─────────────────────────────────────────────────────────

interface PendingRaw { file: string; rec: Record<string, unknown> }
function readPendingRows(dir: string): PendingRaw[] {
  const out: PendingRaw[] = [];
  for (const e of readdirSorted(dir)) {
    if (!e.isFile() || !e.name.endsWith(".json") || e.name.startsWith("_")) continue;
    const rec = readJson<Record<string, unknown>>(path.join(dir, e.name));
    if (rec && typeof rec.id === "string") out.push({ file: e.name, rec });
  }
  return out;
}
const pendingIdentity = (r: Record<string, unknown>): string =>
  `${String(r.kind)}\u0000${distillRuleIdentity(String(r.rule ?? ""))}\u0000${String(r.digest ?? "")}`;

/** How the pending rows of both projects pair up (used by the precondition and the phase). */
function pendingPairs(src: string, dst: string): { fromRows: PendingRaw[]; intoRows: PendingRaw[]; merges: number } {
  const fromRows = readPendingRows(src), intoRows = readPendingRows(dst);
  let merges = 0;
  for (const f of fromRows) {
    const i = intoRows.find((x) => x.rec.id === f.rec.id);
    if (i && pendingIdentity(i.rec) === pendingIdentity(f.rec) && distillRuleIdentity(String(f.rec.rule ?? ""))) merges++;
  }
  return { fromRows, intoRows, merges };
}

async function phasePending(ctx: Ctx): Promise<void> {
  const src = path.join(ctx.fromDir, "corrections", "_pending");
  const dst = path.join(ctx.intoDir, "corrections", "_pending");
  if (!isDir(src)) return;
  const run = (): void => {
    const { fromRows: allFrom, intoRows } = pendingPairs(src, dst);
    const fromRows = allFrom.filter((f) => !alreadyDone(ctx, `pending/move/${f.file}`));
    const ids = new Set(intoRows.map((r) => String(r.rec.id)));
    for (const f of fromRows) {
      const abs = path.join(src, f.file);
      const id = String(f.rec.id);
      const twin = intoRows.find((x) => x.rec.id === id);
      if (twin && distillRuleIdentity(String(f.rec.rule ?? "")) && pendingIdentity(twin.rec) === pendingIdentity(f.rec)) {
        const t = path.join(dst, twin.file);
        op(ctx, "merge", abs, t, "same staged rule: earliest first-seen, latest last-seen, seen_count summed");
        mergeWrite(ctx, `pending/${twin.file}`, t, () => {
          const cur = readJson<Record<string, unknown>>(t) ?? twin.rec;
          const earliest = (a: unknown, b: unknown): unknown => (String(a) <= String(b) ? a : b);
          const latest = (a: unknown, b: unknown): unknown => (String(a) >= String(b) ? a : b);
          return JSON.stringify({
            ...cur,
            ts: earliest(cur.ts, f.rec.ts),
            last_seen: latest(cur.last_seen, f.rec.last_seen),
            seen_count: (Number(cur.seen_count) || 1) + (Number(f.rec.seen_count) || 1),
          }, null, 2);
        }, [abs]);
        continue;
      }
      let finalId = id;
      if (twin || ids.has(id) || exists(path.join(dst, `${id}.json`))) {
        let n = 2;
        while (ids.has(`${id}-${n}`) || exists(path.join(dst, `${id}-${n}.json`))) n++;
        finalId = `${id}-${n}`;
        ctx.pendingIdMap[id] = finalId; // a null-prototype dict: an id such as "constructor" is a plain key
      }
      ids.add(finalId);
      const target = path.join(dst, `${finalId}.json`);
      op(ctx, finalId === id ? "move" : "rewrite", abs, target, finalId === id ? "project field rewritten" : `id "${id}" is taken: stored as "${finalId}"`);
      writeMove(ctx, `pending/move/${f.file}`, abs, target, JSON.stringify({ ...f.rec, id: finalId, project: ctx.into }, null, 2));
    }
    for (const e of readdirSorted(src)) {
      const abs = path.join(src, e.name);
      if (e.isFile() && e.name.endsWith(".json") && !e.name.startsWith("_")
        && (fromRows.some((r) => r.file === e.name) || ctx.ledger?.isApplied(`pending/move/${e.name}`))) continue;
      if (e.isFile() && e.name.endsWith(".jsonl")) {
        const mapLines = (): string[] => parseJsonl(abs).map(({ raw, obj }) => (obj && obj.project === ctx.from ? JSON.stringify({ ...obj, project: ctx.into }) : raw));
        const t = path.join(dst, e.name);
        op(ctx, "append", abs, t, `${parseJsonl(abs).length} audit row(s) appended`);
        mergeWrite(ctx, `pending/${e.name}`, t, () => {
          let cur = "";
          try { cur = fs.readFileSync(t, "utf-8"); } catch { /* new */ }
          const lines = mapLines();
          return withTrailingNewline(cur) + (lines.length ? lines.join("\n") + "\n" : "");
        }, [abs]);
        continue;
      }
      if (e.isDirectory()) placeTree(ctx, abs, path.join(dst, e.name), `corrections/_pending/${e.name}`);
      else if (e.isFile()) placeFile(ctx, abs, path.join(dst, e.name), `corrections/_pending/${e.name}`);
    }
  };
  if (ctx.apply) await withLock(`pending-${ctx.into}`, () => withLock(`pending-${ctx.from}`, run));
  else run();
}

// ─── phase: state card ──────────────────────────────────────────────────────

/** A state card's `updated` time, or NaN. A time more than a day ahead of `now` is not trusted (future-dated). */
function cardTime(p: string, now: Date): number {
  try {
    const fm = parseFrontmatter(fs.readFileSync(p, "utf-8"));
    const t = Date.parse(fm?.fields.get("updated") ?? "");
    if (!Number.isFinite(t) || t > now.getTime() + 86_400_000) return NaN;
    return t;
  } catch {
    return NaN;
  }
}

function phaseStateCard(ctx: Ctx): void {
  const src = path.join(ctx.fromDir, "state-card.md");
  const dst = path.join(ctx.intoDir, "state-card.md");
  if (!isFile(src)) return;
  if (!exists(dst) || sameBytes(src, dst)) { placeFile(ctx, src, dst, "state-card.md"); return; }
  let winner: "from" | "into";
  if (ctx.stateCard === "from" || ctx.stateCard === "into") winner = ctx.stateCard;
  else {
    const tf = cardTime(src, ctx.now), ti = cardTime(dst, ctx.now);
    winner = Number.isFinite(tf) && (!Number.isFinite(ti) || tf > ti) ? "from" : "into";
  }
  if (winner === "into") { keepAside(ctx, src, "state-card.md", `state card: "${ctx.into}"'s card kept (${ctx.stateCard})`); return; }
  // from's card wins: into's card goes aside first, then from's card moves in.
  keepAside(ctx, dst, "state-card.into.md", `state card: "${ctx.from}"'s card wins (${ctx.stateCard}); "${ctx.into}"'s old card kept aside`);
  op(ctx, "move", src, dst, "state card");
  moveFile(ctx, src, dst);
}

// ─── phase: digest ──────────────────────────────────────────────────────────

async function phaseDigest(ctx: Ctx): Promise<void> {
  const src = path.join(ctx.fromDir, "digest");
  const dst = path.join(ctx.intoDir, "digest");
  if (!isDir(src)) return;
  const run = (): void => {
    const idxSrc = path.join(src, "index.json"), idxDst = path.join(dst, "index.json");
    const fromIdx = readJson<{ entries?: Array<Record<string, unknown>> }>(idxSrc);
    const intoIdx = exists(idxDst) ? readJson<{ entries?: Array<Record<string, unknown>> }>(idxDst) : { entries: [] };
    if (isFile(idxSrc) && (!fromIdx || !Array.isArray(fromIdx.entries) || !intoIdx || !Array.isArray(intoIdx.entries))) {
      ctx.warnings.push("digest index unreadable: digest files handled by the default rule");
    }
    const idxMergeable = !!(fromIdx && Array.isArray(fromIdx.entries) && intoIdx && Array.isArray(intoIdx.entries));
    const moveEntries: Array<Record<string, unknown>> = [];
    const asideEntries: Array<Record<string, unknown>> = [];
    const handledMd = new Set<string>();
    if (idxMergeable && fromIdx?.entries && intoIdx?.entries) {
      const intoIds = new Set(intoIdx.entries.map((x) => String(x?.id)));
      for (const entry of fromIdx.entries) {
        const id = typeof entry?.id === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(entry.id) ? entry.id : null;
        if (!id) { asideEntries.push(entry); continue; }
        const md = path.join(src, `${id}.md`), mdDst = path.join(dst, `${id}.md`);
        handledMd.add(`${id}.md`);
        if (intoIds.has(id) || (exists(mdDst) && !(isFile(md) && sameBytes(md, mdDst)))) {
          asideEntries.push(entry);
          if (isFile(md)) keepAside(ctx, md, `digest/${id}.md`, "digest id already used in the target");
          continue;
        }
        if (isFile(md)) placeFile(ctx, md, mdDst, `digest/${id}.md`);
        moveEntries.push({ ...entry, project: ctx.into });
      }
      if (isFile(idxSrc)) {
        op(ctx, "merge", idxSrc, idxDst, `${moveEntries.length} digest entr${moveEntries.length === 1 ? "y" : "ies"} added (project rewritten)` +
          (asideEntries.length ? `, ${asideEntries.length} kept aside` : ""));
        if (asideEntries.length) {
          ctx.collisions.push(relOf(ctx, idxSrc) + ` (${asideEntries.length} entr${asideEntries.length === 1 ? "y" : "ies"})`);
          writeMove(ctx, "digest/index.json:kept-aside", null, freeVariant(keepAsidePath(ctx, "digest/index.json")), JSON.stringify({ entries: asideEntries }, null, 2));
        }
        mergeWrite(ctx, "digest/index.json", idxDst, () => {
          const cur = readJson<{ entries?: Array<Record<string, unknown>> }>(idxDst) ?? { entries: [] };
          const have = new Set((cur.entries ?? []).map((x) => String(x?.id)));
          return JSON.stringify({ ...cur, entries: [...(cur.entries ?? []), ...moveEntries.filter((x) => !have.has(String(x.id)))] }, null, 2);
        }, [idxSrc]);
      }
    }
    for (const e of readdirSorted(src)) {
      if (e.name === "index.json" && idxMergeable) continue;
      if (handledMd.has(e.name)) continue;
      const abs = path.join(src, e.name);
      if (e.isDirectory()) placeTree(ctx, abs, path.join(dst, e.name), `digest/${e.name}`);
      else if (e.isFile()) placeFile(ctx, abs, path.join(dst, e.name), `digest/${e.name}`);
    }
  };
  if (ctx.apply) await withLock(`digest-${ctx.into}`, () => withLock(`digest-${ctx.from}`, run));
  else run();
}

// ─── phase: misc ────────────────────────────────────────────────────────────

const HANDLED_TOP = new Set(["journal", "palace", "corrections", "state-card.md", "digest"]);
const DERIVED_TOP: Record<string, string> = {
  "vector-index": "vector index: not moved (kept in the backup); rebuild with `ar embeddings rebuild --project <into>`",
  "index": "lexical search index: rebuilt on the next recall",
};

function phaseMisc(ctx: Ctx): void {
  for (const e of readdirSorted(ctx.fromDir)) {
    if (HANDLED_TOP.has(e.name)) continue;
    const abs = path.join(ctx.fromDir, e.name);
    if (DERIVED_TOP[e.name] && e.isDirectory()) { rebuildOnly(ctx, abs, DERIVED_TOP[e.name].replace("<into>", ctx.into)); continue; }
    if (e.isDirectory()) placeTree(ctx, abs, path.join(ctx.intoDir, e.name), e.name);
    else if (e.isFile()) placeFile(ctx, abs, path.join(ctx.intoDir, e.name), e.name);
    else ctx.warnings.push(`not moved (symlink or special file): ${relOf(ctx, abs)}`);
  }
}

// ─── phase: root files ──────────────────────────────────────────────────────

const RECENCY_FILE = "recent-sessions.jsonl";

function mapCite(c: string, ctx: Ctx): string {
  const corr = /^correction:([^:]+):(.+)$/.exec(c);
  if (corr && corr[1] === ctx.from) return `correction:${ctx.into}:${own(ctx.idMap, corr[2]) ?? corr[2]}`;
  const st = /^state:([^:]+):(.*)$/.exec(c);
  if (st && st[1] === ctx.from) return `state:${ctx.into}:${st[2]}`;
  return c;
}

function habitMentions(h: Habit, from: string): boolean {
  return (typeof h.scope === "object" && h.scope.project === from)
    || h.observations.some((o) => o.project === from)
    || h.cites.some((c) => c.startsWith(`correction:${from}:`) || c.startsWith(`state:${from}:`));
}

function mapHabits(list: Habit[], ctx: Ctx): Habit[] | null {
  if (!list.some((h) => habitMentions(h, ctx.from))) return null;
  const out: Habit[] = [];
  for (const h0 of list) {
    const h: Habit = {
      ...h0,
      scope: typeof h0.scope === "object" && h0.scope.project === ctx.from ? { project: ctx.into } : h0.scope,
      observations: mergeObservations([], h0.observations.map((o) => (o.project === ctx.from ? { ...o, project: ctx.into } : o))),
      cites: mergeCites([], h0.cites.map((c) => mapCite(c, ctx))),
    };
    const twin = out.find((x) => x.key === h.key && JSON.stringify(x.scope) === JSON.stringify(h.scope));
    if (twin) {
      twin.observations = mergeObservations(twin.observations, h.observations);
      twin.cites = mergeCites(twin.cites, h.cites);
      twin.sources = Array.from(new Set([...twin.sources, ...h.sources]));
      if (h.created < twin.created) twin.created = h.created;
      if (h.updated > twin.updated) twin.updated = h.updated;
      continue;
    }
    out.push(h);
  }
  return out;
}

function recencyMentions(root: string, from: string): boolean {
  return parseJsonl(path.join(root, RECENCY_FILE)).some(({ obj }) => obj?.slug === from);
}

/** Rewrite `slug` in recent-sessions.jsonl under its roll lockfile; retried when an append lands mid-rewrite. */
async function rewriteRecency(ctx: Ctx): Promise<boolean> {
  const file = path.join(ctx.root, RECENCY_FILE);
  if (!isFile(file)) return false;
  const lock = file + ".lock";
  let fd: number | null = null;
  for (let i = 0; i < 100 && fd === null; i++) {
    try {
      fd = fs.openSync(lock, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY);
    } catch {
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 5000) fs.unlinkSync(lock); } catch { /* raced */ }
      await sleep(20);
    }
  }
  if (fd === null) throw new Error(`could not take ${RECENCY_FILE}.lock (another process is rolling it); retry the merge`);
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      const before = fs.statSync(file).size;
      const text = fs.readFileSync(file, "utf-8");
      let changed = false;
      const lines = text.split("\n").map((line) => {
        if (!line.trim()) return line;
        try {
          const o = JSON.parse(line);
          if (o && typeof o === "object" && o.slug === ctx.from) { changed = true; return JSON.stringify({ ...o, slug: ctx.into }); }
        } catch { /* keep verbatim */ }
        return line;
      });
      if (!changed) return false;
      const tmp = `${file}.merge-tmp`;
      fs.writeFileSync(tmp, lines.join("\n"), "utf-8");
      if (fs.statSync(file).size !== before) { removeIfExists(tmp); continue; } // an append landed: redo
      renameAtomic(tmp, file);
      return true;
    }
    throw new Error(`${RECENCY_FILE} kept changing during the rewrite; retry the merge`);
  } finally {
    try { fs.closeSync(fd); } catch { /* closed */ }
    removeIfExists(lock);
  }
}

/** Root files (relative) the merge will rewrite, decided from their current content. Always includes the alias table. */
function rootFilesToRewrite(ctx: Ctx): string[] {
  const out = [PROJECT_ALIASES_FILE];
  const lower = ctx.from.toLowerCase();
  try {
    if (readInsightsIndex().insights?.some((i) => (i.projects ?? []).some((p) => String(p).toLowerCase() === lower))) out.push("insights-index.json");
  } catch { /* unreadable: left alone */ }
  try {
    if (readAwarenessState()?.topInsights?.some((i) => i.source_project === ctx.from)) out.push("awareness-state.json", "awareness.md");
  } catch { /* idem */ }
  try {
    const arch = readAwarenessArchive();
    if (Array.isArray(arch) && arch.some((i) => i?.source_project === ctx.from)) out.push("awareness-archive.json");
  } catch { /* idem */ }
  if (recencyMentions(ctx.root, ctx.from)) out.push(RECENCY_FILE);
  try {
    if (readHabits().some((h) => habitMentions(h, ctx.from))) out.push(relOf(ctx, habitsPath()));
  } catch { /* idem */ }
  return out;
}

async function phaseRootFiles(ctx: Ctx, rootFiles: string[]): Promise<void> {
  const abs = (r: string): string => path.join(ctx.root, ...r.split("/"));
  if (rootFiles.includes("insights-index.json")) {
    op(ctx, "rewrite", abs("insights-index.json"), undefined, `insights: projects[] "${ctx.from}" → "${ctx.into}" (deduplicated)`);
    if (ctx.apply) {
      await withLock("insights-index", () => {
        const idx = readInsightsIndex();
        let changed = false;
        for (const i of idx.insights ?? []) {
          if (!Array.isArray(i.projects) || !i.projects.some((p) => String(p).toLowerCase() === ctx.from.toLowerCase())) continue;
          const seen = new Set<string>();
          i.projects = i.projects.map((p) => (String(p).toLowerCase() === ctx.from.toLowerCase() ? ctx.into : p))
            .filter((p) => { const k = String(p).toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
          changed = true;
        }
        if (changed) writeInsightsIndex(idx);
      });
      fault(ctx, "done:insights-index.json");
    }
  }
  if (rootFiles.includes("awareness-state.json")) {
    op(ctx, "rewrite", abs("awareness-state.json"), undefined, `awareness: source_project "${ctx.from}" → "${ctx.into}" (awareness.md re-rendered)`);
    if (ctx.apply) {
      await mutateAwarenessState((cur) => {
        if (!cur || !cur.topInsights?.some((i) => i.source_project === ctx.from)) return { result: false };
        return { state: { ...cur, topInsights: cur.topInsights.map((i) => (i.source_project === ctx.from ? { ...i, source_project: ctx.into } : i)) }, result: true };
      });
      fault(ctx, "done:awareness-state.json");
    }
  }
  if (rootFiles.includes("awareness-archive.json")) {
    op(ctx, "rewrite", abs("awareness-archive.json"), undefined, `awareness archive: source_project "${ctx.from}" → "${ctx.into}"`);
    if (ctx.apply) {
      await mutateAwarenessArchive((a) => (Array.isArray(a) && a.some((i) => i?.source_project === ctx.from)
        ? a.map((i) => (i?.source_project === ctx.from ? { ...i, source_project: ctx.into } : i))
        : null));
    }
  }
  if (rootFiles.includes(RECENCY_FILE)) {
    op(ctx, "rewrite", abs(RECENCY_FILE), undefined, `recency index: slug "${ctx.from}" → "${ctx.into}"`);
    if (ctx.apply) { await rewriteRecency(ctx); fault(ctx, `done:${RECENCY_FILE}`); }
  }
  const habitsRel = relOf(ctx, habitsPath());
  if (rootFiles.includes(habitsRel)) {
    op(ctx, "rewrite", abs(habitsRel), undefined, `habits: scope, observations and cites "${ctx.from}" → "${ctx.into}" (correction cites through the id-map; duplicates merged)`);
    if (ctx.apply) await updateHabits((cur) => mapHabits(cur, ctx));
  }
}

const NOT_REWRITTEN = [
  "telemetry/ (history: events keep the slug they were recorded under)",
  "dreams/ (history)",
  "_unclaimed/_claims.jsonl (claim history)",
  "feedback-log.json (no project field)",
  "association/edges.json (derived from the outcome ledgers; rebuilt by its own job)",
  "hosted activity records (server side, outside the store; the HTTP layer follows the alias)",
  "Supabase rows (cloud copy keyed by project; new writes go to the target)",
];

// ─── phase: rebuilds ────────────────────────────────────────────────────────

async function phaseRebuilds(ctx: Ctx): Promise<void> {
  const j = path.join(ctx.intoDir, "journal"), p = path.join(ctx.intoDir, "palace"), c = path.join(ctx.intoDir, "corrections");
  op(ctx, "rebuild", j, undefined, "journal index.md / index.jsonl / _index.md");
  op(ctx, "rebuild", p, undefined, "palace rooms/_index.md and palace-index.json");
  op(ctx, "rebuild", c, undefined, "corrections/_index.md");
  if (!ctx.apply) return;
  try { updateIndex(ctx.into); } catch (e) { ctx.warnings.push(`journal index rebuild failed: ${String(e)}`); }
  regenerateJournalIndex(ctx.into);
  regenerateRoomsIndex(ctx.into);
  await updatePalaceIndex(ctx.into);
  regenerateCorrectionsIndex(ctx.into);
}

// ─── preconditions + plan ───────────────────────────────────────────────────

function validSlug(s: unknown): s is string {
  return typeof s === "string" && PROJECT_SLUG_RE.test(s) && isValidProjectSlug(s) && !SENTINELS.has(s);
}

function backupRoot(root: string): string {
  return path.join(root, MERGE_BACKUP_DIRNAME);
}

interface MergeLog {
  version: 1;
  merge_id: string;
  from: string;
  into: string;
  from_dir: string;
  into_dir: string;
  state_card: StateCardChoice;
  status: "started" | "failed" | "completed" | "aborted";
  started: string;
  completed?: string;
  completed_at_ms?: number;
  backup_verified?: boolean;
  plan: ProjectMergePlan;
  id_map: Record<string, string>;
  pending_id_map: Record<string, string>;
  root_files: Array<{ rel: string; existed: boolean; pre_hash: string | null; post_hash?: string | null }>;
  alias_repoints: Array<{ source: string; old_to: string }>;
  pre_divergence: string[];
  phases: Array<{ phase: string; status: "done" | "failed"; ops?: number; error?: string; at: string }>;
  leftovers?: string[];
  final_check?: MergeFinalCheck;
  /** relPath → sha256 of every file of both project directories at completion; a strict undo requires exactly this. */
  manifest?: { into: Record<string, string>; from: Record<string, string> | null };
  /** Writes into projects/<into> by something other than the merge while it ran (see ProjectMergeResult). */
  concurrent_writes?: ConcurrentWrite[];
  undone?: { at: string; mode: "strict" | "force"; not_restored: string[]; displaced_to: string };
  /** An undo that stopped part-way: what it had done and how to finish. */
  undo_failures?: Array<{ at: string; mode: "strict" | "force"; error: string; done: string[]; recovery: string }>;
}

function readLog(dir: string): MergeLog | null {
  const log = readJson<MergeLog>(path.join(dir, LOG_FILE));
  return log && log.version === 1 && typeof log.merge_id === "string" && MERGE_ID_RE.test(log.merge_id) ? log : null;
}
function writeLog(dir: string, log: MergeLog): void {
  writeJsonAtomic(path.join(dir, LOG_FILE), log);
}

/** Every merge log in the store, newest first. Only directories whose name is a well-formed merge id are read. */
function allLogs(root: string): Array<{ dir: string; log: MergeLog }> {
  const base = backupRoot(root);
  const out: Array<{ dir: string; log: MergeLog }> = [];
  for (const e of readdirSorted(base)) {
    if (!e.isDirectory() || !MERGE_ID_RE.test(e.name)) continue;
    const dir = path.join(base, e.name);
    const log = readLog(dir);
    if (log && log.merge_id === e.name) out.push({ dir, log });
  }
  return out.sort((a, b) => (a.log.merge_id < b.log.merge_id ? 1 : -1));
}

function refuse(code: string, message: string, instruction: string): never {
  throw new ProjectMergeError(code, message, instruction);
}

interface Analysis {
  from: string;
  into: string;
  mode: ProjectMergePlan["mode"];
  fromDir: string;
  intoDir: string;
  resume?: { dir: string; log: MergeLog };
}

function analyze(input: ProjectMergeInput): Analysis {
  const { from, into } = input;
  if (!validSlug(from)) refuse("invalid_slug", `"${String(from).slice(0, 80)}" is not a valid project slug.`, "pass an existing project slug (lowercase letters, digits, - or _); run `ar projects` to list them.");
  if (!validSlug(into)) refuse("invalid_slug", `"${String(into).slice(0, 80)}" is not a valid project slug.`, "pass an existing project slug (lowercase letters, digits, - or _); run `ar projects` to list them.");
  if (input.stateCard !== undefined && !["newer", "from", "into"].includes(input.stateCard)) {
    refuse("invalid_option", `--state-card must be newer, from or into.`, "pass --state-card newer|from|into.");
  }
  const root = getRoot();
  const aliases = readProjectAliases(root).aliases;
  if (own(aliases, into)) refuse("into_is_alias", `"${into}" is itself an alias of "${resolveProjectAlias(into, root).slug}".`, `merge into "${resolveProjectAlias(into, root).slug}" instead.`);
  if (from === into) refuse("same_project", `"${from}" and "${into}" are the same project.`, "name two different projects.");
  if (!rawProjectDirExists(into)) refuse("into_missing", `Project "${into}" has no directory in this store.`, "merge into an existing project; run `ar projects` to list them.");
  const fromDir = projectSubPathNoAlias(from);
  const intoDir = projectSubPathNoAlias(into);
  if (path.resolve(fromDir) === path.resolve(intoDir)) refuse("same_project", `"${from}" and "${into}" name the same directory.`, "name two different projects.");
  // An interrupted merge resumes only once its backup was verified (before that it changed nothing: the alias is
  // written after the verification); an unverified one is marked aborted by applyProjectMerge and a fresh merge runs.
  const resume = allLogs(root).find((x) => x.log.from === from && x.log.into === into && x.log.backup_verified === true
    && (x.log.status === "started" || x.log.status === "failed") && !x.log.undone);
  const fromExists = rawProjectDirExists(from);
  const alias = own(aliases, from);
  if (alias && alias.to !== into) {
    refuse("from_aliased_elsewhere", `"${from}" was already merged into "${alias.to}".`, `merge "${from}" into "${alias.to}" instead (that sweeps a reappeared directory).`);
  }
  let mode: Analysis["mode"];
  if (resume) mode = "resume";
  else if (fromExists) mode = alias ? "sweep" : "merge";
  else if (alias) mode = "noop";
  else refuse("from_missing", `Project "${from}" has no directory in this store.`, "run `ar projects` to list projects; nothing was changed.");
  return { from, into, mode, fromDir, intoDir, ...(resume ? { resume } : {}) };
}

function newCtx(a: Analysis, apply: boolean, stateCard: StateCardChoice, now: Date, ledger: OpsLedger | null, faultHook?: MergeFaultHook): Ctx {
  return {
    root: getRoot(), from: a.from, into: a.into, fromDir: a.fromDir, intoDir: a.intoDir,
    keepAsideDir: path.join(a.intoDir, MERGED_FROM_DIRNAME, a.from),
    apply, stateCard, now, ledger, fault: faultHook,
    ops: [], collisions: [], warnings: [], blockers: [], idMap: dict(), pendingIdMap: dict(), phase: "journal",
  };
}

async function runPhase(ctx: Ctx, phase: MergePhase, rootFiles: string[]): Promise<void> {
  ctx.phase = phase;
  if (phase !== "root-files" && phase !== "rebuilds" && !isDir(ctx.fromDir)) return;
  switch (phase) {
    case "journal": await phaseJournal(ctx); break;
    case "palace": await phasePalace(ctx); break;
    case "corrections": await phaseCorrections(ctx); break;
    case "pending": await phasePending(ctx); break;
    case "state-card": phaseStateCard(ctx); break;
    case "digest": await phaseDigest(ctx); break;
    case "misc": phaseMisc(ctx); break;
    case "root-files": await phaseRootFiles(ctx, rootFiles); break;
    case "rebuilds": await phaseRebuilds(ctx); break;
  }
  fault(ctx, "end");
}

function toPlan(a: Analysis, ctx: Ctx, rootFiles: string[], repoints: string[]): ProjectMergePlan {
  return {
    from: a.from, into: a.into, mode: a.mode, state_card: ctx.stateCard,
    ops: ctx.ops, collisions: ctx.collisions, warnings: ctx.warnings, blockers: ctx.blockers,
    id_map: ctx.idMap, pending_id_map: ctx.pendingIdMap, alias_repoints: repoints, root_files: rootFiles,
    backup_estimate: a.mode === "noop" ? { bytes: 0, files: 0 } : backupEstimate([a.fromDir, a.intoDir], rootFiles, ctx.root),
    not_rewritten: NOT_REWRITTEN, keep_aside_dir: relOf(ctx, ctx.keepAsideDir),
    ...(a.resume ? { resume_merge_id: a.resume.log.merge_id } : {}),
  };
}

async function buildPlan(a: Analysis, stateCard: StateCardChoice, now: Date): Promise<ProjectMergePlan> {
  const ctx = newCtx(a, false, stateCard, now, null);
  const root = ctx.root;
  const repoints = Object.entries(readProjectAliases(root).aliases).filter(([k, v]) => v.to === a.from && k !== a.into).map(([k]) => k).sort();
  if (a.mode === "noop") return toPlan(a, ctx, [], repoints);
  // Pending overflow: the staging cap is a hard limit (the TTL/cap sweep would evict rows); the owner decides first.
  const pp = pendingPairs(path.join(a.fromDir, "corrections", "_pending"), path.join(a.intoDir, "corrections", "_pending"));
  const total = pp.fromRows.length + pp.intoRows.length - pp.merges;
  if (total > PENDING_CAP) {
    ctx.blockers.push(`staged corrections after the merge would be ${total} (> ${PENDING_CAP}, the pending cap): approve or reject some in "${a.from}" or "${a.into}" first.`);
  }
  const rootFiles = rootFilesToRewrite(ctx);
  ctx.phase = "journal";
  if (isDir(a.fromDir)) for (const phase of MERGE_PHASES) await runPhase(ctx, phase, rootFiles);
  ctx.phase = "journal";
  ctx.ops.unshift({ phase: "alias", kind: "rewrite", path: PROJECT_ALIASES_FILE, detail: `alias "${a.from}" → "${a.into}" written FIRST` +
    (repoints.length ? `; re-pointed to "${a.into}": ${repoints.join(", ")}` : "") });
  return toPlan(a, ctx, rootFiles, repoints);
}

/** Dry-run: the full plan. Reads only — never writes, never takes a lock. Throws ProjectMergeError on a refusal. */
export async function planProjectMerge(input: ProjectMergeInput & { now?: Date }): Promise<ProjectMergePlan> {
  const a = analyze(input);
  return buildPlan(a, input.stateCard ?? "newer", input.now ?? new Date());
}

// ─── backup ─────────────────────────────────────────────────────────────────

function copyTree(src: string, dst: string): void {
  if (!exists(src)) return;
  const st = fs.lstatSync(src);
  if (st.isDirectory()) {
    ensureDir(dst);
    for (const e of readdirSorted(src)) copyTree(path.join(src, e.name), path.join(dst, e.name));
    return;
  }
  if (!st.isFile()) return; // symlinks/specials are never followed
  ensureDir(path.dirname(dst));
  fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
  try { fs.utimesSync(dst, st.atime, st.mtime); } catch { /* bytes are what matter */ }
}

/** Every file of `src` exists in `dst` with the same bytes, and `dst` has nothing more. */
function treesEqual(src: string, dst: string): string[] {
  const problems: string[] = [];
  if (!exists(src)) return exists(dst) ? ["backup has a directory the source does not"] : [];
  const a = walkFiles(src), b = walkFiles(dst);
  const bs = new Set(b);
  for (const f of a) {
    if (!bs.has(f)) { problems.push(`missing in backup: ${f}`); continue; }
    if (!sameBytes(path.join(src, ...f.split("/")), path.join(dst, ...f.split("/")))) problems.push(`differs in backup: ${f}`);
  }
  const as = new Set(a);
  for (const f of b) if (!as.has(f)) problems.push(`extra in backup: ${f}`);
  return problems;
}

/** relPath → sha256 of every regular file under `dir` (null-prototype: any file name is a plain key). */
function treeManifest(dir: string): Dict {
  const m = dict();
  for (const f of walkFiles(dir)) {
    const h = hashFile(path.join(dir, ...f.split("/")));
    if (h !== null) m[f] = h;
  }
  return m;
}

/** Differences between `dir` now and its completion manifest, newest-modified first (mtime only orders the message). */
function manifestDiff(dir: string, manifest: Record<string, unknown>, label: string): string[] {
  const out: Array<{ ms: number; msg: string }> = [];
  const live = new Set(walkFiles(dir));
  const mtime = (f: string): number => { try { return fs.statSync(path.join(dir, ...f.split("/"))).mtimeMs; } catch { return 0; } };
  for (const f of live) {
    const want = own(manifest as Record<string, unknown>, f);
    if (want === undefined) { out.push({ ms: mtime(f), msg: `${label}/${f} was added after the merge` }); continue; }
    if (hashFile(path.join(dir, ...f.split("/"))) !== want) out.push({ ms: mtime(f), msg: `${label}/${f} changed after the merge` });
  }
  for (const f of Object.keys(manifest)) if (!live.has(f)) out.push({ ms: 0, msg: `${label}/${f} was removed after the merge` });
  return out.sort((x, y) => y.ms - x.ms).map((x) => x.msg);
}

/** The files the rebuild phase regenerates, relative to the project directory. */
const REBUILD_OUTPUTS = ["journal/index.md", "journal/index.jsonl", "journal/_index.md", "palace/rooms/_index.md", "palace/palace-index.json", "corrections/_index.md"];
function rebuildOutputs(intoDir: string): Dict {
  const m = dict();
  for (const r of REBUILD_OUTPUTS) {
    const h = hashFile(path.join(intoDir, ...r.split("/")));
    if (h !== null) m[r] = h;
  }
  return m;
}

/**
 * Files in projects/<into> the merge did not produce: written by something else between the backup and now. A file is
 * the merge's own when it is byte-identical to the backup of `into` (untouched), is the output of an APPLIED ledger step
 * with exactly that hash, is a file of `from` moved as is (same path and bytes as in the backup of `from`), or is a
 * rebuild output unchanged since the rebuild. A content merge whose destination already differed from the backup when
 * the merge read it is reported too ("merged"): that earlier write is now combined with `from` and is not in the backup.
 */
function concurrentWrites(ctx: Ctx, bInto: string, bFrom: string, rebuilt: Dict): ConcurrentWrite[] {
  const inInto = (rootRel: string): string | null => {
    const r = path.relative(ctx.intoDir, absOf(ctx, rootRel));
    return r && !r.startsWith("..") && !path.isAbsolute(r) ? r.split(path.sep).join("/") : null;
  };
  const backupInto = isDir(bInto) ? treeManifest(bInto) : dict();
  const backupFrom = isDir(bFrom) ? treeManifest(bFrom) : dict();
  const written = new Map<string, Set<string>>();
  const unchanged = new Map<string, Set<string>>();
  const add = (m: Map<string, Set<string>>, f: string, h: string | null): void => {
    if (h === null) return;
    const s = m.get(f) ?? new Set<string>();
    s.add(h);
    m.set(f, s);
  };
  const intents = ctx.ledger?.appliedIntents() ?? [];
  for (const it of intents) {
    const f = inInto(it.dest);
    if (f === null) continue;
    if (it.tmp === null) add(unchanged, f, it.dest_pre); // nothing written: the content found there was already merged
    else add(written, f, it.hash);
  }
  const label = (f: string): string => `${relOf(ctx, ctx.intoDir)}/${f}`;
  const out: ConcurrentWrite[] = [];
  const seen = new Set<string>();
  for (const f of walkFiles(ctx.intoDir)) {
    const h = hashFile(path.join(ctx.intoDir, ...f.split("/")));
    if (h === null) continue;
    if (own(backupInto, f) === h || own(backupFrom, f) === h || own(rebuilt, f) === h || written.get(f)?.has(h) || unchanged.get(f)?.has(h)) continue;
    out.push({ rel: label(f), hash: h, how: own(backupInto, f) === undefined ? "added" : "changed" });
    seen.add(f);
  }
  for (const it of intents) {
    if (it.kind !== "rename" || it.dest_pre === null) continue;
    const f = inInto(it.dest);
    if (f === null || seen.has(f)) continue;
    if (own(backupInto, f) === it.dest_pre || own(backupFrom, f) === it.dest_pre || written.get(f)?.has(it.dest_pre)) continue;
    out.push({ rel: label(f), hash: hashFile(path.join(ctx.intoDir, ...f.split("/"))), how: "merged" });
    seen.add(f);
  }
  return out;
}

/** Bytes and file count of everything the backup will copy. */
function backupEstimate(dirs: string[], rootFiles: string[], root: string): { bytes: number; files: number } {
  let bytes = 0, files = 0;
  const add = (p: string): void => { try { bytes += fs.statSync(p).size; files += 1; } catch { /* gone */ } };
  for (const d of dirs) if (isDir(d)) for (const f of walkFiles(d)) add(path.join(d, ...f.split("/")));
  for (const r of rootFiles) { const p = path.join(root, ...r.split("/")); if (isFile(p)) add(p); }
  return { bytes, files };
}

// ─── apply ──────────────────────────────────────────────────────────────────

function finalCheck(ctx: Ctx, pre: string[]): MergeFinalCheck {
  const drift: string[] = [];
  try {
    const idx = readPalaceIndex(ctx.into);
    for (const room of listRooms(ctx.into)) {
      const indexed = idx?.rooms?.[room.slug]?.memory_count ?? 0;
      const live = countRoomEntries(ctx.into, room.slug);
      if (Math.abs(indexed - live) > 1) drift.push(`${room.slug}: index=${indexed} disk=${live}`);
    }
  } catch (e) { drift.push(`check failed: ${String(e)}`); }
  let changed: string[] = [];
  let malformed = 0;
  try {
    const d = computeLedgerDivergence(ctx.into);
    malformed = d.malformedRows.length;
    changed = d.entries.filter((e) => e.changed).map((e) => e.id);
  } catch (e) { changed = [`check failed: ${String(e)}`]; }
  const preSet = new Set(pre);
  return {
    index_drift: drift,
    ledger_divergence_new: changed.filter((id) => !preSet.has(id)),
    ledger_divergence_preexisting: changed.filter((id) => preSet.has(id)),
    malformed_outcome_rows: malformed,
  };
}

function preDivergence(a: Analysis): string[] {
  const ids = new Set<string>();
  try { for (const e of computeLedgerDivergence(a.into).entries) if (e.changed) ids.add(e.id); } catch { /* best effort */ }
  // `from` can only be read under its own name before the alias exists.
  if (!hasOwn(readProjectAliases().aliases, a.from)) {
    try { for (const e of computeLedgerDivergence(a.from).entries) if (e.changed) ids.add(`from:${e.id}`); } catch { /* best effort */ }
  }
  return [...ids];
}

/** A ledger path is used only when it is a plain relative path inside one of the two project directories. */
function ledgerPathCheck(root: string, dirs: string[]): (rel: string) => boolean {
  return (rel: string): boolean => {
    if (!rel || rel.length > 4096 || rel.includes("\\") || /^[A-Za-z]:/.test(rel) || path.isAbsolute(rel)) return false;
    if (rel.split("/").some((s) => s === "" || s === "." || s === "..")) return false;
    const abs = path.resolve(root, ...rel.split("/"));
    return dirs.some((d) => {
      const r = path.relative(path.resolve(d), abs);
      return r !== "" && !r.startsWith("..") && !path.isAbsolute(r);
    });
  };
}

/**
 * Apply the merge (see the module header). Refuses with ProjectMergeError (nothing written) on any precondition or
 * blocker. Resumes an interrupted merge of the same pair; sweeps a reappeared directory of an already-merged project.
 */
export async function applyProjectMerge(input: ApplyProjectMergeInput): Promise<ProjectMergeResult> {
  const now = input.now ?? new Date();
  const stateCard = input.stateCard ?? "newer";
  analyze(input); // refuse early, before any lock is taken
  return withLock(MERGE_LOCK, async () => {
    const a = analyze(input);
    const root = getRoot();
    if (a.mode === "noop") {
      const plan = await buildPlan(a, stateCard, now);
      return { status: "nothing-to-do", from: a.from, into: a.into, plan, leftovers: [], from_dir_removed: true };
    }
    let dir: string;
    let log: MergeLog;
    if (a.resume) {
      dir = a.resume.dir;
      log = a.resume.log;
    } else {
      for (const stale of allLogs(root)) {
        if (stale.log.from === a.from && stale.log.into === a.into && stale.log.status === "started" && !stale.log.backup_verified) {
          stale.log.status = "aborted";
          writeLog(stale.dir, stale.log);
        }
      }
      const plan = await buildPlan(a, stateCard, now);
      if (plan.blockers.length) refuse("blocked", `The merge is blocked: ${plan.blockers.join(" ")}`, "resolve each blocker, then run the dry-run again.");
      const mergeId = `${compactUtc(now)}-${crypto.randomBytes(4).toString("hex")}`;
      dir = path.join(backupRoot(root), mergeId);
      ensureDir(backupRoot(root));
      fs.mkdirSync(dir, { recursive: false, mode: 0o700 });
      const rootFilesNow = (): MergeLog["root_files"] => plan.root_files.map((rel) => {
        const p = path.join(root, ...rel.split("/"));
        return { rel, existed: isFile(p), pre_hash: hashFile(p) };
      });
      log = {
        version: 1, merge_id: mergeId, from: a.from, into: a.into,
        from_dir: path.basename(a.fromDir), into_dir: path.basename(a.intoDir), state_card: stateCard,
        status: "started", started: now.toISOString(), plan, id_map: dict(plan.id_map), pending_id_map: dict(plan.pending_id_map),
        root_files: rootFilesNow(), alias_repoints: [], pre_divergence: preDivergence(a), phases: [],
      };
      writeLog(dir, log);
      // Full copy of both project directories and every root file the plan rewrites, verified before anything moves.
      // A live writer can change a file mid-copy: one retry; a second mismatch removes this run's unverified backup.
      const bFrom = path.join(dir, PROJECTS_DIRNAME, log.from_dir), bInto = path.join(dir, PROJECTS_DIRNAME, log.into_dir);
      const copyAndVerify = (attempt: number): string[] => {
        fs.rmSync(path.join(dir, PROJECTS_DIRNAME), { recursive: true, force: true });
        fs.rmSync(path.join(dir, "root"), { recursive: true, force: true });
        if (attempt > 1) { log.root_files = rootFilesNow(); writeLog(dir, log); }
        copyTree(a.fromDir, bFrom);
        copyTree(a.intoDir, bInto);
        for (const rf of log.root_files) if (rf.existed) copyTree(path.join(root, ...rf.rel.split("/")), path.join(dir, "root", ...rf.rel.split("/")));
        input.faultHook?.(`backup:copied:${attempt}`);
        return [
          ...treesEqual(a.fromDir, bFrom),
          ...treesEqual(a.intoDir, bInto),
          ...log.root_files.filter((rf) => rf.existed && hashFile(path.join(dir, "root", ...rf.rel.split("/"))) !== rf.pre_hash).map((rf) => `root file differs: ${rf.rel}`),
        ];
      };
      let problems = copyAndVerify(1);
      if (problems.length) problems = copyAndVerify(2);
      if (problems.length) {
        fs.rmSync(dir, { recursive: true, force: true }); // this run's unverified backup; nothing else was touched
        refuse("backup_mismatch", `The backup does not match the sources after a retry (${problems.length} difference(s): ${problems.slice(0, 3).join("; ")}); nothing was changed.`,
          `something is writing to "${a.from}" or "${a.into}" right now, or the disk is full: check disk space and permissions under ${toDisplayPath(backupRoot(root))}, then run the merge again.`);
      }
      log.backup_verified = true;
      writeLog(dir, log);
    }
    const ctx = newCtx(a, true, log.state_card ?? stateCard, now, new OpsLedger(dir, ledgerPathCheck(root, [a.fromDir, a.intoDir])), input.faultHook);
    ctx.idMap = dict(log.id_map);
    ctx.pendingIdMap = dict(log.pending_id_map);
    const rootFiles = log.root_files.map((r) => r.rel);
    const stamp = (): string => new Date().toISOString();
    const fail = (phase: string, err: unknown): never => {
      log.phases.push({ phase, status: "failed", error: err instanceof Error ? err.message : String(err), at: stamp() });
      log.status = "failed";
      try { writeLog(dir, log); } catch { /* the original error matters more */ }
      throw err;
    };

    // Alias FIRST so new requests land on `into`, then wait until other processes' alias caches expired.
    try {
      await setProjectAlias(a.from, a.into, { mergeId: log.merge_id, internalMerge: true, now });
      const repointed = await repointProjectAliases(a.from, a.into, now);
      for (const s of repointed) if (!log.alias_repoints.some((x) => x.source === s)) log.alias_repoints.push({ source: s, old_to: a.from });
      log.phases.push({ phase: "alias", status: "done", ops: 1 + repointed.length, at: stamp() });
      writeLog(dir, log);
      ctx.fault?.("alias:end");
    } catch (err) { fail("alias", err); }
    await sleep(input.settleMs ?? 2 * PROJECT_ALIAS_CACHE_TTL_MS);

    let rebuilt = dict();
    for (const phase of MERGE_PHASES) {
      const before = ctx.ops.length;
      try {
        await runPhase(ctx, phase, rootFiles);
        if (phase === "rebuilds") rebuilt = rebuildOutputs(a.intoDir);
      } catch (err) {
        log.id_map = dict({ ...log.id_map, ...ctx.idMap });
        log.pending_id_map = dict({ ...log.pending_id_map, ...ctx.pendingIdMap });
        fail(phase, err);
      }
      log.id_map = dict({ ...log.id_map, ...ctx.idMap });
      log.pending_id_map = dict({ ...log.pending_id_map, ...ctx.pendingIdMap });
      log.phases.push({ phase, status: "done", ops: ctx.ops.length - before, at: stamp() });
      writeLog(dir, log);
    }

    let leftovers: string[] = [];
    try {
      // Remove the old directory only when no file is left in it.
      pruneEmptyDirs(a.fromDir);
      leftovers = isDir(a.fromDir) ? walkFiles(a.fromDir).map((f) => `${relOf(ctx, a.fromDir)}/${f}`) : [];
      log.leftovers = leftovers;
      ctx.fault?.("final:check");
      log.final_check = finalCheck(ctx, log.pre_divergence);
      // Writes that landed in `into` while the merge ran (an agent saving through the alias): kept, named, and a
      // strict undo refuses while they exist (it would drop them silently).
      const cw = concurrentWrites(ctx, path.join(dir, PROJECTS_DIRNAME, log.into_dir), path.join(dir, PROJECTS_DIRNAME, log.from_dir), rebuilt);
      log.concurrent_writes = cw;
      for (const c of cw) {
        warnOnce(ctx, `written while the merge ran (${c.how === "merged" ? "combined with the merged content" : c.how}; kept, not in the backup; a strict undo refuses): ${c.rel}`);
      }
      for (const rf of log.root_files) rf.post_hash = hashFile(path.join(root, ...rf.rel.split("/")));
      // What a strict undo compares against: every file of both project directories as the merge left them.
      log.manifest = { into: treeManifest(a.intoDir), from: isDir(a.fromDir) ? treeManifest(a.fromDir) : null };
      log.status = "completed";
      log.completed = stamp();
      log.completed_at_ms = Date.now();
      if (ctx.warnings.length) log.plan = { ...log.plan, warnings: Array.from(new Set([...log.plan.warnings, ...ctx.warnings])) };
      ctx.fault?.("final:write");
      writeLog(dir, log);
    } catch (err) {
      log.status = "failed";
      delete log.completed;
      delete log.completed_at_ms;
      delete log.manifest;
      delete log.concurrent_writes;
      fail("final", err);
    }
    return {
      status: "completed",
      merge_id: log.merge_id,
      from: a.from,
      into: a.into,
      backup_dir: toDisplayPath(dir),
      plan: { ...log.plan, mode: a.mode, warnings: Array.from(new Set([...log.plan.warnings, ...ctx.warnings])), collisions: Array.from(new Set([...log.plan.collisions, ...ctx.collisions])) },
      leftovers,
      from_dir_removed: !isDir(a.fromDir),
      final_check: log.final_check,
      concurrent_writes: log.concurrent_writes ?? [],
    };
  });
}

// ─── list + undo ────────────────────────────────────────────────────────────

/** Every recorded merge, newest first. Read-only. */
export function listProjectMerges(): ProjectMergeSummary[] {
  return allLogs(getRoot()).map(({ log }) => ({
    merge_id: log.merge_id, from: log.from, into: log.into, status: log.undone ? "undone" : log.status,
    started: log.started, ...(log.completed ? { completed: log.completed } : {}), ...(log.undone ? { undone: log.undone.at } : {}),
  }));
}

/** The root files a merge may rewrite (relative to the store root) — the only ones an undo will ever touch. */
function rewritableRootFiles(root: string): Set<string> {
  const habits = path.relative(root, habitsPath()).split(path.sep).join("/");
  return new Set([PROJECT_ALIASES_FILE, "insights-index.json", "awareness-state.json", "awareness.md", "awareness-archive.json", RECENCY_FILE, habits]);
}

/** A project directory name recorded in a merge log: one plain segment that names `slug` (its case-variant or legacy dir). */
function logDirMatches(d: unknown, slug: string): d is string {
  return typeof d === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(d) && d !== PROJECTS_DIRNAME
    && (d === slug || d.toLowerCase() === slug || sanitizeProject(d) === slug);
}

/** Everything an undo takes from merge-log.json, validated before anything moves (a tampered log is refused). */
function validateLogForUndo(log: MergeLog, root: string): string[] {
  const bad: string[] = [];
  if (!validSlug(log.from) || !validSlug(log.into) || log.from === log.into) bad.push("from/into are not two valid project slugs");
  if (!logDirMatches(log.from_dir, log.from)) bad.push(`from_dir ${JSON.stringify(String(log.from_dir).slice(0, 60))} does not name "${log.from}"`);
  if (!logDirMatches(log.into_dir, log.into)) bad.push(`into_dir ${JSON.stringify(String(log.into_dir).slice(0, 60))} does not name "${log.into}"`);
  if (typeof log.from_dir === "string" && log.from_dir === log.into_dir) bad.push("from_dir and into_dir are the same directory");
  const allowed = rewritableRootFiles(root);
  if (!Array.isArray(log.root_files)) bad.push("root_files is not a list");
  else {
    const seen = new Set<string>();
    for (const rf of log.root_files) {
      const rel = rf && typeof rf === "object" ? (rf as { rel?: unknown }).rel : undefined;
      if (typeof rel !== "string" || !allowed.has(rel) || seen.has(rel)) bad.push(`root file ${JSON.stringify(String(rel).slice(0, 60))} is not one this tool rewrites`);
      else seen.add(rel);
    }
  }
  if (!Array.isArray(log.alias_repoints) || log.alias_repoints.some((r) => !r || !validSlug(r.source) || r.old_to !== log.from)) bad.push("alias_repoints is malformed");
  if (log.concurrent_writes !== undefined) {
    const prefix = `${PROJECTS_DIRNAME}/${String(log.into_dir)}/`;
    if (!Array.isArray(log.concurrent_writes) || log.concurrent_writes.some((c) => !c || typeof c.rel !== "string" || c.rel.length > 4096
      || !c.rel.startsWith(prefix) || c.rel.split("/").some((s) => s === "" || s === "." || s === ".."))) bad.push("concurrent_writes is malformed");
  }
  return bad;
}

/** The per-project locks every writer of a project's files takes (see filelock.ts), in a fixed order. */
function projectLocks(slug: string): string[] {
  const s = sanitizeProject(slug);
  return [`journal-day-${s}`, `journal-capture-day-${s}`, `corrections-${slug}`, `pending-${slug}`, `digest-${slug}`,
    `pipeline-${slug}`, `palace-index-${slug}`, `lexical-index-${slug}`, `alignment-${slug}`];
}
async function withLocks<T>(names: string[], fn: () => Promise<T>): Promise<T> {
  if (names.length === 0) return fn();
  return withLock(names[0], () => withLocks(names.slice(1), fn));
}

/**
 * Undo a completed merge. Strict (default): only when nothing changed since — the live projects/<into> (and
 * projects/<from>) hold exactly the files and bytes recorded in the completion manifest, and every rewritten root
 * file still has its post-merge hash — restores both project directories and the root files from the backup
 * byte-for-byte (the alias goes with the alias table). `force`: moves the current projects/<into> (and a reappeared
 * projects/<from>) into the backup folder (never deleted), restores both directories, removes the alias, leaves the
 * root files as they are and lists them. Refused, even with `force`, while a later merge that names either project
 * is still in place or can still resume (undo / finish that one first). A strict undo is also refused while the merge
 * recorded concurrent_writes (files written into `into` while it ran): `force` keeps them aside and lists them.
 */
export async function undoProjectMerge(input: { mergeId: string; force?: boolean; faultHook?: MergeFaultHook }): Promise<UndoProjectMergeResult> {
  const { mergeId } = input;
  if (typeof mergeId !== "string" || !MERGE_ID_RE.test(mergeId)) {
    refuse("invalid_merge_id", `"${String(mergeId).slice(0, 80)}" is not a merge id.`, "run `ar project aliases` to list merge ids; they look like 20261217T101500Z-1a2b3c4d.");
  }
  const root = getRoot();
  const dir = path.join(backupRoot(root), mergeId);
  return withLock(MERGE_LOCK, async () => {
    const log = readLog(dir);
    if (!log || log.merge_id !== mergeId) refuse("merge_not_found", `No merge ${mergeId} in this store.`, "list the merges and pass one of their ids.");
    if (log.undone) refuse("already_undone", `Merge ${mergeId} was already undone (${log.undone.at}).`, "nothing to do.");
    if (log.status !== "completed") {
      refuse("not_completed", `Merge ${mergeId} did not complete (status ${log.status}).`, `re-run \`ar project merge ${log.from} ${log.into} --apply\` to finish it first, then undo.`);
    }
    const bad = validateLogForUndo(log, root);
    if (bad.length) refuse("corrupt_log", `merge-log.json of ${mergeId} is malformed or was edited: ${bad.slice(0, 3).join("; ")}. Nothing was changed.`, `restore by hand from ${toDisplayPath(dir)}.`);
    // A later merge naming either project: completed (still in place), or interrupted after its verified backup (it
    // can resume — and its backup holds the state this undo would replace).
    const startedMs = (l: MergeLog): number => { const t = Date.parse(l.started); return Number.isFinite(t) ? t : 0; };
    const later = allLogs(root).filter((x) => x.log.merge_id !== mergeId && !x.log.undone
      && [x.log.from, x.log.into].some((s) => s === log.from || s === log.into)
      && ((x.log.status === "completed" && (x.log.completed_at_ms ?? 0) >= (log.completed_at_ms ?? 0))
        || ((x.log.status === "failed" || x.log.status === "started") && x.log.backup_verified === true && startedMs(x.log) >= startedMs(log))));
    if (later.length) {
      const ids = later.map((x) => `${x.log.merge_id} (${x.log.from} → ${x.log.into}, ${x.log.status})`).join(", ");
      const first = later[0].log;
      refuse("later_merge", `Merge ${mergeId} cannot be undone while a later merge of the same projects is in place or unfinished: ${ids}.`,
        first.status === "completed"
          ? `undo ${first.merge_id} first (\`ar project merge-undo ${first.merge_id}\`), then undo ${mergeId}. --force does not override this.`
          : `merge ${first.merge_id} did not finish: resume it first (\`ar project merge ${first.from} ${first.into} --apply\`), then undo it (\`ar project merge-undo ${first.merge_id}\`), then undo ${mergeId}. --force does not override this.`);
    }
    const projectsRoot = path.join(root, PROJECTS_DIRNAME);
    const fromDir = path.join(projectsRoot, log.from_dir), intoDir = path.join(projectsRoot, log.into_dir);
    const bFrom = path.join(dir, PROJECTS_DIRNAME, log.from_dir), bInto = path.join(dir, PROJECTS_DIRNAME, log.into_dir);
    const rootFiles = log.root_files;
    const stepFault = (p: string): void => input.faultHook?.(`undo:${p}`);

    return withLocks([...projectLocks(log.into), ...projectLocks(log.from)], async () => {
      const concurrent = log.concurrent_writes ?? [];
      if (concurrent.length && !input.force) {
        const names = concurrent.slice(0, 5).map((c) => c.rel).join(", ") + (concurrent.length > 5 ? `, and ${concurrent.length - 5} more` : "");
        refuse("concurrent_writes", `Merge ${mergeId} cannot be undone exactly: ${concurrent.length} file(s) were written into ${PROJECTS_DIRNAME}/${log.into_dir} while it ran and are not in the backup: ${names}. A strict undo would drop them.`,
          `pass --force to undo anyway: those files are kept — moved with the rest of the live folder into ${toDisplayPath(dir)}/undo-<time>/ and listed under not_restored. Nothing was changed.`);
      }
      const changed: string[] = [];
      for (const rf of rootFiles) {
        if (hashFile(path.join(root, ...rf.rel.split("/"))) !== (rf.post_hash ?? null)) changed.push(`${rf.rel} changed since the merge`);
      }
      const m = log.manifest;
      if (!m || typeof m !== "object" || !m.into || typeof m.into !== "object") {
        changed.push("this merge has no completion manifest, so an exact undo cannot be proven");
      } else {
        changed.push(...manifestDiff(intoDir, m.into, `${PROJECTS_DIRNAME}/${log.into_dir}`));
        if (m.from && typeof m.from === "object") changed.push(...manifestDiff(fromDir, m.from, `${PROJECTS_DIRNAME}/${log.from_dir}`));
        else if (isDir(fromDir) && walkFiles(fromDir).length > 0) changed.push(`${PROJECTS_DIRNAME}/${log.from_dir} exists again`);
      }
      if (changed.length && !input.force) {
        refuse("undo_refused", `Merge ${mergeId} cannot be undone exactly: ${changed.slice(0, 5).join("; ")}${changed.length > 5 ? `; and ${changed.length - 5} more` : ""}.`,
          `the backup is at ${toDisplayPath(dir)}. Pass --force to restore both project folders anyway (current files are moved into the backup folder, never deleted; root files stay as they are).`);
      }
      const mode: "strict" | "force" = changed.length || concurrent.length ? "force" : "strict";
      const displaced = path.join(dir, `undo-${compactUtc(new Date())}-${crypto.randomBytes(2).toString("hex")}`);
      const restored: string[] = [];
      const notRestored: string[] = [];
      const done: string[] = [];
      const displace = (src: string, rel: string): void => {
        if (!exists(src)) return;
        const t = path.join(displaced, ...rel.split("/"));
        ensureDir(path.dirname(t));
        fs.renameSync(src, t);
      };
      try {
        displace(intoDir, `${PROJECTS_DIRNAME}/${log.into_dir}`);
        done.push(`moved the live ${PROJECTS_DIRNAME}/${log.into_dir} aside`);
        stepFault("displaced-into");
        displace(fromDir, `${PROJECTS_DIRNAME}/${log.from_dir}`);
        done.push(`moved the live ${PROJECTS_DIRNAME}/${log.from_dir} aside`);
        copyTree(bInto, intoDir);
        restored.push(`${PROJECTS_DIRNAME}/${log.into_dir}`);
        done.push(`restored ${PROJECTS_DIRNAME}/${log.into_dir}`);
        stepFault("restored-into");
        if (exists(bFrom)) { copyTree(bFrom, fromDir); restored.push(`${PROJECTS_DIRNAME}/${log.from_dir}`); done.push(`restored ${PROJECTS_DIRNAME}/${log.from_dir}`); }

        if (mode === "strict") {
          for (const rf of rootFiles) {
            const live = path.join(root, ...rf.rel.split("/"));
            displace(live, `root/${rf.rel}`);
            if (rf.existed) copyTree(path.join(dir, "root", ...rf.rel.split("/")), live);
            restored.push(rf.rel);
            done.push(`restored ${rf.rel}`);
          }
        } else {
          await removeProjectAlias(log.from);
          await restoreProjectAliasTargets(log.alias_repoints.map((r) => ({ source: r.source, to: r.old_to })));
          done.push("removed the alias");
          for (const rf of rootFiles) if (rf.rel !== PROJECT_ALIASES_FILE) notRestored.push(`${rf.rel} (left as it is; the pre-merge copy is in the backup)`);
          notRestored.push(...changed.map((c) => `changed after the merge: ${c} (the current version is under ${toDisplayPath(displaced)})`));
          notRestored.push(...concurrent.map((c) => `written while the merge ran: ${c.rel} (kept: now at ${toDisplayPath(path.join(displaced, ...c.rel.split("/")))})`));
        }
        resetProjectAliasCache(root);
        stepFault("end");
        log.undone = { at: new Date().toISOString(), mode, not_restored: notRestored, displaced_to: toDisplayPath(displaced) };
        writeLog(dir, log);
      } catch (err) {
        resetProjectAliasCache(root);
        (log.undo_failures ??= []).push({
          at: new Date().toISOString(), mode, error: err instanceof Error ? err.message : String(err), done,
          recovery: `the undo stopped part-way: the files that were live are under ${toDisplayPath(displaced)}, the pre-merge copies under ` +
            `${toDisplayPath(path.join(dir, PROJECTS_DIRNAME))}. Run \`ar project merge-undo ${mergeId} --force\` to finish it (the current folders are moved aside again, never deleted).`,
        });
        try { writeLog(dir, log); } catch { /* the original error matters more */ }
        throw err;
      }
      return { merge_id: mergeId, mode, restored, not_restored: notRestored, displaced_to: toDisplayPath(displaced) };
    });
  });
}

// ─── manual aliases (no merge) ──────────────────────────────────────────────

export interface ProjectAliasChange {
  name: string;
  /** The project the alias points at (the end of the target's own alias chain). */
  target: string;
  status: "created" | "unchanged" | "removed";
  /** unalias of a merge-created alias (with --force): the merge that created it. */
  merge_id?: string | null;
}

const ALIAS_SLUG_HINT = "pass project slugs (lowercase letters, digits, - or _); `ar projects` lists projects, `ar project aliases` lists aliases.";

/**
 * Point an extra name at an existing project without merging anything (`ar project alias <name> <target>`).
 * Both slugs are validated before any path is built. The target is stored as the END of its own alias chain.
 * Refuses: invalid slug / sentinel / reserved word, name == target (or a cycle), a target with no project directory,
 * a name that IS a project directory ("use project merge"), and a name already aliased elsewhere. Re-adding the same
 * alias is a no-op ("unchanged").
 */
export async function createProjectAlias(input: { name: string; target: string; now?: Date }): Promise<ProjectAliasChange> {
  const { name, target } = input;
  for (const s of [name, target]) {
    if (!validSlug(s) || !isAliasableSlug(s)) refuse("invalid_slug", `"${String(s).slice(0, 80)}" is not a valid project slug for an alias.`, ALIAS_SLUG_HINT);
  }
  return withLock(MERGE_LOCK, async () => {
    const root = getRoot();
    resetProjectAliasCache(root);
    const end = resolveProjectAlias(target, root).slug;
    if (end === name) refuse("alias_cycle", `"${name}" → "${target}" would point "${name}" at itself.`, "pick a different name or target.");
    if (!rawProjectDirExists(end)) refuse("target_missing", `Project "${end}" has no directory in this store.`, `alias to an existing project; ${ALIAS_SLUG_HINT}`);
    if (rawProjectDirExists(name)) {
      refuse("name_is_project", `"${name}" is a project (it has a directory); an alias would hide it.`,
        `that name is a project; use \`ar project merge ${name} ${end}\` to fold it into "${end}" instead.`);
    }
    const existing = own(readProjectAliases(root).aliases, name);
    if (existing) {
      if (existing.to === end || resolveProjectAlias(existing.to, root).slug === end) return { name, target: end, status: "unchanged" };
      refuse("alias_exists", `"${name}" is already an alias of "${existing.to}".`,
        `run \`ar project unalias ${name}\` first${existing.merge_id !== null ? ` (it was created by a merge${MERGE_ID_RE.test(existing.merge_id) ? ` (${existing.merge_id})` : ""}: add --force)` : ""}, then add the new alias.`);
    }
    try {
      await setProjectAlias(name, end, { mergeId: null, now: input.now });
    } catch (err) {
      refuse("invalid_alias", (err instanceof Error ? err.message : String(err)).replace(/ agent_instruction: [\s\S]*$/, ""), "pick a different name or target; `ar project aliases` shows the table.");
    }
    resetProjectAliasCache(root);
    return { name, target: end, status: "created" };
  });
}

/**
 * Remove an alias (`ar project unalias <name>`). An alias left by a merge is refused unless `force`: removing it lets
 * the old name become a separate project again (the split comes back); `project merge-undo <id>` is the real undo.
 */
export async function removeManualProjectAlias(input: { name: string; force?: boolean }): Promise<ProjectAliasChange> {
  const { name } = input;
  if (!validSlug(name) || !isAliasableSlug(name)) refuse("invalid_slug", `"${String(name).slice(0, 80)}" is not a valid project slug.`, ALIAS_SLUG_HINT);
  return withLock(MERGE_LOCK, async () => {
    const root = getRoot();
    const entry = own(readProjectAliases(root).aliases, name);
    if (!entry) refuse("not_an_alias", `"${name}" is not an alias.`, "`ar project aliases` lists the aliases.");
    // Only merge_id null is a manual alias; any other value (even one that is not a valid id) means a merge made it.
    if (entry.merge_id !== null && !input.force) {
      const valid = MERGE_ID_RE.test(entry.merge_id);
      refuse("merge_alias", `"${name}" → "${entry.to}" was created by ${valid ? `merge ${entry.merge_id}` : "a merge (its merge id in project-aliases.json is not valid)"}. ` +
        `Removing it lets "${name}" become a separate project again: the split comes back.`,
        `${valid ? `to reverse the merge run \`ar project merge-undo ${entry.merge_id}\`` : "`ar project aliases` lists the merges; to reverse one run `ar project merge-undo <id>`"}; to drop only the alias anyway, pass --force.`);
    }
    await removeProjectAlias(name);
    resetProjectAliasCache(root);
    return { name, target: entry.to, status: "removed", merge_id: entry.merge_id };
  });
}

// ─── rendering ──────────────────────────────────────────────────────────────

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

/** Human-readable plan (both CLIs). */
export function formatProjectMergePlan(plan: ProjectMergePlan): string {
  const lines: string[] = [];
  lines.push(`project merge: ${plan.from} → ${plan.into}   (mode: ${plan.mode}${plan.resume_merge_id ? `, resuming ${plan.resume_merge_id}` : ""}, state card: ${plan.state_card})`);
  if (plan.mode === "noop") {
    lines.push(`  nothing to do: "${plan.from}" is already an alias of "${plan.into}" and has no directory.`);
    return lines.join("\n");
  }
  const counts = new Map<string, number>();
  for (const o of plan.ops) counts.set(o.kind, (counts.get(o.kind) ?? 0) + 1);
  lines.push(`  ${plan.ops.length} operation(s): ${[...counts].map(([k, n]) => `${k} ${n}`).join(", ")}`);
  if (plan.blockers.length) {
    lines.push("", "BLOCKED — the merge is refused until these are resolved:");
    for (const b of plan.blockers) lines.push(`  - ${b}`);
  }
  let phase = "";
  for (const o of plan.ops) {
    if (o.phase !== phase) { phase = o.phase; lines.push("", `[${phase}]`); }
    lines.push(`  ${o.kind.padEnd(10)} ${o.path}${o.to ? ` → ${o.to}` : ""}${o.detail ? `   (${o.detail})` : ""}`);
  }
  const ids = Object.entries(plan.id_map).filter(([a, b]) => a !== b);
  if (ids.length) {
    lines.push("", "correction id map (changed ids only):");
    for (const [a, b] of ids) lines.push(`  ${a} → ${b}`);
  }
  const pids = Object.entries(plan.pending_id_map);
  if (pids.length) {
    lines.push("", "staged (pending) id map:");
    for (const [a, b] of pids) lines.push(`  ${a} → ${b}`);
  }
  if (plan.collisions.length) {
    lines.push("", `collisions — kept aside under ${plan.keep_aside_dir}/ for you to review:`);
    for (const c of plan.collisions) lines.push(`  - ${c}`);
  }
  if (plan.warnings.length) {
    lines.push("", "warnings:");
    for (const w of plan.warnings) lines.push(`  - ${w}`);
  }
  lines.push("", `root files rewritten (backed up first): ${plan.root_files.join(", ")}`);
  if (plan.backup_estimate) {
    lines.push(`backup: about ${formatBytes(plan.backup_estimate.bytes)} in ${plan.backup_estimate.files} file(s), copied to ${MERGE_BACKUP_DIRNAME}/<merge-id>/ before anything changes;` +
      " it is never deleted automatically and counts toward the store's storage quota.");
  }
  lines.push("not rewritten:");
  for (const n of plan.not_rewritten) lines.push(`  - ${n}`);
  return lines.join("\n");
}
