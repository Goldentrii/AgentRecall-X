/**
 * action-ingest.ts — the single entry every hook uses to write the action log (agent-resume SPEC §1.3).
 * hook payload → sid → meta (created once, host pid found once) → records appended. Never throws.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import { resolveHookSessionId } from "./hook-session.js";
import { recordHookFailure } from "./hook-health.js";
import {
  appendActionRecord, readActionMeta, safeSid, updateActionMeta, actionLogPath, readActionLog,
  isRotatedCopy, actionHashKey, resumeSupported,
  type ActionHost, type ActionLogMeta, type ActionRecord, type ActionRecordInput,
} from "./action-log.js";
import { recordsForHookEvent } from "./action-hooks.js";
import { noteEffects } from "./effect-key.js";
import { computeOpenActions, parseTranscriptText } from "./end-reason.js";
import { defaultLivenessDeps, findHostProcess, holderAlive, type LivenessDeps, type LivenessVerdict } from "./liveness.js";
import { gitRootsOf } from "./workspace-fingerprint.js";

export interface IngestOptions {
  host?: ActionHost;
  /** Event name override (when the payload lacks hook_event_name). */
  event?: string;
  /** Extra fields merged into every produced record (e.g. `ws` on turn_end). */
  extra?: Partial<ActionRecordInput>;
  deps?: LivenessDeps;
  /** Skip the parent-chain walk (tests / non-host callers). */
  noHostLookup?: boolean;
  /** The calling entry: `ar-hook` marks the meta (`ar_hook: 1`) — evidence of the new registration (seam review 1). */
  entry?: "ar-hook";
}

/** Lease renewal outcome of one hook event (agent-resume P2, task-lease.ts). */
export type RenewOutcome = "none" | "renewed" | "confirmed" | "yieldable" | "held" | "lost";
/**
 * The lease renewer is registered by task-lease.ts when that module loads (the full core always loads it; the light
 * `ar-hook` entry loads it only for a sid bound to a task), so the per-tool-call path does not pay for it otherwise.
 */
type LeaseRenewer = (sid: string, records: ActionRecordInput[], meta: ActionLogMeta | null) => RenewOutcome;
let leaseRenewer: LeaseRenewer | null = null;
export function setLeaseRenewer(fn: LeaseRenewer | null): void { leaseRenewer = fn; }

export interface IngestResult {
  sid: string | null;
  written: number;
  meta: ActionLogMeta | null;
  /** agent-resume P2: lease renewal by the holder's own event (M4); "lost" = bound task now held by another sid. */
  lease?: RenewOutcome;
  /** The record inputs produced for this payload (the PreToolUse redo guard reads the intent from here). */
  records?: ActionRecordInput[];
}

/** Events served by the full CLI (or once per turn): they pay for git roots + the host-process walk. */
const ENRICHING_EVENTS = new Set(["SessionStart", "UserPromptSubmit", "Stop"]);

function enrichment(cwd: string, opts: IngestOptions): Pick<ActionLogMeta, "git_root" | "worktree" | "host_pid" | "host_pid_start" | "hostname"> {
  const roots = gitRootsOf(cwd);
  const mainRoot = roots ? (roots.commonDir.endsWith("/.git") ? roots.commonDir.slice(0, -5) : roots.commonDir) : null;
  const hostProc = opts.noHostLookup ? null : findHostProcess(process.ppid, opts.deps ?? defaultLivenessDeps);
  return { git_root: mainRoot, worktree: roots && mainRoot !== roots.toplevel ? roots.toplevel : null,
    host_pid: hostProc?.pid ?? null, host_pid_start: hostProc?.start ?? null, hostname: os.hostname() };
}

function newMeta(sid: string, payload: Record<string, unknown>, opts: IngestOptions, now: string, enrich: boolean): ActionLogMeta {
  const cwd = typeof payload["cwd"] === "string" ? (payload["cwd"] as string) : process.cwd();
  const e = enrich ? enrichment(cwd, opts) : { git_root: null, worktree: null, host_pid: null, host_pid_start: null, hostname: os.hostname() };
  return {
    sid, host: opts.host ?? "claude-code", host_session_id: sid, hostname: e.hostname,
    host_pid: e.host_pid, host_pid_start: e.host_pid_start,
    transcript_path: typeof payload["transcript_path"] === "string" ? (payload["transcript_path"] as string) : null,
    cwd0: cwd, git_root: e.git_root, worktree: e.worktree,
    project_slug: null, task_id: null, started: now, last_event: now,
    finalized_at: null, end_reason: null, end_signals: [], revision: 0, enriched: enrich,
  };
}

/** Write the records for one hook payload. Creates the meta on the sid's first event. */
export function ingestHookEvent(payload: Record<string, unknown>, opts: IngestOptions = {}): IngestResult {
  if (!resumeSupported()) return { sid: null, written: 0, meta: null }; // decision #80: POSIX only
  try {
    const sid = safeSid(resolveHookSessionId(payload) ?? null);
    if (!sid) return { sid: null, written: 0, meta: null };
    const now = new Date().toISOString();
    let meta = readActionMeta(sid);
    const ev = opts.event ?? (typeof payload["hook_event_name"] === "string" ? (payload["hook_event_name"] as string) : "");
    const isResume = ev === "SessionStart" && payload["source"] === "resume";
    const reopen = meta?.finalized_at != null && (ev === "SessionStart" || ev === "UserPromptSubmit");
    const heavy = ENRICHING_EVENTS.has(ev);
    const enrichNow = heavy && meta?.enriched === false;
    const markHook = opts.entry === "ar-hook" && meta?.ar_hook !== 1;
    const ua: 0 | 1 = isUnattendedRun() ? 1 : 0; // seam-2 LOW-6: stamped from the hook's (host's) env
    const markUa = meta?.unattended !== ua;
    if (!meta || isResume || reopen || enrichNow || markHook || markUa || (!meta.transcript_path && typeof payload["transcript_path"] === "string")) {
      updateActionMeta(sid, (cur) => {
        if (!cur) return { ...newMeta(sid, payload, opts, now, heavy), unattended: ua, ...(opts.entry === "ar-hook" ? { ar_hook: 1 as const } : {}) };
        let next: ActionLogMeta = { ...cur, last_event: now, unattended: ua };
        if (opts.entry === "ar-hook") next.ar_hook = 1;
        // lane G MED-2: before anything refreshes the holder, remember the pre-resume host (orphans of the killed
        // process are judged against IT, not against the new one)
        if (isResume && cur.host_pid != null) { next.prev_host_pid = cur.host_pid; next.prev_host_pid_start = cur.host_pid_start; }
        if (heavy && cur.enriched === false) next = { ...next, ...enrichment(cur.cwd0 ?? process.cwd(), opts), enriched: true };
        if (!next.transcript_path && typeof payload["transcript_path"] === "string") next.transcript_path = payload["transcript_path"] as string;
        if (isResume && !opts.noHostLookup) {
          // `--resume` is a new process: refresh the holder pid + start time (review 3 #1).
          const hp = findHostProcess(process.ppid, opts.deps ?? defaultLivenessDeps);
          next.host_pid = hp?.pid ?? null;
          next.host_pid_start = hp?.start ?? null;
          next.hostname = os.hostname();
        }
        return next;
      });
      meta = readActionMeta(sid);
    }
    const recs = recordsForHookEvent(payload, { host: opts.host, repoRoot: meta?.worktree ?? meta?.git_root ?? null, cwd0: meta?.cwd0 ?? null, hashKey: actionHashKey() }, opts.event);
    let written = 0;
    for (const r of recs) if (appendActionRecord(sid, { ...r, ...(opts.extra ?? {}) })) written++;
    noteEffects(sid, recs); // redo guard (修订 #26): successful effects / unknown outcomes / resume + compaction
    const lease: RenewOutcome = (meta?.task_id || meta?.claim_refused) && leaseRenewer ? leaseRenewer(sid, recs, meta) : "none";
    return { sid, written, meta, lease, records: recs };
  } catch (err) {
    recordHookFailure("action-ingest", err);
    return { sid: null, written: 0, meta: null };
  }
}

const LIFECYCLE = new Set(["session_start", "prompt", "session_end"]);

/**
 * ONE "unattended" rule (seam review 1 LOW 10): AGENT_RECALL_RESUME_UNATTENDED (alias AGENT_RECALL_GUARD_UNATTENDED) or
 * a non-interactive Claude Code run (CLAUDE_CODE_ENTRYPOINT=sdk-*, i.e. `claude -p`). The guard (block = deny) and the
 * resume protocol line ("WAIT for the human" or not) both read it. The hooks run in the host's env, where
 * CLAUDE_CODE_ENTRYPOINT is verified, and stamp it into the meta (`unattended`), so an MCP server renders from that
 * stamp instead of its own env (seam review 2 LOW-6).
 */
export function isUnattendedRun(env: NodeJS.ProcessEnv = process.env): boolean {
  const on = (v: string | undefined): boolean => v === "1" || v === "true";
  if (on(env["AGENT_RECALL_RESUME_UNATTENDED"]) || on(env["AGENT_RECALL_GUARD_UNATTENDED"])) return true;
  return /^sdk/.test(env["CLAUDE_CODE_ENTRYPOINT"] ?? "");
}

/** The sid's latest lifecycle record (session_start / prompt / session_end); rotated bookkeeping copies are skipped. */
export function lastLifecycleRecord(records: ActionRecord[]): ActionRecord | null {
  for (let i = records.length - 1; i >= 0; i--) {
    if (isRotatedCopy(records[i])) continue; // M1: bookkeeping copy, not a lifecycle event
    if (LIFECYCLE.has(records[i].ev)) return records[i];
  }
  return null;
}

/** Row-0 input: the sid's latest lifecycle event is session_end (no session_start/prompt after it). */
export function lastLifecycleIsEnd(records: ActionRecord[]): boolean {
  return lastLifecycleRecord(records)?.ev === "session_end";
}

/**
 * ONE "has this sid ended" rule (seam review 1 LOW 9; lanes A, C and G): its latest lifecycle record is session_end,
 * or it was finalized and not reopened since. Reopened = a session_start / prompt AT or after the finalize (a
 * `--resume` in the finalize's own millisecond counts), or a meta last_event after it.
 */
export function sidHasEnded(meta: Pick<ActionLogMeta, "finalized_at" | "last_event"> | null | undefined, records: ActionRecord[]): boolean {
  const lc = lastLifecycleRecord(records);
  if (lc?.ev === "session_end") return true;
  const fin = meta?.finalized_at ? Date.parse(meta.finalized_at) : NaN;
  if (!Number.isFinite(fin)) return false;
  if (lc && Date.parse(lc.ts) >= fin) return false;
  if (meta?.last_event && Date.parse(meta.last_event) > fin) return false;
  return true;
}

/** Last host activity: the newest non-bookkeeping record's ts, else the log mtime. */
export function lastActivityIso(sid: string, records: ActionRecord[]): string {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r.ev !== "finalized" && r.ev !== "guard" && !isRotatedCopy(r) && typeof r.ts === "string") return r.ts;
  }
  try { return new Date(fs.statSync(actionLogPath(sid)).mtimeMs).toISOString(); } catch { return new Date(0).toISOString(); }
}

/** holderAlive for a sid's own meta (finalize scan). Finalized + not reopened also counts as row 0. */
export function sidLiveness(sid: string, deps: LivenessDeps = defaultLivenessDeps, records?: ActionRecord[]): LivenessVerdict {
  const meta = readActionMeta(sid);
  const recs = records ?? readActionLog(sid).records;
  const endedLast = sidHasEnded(meta, recs); // the one ended rule (finalized + not reopened also counts as row 0)
  return holderAlive({
    host_session_id: sid,
    hostname: meta?.hostname ?? os.hostname(),
    host_pid: meta?.host_pid ?? null,
    host_pid_start: meta?.host_pid_start ?? null,
    heartbeat: lastActivityIso(sid, recs),
  }, endedLast, deps);
}

/** Read the last `maxBytes` of a file as text (never throws; "" when unreadable). */
export function readFileTail(p: string | null | undefined, maxBytes = 64 * 1024): string {
  if (!p) return "";
  try {
    const fd = fs.openSync(p, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const start = Math.max(0, size - maxBytes);
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return buf.toString("utf-8");
    } finally { fs.closeSync(fd); }
  } catch { return ""; }
}

const USER_DECLINED = "The user doesn't want to proceed";

/**
 * Esc / Ctrl-C during a tool fires NO hook (R2 §1.2 I2/I3). At the next UserPromptSubmit, close any open intent
 * whose tool_result in the transcript tail carries the "doesn't want to proceed" marker with an `interrupt` record.
 */
export function recordInterruptsFromTranscript(sid: string, transcriptPath: string | null | undefined): number {
  if (!resumeSupported()) return 0; // decision #80
  try {
    const s = safeSid(sid);
    if (!s || !transcriptPath) return 0;
    const recs = readActionLog(s).records;
    const closed = new Set(recs.filter((r) => r.ev !== "intent" && r.tool_use_id).map((r) => r.tool_use_id as string));
    const open = recs.filter((r) => r.ev === "intent" && r.tool_use_id && !closed.has(r.tool_use_id));
    if (open.length === 0) return 0;
    const tail = readFileTail(transcriptPath);
    let n = 0;
    for (const r of open) {
      const id = r.tool_use_id as string;
      const idx = tail.indexOf(`"tool_use_id":"${id}"`);
      if (idx < 0) continue;
      const lineEnd = tail.indexOf("\n", idx);
      const line = tail.slice(tail.lastIndexOf("\n", idx) + 1, lineEnd < 0 ? undefined : lineEnd);
      if (line.includes(USER_DECLINED)) {
        if (appendActionRecord(s, { ev: "interrupt", tool_use_id: id, tool: r.tool, cls: r.cls })) n++;
      }
    }
    return n;
  } catch (err) {
    recordHookFailure("action-interrupt", err);
    return 0;
  }
}

const escRe = (x: string): string => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * Host-GENERATED denial texts (anchored; R3-1, L1): the call never ran. Rows are built for the INTENT'S OWN tool, so a
 * denial naming another tool never closes it. Extend = add a row.
 *   verified (lane E / R2 VM runs): `PreToolUse:<tool> hook error` (hook deny), `<tool_use_error>` (input
 *   validation, R2 E8), `<cmd> in '<path>' needs approval.` (-p default permission mode, Bash).
 *   UNVERIFIED (doc / binary strings only): `Permission to use <tool> … has been denied`, `This command requires
 *   approval`, `Claude requested permissions … you haven't granted it yet`.
 * The `<tool_use_error>` and approval rows apply to built-in tools only (an MCP server may print anything).
 */
function hostDenialRes(tool: string): RegExp[] {
  const t = escRe(tool);
  const rows = [new RegExp(`^PreToolUse:${t} hook error`), new RegExp(`^Permission to use ${t}\\b.*has been denied`)];
  if (!tool.startsWith("mcp__")) {
    rows.push(/^<tool_use_error>/, /^\S+ in '[^'\n]*' needs approval\./, /^This (?:command|tool(?: use)?) requires approval/,
      /^Claude requested permissions? to .{1,200} but you haven't granted it yet/);
  }
  return rows;
}
const NEVER_CLOSE_RE = /\bExit code (?:129|137|143)\b|\binterrupted\b/i;

/**
 * R3-1: close ONLY calls the host itself refused (another hook, the permission system, input validation), whose
 * PostToolBatch record was lost (async, killed at `-p` end). Written as a distinct `denied` record — never `result`,
 * so nothing counts it as a successful prior. Never closes: a background launch, a result that shows exit
 * 129/137/143 or an interruption, or the last in-flight call before a session_end with no later turn_end.
 * Everything else stays open (M4 moves earlier-turn leftovers to "result unknown"). Idempotent.
 */
export function reconcileOpenIntentsFromTranscript(sid: string, transcriptPath: string | null | undefined): number {
  if (!resumeSupported()) return 0; // decision #80
  try {
    const s = safeSid(sid);
    if (!s || !transcriptPath) return 0;
    const recs = readActionLog(s).records;
    const open = computeOpenActions(recs).filter((r) => r.ev === "intent" && r.tool_use_id && !r.bg);
    if (open.length === 0) return 0;
    let lastEnd = -1, lastTurn = -1;
    recs.forEach((r, i) => { if (r.ev === "session_end") lastEnd = i; if (r.ev === "turn_end") lastTurn = i; });
    let lastInFlight: string | undefined;
    if (lastEnd >= 0 && lastTurn < lastEnd) {
      for (let i = lastEnd - 1; i >= 0; i--) if (recs[i].ev === "intent") { lastInFlight = recs[i].tool_use_id; break; }
    }
    const results = new Map<string, { text: string; isError: boolean }>();
    for (const rec of parseTranscriptText(readFileTail(transcriptPath))) {
      const msg = rec["message"] as Record<string, unknown> | undefined;
      const content = msg?.["content"];
      if (!Array.isArray(content)) continue;
      for (const b of content) {
        if (!b || typeof b !== "object" || (b as Record<string, unknown>)["type"] !== "tool_result") continue;
        const o = b as Record<string, unknown>;
        const c = o["content"];
        const text = typeof c === "string" ? c : Array.isArray(c) ? c.map((x) => (x && typeof x === "object" && typeof (x as Record<string, unknown>)["text"] === "string" ? (x as Record<string, unknown>)["text"] as string : "")).join(" ") : "";
        if (typeof o["tool_use_id"] === "string") results.set(o["tool_use_id"] as string, { text, isError: o["is_error"] === true });
      }
    }
    let n = 0;
    for (const r of open) {
      if (r.tool_use_id === lastInFlight) continue;
      const tr = results.get(r.tool_use_id as string);
      if (!tr || !tr.isError) continue;
      const text = tr.text.trimStart();
      if (NEVER_CLOSE_RE.test(text) || !hostDenialRes(r.tool ?? "").some((re) => re.test(text))) continue;
      if (appendActionRecord(s, { ev: "denied", tool_use_id: r.tool_use_id, tool: r.tool, cls: r.cls, out: text.slice(0, 120), x: { source: "transcript" } })) n++;
    }
    return n;
  } catch (err) {
    recordHookFailure("action-reconcile", err);
    return 0;
  }
}
