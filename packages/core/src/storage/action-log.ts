/**
 * action-log.ts — per-session action log (agent-resume SPEC §1.1, §1.4, §1.10).
 *
 * `<root>/action-log/<sid>.jsonl` (+ `<sid>.meta.json`), dir 0700, files 0600. One record per hook event,
 * written with ONE write(2) on an O_APPEND fd and capped at 2,048 bytes, so parallel hooks never interleave
 * half lines (local FS; NFS makes no such promise). No counter files (M2). Every text field goes through
 * truncate → scrubForCloud → truncate, the whole line through scrubSecretsStrict(…,"jsonl"); a scrub that
 * throws produces a stub `{v,ts,pid,ev,tool,cls,redacted:true}` — fail closed, never the raw text.
 * Never throws into a hook: failures go to recordHookFailure.
 *
 * Separate from working memory on purpose: WM is "never archived" and deleted at finalize (SPEC §1.1).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { getRoot } from "../types.js";
import { truncateUtf8Bytes } from "./fs-utils.js";
import { recordHookFailure } from "./hook-health.js";
import { scrubForCloud, scrubSecretsStrict } from "./content-guard.js";
import type { ActionClass } from "./action-class.js";

export const ACTION_LOG_DIRNAME = "action-log";
export const ACTION_LINE_MAX_BYTES = 2048;
export const ACTION_ROTATE_BYTES = 2 * 1024 * 1024;
export const ACTION_MAX_SEGMENTS = 3;

export type ActionEvent =
  | "intent" | "result" | "fail" | "batch" | "prompt" | "turn_end" | "api_fail" | "compact" | "subagent_end"
  | "interrupt" | "bg_open" | "session_start" | "session_end" | "claim" | "lease_lost" | "guard" | "finalized" | "denied";
export type ActionHost = "claude-code" | "codex" | "gemini" | "mcp";

export interface WorkspaceFingerprint {
  git_root?: string; worktree?: string; branch?: string; head?: string; upstream?: string;
  ahead?: number; behind?: number; dirty_count?: number; dirty_paths?: string[]; captured_at?: string; timeout?: boolean; error?: string;
}

/** ActionRecord v1. Field ORDER matters: an oversize line is cut from the back of this order. */
export interface ActionRecord {
  v: 1;
  ts: string;
  pid: number;
  ev: ActionEvent;
  host?: ActionHost;
  tool_use_id?: string;
  tool?: string;
  cls?: ActionClass;
  in?: string;
  in_sha?: string;
  /** Effect key `<row>:<16 hex>` (effect-key.ts; redo guard G2/G3/G4 match on it). */
  ek?: string;
  /** HMAC of the remote an external_read checks (origin / git remote / MCP server) — a verification target. */
  tgt?: string;
  pre_sha?: string;
  post_sha?: string;
  bg?: { bg_id?: string; cmd_prefix?: string };
  out?: string;
  err?: string;
  is_interrupt?: boolean;
  dur_ms?: number;
  prompt_id?: string;
  agent_id?: string;
  cwd?: string;
  ws?: WorkspaceFingerprint;
  reason?: string;
  /** Free extras (source, ids of batch calls, …) — scrubbed like every text field, dropped first when oversize. */
  x?: Record<string, unknown>;
  redacted?: true;
}

export type ActionRecordInput = Omit<ActionRecord, "v" | "ts" | "pid"> & { ts?: string; pid?: number };

const FIELD_CAPS: Record<string, number> = {
  tool_use_id: 80, tool: 80, in: 400, out: 400, err: 400, prompt_id: 64, agent_id: 64, cwd: 300, reason: 40,
  in_sha: 32, pre_sha: 32, post_sha: 32, ek: 48, tgt: 24,
};
/** Cut order when a line is still > 2,048 B: from the back of the schema (extras first). */
const CUT_ORDER = ["x", "reason", "ws", "cwd", "agent_id", "prompt_id", "dur_ms", "is_interrupt", "err", "out", "bg", "post_sha", "pre_sha", "in_sha", "in", "cls", "tool", "tool_use_id", "host"];

const SID_SAFE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/; // no "." (fix round 1)

/**
 * ONE platform gate for the agent-resume features (decision #80, owner-delegated): POSIX only (macOS, Linux) in this
 * release. On Windows every resume path is a no-op — no action log, no redo guard, no lease, no finalizer, no resume
 * briefing or RESUMABLE pointer — and the default paths keep the exact 3.6.1 behaviour.
 *
 * AGENT_RECALL_TEST_PLATFORM is a TEST-ONLY switch (seam review 4 INFO-5), never a user setting: `win32` makes a POSIX
 * test run take the Windows code paths. It can only turn resume OFF (no value turns it on for Windows), so a stray
 * value costs a POSIX user the resume features and nothing else. Documented in CONTRIBUTING.md → Testing.
 */
export function resumeSupported(): boolean {
  return process.platform !== "win32" && process.env["AGENT_RECALL_TEST_PLATFORM"] !== "win32";
}

/** Session ids arrive from hook stdin — UNTRUSTED. Anything outside the safe grammar is rejected. */
export function safeSid(sid: string | undefined | null): string | null {
  if (typeof sid !== "string") return null;
  const s = sid.trim();
  return SID_SAFE.test(s) ? s : null;
}

/** The first `prompt` copied into a fresh segment at rotation — bookkeeping, never a lifecycle event (fix round 1 M1). */
export function isRotatedCopy(r: { x?: Record<string, unknown> } | null | undefined): boolean {
  return Boolean(r?.x && r.x["rotated_copy"]);
}

// ── per-install key for in_sha (fix round 1 M5): HMAC so a 16-hex hash of a short command can't be brute-forced ──
let hashKeyCache: { root: string; key: Buffer } | null = null;
export function actionHashKey(): Buffer | null {
  const root = getRoot();
  if (hashKeyCache?.root === root) return hashKeyCache.key;
  const file = path.join(root, ".action-key");
  try {
    let key: Buffer;
    try { key = fs.readFileSync(file); } catch {
      // Fully written temp file, then link(2) into place: a concurrent reader never sees a half-written key and
      // the first linker wins (fix round 3 N4).
      fs.mkdirSync(root, { recursive: true });
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(tmp, crypto.randomBytes(32), { mode: 0o600, flag: "wx" });
      try { fs.linkSync(tmp, file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; } finally { try { fs.unlinkSync(tmp); } catch { /* gone */ } }
      key = fs.readFileSync(file);
    }
    if (key.length < 16) return null;
    hashKeyCache = { root, key };
    return key;
  } catch (err) { recordHookFailure("action-key", err); return null; }
}

export function actionLogDir(): string { return path.join(getRoot(), ACTION_LOG_DIRNAME); }
export function actionLogPath(sid: string, segment = 0): string {
  return path.join(actionLogDir(), segment === 0 ? `${sid}.jsonl` : `${sid}.${segment}.jsonl`);
}
export function actionMetaPath(sid: string): string { return path.join(actionLogDir(), `${sid}.meta.json`); }
export function locksDir(): string { return path.join(getRoot(), ".locks"); }

function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

// ── scrub (test seam: a forced throw must produce the stub) ────────────────
type Scrub = (s: string) => string;
let fieldScrub: Scrub = scrubForCloud;
let lineScrub: Scrub = (s) => scrubSecretsStrict(s, "jsonl").content;
/** TEST ONLY — replace the scrubbers (e.g. with one that throws) to exercise the fail-closed stub. */
export function _setActionLogScrubbersForTests(field?: Scrub, line?: Scrub): void {
  fieldScrub = field ?? scrubForCloud;
  lineScrub = line ?? ((s) => scrubSecretsStrict(s, "jsonl").content);
}

function scrubText(v: string, cap: number): string {
  return truncateUtf8Bytes(fieldScrub(truncateUtf8Bytes(v, cap)), cap);
}

function scrubDeep(v: unknown, cap: number, depth = 0): unknown {
  if (typeof v === "string") return scrubText(v, cap);
  if (depth > 3) return undefined;
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => scrubDeep(x, cap, depth + 1));
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).slice(0, 20).map(([k, x]) => [k.slice(0, 40), scrubDeep(x, cap, depth + 1)]));
  }
  return v;
}

/** Build the serialized line (≤ 2,048 B incl. newline). Exported for tests. */
export function serializeActionRecord(input: ActionRecordInput): string {
  const base = { v: 1 as const, ts: input.ts ?? new Date().toISOString(), pid: input.pid ?? process.pid, ev: input.ev };
  try {
    const rec: Record<string, unknown> = { ...base };
    for (const [k, val] of Object.entries(input)) {
      if (k === "ts" || k === "pid" || k === "ev" || val === undefined || val === null) continue;
      if (typeof val === "string") rec[k] = scrubText(val, FIELD_CAPS[k] ?? 200);
      else if (k === "ws") rec[k] = scrubDeep(val, 200);
      else if (k === "bg" || k === "x") rec[k] = scrubDeep(val, 120);
      else rec[k] = val;
    }
    let line = lineScrub(JSON.stringify(rec));
    JSON.parse(line); // a scrub that broke the JSON → stub
    for (const k of CUT_ORDER) {
      if (Buffer.byteLength(line, "utf-8") + 1 <= ACTION_LINE_MAX_BYTES) break;
      if (k in rec) { delete rec[k]; line = lineScrub(JSON.stringify(rec)); }
    }
    if (Buffer.byteLength(line, "utf-8") + 1 > ACTION_LINE_MAX_BYTES) throw new Error("record still oversize");
    return line + "\n";
  } catch {
    const stub: Record<string, unknown> = { ...base, redacted: true };
    if (typeof input.tool === "string" && /^[\w.:-]{1,80}$/.test(input.tool)) stub.tool = input.tool;
    if (input.cls) stub.cls = input.cls;
    if (typeof input.tool_use_id === "string" && /^[\w-]{1,80}$/.test(input.tool_use_id)) stub.tool_use_id = input.tool_use_id;
    return JSON.stringify(stub) + "\n";
  }
}

/**
 * Append one record. Single write(2) on an O_APPEND fd. Rotation (≥ 2 MB) happens under the sid's meta lock.
 * Never throws. Returns false when nothing was written (bad sid, I/O error).
 */
export function appendActionRecord(sid: string, input: ActionRecordInput): boolean {
  const s = safeSid(sid);
  if (!s) return false;
  try {
    ensurePrivateDir(actionLogDir());
    const line = Buffer.from(serializeActionRecord(input), "utf-8");
    const file = actionLogPath(s);
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT, 0o600);
    let size = 0;
    try {
      fs.writeSync(fd, line);
      size = fs.fstatSync(fd).size;
    } finally {
      fs.closeSync(fd);
    }
    if (size >= ACTION_ROTATE_BYTES) rotateActionLog(s);
    return true;
  } catch (err) {
    recordHookFailure("action-log", err);
    return false;
  }
}

function rotateActionLog(sid: string): void {
  const release = acquireSidLock(sid, "meta");
  if (!release) return;
  try {
    const cur = actionLogPath(sid);
    if (!fs.existsSync(cur) || fs.statSync(cur).size < ACTION_ROTATE_BYTES) return; // another process rotated
    const firstPrompt = readFirstPromptLine(sid);
    const oldest = actionLogPath(sid, ACTION_MAX_SEGMENTS - 1);
    if (fs.existsSync(oldest)) fs.unlinkSync(oldest);
    for (let i = ACTION_MAX_SEGMENTS - 2; i >= 0; i--) {
      const from = actionLogPath(sid, i);
      if (fs.existsSync(from)) fs.renameSync(from, actionLogPath(sid, i + 1));
    }
    if (firstPrompt) fs.writeFileSync(cur, firstPrompt.endsWith("\n") ? firstPrompt : firstPrompt + "\n", { mode: 0o600, flag: "a" });
  } catch (err) {
    recordHookFailure("action-log-rotate", err);
  } finally {
    release();
  }
}

function readFirstPromptLine(sid: string): string | null {
  for (let seg = ACTION_MAX_SEGMENTS - 1; seg >= 0; seg--) {
    const p = actionLogPath(sid, seg);
    if (!fs.existsSync(p)) continue;
    const fd = fs.openSync(p, "r");
    try {
      const buf = Buffer.alloc(64 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      for (const l of buf.subarray(0, n).toString("utf-8").split("\n")) {
        if (l.includes('"ev":"prompt"')) {
          try {
            const r = JSON.parse(l) as ActionRecord;
            if (r.ev === "prompt") return JSON.stringify({ ...r, x: { ...(r.x ?? {}), rotated_copy: 1 } });
          } catch { /* partial */ }
        }
      }
    } finally { fs.closeSync(fd); }
  }
  return null;
}

export interface ActionLogRead { records: ActionRecord[]; bad: number }

/** All records of a sid, oldest segment first; unparseable lines are dropped and counted. Never throws. */
export function readActionLog(sid: string): ActionLogRead {
  const s = safeSid(sid);
  const out: ActionLogRead = { records: [], bad: 0 };
  if (!s) return out;
  for (let seg = ACTION_MAX_SEGMENTS - 1; seg >= 0; seg--) {
    let text: string;
    try { text = fs.readFileSync(actionLogPath(s, seg), "utf-8"); } catch { continue; }
    for (const l of text.split("\n")) {
      if (!l.trim()) continue;
      try {
        const r = JSON.parse(l) as ActionRecord;
        if (r && typeof r === "object" && typeof r.ev === "string") out.records.push(r); else out.bad++;
      } catch { out.bad++; }
    }
  }
  return out;
}

/** List sids that have a meta file. */
/** The newest `cap` bytes of a sid's log across its segments (segment 0 is the newest), oldest first. Never throws. */
export function readActionTailBuffer(sid: string, cap: number): Buffer {
  const bufs: Buffer[] = [];
  let left = cap;
  for (let seg = 0; seg < ACTION_MAX_SEGMENTS && left > 0; seg++) {
    let fd: number;
    try { fd = fs.openSync(actionLogPath(sid, seg), "r"); } catch { continue; }
    try {
      const size = fs.fstatSync(fd).size;
      const n = Math.min(size, left);
      const b = Buffer.alloc(n);
      fs.readSync(fd, b, 0, n, size - n);
      bufs.unshift(b);
      left -= n;
    } catch { /* unreadable segment */ } finally { fs.closeSync(fd); }
  }
  return Buffer.concat(bufs);
}
/** Parse JSONL action records from a tail buffer (a cut first line is skipped). */
export function parseActionLines(buf: Buffer): ActionRecord[] {
  const out: ActionRecord[] = [];
  for (const l of buf.toString("utf-8").split("\n")) {
    if (!l || l[0] !== "{") continue;
    try { const r = JSON.parse(l) as ActionRecord; if (r && typeof r.ev === "string") out.push(r); } catch { /* partial first line */ }
  }
  return out;
}
/** The newest ≤ `cap` bytes of a sid's records (bounded read for verdicts: lifecycle and activity sit at the end). */
export function readActionTail(sid: string, cap = 64 * 1024): ActionRecord[] { return parseActionLines(readActionTailBuffer(sid, cap)); }

export function listActionLogSids(): string[] {
  try {
    return fs.readdirSync(actionLogDir()).filter((f) => f.endsWith(".meta.json")).map((f) => f.slice(0, -".meta.json".length)).filter((s) => safeSid(s) !== null);
  } catch { return []; }
}

// ── meta ───────────────────────────────────────────────────────────────────
/** One entry of `meta.effects`. */
export interface EffectEntry { ek: string; ts: string; row: string; u?: 1; /** background job id (H5: its completion makes the entry a success) */ bg?: string }

export interface ActionLogMeta {
  sid: string;
  host: ActionHost;
  host_session_id: string;
  hostname: string;
  host_pid: number | null;
  host_pid_start: string | null;
  transcript_path: string | null;
  cwd0: string | null;
  git_root: string | null;
  worktree: string | null;
  project_slug: string | null;
  task_id: string | null;
  /** Project slug of the bound task's directory (agent-resume P2 lease lookup); absent on P1 metas. */
  task_slug?: string | null;
  /** Absolute dir of the bound task (lease.json lives there) — lets the light hook path renew without path resolution. */
  task_dir?: string | null;
  /** MED-1: the last claim of this sid was REFUSED (its side effects read "lost" until it claims or releases). */
  claim_refused?: { task_id: string; task_slug: string; task_dir: string | null; ts: string } | null;
  started: string;
  last_event: string;
  finalized_at: string | null;
  end_reason: string | null;
  end_signals: string[];
  revision: number;
  /** Redo guard (修订 #26 P8): successful block/context effects (+ outcome-unknown failures, u:1), newest 200. */
  effects?: EffectEntry[];
  /** The host before the latest `--resume` (redo guard: pre-resume open intents are dead when IT is provably dead). */
  prev_host_pid?: number | null;
  prev_host_pid_start?: string | null;
  /** Latest resume boundary (session_start reason=resume) — own records before it are predecessors. */
  resumed_at?: string | null;
  /** Latest compaction — own successes before it only get advice. */
  compacted_at?: string | null;
  /**
   * 1 = `ar-hook` (the light entry of the `ar hook-settings` registration) recorded an event of this sid. The legacy
   * 3.6.1 registration only runs the full CLI, so this is the evidence that the NEW hooks are live (seam review 1 HIGH;
   * read by hooksSeenForHost).
   */
  ar_hook?: 1;
  /** 1 = the latest hook of this sid ran unattended (isUnattendedRun in the HOST's env), 0 = attended (seam-2 LOW-6). */
  unattended?: 0 | 1;
  /**
   * false = created by a per-tool hook on the light path: git roots and the host-process walk were deferred
   * (they cost a git spawn and, on macOS, up to 8 `ps` spawns). The next SessionStart / UserPromptSubmit / Stop
   * fills them in. Absent (older metas) = enriched.
   */
  enriched?: boolean;
}

export function readActionMeta(sid: string): ActionLogMeta | null {
  const s = safeSid(sid);
  if (!s) return null;
  try {
    const v = JSON.parse(fs.readFileSync(actionMetaPath(s), "utf-8")) as ActionLogMeta;
    return v && typeof v === "object" && v.sid === s ? v : null;
  } catch { return null; }
}

/**
 * Read-modify-write the meta under `<root>/.locks/<sid>.meta`. `mutate(null)` creates it. Returning null leaves
 * it untouched. No lock after 5 tries → no update, recordHookFailure, false (the log line is written anyway).
 */
export function updateActionMeta(sid: string, mutate: (cur: ActionLogMeta | null) => ActionLogMeta | null): boolean {
  const s = safeSid(sid);
  if (!s) return false;
  const release = acquireSidLock(s, "meta");
  if (!release) { recordHookFailure("action-meta", new Error(`meta lock busy for ${s}`)); return false; }
  try {
    const next = mutate(readActionMeta(s));
    if (!next) return true;
    ensurePrivateDir(actionLogDir());
    const dest = actionMetaPath(s);
    const tmp = `${dest}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(tmp, dest);
    return true;
  } catch (err) {
    recordHookFailure("action-meta", err);
    return false;
  } finally {
    release();
  }
}

// ── locks (SPEC §1.1 "锁", one rule for every lock) ───────────────────────
export const LOCK_STALE_MS: Record<string, number> = { finalize: 10 * 60 * 1000, default: 30 * 1000 };
const LOCK_RETRIES = 5;
const LOCK_RETRY_MS = 20;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function pidGone(pid: number): boolean {
  try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; }
}

function lockIsStale(file: string, staleMs: number, now: number): boolean {
  try {
    const raw = fs.readFileSync(file, "utf-8");
    let info: { pid?: number; hostname?: string; ts?: string } = {};
    try { info = JSON.parse(raw); } catch { /* unreadable body → age only */ }
    const ts = info.ts ? Date.parse(info.ts) : fs.statSync(file).mtimeMs;
    if (Number.isFinite(ts) && now - ts > staleMs) return true;
    // <root> is local (NFS unsupported, §1.1): ESRCH means stale even if the hostname changed (macOS renames).
    if (typeof info.pid === "number" && info.pid !== process.pid && pidGone(info.pid)) return true;
    return false;
  } catch { return false; }
}

/**
 * Acquire `<root>/.locks/<key>.<kind>` (O_EXCL, body {pid,hostname,ts}). A lock is stale when its pid is gone on
 * this host or it is older than 30 s (finalize: 10 min). 5 tries × 20 ms, then null. Returns a release fn.
 */
export function acquireSidLock(key: string, kind: string, opts: { now?: () => number; staleMs?: number; retries?: number } = {}): (() => void) | null {
  const k = safeSid(key) ?? (/^[A-Za-z0-9._-]{1,140}$/.test(key) ? key : null);
  if (!k || !/^[a-z-]{1,24}$/.test(kind)) return null;
  const now = opts.now ?? Date.now;
  const staleMs = opts.staleMs ?? LOCK_STALE_MS[kind] ?? LOCK_STALE_MS.default;
  try { ensurePrivateDir(locksDir()); } catch { return null; }
  const file = path.join(locksDir(), `${k}.${kind}`);
  const tries = Math.max(1, opts.retries ?? LOCK_RETRIES);
  for (let i = 0; i < tries; i++) {
    try {
      const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, hostname: os.hostname(), ts: new Date(now()).toISOString() }));
      fs.closeSync(fd);
      let released = false;
      return () => { if (released) return; released = true; try { fs.unlinkSync(file); } catch { /* gone */ } };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return null;
      if (lockIsStale(file, staleMs, now())) {
        // Re-read right before breaking it: another process may have broken it and taken a FRESH lock already.
        let body1 = "", body2 = "";
        try { body1 = fs.readFileSync(file, "utf-8"); } catch { continue; }
        if (!lockIsStale(file, staleMs, now())) continue;
        try { body2 = fs.readFileSync(file, "utf-8"); } catch { continue; }
        if (body1 === body2) { try { fs.unlinkSync(file); } catch { /* raced */ } }
        continue;
      }
      if (i < tries - 1) sleepSync(LOCK_RETRY_MS);
    }
  }
  return null;
}

// ── retention (SPEC §1.10) ─────────────────────────────────────────────────
export const DEFAULT_ACTION_LOG_RETENTION_DAYS = 30;

export function resolveActionLogRetentionDays(explicit?: number): number {
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) return Math.floor(explicit);
  const env = Number(process.env["AGENT_RECALL_ACTION_LOG_RETENTION_DAYS"]);
  return Number.isFinite(env) && env > 0 ? Math.floor(env) : DEFAULT_ACTION_LOG_RETENTION_DAYS;
}

export interface PruneActionLogResult { pruned: string[]; kept: number }

/**
 * Delete action logs finalized more than `days` ago. Never touches an unfinalized sid, or one whose task is
 * still open (`isTaskOpen`, P3 hook — no tasks yet ⇒ never open). Writes a manifest line per deletion to
 * `action-log/_pruned.jsonl` ({sid, finalized_at, bytes}) BEFORE deleting. Never throws.
 */
export function pruneActionLogs(opts: { days?: number; now?: number; isTaskOpen?: (taskId: string) => boolean } = {}): PruneActionLogResult {
  const days = resolveActionLogRetentionDays(opts.days);
  const now = opts.now ?? Date.now();
  const res: PruneActionLogResult = { pruned: [], kept: 0 };
  if (!resumeSupported()) return res; // decision #80: no action logs on Windows
  for (const sid of listActionLogSids()) {
    try {
      const meta = readActionMeta(sid);
      const fin = meta?.finalized_at ? Date.parse(meta.finalized_at) : NaN;
      const lastEv = meta?.last_event ? Date.parse(meta.last_event) : NaN;
      const reopened = Number.isFinite(lastEv) && Number.isFinite(fin) && lastEv > fin;
      if (!meta || !Number.isFinite(fin) || reopened || now - fin < days * 86400000 || (meta.task_id && opts.isTaskOpen?.(meta.task_id))) { res.kept++; continue; }
      const files = [actionMetaPath(sid), ...Array.from({ length: ACTION_MAX_SEGMENTS }, (_, i) => actionLogPath(sid, i))].filter((f) => fs.existsSync(f));
      const bytes = files.reduce((n, f) => n + fs.statSync(f).size, 0);
      fs.appendFileSync(path.join(actionLogDir(), "_pruned.jsonl"), JSON.stringify({ sid, finalized_at: meta.finalized_at, pruned_at: new Date(now).toISOString(), bytes }) + "\n", { mode: 0o600 });
      for (const f of files) fs.unlinkSync(f);
      res.pruned.push(sid);
    } catch (err) {
      recordHookFailure("action-log-prune", err);
    }
  }
  // per-sid hook markers (.locks/<sid>.start|.end) older than the window (fix round 1 LOW)
  try {
    for (const f of fs.readdirSync(locksDir())) {
      if (!/\.(start|end)$/.test(f)) continue;
      const p = path.join(locksDir(), f);
      if (now - fs.statSync(p).mtimeMs > days * 86400000) fs.unlinkSync(p);
    }
  } catch { /* no locks dir */ }
  return res;
}
