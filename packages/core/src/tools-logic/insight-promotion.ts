/**
 * insight-promotion: auto-promote confirmed insights from insights-index → awareness.
 *
 * Called at end of session_end and via `ar awareness rollup`.
 * Idempotent — checks awareness before promoting, safe to run multiple times.
 *
 * Import chain: imports only from awareness.js and insights-index.js.
 * Does NOT import awareness-update.ts (would create circular dependency).
 */

import { addInsight, type LessonRef } from "../palace/awareness.js";
import { readInsightsIndex, type IndexedInsight } from "../palace/insights-index.js";

export interface PromotionResult {
  promoted: string[];  // titles of insights promoted into awareness
  skipped: string[];   // titles skipped (already represented, held back by a full top list, or rejected by the quality gate)
  /**
   * Titles held back by a full top list: their index confirmed_count is not
   * greater than the weakest top insight's confirmations. Also listed in
   * `skipped`. They get in on a later pass once they outrank the weakest
   * entry. Present only when non-empty.
   */
  held_back?: string[];
  /**
   * Archived lessons that fell off the end of the archive (cap 50) because a
   * promotion demoted a top insight. Present only when non-empty.
   */
  archive_dropped?: LessonRef[];
}

/**
 * The promotion bar. ONE constant, TWO entry points: the online path
 * (session_end → promoteConfirmedInsights default) and the offline dream
 * (dream-admission.ts re-exports it as DREAM_PROMOTION_THRESHOLD). fix10
 * LOW-4: previously duplicated as two literals — raising one silently forked
 * the bar.
 */
export const PROMOTION_CONFIRMATION_THRESHOLD = 3;

/**
 * 3.6.2's word-overlap "already in awareness?" check, kept exported for API
 * compatibility. It now lives in palace/awareness.ts, where promotion's
 * add-only mode uses it inside the state lock for titles with non-Latin
 * letters only (twin matcher rule E). Re-exported here so
 * existing imports keep working.
 */
export { titlePresentInAwareness } from "../palace/awareness.js";

/**
 * Promote insights from insights-index into awareness when confirmed_count >= threshold.
 *
 * ADD-ONLY (fix-promotion-idempotence, 2026-10-19 — replaces the fix12
 * saturation-churn guard below with a simpler, strictly-correct rule). Real
 * observations already reach awareness directly: session_end → awarenessUpdate
 * → addInsight (one +1 per real observation, online path). Promotion's ONLY
 * job is to ADD index insights that cleared the bar but are NOT YET
 * represented in awareness — it must never increment confirmations or
 * refresh lastConfirmed of an entry that already IS represented, in either
 * top insights OR the archive, regardless of whether awareness is saturated.
 *
 * Pre-fix, this function used `titlePresentInAwareness` — a plain word-
 * overlap grammar that frequently DISAGREED with addInsight's own keyword
 * matcher. When it disagreed (said "not present" for a title addInsight
 * would actually MERGE), promotion called addInsight anyway, which then
 * silently merged into the "undetected" twin: confirmations++ and
 * lastConfirmed=now with ZERO new real-world evidence behind the bump.
 * Consecutive runs with no new data kept re-"promoting" the same insights
 * and inflating their counts every time — a fixed point was never
 * reached. The saturated-archive
 * guard this replaces only patched the SATURATED half of that disagreement
 * (and still let promotion resurrect-and-grow an archived twin when NOT
 * saturated, which is the SAME disagreement in a different shape). Now:
 * `isRepresentedInAwareness` is the ONE matcher (shared with addInsight
 * itself) answering "already represented?" — if it says yes, for ANY
 * reason, promotion always skips, full stop. Resurrection of an archived
 * insight back into top insights still happens — through the REAL path
 * (a genuine new observation via addInsight), never as a promotion side
 * effect of re-describing index data awareness already has.
 *
 * Code-review followup (same day): isRepresentedInAwareness now ALSO
 * requires the real evidence string the candidate would be given (built via
 * buildAutoPromotionEvidence below, BEFORE the "represented?" check runs)
 * to replicate addInsight's moderate-tier evidence tie-break exactly — the
 * first version of isRepresentedInAwareness treated any moderate keyword
 * match as "represented" regardless of evidence, which could silently and
 * permanently drop a genuinely distinct insight that a real addInsight call
 * would have added.
 *
 * Round 2 (independent review, same day — FIX-FIRST): two more bugs found
 * and fixed.
 *   (CRITICAL) `state`/`archive` were read ONCE before the loop. Inside the
 *   loop, a cap-overflow demotion or a resurrection inside a real addInsight
 *   call mutates the on-disk archive/state — a write the loop's STALE
 *   in-memory copies never saw. A later candidate in the SAME run was then
 *   judged "represented?" against data that no longer matched disk, while
 *   the real addInsight call (which always reads fresh) saw the TRUE
 *   post-mutation state — the two could disagree WITHIN one promotion run,
 *   reproducibly breaking the fixed-point guarantee near a full awareness
 *   store (see R1). Fixed: both are now re-read from disk at the top of
 *   EVERY loop iteration (correctness over micro-optimization — N is the
 *   handful of index entries that cleared the confirmation bar this run,
 *   never large). This also retires the old topInsightsSeen in-memory
 *   array entirely — and with it, a cache-staleness corollary review
 *   flagged: topInsightsSeen always recorded the CANDIDATE's own title as
 *   "now represented," even on a run where addInsight actually resurrected
 *   or merged into a DIFFERENT existing entry — reading disk fresh can
 *   never go stale like that, because there is no cache.
 *   (HIGH) promotion's "represented?" check is now `findAwarenessTwin`
 *   directly (palace/awareness.ts) — the SAME function addInsight itself
 *   uses to decide merge-vs-resurrect-vs-add, with the SAME two-tier
 *   strength rule applied uniformly to top insights, archive, AND the
 *   non-ASCII/CJK fallback. See findAwarenessTwin's own doc comment for the
 *   two concrete "genuinely new insight silently and permanently dropped"
 *   reproductions this closes.
 *
 * 3.6.3 review fixes (insight-twin-edge-cases.test.mjs):
 *   - The "represented?" decision now runs INSIDE AWARENESS_STATE_LOCK, via
 *     addInsight(…, { ifAbsent: true }), against state and archive read in
 *     the lock. The unlocked pre-check is gone: two passes running at once
 *     (the hook finalizer plus the hook-end save, two sessions ending
 *     together, a dream night during session_end) both judged a new lesson
 *     "absent", and the second then merged into the first's copy (+1 with
 *     no observation).
 *   - Bounded (capacity rule b): a promoted insight is
 *     stored with its index confirmed_count (initialConfirmations), and
 *     with a full top list it gets in only if that count is strictly
 *     greater than the weakest top insight's (ifRoom). Candidates go in
 *     descending count order, so nothing admitted in a call is demoted in
 *     the same call, and the admit loop repeats until a round admits
 *     nothing, so the next call is a no-op even with a full archive; a lesson that
 *     outranks the weakest entry is never starved. Titles left out are
 *     listed in `held_back`; archived lessons a promotion pushes off the end
 *     of the archive (cap 50) in `archive_dropped`. Without this, more
 *     candidates than free slots churned on every run and pushed real
 *     lessons out of the archive.
 *   - Unchanged by design: promotion never brings an archived match back
 *     into the top list (a real observation through addInsight still does).
 */

/**
 * The exact synthetic evidence string promoteConfirmedInsights passes to
 * addInsight when it decides to add an index entry. Exported (code-review
 * followup, fix-promotion-idempotence, 2026-10-19) so any OTHER caller that
 * needs to answer "would promotion treat this as already represented?" —
 * dream-admission's post-hoc verification loop — runs
 * isRepresentedInAwareness with the IDENTICAL evidence string promotion
 * itself would use, instead of a second, independently-drifting
 * reconstruction of the same text.
 */
export function buildAutoPromotionEvidence(insight: Pick<IndexedInsight, "confirmed_count" | "projects">): string {
  return `Auto-promoted from insights-index (confirmed ${insight.confirmed_count}×, projects: ${(insight.projects ?? []).join(", ") || "_global"})`;
}

export async function promoteConfirmedInsights(threshold = PROMOTION_CONFIRMATION_THRESHOLD): Promise<PromotionResult> {
  const index = readInsightsIndex();
  const eligible = index.insights.filter((insight) => insight.confirmed_count >= threshold);

  // Processing order: descending confirmed_count, then the most recently
  // confirmed, then title — deterministic whatever order the index file is
  // in. The weakest top count only rises during a pass, so nothing admitted
  // in this call is demoted by a later candidate in the same call.
  const lastConfirmedMs = (i: IndexedInsight): number => {
    const ms = Date.parse(i.last_confirmed ?? "");
    return Number.isFinite(ms) ? ms : 0;
  };
  const candidates = [...eligible].sort(
    (a, b) =>
      b.confirmed_count - a.confirmed_count ||
      lastConfirmedMs(b) - lastConfirmedMs(a) ||
      (a.title < b.title ? -1 : a.title > b.title ? 1 : 0),
  );

  const outcome = new Map<IndexedInsight, "promoted" | "held_back" | "skipped">();
  const archiveDropped: LessonRef[] = [];

  // Repeat until a round admits nothing, so the NEXT call is a no-op. One
  // round is not always enough when the archive is full: an admission
  // demotes a top insight into the archive, which drops its oldest entry;
  // if that entry was the only thing representing another candidate, that
  // candidate becomes admissible. Terminates: a candidate is admitted at
  // most once per call (once admitted it is represented; if it is later
  // demoted it was the weakest, and the weakest only rises), so every
  // round but the last admits at least one of finitely many candidates.
  for (let round = 0; round <= candidates.length; round++) {
    let admitted = 0;
    for (const insight of candidates) {
      if (outcome.get(insight) === "promoted") continue;

      // Built ONCE per candidate, so the "represented?" decision and the add
      // compare against the SAME evidence string.
      const evidence = buildAutoPromotionEvidence(insight);

      // One decision, made inside AWARENESS_STATE_LOCK with fresh state and
      // archive: ifAbsent returns "already_represented" for a twin in the top
      // list or the archive instead of merging or resurrecting; ifRoom
      // refuses an add that would not outrank the weakest top insight.
      const result = await addInsight({
        title: insight.title,
        evidence,
        appliesWhen: insight.applies_when,
        source: "insight-promotion",
        source_project: (insight.projects ?? [])[0] ?? "_global",
      }, { ifAbsent: true, ifRoom: true, initialConfirmations: insight.confirmed_count });

      if (!("accepted" in result)) {
        outcome.set(insight, "promoted");
        admitted++;
        if (result.archive_dropped) archiveDropped.push(...result.archive_dropped);
      } else {
        // already_represented, top_full, or a quality-gate rejection
        outcome.set(insight, result.reason === "top_full" ? "held_back" : "skipped");
      }
    }
    if (admitted === 0) break;
  }

  // Reported in index-file order (the final outcome of each candidate).
  const promoted: string[] = [];
  const skipped: string[] = [];
  const heldBack: string[] = [];
  for (const insight of eligible) {
    const o = outcome.get(insight);
    if (o === "promoted") promoted.push(insight.title);
    else {
      skipped.push(insight.title);
      if (o === "held_back") heldBack.push(insight.title);
    }
  }

  return {
    promoted,
    skipped,
    ...(heldBack.length > 0 ? { held_back: heldBack } : {}),
    ...(archiveDropped.length > 0 ? { archive_dropped: archiveDropped } : {}),
  };
}
