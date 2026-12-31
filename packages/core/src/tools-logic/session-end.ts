/**
 * session_end — combined session save in one call.
 *
 * Replaces: awareness_update + journal_write + palace consolidation
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { journalWrite } from "./journal-write.js";
import { awarenessUpdate, formatLessonWarnings, LessonSaveError, type LessonAction, type LessonSaveReport } from "./awareness-update.js";
import { promoteConfirmedInsights } from "./insight-promotion.js";
import { fenceMemory } from "../storage/content-guard.js";
import { consolidateJournalToPalace } from "../palace/consolidate.js";
import { resolveProject } from "../storage/project.js";
import { readCorrections, readActiveCorrections, recordOutcome, readOutcomesForToday, readOutcomesBefore, splitSentences, type CorrectionOutcome, type FailureClass } from "../storage/corrections.js";
import { ruleSignature, overlap } from "./check-action.js";
import { recomputeBlindSpots } from "../storage/blind-spots-store.js";
import { ensurePalaceInitialized, listRooms } from "../palace/rooms.js";
import { journalDir, palaceDir, projectSubPath, projectsRootDir, userScopeEnabled } from "../storage/paths.js";
import { runHabitInduction, countPendingHabits } from "./habit-induction.js";
import { readAwarenessState } from "../palace/awareness.js";
import { todayISO } from "../storage/fs-utils.js";
import { toDisplayPath } from "../types.js";
import { extractKeywords } from "../helpers/auto-name.js";
import type { SaveType } from "../storage/session.js";
import { getSessionId, getCachedSessionEnd, setCachedSessionEnd } from "../storage/session.js";
import { recordLifecycleEvent } from "../storage/lifecycle-telemetry.js";
import { enqueueConsolidation } from "../storage/consolidation-queue.js";
import { runSafetyConsolidation } from "./safety-consolidation.js";
import { autoClassifySig, autoClassifyTheme } from "../helpers/journal-sig-theme.js";
import type { SignificanceTag, ThemeTag } from "../helpers/journal-sig-theme.js";
import { pipelineOpen } from "./pipeline-open.js";
import { pipelineClose } from "./pipeline-close.js";
import { writeHandoff } from "../helpers/handoff.js";
import { backupUnreadableStateCard, mergeStateCard, readStateCard, stateCardPath, writeStateCard, type StateCardInput } from "../storage/state-card.js";
import { recordHookFailure } from "../storage/hook-health.js";
import { stagePendingCorrection, validateInsightCompleteness } from "../storage/pending.js";
import { renderUsageSection, usageIsConsistent, type SessionUsageCompact } from "./session-usage.js";

export interface SessionEndInput {
  summary: string;
  insights?: Array<{
    title: string;
    evidence: string;
    applies_when: string[];
    source?: string;
    severity?: "critical" | "important" | "minor";
    /** How this lesson relates to a stored one; omitted: decided by title similarity. */
    action?: LessonAction;
    /** Title of that stored lesson (confirm / update / replace). */
    target?: string;
  }>;
  trajectory?: string;
  project?: string;
  /** `"saveall"` marks `ar saveall`: the journal is named as an `arsave` (unchanged) and the project state card is left alone. */
  saveType?: SaveType | "saveall";
  sig?: SignificanceTag;   // NEW — auto-classified if not provided
  theme?: ThemeTag;        // NEW — auto-classified if not provided
  /**
   * Optionally close the currently-active pipeline phase as part of this save.
   * No LLM auto-detect — caller must supply the three reflection fields.
   */
  close_phase?: {
    what_was_hard: string;
    how_solved: string;
    synthesis: string;
    status?: "closed" | "abandoned" | "pivoted";
    related_journal?: string[];
    related_insights?: string[];
  };
  /**
   * Optionally open a new pipeline phase as part of this save (e.g. when a
   * watershed session pivots into the next strategic direction).
   */
  open_phase?: {
    phase_name: string;
    goal: string;
  };
  /**
   * Wave 2: defer the inline journal→palace consolidation to the async
   * dreaming queue instead of running it in this turn. ONLY the harness-driven
   * Stop hook (`hook-end`) passes this true — it enqueues a consolidation job
   * and skips the synchronous palace pass. Default false ⇒ ZERO behavior
   * change for /arsave, /arsaveall, and the MCP session_end (they still
   * consolidate inline). Decision #3: consolidation is async dreaming.
   */
  deferConsolidation?: boolean;
  /**
   * Cards v1 — project state card, REWRITTEN at every non-hook session_end and
   * loaded by the next session_start. Provided fields replace the previous value
   * (even `[]`, which clears a list); omitted fields carry forward; `next`
   * defaults to `trajectory` when absent. Ignored on `hook-end` saves.
   */
  state?: StateCardInput;
  /** State text the card has no field for: written to the journal entry as "## State", never to the card. */
  state_notes?: string;
  /**
   * Optional token/cache/rate summary of the session (the `usage` object of session_usage_report / `ar usage-report --json`).
   * Appends a "## Usage" section after "## Next" in the journal entry. Part of the idempotency fingerprint.
   */
  usage?: SessionUsageCompact;
}

export interface MergeSuggestion {
  file: string;
  date: string;
  overlap_keywords: string[];
  reason: string;
}

export interface InsightQualityWarning {
  index: number;
  title: string;
  issues: string[];
  suggestion: string;
}

export interface PipelinePhaseAction {
  ok: boolean;
  order?: number;
  phase?: string;
  file_path?: string;
  error?: string;
}

export interface SessionEndResult {
  success: boolean;
  journal_written: boolean;
  journal_write_error?: string;
  insights_processed: number;
  /**
   * Lessons stored as new under their own title. Since 3.5.4 (P0-4a) this is
   * derived from what awareness and the index actually did, not from a
   * pre-pass, so merges, resurrections and refusals no longer count as added.
   */
  insights_added: number;
  /** Existing indexed lessons confirmed (near-duplicate title matched, count++). */
  insights_confirmed: number;
  /**
   * 3.5.4 P0-4a — additive lesson outcome fields, each present only when
   * non-empty. Titles here are STORED lessons for merged.into, resurrected,
   * demoted, archive_dropped and evicted; the card shows them fenced.
   */
  /** Awareness merged the lesson into an existing one instead of adding it. */
  insights_merged?: Array<{ title: string; into: string }>;
  /** An archived lesson came back instead of the new title. */
  insights_resurrected?: Array<{ title: string; resurrected: string }>;
  /** Lessons moved from the top 20 to the awareness archive to make room. */
  insights_demoted?: Array<{ title: string; project: string }>;
  /** Lessons that fell off the awareness archive (cap 50), by this save or by its promotion pass. */
  insights_archive_dropped?: Array<{ title: string; project: string }>;
  /** Lessons evicted from the full insights index — of any project. */
  insights_evicted?: Array<{ title: string; projects: string[]; other_project: boolean }>;
  /** Lessons the full index refused (every entry confirmed 2+ times). */
  insights_not_indexed?: string[];
  /** Lessons the awareness quality gate rejected. */
  insights_rejected?: Array<{ title: string; reason: string }>;
  /** action "update": stored lessons that were reworded. */
  insights_updated?: Array<{ title: string; from: string }>;
  /** action "replace": stored lessons that were retired. */
  insights_replaced?: Array<{ title: string; replaced: string }>;
  /** The action's target is not a stored lesson: saved as new. */
  insights_target_not_found?: Array<{ title: string; target: string }>;
  /** update / replace named another project's lesson: left alone, this one saved as new. */
  insights_target_not_owned?: Array<{ title: string; target: string; project: string }>;
  /**
   * Fix #2 (dual-channel capture gate, 2026-09-11) — insights that failed
   * completeness validation (validateInsightCompleteness: full-sentence
   * title, non-empty evidence, real applies_when tokens) and were STAGED to
   * corrections/_pending/ instead of entering awareness. Never silently
   * dropped, never active. Present only when > 0.
   */
  insights_pending?: number;
  awareness_updated: boolean;
  awareness_error?: string;
  palace_consolidated: boolean;
  palace_error?: string;
  card: string;
  merge_suggestions?: MergeSuggestion[];
  quality_warnings?: InsightQualityWarning[];
  pipeline_closed?: PipelinePhaseAction;
  pipeline_opened?: PipelinePhaseAction;
  /** Path to the handoff artifact written at session_end. Present on success. */
  handoff_path?: string;
  /**
   * Cards v1 — outcome of the state-card rewrite. `truncated` lists the fields
   * the core caps shortened (from the merge). Absent on hook-end saves.
   */
  state_card?: { written: boolean; truncated: string[] };
  /**
   * v3.6 Wave 4 — habits awaiting the owner's review (status "proposed" in user/habits.json) after this save's
   * deterministic induction pass. Present only when > 0 and the user scope is enabled. A hint, never a blocker.
   */
  habits_pending?: number;
  /**
   * Present only when the `usage` input was dropped: its by_model rows did not add up to its totals (edited or invented).
   * The save itself still succeeded; no "## Usage" section was written.
   */
  usage_warning?: string;
}

/**
 * C3 (2026-07-03) — recurrence markers, widened from the pre-C3 set.
 * "same mistake" retained; added violated/violating/violation, "ignored the rule",
 * "didn't follow". The bar for a `recurred` verdict is marker + trigger/topical
 * evidence — widening markers alone does not produce more recurred verdicts.
 *
 * Exported (evolution p1a, transcript-audit) — the transcript-audit ladder
 * needs the RAW regex (not just the whole-text boolean hasGenuineRecurrenceMarker
 * gives) to test recurrence-marker-hit-AND-topic-co-occurrence on the SAME
 * sentence. Exporting the regex avoids a second, drift-prone copy of this
 * pattern living in packages/core/src/tools-logic/transcript-audit.ts.
 */
export const RECURRENCE_MARKER =
  /\b(again|recurred|repeated|violat(?:ed|ing|ion)|broke the rule|ignored the rule|didn'?t follow|same mistake)\b/i;

/**
 * C3 meta-content guard — eval-vocabulary anchors. This project's own summaries
 * routinely DISCUSS the measurement system ("the recurred count violated our
 * baseline expectations") — report prose, not a first-person violation admission.
 * A recurrence marker inside a sentence that carries one of these anchors is
 * meta-content and must not produce a `recurred` verdict. Prefix-matched
 * (\binstrument covers instrumented/instrumentation, \bbenchmark covers
 * benchmarking) — recall-safe because a genuine violation admission has no
 * reason to name the instrument.
 *
 * Exported for the same reason as RECURRENCE_MARKER above.
 */
export const EVAL_VOCAB_ANCHOR =
  /\b(rmr|heed[_\s-]?rate|baseline|_outcomes|recurrence[_\s-]?count|verdict[_\s-]?coverage|instrument|predict-loo|benchmark)/i;

/**
 * Unique, lowercase, ≥4-char content words in a correction's rule text —
 * \W+-split. Single source for the "topical overlap" word set: session-end's
 * heeded/recurred/not_violated split below computes matchCount against this
 * exact set, and transcript-audit's CITED tier (evolution p1a) reuses it
 * verbatim so the two adjudicators can never silently drift apart on what
 * counts as a "content word". Pure; exported for direct unit testing.
 */
export function ruleContentWords(rule: string): string[] {
  const words = rule
    .toLowerCase()
    .split(/\W+/)
    .filter((w) => w.length >= 4);
  return [...new Set(words)];
}

/**
 * True when the summary contains a recurrence marker in a sentence that is NOT
 * eval-meta prose. Sentence granularity via the decimal-safe splitSentences —
 * a marker only counts if its own containing sentence carries no eval-vocabulary
 * anchor, so a genuine admission ("I pushed without asking again.") still fires
 * even when a DIFFERENT sentence in the same summary talks about baselines.
 * Pure; exported for direct unit testing.
 */
export function hasGenuineRecurrenceMarker(summary: string): boolean {
  for (const sentence of splitSentences(summary)) {
    if (RECURRENCE_MARKER.test(sentence) && !EVAL_VOCAB_ANCHOR.test(sentence)) {
      return true;
    }
  }
  return false;
}

export function checkInsightQuality(
  insights: SessionEndInput["insights"]
): InsightQualityWarning[] {
  if (!insights || insights.length === 0) return [];
  const warnings: InsightQualityWarning[] = [];

  for (let i = 0; i < insights.length; i++) {
    const insight = insights[i];
    const issues: string[] = [];

    // Rule 1: Title too short (< 20 chars) — almost always too vague to be useful
    if (insight.title.trim().length < 20) {
      issues.push("Title too short (< 20 chars) — likely too vague to be useful");
    }

    // Rule 2: Title starts with a past-tense event verb with no outcome described
    if (
      /^(fixed|resolved|updated|added|removed|changed)\s+\w/i.test(insight.title.trim()) &&
      insight.title.length < 50
    ) {
      issues.push(
        "Title describes an event ('fixed X'), not a reusable pattern — state what was learned, not what was done"
      );
    }

    // Rule 3: Evidence too short (< 15 chars) — not enough to validate the insight
    if (!insight.evidence || insight.evidence.trim().length < 15) {
      issues.push("Evidence too short — add what specifically happened that confirmed this insight");
    }

    // Rule 4: applies_when has fewer than 2 keywords — too broad
    if (!insight.applies_when || insight.applies_when.length < 2) {
      issues.push(
        "applies_when needs at least 2 keywords — when exactly would a future agent apply this?"
      );
    }

    if (issues.length > 0) {
      let suggestion = "Rewrite as: '[Specific trigger/condition] — [concrete fact + what to do]'";
      if (issues[0].includes("event")) {
        suggestion = `Instead of '${insight.title}', try: 'When [condition], [concrete outcome/action]'`;
      }
      warnings.push({ index: i, title: insight.title, issues, suggestion });
    }
  }

  return warnings;
}

export async function sessionEnd(input: SessionEndInput): Promise<SessionEndResult> {
  if (!input.summary || input.summary.trim().length < 10) {
    return {
      success: false,
      journal_written: false,
      insights_processed: 0,
      insights_added: 0,
      insights_confirmed: 0,
      awareness_updated: false,
      palace_consolidated: false,
      card: "Summary too short (minimum 10 characters). Nothing saved.",
      journal_write_error: "Summary too short (minimum 10 characters). Nothing saved.",
    };
  }

  const slug = await resolveProject(input.project);
  const sessionId = getSessionId();

  // A usage object whose rows do not add up to its totals was not copied from a report: drop it, warn, keep saving.
  let usageToWrite = input.usage;
  let usageWarning: string | undefined;
  if (usageToWrite && !usageIsConsistent(usageToWrite)) {
    usageToWrite = undefined;
    usageWarning = "usage was not saved: its by_model rows do not add up to its totals. Pass the usage object from session_usage_report or ar usage-report --json unchanged.";
  }

  // C2 (2026-07-26) — idempotency: fingerprint the semantically-meaningful
  // subset of the input (what would actually change what gets written).
  // getSessionId() is process-scoped, a workable identity for one MCP-server
  // lifetime. If THIS exact call (same fingerprint) already ran for this
  // process's session + project, it is a genuine duplicate (the doctrine's
  // "session_end on every save plus at exit" double-call) — return the prior
  // result as a no-op WITHOUT re-executing any writes (journal, awareness,
  // outcomes, consolidation, pipeline). A session_end with genuinely NEW
  // content (different summary/insights/trajectory/etc.) has a different
  // fingerprint and proceeds normally below, appending as it does today
  // (pre-existing same-day "## Brief" / "## Update HH:MM" heading logic is
  // untouched — it only ever runs on non-duplicate calls now).
  const fingerprint = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        summary: input.summary,
        trajectory: input.trajectory ?? null,
        insights: input.insights ?? null,
        saveType: input.saveType ?? null,
        sig: input.sig ?? null,
        theme: input.theme ?? null,
        close_phase: input.close_phase ?? null,
        open_phase: input.open_phase ?? null,
        deferConsolidation: input.deferConsolidation ?? false,
        state: input.state ?? null,
        state_notes: input.state_notes,
        usage: input.usage ?? null,
      }),
    )
    .digest("hex");

  const cachedResult = getCachedSessionEnd<SessionEndResult>(slug, fingerprint);
  if (cachedResult) {
    recordLifecycleEvent("session_end", sessionId, slug, true);
    return cachedResult;
  }

  let journalWritten = false;
  let journalWriteError: string | undefined;
  let insightsProcessed = 0;
  let insightsAdded = 0;
  let insightsConfirmed = 0;
  let lessonReport: LessonSaveReport | undefined;
  let awarenessUpdated = false;
  let awarenessError: string | undefined;
  let palaceConsolidated = false;
  let palaceError: string | undefined;

  // 1. Write journal summary
  // Use ## Brief for first save of the day; ## Update HH:MM for subsequent saves
  // This prevents duplicate ## Brief headers when /arsave is called multiple times per day
  try {
    const jDir = journalDir(slug);
    const date = todayISO();
    let sectionHeading = "## Brief";
    if (fs.existsSync(jDir)) {
      const existingFiles = fs.readdirSync(jDir)
        .filter(f => f.startsWith(date) && f.endsWith(".md") && f !== "index.md");
      for (const f of existingFiles) {
        const content = fs.readFileSync(path.join(jDir, f), "utf-8");
        if (content.includes("## Brief")) {
          const now = new Date();
          const hh = now.getHours().toString().padStart(2, "0");
          const mm = now.getMinutes().toString().padStart(2, "0");
          sectionHeading = `## Update ${hh}:${mm}`;
          break;
        }
      }
    }

    const journalContent = [
      sectionHeading,
      input.summary,
      "",
      input.trajectory ? `## Next\n${input.trajectory}` : "",
      input.state_notes ? `## State\n${input.state_notes}` : "",
      usageToWrite ? `## Usage\n${renderUsageSection(usageToWrite)}` : "",
    ].filter(Boolean).join("\n");

    const sig = input.sig ?? autoClassifySig(input.summary);
    const theme = input.theme ?? autoClassifyTheme(input.summary);

    await journalWrite({ content: journalContent, project: slug, saveType: input.saveType === "saveall" ? "arsave" : input.saveType ?? "arsave", sig, theme });
    journalWritten = true;
  } catch (err) {
    journalWriteError = err instanceof Error ? err.message : String(err);
    // F5 depth (2026-08-12, followups wave): this error is captured into the
    // RETURN VALUE (journal_write_error, below) but sessionEnd() never
    // throws — so a caller that doesn't inspect the result (e.g. the CLI's
    // hook-end case, which fires "Session auto-saved" unconditionally after
    // this call) never sees it, and the OUTER hook catch never fires either.
    // This was the exact "memory not persisted, zero trace" scenario F5
    // exists to catch. recordHookFailure never throws — journalWriteError's
    // existing contract (returned to caller, rendered in the card) is
    // unchanged.
    recordHookFailure("session-end-journal-write", err);
  }

  // 1b. C3 (2026-07-03): evidence-grounded verdict classification.
  // SEMANTIC BREAK from pre-C3: the default outcome is now "unknown", NOT "heeded".
  // See docs/proposals/c3-heed-instrumentation-design.md for full rationale.
  //
  // Verdict logic (strongest evidence wins):
  //   triggered (from check-action) + recurrence marker → recurred
  //   triggered (from check-action) + no recurrence marker → heeded
  //   topical overlap (≥2 content words) + recurrence marker → recurred
  //   topical overlap only → unknown (cannot distinguish heeded vs recurred)
  //   no trigger or topical evidence → unknown (absent evidence ≠ heeded)
  //
  // "not_triggered" is NOT recorded here — that would require actively scanning
  // all corrections for topical absence, which is too expensive at session-end.
  // The dream fallback (documented in the design doc) handles not_triggered.
  //
  // Fire-and-forget: outcome tracking must NEVER affect the session_end result.
  if (journalWritten) {
    try {
      // Local-TZ date matching (see session-start.ts guard comment).
      const todayStr = new Date().toLocaleDateString("sv");
      const nowISO = new Date().toISOString();
      const todayOut = readOutcomesForToday(slug);
      // Loop 3 — cross-day prediction ledger (unchanged from pre-C3).
      const predictedBefore = readOutcomesBefore(slug, nowISO);
      const todays = readCorrections(slug).filter(
        (c) =>
          c.last_retrieved &&
          new Date(c.last_retrieved).toLocaleDateString("sv") === todayStr &&
          c.active !== false &&
          !(c.last_outcome && new Date(c.last_outcome).toLocaleDateString("sv") === todayStr)
      );
      // C3: recurrence detection = widened marker set + meta-content guard
      // (hasGenuineRecurrenceMarker above). Computed ONCE per session — it depends
      // only on the summary, not the correction.
      const genuineRecurrence = hasGenuineRecurrenceMarker(input.summary);
      const summaryLower = input.summary.toLowerCase();
      // A genuine cross-day predict_hit requires: (1) a `predicted` event for this
      // correction on a strictly-earlier day (audit-trail truth), (2) a recurrence
      // that fired TODAY, and (3) no predict_hit already booked today (dedup).
      const predictedOnEarlierDay = (id: string): boolean => {
        const before = predictedBefore.get(id);
        return !!before && before.has("predicted");
      };
      for (const c of todays) {
        try {
          const firedToday = todayOut.get(c.id);
          // A REAL heeded/recurred outcome already exists today (from check-action
          // or a prior session-end pass) → never overwrite with a heuristic.
          if (firedToday && (firedToday.has("heeded") || firedToday.has("recurred"))) {
            // Close the predict-the-correction loop (unchanged from pre-C3).
            if (firedToday.has("recurred") && !firedToday.has("predict_hit") && predictedOnEarlierDay(c.id)) {
              await recordOutcome({ correction_id: c.id, project: slug, kind: "predict_hit", at: nowISO, evidence: "earlier-day prediction recurred today", session_id: sessionId });
            }
            continue;
          }
          // C3 trigger evidence: did check-action consult this correction today?
          const hasTriggerEvidence = !!(firedToday && firedToday.has("triggered"));

          // Topical-overlap heuristic (weak supplementary source):
          // ≥2 content words (≥4 chars) from the rule appear in the session summary.
          const uniqueRuleWords = ruleContentWords(c.rule);
          const matchCount = uniqueRuleWords.filter((w) => summaryLower.includes(w)).length;
          const hasTopicalOverlap = matchCount >= 2;

          const hasRecurrenceMarker = genuineRecurrence;

          // Verdict determination (strongest evidence wins):
          if (hasRecurrenceMarker && (hasTriggerEvidence || hasTopicalOverlap)) {
            // Violated: recurrence evidence + at least weak trigger/topical evidence
            await recordOutcome({
              correction_id: c.id,
              project: slug,
              kind: "recurred",
              at: nowISO,
              evidence: hasTriggerEvidence
                ? "recurrence marker in summary; correction was triggered via check-action"
                : `recurrence marker in summary; topical overlap (${matchCount} content words matched)`,
              session_id: sessionId,
            });
            // Predict-the-correction cross-day hit (unchanged logic).
            if (!firedToday?.has("predict_hit") && predictedOnEarlierDay(c.id)) {
              await recordOutcome({ correction_id: c.id, project: slug, kind: "predict_hit", at: nowISO, evidence: "earlier-day prediction recurred today", session_id: sessionId });
            }
          } else if (hasTriggerEvidence && !hasRecurrenceMarker) {
            // Triggered via check-action, no recurrence detected → heeded
            // This is the ONLY path to heeded at session-end (C3 semantic break).
            await recordOutcome({
              correction_id: c.id,
              project: slug,
              kind: "heeded",
              at: nowISO,
              evidence: "correction consulted via check-action this session; no recurrence markers in summary",
              session_id: sessionId,
            });
          } else if (hasTopicalOverlap && !hasRecurrenceMarker) {
            // Heed-rate credit model Option A (2026-08-29 design decision, see
            // reports/2026-08-29-heed-design.md): the correction's topic came
            // up this session (weak topical-overlap evidence) and no
            // recurrence marker fired, but there was no authoritative
            // check/check-action trigger evidence — NOT strong enough for
            // "heeded", but no longer default-bucketed into "unknown" either.
            // A SEPARATE, weaker signal (own counter `not_violated_count`),
            // deliberately excluded from heed_rate/precision/proof_confidence.
            await recordOutcome({
              correction_id: c.id,
              project: slug,
              kind: "not_violated",
              at: nowISO,
              evidence: `topical overlap (${matchCount} content words matched); no recurrence marker in summary`,
              session_id: sessionId,
            });
          } else {
            // No positive trigger, recurrence, or topical evidence → unknown.
            // Pre-C3: this path was "heeded" (default-heeded bias).
            // Post-C3: this is "unknown" — absence of evidence ≠ heeded.
            // (A recurrence marker present but with neither trigger nor topical
            // evidence to attribute it to THIS correction also lands here —
            // unchanged from before this Option A split.)
            await recordOutcome({
              correction_id: c.id,
              project: slug,
              kind: "unknown",
              at: nowISO,
              evidence: "no trigger or topical evidence; correction was retrieved but not consulted via check-action",
              session_id: sessionId,
            });
          }
        } catch {
          // Per-correction errors are swallowed — don't abort the loop.
          // F5 depth (2026-08-12, followups wave): intentionally left UNWIRED
          // — `todays` can be dozens of corrections; an occasional malformed
          // one is routine, not a hook failure. The outer catch below already
          // reports "the whole outcome-verdict subsystem broke" at the right
          // granularity — see report.
        }
      }
    } catch (err) {
      // Outcome tracking must NEVER break session_end — swallow all errors
      // F5 depth (2026-08-12, followups wave): this is the ONE catch in the
      // 1b block worth reporting — a systemic failure (e.g. readOutcomesForToday
      // itself broken) silently meant every correction's heeded/recurred
      // verdict for this session went unrecorded, with zero trace anywhere.
      recordHookFailure("session-end-outcome-verdict", err);
    }
  }

  // 1c. RD-1 (2026-07-14): cross-project failure-class recurrence join —
  // recurrence-detector workpacket §2 (docs/proposals/2026-07-13-recurrence-
  // detector-workpacket.md). The 1b loop above is single-project + retrieved-
  // today only, so a known pattern recurring in a DIFFERENT project was never
  // linked (all 6 recorded recurrence events are within-project). This is a
  // purely ADDITIVE secondary pass — the 1b `todays` loop semantics are
  // untouched.
  //
  // Trigger: the same genuine-recurrence marker path as 1b. Seeds: active
  // corrections of THIS project retrieved-or-captured today whose stamped
  // failure_class is a real class (owner decision 2026-07-14: records without
  // the field read as "other" — never re-classified, never rewritten — and
  // "other" never seeds or matches). Candidates: ALL active corrections across
  // ALL projects with the same failure_class AND ruleSignature (RULE-TEXT
  // tokens ONLY — auto-tags like "rule"/"correction" recur everywhere and made
  // a tags-inclusive overlap ≥ 1 trivially satisfiable in the live-corpus
  // eval) overlap ≥ 1 with the seed — relaxed from check-action's
  // MIN_OVERLAP=2 because the class key already narrows candidates.
  // Outcome routing (owner decision 3): `recurred` is recorded under the
  // MATCHING correction's OWN project slug, not the current session's slug.
  //
  // Fire-and-forget: like 1b, this must NEVER affect the session_end result.
  if (journalWritten) {
    try {
      if (hasGenuineRecurrenceMarker(input.summary)) {
        const todayLocal = new Date().toLocaleDateString("sv");
        const todayUTC = new Date().toISOString().slice(0, 10);
        const nowISO = new Date().toISOString();

        // Seeds — retrieved today (local-TZ, mirrors 1b) OR captured today.
        // `date` is a bare YYYY-MM-DD written by todayDate() (UTC-based), so it
        // is string-compared against BOTH the local and UTC day — never parsed
        // through new Date(), which would shift a bare date across timezones.
        const seeds = readActiveCorrections(slug)
          .filter((c) => {
            const cls: FailureClass = c.failure_class ?? "other";
            if (cls === "other") return false;
            const retrievedToday =
              !!c.last_retrieved &&
              new Date(c.last_retrieved).toLocaleDateString("sv") === todayLocal;
            const capturedToday = c.date === todayLocal || c.date === todayUTC;
            return retrievedToday || capturedToday;
          })
          .map((c) => ({
            id: c.id,
            cls: (c.failure_class ?? "other") as FailureClass,
            sig: ruleSignature(c),
          }));

        if (seeds.length > 0) {
          const projectsDir = projectsRootDir();
          const allSlugs = fs.existsSync(projectsDir)
            ? fs.readdirSync(projectsDir).filter((s) => {
                try {
                  return fs.statSync(path.join(projectsDir, s)).isDirectory();
                } catch {
                  // F5 depth (2026-08-12, followups wave): intentionally left
                  // UNWIRED — a single unreadable dir entry (race, permission)
                  // degrading to "not a project dir" is benign and expected;
                  // see report.
                  return false;
                }
              })
            : [];

          for (const proj of allSlugs) {
            try {
              // Review fix HIGH-2 (2026-07-14): 1b owns within-project
              // recurrence with a stricter evidence standard (summary-topical
              // overlap, trigger evidence). Letting 1c re-judge the same
              // project's corrections on 1 rule-token overlap gave records 1b
              // had verdicted "unknown" a second, weaker bite. Cross-project
              // ONLY — that is the feature's name and its whole point.
              if (proj === slug) continue;
              const candidates = readActiveCorrections(proj);
              if (candidates.length === 0) continue;
              // Lazily read the candidate project's today-outcomes only when a
              // class match exists — most projects short-circuit before this.
              let projTodayOut: Map<string, Set<CorrectionOutcome["kind"]>> | null = null;
              for (const cand of candidates) {
                try {
                  const candCls: FailureClass = cand.failure_class ?? "other";
                  if (candCls === "other") continue; // old/unclassified records never join
                  // Review fix HIGH-2 (2026-07-14): a correction captured
                  // TODAY must not be marked "recurred" on its birth day —
                  // recurred means "the known pattern happened again AFTER it
                  // was recorded". Bare-date string compare against both local
                  // and UTC today, consistent with the seed-side handling.
                  if (cand.date === todayLocal || cand.date === todayUTC) continue;
                  const candSig = ruleSignature(cand);
                  const seedMatch = seeds.find(
                    (s) =>
                      s.cls === candCls &&
                      overlap(s.sig, candSig).length >= 1,
                  );
                  if (!seedMatch) continue;
                  if (projTodayOut === null) projTodayOut = readOutcomesForToday(proj);
                  const firedToday = projTodayOut.get(cand.id);
                  // Mirror the 1b guard: a REAL heeded/recurred outcome already
                  // booked today for this correction is never contradicted or
                  // double-counted (also dedups repeat session_end calls).
                  if (firedToday && (firedToday.has("heeded") || firedToday.has("recurred"))) {
                    continue;
                  }
                  const shared = overlap(seedMatch.sig, candSig);
                  await recordOutcome({
                    correction_id: cand.id,
                    project: proj, // originating correction's own slug (owner decision 3)
                    kind: "recurred",
                    at: nowISO,
                    evidence:
                      `cross-project class join: failure_class "${candCls}" matched ` +
                      `seed ${seedMatch.id} (${slug}); signature overlap: ${shared.slice(0, 5).join(", ")}`,
                    session_id: sessionId,
                  });
                  // Keep the in-memory dedup map coherent within this pass so a
                  // second seed matching the same candidate cannot double-fire.
                  const set = projTodayOut.get(cand.id) ?? new Set<CorrectionOutcome["kind"]>();
                  set.add("recurred");
                  projTodayOut.set(cand.id, set);
                } catch {
                  // Malformed candidate record → skipped; the join continues.
                  // F5 depth (2026-08-12, followups wave): intentionally left
                  // UNWIRED — `candidates` spans every active correction in
                  // one other project; an occasional malformed record is
                  // routine, not a hook failure. See report.
                }
              }
            } catch (err) {
              // Per-project errors are swallowed — don't abort the join
              // F5 depth (2026-08-12, followups wave): a WHOLE project's
              // cross-project join silently failing (e.g. readActiveCorrections
              // itself broken for that slug) is a more specific, actionable
              // signal than the per-candidate skip above — worth its own trace.
              recordHookFailure("session-end-crossproject-join-project", err);
            }
          }
        }
      }
    } catch (err) {
      // Cross-project join must NEVER break session_end — swallow all errors
      // F5 depth (2026-08-12, followups wave): the whole RD-1 subsystem
      // (seed collection, the outer allSlugs scaffolding) breaking silently
      // meant zero cross-project recurrence detection ran for this session,
      // with zero trace anywhere until this fix.
      recordHookFailure("session-end-crossproject-join", err);
    }
  }

  // 2. Update awareness with insights — confirm-first classification
  // Pre-classify each insight against the current index BEFORE passing to
  // awarenessUpdate. This ensures the count tallies are accurate even if
  // awarenessUpdate itself also performs its own similarity check.
  //
  // Fix #2 (dual-channel capture gate, 2026-09-11): insights pass the SAME
  // completeness validation as check()'s structured human_correction first.
  // A failing insight (fragment applies_when like ["good,","then","don't"],
  // fragment title, empty evidence) is STAGED to corrections/_pending/ —
  // never silently dropped, never admitted to awareness (and therefore never
  // the recall corpus). Only the validated remainder proceeds below.
  const validInsights: NonNullable<SessionEndInput["insights"]> = [];
  let insightsPending = 0;
  if (input.insights && input.insights.length > 0) {
    for (const insight of input.insights) {
      const completeness = validateInsightCompleteness(insight);
      if (completeness.ok) {
        validInsights.push(insight);
        continue;
      }
      insightsPending++;
      try {
        await stagePendingCorrection(slug, {
          kind: "insight",
          channel: "session_end_insight",
          text: `${insight.title}\n\nEvidence: ${insight.evidence ?? ""}${insight.action ? `\n\nNot applied: action "${insight.action}"${insight.target ? ` on "${insight.target}"` : ""}` : ""}`,
          rule: insight.title,
          applies_when: insight.applies_when,
          reason: completeness.failures.map((f) => `${f.field}: ${f.reason}`).join("; "),
          source: getSessionId(),
        });
      } catch (err) {
        // Staging is best-effort and must never break session_end; the drop
        // still surfaces via insights_pending + quality_warnings.
        recordHookFailure("session-end-insight-staging", err);
      }
    }
  }

  if (validInsights.length > 0) {
    try {
      // 3.5.4 P0-4a: counts come from what awareness and the index actually
      // did (result.lessons below), not from a pre-pass over the index — the
      // pre-pass said "1 added" for merged, resurrected and refused lessons.
      const scopedTrajectory = input.trajectory
        ? `${slug}: ${input.trajectory}`
        : undefined;
      const result = await awarenessUpdate({
        insights: validInsights.map((i) => ({
          title: i.title,
          evidence: i.evidence,
          applies_when: i.applies_when,
          source: i.source ?? `session_end ${new Date().toISOString().slice(0, 10)}`,
          source_project: slug ?? "_global",
          severity: i.severity,
          action: i.action,
          target: i.target,
        })),
        project: slug,
        trajectory: scopedTrajectory,
      });
      insightsProcessed = result.insights_processed?.length ?? validInsights.length;
      lessonReport = result.lessons;
      insightsAdded = result.lessons.added;
      insightsConfirmed = result.lessons.confirmed;
      awarenessUpdated = true;
    } catch (err) {
      awarenessError = err instanceof Error ? err.message : String(err);
      // Reset tallies on error so they don't misreport — except for lessons a
      // part-way failure had already stored (3.5.4 P0-4a): report those.
      if (err instanceof LessonSaveError) {
        lessonReport = err.lessons;
        insightsAdded = err.lessons.added;
        insightsConfirmed = err.lessons.confirmed;
      } else {
        insightsAdded = 0;
        insightsConfirmed = 0;
        lessonReport = undefined;
      }
      // F5 depth (2026-08-12, followups wave): same invisible-unless-the-
      // caller-checks-the-result-object class as journalWriteError above.
      recordHookFailure("session-end-awareness", err);
    }
  }

  // 3. Consolidate journal to palace.
  // Wave 2: when deferConsolidation is set (harness Stop hook only), hand the
  // compression off to the async dreaming queue instead of running it inline.
  // Default path is unchanged for /arsave, /arsaveall and MCP session_end.
  if (input.deferConsolidation) {
    try {
      ensurePalaceInitialized(slug);
      await enqueueConsolidation({
        project: slug,
        sessionId: getSessionId(),
        reason: "session_end deferred (hook-end)",
      });
    } catch (err) {
      // enqueue is fire-and-forget — never affect the result
      // F5 depth (2026-08-12, followups wave): enqueueConsolidation() itself
      // now reports its OWN internal failures (consolidation-enqueue, in
      // storage/consolidation-queue.ts) and never throws by contract — so in
      // practice the only thing this catch can still see is
      // ensurePalaceInitialized(slug) throwing. Reported under a distinct
      // label so the two failure sources stay distinguishable in hook-health.
      recordHookFailure("session-end-consolidation-enqueue", err);
    }
    palaceConsolidated = false; // compression happens later, off this turn

    // L2: the async dreaming queue fails often and is un-cron'd, so the three
    // safety steps (decay, prune, graduate) historically rarely ran. ALSO run
    // the LOGIN-FREE / LLM-FREE safety pass synchronously here so decay/prune/
    // graduate fire on EVERY hook-end regardless of whether the queue is ever
    // drained. Best-effort — must NEVER throw into the Stop turn.
    try {
      await runSafetyConsolidation(slug, { dryRun: false });
    } catch (err) {
      // safety consolidation is best-effort — never affect the result
      // F5 depth (2026-08-12, followups wave): decay/prune/graduate silently
      // failing across many sessions causes store bloat/staleness with zero
      // diagnostic trail — exactly the invisible-swallow class F5 targets.
      recordHookFailure("session-end-safety-consolidation", err);
    }
  } else {
    try {
      ensurePalaceInitialized(slug);
      await consolidateJournalToPalace(slug);
      palaceConsolidated = true;
    } catch (err) {
      palaceError = err instanceof Error ? err.message : String(err);
      // F5 depth (2026-08-12, followups wave): same invisible-unless-the-
      // caller-checks-the-result-object class as journalWriteError/
      // awarenessError above.
      recordHookFailure("session-end-palace-consolidate", err);
    }

    // L2: the inline consolidate above covers (a) decay+keystones. Add the other
    // two safety steps — (b) prune the unbounded raw archive and (c) graduate
    // above-threshold crystallization candidates — to the manual save paths
    // (/arsave, /arsaveall, MCP session_end) too. Login-free, LLM-free,
    // best-effort: must NEVER throw into the caller.
    try {
      await runSafetyConsolidation(slug, { dryRun: false });
    } catch (err) {
      // safety consolidation is best-effort — never affect the result
      // F5 depth (2026-08-12, followups wave): same rationale as the deferred
      // branch's identically-labeled call above.
      recordHookFailure("session-end-safety-consolidation", err);
    }
  }

  // Wave 5: re-derive the Blind-Spots profile as part of the (synchronous, NOT
  // Stop-hook) consolidation pass. The harness Stop path defers via the queue,
  // so this only runs for /arsave, /arsaveall and MCP session_end — never in the
  // Stop turn. Guarded fire-and-forget — derivation must never affect the result.
  if (!input.deferConsolidation) {
    try {
      recomputeBlindSpots(slug);
    } catch (err) {
      // blind-spots derivation is best-effort — swallow all errors
      // F5 depth (2026-08-12, followups wave): was invisible on failure.
      recordHookFailure("session-end-blind-spots", err);
    }
  }

  // 4. Detect similar recent entries — suggest merge if high overlap
  const mergeSuggestions: MergeSuggestion[] = [];
  try {
    const newKeywords = extractKeywords(input.summary, 6);
    if (newKeywords.length >= 2) {
      const jDirPath = journalDir(slug);
      if (fs.existsSync(jDirPath)) {
        const today = todayISO();
        const files = fs.readdirSync(jDirPath)
          .filter(f => f.endsWith(".md") && f !== "index.md")
          .sort()
          .reverse();

        for (const file of files.slice(0, 30)) { // check last 30 entries
          const dateMatch = file.match(/^(\d{4}-\d{2}-\d{2})/);
          if (!dateMatch) continue;
          const fileDate = dateMatch[1];

          // Skip today's file (we just wrote to it)
          if (fileDate === today) continue;

          // Only check last 7 days
          const daysAgo = (Date.now() - new Date(fileDate).getTime()) / (1000 * 60 * 60 * 24);
          if (daysAgo > 7) break;

          // Read first 500 chars of the file for keyword comparison
          const filePath = path.join(jDirPath, file);
          const content = fs.readFileSync(filePath, "utf-8").slice(0, 1500);
          const existingKeywords = extractKeywords(content, 6);

          // Compute overlap
          const overlap = newKeywords.filter(k =>
            existingKeywords.some(ek => ek.includes(k) || k.includes(ek))
          );

          if (overlap.length >= 3) {
            mergeSuggestions.push({
              file,
              date: fileDate,
              overlap_keywords: overlap,
              reason: `${overlap.length}/${newKeywords.length} keywords overlap with ${file}`,
            });
          }
        }
      }
    }
  } catch {
    /* merge detection is best-effort */
    // F5 depth (2026-08-12, followups wave): intentionally left UNWIRED —
    // purely a cosmetic "consider merging" hint on the printed save card, no
    // data-loss/persistence implication; runs every session so a transient
    // hiccup here would be pure noise in hook-health. See report.
  }

  // 5. Render save card — server-side, always correct
  const date = todayISO();
  const jDir = journalDir(slug);
  const journalCount = fs.existsSync(jDir)
    ? fs.readdirSync(jDir).filter(f => f.endsWith(".md") && f !== "index.md").length
    : 0;

  // Get total awareness insights
  let totalInsights = 0;
  try {
    const awareness = readAwarenessState();
    totalInsights = awareness?.topInsights?.length ?? 0;
  } catch {
    /* non-blocking */
    // F5 depth (2026-08-12, followups wave): intentionally left UNWIRED —
    // read-only display counter for the printed card ("N total"); the actual
    // awareness WRITE path is already covered above (session-end-awareness).
    // See report.
  }

  // Get updated rooms
  let roomNames: string[] = [];
  try {
    const rooms = listRooms(slug);
    roomNames = rooms.slice(0, 3).map(r => r.name);
  } catch {
    /* non-blocking */
    // F5 depth (2026-08-12, followups wave): intentionally left UNWIRED —
    // read-only display list for the printed card; the actual palace
    // consolidation WRITE path is already covered above
    // (session-end-palace-consolidate). See report.
  }

  // Count corrections for this project
  let correctionCount = 0;
  // F2 fix (independent review, 2026-07-20): was a raw template-literal path
  // (bypassed resolveProjectDirName entirely, not just path.join call sites) —
  // routes through paths.ts now, so the count matches what correctionsDir()
  // actually reads/writes for this project.
  //
  // F5 depth (2026-08-12, followups wave): this block had NO try/catch at
  // all — unlike every other display-value read in this section
  // (totalInsights, roomNames above), a corrections/ path that is not a
  // directory (corruption, or the exact ENOTDIR this wave's own tests force
  // to exercise the 1b/1c wires above, which share this same directory)
  // threw UNCAUGHT here, escaping sessionEnd() ENTIRELY — discarding the
  // already-successful journal/awareness/palace work above and defeating
  // every other best-effort guard in this function. Found empirically: the
  // session-end-outcome-verdict / session-end-crossproject-join tests
  // (session-end-hook-health.test.mjs) could not pass without this fix,
  // since they force exactly this condition on the same directory.
  try {
    const corrDir = projectSubPath(slug, "corrections");
    if (fs.existsSync(corrDir)) {
      correctionCount = fs.readdirSync(corrDir).filter(f => f.endsWith(".json")).length;
    }
  } catch (err) {
    recordHookFailure("session-end-correction-count", err);
  }

  const lessonWarnings = lessonReport ? formatLessonWarnings(lessonReport) : [];
  const line = "──────────────────────────────────────────────────────────────";
  const cardLines = [
    line,
    `  AgentRecall  ✓ Saved    ${slug}   ${date}   #${journalCount}`,
    line,
    "",
    `  Journal       ${toDisplayPath(jDir)}/`,
    `                └─ ${date}.md                    ${journalWritten ? "[written]" : journalWriteError ? `[FAILED: ${journalWriteError}]` : "[skipped]"}`,
    "",
    `  Awareness     ${insightsAdded} added, ${insightsConfirmed} confirmed  (${totalInsights} total)`,
    // 3.5.4 P0-4a: what else happened to the lessons. The lines quote STORED
    // titles (another project's evicted lesson, a merge target, an archived
    // lesson), so they are fenced like any other retrieved memory.
    ...(lessonWarnings.length > 0
      ? [`  ⚠ Lessons     ${lessonWarnings.length} note(s) on this save:`, fenceMemory(lessonWarnings.map((w) => `    - ${w}`).join("\n"))]
      : []),
    ...(insightsPending > 0 ? [`  ⏳ Pending      ${insightsPending} insight(s) staged for review (incomplete — see quality_warnings)`] : []),
    ...(awarenessError ? [`  [WARN: awareness update failed: ${awarenessError}]`] : []),
    ...(palaceError ? [`  [WARN: palace consolidation failed: ${palaceError}]`] : []),
    "",
  ];

  if (palaceConsolidated && roomNames.length > 0) {
    // F2 fix (independent review, 2026-07-20): route through paths.ts (see corrDir above).
    const palacePath = `${toDisplayPath(palaceDir(slug))}/`;
    cardLines.push(`  Palace        ${palacePath}`);
    for (let i = 0; i < roomNames.length; i++) {
      const prefix = i === roomNames.length - 1 ? "└─" : "├─";
      cardLines.push(`                ${prefix} rooms/${roomNames[i]}              [updated]`);
    }
    cardLines.push("");
  }

  if (correctionCount > 0) {
    cardLines.push(`  Corrections   ${correctionCount} stored  (always loaded at session start)`);
    cardLines.push("");
  }

  if (mergeSuggestions.length > 0) {
    cardLines.push(`  ⚡ Similar entries found — consider merging:`);
    for (const s of mergeSuggestions.slice(0, 4)) {
      cardLines.push(`     ${s.date}  (${s.overlap_keywords.join(", ")})`);
    }
    cardLines.push("");
  }

  cardLines.push(line);

  const card = cardLines.join("\n");

  const qualityWarnings = checkInsightQuality(input.insights ?? []);

  // Auto-promote confirmed cross-session insights into awareness. A
  // promotion can demote a top insight into a full archive, which drops the
  // archive's oldest lesson; report those drops like the save's own.
  const promotion = await promoteConfirmedInsights(3);
  const promotionDropped = promotion.archive_dropped ?? [];

  // Pipeline integration: caller can close the current phase and/or open a
  // new one as part of this save. No LLM, no auto-detect — explicit only.
  let pipelineClosed: PipelinePhaseAction | undefined;
  let pipelineOpened: PipelinePhaseAction | undefined;

  if (input.close_phase) {
    const cp = input.close_phase;
    const r = await pipelineClose({
      project: slug,
      what_was_hard: cp.what_was_hard,
      how_solved: cp.how_solved,
      synthesis: cp.synthesis,
      status: cp.status,
      related_journal: cp.related_journal,
      related_insights: cp.related_insights,
    });
    pipelineClosed = r.success
      ? { ok: true, order: r.order, phase: r.phase, file_path: r.file_path }
      : { ok: false, error: r.error };
  }

  if (input.open_phase) {
    const op = input.open_phase;
    const r = await pipelineOpen({
      project: slug,
      phase_name: op.phase_name,
      goal: op.goal,
    });
    pipelineOpened = r.success
      ? { ok: true, order: r.order, phase: r.phase, file_path: r.file_path }
      : { ok: false, error: r.error };
  }

  // WS-5: Auto-write cross-agent handoff artifact — fire-and-forget.
  // Only fires when the journal was successfully written (meaningful session).
  // Never affects result or throws to caller.
  let handoffPath: string | undefined;
  if (journalWritten) {
    try {
      const h = writeHandoff(slug);
      handoffPath = h.path;
    } catch (err) {
      // swallow — handoff is best-effort
      // F5 depth (2026-08-12, followups wave): a real disk-write failure on
      // the hook-end-adjacent path, previously invisible (no result field,
      // unlike journal/awareness/palace above).
      recordHookFailure("session-end-handoff", err);
    }
  }

  // Cards v1 — REWRITE the state card at every agent-driven session_end, independent of
  // journalWritten. hook-end leaves it (G5 non-goal; read-time staleness stays honest), and so does
  // `ar saveall` (saveall/arsaveall): its auto-synthesized "Task: <first user message>" summary is not
  // the agent's own account of the session and would reset `updated` and replace `last_session`.
  let stateCardResult: SessionEndResult["state_card"];
  if (input.saveType !== "hook-end" && input.saveType !== "saveall" && input.saveType !== "arsaveall") {
    try {
      const previous = readStateCard(slug);
      const mergeArgs = { state: input.state, trajectory: input.trajectory, summary: input.summary, session: sessionId };
      let merged = mergeStateCard({ previous, ...mergeArgs });
      if (merged) {
        if (!previous) {
          // A card file that exists but did not parse (null here) would be silently replaced by a card that drops its goal/blockers/pointers: keep it as .bak-<ts> first.
          const moved = backupUnreadableStateCard(slug);
          // Two first session_ends can race: a valid card that landed between our read and now is left in place by the backup — merge onto it instead of overwriting it with a card built from nothing. Only a regular file that was not moved can be that card (a directory or a rename failure already warned once).
          const cardFile = stateCardPath(slug);
          const landed = !moved && fs.existsSync(cardFile) && fs.statSync(cardFile).isFile() ? readStateCard(slug) : null;
          if (landed) merged = mergeStateCard({ previous: landed, ...mergeArgs }) ?? merged;
        }
        writeStateCard(slug, merged.card);
      }
      stateCardResult = { written: merged !== null, truncated: merged?.truncated ?? [] };
    } catch (err) {
      recordHookFailure("session-end-state-card", err);
      stateCardResult = { written: false, truncated: [] };
    }
  }

  // v3.6 Wave 4 — deterministic habit induction (user scope only: always hosted, locally opt-in). Candidates and
  // proposals only, never active; best-effort, so a failure here never blocks the save or the exit.
  let habitsPending = 0;
  if (userScopeEnabled() && input.saveType !== "hook-end") {
    try {
      habitsPending = (await runHabitInduction()).proposed;
    } catch (err) {
      recordHookFailure("session-end-habit-induction", err);
      habitsPending = countPendingHabits();
    }
  }
  const cardWithPromotion = promotionDropped.length > 0
    ? `${card}\n  ⚠ Promotion     ${promotionDropped.length} note(s):\n${fenceMemory(promotionDropped.map((d) => `    - Lesson '${d.title}' (project ${d.project}) dropped from the awareness archive (cap 50)`).join("\n"))}`
    : card;
  const cardWithHabits = habitsPending > 0
    ? `${cardWithPromotion}\n  ⏳ Habits        ${habitsPending} proposed habit${habitsPending === 1 ? " awaits" : "s await"} the owner's review (not active until approved)`
    : cardWithPromotion;
  const archiveDroppedAll = [...(lessonReport?.archive_dropped ?? []), ...promotionDropped];

  const result: SessionEndResult = {
    success: journalWritten || awarenessUpdated,
    journal_written: journalWritten,
    ...(journalWriteError ? { journal_write_error: journalWriteError } : {}),
    insights_processed: insightsProcessed,
    insights_added: insightsAdded,
    insights_confirmed: insightsConfirmed,
    ...(lessonReport?.merged.length ? { insights_merged: lessonReport.merged } : {}),
    ...(lessonReport?.resurrected.length ? { insights_resurrected: lessonReport.resurrected } : {}),
    ...(lessonReport?.demoted.length ? { insights_demoted: lessonReport.demoted } : {}),
    ...(archiveDroppedAll.length ? { insights_archive_dropped: archiveDroppedAll } : {}),
    ...(lessonReport?.evicted.length ? { insights_evicted: lessonReport.evicted } : {}),
    ...(lessonReport?.not_indexed.length ? { insights_not_indexed: lessonReport.not_indexed } : {}),
    ...(lessonReport?.rejected.length ? { insights_rejected: lessonReport.rejected } : {}),
    ...(lessonReport?.updated ? { insights_updated: lessonReport.updated } : {}),
    ...(lessonReport?.replaced ? { insights_replaced: lessonReport.replaced } : {}),
    ...(lessonReport?.target_not_found ? { insights_target_not_found: lessonReport.target_not_found } : {}),
    ...(lessonReport?.target_not_owned ? { insights_target_not_owned: lessonReport.target_not_owned } : {}),
    ...(insightsPending > 0 ? { insights_pending: insightsPending } : {}),
    awareness_updated: awarenessUpdated,
    ...(awarenessError ? { awareness_error: awarenessError } : {}),
    palace_consolidated: palaceConsolidated,
    ...(palaceError ? { palace_error: palaceError } : {}),
    card: cardWithHabits,
    merge_suggestions: mergeSuggestions.length > 0 ? mergeSuggestions : undefined,
    quality_warnings: qualityWarnings.length > 0 ? qualityWarnings : undefined,
    ...(pipelineClosed ? { pipeline_closed: pipelineClosed } : {}),
    ...(pipelineOpened ? { pipeline_opened: pipelineOpened } : {}),
    ...(handoffPath ? { handoff_path: handoffPath } : {}),
    ...(stateCardResult ? { state_card: stateCardResult } : {}),
    ...(habitsPending > 0 ? { habits_pending: habitsPending } : {}),
    ...(usageWarning ? { usage_warning: usageWarning } : {}),
  };

  // C2: cache this result under (session, project, fingerprint) so an
  // IDENTICAL repeat call short-circuits above as a no-op. A session_end call
  // with different content computes a different fingerprint and simply
  // overwrites this entry with its own new result.
  setCachedSessionEnd(slug, fingerprint, result);
  recordLifecycleEvent("session_end", sessionId, slug, false);

  return result;
}
