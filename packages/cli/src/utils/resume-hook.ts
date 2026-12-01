/**
 * resume-hook.ts — what hook-start injects for agent-resume P2 (SPEC §2.1, owner decisions #1 and #16).
 *
 *   source "resume"  (claude --resume / --continue: SAME sid) → full resume briefing when this sid's task (or its own
 *                     interrupted session) is unfinished; the lease holder pid/start are refreshed (review 3 #1).
 *   source "clear"   (NEW sid) → inherit the task of the sid that /clear just ended (≤ 5 s, same cwd): lease handed over
 *                     inside one lease lock, briefing re-injected with a one-step unbind line (decision #16 ★a).
 *   source "compact" → re-inject the briefing when this sid holds a task lease.
 *   source "startup" → ≤ 3 RESUMABLE lines after the cards briefing; when the worktree marker names one resumable task
 *                     whose holder is dead, a TENTATIVE claim for this sid (H3) and the "tentatively claimed" line.
 *   AGENT_RECALL_SESSION_START_MODE=resume → the resume entry (briefing or candidate list) instead of cards.
 * Never throws; returns {} when nothing applies (the cards output is then byte-identical to before).
 */
import * as core from "agent-recall-core";

export interface ResumeHookResult {
  /** Full replacement text for the cards briefing. */
  briefing?: string;
  /** Lines appended after the cards briefing. */
  pointer?: string[];
}

function hardRuleLinesFor(result: core.SessionStartResult | null): string[] {
  if (!result) return [];
  return core.sessionStartSections(result).filter((s) => s.id === "behavior_rules" || s.id === "hard_rules").flatMap((s) => s.lines);
}

function render(c: core.ResumeCandidate, sid: string, cwd: string | undefined, hard: string[], notes: string[] = []): string {
  const d = core.buildResumeData(c, { ownSid: sid, live: true, cwd });
  // P1-14 mirror: the task moved on to another live session while this one was gone — say STOP up front.
  const stop = d.claim.startsWith("held by live ") || d.claim.startsWith("clear pending (") ? [`⛔ task ${c.task_id} is ${d.claim} — STOP and report; do not continue it.`] : [];
  d.notes = [...stop, ...notes, ...(d.notes ?? [])];
  return core.renderResumeBriefing(d, { format: "hook", hardRuleLines: hard }).text;
}

export async function resumeAtHookStart(args: {
  source: string;
  sid: string;
  slug: string | null;
  cwd?: string;
  forceResumeMode?: boolean;
  cards: core.SessionStartResult | null;
}): Promise<ResumeHookResult> {
  try {
    const { source, sid, cwd } = args;
    const slug = args.slug;
    if (!slug || !core.safeSid(sid)) return {};
    const hard = hardRuleLinesFor(args.cards);

    if (args.forceResumeMode) {
      const out = core.sessionStartResume({ slug, ownSid: sid, cwd, live: true, format: "hook", hardRuleLines: hard });
      return out.kind === "briefing" || out.kind === "candidates" ? { briefing: out.text } : {};
    }

    if (source === "clear") {
      const pred = core.findClearPredecessor(sid);
      if (!pred) return {};
      const t = core.transferLeaseOnClear(pred.slug, pred.task_id, pred.sid, sid);
      if (!t.ok) return {};
      const c = core.listResumableTasks({ slug: pred.slug, includeAll: true, taskId: pred.task_id })[0];
      return c ? { briefing: render(c, sid, cwd, hard, [`inherited task ${c.task_id} across /clear — session_start({mode:"resume", release:true}) to drop it`]) } : {};
    }

    const meta = core.readActionMeta(sid);
    if (source === "resume" || source === "compact") {
      // P1-14: the resumed sid takes its own or FREE lease back (held, new host pid); never one another session holds.
      if (source === "resume") core.resumeLeaseForSid(sid);
      let c: core.ResumeCandidate | undefined;
      if (meta?.task_id) {
        const lease = meta.task_slug ? core.readLease(meta.task_slug, meta.task_id) : null;
        if (source === "compact" && lease?.holder?.host_session_id !== sid) return {};
        c = core.listResumableTasks({ slug: meta.task_slug ?? slug, includeAll: true, taskId: meta.task_id })[0];
        if (c?.task?.status === "done") c = undefined;
      } else if (source === "resume" && core.sidIsResumable(sid)) {
        c = core.listResumableTasks({ slug: meta?.project_slug ?? slug, includeAll: true, sid })[0];
      } else if (source === "resume" && meta && !meta.finalized_at) {
        c = core.candidateForInterruptedSid(sid, slug) ?? undefined; // MED-7: --resume right after a SIGKILL
      }
      return c ? { briefing: render(c, sid, cwd, hard) } : {};
    }

    if (source !== "startup" && source !== "") return {};
    const cands = core.listResumableTasks({ slug }).filter((c) => !c.sids.includes(sid));
    if (cands.length === 0) return {};
    const marker = cwd ? core.readWorktreeMarker(cwd) : null;
    const target = marker ? cands.find((c) => c.task_id === marker.task_id) : undefined;
    if (target) {
      const held = target.lease?.holder && target.lease.state !== "free" ? core.leaseHolderVerdict(target.lease) : null;
      if (!held || !held.alive) {
        if (!held?.clearPending) {
          const r = core.claimLease(target.slug, target.task_id, core.holderForSid(sid), { mode: "tentative", via: "hook-start" });
          if (r.ok) {
            core.ensureTaskRecord(target.slug, { task_id: target.task_id, root_sid: target.root_sid, title: target.title, worktree: target.worktree, addSids: [sid] });
            if (cwd) core.writeWorktreeMarker(cwd, { task_id: target.task_id, slug: target.slug, by_sid: sid });
            const fresh = { ...target, lease: r.lease };
            return { pointer: core.resumablePointerLines(cands, { tentative: fresh, ownSid: sid }) };
          }
        }
      }
    }
    return { pointer: core.resumablePointerLines(cands, { ownSid: sid }) };
  } catch (e) {
    core.recordHookFailure("hook-start-resume", e);
    return {};
  }
}
