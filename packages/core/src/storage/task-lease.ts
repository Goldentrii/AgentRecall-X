/**
 * task-lease.ts — claim / lease for resumable work (agent-resume SPEC §2.5, H1/H2/H3/M4/N2/N3, review 3 #2).
 *
 * P2 scope: the "task" here is the MINIMAL per-session record P2 needs to hang a lease on — `task.json` with the root
 * sid (the interrupted session), every sid that worked on it, the worktree and a title. Its id is DERIVED from the
 * root sid (`t_<YYYYMMDD>_<6 base32>` of sha256(sid)), so two processes materialising the same task agree on the id
 * without a create race. Full task objects (task.md, plan, done_when, implicit creation at the first side effect,
 * merge) are P3 and build on this directory.
 *
 * Storage: `<root>/projects/<slug>/tasks/<task_id>/{task.json,lease.json}` (0600, tmp + rename) under the lock
 * `<root>/.locks/<task_id>.lease` (the one lock rule of SPEC §1.1, `acquireSidLock`).
 *
 * Claim authority is the HOOK path (H2): the MCP side only writes `<root>/claims/<nonce>.json`; the PostToolUse hook
 * of that same call binds it to the hook's `session_id` (`bindClaimFromHook`), or the first side-effect PreToolUse of a
 * session whose host pid is an ancestor of the nonce's MCP pid consumes it (`consumePendingNonces`, N3 2b).
 *
 * Kept light (fs/os/path/crypto + action-log + liveness): it runs inside the `ar-hook` per-tool-call path.
 * Never throws into a hook: every exported writer catches and records a hook failure.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { getRoot } from "../types.js";
import { recordHookFailure } from "./hook-health.js";
import { projectSubPath, projectsRootDir } from "./paths.js";
import { scrubForCloud } from "./content-guard.js";

/** LOW (review): the agent-supplied force reason is stored and shown — scrub it like every other stored text. */
function scrubReason(r: unknown): string {
  const t = String(r ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").slice(0, 200);
  try { return scrubForCloud(t).slice(0, 200); } catch { return "[reason withheld]"; }
}
import {
  acquireSidLock, appendActionRecord, readActionLog, readActionMeta, safeSid, updateActionMeta, actionLogDir, isRotatedCopy, resumeSupported,
  type ActionHost, type ActionLogMeta, type ActionRecord, type ActionRecordInput,
} from "./action-log.js";
import { defaultLivenessDeps, holderAlive, readProcInfo, type LivenessDeps } from "./liveness.js";
import { SESSION_TOOL_RE } from "./action-hooks.js";
import { lastLifecycleRecord, sidHasEnded, type RenewOutcome } from "./action-ingest.js";
import { actedIntents, hasActed } from "./end-reason.js";
import {
  LEASE_TIMING, HISTORY_MAX, writeJsonAtomic, readJson, readLeaseAt, mutateLeaseAt, renewLeaseForEvent, setTaskDirResolver, recordLeaseLost, TASK_ID_RE,
  LINEAGE_TRANSITIONS, readLineageAt, holderVerdictAt,
  type Lease, type LeaseHolder, type LeaseState, type LeaseHistoryEntry, type HolderVerdict,
} from "./lease-core.js";

export { SESSION_TOOL_RE, LEASE_TIMING, renewLeaseForEvent, TASK_ID_RE };
export type { RenewOutcome, Lease, LeaseHolder, LeaseState, LeaseHistoryEntry };

export const CLAIM_NONCE_RE = /^[a-z2-7]{16}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/i;

/** The minimal P2 task record (see header). */
export interface TaskRecord {
  v: 1;
  kind: "task";
  task_id: string;
  project: string;
  origin: "session";
  root_sid: string;
  sids: string[];
  worktree: string | null;
  title: string;
  status: "open" | "active" | "paused" | "done";
  /** Declared plan (written by P3's session_end({task:{plan}}); absent in P2 records). */
  plan?: Array<{ text: string; status: string }>;
  created: string;
  updated: string;
}

export interface LeaseOpts { now?: () => number; deps?: LivenessDeps }

const nowOf = (o: LeaseOpts): number => (o.now ?? o.deps?.now ?? Date.now)();
const iso = (ms: number): string => new Date(ms).toISOString();

// ── ids and paths ───────────────────────────────────────────────────────────
const B32 = "abcdefghijklmnopqrstuvwxyz234567";
function base32(buf: Buffer, n: number): string {
  let bits = 0, val = 0, out = "";
  for (const b of buf) {
    val = (val << 8) | b; bits += 8;
    while (bits >= 5 && out.length < n) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; }
    if (out.length >= n) break;
  }
  return out;
}

/** The P2 task id of a root sid: `t_<YYYYMMDD of its start>_<6 base32 of sha256(sid)>`. Deterministic. */
export function taskIdForSid(sid: string, startedIso?: string | null): string {
  const d = startedIso && Number.isFinite(Date.parse(startedIso)) ? new Date(startedIso) : new Date(0);
  const ymd = d.toISOString().slice(0, 10).replace(/-/g, "");
  return `t_${ymd}_${base32(crypto.createHash("sha256").update(sid).digest(), 6)}`;
}

export function validTaskId(id: unknown): id is string { return typeof id === "string" && TASK_ID_RE.test(id); }
function validSlug(s: unknown): s is string { return typeof s === "string" && SLUG_RE.test(s) && !s.includes(".."); }

export function taskDir(slug: string, taskId: string): string {
  if (!validSlug(slug) || !validTaskId(taskId)) throw new Error("invalid slug or task id");
  return projectSubPath(slug, "tasks", taskId); // the one sanctioned project-path builder (F2 guard)
}
export const leasePath = (slug: string, taskId: string): string => path.join(taskDir(slug, taskId), "lease.json");
export const taskRecordPath = (slug: string, taskId: string): string => path.join(taskDir(slug, taskId), "task.json");

// ── task record ─────────────────────────────────────────────────────────────
export function readTaskRecord(slug: string, taskId: string): TaskRecord | null {
  try { return readJson<TaskRecord>(taskRecordPath(slug, taskId)); } catch { return null; }
}

/** Create the task record when missing, else merge `addSids` in (idempotent). Returns the record or null. */
export function ensureTaskRecord(slug: string, init: { task_id: string; root_sid: string; title?: string; worktree?: string | null; addSids?: string[]; removeSids?: string[]; status?: TaskRecord["status"] }, opts: LeaseOpts = {}): TaskRecord | null {
  if (!validSlug(slug) || !validTaskId(init.task_id) || !safeSid(init.root_sid)) return null;
  const release = acquireSidLock(init.task_id, "task-create");
  if (!release) { recordHookFailure("task-create", new Error(`task lock busy ${init.task_id}`)); return null; }
  try {
    const t = iso(nowOf(opts));
    const cur = readTaskRecord(slug, init.task_id);
    const sids = new Set<string>(cur?.sids ?? [init.root_sid]);
    for (const s of init.addSids ?? []) if (safeSid(s)) sids.add(s);
    for (const s of init.removeSids ?? []) if (s !== init.root_sid) sids.delete(s);
    const next: TaskRecord = cur
      ? { ...cur, sids: [...sids].slice(-50), updated: t, ...(init.status ? { status: init.status } : {}) }
      : { v: 1, kind: "task", task_id: init.task_id, project: slug, origin: "session", root_sid: init.root_sid, sids: [...sids].slice(-50),
          worktree: init.worktree ?? null, title: (init.title ?? "").replace(/\s+/g, " ").slice(0, 120), status: init.status ?? "open", created: t, updated: t };
    writeJsonAtomic(taskRecordPath(slug, init.task_id), next);
    return next;
  } catch (e) {
    recordHookFailure("task-create", e);
    return null;
  } finally { release(); }
}

// ── lease ───────────────────────────────────────────────────────────────────
export function readLease(slug: string, taskId: string): Lease | null {
  try { return readLeaseAt(taskDir(slug, taskId)); } catch { return null; }
}

/** The holder identity of a sid from its action-log meta (hook path: host pid found by the parent-chain walk). */
export function holderForSid(sid: string, fallback: Partial<LeaseHolder> = {}): LeaseHolder {
  const m = readActionMeta(sid);
  return {
    host: m?.host ?? fallback.host ?? "claude-code",
    host_session_id: sid,
    hostname: m?.hostname ?? fallback.hostname ?? os.hostname(),
    host_pid: m?.host_pid ?? fallback.host_pid ?? null,
    host_pid_start: m?.host_pid_start ?? fallback.host_pid_start ?? null,
  };
}

/** Latest lifecycle record of a sid (row 0 of §2.5; lane A's lastLifecycleRecord), plus the last activity ts. */
function sidLifecycle(sid: string): { last: ActionRecord | null; lastTs: string | null; records: ActionRecord[] } {
  const { records } = readActionLog(sid);
  const last = lastLifecycleRecord(records);
  let lastTs: string | null = null;
  for (let i = records.length - 1; i >= 0; i--) if (records[i].ev !== "finalized" && records[i].ev !== "guard" && !isRotatedCopy(records[i])) { lastTs = records[i].ts; break; }
  return { last, lastTs, records };
}

export type { HolderVerdict } from "./lease-core.js";

/** Is the lease holder alive — lane C's ONE holder verdict (lease-core holderVerdictAt; seam review 3 LOW-3). */
export function leaseHolderVerdict(lease: Lease, opts: LeaseOpts = {}): HolderVerdict {
  return holderVerdictAt(lease, { now: () => nowOf(opts), deps: opts.deps });
}

export type ClaimOutcome = "claimed" | "self" | "took-over-dead" | "yielded" | "tentative-expired" | "stolen" | "clear-handover" | "refused" | "busy" | "bad-input";
export interface ClaimResult {
  ok: boolean;
  outcome: ClaimOutcome;
  lease: Lease | null;
  /** Who holds it when refused. */
  holder?: { host: string; sid8: string; last: string };
  why?: string;
}

export interface ClaimOpts extends LeaseOpts {
  mode?: "held" | "tentative";
  force?: boolean;
  reason?: string;
  /** Recorded in the claim record (`pretool`, `hook`, `hook-start`, …). */
  via?: string;
  /** Write the `claim` action record into the claimant's log (default true). */
  record?: boolean;
}

/** Did `sid` act (lane A's acted rule) since its latest claim of `taskId` (or ever, when no claim record exists)? */
function actedWhileBound(sid: string, taskId: string): boolean {
  const recs = readActionLog(sid).records;
  let from = 0;
  for (let i = recs.length - 1; i >= 0; i--) {
    const r = recs[i];
    if (r.ev === "claim" && r.x?.["task_id"] === taskId && r.reason !== "released") { from = i; break; }
  }
  return hasActed(recs.slice(from));
}

function hasSideEffectSince(sid: string, sinceMs: number): boolean {
  // seam review 1 MED-3: lane A's ONE acted rule (an intent closed by a guard deny / `denied` never ran)
  return actedIntents(readActionLog(sid).records).some((r) => Date.parse(r.ts) >= sinceMs);
}

/** Claim table of §2.5. Returns the outcome; on success the lease names `claimant`. Never throws. */
export function claimLease(slug: string, taskId: string, claimant: LeaseHolder, opts: ClaimOpts = {}): ClaimResult {
  if (!validSlug(slug) || !validTaskId(taskId) || !safeSid(claimant.host_session_id)) return { ok: false, outcome: "bad-input", lease: null };
  const mode = opts.mode ?? "held";
  const release = acquireSidLock(taskId, "lease");
  if (!release) return { ok: false, outcome: "busy", lease: readLease(slug, taskId), why: "lease lock busy" };
  let res: ClaimResult;
  try {
    const now = nowOf(opts);
    const t = iso(now);
    const cur = readLease(slug, taskId);
    const me = claimant.host_session_id;
    let outcome: ClaimOutcome;
    let why = "";
    if (!cur || !cur.holder || cur.state === "free") outcome = "claimed";
    else if (cur.holder.host_session_id === me) outcome = "self";
    else {
      const v = leaseHolderVerdict(cur, opts);
      why = v.why;
      const forced = opts.force === true && typeof opts.reason === "string" && opts.reason.trim().length > 0;
      const acquiredMs = Date.parse(cur.acquired);
      // review 2 LOW: during clear-pending the SAME host process (pid + start; `/clear` keeps the process) inherits.
      const sameProcess = cur.holder.host_pid != null && cur.holder.host_pid_start != null && claimant.host_pid === cur.holder.host_pid && claimant.host_pid_start === cur.holder.host_pid_start;
      if (v.clearPending) outcome = sameProcess ? "clear-handover" : forced ? "stolen" : "refused";
      else if (!v.alive) outcome = "took-over-dead";
      else if (cur.state === "yieldable") outcome = "yielded";
      else if (cur.state === "tentative" && Number.isFinite(acquiredMs) && now - acquiredMs >= LEASE_TIMING.TENTATIVE_WEAK_MS && !hasSideEffectSince(cur.holder.host_session_id, acquiredMs)) outcome = "tentative-expired";
      else outcome = forced ? "stolen" : "refused";
    }
    if (outcome === "refused") {
      const h = cur!.holder!;
      res = { ok: false, outcome, lease: cur, holder: { host: h.host, sid8: h.host_session_id.slice(0, 8), last: cur!.heartbeat }, why };
    } else {
      const prev = cur?.holder?.host_session_id;
      const state: LeaseState = outcome === "self" && cur && cur.state !== "free" && mode === "tentative" ? cur.state : mode;
      const entry: LeaseHistoryEntry = { ts: t, ev: outcome, sid: me, ...(prev && prev !== me ? { prev } : {}), ...(outcome === "stolen" ? { reason: scrubReason(opts.reason) } : {}) };
      const next: Lease = {
        v: 1, task_id: taskId, slug, state,
        holder: { ...claimant, ...(outcome === "self" && claimant.host_pid == null && cur?.holder ? { host_pid: cur.holder.host_pid, host_pid_start: cur.holder.host_pid_start } : {}) },
        acquired: outcome === "self" && cur ? cur.acquired : t, heartbeat: t,
        history: [...(cur?.history ?? []), entry].slice(-HISTORY_MAX),
      };
      writeJsonAtomic(leasePath(slug, taskId), next);
      res = { ok: true, outcome, lease: next, why };
    }
  } catch (e) {
    recordHookFailure("lease-claim", e);
    res = { ok: false, outcome: "busy", lease: null, why: String(e) };
  } finally { release(); }
  if (opts.record !== false) {
    appendActionRecord(claimant.host_session_id, { ev: "claim", reason: res.ok ? "ok" : "refused", x: { task_id: taskId, outcome: res.outcome, ...(opts.via ? { via: opts.via } : {}), ...(mode === "tentative" ? { tentative: 1 } : {}) } });
  }
  if (res.ok) bindSidToTask(claimant.host_session_id, slug, taskId);
  return res;
}

/** meta.task_id / task_slug of a sid (so renewals find the lease). */
export function bindSidToTask(sid: string, slug: string | null, taskId: string | null): void {
  const s = safeSid(sid);
  if (!s) return;
  const dir = slug && taskId && validSlug(slug) && validTaskId(taskId) ? taskDir(slug, taskId) : null;
  updateActionMeta(s, (cur) => cur ? { ...cur, task_id: taskId, task_slug: slug, task_dir: dir, claim_refused: null } : null);
}

export type ReleaseOutcome = "released" | "not-holder" | "none" | "busy";

/** Free the lease when `sid` holds it. `why` goes to history (`released`, `released-by-clear-finalize`, …). */
export function releaseLease(slug: string, taskId: string, sid: string, why = "released", opts: LeaseOpts & { record?: boolean; unbind?: boolean; keepIf?: (cur: Lease) => boolean } = {}): ReleaseOutcome {
  if (!validSlug(slug) || !validTaskId(taskId)) return "none";
  const release = acquireSidLock(taskId, "lease");
  if (!release) return "busy";
  let out: ReleaseOutcome;
  try {
    const cur = readLease(slug, taskId);
    if (!cur || !cur.holder) out = "none";
    else if (cur.holder.host_session_id !== sid) out = "not-holder";
    else if (opts.keepIf?.(cur)) out = "none"; // decided under the lock (P1-14 review)
    else {
      const t = iso(nowOf(opts));
      writeJsonAtomic(leasePath(slug, taskId), { ...cur, state: "free", holder: null, heartbeat: t, clear_pending_since: undefined, yield_reason: undefined,
        history: [...cur.history, { ts: t, ev: why, sid }].slice(-HISTORY_MAX) } satisfies Lease);
      out = "released";
    }
  } catch (e) { recordHookFailure("lease-release", e); out = "busy"; } finally { release(); }
  if (out === "released") {
    if (opts.record !== false) appendActionRecord(sid, { ev: "claim", reason: "released", x: { task_id: taskId, why } });
    // Only an explicit decline (release:true) unbinds the sid; a finalizer release keeps it a member of the task.
    if (opts.unbind) { const m = readActionMeta(sid); if (m?.task_id === taskId) bindSidToTask(sid, null, null); }
  }
  return out;
}

/** Read-modify-write the lease under its lock (lease-core). */
function mutateLease(slug: string, taskId: string, fn: (cur: Lease) => Lease | null): boolean {
  return mutateLeaseAt(taskDir(slug, taskId), taskId, fn);
}

/** `--resume` is a new process with the same sid: refresh the holder's pid + start time (review 3 #1). */
export function refreshLeaseHolderPid(sid: string): boolean {
  const meta = readActionMeta(sid) as ActionLogMeta | null;
  if (!meta?.task_id || !meta.task_slug || !validTaskId(meta.task_id) || !validSlug(meta.task_slug)) return false;
  return mutateLease(meta.task_slug, meta.task_id, (l) => l.holder?.host_session_id === sid
    ? { ...l, holder: { ...l.holder, hostname: meta.hostname, host_pid: meta.host_pid, host_pid_start: meta.host_pid_start }, heartbeat: new Date().toISOString() }
    : null);
}

export type ResumeLeaseOutcome = "refreshed" | "resumed" | "held-by-other" | "none" | "busy";

/**
 * P1-14 (SPEC review 3 #1): `claude --resume <sid>` of a sid that is still bound to a task (meta.task_id). The new host
 * process takes the lease back when it is its own (pid + start refreshed) or FREE (the finalizer released it, §1.6-2):
 * state `held`, history `resumed`. A lease another session holds now is never taken ("held-by-other"; the briefing
 * says STOP when that holder is live). Runs under the lease lock; writes a `claim` record on success. Never throws.
 */
export function resumeLeaseForSid(sid: string, opts: LeaseOpts = {}): ResumeLeaseOutcome {
  try {
    const s = safeSid(sid);
    const meta = s ? readActionMeta(s) : null;
    if (!s || !meta?.task_id || !meta.task_slug || !validTaskId(meta.task_id) || !validSlug(meta.task_slug)) return "none";
    const slug = meta.task_slug, taskId = meta.task_id;
    const release = acquireSidLock(taskId, "lease");
    if (!release) return "busy";
    let out: ResumeLeaseOutcome = "none";
    try {
      const cur = readLease(slug, taskId);
      if (!cur) return "none";
      const t = iso(nowOf(opts));
      const me: LeaseHolder = { host: meta.host, host_session_id: s, hostname: meta.hostname, host_pid: meta.host_pid, host_pid_start: meta.host_pid_start };
      if (cur.holder?.host_session_id === s) {
        // review LOW: the resumed instance is live and working — not yieldable, not waiting for a /clear hand-over.
        writeJsonAtomic(leasePath(slug, taskId), { ...cur, state: cur.state === "yieldable" ? "held" : cur.state, holder: me, heartbeat: t, clear_pending_since: undefined, yield_reason: undefined } satisfies Lease);
        out = "refreshed";
      } else if (!cur.holder || cur.state === "free") {
        writeJsonAtomic(leasePath(slug, taskId), {
          ...cur, state: "held", holder: me, acquired: t, heartbeat: t, clear_pending_since: undefined, yield_reason: undefined,
          history: [...cur.history, { ts: t, ev: "resumed", sid: s }].slice(-HISTORY_MAX),
        } satisfies Lease);
        out = "resumed";
      } else {
        out = "held-by-other";
      }
    } finally { release(); }
    if (out === "resumed") appendActionRecord(s, { ev: "claim", reason: "ok", x: { task_id: taskId, outcome: "resumed", via: "hook-start" } });
    return out;
  } catch (e) {
    recordHookFailure("lease-resume", e);
    return "none";
  }
}

/**
 * Finalizer hook (§1.6-2): the finalized sid releases its lease and the task becomes `paused` — except after `/clear`
 * (`session_end reason=clear`): then the lease is kept and marked `clear_pending_since` for the inheriting session.
 */
export function leaseOnFinalize(sid: string, opts: LeaseOpts = {}): "released" | "clear-pending" | "none" {
  try {
    const meta = readActionMeta(sid) as ActionLogMeta | null;
    if (!meta?.task_id || !meta.task_slug || !validTaskId(meta.task_id) || !validSlug(meta.task_slug)) return "none";
    const lc = sidLifecycle(sid);
    const slug = meta.task_slug, taskId = meta.task_id;
    const cur = readLease(slug, taskId);
    if (!cur?.holder || cur.holder.host_session_id !== sid) return "none";
    if (lc.last?.ev === "session_end" && lc.last.reason === "clear") {
      const t = iso(nowOf(opts));
      return mutateLease(slug, taskId, (l) => l.holder?.host_session_id === sid ? { ...l, clear_pending_since: l.clear_pending_since ?? t } : null) ? "clear-pending" : "none";
    }
    // HIGH-2: a holder that only ever had the startup tentative claim (no side effect) never joined the work — unbind it
    // and drop it from the task's sids, so its own ending cannot hide the task.
    const tentativeOnly = cur.state === "tentative" && !hasActed(lc.records); // seam MED-3: lane A's acted rule
    // P1-14 review MED: the detached finalizer of an EARLIER instance can arrive after `claude --resume` re-acquired the
    // lease. Inside the lease lock, a holder whose newest lifecycle record is not session_end (resumed / reopened) and
    // whose host pid + start time is alive is the live instance → keep its lease.
    const r = releaseLease(slug, taskId, sid, tentativeOnly ? "released-tentative-by-finalize" : "released-by-finalize", {
      ...opts, unbind: tentativeOnly,
      keepIf: (l) => {
        const h = l.holder;
        if (!h) return false;
        const now = sidLifecycle(sid);
        if (now.last?.ev === "session_end") return false;
        const deps: LivenessDeps = { ...(opts.deps ?? defaultLivenessDeps), now: () => nowOf(opts) };
        return holderAlive({ ...h, heartbeat: l.heartbeat }, false, deps).alive && h.host_pid != null;
      },
    });
    if (r === "released") {
      const task = readTaskRecord(slug, taskId);
      if (task && task.status !== "done") ensureTaskRecord(slug, { task_id: taskId, root_sid: task.root_sid, status: "paused", ...(tentativeOnly ? { removeSids: [sid] } : {}) }, opts);
      return "released";
    }
    return "none";
  } catch (e) {
    recordHookFailure("lease-finalize", e);
    return "none";
  }
}

/**
 * `/clear` inheritance (decision #16 ★a, N2): in ONE lease-lock section, hand the lease from `oldSid` (which just
 * ended with reason=clear) to `newSid`, keeping the host pid + start time (`/clear` keeps the process). Also accepted:
 * a free lease whose last history entry is `released-by-clear-finalize` by `oldSid` ≤ 5 s ago (old finalizer).
 */
export function transferLeaseOnClear(slug: string, taskId: string, oldSid: string, newSid: string, opts: LeaseOpts = {}): { ok: boolean; why: string } {
  if (!validSlug(slug) || !validTaskId(taskId) || !safeSid(oldSid) || !safeSid(newSid)) return { ok: false, why: "bad input" };
  // The hand-over must not lose to a burst of outsider claims (they are refused anyway): keep trying for ~0.5 s.
  let release: (() => void) | null = null;
  for (let i = 0; i < 5 && !release; i++) release = acquireSidLock(taskId, "lease");
  if (!release) return { ok: false, why: "lease lock busy" };
  let ok = false, why = "";
  try {
    const now = nowOf(opts);
    const t = iso(now);
    const cur = readLease(slug, taskId);
    const last = cur?.history[cur.history.length - 1];
    const heldByOld = cur?.holder?.host_session_id === oldSid;
    const freedByClear = Boolean(cur && !cur.holder && last?.ev === "released-by-clear-finalize" && last.sid === oldSid && now - Date.parse(last.ts) <= LEASE_TIMING.CLEAR_RELEASE_GRACE_MS);
    if (!cur || (!heldByOld && !freedByClear)) { why = cur ? `lease not held by ${oldSid.slice(0, 8)}` : "no lease"; }
    else {
      const base = cur.holder ?? holderForSid(oldSid);
      const next: Lease = { ...cur, state: cur.state === "free" ? "held" : cur.state, holder: { ...base, host_session_id: newSid }, heartbeat: t,
        history: [...cur.history, { ts: t, ev: "clear-handover", sid: newSid, prev: oldSid }].slice(-HISTORY_MAX) };
      delete next.clear_pending_since;
      writeJsonAtomic(leasePath(slug, taskId), next);
      ok = true; why = heldByOld ? "held by the cleared sid" : "freed by its clear-finalize ≤ 5 s ago";
    }
  } catch (e) { recordHookFailure("lease-clear", e); why = String(e); } finally { release(); }
  if (ok) {
    appendActionRecord(newSid, { ev: "claim", reason: "ok", x: { task_id: taskId, outcome: "clear-handover", prev: oldSid } });
    bindSidToTask(newSid, slug, taskId);
    const task = readTaskRecord(slug, taskId);
    if (task) ensureTaskRecord(slug, { task_id: taskId, root_sid: task.root_sid, addSids: [newSid] }, opts);
  }
  return { ok, why };
}

/** `/clear` keeps the Claude Code process, so the predecessor ended ≤ this long ago in the SAME host process (MED-2). */
export const CLEAR_PREDECESSOR_WINDOW_MS = 30_000;

/**
 * The sid that a `/clear` just ended in THIS host process (same host pid AND start time as `newSid` — `/clear` keeps the
 * process) with a bound task, or null. Never by cwd (two windows in one directory, or a `cd`, must not cross-bind).
 * An unknown host pid on either side → null (fail closed: no inheritance; the RESUMABLE pointer still shows the task).
 */
export function findClearPredecessor(newSid: string, atMs: number = Date.now()): { sid: string; slug: string; task_id: string } | null {
  const me = readActionMeta(newSid);
  if (!me?.host_pid || !me.host_pid_start) return null;
  let best: { sid: string; slug: string; task_id: string; ts: number } | null = null;
  let names: string[] = [];
  try { names = fs.readdirSync(actionLogDir()).filter((f) => f.endsWith(".meta.json")); } catch { return null; }
  for (const f of names) {
    const sid = f.slice(0, -".meta.json".length);
    if (sid === newSid || !safeSid(sid)) continue;
    const meta = readActionMeta(sid);
    if (!meta?.task_id || !meta.task_slug || meta.host_pid !== me.host_pid || meta.host_pid_start !== me.host_pid_start) continue;
    const lc = sidLifecycle(sid);
    if (lc.last?.ev !== "session_end" || lc.last.reason !== "clear") continue;
    const ts = Date.parse(lc.last.ts);
    if (!Number.isFinite(ts) || atMs - ts > CLEAR_PREDECESSOR_WINDOW_MS || ts > atMs + 1000) continue;
    if (!best || ts > best.ts) best = { sid, slug: meta.task_slug, task_id: meta.task_id, ts };
  }
  return best ? { sid: best.sid, slug: best.slug, task_id: best.task_id } : null;
}

// ── worktree marker (§3.2 H3) ───────────────────────────────────────────────
export interface WorktreeMarker { task_id: string; slug: string; written_at: string; by_sid: string }

/** `$(git rev-parse --absolute-git-dir)/agent-recall-task`; outside git: `<root>/action-log/_cwd-markers/<sha16(cwd)>.json`. */
export function markerPathFor(cwd: string): string {
  try {
    const gd = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd, timeout: 300, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (gd && path.isAbsolute(gd)) return path.join(gd, "agent-recall-task");
  } catch { /* not a repo */ }
  return path.join(actionLogDir(), "_cwd-markers", `${crypto.createHash("sha256").update(path.resolve(cwd)).digest("hex").slice(0, 16)}.json`);
}

export function readWorktreeMarker(cwd: string): WorktreeMarker | null {
  const m = readJson<WorktreeMarker>(markerPathFor(cwd));
  return m && validTaskId(m.task_id) && validSlug(m.slug) ? m : null;
}

export function writeWorktreeMarker(cwd: string, m: { task_id: string; slug: string; by_sid: string }): boolean {
  try {
    if (!validTaskId(m.task_id) || !validSlug(m.slug)) return false;
    writeJsonAtomic(markerPathFor(cwd), { task_id: m.task_id, slug: m.slug, by_sid: m.by_sid, written_at: new Date().toISOString() } satisfies WorktreeMarker);
    return true;
  } catch (e) { recordHookFailure("worktree-marker", e); return false; }
}

// ── claim nonces (H2 / N3) ──────────────────────────────────────────────────
export interface ClaimNonce {
  nonce: string;
  action: "claim" | "release";
  task_id: string;
  slug: string;
  root_sid: string;
  title?: string;
  worktree?: string | null;
  force?: boolean;
  reason?: string;
  created: string;
  expires: string;
  mcp_pid: number;
  /** `_meta["claudecode/toolUseId"]` of the MCP call (E-host §4c): the exact join key to its PostToolUse. */
  tool_use_id?: string;
}

export function claimsDir(): string { return path.join(getRoot(), "claims"); }

/** MCP side of a claim/release: write ONLY `<root>/claims/<nonce>.json` (the disclosed write exception). */
export function writeClaimNonce(n: Omit<ClaimNonce, "nonce" | "created" | "expires" | "mcp_pid"> & { now?: number; mcp_pid?: number }): ClaimNonce {
  if (!validTaskId(n.task_id) || !validSlug(n.slug) || !safeSid(n.root_sid)) throw new Error("invalid task for claim");
  const now = n.now ?? Date.now();
  const nonce = base32(crypto.randomBytes(10), 16);
  const rec: ClaimNonce = {
    nonce, action: n.action, task_id: n.task_id, slug: n.slug, root_sid: n.root_sid,
    ...(n.title ? { title: n.title.slice(0, 120) } : {}), ...(n.worktree !== undefined ? { worktree: n.worktree } : {}),
    ...(n.force ? { force: true, reason: scrubReason(n.reason) } : {}),
    created: iso(now), expires: iso(now + LEASE_TIMING.NONCE_TTL_MS), mcp_pid: n.mcp_pid ?? process.pid,
    ...(n.tool_use_id && /^[\w-]{1,80}$/.test(n.tool_use_id) ? { tool_use_id: n.tool_use_id } : {}),
  };
  fs.mkdirSync(claimsDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(claimsDir(), `${nonce}.json`), JSON.stringify(rec), { mode: 0o600, flag: "wx" });
  return rec;
}

function readNonce(nonce: string): ClaimNonce | null {
  if (!CLAIM_NONCE_RE.test(nonce)) return null;
  const v = readJson<ClaimNonce>(path.join(claimsDir(), `${nonce}.json`));
  return v && v.nonce === nonce ? v : null;
}
function dropNonce(nonce: string): void { try { fs.unlinkSync(path.join(claimsDir(), `${nonce}.json`)); } catch { /* gone */ } }

/** Text of an MCP tool_response as PostToolUse sees it (E-host §4a: content-block array, or a structuredContent JSON string). */
export function toolResponseText(resp: unknown): string {
  if (typeof resp === "string") {
    // structuredContent arrives as a JSON string (E-host §4a): its string fields, one per line (keeps the ^-anchor).
    if (/^\s*\{/.test(resp)) {
      try {
        const o = JSON.parse(resp) as Record<string, unknown>;
        if (o && typeof o === "object") return Object.values(o).filter((v): v is string => typeof v === "string").join("\n");
      } catch { /* not JSON */ }
    }
    return resp;
  }
  if (Array.isArray(resp)) return resp.map((b) => (b && typeof b === "object" && typeof (b as Record<string, unknown>)["text"] === "string" ? (b as Record<string, unknown>)["text"] : "")).join("\n");
  if (resp && typeof resp === "object") { try { return JSON.stringify(resp); } catch { return ""; } }
  return "";
}

/** LOW (review): only a `claim_nonce:` at the START of a line counts (a quoted title can neither block nor forge it). */
const NONCE_IN_TEXT_RE = /^claim_nonce:\s*([a-z2-7]{16})\b/m;

export interface BindResult {
  bound: boolean; nonce?: string; action?: "claim" | "release"; claim?: ClaimResult; release?: ReleaseOutcome; why?: string;
  /** MED-1: what the binding hook tells the agent (hookSpecificOutput.additionalContext). */
  context?: string;
}

/**
 * Apply one nonce for `sid` (holder identity from the sid's meta). The nonce file is deleted once applied — except when
 * the lease lock was busy, so the next side-effect PreToolUse of the same session retries it (N3 2b). Only a successful
 * claim adds the sid to the task record (a refused claimant never becomes a member).
 */
function applyNonce(n: ClaimNonce, sid: string, via: string, opts: LeaseOpts): BindResult {
  if (Date.parse(n.expires) < nowOf(opts)) { dropNonce(n.nonce); return { bound: false, nonce: n.nonce, why: "expired" }; }
  if (n.action === "release") {
    const r = releaseLease(n.slug, n.task_id, sid, "released", { ...opts, unbind: true });
    if (r !== "busy") dropNonce(n.nonce);
    // review 2 N-MED-1: declining a task also clears an earlier REFUSED mark for it, whatever the release outcome
    // (the refused sid is not the holder → "not-holder"), so its side effects stop reading "lost".
    if (r !== "busy") updateActionMeta(sid, (cur) => cur?.claim_refused?.task_id === n.task_id ? { ...cur, claim_refused: null } : null);
    // seam review 1 MED-2 / review 2 MED-2: an explicit decline leaves the task's membership (task.sids) ONLY when the
    // sid never acted while bound to the task (lane A's acted rule over its records since its latest claim of this task;
    // all its records when no claim record exists). A member that worked on the task stays: its steps stay in the
    // briefing and in the lineage, so a successor's redo of its write is still G2-guarded. The root always stays.
    if (r !== "busy") {
      const task = readTaskRecord(n.slug, n.task_id);
      if (task && task.root_sid !== sid && task.sids.includes(sid) && !actedWhileBound(sid, n.task_id)) {
        ensureTaskRecord(n.slug, { task_id: n.task_id, root_sid: task.root_sid, removeSids: [sid] }, opts);
      }
    }
    const context = r === "released" ? `AgentRecall: task ${n.task_id} released — it is no longer yours.` : r === "busy" ? `AgentRecall: release of task ${n.task_id} pending (lease busy).` : `AgentRecall: nothing to release — task ${n.task_id} is not held by you.`;
    return { bound: r !== "busy", nonce: n.nonce, action: "release", release: r, context };
  }
  const claim = claimLease(n.slug, n.task_id, holderForSid(sid), { ...opts, mode: "held", force: n.force, reason: n.reason, via });
  if (claim.outcome !== "busy") dropNonce(n.nonce);
  let context: string;
  if (claim.ok) {
    ensureTaskRecord(n.slug, { task_id: n.task_id, root_sid: n.root_sid, title: n.title, worktree: n.worktree ?? null, addSids: [sid] }, opts);
    const cwd = readActionMeta(sid)?.cwd0;
    if (cwd) writeWorktreeMarker(cwd, { task_id: n.task_id, slug: n.slug, by_sid: sid });
    context = `AgentRecall: claim bound — you hold task ${n.task_id}${claim.outcome === "stolen" ? " (taken by force; the previous holder is told)" : ""}.`;
  } else if (claim.outcome === "busy") {
    context = `AgentRecall: claim of task ${n.task_id} still pending (lease busy) — it binds at your next side-effect action; do not change files before that.`;
  } else {
    // MED-1: a refusal is never silent — the agent is told, and the sid is marked so its next side effect reads "lost" (G5).
    const h = claim.holder;
    context = `AgentRecall: claim REFUSED — task ${n.task_id} is held by live ${h?.host ?? "?"} ${h?.sid8 ?? "?"}; STOP and report to the human (only they may decide to force).`;
    try { updateActionMeta(sid, (cur) => cur ? { ...cur, claim_refused: { task_id: n.task_id, task_slug: n.slug, task_dir: taskDir(n.slug, n.task_id), ts: new Date(nowOf(opts)).toISOString() } } : null); } catch { /* best effort */ }
  }
  return { bound: claim.outcome !== "busy", nonce: n.nonce, action: "claim", claim, context };
}

/**
 * PostToolUse of `mcp__*__session_(start|end)` (dedicated SYNC matcher, N3): pull `claim_nonce: <16 base32>` out of the
 * tool_response, and bind it to the hook's `session_id`. A missing / expired / forged nonce, or one whose recorded
 * tool_use_id differs from this call's, is ignored.
 */
export function bindClaimFromHook(payload: Record<string, unknown>, opts: LeaseOpts = {}): BindResult {
  if (!resumeSupported()) return { bound: false, why: "resume is POSIX-only" }; // decision #80
  try {
    const tool = typeof payload["tool_name"] === "string" ? (payload["tool_name"] as string) : "";
    if (!SESSION_TOOL_RE.test(tool)) return { bound: false, why: "not a session tool" };
    const sid = safeSid(typeof payload["session_id"] === "string" ? (payload["session_id"] as string) : null);
    if (!sid) return { bound: false, why: "no session id" };
    const m = NONCE_IN_TEXT_RE.exec(toolResponseText(payload["tool_response"]));
    if (!m) return { bound: false, why: "no nonce" };
    const n = readNonce(m[1]);
    if (!n) return { bound: false, nonce: m[1], why: "unknown nonce" };
    const tuid = typeof payload["tool_use_id"] === "string" ? (payload["tool_use_id"] as string) : undefined;
    if (n.tool_use_id && tuid && n.tool_use_id !== tuid) return { bound: false, nonce: n.nonce, why: "tool_use_id mismatch" };
    return applyNonce(n, sid, "hook", opts);
  } catch (e) {
    recordHookFailure("claim-bind", e);
    return { bound: false, why: String(e) };
  }
}

/** Is `ancestor` on the parent chain of `pid` (≤ 8 levels)? */
function isAncestor(ancestor: number, pid: number, deps: LivenessDeps): boolean {
  let p = pid;
  for (let i = 0; i < 8 && p > 1; i++) {
    const info = readProcInfo(p, deps);
    if (!info) return false;
    if (info.ppid === ancestor) return true;
    if (info.ppid === p) return false;
    p = info.ppid;
  }
  return false;
}

/**
 * N3 fallback (2b): at a side-effect PreToolUse, consume unexpired, unbound nonces whose MCP pid descends from THIS
 * session's host pid. Nonces of other sessions (other host pid) are never touched; expired ones are deleted.
 */
export function consumePendingNonces(sid: string, opts: LeaseOpts & { via?: string } = {}): BindResult[] {
  const out: BindResult[] = [];
  try {
    let names: string[];
    try { names = fs.readdirSync(claimsDir()).filter((f) => f.endsWith(".json")); } catch { return out; }
    if (names.length === 0) return out;
    const meta = readActionMeta(sid);
    const deps = opts.deps ?? defaultLivenessDeps;
    for (const f of names.slice(0, 20)) {
      const n = readNonce(f.slice(0, -5));
      if (!n) continue;
      if (Date.parse(n.expires) < nowOf(opts)) { dropNonce(n.nonce); continue; }
      if (!meta?.host_pid || !isAncestor(meta.host_pid, n.mcp_pid, deps)) continue;
      out.push(applyNonce(n, sid, opts.via ?? "pretool", opts));
    }
  } catch (e) { recordHookFailure("claim-pretool", e); }
  return out;
}

// Metas bound before task_dir existed: the full module resolves their lease dir (lease-core handles the rest).
setTaskDirResolver((slug, taskId) => (validSlug(slug) && validTaskId(taskId) ? taskDir(slug, taskId) : null));

// ── MED-4: ONE lease step for every hook entry (light `ar-hook` and the full CLI) ──
const CONSUME_EVENTS: Readonly<Record<string, string>> = { PreToolUse: "pretool", UserPromptSubmit: "prompt", Stop: "stop" };

/**
 * Before ingest: a pending claim nonce of THIS host is bound first (LOW: the claim takes effect before the intent is
 * written). Events: PreToolUse, UserPromptSubmit, Stop (MED-1: not only side-effect PreToolUse). Never throws.
 */
export function leaseBeforeIngest(event: string, payload: Record<string, unknown>, opts: LeaseOpts = {}): BindResult[] {
  if (!resumeSupported()) return []; // decision #80: POSIX only
  const via = CONSUME_EVENTS[event];
  if (!via) return [];
  const sid = safeSid(typeof payload["session_id"] === "string" ? (payload["session_id"] as string) : process.env["CLAUDE_CODE_SESSION_ID"] ?? null);
  return sid ? consumePendingNonces(sid, { ...opts, via }) : [];
}

export interface LeaseStepOutcome { context?: string; warning?: string }

/**
 * After ingest: bind the claim of a session tool's PostToolUse (returns the additionalContext the hook prints), and turn
 * a "lost" renewal into a `lease_lost` record + warning. The deny decision itself is the redo guard's G5 (lane G).
 */
export function leaseAfterIngest(event: string, payload: Record<string, unknown>, ingest: { sid: string | null; meta: ActionLogMeta | null; lease?: RenewOutcome }, opts: LeaseOpts = {}): LeaseStepOutcome {
  if (!resumeSupported()) return {}; // decision #80
  try {
    const out: LeaseStepOutcome = {};
    const tool = typeof payload["tool_name"] === "string" ? (payload["tool_name"] as string) : "";
    if (event === "PostToolUse" && SESSION_TOOL_RE.test(tool)) {
      const r = bindClaimFromHook(payload, opts);
      if (r.context) out.context = r.context;
    }
    if (event === "PreToolUse" && ingest.sid && ingest.lease === "lost") out.warning = recordLeaseLost(ingest.sid, ingest.meta);
    return out;
  } catch (e) {
    recordHookFailure("lease-step", e);
    return {};
  }
}

/** The JSON a hook prints to hand `context` to the model (Claude Code hookSpecificOutput). */
export function hookContextJson(event: string, context: string): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: context } });
}

// ── lineage (read API for the redo guard, SPEC §2.6 修订 #26 / ADV-G2-redesign item 5) ──
/** Lease transitions that hand a task from one session to another (the guard's lineage edges). */
export { LINEAGE_TRANSITIONS }; // defined in lease-core (lane G reads the lineage from a task dir without this module)

export interface TaskLineage {
  task_id: string;
  slug: string;
  /** `task.json` sids: the root and every session that worked on the task (tentative-only sessions are removed, HIGH-2). */
  sids: string[];
  /** Raw lease history (≤ 10 newest entries): `{ts, ev, sid, prev?, reason?}`. */
  history: LeaseHistoryEntry[];
  /** sids ∪ the `sid`/`prev` of LINEAGE_TRANSITIONS entries newer than `withinMs` (default 30 days), liveness ignored. */
  lineage: string[];
}

/**
 * Stable read helper: the lineage of a task, located by id alone (scans `projects/<slug>/tasks/<id>`) or with its slug.
 * Read-only, never throws; null when the task has no record and no lease.
 */
export function readTaskLineage(taskId: string, slug?: string | null, opts: { now?: number; withinMs?: number } = {}): TaskLineage | null {
  try {
    if (!validTaskId(taskId)) return null;
    let s = slug && validSlug(slug) ? slug : null;
    if (!s) {
      let dirs: string[] = [];
      try { dirs = fs.readdirSync(projectsRootDir()); } catch { return null; }
      s = dirs.find((d) => validSlug(d) && fs.existsSync(path.join(projectsRootDir(), d, "tasks", taskId))) ?? null;
      if (!s) return null;
    }
    const l = readLineageAt(taskDir(s, taskId), opts); // one lineage computation (lease-core)
    if (!l) return null;
    const { sids, history } = l;
    const lineage = l.lineage;
    return { task_id: taskId, slug: s, sids, history, lineage };
  } catch (e) {
    recordHookFailure("task-lineage", e);
    return null;
  }
}
