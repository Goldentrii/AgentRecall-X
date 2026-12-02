/**
 * resume.ts — `session_start({mode:"resume"})`: the resume briefing, the handoff protocol and the VERIFY list
 * (agent-resume SPEC §2.1-§2.4, owner decisions #1/#2/#16).
 *
 * Data: the action log + meta of every sid of the task (lane A), the lease (task-lease.ts), the live workspace
 * fingerprint on the hook path. A "task" in P2 is the minimal per-session record of task-lease.ts: a candidate is a
 * finalized session whose end reason is not `normal` / `declared:done` (≤ 72 h), grouped with the sessions that later
 * claimed it. Full task objects (plan, done_when, implicit creation) are P3; their sections render as "none recorded".
 *
 * Read-only unless `claim` / `release` is set; then the ONLY write is the claim nonce (`writeClaimNonce`) — the lease
 * itself is changed by the hook that binds the nonce (H2).
 */
import * as os from "node:os";
import * as path from "node:path";
import { fenceMemory } from "../storage/content-guard.js";
import { readActionLog, readActionMeta, listActionLogSids, safeSid, isRotatedCopy, type ActionLogMeta, type ActionRecord, type WorkspaceFingerprint } from "../storage/action-log.js";
import { inferEndReason, computeOpenActions, hasActed, parseTranscriptText, TRANSCRIPT_TAIL_BYTES, type OpenAction } from "../storage/end-reason.js";
import { readFileTail } from "../storage/action-ingest.js";
// The VERIFY list generator lives in a light module so lane G's G3 reuses it on the hook path (seam review 1 LOW 11).
import { oneLine, verifyLines, type ResumeWrite } from "../storage/verify-lines.js";
export { verifyLines, pathOfWriteSummary } from "../storage/verify-lines.js";
import { isUnattendedRun } from "../storage/action-ingest.js";
import { fileSha, privatizePath } from "../storage/action-class.js";
import { captureWorkspaceFingerprint, gitRootsOf } from "../storage/workspace-fingerprint.js";
import { findHostProcess, type LivenessDeps } from "../storage/liveness.js";
import {
  TASK_ID_RE, taskIdForSid, readTaskRecord, readLease, leaseHolderVerdict, readWorktreeMarker, writeClaimNonce, taskDir, hasSideEffectSince,
  type Lease, type TaskRecord,
} from "../storage/task-lease.js";
import { claimDecision, isOwnClaimant, type ClaimantIdentity, type HolderVerdict } from "../storage/lease-core.js";
import { formatAgo } from "../storage/recency-index.js";
import { getRoot } from "../types.js";

// ── constants (tables; extend = add a row) ──────────────────────────────────
export const RESUME_MAX_CHARS = { hook: 9_500, text: 12_000 } as const;
export const RESUMABLE_MAX_AGE_MS = 72 * 60 * 60 * 1000;
/**
 * End reasons that are NOT resumable (SPEC §2.1 + orchestrator rule 2026-11-30): `cleared` because `/clear` hands the
 * task to the next session itself (decision #16); `possibly_live` is not finalized and never listed.
 */
export const NOT_RESUMABLE_END_REASONS: ReadonlySet<string> = new Set(["normal", "declared:done", "cleared", "possibly_live"]);
/** End reasons that are resumable ONLY when work is visibly unfinished: open / result-unknown actions or an unfinished declared plan. */
export const CONDITIONAL_END_REASONS: ReadonlySet<string> = new Set(["user_exit"]);
const PLAN_DONE = new Set(["done", "dropped", "x", "-"]);

/** Open or result-unknown actions of a sid's last finalize (counts in the finalized record; else recomputed). */
function sidHasOpenWork(sid: string): boolean {
  const recs = readActionLog(sid).records;
  const fin = [...recs].reverse().find((r) => r.ev === "finalized" && !(r.x && r.x["checkpoint"]));
  if (fin && (typeof fin.x?.["open"] === "number" || typeof fin.x?.["unknown"] === "number")) return Number(fin.x?.["open"] ?? 0) > 0 || Number(fin.x?.["unknown"] ?? 0) > 0;
  return computeOpenActions(recs).length > 0;
}

/** Unfinished work anywhere in the group's deciding members, or an unfinished declared plan. */
function hasUnfinishedWork(sids: string[], task: TaskRecord | null): boolean {
  if (task?.plan?.some((p) => !PLAN_DONE.has(String(p.status)))) return true;
  return sids.some(sidHasOpenWork);
}

/** Did this member act on the task: at least one side-effect intent that ran (lane A's acted rule, seam MED-3)? */
function memberActed(sid: string): boolean {
  // review 2 LOW: only a side effect counts — an explicit claim or a /clear hand-over with no action does not; nor does
  // a call the redo guard denied (it never ran).
  return hasActed(readActionLog(sid).records);
}

/** Does a group whose deciding session ended this way count as resumable? */
function endIsResumable(sids: string[], reason: string, task: TaskRecord | null): boolean {
  if (NOT_RESUMABLE_END_REASONS.has(reason)) return false;
  return CONDITIONAL_END_REASONS.has(reason) ? hasUnfinishedWork(sids, task) : true;
}
export const RESUME_SID_RE = /^[A-Za-z0-9_-]{1,80}$/;

/** Per-section caps in characters (SPEC §2.2 table). */
export const RESUME_SECTION_CAPS = {
  header: 350, protocol: 1300, goal: 450, plan: 1300, interrupted: 1000, end_reason: 250, workspace: 700,
  failed: 600, recent: 1500, last_instruction: 400, pointers: 400,
} as const;

/**
 * The handoff protocol, injected verbatim OUTSIDE the memory fence (SPEC §2.3, L7, decision #2). Seam review 1:
 * MED-4 — it names only APIs this release ships (the P3 `session_end({task:{plan}})` / `end_state:"done"` lines are
 * gone until P3 lands); LOW 10 — step 3 is rendered by the guard's ONE unattended rule (isUnattendedRun).
 */
export function resumeProtocolText(unattended: boolean = isUnattendedRun()): string {
  return [
    "HANDOFF PROTOCOL — you are resuming someone else's interrupted work.",
    "1 CLAIM FIRST (tentative). If the header says \"claim: held by you\" or \"tentative\", go on. Otherwise call",
    "  session_start({mode:\"resume\", task_id:\"<id>\", claim:true}). Held by a live holder → STOP and report.",
    "2 VERIFY WORKSPACE. Run the VERIFY list below (git status/log, file hashes, pgrep for orphans, remote state).",
    "  The workspace is the truth; this briefing is a lead. Where they disagree, the workspace wins — say so.",
    "3 RESTATE in <=6 lines: goal, what is VERIFIED done, the interrupted action and its verified state,",
    unattended
      ? "  your next step. Unattended run (AGENT_RECALL_RESUME_UNATTENDED=1 or claude -p): do not wait, go on to step 4."
      : "  your next step. Then WAIT for the human to confirm (skip only if AGENT_RECALL_RESUME_UNATTENDED=1 or claude -p).",
    "  Not this task? session_start({mode:\"resume\", release:true}) and stop.",
    "4 CHECK BEFORE REDO. Before repeating a step marked done or interrupted, check its effect exists.",
    "  Never re-run a side effect whose effect is present; if you cannot tell, ask. A redo guard may stop you.",
    "5 CONTINUE from the first unverified/undone plan item. Before you call it done, run the done_when checks and",
    "  show the evidence.",
  ].join("\n");
}
/** The interactive rendering (stable export; the briefing renders resumeProtocolText() for the current run). */
export const RESUME_PROTOCOL_TEXT = resumeProtocolText(false);

const UNVERIFIED_BANNER = "⚠ UNVERIFIED: below is memory, not fact. Run the VERIFY list before acting.";

// ── candidates ──────────────────────────────────────────────────────────────
export interface ResumeCandidate {
  task_id: string;
  slug: string;
  root_sid: string;
  /** Every sid of the task, oldest first. */
  sids: string[];
  /** The most recent sid that ended (the one whose interruption is being resumed). */
  last_sid: string;
  title: string;
  end_reason: string;
  ended_at: string;
  worktree: string | null;
  host: string;
  lease: Lease | null;
  task: TaskRecord | null;
}


function firstPrompt(sid: string): string {
  const r = readActionLog(sid).records.find((x) => x.ev === "prompt" && typeof x.in === "string" && !isRotatedCopy(x));
  return r?.in ?? "";
}

const endedAt = (m: ActionLogMeta): string => m.finalized_at ?? m.last_event ?? m.started;

export interface ListResumableOptions {
  slug?: string | null; gitRoot?: string | null; now?: number; maxAgeMs?: number; includeAll?: boolean;
  /** Only this task / only the task containing this sid (skips reading the other groups' logs). */
  taskId?: string; sid?: string;
}

/**
 * Resumable tasks of a project (slug, or the same main git root), newest first. A finalized session whose end reason
 * is not in NOT_RESUMABLE_END_REASONS is a candidate (derived task id); sessions bound to a task (meta.task_id) are
 * grouped under it, and the task's newest session decides its end reason. `includeAll` skips the age / end-reason
 * filter (explicit `task_id` / `sid` lookups).
 */
export function listResumableTasks(opts: ListResumableOptions = {}): ResumeCandidate[] {
  const now = opts.now ?? Date.now();
  const maxAge = opts.maxAgeMs ?? RESUMABLE_MAX_AGE_MS;
  const groups = new Map<string, { slug: string; metas: ActionLogMeta[]; task: TaskRecord | null }>();
  for (const sid of listActionLogSids()) {
    const m = readActionMeta(sid);
    if (!m) continue;
    const bound = m.task_id && m.task_slug && TASK_ID_RE.test(m.task_id) ? { id: m.task_id, slug: m.task_slug } : null;
    const slugOf = bound?.slug ?? m.project_slug ?? null;
    const sameProject = !opts.slug || slugOf === opts.slug || (Boolean(opts.gitRoot) && m.git_root === opts.gitRoot);
    if (!sameProject) continue;
    if (!bound && !m.finalized_at) continue; // live / unfinalized sessions are not candidates (the scan finalizes dead ones)
    const id = bound?.id ?? taskIdForSid(sid, m.started);
    const slug = slugOf ?? opts.slug ?? "";
    if (!slug) continue;
    const g = groups.get(id) ?? { slug, metas: [], task: null };
    if (bound && !g.task) { g.task = readTaskRecord(bound.slug, bound.id); g.slug = bound.slug; }
    g.metas.push(m);
    groups.set(id, g);
  }
  // A task record (P2 minimal) exists once a claim materialised it: it names every sid that worked on the task, also
  // sids whose lease was since released. Those sids are members of that task, never candidates of their own.
  const members = new Set<string>();
  for (const [id, g] of groups) {
    if (!g.task) g.task = readTaskRecord(g.slug, id);
    if (g.task) for (const s of g.task.sids) members.add(s);
  }
  const out: ResumeCandidate[] = [];
  for (const [id, g] of groups) {
    if (!g.task && g.metas.every((m) => members.has(m.sid))) continue;
    if (opts.taskId && id !== opts.taskId) continue;
    if (opts.sid && !g.metas.some((m) => m.sid === opts.sid) && !(g.task?.sids ?? []).includes(opts.sid)) continue;
    if (g.task?.status === "done") continue;
    // A task record names its sids; include root sessions whose meta was never bound (the interrupted original).
    const metas = [...g.metas];
    for (const s of g.task?.sids ?? []) if (!metas.some((m) => m.sid === s)) { const m = readActionMeta(s); if (m) metas.push(m); }
    metas.sort((a, b) => Date.parse(a.started) - Date.parse(b.started));
    const root = g.task?.root_sid ?? metas[0].sid;
    // HIGH-2: only the root and members that acted (a side-effect intent, or a confirmed held claim) decide the end
    // reason; a session that merely received a tentative claim at startup never does.
    const counting = metas.filter((m) => m.sid === root || memberActed(m.sid));
    const ended = counting.filter((m) => m.finalized_at).sort((a, b) => Date.parse(endedAt(a)) - Date.parse(endedAt(b)));
    const last = ended[ended.length - 1] ?? counting[counting.length - 1] ?? metas[metas.length - 1];
    if (!last) continue;
    const reason = last.end_reason ?? "unknown";
    if (!opts.includeAll) {
      if (!endIsResumable(counting.map((m) => m.sid), reason, g.task)) continue;
      if (now - Date.parse(endedAt(last)) > maxAge) continue;
    }
    out.push({
      task_id: id, slug: g.slug, root_sid: root, sids: metas.map((m) => m.sid), last_sid: last.sid,
      title: oneLine(g.task?.title || firstPrompt(root) || "(no prompt recorded)", 120), end_reason: reason, ended_at: endedAt(last),
      worktree: g.task?.worktree ?? metas[0].worktree ?? metas[0].git_root ?? null, host: last.host,
      lease: readLease(g.slug, id), task: g.task,
    });
  }
  return out.sort((a, b) => Date.parse(b.ended_at) - Date.parse(a.ended_at));
}

/** The caller's host process (MCP path: the server's parent = Claude Code, E-host §2) — identifies its own lease without a sid. */
export interface OwnHost { pid: number; start: string | null }

/** The caller as the claim table sees it: the hook sid when known; a host pid only with its readable start time (HIGH-1). */
export function claimantOf(ownSid?: string | null, ownHost?: OwnHost | null): ClaimantIdentity {
  const own = ownHost?.start ? ownHost : null;
  return { host_session_id: ownSid ? ownSid : null, host_pid: own?.pid ?? null, host_pid_start: own?.start ?? null };
}

/** Is `holder` the caller? The claim table's own rows (lease-core isOwnClaimant): by hook sid, else by host pid + start. */
export function isOwnHolder(holder: { host_session_id: string; host_pid: number | null; host_pid_start: string | null }, ownSid?: string | null, ownHost?: OwnHost | null): boolean {
  const row = isOwnClaimant(holder, claimantOf(ownSid, ownHost));
  return row === "sid" || row === "process";
}

/**
 * Header label of the lease as seen by the caller (`ownSid` on the hook path, `ownHost` on the MCP path). Decision #96
 * review: "yours" / "tentative" / "clear pending — yours" are claimDecision's own outcomes (self / clear-handover), so
 * the label can never say "yours" where the claim would be refused, or the reverse.
 */
export function claimLabel(c: ResumeCandidate, ownSid?: string | null, deps?: LivenessDeps, ownHost?: OwnHost | null): string {
  const l = c.lease;
  if (!l || !l.holder || l.state === "free") return "none";
  let memo: HolderVerdict | null = null;
  const verdict = (): HolderVerdict => (memo ??= leaseHolderVerdict(l, { deps }));
  const d = claimDecision({ lease: l, claimant: claimantOf(ownSid, ownHost), now: Date.now(), forced: false, verdict, holderActedSince: hasSideEffectSince });
  // review 2 LOW: same process, but the lease still names the pre-/clear sid (the hand-over did not happen).
  if (d.kind === "granted" && d.outcome === "clear-handover") return "clear pending — yours: claim:true to inherit";
  if (d.kind === "granted" && d.outcome === "self") return l.state === "tentative" ? "tentative" : "held by you";
  const v = verdict();
  if (v.clearPending) return `clear pending (${l.holder.host} ${l.holder.host_session_id.slice(0, 8)})`;
  if (!v.alive) return `held by dead ${l.holder.host} ${l.holder.host_session_id.slice(0, 8)} (claimable)`;
  return `${l.state === "yieldable" ? "yieldable by" : "held by live"} ${l.holder.host} ${l.holder.host_session_id.slice(0, 8)}`;
}

// ── briefing data ───────────────────────────────────────────────────────────
export interface ResumeStep { ts: string; ok: boolean; tool: string; in: string }
export type { ResumeWrite } from "../storage/verify-lines.js";

export interface ResumeData {
  task_id: string;
  title: string;
  goal: string;
  done_when: string[];
  plan: Array<{ text: string; status: "done" | "doing" | "todo" | "blocked"; evidence?: string }>;
  last_sid: string;
  host: string;
  end_reason: string;
  end_confidence: string;
  end_signals: string[];
  ended_ago: string;
  claim: string;
  open_actions: OpenAction[];
  /** Lane A fix round 1: unclosed intents of EARLIER turns (result unknown, never "in flight"). */
  unknown_actions?: OpenAction[];
  recent_writes: ResumeWrite[];
  ws_recorded?: WorkspaceFingerprint;
  ws_live?: WorkspaceFingerprint;
  failed: Array<{ tool: string; in: string; err: string }>;
  recent: ResumeStep[];
  last_prompt?: string;
  pointers: Array<[string, string]>;
  /** Extra unfenced lines after the header (claim nonce, /clear inheritance). */
  notes?: string[];
  /** cwd used to evaluate VERIFY commands live (hook path). */
  cwd?: string;
  /** Recorded repo root (worktree, else main root) of the interrupted session: repo-relative paths resolve here (MED-3). */
  repo_root?: string | null;
  live?: boolean;
}

const CLOSE_EVS = new Set(["result", "fail", "batch"]);

/** Assemble the briefing data of a candidate from the action logs of its sids. Read-only. */
export function buildResumeData(c: ResumeCandidate, opts: { ownSid?: string | null; ownHost?: OwnHost | null; live?: boolean; cwd?: string; now?: number; deps?: LivenessDeps } = {}): ResumeData {
  const now = opts.now ?? Date.now();
  const all: ActionRecord[] = [];
  for (const s of c.sids) for (const r of readActionLog(s).records) if (!isRotatedCopy(r)) all.push(r);
  all.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const lastMeta = readActionMeta(c.last_sid);
  const lastRecs = readActionLog(c.last_sid).records;
  const transcript = lastMeta?.transcript_path ? parseTranscriptText(readFileTail(lastMeta.transcript_path, TRANSCRIPT_TAIL_BYTES)) : [];
  const er = inferEndReason({ records: lastRecs, transcript, alive: false });
  const fin = [...lastRecs].reverse().find((r) => r.ev === "finalized" && !(r.x && r.x["checkpoint"]));
  const intents = new Map<string, ActionRecord>();
  for (const r of all) if (r.ev === "intent" && r.tool_use_id) intents.set(r.tool_use_id, r);

  const recent: ResumeStep[] = [];
  const failedBySha = new Map<string, { tool: string; in: string; err: string }>();
  const writes: ResumeWrite[] = [];
  for (const r of all) {
    if (!CLOSE_EVS.has(r.ev) || !r.tool_use_id) continue;
    const it = intents.get(r.tool_use_id);
    if (!it) continue;
    const ok = r.ev !== "fail" && !/\bis_error\b/.test(r.out ?? "");
    recent.push({ ts: r.ts, ok, tool: it.tool ?? r.tool ?? "?", in: it.in ?? "" });
    if (!ok) failedBySha.set(it.in_sha ?? `${it.tool}:${it.in}`, { tool: it.tool ?? "?", in: it.in ?? "", err: oneLine(r.err ?? r.out ?? "", 120) });
    if (ok && (it.cls === "file_write" || it.cls === "vcs")) writes.push({ tool: it.tool ?? "?", cls: it.cls, in: it.in ?? "", pre_sha: it.pre_sha, post_sha: r.post_sha });
  }
  const prompts = all.filter((r) => r.ev === "prompt" && r.in);
  const wsRec = [...lastRecs].reverse().find((r) => r.ws)?.ws;
  const pointers: Array<[string, string]> = [];
  if (c.task) { try { pointers.push(["task", privatizePath(taskDir(c.slug, c.task_id))]); } catch { /* invalid */ } }
  pointers.push(["action log", privatizePath(path.join(getRoot(), "action-log", `${c.last_sid}.jsonl`))]);
  if (lastMeta?.transcript_path) pointers.push(["transcript", privatizePath(lastMeta.transcript_path)]);

  // LOW (review): a lease taken by force is shown in the next briefing (SPEC §2.5 claim table, "stolen").
  const lastHist = c.lease?.history?.[c.lease.history.length - 1];
  const notes = lastHist?.ev === "stolen" ? [`⚠ lease stolen from ${(lastHist.prev ?? "?").slice(0, 8)} (${oneLine(lastHist.reason ?? "no reason", 120)}) by ${(lastHist.sid ?? "?").slice(0, 8)} at ${lastHist.ts.slice(0, 16)}`] : [];
  return {
    ...(notes.length ? { notes } : {}),
    task_id: c.task_id, title: c.title, goal: oneLine(firstPrompt(c.root_sid), 300), done_when: [], plan: [],
    last_sid: c.last_sid, host: c.host,
    end_reason: lastMeta?.end_reason ?? er.end_reason,
    end_confidence: typeof fin?.x?.["confidence"] === "string" ? (fin.x["confidence"] as string) : er.confidence,
    end_signals: (Array.isArray(fin?.x?.["signals"]) ? (fin!.x!["signals"] as string[]) : lastMeta?.end_signals ?? er.signals).slice(0, 6),
    ended_ago: formatAgo(c.ended_at, now),
    claim: claimLabel(c, opts.ownSid, opts.deps, opts.ownHost),
    open_actions: er.open_actions.slice(0, 3),
    unknown_actions: (er.unknown_actions ?? []).slice(0, 3),
    recent_writes: writes.slice(-3),
    ...(wsRec ? { ws_recorded: wsRec } : {}),
    ...(opts.live && opts.cwd ? { ws_live: captureWorkspaceFingerprint(opts.cwd) } : {}),
    failed: [...failedBySha.values()].slice(-5),
    recent: recent.slice(-12),
    ...(prompts.length ? { last_prompt: prompts[prompts.length - 1].in } : {}),
    pointers,
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    repo_root: lastMeta?.worktree ?? lastMeta?.git_root ?? null,
    live: Boolean(opts.live),
  };
}

// ── render (§2.2) ───────────────────────────────────────────────────────────
type SectionKey = "hard" | "goal" | "plan" | "interrupted" | "end" | "workspace" | "failed" | "recent" | "last" | "pointers";
interface Sec { key: SectionKey; title: string; lines: string[] }

function capLines(lines: string[], cap: number, fromStart = false): string[] {
  const out = lines.map((l) => (l.length > cap ? l.slice(0, cap - 1) + "…" : l));
  const size = (ls: string[]) => ls.join("\n").length;
  while (out.length > 0 && size(out) > cap) { if (fromStart) out.shift(); else out.pop(); }
  return out;
}

function wsLine(ws: WorkspaceFingerprint): string {
  if (ws.timeout) return "timeout";
  if (ws.error) return ws.error;
  return `branch ${ws.branch ?? "?"} · HEAD ${(ws.head ?? "?").slice(0, 12)} · dirty ${ws.dirty_count ?? "?"}${ws.ahead !== undefined ? ` · ahead ${ws.ahead}/behind ${ws.behind ?? 0}` : ""}`;
}

function sections(d: ResumeData, hardRuleLines: string[]): Sec[] {
  const C = RESUME_SECTION_CAPS;
  const plan = d.plan.length === 0
    ? ["(no plan recorded — task plans arrive with P3 task objects; derive the next step from the last instruction and the recent steps)"]
    : (() => {
      const done = d.plan.filter((p) => p.status === "done");
      const rest = d.plan.filter((p) => p.status !== "done");
      const mark = { done: "[x]", doing: "[~]", todo: "[ ]", blocked: "[!]" } as const;
      const fmt = (p: ResumeData["plan"][number]) => `${mark[p.status]} ${oneLine(p.text, 140)}${p.status === "done" ? " (declared, not verified)" : ""}${p.evidence ? ` — evidence: ${oneLine(p.evidence, 80)}` : ""}`;
      const doneLines = done.length > 5 ? [`[x] ${done.length} items declared done (not verified)`] : done.map(fmt);
      return [...doneLines, ...rest.slice(0, 15).map(fmt)];
    })();
  const vl = verifyLines(d.open_actions, d.recent_writes, { cwd: d.cwd, live: d.live, unknown: d.unknown_actions, repoRoot: d.repo_root });
  const ws: string[] = [];
  if (d.ws_recorded) ws.push(`recorded: ${wsLine(d.ws_recorded)}`);
  if (d.ws_live) {
    ws.push(`live now: ${wsLine(d.ws_live)}`);
    if (d.ws_recorded) {
      const drift = (["branch", "head", "dirty_count"] as const).filter((k) => d.ws_recorded![k] !== undefined && d.ws_live![k] !== undefined && d.ws_recorded![k] !== d.ws_live![k]);
      for (const k of drift) ws.push(`DRIFT: ${k} ${String(d.ws_recorded[k]).slice(0, 12)} → ${String(d.ws_live[k]).slice(0, 12)}`);
    }
  } else ws.push("live: not checked here — run git status -sb; git log -3 --oneline");
  return [
    { key: "hard", title: "", lines: [...hardRuleLines] }, // a copy: the drop loop pops lines
    { key: "goal", title: "GOAL", lines: capLines([`goal: ${d.goal || d.title}`, ...d.done_when.slice(0, 3).map((x) => `done when: ${oneLine(x, 140)}`)], C.goal) },
    { key: "plan", title: "PLAN", lines: capLines(plan, C.plan) },
    { key: "interrupted", title: "INTERRUPTED ACTIONS + VERIFY", lines: capLines(vl.length ? vl : ["(no open action — the session ended between tool calls)", "git status -sb; git log -3 --oneline"], C.interrupted) },
    { key: "end", title: "END REASON", lines: capLines([`${d.end_reason} (${d.end_confidence}) — signals: ${d.end_signals.join(", ") || "none"}`], C.end_reason) },
    { key: "workspace", title: "WORKSPACE", lines: capLines(ws, C.workspace) },
    { key: "failed", title: "FAILED PATHS", lines: capLines(d.failed.map((f) => `✗ ${f.tool} ${oneLine(f.in, 80)} — ${f.err}`), C.failed) },
    { key: "recent", title: "RECENT STEPS (oldest first)", lines: capLines(d.recent.map((s) => `${s.ts.slice(11, 16)} ${s.ok ? "✓" : "✗"} ${s.tool} ${oneLine(s.in, 90)}`), C.recent, true) },
    { key: "last", title: "LAST USER INSTRUCTION", lines: d.last_prompt ? capLines([oneLine(d.last_prompt, 390)], C.last_instruction) : [] },
    { key: "pointers", title: "POINTERS", lines: capLines(d.pointers.map(([k, v]) => `${k}: ${v}`), C.pointers) },
  ];
}

/** Drop order when over the total cap (SPEC §2.2): 8 → 7 → done plan items → 10 → 9 → 1a. 0/1/2/4/5 never. */
const DROP_ORDER: ReadonlyArray<SectionKey | "plan-done"> = ["recent", "failed", "plan-done", "pointers", "last", "hard"];
const DROP_LABEL: Record<string, string> = { recent: "recent steps", failed: "failed paths", "plan-done": "done plan items", pointers: "pointers", last: "last instruction", hard: "HARD RULES" };

export interface RenderResumeOptions {
  format?: "text" | "hook"; hardRuleLines?: string[];
  /** Unattended run? Default: this process's env (right in a hook). The MCP path passes the hook-stamped meta flag. */
  unattended?: boolean;
}
export interface RenderedResume { text: string; cut: boolean; dropped: string[]; hiddenHardRules: number }

/**
 * header + banner (unfenced) → protocol (unfenced) → ONE memory fence around sections 1a-10 → HARD RULES overflow line.
 * Over the cap (hook 9,500 / text 12,000 characters) sections are dropped in DROP_ORDER; the last fenced line then says so.
 */
export function renderResumeBriefing(d: ResumeData, opts: RenderResumeOptions = {}): RenderedResume {
  const max = RESUME_MAX_CHARS[opts.format ?? "text"];
  // LOW (review): the UNVERIFIED banner is never dropped — only line 1 is shortened to keep section 0 within its cap.
  const line1 = `AgentRecall RESUME — task ${d.task_id} · ${oneLine(d.title, 90)} · last sid ${d.last_sid.slice(0, 8)} (${d.host}) · ended ${d.end_reason} ${d.ended_ago} · claim: ${d.claim}`;
  const room = RESUME_SECTION_CAPS.header - UNVERIFIED_BANNER.length - 1;
  const header = [line1.length > room ? line1.slice(0, room - 1) + "…" : line1, UNVERIFIED_BANNER];
  const notes = (d.notes ?? []).map((n) => oneLine(n, 200));
  const secs = sections(d, opts.hardRuleLines ?? []);
  const hardTotal = secs[0].lines.filter((l) => /^\s+\[P\d\]/.test(l)).length;
  const dropped: string[] = [];
  let hiddenHard = 0;
  const assemble = (cut: boolean): string => {
    const body: string[] = [];
    for (const s of secs) {
      if (s.lines.length === 0) continue;
      if (s.title) body.push("", `## ${s.title}`);
      body.push(...s.lines);
    }
    if (cut) body.push("", `… resume briefing cut to ${max} characters (dropped: ${dropped.join(", ")}); call session_start({mode:"resume"}) without format, or recall(), for more.`);
    const overflow = hiddenHard > 0 ? [`⛔ ${hiddenHard} more HARD RULE${hiddenHard === 1 ? "" : "S"} did not fit; call session_start() to load them all.`] : [];
    return [...header, ...notes, "", resumeProtocolText(opts.unattended ?? isUnattendedRun()), fenceMemory(body.join("\n").replace(/^\n+/, "")), ...overflow].join("\n");
  };
  let text = assemble(false);
  for (const step of DROP_ORDER) {
    if (text.length <= max) break;
    if (step === "plan-done") {
      const s = secs.find((x) => x.key === "plan")!;
      const before = s.lines.length;
      s.lines = s.lines.filter((l) => !l.startsWith("[x]"));
      if (s.lines.length !== before) { dropped.push(DROP_LABEL[step]); text = assemble(true); }
      continue;
    }
    const s = secs.find((x) => x.key === step)!;
    if (s.lines.length === 0) continue;
    dropped.push(DROP_LABEL[step]);
    const fromStart = step === "recent";
    while (s.lines.length > 0 && text.length > max) {
      if (fromStart) s.lines.shift(); else s.lines.pop();
      if (step === "hard") hiddenHard = hardTotal - s.lines.filter((l) => /^\s+\[P\d\]/.test(l)).length;
      text = assemble(true);
    }
  }
  return { text, cut: dropped.length > 0, dropped, hiddenHardRules: hiddenHard };
}

// ── entry: session_start({mode:"resume"}) ───────────────────────────────────
export interface ResumeInput {
  /** Resolved project slug (the caller resolves "auto"). */
  slug: string;
  task_id?: string;
  sid?: string;
  claim?: boolean;
  release?: boolean;
  force?: boolean;
  reason?: string;
  format?: "text" | "hook";
  /** The caller's own host session id when known (hook path); the MCP path does not know it. */
  ownSid?: string | null;
  /** MCP path: the caller's host process (HIGH-1); only changes the claim label. */
  ownHost?: OwnHost | null;
  cwd?: string;
  /** Hook path: run git / hash checks inline. */
  live?: boolean;
  /** `_meta["claudecode/toolUseId"]` of the MCP call. */
  toolUseId?: string;
  /** false = no AgentRecall hook ever ran for this host (claim cannot bind → degraded); undefined = unknown (hook path). */
  hooksActive?: boolean;
  hardRuleLines?: string[];
  now?: number;
  deps?: LivenessDeps;
  env?: NodeJS.ProcessEnv;
}

export interface ResumeOutput {
  kind: "briefing" | "candidates" | "none" | "error";
  text: string;
  task_id?: string;
  claim_nonce?: string;
  candidates?: ResumeCandidate[];
  cut?: boolean;
}

const err = (error: string, agent_instruction: string): ResumeOutput => ({ kind: "error", text: JSON.stringify({ error, agent_instruction }) });

function mainGitRoot(cwd: string | undefined): string | null {
  if (!cwd) return null;
  const r = gitRootsOf(cwd);
  if (!r) return null;
  return path.basename(r.commonDir) === ".git" ? path.dirname(r.commonDir) : r.commonDir;
}

/**
 * Selection order (SPEC §2.1): explicit task_id → sid → AGENT_RECALL_TASK_ID → own sid's bound task → worktree marker →
 * the single resumable task of the project. Several candidates and no selector → a list of ≤ 5, never an auto-pick.
 */
export function selectResumeTask(input: ResumeInput): { chosen?: ResumeCandidate; candidates: ResumeCandidate[]; error?: ResumeOutput } {
  const env = input.env ?? process.env;
  const gitRoot = mainGitRoot(input.cwd);
  const recent = listResumableTasks({ slug: input.slug, gitRoot, now: input.now });
  const byId = (id: string) => recent.find((c) => c.task_id === id) ?? listResumableTasks({ slug: input.slug, gitRoot, now: input.now, includeAll: true, taskId: id })[0];
  if (input.task_id) {
    const c = byId(input.task_id);
    return c ? { chosen: c, candidates: recent } : { candidates: recent, error: err(`no task ${input.task_id} in project ${input.slug}`, "call session_start({mode:\"resume\"}) without task_id to list the resumable tasks") };
  }
  if (input.sid) {
    const c = recent.find((x) => x.sids.includes(input.sid!)) ?? listResumableTasks({ slug: input.slug, gitRoot, now: input.now, includeAll: true, sid: input.sid })[0];
    return c ? { chosen: c, candidates: recent } : { candidates: recent, error: err(`no finalized session ${input.sid} in project ${input.slug}`, "call session_start({mode:\"resume\"}) without sid to list the resumable tasks") };
  }
  const envId = (env["AGENT_RECALL_TASK_ID"] ?? "").trim();
  if (envId && TASK_ID_RE.test(envId)) { const c = byId(envId); if (c) return { chosen: c, candidates: recent }; }
  if (input.ownSid) {
    const m = readActionMeta(input.ownSid);
    if (m?.task_id) { const c = byId(m.task_id); if (c) return { chosen: c, candidates: recent }; }
  }
  if (input.cwd) {
    const mk = readWorktreeMarker(input.cwd);
    if (mk) { const c = recent.find((x) => x.task_id === mk.task_id); if (c) return { chosen: c, candidates: recent }; }
  }
  return recent.length === 1 ? { chosen: recent[0], candidates: recent } : { candidates: recent };
}

/**
 * review 3 LOW: the MCP server's host process (Claude Code / Codex), found by the hooks' parent-chain walk from
 * `startPid` — once per process: the host never changes (`/clear` keeps both processes) and the walk can spawn up
 * to 8 `ps` on macOS.
 */
let ownHostCache: { value: OwnHost | null } | null = null;
export function resolveOwnHost(startPid: number = process.ppid, deps?: LivenessDeps): OwnHost | null {
  if (ownHostCache) return ownHostCache.value;
  const hp = findHostProcess(startPid, deps);
  ownHostCache = { value: hp ? { pid: hp.pid, start: hp.start } : null };
  return ownHostCache.value;
}
/** TEST ONLY. */
export function _resetOwnHostCacheForTests(): void { ownHostCache = null; }

/**
 * seam-2 LOW-6: is the host process unattended? The newest meta of this host carries the flag its hooks stamped (they
 * see CLAUDE_CODE_ENTRYPOINT; an MCP server may not). No such meta → this process's env.
 */
function unattendedForHost(own: OwnHost | null | undefined): boolean {
  if (own?.start) {
    let best: ActionLogMeta | null = null;
    for (const sid of listActionLogSids()) {
      const m = readActionMeta(sid);
      if (m?.host_pid === own.pid && m.host_pid_start === own.start && (m.unattended === 0 || m.unattended === 1) && (!best || m.last_event > best.last_event)) best = m;
    }
    if (best) return best.unattended === 1;
  }
  return isUnattendedRun();
}

/**
 * MED-4: are the NEW AgentRecall hooks live in this host process? (MCP path; undefined when unknowable.) Seam review 1
 * HIGH: "some hook recorded this host" is not enough — the 3.6.1 registration (full-CLI hook-start / hook-pretool /
 * hook-end) records sessions too but can never bind a claim. Evidence = a meta of this host that `ar-hook` marked.
 */
export function hooksSeenForHost(own: OwnHost | null | undefined): boolean | undefined {
  if (!own?.start) return undefined;
  for (const sid of listActionLogSids()) {
    const m = readActionMeta(sid);
    if (m?.host_pid === own.pid && m.host_pid_start === own.start && m.ar_hook === 1) return true;
  }
  return false;
}

/** One candidate line (≤ ~160 chars). */
export function candidateLine(c: ResumeCandidate, now: number = Date.now(), ownSid?: string | null, ownHost?: OwnHost | null): string {
  return `${c.task_id} · "${oneLine(c.title, 60)}" · ${c.end_reason} ${formatAgo(c.ended_at, now)} · claim: ${claimLabel(c, ownSid, undefined, ownHost)}`;
}

export function sessionStartResume(input: ResumeInput): ResumeOutput {
  if (input.task_id !== undefined && !TASK_ID_RE.test(input.task_id)) return err("invalid task_id", "pass a task id like t_20261130_abcdef from the candidate list, or omit task_id");
  if (input.sid !== undefined && !RESUME_SID_RE.test(input.sid)) return err("invalid sid", "pass a session id of letters, digits, '-' or '_' (≤ 80), or omit sid");
  if (input.claim && input.release) return err("claim and release are exclusive", "pass claim:true to take the task, or release:true to drop it — not both");
  if (input.force && !(input.reason ?? "").trim()) return err("force needs a reason", "add reason:\"<why you take a task a live agent holds>\", or drop force");
  const now = input.now ?? Date.now();
  const sel = selectResumeTask(input);
  if (sel.error) return sel.error;
  const c = sel.chosen;
  if (!c) {
    if (input.claim || input.release) return err(sel.candidates.length ? "several resumable tasks — name one" : "nothing to claim or release", "call session_start({mode:\"resume\"}) to list candidates, then pass task_id");
    if (sel.candidates.length === 0) {
      return { kind: "none", text: `AgentRecall RESUME — nothing to resume in ${input.slug} (no interrupted task in the last 72 h). Call session_start() for the normal briefing.`, candidates: [] };
    }
    const lines = sel.candidates.slice(0, 5).map((x) => `- ${candidateLine(x, now, input.ownSid, input.ownHost)}`);
    return {
      kind: "candidates",
      text: [`AgentRecall RESUME — ${sel.candidates.length} resumable task${sel.candidates.length === 1 ? "" : "s"} in ${input.slug}; pick one: session_start({mode:"resume", task_id:"<id>"})`,
        fenceMemory(lines.join("\n")), ...(sel.candidates.length > 5 ? [`… +${sel.candidates.length - 5} more`] : [])].join("\n"),
      candidates: sel.candidates,
    };
  }
  const data = buildResumeData(c, { ownSid: input.ownSid, ownHost: input.ownHost, live: input.live, cwd: input.cwd, now, deps: input.deps });
  let nonce: string | undefined;
  if (input.claim && c.lease?.holder && c.lease.state !== "free") {
    // MED-1: pre-refuse a claim the binding hook would refuse anyway (the hook stays authoritative). Decision #96: with
    // the SAME claim table (claimDecision) the hook's claimLease runs — refused only when that table says "needs force".
    // Review MED: with neither a sid nor a host (no host found / start unreadable) the caller may BE the holder — the
    // table says "undecided", and the nonce is written so the hook (with the real sid) decides, loudly.
    const lease = c.lease;
    const d = claimDecision({
      lease, now,
      claimant: claimantOf(input.ownSid, input.ownHost),
      forced: input.force === true && (input.reason ?? "").trim().length > 0,
      verdict: () => leaseHolderVerdict(lease, { deps: input.deps, now: () => now }),
      holderActedSince: hasSideEffectSince,
    });
    if (d.kind === "needs-force") {
      const h = lease.holder!;
      return err(`task ${c.task_id} is ${d.reason === "clear-pending" ? "being handed over by /clear in" : "held by live"} ${h.host} ${h.host_session_id.slice(0, 8)}`,
        "STOP and report to the human; do not work on this task. Only if the human agrees, call session_start({mode:\"resume\", task_id, claim:true, force:true, reason:\"…\"}).");
    }
  }
  if ((input.claim || input.release) && input.hooksActive === false) {
    // MED-4 / SPEC §2.5 step 6: without hooks nothing can bind a nonce — say so instead of "pending".
    data.notes = [`claim: degraded — claim cannot take effect: AgentRecall hooks are not registered in this host (ar hook-settings shows the block). Continue read-only, or ask the human.`, ...(data.notes ?? [])];
  } else if (input.claim || input.release) {
    try {
      const n = writeClaimNonce({
        action: input.release ? "release" : "claim", task_id: c.task_id, slug: c.slug, root_sid: c.root_sid, title: c.title, worktree: c.worktree,
        ...(input.force ? { force: true, reason: input.reason } : {}), ...(input.toolUseId ? { tool_use_id: input.toolUseId } : {}), now,
      });
      nonce = n.nonce;
      // review 3 LOW: ownHost === null = the MCP side found no Claude Code / Codex host — a hookless host never binds.
      const caveat = input.ownHost === null ? " (only if this host runs AgentRecall hooks)" : "";
      data.notes = [`claim_nonce: ${n.nonce} (pending — bound by the PostToolUse hook of this call, else by your next side-effect action within 120 s)${caveat}`, ...(data.notes ?? [])];
    } catch (e) {
      return err(`could not record the ${input.release ? "release" : "claim"}: ${String(e).slice(0, 120)}`, "retry once; if it fails again, continue read-only and tell the human");
    }
  }
  const r = renderResumeBriefing(data, { format: input.format, hardRuleLines: input.hardRuleLines, unattended: unattendedForHost(input.ownHost) });
  return { kind: "briefing", text: r.text, task_id: c.task_id, ...(nonce ? { claim_nonce: nonce } : {}), candidates: sel.candidates, cut: r.cut };
}

/** The ≤ 3-line RESUMABLE pointer appended to the startup cards briefing (decision #1). */
export function resumablePointerLines(cands: ResumeCandidate[], opts: { tentative?: ResumeCandidate; now?: number; ownSid?: string | null } = {}): string[] {
  const now = opts.now ?? Date.now();
  if (opts.tentative) {
    return [
      "RESUMABLE (tentatively claimed for this session) — run session_start({mode:\"resume\"}) for the briefing, or release:true to decline",
      `  ${candidateLine(opts.tentative, now, opts.ownSid)}`,
    ];
  }
  if (cands.length === 0) return [];
  const shown = cands.slice(0, 2).map((c) => `  ${candidateLine(c, now, opts.ownSid)}`);
  const more = cands.length - shown.length;
  if (more > 0) shown[shown.length - 1] += ` (+${more} more)`;
  return [`RESUMABLE: ${cands.length} interrupted task${cands.length === 1 ? "" : "s"} here (≤ 72 h) — session_start({mode:"resume", task_id:"<id>"}) for the briefing:`, ...shown];
}

/**
 * MED-7: `claude --resume` right after a SIGKILL — the sid was never finalized (the scan skips the resuming sid, the
 * dedupe lock skips the scan). Judge the life BEFORE the newest `session_start(resume)` record as dead (alive:false) and,
 * if that is resumable, return the sid as its own candidate.
 */
export function candidateForInterruptedSid(sid: string, slug: string): ResumeCandidate | null {
  const m = safeSid(sid) ? readActionMeta(sid) : null;
  if (!m || m.finalized_at) return null;
  const recs = readActionLog(sid).records.filter((r) => !isRotatedCopy(r));
  let cut = recs.length;
  for (let i = recs.length - 1; i >= 0; i--) if (recs[i].ev === "session_start" && recs[i].reason === "resume") { cut = i; break; }
  const before = recs.slice(0, cut);
  if (!before.some((r) => r.ev === "prompt" || r.ev === "intent")) return null;
  const er = inferEndReason({ records: before, alive: false });
  if (!endIsResumable([sid], er.end_reason, null) || (CONDITIONAL_END_REASONS.has(er.end_reason) && er.open_actions.length + (er.unknown_actions ?? []).length === 0)) return null;
  const id = m.task_id && TASK_ID_RE.test(m.task_id) ? m.task_id : taskIdForSid(sid, m.started);
  const taskSlug = m.task_slug ?? m.project_slug ?? slug;
  return {
    task_id: id, slug: taskSlug, root_sid: sid, sids: [sid], last_sid: sid,
    title: oneLine(firstPrompt(sid) || "(no prompt recorded)", 120), end_reason: er.end_reason, ended_at: before[before.length - 1]?.ts ?? m.last_event,
    worktree: m.worktree ?? m.git_root ?? null, host: m.host, lease: readLease(taskSlug, id), task: readTaskRecord(taskSlug, id),
  };
}

/** Is the sid's own finalized session resumable (end reason not normal / declared:done)? */
export function sidIsResumable(sid: string): boolean {
  const m = safeSid(sid) ? readActionMeta(sid) : null;
  return Boolean(m?.finalized_at && m.end_reason && endIsResumable([sid], m.end_reason, m.task_id && m.task_slug ? readTaskRecord(m.task_slug, m.task_id) : null));
}

