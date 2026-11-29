/**
 * session_usage_report — token, cache and request-rate figures for ONE Claude Code session and all its sub-agents,
 * computed from the session's own transcript files. Port of the reference usage_report.py.
 *
 * Reads `<dir>/<session>.jsonl` (role "orchestrator") and `<dir>/<session>/subagents/**\/*.jsonl` (role "sub-agent",
 * `journal.jsonl` skipped). Keeps assistant messages with a `usage` object, de-duplicates by
 * `message.id || requestId || uuid` (LAST occurrence wins), drops model `<synthetic>`.
 *
 * LOCAL ONLY. It reads files the caller names, so: every string that reaches `path`/`fs` is validated first; the
 * transcript directory is checked LEXICALLY against the allowed root before any fs call on the caller's path
 * (so a path outside the root is rejected without touching the disk, existing or not), then again after realpath
 * (symlink/junction escapes); symlinks are never followed; transcript bytes are untrusted (model names are
 * sanitized because they end up in a journal). It never touches the memory store.
 *
 * Rates are OBSERVED from transcript timestamps (per-UTC-minute buckets); they are not provider rate-limit counters.
 *
 * INTENTIONAL DIFFERENCES from the Python reference (usage_report.py):
 *   1. A response with no message.id, requestId or uuid is counted individually (the script collapses all of them
 *      into one entry keyed by None).
 *   2. There is no since/until filter: the whole session is always reported.
 * Also: timestamps must be strict ISO-8601 (anything else counts as "no timestamp"), and the walk is capped
 * (depth 8, 5000 files); a cut is reported as `skipped.truncated`.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// ── Public types ────────────────────────────────────────────────────────────────

export interface UsageTokens {
  requests: number;
  input: number;
  cache_write: number;
  cache_read: number;
  output: number;
  total: number;
}

export interface RateStat {
  peak: number;
  average: number;
}

export interface RateBlock {
  requests_per_min: RateStat;
  /** Uncached input + cache write. */
  input_tokens_per_min: RateStat;
  cache_read_tokens_per_min: RateStat;
  output_tokens_per_min: RateStat;
}

export type UsageRole = "orchestrator" | "sub-agent";

export interface UsageCache {
  prompt_tokens: number;
  cache_read_share: number;
  cache_write_share: number;
  uncached_share: number;
}

export interface SessionUsageReport {
  success: true;
  session_id: string;
  totals: UsageTokens;
  by_model: Array<{ model: string } & UsageTokens>;
  by_role_model: Array<{ role: UsageRole; model: string } & UsageTokens>;
  cache: UsageCache;
  rates: null | {
    window_start: string;
    window_end: string;
    window_minutes: number;
    active_minutes: number;
    overall: RateBlock;
    per_model: Array<{ model: string } & RateBlock>;
  };
  files_read: number;
  responses_counted: number;
  skipped: {
    malformed_lines: number;
    /** Lines longer than the per-line cap, discarded unread. */
    oversized_lines: number;
    synthetic: number;
    no_timestamp: number;
    missing_files: number;
    /** Distinct models beyond the top 49 that were folded into one "other" row (0 when none). */
    models_folded: number;
    /** True when the file-count or depth cap cut the sub-agent walk: the figures are partial. */
    truncated: boolean;
  };
  table: string;
}

/** Peak-only view of one model's rates, as kept in the compact object. */
export interface ModelRatePeaks {
  model: string;
  requests_per_min: number;
  input_tokens_per_min: number;
  output_tokens_per_min: number;
}

/** The small object `session_end` accepts as `usage`: no table, no paths. */
export interface SessionUsageCompact {
  session_id?: string;
  /** Present (true) only when the figures are partial because a file/depth cap cut the walk. */
  truncated?: boolean;
  totals: UsageTokens;
  by_model: Array<{ model: string } & UsageTokens>;
  by_role_model: Array<{ role: UsageRole; model: string } & UsageTokens>;
  cache: UsageCache;
  rates?: {
    window_minutes: number;
    active_minutes: number;
    overall: RateBlock;
    per_model_peaks: ModelRatePeaks[];
  };
}

export interface SessionUsageInput {
  transcriptDir: string;
  sessionId: string;
  /** Directory the transcript dir must live in (default: $AGENT_RECALL_TRANSCRIPT_ROOT or ~/.claude/projects). */
  allowedRoot?: string;
}

/** Internal knobs, injectable for tests only; production callers use the defaults below. */
export interface SessionUsageLimits {
  maxFiles?: number;
  maxDepth?: number;
  /** Directory visits in the sub-agent walk (default 2000). */
  maxDirs?: number;
  /** Distinct responses held (default 2,000,000); beyond it new responses are not counted and the report is flagged truncated. */
  maxRows?: number;
  maxLineBytes?: number;
}

export class SessionUsageError extends Error {
  readonly code: string;
  readonly agent_instruction: string;
  constructor(code: string, message: string, agentInstruction: string) {
    super(message);
    this.name = "SessionUsageError";
    this.code = code;
    this.agent_instruction = agentInstruction;
  }
}

// ── Limits and validation ───────────────────────────────────────────────────────

export const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_DIR_CHARS = 1024;
const MAX_DEPTH = 8;
const MAX_FILES = 5000;
const MAX_DIRS = 2000;
const MAX_ROWS = 2_000_000;
const MAX_LINE_BYTES = 32 * 1024 * 1024;
const MAX_MODEL_CHARS = 80;
/** Rows reported per breakdown: the compact `usage` object's arrays are capped at 50, so the report never exceeds it. */
const MAX_REPORTED = 50;
const OTHER_MODEL = "other";
/** Model names keep letters, digits and . _ - [ ] only (so claude-sonnet-4-5[1m] survives; "us.anthropic.x-v1:0" becomes "us.anthropic.x-v10"). */
const MODEL_UNSAFE = /[^A-Za-z0-9._\-[\]]/g;
const SYNTHETIC_MODEL = "<synthetic>";
/** Strict ISO-8601 date-time with an explicit zone; anything else is "no timestamp". */
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function defaultRoot(): string {
  return path.join(os.homedir(), ".claude", "projects");
}

/** Strip everything outside the model charset (the "<synthetic>" check happens on the raw string before this); cap the length. */
function sanitizeModel(value: unknown): string {
  if (typeof value !== "string") return "?";
  const clean = value.replace(MODEL_UNSAFE, "").slice(0, MAX_MODEL_CHARS);
  return clean === "" ? "?" : clean;
}

/** Finite, non-negative numbers within the safe-integer range only (floored); anything else is 0. */
function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER ? Math.floor(value) : 0;
}

/** Sum that never leaves the safe-integer range (so every figure of a report passes the compact schema). */
const clampedAdd = (a: number, b: number): number => Math.min(a + b, Number.MAX_SAFE_INTEGER);

function validateSessionId(value: unknown): string {
  if (typeof value !== "string" || !SESSION_ID_PATTERN.test(value)) {
    throw new SessionUsageError(
      "invalid_session_id",
      "session_id must be a UUID such as 123e4567-e89b-12d3-a456-426614174000.",
      "Pass session_id as the transcript file name without its extension: for <encoded-project-dir>/123e4567-e89b-12d3-a456-426614174000.jsonl pass 123e4567-e89b-12d3-a456-426614174000.",
    );
  }
  return value;
}

function invalidDir(): SessionUsageError {
  return new SessionUsageError(
    "invalid_transcript_dir",
    `transcript_dir must be an absolute local path of at most ${MAX_DIR_CHARS} characters (no NUL bytes, no UNC or // paths, no alternate-stream or trailing-dot/space names on Windows).`,
    "Pass transcript_dir as an absolute local path to the project transcript folder, e.g. /home/me/.claude/projects/-home-me-app or C:\\Users\\me\\.claude\\projects\\C--Users-me-app.",
  );
}

/**
 * String-only checks: nothing here touches the filesystem. Exported for tests, with `platform` injectable.
 *  - everywhere: absolute, <= 1024 chars, no NUL, and the first two characters are not both separators
 *    (UNC `\\host`, `//host`, `\/host`, `/\host`, and the device prefixes `\\?\` and `\\.\`);
 *  - win32 only (they would reject legitimate POSIX names): no segment ending in "." or " " (Win32 strips those),
 *    and no ":" after the drive prefix (alternate data streams).
 */
export function validateTranscriptDirString(value: unknown, platform: NodeJS.Platform = process.platform): string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_DIR_CHARS || value.includes("\0")) throw invalidDir();
  const isSep = (c: string): boolean => c === "/" || c === "\\";
  if (isSep(value[0]) && isSep(value[1] ?? "")) throw invalidDir();
  const flavour = platform === "win32" ? path.win32 : path.posix;
  if (!flavour.isAbsolute(value)) throw invalidDir();
  if (platform === "win32") {
    const rest = value.replace(/^[A-Za-z]:/, "");
    if (rest.includes(":")) throw invalidDir();
    for (const segment of rest.split(/[\\/]/)) {
      if (segment === "" || segment === "." || segment === "..") continue;
      if (segment.endsWith(".") || segment.endsWith(" ")) throw invalidDir();
    }
  }
  return value;
}

/** True when `dir` equals `root` or lies inside it (case-insensitive on Windows). Purely lexical: no fs access. */
function isInsideRoot(root: string, dir: string): boolean {
  const fold = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
  const rel = path.relative(fold(root), fold(dir));
  if (rel === "") return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(".." + path.sep);
}

function notAllowed(): SessionUsageError {
  return new SessionUsageError(
    "transcript_dir_not_allowed",
    "The transcript directory is not inside the allowed transcript root.",
    `transcript_dir must be inside ${defaultRoot()} (or the directory named by AGENT_RECALL_TRANSCRIPT_ROOT): pass <that root>/<encoded-project-dir>. Do not try other locations.`,
  );
}

async function realDirectory(p: string): Promise<string | null> {
  try {
    const real = await fs.promises.realpath(p);
    const st = await fs.promises.stat(real);
    return st.isDirectory() ? real : null;
  } catch {
    return null;
  }
}

async function isRegularFile(p: string): Promise<boolean> {
  try {
    return (await fs.promises.lstat(p)).isFile();
  } catch {
    return false;
  }
}

// ── File discovery ──────────────────────────────────────────────────────────────

/**
 * Sub-agent transcripts under `root`: one shared walk state, so a cap stops the WHOLE walk, not just the current
 * loop. Capped by file count, directory visits and depth (any cut sets `truncated`). Directories are iterated with
 * opendir (never a full readdir of a huge directory); symlinks are never followed; `journal.jsonl` is skipped.
 * The result is sorted so "last occurrence wins" is deterministic.
 */
async function collectSubagentFiles(root: string, caps: { maxFiles: number; maxDepth: number; maxDirs: number }): Promise<{ files: string[]; truncated: boolean }> {
  const state = { files: [] as string[], dirs: 0, done: false, truncated: false };
  try {
    const st = await fs.promises.lstat(root);
    if (!st.isDirectory()) return { files: state.files, truncated: false }; // also false for a symlink or junction
  } catch {
    return { files: state.files, truncated: false }; // a session without sub-agents has no such directory
  }
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (state.done) return;
    if (state.dirs >= caps.maxDirs) {
      state.truncated = true;
      state.done = true;
      return;
    }
    state.dirs += 1;
    let handle: fs.Dir;
    try {
      handle = await fs.promises.opendir(dir);
    } catch {
      return;
    }
    const subdirs: string[] = [];
    try {
      for await (const entry of handle) {
        if (state.done) break;
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          // The Dirent type is not trusted: on Windows a directory symlink or junction can be reported as a plain
          // directory. lstat is authoritative there (isDirectory() is false for any link).
          let isRealDir = false;
          try {
            const st = await fs.promises.lstat(full);
            isRealDir = st.isDirectory() && !st.isSymbolicLink();
          } catch {
            isRealDir = false;
          }
          if (!isRealDir) continue;
          if (depth < caps.maxDepth) subdirs.push(full);
          else state.truncated = true;
        } else if (entry.isFile() && entry.name.endsWith(".jsonl") && entry.name !== "journal.jsonl") {
          if (state.files.length >= caps.maxFiles) {
            state.truncated = true;
            state.done = true;
            break;
          }
          state.files.push(full);
        }
      }
    } catch {
      // unreadable directory: keep what was found
    } finally {
      await handle.close().catch(() => undefined); // already closed after a full iteration
    }
    subdirs.sort();
    for (const sub of subdirs) {
      if (state.done) return;
      await walk(sub, depth + 1);
    }
  };
  await walk(root, 1);
  state.files.sort();
  return { files: state.files, truncated: state.truncated };
}

// ── Streaming read ──────────────────────────────────────────────────────────────

/**
 * Feeds every non-blank line of `file` to `onLine`, one at a time (transcripts can be 100+ MB).
 * Splits Buffer chunks on 0x0A and decodes each COMPLETE line (so a multi-byte character split across chunks is
 * safe). A line longer than `maxLineBytes` is discarded unread up to its newline and reported once via `onOversized`;
 * memory is bounded by maxLineBytes plus one chunk. A final line without a newline is delivered; CR is trimmed.
 * Stream failures (EACCES, a file removed mid-run) reject; the stream is destroyed on every exit path.
 */
async function forEachLine(file: string, maxLineBytes: number, onLine: (line: string) => void, onOversized: () => void): Promise<void> {
  const stream = fs.createReadStream(file);
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let discarding = false;
  const emit = (): void => {
    const line = Buffer.concat(pending, pendingBytes).toString("utf8").trim();
    pending = [];
    pendingBytes = 0;
    if (line !== "") onLine(line);
  };
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      let start = 0;
      while (start < chunk.length) {
        const nl = chunk.indexOf(0x0a, start);
        const end = nl === -1 ? chunk.length : nl;
        if (!discarding) {
          if (pendingBytes + (end - start) > maxLineBytes) {
            discarding = true;
            pending = [];
            pendingBytes = 0;
            onOversized();
          } else {
            pending.push(chunk.subarray(start, end));
            pendingBytes += end - start;
          }
        }
        if (nl === -1) break;
        if (discarding) discarding = false;
        else emit();
        start = nl + 1;
      }
    }
    if (!discarding && pendingBytes > 0) emit();
  } finally {
    stream.destroy();
  }
}

// ── Aggregation ─────────────────────────────────────────────────────────────────

interface Row {
  role: UsageRole;
  model: string;
  /** True only when the raw model string is exactly "<synthetic>" (a sanitized name can never mark a row synthetic). */
  synthetic: boolean;
  ts: number | null;
  input: number;
  cache_write: number;
  cache_read: number;
  output: number;
}

interface Bucket {
  requests: number;
  fresh: number;
  cache_read: number;
  output: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function emptyTokens(): UsageTokens {
  return { requests: 0, input: 0, cache_write: 0, cache_read: 0, output: 0, total: 0 };
}

function addRow(t: UsageTokens, r: Row): void {
  t.requests = clampedAdd(t.requests, 1);
  t.input = clampedAdd(t.input, r.input);
  t.cache_write = clampedAdd(t.cache_write, r.cache_write);
  t.cache_read = clampedAdd(t.cache_read, r.cache_read);
  t.output = clampedAdd(t.output, r.output);
  t.total = clampedAdd(t.total, clampedAdd(clampedAdd(r.input, r.cache_write), clampedAdd(r.cache_read, r.output)));
}

const round = (n: number, places: number): number => {
  const f = 10 ** places;
  return Math.round(n * f) / f;
};

function keyOf(msg: Record<string, unknown>, obj: Record<string, unknown>): string | null {
  for (const candidate of [msg.id, obj.requestId, obj.uuid]) {
    if (typeof candidate === "string" && candidate !== "") return candidate;
  }
  return null;
}

function toRow(role: UsageRole, msg: Record<string, unknown>, obj: Record<string, unknown>, usage: Record<string, unknown>): Row {
  let ts: number | null = null;
  if (typeof obj.timestamp === "string" && ISO_TIMESTAMP.test(obj.timestamp)) {
    const parsed = Date.parse(obj.timestamp);
    if (Number.isFinite(parsed)) ts = parsed;
  }
  return {
    role,
    model: sanitizeModel(msg.model),
    synthetic: msg.model === SYNTHETIC_MODEL,
    ts,
    input: tokenCount(usage.input_tokens),
    cache_write: tokenCount(usage.cache_creation_input_tokens),
    cache_read: tokenCount(usage.cache_read_input_tokens),
    output: tokenCount(usage.output_tokens),
  };
}

function sortedByTotal<T extends UsageTokens>(items: T[], name: (t: T) => string): T[] {
  return items.sort((a, b) => b.total - a.total || (name(a) < name(b) ? -1 : name(a) > name(b) ? 1 : 0));
}

function bucketsFor(rows: Row[]): Map<number, Bucket> {
  const buckets = new Map<number, Bucket>();
  for (const r of rows) {
    if (r.ts === null) continue;
    const minute = Math.floor(r.ts / 60000);
    const b = buckets.get(minute) ?? { requests: 0, fresh: 0, cache_read: 0, output: 0 };
    b.requests += 1;
    b.fresh = clampedAdd(b.fresh, clampedAdd(r.input, r.cache_write));
    b.cache_read = clampedAdd(b.cache_read, r.cache_read);
    b.output = clampedAdd(b.output, r.output);
    buckets.set(minute, b);
  }
  return buckets;
}

function rateBlock(buckets: Map<number, Bucket>, divisor: number): RateBlock {
  const stat = (pick: (b: Bucket) => number): RateStat => {
    let peak = 0;
    let sum = 0;
    for (const b of buckets.values()) {
      const v = pick(b);
      if (v > peak) peak = v;
      sum = clampedAdd(sum, v);
    }
    return { peak, average: round(sum / divisor, 2) };
  };
  return {
    requests_per_min: stat((b) => b.requests),
    input_tokens_per_min: stat((b) => b.fresh),
    cache_read_tokens_per_min: stat((b) => b.cache_read),
    output_tokens_per_min: stat((b) => b.output),
  };
}

// ── Rendering ───────────────────────────────────────────────────────────────────

const fmt = (n: number): string => n.toLocaleString("en-US");
const fmtDec = (n: number, digits: number): string => n.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
const pct = (share: number): string => `${(share * 100).toFixed(1)}%`;

function tokenTable(title: string, rows: Array<{ name: string; t: UsageTokens }>, totals: UsageTokens): string[] {
  const head = `${"".padEnd(34)}${"requests".padStart(9)}${"input".padStart(12)}${"cache write".padStart(13)}${"cache read".padStart(13)}${"output".padStart(11)}${"total".padStart(13)}`;
  const line = (name: string, t: UsageTokens): string =>
    `${name.slice(0, 33).padEnd(34)}${fmt(t.requests).padStart(9)}${fmt(t.input).padStart(12)}${fmt(t.cache_write).padStart(13)}${fmt(t.cache_read).padStart(13)}${fmt(t.output).padStart(11)}${fmt(t.total).padStart(13)}`;
  return ["", title, head, ...rows.map((r) => line(r.name, r.t)), line("ALL", totals)];
}

function renderTable(report: Omit<SessionUsageReport, "table">): string {
  const out: string[] = [];
  out.push(...tokenTable("By model", report.by_model.map((m) => ({ name: m.model, t: m })), report.totals));
  out.push(...tokenTable("By role and model", report.by_role_model.map((m) => ({ name: `${m.role} / ${m.model}`, t: m })), report.totals));
  const c = report.cache;
  const w = fmt(c.prompt_tokens).length;
  out.push("", "Cache");
  out.push(`  prompt tokens sent in total      ${fmt(c.prompt_tokens).padStart(Math.max(w, 14))}`);
  out.push(`  served from cache (cache read)   ${fmt(report.totals.cache_read).padStart(Math.max(w, 14))}  = ${pct(c.cache_read_share)} of prompt tokens`);
  out.push(`  written to cache (cache write)   ${fmt(report.totals.cache_write).padStart(Math.max(w, 14))}  = ${pct(c.cache_write_share)}`);
  out.push(`  uncached input                   ${fmt(report.totals.input).padStart(Math.max(w, 14))}  = ${pct(c.uncached_share)}`);
  const r = report.rates;
  if (r) {
    const o = r.overall;
    out.push("", "Rates (observed from transcript timestamps, all models together; not provider rate-limit counters)");
    out.push(`  window ${r.window_start} to ${r.window_end} = ${fmtDec(r.window_minutes, 1)} min, ${r.active_minutes} minutes with traffic`);
    out.push(`  requests per minute        peak ${fmt(o.requests_per_min.peak).padStart(10)}   average ${fmtDec(o.requests_per_min.average, 1).padStart(10)}`);
    out.push(`  input tokens per minute    peak ${fmt(o.input_tokens_per_min.peak).padStart(10)}   average ${fmtDec(o.input_tokens_per_min.average, 0).padStart(10)}   (uncached input + cache write)`);
    out.push(`  cache-read tokens per min  peak ${fmt(o.cache_read_tokens_per_min.peak).padStart(10)}   average ${fmtDec(o.cache_read_tokens_per_min.average, 0).padStart(10)}`);
    out.push(`  output tokens per minute   peak ${fmt(o.output_tokens_per_min.peak).padStart(10)}   average ${fmtDec(o.output_tokens_per_min.average, 0).padStart(10)}`);
    out.push("  per model (peak RPM / input tokens per min / output tokens per min):");
    for (const m of r.per_model) {
      out.push(`    ${m.model}: ${fmt(m.requests_per_min.peak)} RPM, ${fmt(m.input_tokens_per_min.peak)} ITPM, ${fmt(m.output_tokens_per_min.peak)} OTPM`);
    }
  } else {
    out.push("", "Rates: none (no counted response carries a parseable timestamp)");
  }
  const s = report.skipped;
  if (s.truncated) {
    out.push("", `WARNING: PARTIAL REPORT. A cap was hit (sub-agent files, directories or depth, or the number of responses); figures exclude what was not read.`);
  }
  if (s.models_folded > 0) {
    out.push("", `Note: ${s.models_folded} further models were folded into one "${OTHER_MODEL}" row; totals are unchanged.`);
  }
  out.push("", `files read: ${report.files_read}; API responses counted: ${report.responses_counted}; skipped: ${s.malformed_lines} malformed lines, ${s.oversized_lines} oversized lines, ${s.synthetic} synthetic, ${s.no_timestamp} without timestamp, ${s.missing_files} missing/unreadable files`);
  return out.join("\n");
}

// ── Entry point ─────────────────────────────────────────────────────────────────

export async function sessionUsageReport(input: SessionUsageInput, limits: SessionUsageLimits = {}): Promise<SessionUsageReport> {
  const maxFiles = limits.maxFiles ?? MAX_FILES;
  const maxDepth = limits.maxDepth ?? MAX_DEPTH;
  const maxDirs = limits.maxDirs ?? MAX_DIRS;
  const maxRows = limits.maxRows ?? MAX_ROWS;
  const maxLineBytes = limits.maxLineBytes ?? MAX_LINE_BYTES;

  // 1. String-only validation: nothing below this block runs before it, and none of it touches the disk.
  const sessionId = validateSessionId(input.sessionId);
  const dirInput = validateTranscriptDirString(input.transcriptDir);
  const rootInput = input.allowedRoot ?? (process.env.AGENT_RECALL_TRANSCRIPT_ROOT || defaultRoot());

  // 2. The allowed root is trusted configuration (not caller input): resolve it. If it is missing, that is for the user to fix.
  let rootReal: string | null = null;
  if (typeof rootInput === "string" && rootInput !== "" && !rootInput.includes("\0") && path.isAbsolute(rootInput)) {
    rootReal = await realDirectory(rootInput);
  }
  if (rootReal === null) {
    throw new SessionUsageError(
      "transcript_root_not_found",
      "The allowed transcript root does not exist or is not a directory.",
      "Tell the user: the transcript root (default ~/.claude/projects, or AGENT_RECALL_TRANSCRIPT_ROOT) is missing or wrong. Ask them to check that Claude Code has run on this machine, or to fix AGENT_RECALL_TRANSCRIPT_ROOT. Do not retry with other paths.",
    );
  }
  const rootLexical = path.resolve(rootInput);
  if (path.parse(rootReal).root === rootReal || path.parse(rootLexical).root === rootLexical) {
    throw new SessionUsageError(
      "transcript_root_too_broad",
      "The allowed transcript root is a filesystem root, which would allow reading any directory.",
      "Tell the user: AGENT_RECALL_TRANSCRIPT_ROOT (or the configured root) points at a filesystem root. Ask them to set it to the Claude Code projects folder (~/.claude/projects) or unset it. Do not retry with other paths.",
    );
  }

  // 3. Containment, LEXICAL first: a path outside the root is refused without any fs call on it, whether or not it exists.
  const lexical = path.resolve(dirInput);
  if (process.platform === "win32" && lexical.startsWith("\\\\")) throw invalidDir(); // `\/host\share` style spellings resolve to UNC
  if (!isInsideRoot(rootReal, lexical) && !isInsideRoot(rootLexical, lexical)) throw notAllowed();

  // 4. Only now touch the disk. Inside the root a missing directory gets its own code; a symlink/junction that
  //    escapes the root after realpath gets the same "not allowed" answer as a lexical escape.
  const dir = await realDirectory(lexical);
  if (dir === null) {
    throw new SessionUsageError(
      "transcript_dir_not_found",
      "The transcript directory does not exist or is not a directory.",
      "The path is inside the allowed root but does not exist. List the entries of the transcript root to find the encoded project folder (<encoded-cwd>), then retry with that exact path.",
    );
  }
  if (!isInsideRoot(rootReal, dir)) throw notAllowed();

  // 5. Discover files. A session directory that is a symlink, or resolves outside the root, is not walked.
  const mainFile = path.join(dir, `${sessionId}.jsonl`);
  const mainExists = await isRegularFile(mainFile);
  let subFiles: string[] = [];
  let truncated = false;
  const sessionDir = path.join(dir, sessionId);
  try {
    if ((await fs.promises.lstat(sessionDir)).isDirectory()) {
      const sessionReal = await realDirectory(sessionDir);
      if (sessionReal !== null && isInsideRoot(rootReal, sessionReal)) {
        const walked = await collectSubagentFiles(path.join(sessionReal, "subagents"), { maxFiles, maxDepth, maxDirs });
        subFiles = walked.files;
        truncated = walked.truncated;
      }
    }
  } catch {
    // no session directory (a session without sub-agents): nothing to walk
  }
  if (!mainExists && subFiles.length === 0) {
    throw new SessionUsageError(
      "session_not_found",
      "No transcript for this session id in that directory (neither <session>.jsonl nor sub-agent files).",
      "List the transcript directory for <uuid>.jsonl files and pass the UUID of an existing one as session_id.",
    );
  }

  // 6. Stream every file; last occurrence of a key wins. Rows with no id live in their own array: they can never collide with a real id.
  const skipped = { malformed_lines: 0, oversized_lines: 0, synthetic: 0, no_timestamp: 0, missing_files: mainExists ? 0 : 1, models_folded: 0, truncated };
  const seen = new Map<string, Row>();
  const anonymous: Row[] = [];
  let filesRead = 0;
  const targets: Array<{ file: string; role: UsageRole }> = [];
  if (mainExists) targets.push({ file: mainFile, role: "orchestrator" });
  for (const f of subFiles) targets.push({ file: f, role: "sub-agent" });

  for (const { file, role } of targets) {
    // Only regular files are read: a FIFO, device or symlink swapped in after discovery must not block or redirect the read.
    if (!(await isRegularFile(file))) {
      skipped.missing_files += 1;
      continue;
    }
    try {
      await forEachLine(file, maxLineBytes, (line) => {
        let obj: unknown;
        try {
          obj = JSON.parse(line);
        } catch {
          skipped.malformed_lines += 1;
          return;
        }
        if (!isRecord(obj)) {
          skipped.malformed_lines += 1;
          return;
        }
        const msg = obj.message;
        if (!isRecord(msg) || msg.role !== "assistant") return;
        const usage = msg.usage;
        if (!isRecord(usage)) return;
        const key = keyOf(msg, obj);
        // Row cap: once maxRows distinct responses are held, new ones are not counted (existing ids may still be replaced).
        if ((key === null || !seen.has(key)) && seen.size + anonymous.length >= maxRows) {
          skipped.truncated = true;
          return;
        }
        const row = toRow(role, msg, obj, usage);
        if (key === null) anonymous.push(row);
        else seen.set(key, row);
      }, () => {
        skipped.oversized_lines += 1;
      });
      filesRead += 1;
    } catch {
      skipped.missing_files += 1; // unreadable or vanished mid-run: report it, keep going
    }
  }

  const rows: Row[] = [];
  for (const r of [...seen.values(), ...anonymous]) {
    if (r.synthetic) skipped.synthetic += 1;
    else rows.push(r);
  }
  if (rows.length === 0) {
    throw new SessionUsageError(
      "no_usage_rows",
      "The transcript files contain no assistant responses with token usage.",
      "This session has no model responses with token usage (for example an empty or resumed stub). Pass the UUID of a session that ran model calls; the largest <uuid>.jsonl files in the transcript directory usually did.",
    );
  }

  // 7. Aggregate. More than MAX_REPORTED distinct models: keep the top MAX_REPORTED-1 by total, fold the rest into "other".
  const perModel = new Map<string, UsageTokens>();
  for (const r of rows) {
    const t = perModel.get(r.model) ?? emptyTokens();
    addRow(t, r);
    perModel.set(r.model, t);
  }
  const ranked = sortedByTotal([...perModel].map(([model, t]) => ({ model, ...t })), (x) => x.model);
  const keep = new Set<string>();
  if (ranked.length <= MAX_REPORTED) {
    for (const m of ranked) keep.add(m.model);
  } else {
    for (const m of ranked.slice(0, MAX_REPORTED - 1)) keep.add(m.model);
    skipped.models_folded = ranked.length - keep.size;
  }
  const canon = (model: string): string => (keep.has(model) ? model : OTHER_MODEL);

  const totals = emptyTokens();
  const byModel = new Map<string, UsageTokens>();
  const byRoleModel = new Map<string, { role: UsageRole; model: string; t: UsageTokens }>();
  const stampedByModel = new Map<string, Row[]>();
  const stamped: Row[] = [];
  for (const r of rows) {
    const name = canon(r.model);
    addRow(totals, r);
    const m = byModel.get(name) ?? emptyTokens();
    addRow(m, r);
    byModel.set(name, m);
    const rk = `${r.role}\u0000${name}`;
    const rm = byRoleModel.get(rk) ?? { role: r.role, model: name, t: emptyTokens() };
    addRow(rm.t, r);
    byRoleModel.set(rk, rm);
    if (r.ts !== null) {
      stamped.push(r);
      const group = stampedByModel.get(name);
      if (group) group.push(r);
      else stampedByModel.set(name, [r]);
    }
  }
  const by_model = sortedByTotal([...byModel].map(([model, t]) => ({ model, ...t })), (x) => x.model);
  let roleRows = sortedByTotal(
    [...byRoleModel.values()].map((x) => ({ role: x.role, model: x.model, ...x.t })),
    (x) => `${x.role} ${x.model}`,
  );
  if (roleRows.length > MAX_REPORTED) {
    // Up to two "other" rows (one per role) may be added, so keep MAX_REPORTED - 2.
    const kept = roleRows.slice(0, MAX_REPORTED - 2);
    for (const r of roleRows.slice(MAX_REPORTED - 2)) {
      let other = kept.find((k) => k.role === r.role && k.model === OTHER_MODEL);
      if (!other) {
        other = { role: r.role, model: OTHER_MODEL, ...emptyTokens() };
        kept.push(other);
      }
      other.requests = clampedAdd(other.requests, r.requests);
      other.input = clampedAdd(other.input, r.input);
      other.cache_write = clampedAdd(other.cache_write, r.cache_write);
      other.cache_read = clampedAdd(other.cache_read, r.cache_read);
      other.output = clampedAdd(other.output, r.output);
      other.total = clampedAdd(other.total, r.total);
    }
    roleRows = sortedByTotal(kept, (x) => `${x.role} ${x.model}`);
  }
  const by_role_model = roleRows;

  const prompt = clampedAdd(clampedAdd(totals.input, totals.cache_write), totals.cache_read);
  const denom = Math.max(prompt, 1);
  const cache: UsageCache = {
    prompt_tokens: prompt,
    cache_read_share: round(totals.cache_read / denom, 4),
    cache_write_share: round(totals.cache_write / denom, 4),
    uncached_share: round(totals.input / denom, 4),
  };

  // 8. Rates from per-UTC-minute buckets; rows without a timestamp are counted above but excluded here.
  skipped.no_timestamp = rows.length - stamped.length;
  let rates: SessionUsageReport["rates"] = null;
  if (stamped.length > 0) {
    let first = Infinity;
    let last = -Infinity;
    for (const r of stamped) {
      const t = r.ts as number;
      if (t < first) first = t;
      if (t > last) last = t;
    }
    // Averages divide by the EXACT window (like the reference script); only the displayed window_minutes is rounded.
    const exactMinutes = (last - first) / 60000;
    const divisor = Math.max(exactMinutes, 1);
    const overallBuckets = bucketsFor(stamped);
    rates = {
      window_start: new Date(first).toISOString(),
      window_end: new Date(last).toISOString(),
      window_minutes: round(exactMinutes, 2),
      active_minutes: overallBuckets.size,
      overall: rateBlock(overallBuckets, divisor),
      per_model: by_model
        .filter((m) => stampedByModel.has(m.model))
        .map((m) => ({ model: m.model, ...rateBlock(bucketsFor(stampedByModel.get(m.model) as Row[]), divisor) })),
    };
  }

  const base: Omit<SessionUsageReport, "table"> = {
    success: true,
    session_id: sessionId,
    totals,
    by_model,
    by_role_model,
    cache,
    rates,
    files_read: filesRead,
    responses_counted: rows.length,
    skipped,
  };
  return { ...base, table: renderTable(base) };
}

/**
 * Internal-consistency check for a `usage` object handed to session_end: when by_model is non-empty, its rows must add
 * up to the totals (requests and total tokens, both clamped to the safe-integer range like the report itself).
 * A hand-edited or invented object fails it; an object copied unchanged from a report always passes.
 */
export function usageIsConsistent(usage: SessionUsageCompact): boolean {
  const rows = usage.by_model;
  if (!Array.isArray(rows) || rows.length === 0) return true;
  let requests = 0;
  let total = 0;
  for (const r of rows) {
    requests = clampedAdd(requests, num(r?.requests));
    total = clampedAdd(total, num(r?.total));
  }
  return requests === num(usage.totals?.requests) && total === num(usage.totals?.total);
}

// ── Compact form (what session_end accepts) and its journal rendering ───────────

export function compactUsage(report: SessionUsageReport): SessionUsageCompact {
  const compact: SessionUsageCompact = {
    session_id: report.session_id,
    totals: report.totals,
    by_model: report.by_model,
    by_role_model: report.by_role_model,
    cache: report.cache,
  };
  if (report.skipped.truncated) compact.truncated = true;
  if (report.rates) {
    compact.rates = {
      window_minutes: report.rates.window_minutes,
      active_minutes: report.rates.active_minutes,
      overall: report.rates.overall,
      per_model_peaks: report.rates.per_model.map((m) => ({
        model: m.model,
        requests_per_min: m.requests_per_min.peak,
        input_tokens_per_min: m.input_tokens_per_min.peak,
        output_tokens_per_min: m.output_tokens_per_min.peak,
      })),
    };
  }
  return compact;
}

/** Finite, non-negative number (fractions allowed: shares and rates); anything else is 0. */
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

/**
 * Markdown body for the journal's "## Usage" section. The input is re-sanitized here, whatever validated it
 * upstream: numbers are coerced, model names and session id are filtered, and no line can start a heading.
 */
export function renderUsageSection(compact: SessionUsageCompact): string {
  const lines: string[] = [];
  const sid = typeof compact.session_id === "string" && SESSION_ID_PATTERN.test(compact.session_id) ? compact.session_id : null;
  if (sid) lines.push(`- Session: ${sid}`);
  const t = compact.totals;
  lines.push(`- Responses: ${fmt(num(t?.requests))}; tokens total ${fmt(num(t?.total))} (input ${fmt(num(t?.input))}, cache write ${fmt(num(t?.cache_write))}, cache read ${fmt(num(t?.cache_read))}, output ${fmt(num(t?.output))})${compact.truncated === true ? " (partial: file cap reached)" : ""}`);
  const c = compact.cache;
  lines.push(`- Cache: ${pct(num(c?.cache_read_share))} read, ${pct(num(c?.cache_write_share))} written, ${pct(num(c?.uncached_share))} uncached of ${fmt(num(c?.prompt_tokens))} prompt tokens`);
  const models = Array.isArray(compact.by_model) ? compact.by_model.slice(0, 50) : [];
  if (models.length > 0) {
    lines.push("", "| Model | Responses | Input | Cache write | Cache read | Output | Total |", "|---|---:|---:|---:|---:|---:|---:|");
    for (const m of models) {
      lines.push(`| ${sanitizeModel(m?.model)} | ${fmt(num(m?.requests))} | ${fmt(num(m?.input))} | ${fmt(num(m?.cache_write))} | ${fmt(num(m?.cache_read))} | ${fmt(num(m?.output))} | ${fmt(num(m?.total))} |`);
    }
  }
  const roles = Array.isArray(compact.by_role_model) ? compact.by_role_model.slice(0, 50) : [];
  if (roles.length > 0) {
    lines.push("", "By role:");
    for (const m of roles) {
      const role = m?.role === "sub-agent" ? "sub-agent" : "orchestrator";
      lines.push(`- ${role} / ${sanitizeModel(m?.model)}: ${fmt(num(m?.requests))} responses, ${fmt(num(m?.total))} tokens`);
    }
  }
  const r = compact.rates;
  if (r && r.overall) {
    const o = r.overall;
    lines.push(
      "",
      `Observed rates (from transcript timestamps; window ${fmtDec(num(r.window_minutes), 1)} min, ${fmt(num(r.active_minutes))} active):`,
      `- Requests per min: peak ${fmt(num(o.requests_per_min?.peak))}, average ${fmtDec(num(o.requests_per_min?.average), 1)}`,
      `- Input tokens per min (uncached + cache write): peak ${fmt(num(o.input_tokens_per_min?.peak))}, average ${fmtDec(num(o.input_tokens_per_min?.average), 0)}`,
      `- Cache-read tokens per min: peak ${fmt(num(o.cache_read_tokens_per_min?.peak))}, average ${fmtDec(num(o.cache_read_tokens_per_min?.average), 0)}`,
      `- Output tokens per min: peak ${fmt(num(o.output_tokens_per_min?.peak))}, average ${fmtDec(num(o.output_tokens_per_min?.average), 0)}`,
    );
    const peaks = Array.isArray(r.per_model_peaks) ? r.per_model_peaks.slice(0, 50) : [];
    for (const p of peaks) {
      lines.push(`- Peak ${sanitizeModel(p?.model)}: ${fmt(num(p?.requests_per_min))} RPM, ${fmt(num(p?.input_tokens_per_min))} ITPM, ${fmt(num(p?.output_tokens_per_min))} OTPM`);
    }
  }
  return lines.join("\n");
}
