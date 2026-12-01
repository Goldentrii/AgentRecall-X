/**
 * safety-consolidation.ts — the LOGIN-FREE, LLM-FREE background safety pass.
 *
 * The operator's #1 priority: the three maintenance steps that keep memory
 * healthy (FSRS/salience decay, raw-archive retention, candidate graduation)
 * must run AUTOMATICALLY and WITHOUT a Claude login or any OPENAI_API_KEY.
 *
 * Before this module those steps only fired when the un-cron'd overnight
 * dreaming agent drained the async queue (`ar consolidate-async`), which fails
 * often — so decay rarely ran, pruneRawArchive had ZERO callers (the archive
 * grew unbounded), and crystallization candidates never graduated.
 *
 * This pass wires the EXISTING, already-headless primitives together:
 *   (a) decay     → consolidateJournalToPalace (runs runDecayPass + markKeystones
 *                   internally; pure regex/fs, no LLM)
 *   (b) prune     → pruneRawArchive (the dead retention pass), gated by the
 *                   `.consumed.json` marker which this pass advances by the
 *                   deterministic "older than the retention window ⇒ distilled"
 *                   rule (monotonic ⇒ idempotent)
 *   (c) graduate  → findCrystallizationCandidates + a DETERMINISTIC threshold
 *                   rule that re-titles the strongest member `CRYSTALLIZED: …`.
 *                   No LLM-authored summary — that stays the optional dreaming
 *                   path. Idempotent because findCrystallizationCandidates
 *                   excludes already-CRYSTALLIZED titles.
 *                   NOTE (sync side effect): when a candidate actually graduates,
 *                   this step persists the mutated awareness state and calls
 *                   renderAwareness, which (via writeAwareness) fires a GATED,
 *                   non-blocking Supabase sync of the awareness markdown. The
 *                   sync is a no-op unless Supabase is configured AND sync_enabled
 *                   (readSupabaseConfig returns null otherwise), so it never
 *                   requires a network round-trip or a login to complete the pass
 *                   — it does NOT violate the login-free contract below. dryRun
 *                   and "nothing graduated" paths perform NO write and NO sync.
 *
 * HARD contract:
 *   - NONE of the three steps may require an LLM / OPENAI_API_KEY / Claude login.
 *   - EACH step is wrapped in its own try/catch so one throwing does NOT abort
 *     the others (best-effort, per-step isolation).
 *   - dryRun computes counts but writes NOTHING.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { consolidateJournalToPalace } from "../palace/consolidate.js";
import { runDecayPass } from "../palace/decay-pass.js";
import {
  pruneRawArchive,
  type PruneRawArchiveResult,
} from "../storage/archive-prune.js";
import {
  findCrystallizationCandidates,
  mutateAwarenessState,
  type CrystallizationCandidate,
} from "../palace/awareness.js";
import { archiveRawDir } from "../storage/paths.js";
import { pruneActionLogs } from "../storage/action-log.js";
import { readJsonSafe, writeJsonAtomic } from "../storage/fs-utils.js";
import { readSupabaseConfig } from "../supabase/config.js";
import {
  DEFAULT_ARCHIVE_RETENTION_DAYS,
  resolveRetentionDays,
} from "../storage/retention.js";

const DAY_MS = 86_400_000;

// The raw-archive retention window now lives in storage/retention.ts (single
// source of truth shared with store-doctor.ts, so the pruner and the integrity
// check can never disagree on the threshold). Re-exported here for barrel /
// back-compat consumers that import it from this module.
export { DEFAULT_ARCHIVE_RETENTION_DAYS };

/** Deterministic graduation floor: a crystallization candidate graduates when
 *  its members together carry at least this many confirmations. Layered on top
 *  of findCrystallizationCandidates' own minCluster/minTotalConfirm gates so the
 *  rule is purely numeric — NO LLM judgement. Overridable via the runSafety
 *  opt, the AGENT_RECALL_GRADUATION_MIN_CONFIRMATIONS env var, or config.json
 *  `graduation_min_confirmations` (resolved in that order by
 *  resolveGraduationMinConfirmations). */
export const DEFAULT_GRADUATION_MIN_CONFIRMATIONS = 8;

export interface SafetyDecayResult {
  ran: boolean;
  /** Skills + rooms scanned by the decay pass (0 when it could not run). */
  scanned: number;
  /** Objects flagged archived this pass (or that WOULD be, when dryRun). */
  archived: number;
  error?: string;
}

export interface SafetyPruneResult {
  ran: boolean;
  scanned: number;
  /** Aged + distilled segments gzipped (0 in dryRun). */
  gzipped: number;
  /** Segments removed outright (only when mode === "remove"). */
  removed: number;
  /** Candidates matching BOTH gates (old AND consumed). */
  eligible: number;
  /** `lastConsumedAt` the marker was advanced TO (or would be, in dryRun). */
  consumedThrough: string | null;
  error?: string;
}

export interface SafetyGraduateResult {
  ran: boolean;
  /** Crystallization candidates surfaced this pass. */
  candidates: number;
  /** Candidates that crossed the deterministic threshold and graduated (or
   *  would, in dryRun). */
  graduated: number;
  /** Titles graduated this pass (for traceability). */
  graduatedTitles: string[];
  error?: string;
}

export interface SafetyConsolidationResult {
  project: string;
  dryRun: boolean;
  decay: SafetyDecayResult;
  pruned: SafetyPruneResult;
  graduated: SafetyGraduateResult;
}

export interface SafetyConsolidationOptions {
  /** When true, compute counts but write nothing. Default false. */
  dryRun?: boolean;
  /** Override the raw-archive retention window (days). */
  olderThanDays?: number;
  /** Override the deterministic graduation confirmation floor. */
  minConfirmations?: number;
}

/**
 * Resolve the graduation confirmation floor: explicit opt >
 * AGENT_RECALL_GRADUATION_MIN_CONFIRMATIONS env > config.json
 * `graduation_min_confirmations` > DEFAULT_GRADUATION_MIN_CONFIRMATIONS.
 *
 * Mirrors resolveRetentionDays so the two numeric knobs resolve identically.
 */
function resolveGraduationMinConfirmations(explicit?: number): number {
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) {
    return explicit;
  }
  const env = process.env.AGENT_RECALL_GRADUATION_MIN_CONFIRMATIONS;
  if (env) {
    const n = Number(env);
    if (Number.isFinite(n) && n > 0) return n;
  }
  try {
    const cfg = readSupabaseConfig() as unknown as {
      graduation_min_confirmations?: number;
    } | null;
    if (
      cfg &&
      typeof cfg.graduation_min_confirmations === "number" &&
      cfg.graduation_min_confirmations > 0
    ) {
      return cfg.graduation_min_confirmations;
    }
  } catch {
    // config read is best-effort — fall through to default
  }
  return DEFAULT_GRADUATION_MIN_CONFIRMATIONS;
}

/**
 * Advance the raw-archive `.consumed.json` marker to "now − olderThanDays".
 *
 * Definition of "consumed" (single agreed definition, shared verbatim with
 * archive-prune.ts): a raw segment whose content has been folded into the palace
 * by the (regex, login-free) journal→palace consolidation. Segments older than
 * the retention window have necessarily already been consolidated, so they count
 * as consumed. Advancing the marker to the age cutoff lets pruneRawArchive
 * actually fire on those aged segments while still PROTECTING anything newer than
 * the window (the consumed gate stays meaningful). This is the writer for the
 * exact `mtime <= lastConsumedAt` contract pruneRawArchive reads.
 *
 * MONOTONIC: never moves the marker backward. This is what makes the whole pass
 * idempotent — a re-run with no newly-aged segments advances nothing and prunes
 * nothing. Reuses the EXISTING checkpoint file; invents no new one.
 *
 * Returns the lastConsumedAt the marker is (or would be, in dryRun) set to.
 */
function advanceConsumeMarker(
  slug: string,
  olderThanDays: number,
  dryRun: boolean,
): string | null {
  const dir = archiveRawDir(slug);
  if (!fs.existsSync(dir)) return null;

  const markerPath = path.join(dir, ".consumed.json");
  const existing = readJsonSafe<{
    lastConsumedOffset?: number;
    lastConsumedAt?: string | null;
  }>(markerPath);

  const prevMs = existing?.lastConsumedAt
    ? new Date(existing.lastConsumedAt).getTime()
    : 0;
  const cutoffMs = Date.now() - olderThanDays * DAY_MS;

  // Monotonic: only advance forward. If the marker already covers the cutoff,
  // there is nothing to do — re-runs become no-ops here.
  if (!(cutoffMs > prevMs)) {
    return existing?.lastConsumedAt ?? null;
  }

  const next = new Date(cutoffMs).toISOString();
  if (!dryRun) {
    writeJsonAtomic(markerPath, {
      lastConsumedOffset: existing?.lastConsumedOffset ?? 0,
      lastConsumedAt: next,
    });
  }
  return next;
}

/**
 * Step (c): graduate above-threshold crystallization candidates by re-titling
 * the strongest member insight `CRYSTALLIZED: <title>`. Deterministic threshold
 * ONLY — no LLM-authored summary. Idempotent: findCrystallizationCandidates
 * excludes already-CRYSTALLIZED titles, so a graduated insight never re-graduates.
 */
/** Exported for tests (fix10 review LOW-10): the crystallized-member skip is
 *  a belt-and-braces invariant the public API cannot currently reach (the
 *  default finder never emits such clusters) — pin it directly. Not part of
 *  the core barrel. */
export async function graduateCandidates(
  candidates: CrystallizationCandidate[],
  minConfirmations: number,
  dryRun: boolean,
): Promise<{ graduated: number; titles: string[] }> {
  const eligible = candidates.filter(
    (c) =>
      c.total_confirmations >= minConfirmations &&
      // fix10: a cluster containing an already-CRYSTALLIZED member has already
      // graduated — its principle exists; new members merely accrue evidence.
      // Without this guard, includeCrystallizedEvidence clusters would
      // re-graduate one fresh member per pass (runaway re-titling). The
      // default finder never emits such clusters, so this is a belt-and-
      // braces invariant, not a behavior change.
      (c.crystallized_members ?? 0) === 0,
  );
  if (eligible.length === 0) return { graduated: 0, titles: [] };

  // fix6-locks: read→re-title→write as ONE locked span (mutateAwarenessState)
  // — the old unlocked read here raced concurrent addInsight writers.
  return mutateAwarenessState((state) => {
    if (!state) return { result: { graduated: 0, titles: [] } };

    const titles: string[] = [];
    let mutated = false;

    for (const cand of eligible) {
      // Pick the strongest member (most confirmations) that is still un-graduated.
      const members = state.topInsights
        .filter((i) => cand.insight_ids.includes(i.id))
        .filter((i) => !/^\s*(crystallized|critical)\b/i.test(i.title ?? ""));
      if (members.length === 0) continue; // already graduated → idempotent skip

      members.sort((a, b) => b.confirmations - a.confirmations);
      const lead = members[0];
      const newTitle = `CRYSTALLIZED: ${lead.title}`;
      titles.push(newTitle);

      if (!dryRun) {
        lead.title = newTitle;
        mutated = true;
      }
    }

    return {
      state: mutated && !dryRun ? state : undefined,
      result: { graduated: titles.length, titles },
    };
  });
}

/**
 * Run the three best-effort, LOGIN-FREE, LLM-FREE safety-consolidation steps
 * for a project. Each step is isolated in its own try/catch: one throwing never
 * aborts the others. dryRun computes counts but writes nothing.
 */
export async function runSafetyConsolidation(
  project: string,
  opts: SafetyConsolidationOptions = {},
): Promise<SafetyConsolidationResult> {
  const dryRun = opts.dryRun === true;
  const olderThanDays = resolveRetentionDays(opts.olderThanDays);
  const minConfirmations = resolveGraduationMinConfirmations(opts.minConfirmations);

  const decay: SafetyDecayResult = { ran: false, scanned: 0, archived: 0 };
  const pruned: SafetyPruneResult = {
    ran: false,
    scanned: 0,
    gzipped: 0,
    removed: 0,
    eligible: 0,
    consumedThrough: null,
  };
  const graduated: SafetyGraduateResult = {
    ran: false,
    candidates: 0,
    graduated: 0,
    graduatedTitles: [],
  };

  // ── (a) decay + keystones ──────────────────────────────────────────────
  // consolidateJournalToPalace runs runDecayPass + markKeystones internally and
  // is pure regex/fs (no LLM). In dryRun we MUST NOT write, so call runDecayPass
  // directly with dryRun:true instead of the full (always-writing) consolidate.
  //
  // Counting note: runDecayPass skips already-archived objects, so a post-write
  // re-count would under-report. Capture the candidate count from a dryRun pass
  // FIRST (pre-write), then run the real consolidate to apply the flags.
  try {
    const report = await runDecayPass(project, { dryRun: true });
    decay.scanned = report.scanned;
    decay.archived = report.archived_candidates.length;
    if (!dryRun) {
      // Distill journal → palace (regex), which internally applies the decay
      // flags. Counts already captured above (pre-write) so they stay honest.
      await consolidateJournalToPalace(project);
    }
    decay.ran = true;
  } catch (err) {
    decay.error = err instanceof Error ? err.message : String(err);
  }

  // ── (b) prune raw archive (retention) ──────────────────────────────────
  try {
    // Advance the consume marker so aged, already-distilled segments become
    // prunable (the marker is the load-bearing safety guard). Monotonic.
    const consumedThrough = advanceConsumeMarker(project, olderThanDays, dryRun);
    pruned.consumedThrough = consumedThrough;

    const res: PruneRawArchiveResult = pruneRawArchive(project, {
      olderThanDays,
      dryRun,
    });
    pruned.scanned = res.scanned;
    pruned.gzipped = res.gzipped;
    pruned.removed = res.removed;
    pruned.eligible = res.eligible;
    // pruneRawArchive recomputes consumedThrough from the marker we just wrote;
    // prefer its value when present (they agree in non-dryRun).
    pruned.consumedThrough = res.consumedThrough ?? consumedThrough;
    pruned.ran = true;
  } catch (err) {
    pruned.error = err instanceof Error ? err.message : String(err);
  }

  // ── (b2) agent-resume §1.10: action logs, 30 days after finalize (global, not per project; manifest first) ──
  if (!dryRun) {
    try { pruneActionLogs(); } catch { /* never throws by contract — defensive */ }
  }

  // ── (c) graduate crystallization candidates (deterministic threshold) ───
  try {
    const candidates = findCrystallizationCandidates();
    graduated.candidates = candidates.length;
    const g = await graduateCandidates(
      candidates,
      minConfirmations,
      dryRun,
    );
    graduated.graduated = g.graduated;
    graduated.graduatedTitles = g.titles;
    graduated.ran = true;
  } catch (err) {
    graduated.error = err instanceof Error ? err.message : String(err);
  }

  return { project, dryRun, decay, pruned, graduated };
}
