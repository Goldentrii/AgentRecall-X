/**
 * finalize.ts — agent-resume §1.6: the session finalizer (archive → card → recency → consolidation → WM delete),
 * moved OUT of the Stop hook (F1: Stop fires per turn and the old first-Stop lock froze everything at turn 1).
 *
 * Triggers: SessionEnd hook (detached `ar finalize <sid>`), the hook-start scan (dead holders, ≤ 3 per run,
 * ≤ 1 s), `ar finalize <sid>|--all [--force]`. A sid is finalized at most once per "life": a later
 * session_start(resume)/prompt re-opens it and the next finalize writes `--r<rev>` artifacts (never overwrites).
 */
import * as path from "node:path";
import * as core from "agent-recall-core";
import { readTranscriptByPath, resolveSessionProject } from "./transcript-reader.js";

export type FinalizeStatus = "finalized" | "checkpoint" | "alive" | "locked" | "already" | "no-log" | "bad-sid" | "unchanged" | "unsupported";

export interface FinalizeResult {
  sid: string;
  status: FinalizeStatus;
  end_reason?: string;
  archive?: string;
  card?: string;
  slug?: string;
  why?: string;
}

export interface FinalizeOptions {
  /** Finalize even when the holder looks alive (operator override). */
  force?: boolean;
  /** P3 save-intent checkpoint from the Stop hook: archive now, do not mark finalized, keep WM. */
  checkpoint?: boolean;
  /** Explicit --project override (wins over the resolver, as in the old hook-end). */
  project?: string;
  /** Skip the workspace fingerprint (hook-start scan path: bounded by its 1 s budget; fix round 1 M3). */
  noFingerprint?: boolean;
  deps?: core.LivenessDeps;
}

/** finalized (not checkpoint) record after which no session_start / prompt appeared. */
function isClosed(records: core.ActionRecord[]): boolean {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (core.isRotatedCopy(r)) continue; // fix round 1 M1
    if (r.ev === "session_start" || r.ev === "prompt") return false;
    if (r.ev === "finalized" && !(r.x && r.x["checkpoint"])) return true;
  }
  return false;
}

/** A checkpoint already taken after the last prompt → nothing new to archive. */
function checkpointIsCurrent(records: core.ActionRecord[]): boolean {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (core.isRotatedCopy(r)) continue;
    if (r.ev === "prompt") return false;
    if (r.ev === "finalized") return true;
  }
  return false;
}

export function finalizeSession(sidIn: string, opts: FinalizeOptions = {}): FinalizeResult {
  const sid = core.safeSid(sidIn);
  if (!sid) return { sid: String(sidIn), status: "bad-sid" };
  if (!core.resumeSupported()) return { sid, status: "unsupported" }; // decision #80: no finalizer on Windows (3.6.1 hook-end archives)
  // The checkpoint (Stop hot path) takes the lock non-blocking: one try, never waits (fix round 1 LOW).
  const release = core.acquireSidLock(sid, "finalize", opts.checkpoint ? { retries: 1 } : {});
  if (!release) return { sid, status: "locked" };
  try {
    const meta = core.readActionMeta(sid);
    let { records } = core.readActionLog(sid);
    if (!meta && records.length === 0) return { sid, status: "no-log" };
    if (!opts.checkpoint && isClosed(records)) {
      // A closing record but no finalized_at (killed between the two writes): repair the meta so the scan stops.
      if (meta && !meta.finalized_at) {
        const fin = [...records].reverse().find((r) => r.ev === "finalized");
        core.updateActionMeta(sid, (cur) => (cur ? { ...cur, finalized_at: fin?.ts ?? new Date().toISOString(), end_reason: cur.end_reason ?? fin?.reason ?? null } : null));
      }
      return { sid, status: "already" };
    }
    if (opts.checkpoint && checkpointIsCurrent(records)) return { sid, status: "unchanged" };

    let alive: boolean | undefined;
    if (!opts.checkpoint) {
      const v = core.sidLiveness(sid, opts.deps, records);
      if (v.alive && !opts.force) return { sid, status: "alive", why: v.why };
      alive = opts.force ? false : v.alive;
    }

    const transcriptPath = meta?.transcript_path ?? null;
    // Lost PostToolUse/PostToolBatch (async hook killed at -p end, a denial by another hook or the user): a call
    // whose tool_result is in the transcript did finish — close it before the end reason is inferred.
    if (!opts.checkpoint && core.reconcileOpenIntentsFromTranscript(sid, transcriptPath) > 0) records = core.readActionLog(sid).records;
    const er = opts.checkpoint
      ? null
      : core.inferEndReason({ records, transcript: core.parseTranscriptText(core.readFileTail(transcriptPath, core.TRANSCRIPT_TAIL_BYTES)), alive });
    const revision = (meta?.revision ?? 0) + 1;
    const ws = meta?.cwd0 && !opts.noFingerprint ? core.captureWorkspaceFingerprint(meta.cwd0) : undefined;

    // ---- archive → card → recency → consolidation → WM delete (moved from the old Stop hook) ----
    const out: FinalizeResult = { sid, status: opts.checkpoint ? "checkpoint" : "finalized", ...(er ? { end_reason: er.end_reason } : {}) };
    const src = transcriptPath ? readTranscriptByPath(transcriptPath) : null;
    let slug: string | undefined;
    if (src && transcriptPath && typeof src.rawTail === "string") {
      const archiveSid = path.basename(transcriptPath, ".jsonl") || sid;
      const resolved = resolveSessionProject(src.headText ?? "", src.tailText ?? "");
      const proj = opts.project ?? resolved.slug;
      const conf = opts.project ? 1 : resolved.confidence;
      const a = core.archiveSession({
        project: proj, sessionId: archiveSid, transcriptPath, rawTranscript: src.rawTail, summary: src.firstUserMessage ?? undefined,
        ...(er ? { endReason: er.end_reason } : {}), revision,
      });
      out.archive = a.path;
      try {
        const card = core.buildSessionCard({
          rawHead: src.headText ?? "",
          rawTail: src.rawTail,
          meta: { sid: archiveSid, slug: proj, slugConfidence: conf, slugCandidates: resolved.candidates, date: new Date().toISOString().slice(0, 10), ...(er ? { endReason: er.end_reason } : {}), revision },
        });
        const written = core.writeSessionCard(card);
        out.card = written.path;
        slug = written.slug || proj;
        core.appendRecentSession({
          ts: new Date().toISOString(), sid: archiveSid, slug, slug_confidence: conf, title: card.title,
          next_step: card.nextStep[0], artifact_count: card.artifacts.length, ...(er ? { end_reason: er.end_reason } : {}),
        });
        if (core.isValidProjectSlug(proj)) void core.enqueueConsolidation({ project: proj, sessionId: archiveSid, reason: opts.checkpoint ? "save-intent checkpoint" : "finalize" });
        if (!opts.checkpoint) core.wmDelete(archiveSid); // only after card + recency succeeded (same rule as the old hook-end)
      } catch (e) {
        core.recordHookFailure("finalize-card", e);
      }
    }
    out.slug = slug;

    // fix round 1 M2: the closing record goes in only AFTER archive/card/recency — a finalizer killed mid-way
    // leaves the sid unclosed, so the next scan redoes it (create-once writers make the redo safe).
    core.appendActionRecord(sid, {
      ev: "finalized",
      reason: er?.end_reason ?? "checkpoint",
      ...(ws ? { ws } : {}),
      x: { rev: revision, ...(er ? { row: er.row, confidence: er.confidence, open: er.open_actions.length, unknown: er.unknown_actions.length, signals: er.signals.slice(0, 6) } : { checkpoint: 1 }) },
    });

    core.updateActionMeta(sid, (cur) => {
      const base = cur ?? ({ sid, host: "claude-code", host_session_id: sid, hostname: "", host_pid: null, host_pid_start: null, transcript_path: transcriptPath,
        cwd0: null, git_root: null, worktree: null, project_slug: null, task_id: null, started: new Date().toISOString(), last_event: new Date().toISOString(),
        finalized_at: null, end_reason: null, end_signals: [], revision: 0 } as core.ActionLogMeta);
      return opts.checkpoint
        ? { ...base, revision }
        : { ...base, revision, finalized_at: new Date().toISOString(), end_reason: er!.end_reason, end_signals: er!.signals.slice(0, 10), project_slug: slug ?? base.project_slug };
    });
    // agent-resume P2 (§1.6-2): release the sid's lease (task → paused); after /clear keep it, mark clear_pending.
    if (!opts.checkpoint) core.leaseOnFinalize(sid);
    return out;
  } catch (e) {
    core.recordHookFailure("finalize", e);
    return { sid, status: "locked", why: String(e) };
  } finally {
    release?.();
  }
}

export interface ScanResult { finalized: FinalizeResult[]; skipped: number; elapsedMs: number }

/**
 * hook-start scan (§1.6-3b): sids with no closing `finalized` record. session_end-last → finalize regardless of
 * pid (N2); otherwise holderAlive decides (dead → finalize now; alive / unknown → leave). ≤ max per run, ≤ budget.
 */
export function scanAndFinalize(opts: { max?: number; budgetMs?: number; exceptSid?: string; deps?: core.LivenessDeps } = {}): ScanResult {
  const t0 = Date.now();
  const max = opts.max ?? 3;
  const budget = opts.budgetMs ?? 1000;
  const res: ScanResult = { finalized: [], skipped: 0, elapsedMs: 0 };
  if (!core.resumeSupported()) return res; // decision #80
  for (const sid of core.listActionLogSids()) {
    if (res.finalized.length >= max || Date.now() - t0 >= budget) break; // checked before EVERY finalize
    if (sid === opts.exceptSid) continue;
    const meta = core.readActionMeta(sid);
    if (meta?.finalized_at && !(Date.parse(meta.last_event) > Date.parse(meta.finalized_at))) continue; // closed, not re-opened
    const r = finalizeSession(sid, { deps: opts.deps, noFingerprint: true });
    if (r.status === "finalized") res.finalized.push(r); else res.skipped++;
  }
  res.elapsedMs = Date.now() - t0;
  return res;
}
