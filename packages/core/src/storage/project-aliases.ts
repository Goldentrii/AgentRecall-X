/**
 * Project slug aliases: `<root>/project-aliases.json`.
 *
 *   { "version": 1, "aliases": { "<from>": { "to": "<slug>", "created": "<ISO>", "merge_id": "<id>" | null } } }
 *
 * An alias is created by the owner, normally by `ar project merge <from> <into> --apply` (tools-logic/project-merge.ts):
 * after a merge the old name keeps working and lands in the new project. It is the ONE explicit exception to "a
 * project name is never mapped to another" (storage/project.ts canonicalTenantSlug).
 *
 * Applied at three layers, all read-only:
 *   - slug level: resolveProject / routeTenantProject (storage/project.ts), so locks, recency entries and returned
 *     `project` values use the target slug;
 *   - directory level: resolveProjectDirName (storage/paths.ts), defence in depth for call sites that build a path
 *     from a raw slug (deferred bookkeeping queued under the old name, legacy bypasses);
 *   - hosted HTTP layer (mcp-server serve.ts), before the activity record uses the project.
 *
 * SECURITY: the file can arrive through a hosted tenant import, so it is treated as attacker-controlled. Every key and
 * every `to` must pass the one slug grammar (PROJECT_SLUG_RE, imported, never copied) AND isValidProjectSlug; anything
 * else is dropped on read. A missing or corrupt file means "no aliases" and never throws. Reads never write.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getRoot } from "../types.js";
import { PROJECT_SLUG_RE, normalizeProjectSlug } from "./sanitize.js";
import { isValidProjectSlug } from "./project.js";
import { rawProjectDirExists, isUnclaimedProject, isUserScopeProject } from "./paths.js";
import { withLock } from "./filelock.js";
import { writeJsonAtomic, decodeTextFile } from "./fs-utils.js";

/** File name of the alias table at the store root. */
export const PROJECT_ALIASES_FILE = "project-aliases.json";
/** Lock guarding every write of the alias table. */
export const PROJECT_ALIASES_LOCK = "project-aliases";
/**
 * How long one process trusts its cached copy of the alias table before it looks at the file again (stat of
 * mtime + size). Kept at or below 1 s so a long-running server picks up a new alias quickly; project-merge waits
 * twice this after writing an alias before it moves anything.
 */
export const PROJECT_ALIAS_CACHE_TTL_MS = 1000;
/** Longest alias chain followed (a → b → c ...). A longer chain or a cycle resolves to the input unchanged. */
export const PROJECT_ALIAS_MAX_DEPTH = 8;
/** Largest alias file read; a bigger one is treated as corrupt (no aliases). */
const MAX_FILE_BYTES = 1024 * 1024;
const MERGE_ID_RE = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;
/** merge_id of an alias whose recorded merge id is not a valid one (hand-edited file): still a merge-created alias. */
export const UNKNOWN_MERGE_ID = "unknown";

export interface ProjectAliasEntry {
  to: string;
  created: string;
  merge_id: string | null;
}

export interface ProjectAliasFile {
  version: 1;
  aliases: Record<string, ProjectAliasEntry>;
}

export interface ProjectAliasResolution {
  /** The slug to use: the alias target, or the input unchanged. */
  slug: string;
  /** Set when an alias was followed: the alias source that matched the input. */
  via?: string;
}

/** A slug an alias may name: the one grammar plus the explicit-slug rules (deny-list, sentinels, UUIDs, ...). */
export function isAliasableSlug(s: unknown): s is string {
  return typeof s === "string" && PROJECT_SLUG_RE.test(s) && isValidProjectSlug(s)
    && !isUnclaimedProject(s) && !isUserScopeProject(s);
}

function aliasFilePath(root: string): string {
  return path.join(root, PROJECT_ALIASES_FILE);
}

/** Parse + validate raw file text. Invalid entries are dropped; anything unparsable is "no aliases". Never throws. */
function parseAliasText(text: string): ProjectAliasFile {
  // Every lookup of this table goes through hasOwnProperty, so a source named like an Object.prototype member
  // ("constructor") is a plain key. "__proto__" cannot be a key: the slug grammar requires a leading letter or digit.
  const out: ProjectAliasFile = { version: 1, aliases: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return out;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
  const table = (parsed as Record<string, unknown>).aliases;
  if (!table || typeof table !== "object" || Array.isArray(table)) return out;
  for (const [from, raw] of Object.entries(table as Record<string, unknown>)) {
    if (!isAliasableSlug(from)) continue;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const r = raw as Record<string, unknown>;
    if (!isAliasableSlug(r.to) || r.to === from) continue;
    const created = typeof r.created === "string" && r.created.length <= 40 && Number.isFinite(Date.parse(r.created)) ? r.created : "";
    // Only an explicit null (or no field) is a manual alias. Anything else — even a malformed id from a hand-edited
    // file — was left by a merge: it keeps needing --force to remove, and the bad value itself is never passed on.
    const mergeId = r.merge_id === null || r.merge_id === undefined ? null
      : typeof r.merge_id === "string" && MERGE_ID_RE.test(r.merge_id) ? r.merge_id : UNKNOWN_MERGE_ID;
    out.aliases[from] = { to: r.to, created, merge_id: mergeId };
  }
  return out;
}

/** Read the alias table at `root` (default: the current store) straight from disk, validated. Never throws, never writes. */
export function readProjectAliases(root: string = getRoot()): ProjectAliasFile {
  const p = aliasFilePath(root);
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return { version: 1, aliases: {} };
    return parseAliasText(decodeTextFile(fs.readFileSync(p)));
  } catch {
    return { version: 1, aliases: {} };
  }
}

interface CacheEntry {
  checkedAt: number;
  mtimeMs: number;
  size: number;
  aliases: Map<string, ProjectAliasEntry>;
}
/** Bounded: one entry per store root seen by this process (hosted: one per tenant); the oldest is evicted past the cap. */
export const PROJECT_ALIAS_CACHE_MAX = 256;
const cache = new Map<string, CacheEntry>();
const EMPTY: Map<string, ProjectAliasEntry> = new Map();
const WARNED_MAX = 1024;
const warned = new Set<string>();

function cacheSet(root: string, e: CacheEntry): void {
  cache.delete(root); // re-insert = most recent
  cache.set(root, e);
  while (cache.size > PROJECT_ALIAS_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** Test seam: current number of cached alias tables. */
export function projectAliasCacheSize(): number {
  return cache.size;
}

/** Forget every cached alias table (tests; and after this process writes the file). */
export function resetProjectAliasCache(root?: string): void {
  if (root === undefined) cache.clear();
  else cache.delete(path.resolve(root));
}

function load(rootIn: string): Map<string, ProjectAliasEntry> {
  const root = path.resolve(rootIn);
  const now = Date.now();
  const c = cache.get(root);
  if (c && now - c.checkedAt < PROJECT_ALIAS_CACHE_TTL_MS && now >= c.checkedAt) return c.aliases;
  let st: fs.Stats | null = null;
  try {
    st = fs.statSync(aliasFilePath(root));
  } catch {
    st = null;
  }
  if (!st || !st.isFile()) {
    cacheSet(root, { checkedAt: now, mtimeMs: -1, size: -1, aliases: EMPTY });
    return EMPTY;
  }
  if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) {
    c.checkedAt = now;
    return c.aliases;
  }
  const file = readProjectAliases(root);
  const aliases = new Map(Object.entries(file.aliases));
  cacheSet(root, { checkedAt: now, mtimeMs: st.mtimeMs, size: st.size, aliases });
  return aliases;
}

function warnOnce(root: string, key: string, msg: string): void {
  const k = `${root}\0${key}`;
  if (warned.has(k)) return;
  if (warned.size >= WARNED_MAX) warned.clear();
  warned.add(k);
  try {
    process.stderr.write(`[agent-recall] WARNING: ${msg}\n`);
  } catch {
    /* a diagnostic must never break resolution */
  }
}

/** The alias-table key a caller-supplied name matches, if any: exact, then lowercase, then its normalized slug. */
function matchKey(aliases: Map<string, ProjectAliasEntry>, slug: string): string | undefined {
  if (typeof slug !== "string" || slug.length === 0 || slug.length > 200) return undefined;
  if (aliases.has(slug)) return slug;
  const lower = slug.toLowerCase();
  if (aliases.has(lower)) return lower;
  const norm = normalizeProjectSlug(slug);
  if (aliases.has(norm)) return norm;
  return undefined;
}

/** Follow `key` through `aliases`; null on a cycle or a chain longer than PROJECT_ALIAS_MAX_DEPTH. */
function follow(aliases: Map<string, ProjectAliasEntry>, key: string): string | null {
  let cur = key;
  const seen = new Set<string>([cur]);
  for (let hop = 0; hop < PROJECT_ALIAS_MAX_DEPTH; hop++) {
    const next = aliases.get(cur)?.to;
    if (next === undefined) return cur;
    if (seen.has(next)) return null;
    seen.add(next);
    cur = next;
  }
  return aliases.has(cur) ? null : cur;
}

/**
 * Resolve `slug` through the alias table of `root` (default: the current store; pass the tenant root explicitly
 * outside a tenant scope, as the hosted HTTP layer does). Returns the input unchanged when no alias matches; on a
 * cycle or an over-deep chain returns the input unchanged and warns once on stderr. Read-only, never throws.
 */
export function resolveProjectAlias(slug: string, root?: string): ProjectAliasResolution {
  try {
    const r = root ?? getRoot();
    const aliases = load(r);
    if (aliases.size === 0) return { slug };
    const key = matchKey(aliases, slug);
    if (key === undefined) return { slug };
    const target = follow(aliases, key);
    if (target === null) {
      warnOnce(path.resolve(r), key, `project alias chain for "${key}" is a cycle or longer than ${PROJECT_ALIAS_MAX_DEPTH} hops; ` +
        `ignoring it. Fix ${PROJECT_ALIASES_FILE} (run \`ar project aliases\`).`);
      return { slug };
    }
    return { slug: target, via: key };
  } catch {
    return { slug };
  }
}

/** Every alias source whose chain ends at `target` (direct or transitive), from the cached table. */
export function aliasSourcesOf(target: string, root?: string): string[] {
  const aliases = load(root ?? getRoot());
  const out: string[] = [];
  for (const k of aliases.keys()) if (follow(aliases, k) === target) out.push(k);
  return out.sort();
}

export interface SetProjectAliasMeta {
  mergeId?: string | null;
  now?: Date;
  /** project-merge only: the alias is written while the source directory still exists (it is being emptied). */
  internalMerge?: boolean;
}

function refuse(msg: string): never {
  throw new Error(`${msg} agent_instruction: run \`ar project aliases\` to see the alias table; fix the arguments and retry.`);
}

/** Read-modify-write of the alias table under PROJECT_ALIASES_LOCK. `fn` returns false to write nothing. */
async function updateAliases(fn: (aliases: Record<string, ProjectAliasEntry>) => boolean): Promise<void> {
  const root = getRoot();
  await withLock(PROJECT_ALIASES_LOCK, () => {
    const file = readProjectAliases(root);
    if (!fn(file.aliases)) return;
    const sorted = Object.create(null) as Record<string, ProjectAliasEntry>;
    for (const k of Object.keys(file.aliases).sort()) sorted[k] = file.aliases[k];
    writeJsonAtomic(aliasFilePath(root), { version: 1, aliases: sorted });
  });
  resetProjectAliasCache(root);
}

/**
 * Create (or re-point) the alias `from` → `to`. Refuses: invalid slugs, sentinels, "auto", a self-alias, a cycle, a
 * `to` with no project directory, and a `from` whose directory still exists (unless `internalMerge`, used only by
 * project-merge while it empties that directory).
 */
export async function setProjectAlias(from: string, to: string, meta: SetProjectAliasMeta = {}): Promise<void> {
  if (!isAliasableSlug(from)) refuse(`Refusing alias: "${String(from).slice(0, 80)}" is not a valid project slug.`);
  if (!isAliasableSlug(to)) refuse(`Refusing alias: "${String(to).slice(0, 80)}" is not a valid project slug.`);
  if (from === to) refuse(`Refusing alias: "${from}" cannot be an alias of itself.`);
  if (meta.mergeId != null && !MERGE_ID_RE.test(meta.mergeId)) refuse("Refusing alias: malformed merge id.");
  if (!rawProjectDirExists(to)) refuse(`Refusing alias: project "${to}" has no directory in this store.`);
  if (!meta.internalMerge && rawProjectDirExists(from)) {
    refuse(`Refusing alias: project "${from}" still has a directory; merge it with \`ar project merge ${from} ${to}\` instead.`);
  }
  let problem: string | null = null;
  await updateAliases((aliases) => {
    const next = { ...aliases, [from]: { to, created: (meta.now ?? new Date()).toISOString(), merge_id: meta.mergeId ?? null } };
    if (follow(new Map(Object.entries(next)), from) === null) {
      problem = `Refusing alias: "${from}" → "${to}" would create a cycle (or a chain longer than ${PROJECT_ALIAS_MAX_DEPTH}).`;
      return false;
    }
    const existing = Object.prototype.hasOwnProperty.call(aliases, from) ? aliases[from] : undefined;
    if (existing && existing.to === to) return false; // already there: idempotent, nothing to write
    aliases[from] = next[from];
    return true;
  });
  if (problem) refuse(problem);
}

/** Remove the alias whose source is `from`. Returns whether one was removed. */
export async function removeProjectAlias(from: string): Promise<boolean> {
  if (!isAliasableSlug(from)) refuse(`Refusing: "${String(from).slice(0, 80)}" is not a valid project slug.`);
  let removed = false;
  await updateAliases((aliases) => {
    if (!Object.prototype.hasOwnProperty.call(aliases, from)) return false;
    delete aliases[from];
    removed = true;
    return true;
  });
  return removed;
}

/**
 * project-merge only: point every alias whose direct target is `oldTarget` at `newTarget` instead (X → from becomes
 * X → into). Returns the sources re-pointed. An entry whose re-point would be a self-alias is left alone.
 */
export async function repointProjectAliases(oldTarget: string, newTarget: string, now: Date = new Date()): Promise<string[]> {
  if (!isAliasableSlug(oldTarget) || !isAliasableSlug(newTarget)) refuse("Refusing to re-point aliases: invalid slug.");
  const moved: string[] = [];
  await updateAliases((aliases) => {
    for (const [k, v] of Object.entries(aliases)) {
      if (v.to !== oldTarget || k === newTarget) continue;
      aliases[k] = { ...v, to: newTarget, created: v.created || now.toISOString() };
      moved.push(k);
    }
    return moved.length > 0;
  });
  return moved.sort();
}

/** project-merge undo only: set `from` → `to` for each pair, without the directory checks. */
export async function restoreProjectAliasTargets(pairs: Array<{ source: string; to: string }>): Promise<void> {
  const valid = pairs.filter((p) => isAliasableSlug(p.source) && isAliasableSlug(p.to) && p.source !== p.to);
  if (valid.length === 0) return;
  await updateAliases((aliases) => {
    let changed = false;
    for (const p of valid) {
      const cur = Object.prototype.hasOwnProperty.call(aliases, p.source) ? aliases[p.source] : undefined;
      if (!cur || cur.to === p.to) continue;
      aliases[p.source] = { ...cur, to: p.to };
      changed = true;
    }
    return changed;
  });
}
