/**
 * lease-core.ts — the light half of the lease store (agent-resume P2, SPEC §2.5 M4): types, timing table, atomic JSON
 * I/O and the per-event RENEWAL that runs on every hook event of a session bound to a task. It needs no project-path
 * resolution (the bound meta carries `task_dir`), so `ar-hook` can load it without the full lease module.
 * Importing this module registers the renewer with ingestHookEvent.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { recordHookFailure } from "./hook-health.js";
import { getRoot } from "../types.js";
import { acquireSidLock, appendActionRecord, isRotatedCopy, readActionMeta, readActionTail, safeSid, type ActionHost, type ActionLogMeta, type ActionRecordInput } from "./action-log.js";
import { lastLifecycleRecord, setLeaseRenewer, sidHasEnded, type RenewOutcome } from "./action-ingest.js";
import { defaultLivenessDeps, holderAlive, type LivenessDeps } from "./liveness.js";

/** Every timing rule of §2.5 in one table (extend = add a row). */
export const LEASE_TIMING = {
  /** Renewal throttle: a holder event rewrites the heartbeat at most once per minute (M4). */
  RENEW_THROTTLE_MS: 60_000,
  /** A tentative claim with no side effect for this long is weaker than a claim (§2.5 claim table row 4). */
  TENTATIVE_WEAK_MS: 10 * 60_000,
  /** After a `/clear` session_end, outsiders need force for this long (review 3 #2). */
  CLEAR_PENDING_MS: 5 * 60_000,
  /** A lease freed by an old clear-finalize may still be handed over this long after (review 3 #2). */
  CLEAR_RELEASE_GRACE_MS: 5_000,
  /** An unbound claim nonce expires after this long (§2.5 step 1). */
  NONCE_TTL_MS: 120_000,
} as const;

export type LeaseState = "tentative" | "held" | "yieldable" | "free";

export interface LeaseHolder {
  host: ActionHost;
  host_session_id: string;
  hostname: string;
  host_pid: number | null;
  host_pid_start: string | null;
}

export interface LeaseHistoryEntry { ts: string; ev: string; sid?: string; prev?: string; reason?: string }

export interface Lease {
  v: 1;
  task_id: string;
  slug: string;
  state: LeaseState;
  holder: LeaseHolder | null;
  acquired: string;
  heartbeat: string;
  yield_reason?: string;
  clear_pending_since?: string;
  history: LeaseHistoryEntry[];
}

export const HISTORY_MAX = 10;
const iso = (ms: number): string => new Date(ms).toISOString();

export function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
export function readJson<T>(file: string): T | null {
  try { const v = JSON.parse(fs.readFileSync(file, "utf-8")); return v && typeof v === "object" ? (v as T) : null; } catch { return null; }
}

export function readLeaseAt(dir: string): Lease | null { return readJson<Lease>(path.join(dir, "lease.json")); }

/** Read-modify-write `<dir>/lease.json` under the lock `<root>/.locks/<task_id>.lease`. */
export function mutateLeaseAt(dir: string, taskId: string, fn: (cur: Lease) => Lease | null): boolean {
  const release = acquireSidLock(taskId, "lease");
  if (!release) return false;
  try {
    const cur = readLeaseAt(dir);
    if (!cur) return false;
    const next = fn(cur);
    if (!next) return false;
    writeJsonAtomic(path.join(dir, "lease.json"), next);
    return true;
  } catch (e) { recordHookFailure("lease-mutate", e); return false; } finally { release(); }
}

let taskDirResolver: ((slug: string, taskId: string) => string | null) | null = null;
/** The full lease module plugs in project-path resolution for metas bound before `task_dir` was recorded. */
export function setTaskDirResolver(fn: ((slug: string, taskId: string) => string | null) | null): void { taskDirResolver = fn; }

/** The task id grammar (SPEC §3.1); task-lease re-exports it. */
export const TASK_ID_RE = /^t_\d{8}_[a-z2-7]{6}$|^t_legacy$/;

/** A recorded task dir is trusted only under THIS store's root and only for its own task id (LOW: root may move). */
function trustedTaskDir(dir: string | null | undefined, taskId: string): string | null {
  if (!dir || !path.isAbsolute(dir) || path.basename(dir) !== taskId) return null;
  const root = path.resolve(getRoot()) + path.sep;
  return path.resolve(dir).startsWith(root) ? dir : null;
}

/** The lease dir of a bound meta: `task_dir`, else the resolver (full module), else null. */
export function leaseDirOf(meta: Pick<ActionLogMeta, "task_id" | "task_slug" | "task_dir"> | null): string | null {
  if (!meta?.task_id || !TASK_ID_RE.test(meta.task_id)) return null;
  return trustedTaskDir(meta.task_dir, meta.task_id) ?? (meta.task_slug && taskDirResolver ? taskDirResolver(meta.task_slug, meta.task_id) : null);
}

/** Lease-history transitions that hand a task from one session to another (§2.5): their sid / prev are lineage. */
export const LINEAGE_TRANSITIONS: ReadonlySet<string> = new Set(["took-over-dead", "yielded", "stolen", "clear-handover"]);

/**
 * The lineage of a task from its DIRECTORY alone (lane G hot path: no project scan, no full lease module):
 * `task.json` sids ∪ the sid / prev of LINEAGE_TRANSITIONS entries newer than `withinMs` (default 30 days), liveness
 * ignored. null when the dir has neither a task record nor a lease. Never throws.
 */
export function readLineageAt(dir: string, opts: { now?: number; withinMs?: number } = {}): { sids: string[]; history: LeaseHistoryEntry[]; lineage: string[] } | null {
  try {
    const task = readJson<{ sids?: unknown }>(path.join(dir, "task.json"));
    const lease = readLeaseAt(dir);
    if (!task && !lease) return null;
    const sids = Array.isArray(task?.sids) ? (task!.sids as unknown[]).filter((x): x is string => typeof x === "string" && safeSid(x) !== null) : [];
    const history = Array.isArray(lease?.history) ? lease!.history : [];
    const cutoff = (opts.now ?? Date.now()) - (opts.withinMs ?? 30 * 86400000);
    const lineage = new Set(sids);
    for (const h of history) {
      if (!LINEAGE_TRANSITIONS.has(h.ev) || !(Date.parse(h.ts) >= cutoff)) continue;
      if (h.sid && safeSid(h.sid)) lineage.add(h.sid);
      if (h.prev && safeSid(h.prev)) lineage.add(h.prev);
    }
    return { sids, history, lineage: [...lineage] };
  } catch (e) { recordHookFailure("task-lineage", e); return null; }
}

/** The lease dir the redo guard reads for G5: the bound task's dir, else the dir of a REFUSED claim (MED-1). */
export function leaseDirForGuard(meta: ActionLogMeta | null): string | null {
  return leaseDirOf(meta) ?? refusedDirOf(meta)?.dir ?? null;
}

/** MED-1: the lease dir of a REFUSED claim (the sid is not bound; its next side effect must read "lost"). */
function refusedDirOf(meta: ActionLogMeta | null): { dir: string; taskId: string } | null {
  const r = meta?.claim_refused;
  if (!r || !TASK_ID_RE.test(r.task_id)) return null;
  const dir = trustedTaskDir(r.task_dir, r.task_id) ?? (r.task_slug && taskDirResolver ? taskDirResolver(r.task_slug, r.task_id) : null);
  return dir ? { dir, taskId: r.task_id } : null;
}

export interface HolderVerdict { alive: boolean; why: string; clearPending: boolean }

/**
 * ONE holder verdict (SPEC §2.5 table, N1/N2; seam review 3 LOW-3) for the claim table, lease renewal and the guard's
 * G5. Alive per lane A's holderAlive, with the holder "ended" when lane A's sidHasEnded says so (session_end last, or
 * finalized and not reopened) — read from the holder's meta and the newest 64 KB of its log. Plus the `/clear` pending
 * window: its last lifecycle record is `session_end reason=clear` < 5 min ago (or the finalizer marked
 * `clear_pending_since`) → `clearPending`, during which only the inheriting session or a forced claim may take it.
 */
export function holderVerdictAt(lease: Pick<Lease, "holder" | "heartbeat" | "clear_pending_since">, opts: { now?: () => number; deps?: LivenessDeps } = {}): HolderVerdict {
  const h = lease.holder;
  if (!h) return { alive: false, why: "no holder", clearPending: false };
  const now = (opts.now ?? Date.now)();
  const recs = safeSid(h.host_session_id) ? readActionTail(h.host_session_id) : [];
  const last = lastLifecycleRecord(recs);
  const meta = safeSid(h.host_session_id) ? readActionMeta(h.host_session_id) : null;
  const endedLast = last?.ev === "session_end";
  const clearTs = lease.clear_pending_since ? Date.parse(lease.clear_pending_since)
    : endedLast && last?.reason === "clear" ? Date.parse(last.ts) : NaN;
  if (Number.isFinite(clearTs) && now - clearTs < LEASE_TIMING.CLEAR_PENDING_MS) return { alive: false, why: "clear pending", clearPending: true };
  let lastTs: string | null = null;
  for (let i = recs.length - 1; i >= 0; i--) if (recs[i].ev !== "finalized" && recs[i].ev !== "guard" && !isRotatedCopy(recs[i])) { lastTs = recs[i].ts; break; }
  const hb = [lease.heartbeat, lastTs].filter((x): x is string => typeof x === "string" && Number.isFinite(Date.parse(x))).sort().pop() ?? lease.heartbeat;
  const deps: LivenessDeps = { ...(opts.deps ?? defaultLivenessDeps), now: () => now };
  const v = holderAlive({ ...h, heartbeat: hb }, sidHasEnded(meta, recs), deps);
  return { alive: v.alive, why: `row ${v.row}: ${v.why}`, clearPending: false };
}

/**
 * The other holder can be taken over (seam review 2 LOW-5 / review 3 LOW-3): the ONE holder verdict says not alive and
 * not in the /clear window — exactly when a claim succeeds as took-over-dead. Renewal reports "lost" otherwise; G5 says
 * "claim it" only then. Never throws (unknown → not dead).
 */
export function holderProvablyDead(lease: Pick<Lease, "holder" | "heartbeat" | "clear_pending_since">, opts: { now?: () => number; deps?: LivenessDeps } = {}): boolean {
  try {
    const v = holderVerdictAt(lease, opts);
    return Boolean(lease.holder) && !v.alive && !v.clearPending;
  } catch { return false; }
}

/** The claimant as the claim decision sees it. `null` fields = unknown (MCP path: no sid; no host found / start unreadable). */
export interface ClaimantIdentity { host_session_id: string | null; host_pid: number | null; host_pid_start: string | null }

/**
 * The own-rows of the claim table (decision #96 review): whose lease is it, as far as the claimant's identity tells?
 *   "sid"     — the same host session id (the hook path; claimLease always knows the sid);
 *   "process" — sid unknown, and the holder is the claimant's host process: pid + the SAME readable start (MCP path, HIGH-1);
 *   "unknown" — neither a sid nor a host process is known: it MAY be the claimant's own lease (only the hook can tell);
 *   null      — not the claimant's.
 * claimDecision, claimLabel and isOwnHolder all read ownership from here, so a label cannot drift from the decision.
 */
export type OwnRow = "sid" | "process" | "unknown" | null;
type HolderId = Pick<LeaseHolder, "host_session_id" | "host_pid" | "host_pid_start">;
/** Same host process: pid + a readable, equal start time (review 2 LOW: `/clear` keeps the process). */
export function sameHostProcess(h: HolderId, c: ClaimantIdentity): boolean {
  return h.host_pid != null && h.host_pid_start != null && c.host_pid === h.host_pid && c.host_pid_start === h.host_pid_start;
}
export function isOwnClaimant(h: HolderId, c: ClaimantIdentity): OwnRow {
  if (c.host_session_id !== null) return h.host_session_id === c.host_session_id ? "sid" : null;
  if (c.host_pid === null || c.host_pid_start === null) return "unknown";
  return sameHostProcess(h, c) ? "process" : null;
}

export type ClaimGrant = "claimed" | "self" | "took-over-dead" | "yielded" | "tentative-expired" | "clear-handover" | "stolen";
export type ClaimDecision =
  | { kind: "granted"; outcome: ClaimGrant }
  /** Refused unless forced (force:true with a reason): the holder is live, or a `/clear` hand-over to another process is pending. */
  | { kind: "needs-force"; reason: "clear-pending" | "held-by-live" }
  /** Would need force — unless the claimant IS the holder (own row "unknown"): only the hook, with the real sid, can decide. */
  | { kind: "undecided"; reason: "clear-pending" | "held-by-live" };
export interface ClaimDecisionInput {
  lease: Pick<Lease, "state" | "holder" | "acquired"> | null;
  claimant: ClaimantIdentity;
  now: number;
  /** force:true WITH a non-empty reason (a force without a reason is no force). */
  forced: boolean;
  /** The ONE holder verdict (holderVerdictAt); asked only when the lease names another holder. */
  verdict: () => Pick<HolderVerdict, "alive" | "clearPending">;
  /** Did the holder act (lane A's acted rule) since `sinceMs`? Asked only for a live tentative holder past TENTATIVE_WEAK_MS. */
  holderActedSince: (sid: string, sinceMs: number) => boolean;
}

/**
 * The claim table of §2.5 as ONE pure function (decision #96). `claimLease` (authoritative, under the lease lock) and
 * the MCP pre-check of `session_start({mode:"resume", claim:true})` both decide with it, so the pre-check refuses
 * exactly when the binding hook would. They had diverged: the pre-check refused every live holder, so a rate-limited
 * (`yieldable`) or weak tentative holder's task could not be taken over without force. Rows in precedence order:
 * free → claimed · own row "sid" → self · /clear pending → same host process inherits (clear-handover), else forced →
 * stolen, else needs force · own row "process" → self · holder dead → took-over-dead · yieldable → yielded · tentative
 * ≥ TENTATIVE_WEAK_MS without a side effect → tentative-expired · otherwise forced → stolen, else needs force. Where
 * force would be needed but the claimant's identity is unknown (own row "unknown"), the answer is `undecided`: the
 * pre-check is never stricter than the hook. Pure: the two lookups are injected and asked lazily.
 */
export function claimDecision(i: ClaimDecisionInput): ClaimDecision {
  const granted = (outcome: ClaimGrant): ClaimDecision => ({ kind: "granted", outcome });
  const l = i.lease;
  if (!l || !l.holder || l.state === "free") return granted("claimed");
  const h = l.holder, c = i.claimant;
  const own = isOwnClaimant(h, c);
  const refuse = (reason: "clear-pending" | "held-by-live"): ClaimDecision => (own === "unknown" ? { kind: "undecided", reason } : { kind: "needs-force", reason });
  if (own === "sid") return granted("self");
  const v = i.verdict();
  if (v.clearPending) return sameHostProcess(h, c) ? granted("clear-handover") : i.forced ? granted("stolen") : refuse("clear-pending");
  if (own === "process") return granted("self");
  if (!v.alive) return granted("took-over-dead");
  if (l.state === "yieldable") return granted("yielded");
  const acquiredMs = Date.parse(l.acquired);
  if (l.state === "tentative" && Number.isFinite(acquiredMs) && i.now - acquiredMs >= LEASE_TIMING.TENTATIVE_WEAK_MS && !i.holderActedSince(h.host_session_id, acquiredMs)) return granted("tentative-expired");
  return i.forced ? granted("stolen") : refuse("held-by-live");
}

/** Classes whose result is no side effect (a read never confirms a claim). */
const NON_EFFECT_CLS: ReadonlySet<string> = new Set(["read", "plan", "lifecycle"]);

/**
 * seam review 1 MED-3: the holder's side effect was ALLOWED by the redo guard (or the guard failed open) → its tentative
 * claim becomes held. Called by the guard after its decision, never for a deny/ask. Never throws.
 */
export function confirmTentativeClaim(sid: string, metaIn?: ActionLogMeta | null, opts: { now?: () => number } = {}): boolean {
  try {
    const meta = metaIn ?? readActionMeta(sid);
    if (!meta?.task_id) return false;
    const dir = leaseDirOf(meta);
    if (!dir) return false;
    const cur = readLeaseAt(dir);
    if (!cur || cur.state !== "tentative" || cur.holder?.host_session_id !== sid) return false;
    const t = iso((opts.now ?? Date.now)());
    return mutateLeaseAt(dir, meta.task_id, (l) => l.state === "tentative" && l.holder?.host_session_id === sid
      ? { ...l, state: "held", heartbeat: t, history: [...l.history, { ts: t, ev: "tentative-confirmed", sid }].slice(-HISTORY_MAX) } : null);
  } catch (e) {
    recordHookFailure("lease-confirm", e);
    return false;
  }
}

/** §2.5 lease-lost: write the `lease_lost` record; returns the warning line for stderr. */
export function recordLeaseLost(sid: string, meta: ActionLogMeta | null): string {
  const taskId = meta?.task_id ?? meta?.claim_refused?.task_id ?? "";
  const dir = leaseDirOf(meta) ?? refusedDirOf(meta)?.dir ?? null;
  const holder = dir ? readLeaseAt(dir)?.holder : null;
  appendActionRecord(sid, { ev: "lease_lost", x: { task_id: taskId, holder: holder?.host_session_id?.slice(0, 8) ?? "", ...(meta?.claim_refused ? { refused: 1 } : {}) } });
  return `[AgentRecall] task ${taskId} is now held by ${holder?.host ?? "another session"} ${holder?.host_session_id?.slice(0, 8) ?? ""}; stop working on it.`;
}

const OVERFLOW_RE = /(^|\s)Prompt is too long/;

/**
 * Mechanical renewal (M4) from the holder's own hook events, called by ingestHookEvent after the records are written:
 *  - every holder event refreshes the heartbeat, throttled to once per 60 s;
 *  - a side-effect intent turns a tentative claim into a held one (§3.2);
 *  - `api_fail rate_limit` / context overflow → yieldable (+ yield_reason); a later `turn_end` → held again.
 * Returns "lost" when the sid is bound to a task whose lease is held by someone else (lease-lost, §2.5).
 */
export function renewLeaseForEvent(sid: string, records: ActionRecordInput[], opts: { now?: () => number } = {}, metaIn?: ActionLogMeta | null): RenewOutcome {
  try {
    const meta = metaIn ?? readActionMeta(sid);
    if (!meta?.task_id) {
      // MED-1: a refused claimant keeps reading "lost" while that task is held by someone else.
      const rf = refusedDirOf(meta);
      if (!rf) return "none";
      const l = readLeaseAt(rf.dir);
      return l?.holder && l.holder.host_session_id !== sid && l.state !== "free" && !holderProvablyDead(l) ? "lost" : "none";
    }
    const dir = leaseDirOf(meta);
    if (!dir) return "none";
    const taskId = meta.task_id;
    const cur = readLeaseAt(dir);
    if (!cur || !cur.holder) return "none";
    // seam-2 LOW-5: a provably dead other holder is not "lost" (G5 tells the agent to claim it instead)
    if (cur.holder.host_session_id !== sid) return cur.state === "free" || holderProvablyDead(cur) ? "none" : "lost";
    const now = (opts.now ?? Date.now)();
    // seam review 1 MED-3: a bare intent no longer confirms a tentative claim (the guard has not decided yet — a denied
    // redo is not acting). Confirmation = confirmTentativeClaim after an allowing guard, or here a result / failure of a
    // side-effect call (it ran: e.g. an `ask` the human approved).
    const ran = records.some((r) => (r.ev === "result" || r.ev === "fail") && typeof r.cls === "string" && !NON_EFFECT_CLS.has(r.cls));
    const api = records.find((r) => r.ev === "api_fail");
    const yieldReason = api ? (api.reason === "rate_limit" ? "rate_limit" : api.reason === "invalid_request" && OVERFLOW_RE.test(api.err ?? "") ? "context_overflow" : null) : null;
    const turnEnd = records.some((r) => r.ev === "turn_end");
    let want: RenewOutcome = "none";
    if (yieldReason) want = "yieldable";
    else if (turnEnd && cur.state === "yieldable") want = "held";
    else if (ran && cur.state === "tentative") want = "confirmed";
    else if (records.length > 0 && now - Date.parse(cur.heartbeat) >= LEASE_TIMING.RENEW_THROTTLE_MS) want = "renewed";
    if (want === "none") return "none";
    const t = iso(now);
    const ok = mutateLeaseAt(dir, taskId, (l) => {
      if (!l.holder || l.holder.host_session_id !== sid) return null;
      const next: Lease = { ...l, heartbeat: t };
      if (want === "yieldable") { next.state = "yieldable"; next.yield_reason = yieldReason as string; next.history = [...l.history, { ts: t, ev: "yieldable", sid, reason: yieldReason as string }].slice(-HISTORY_MAX); }
      if (want === "held") { next.state = "held"; delete next.yield_reason; next.history = [...l.history, { ts: t, ev: "held-again", sid }].slice(-HISTORY_MAX); }
      if (want === "confirmed") { next.state = "held"; next.history = [...l.history, { ts: t, ev: "tentative-confirmed", sid }].slice(-HISTORY_MAX); }
      return next;
    });
    return ok ? want : "none";
  } catch (e) {
    recordHookFailure("lease-renew", e);
    return "none";
  }
}

// Loading this module turns on lease renewal inside ingestHookEvent (see action-ingest.ts setLeaseRenewer).
setLeaseRenewer((sid, records, meta) => renewLeaseForEvent(sid, records, {}, meta));
