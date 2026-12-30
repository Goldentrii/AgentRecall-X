/**
 * session_start — combined cold-start in one call.
 *
 * Replaces: journal_cold_start + palace_walk + recall_insight
 * Target: <400 tokens output. No awareness duplication.
 *
 * Cards v2 (G6): `mode: "cards"` (the agent-facing default at the MCP tool, hook-start and the SDK) loads
 * Owner → HARD RULES (P0 corrections and behaviour policies) → State, plus the one-line pending-review
 * count and the Portfolio of other active projects, and nothing else; `mode: "full"` (this function's own default) is the complete
 * payload. Side effects run in both modes — see the `full` guards below.
 */

import { resolveProject, slugForDetectedName, routeTenantProject, type RoutedBy } from "../storage/project.js";
import { resolveProjectAlias, readProjectAliases } from "../storage/project-aliases.js";
import { buildPortfolioView, PORTFOLIO_MAX, type PortfolioEntry, type PortfolioOverflowEntry, type PortfolioView } from "./portfolio.js";
import { resetOwnedFiles, getSessionId, claimSessionStartOnce } from "../storage/session.js";
import { recordLifecycleEvent } from "../storage/lifecycle-telemetry.js";
import { bookkeep } from "../storage/deferred-bookkeeping.js";
import { ensurePalaceInitializedForRead, listRooms, isRoomStale, countRoomEntries } from "../palace/rooms.js";
import { DEFAULT_PALACE_ROOMS, getRoot, isTenantScoped, agentCorrectionsStaged, requestSessionRef } from "../types.js";
import { readIdentity } from "../palace/identity.js";
import { readIdentityCard } from "../storage/identity-card.js";
import { readStateCard, stateCardHasContent, type StateCard } from "../storage/state-card.js";
import { readAwarenessState, fetchDashboardArchivedTitles } from "../palace/awareness.js";
import { recallInsights, readInsightsIndex } from "../palace/insights-index.js";
import { journalDirs, palaceDir, projectSubPath, USER_SCOPE_PROJECT, userScopeEnabled } from "../storage/paths.js";
import { extractSection } from "../helpers/sections.js";
import { todayISO, truncateUtf8Bytes } from "../storage/fs-utils.js";
import { readAlignmentLog, extractWatchPatterns, computeDecisionCalibration, type WatchForPattern } from "../helpers/alignment-patterns.js";
import { readCorrections, readActiveCorrections, readP0Corrections, recordOutcome, getCorrectionKPIs, rankCorrections, fullRuleOf, displayRule, distillRuleIdentity, type CorrectionRecord } from "../storage/corrections.js";
import { activationEnabled, activationTieBreak, loadAssocGraph, todayDayString } from "../retrieval/activation.js";
// Evolution p4 (2026-09-17) — soft-constraint ladder render tag. `tierOf` is
// recomputed FRESH here (never reads CorrectionRecord.tier — that field is a
// write-time cache, see corrections.ts's doc comment on it and retier.ts's
// CHALLENGE resolution) so the tag shown at session_start is always current,
// not whatever `ar corrections retier --write` last persisted.
import { tierOf } from "./retier.js";
import { listPendingCorrections } from "../storage/pending.js";
import { activeHabitsFor } from "../storage/habits.js";
import { readBlindSpots } from "../storage/blind-spots-store.js";
import { predictCorrection } from "./predict-correction.js";
import { extractKeywords } from "../helpers/auto-name.js";
import { isJournalFile, isRescueSourceTag } from "../helpers/journal-filter.js";
import { readTierCandidates, type MemoryCandidate } from "../retrieval/candidates.js";
import { applyScope } from "../retrieval/scope.js";
import { hasCaptureLogs, readRecentCaptures, type CaptureLogEntry } from "../helpers/journal-files.js";
import { readRecentSessions, formatAgo } from "../storage/recency-index.js";
import { wmList, wmRead, guessSlugFromWmLines, WM_LIVE_WINDOW_MS, rescueOrphanedWorkingMemory } from "../storage/working-memory.js";
import { archiveExpiredUnclaimed, countUnclaimedSessions } from "../storage/unclaimed.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { readSupabaseConfig } from "../supabase/config.js";
import { backfill, gatherProjectBackfillFiles } from "../supabase/sync.js";
import { listMilestones } from "../palace/pipeline.js";
import { getDreamHealth, type DreamHealth } from "../storage/dream-health.js";
import { readBehaviorPolicies, recordPolicyLoad, type BehaviorRule } from "../storage/behavior-policies.js";
import { buildRecognition, type RecognitionPayload } from "./recognition-builder.js";
import { runStoreDoctor, storeDoctorBanner } from "./store-doctor.js";
import {
  isExperimentEnabled,
  assignArm,
  logABResult,
  warnForcedWithoutEnabled,
  type Arm,
  type ABAssignment,
} from "../storage/ab-experiment.js";

/** Slice text at the nearest word boundary, avoiding mid-word truncation. */
function sliceAtWord(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  const sliced = text.slice(0, maxLen);
  const lastSpace = sliced.lastIndexOf(" ");
  return lastSpace > maxLen * 0.6 ? sliced.slice(0, lastSpace) : sliced;
}

/**
 * Fable option 2 (label-not-scope, 2026-08-30, wave/pipe-w4b-continuity-
 * label) — the SINGLE derivation point for "is this continuity entry from
 * the project the caller is currently in, or orientation from elsewhere".
 *
 * Continuity is deliberately cross-project (F2, continuity wave
 * 2026-07-31) — this function does not scope/filter anything, it only
 * answers a labeling question so a caller/renderer can DISTINGUISH "your
 * own project's continuity" from "recent work elsewhere" instead of
 * presenting every entry identically. Every cross-project entry keeps
 * surfacing regardless of what this returns (the shipped cross-project
 * contract in session-start-continuity.test.mjs is untouched by this
 * function's existence).
 *
 * Used at TWO call sites that must stay in lockstep instead of drifting:
 *  1. sessionStart()'s own continuity assembly, to COMPUTE the
 *     `is_current_project` field on each entry at construction time (called
 *     with an entry that has no `is_current_project` yet, so it always
 *     falls through to the slug comparison below).
 *  2. Renderers (MCP formatTerse, CLI hook-start), to READ the label —
 *     trusting the precomputed field when present, falling back to the
 *     identical slug comparison for any entry that predates this field
 *     (e.g. a hand-built SessionStartResult fixture in a renderer's own
 *     unit test) so three renderers never re-implement three slightly
 *     different versions of "slug === currentSlug".
 *
 * A null/empty/undefined entry slug is treated as NOT the current project
 * (never crashes on a malformed ledger row, never false-positives a match
 * between two empty strings) — compares the RESOLVED current slug (the
 * caller's `slug` after `resolveProject()`), never raw unresolved input.
 */
export function isCurrentProjectContinuityEntry(
  entry: { slug?: string | null; is_current_project?: boolean },
  currentSlug: string,
): boolean {
  if (typeof entry.is_current_project === "boolean") return entry.is_current_project;
  return Boolean(entry.slug) && entry.slug === currentSlug;
}

/**
 * Fable option 2 (label-not-scope, 2026-08-30) — shared per-line label
 * marker for a continuity entry. Used by every text renderer (MCP
 * formatTerse, CLI hook-start case) so the "this is NOT this project's own
 * continuity" marker cannot drift between renderers by being re-implemented
 * three times. Empty string for a current-project (or legacy/unlabeled)
 * entry; "↪ " for a cross-project one. Pure formatting — no I/O, no
 * filtering (the entry still renders either way).
 */
export function continuityEntryMarker(
  entry: { slug?: string | null; is_current_project?: boolean },
  currentSlug: string,
): string {
  return isCurrentProjectContinuityEntry(entry, currentSlug) ? "" : "↪ ";
}

/**
 * Fable option 2 (label-not-scope, 2026-08-30) — shared continuity section
 * header text. Frames the WHOLE block as orientation when every surfaced
 * entry is cross-project (`continuity_all_cross_project`), otherwise keeps
 * the original neutral header both renderers already shipped. Single
 * derivation point so the header string itself cannot drift between the
 * MCP and CLI renderers.
 */
export function continuityHeaderText(allCrossProject: boolean | undefined): string {
  return allCrossProject
    ? "⏪ Continuity — orientation only (recent work elsewhere; nothing yet in this project):"
    : "⏪ Continuity (recent work, other projects included):";
}

/**
 * v3.6 hosted hygiene — the one-line empty state of a hosted (tenant-scoped) memory. A new hosted user has no CLI,
 * and `remember` only stores notes (they never reach HARD RULES), so the first rules must go through check's
 * structured human_correction. Behind the owner gate (agentCorrectionsStaged) they are proposals the owner approves.
 * One line on purpose: the tray (apps/tray/src/view.ts) recognises it by the "No memory yet for <slug>: " prefix.
 * `hasMemory` (cards mode, project has journals/palace notes but no cards) gives the "No rules or state card yet"
 * line instead: not a fresh memory, so the tray must not treat it as one.
 */
export function hostedEmptyState(slug: string, staged: boolean = agentCorrectionsStaged(), hasMemory: boolean = false): string {
  const how = staged
    ? "then propose each with check using human_correction {rule, why, applies_when} (kind:'principle' + tradeoff for principles); each activates once the owner approves."
    : "then record each with check using human_correction {rule, why, applies_when} (kind:'principle' + tradeoff for principles).";
  // 2026-11-28: a project with journals or palace notes but no rules/cards is not a new memory (cards mode reads neither).
  if (hasMemory) return `No rules or state card yet for ${slug}: memory exists (use recall). Ask the user which rules every agent should follow, ${how} session_end writes the state card (with success_metrics).`;
  return `No memory yet for ${slug}: new AgentRecall memory. Ask the user which rules every agent should follow, ${how} Do not save rules with remember (notes only). session_end writes the first state card (with success_metrics).`;
}

/**
 * True when the project holds any memory file beyond the cards: a journal (live or archived), a capture log, or a
 * palace room entry (a `### ` line in a .md file of a palace room directory): the same evidence full mode's emptiness check reads. Cards mode skips those reads, so this runs
 * only on its empty path, to tell "no cards yet" from "a new memory". Never throws.
 */
function hasProjectMemoryFiles(slug: string): boolean {
  try {
    for (const dir of journalDirs(slug, true)) {
      try { if (fs.readdirSync(dir).some(isJournalFile)) return true; } catch { /* unreadable: look further */ }
    }
    if (hasCaptureLogs(slug)) return true;
    // Room directories listed directly (an imported room may lack _room.json; listRooms would also count every room
    // twice to sort), stopping at the first room with an entry. Entries are counted by countRoomEntries, the shared
    // count-only reader (never returns content), so this unit reads no file content itself.
    let rooms: string[] = [];
    try { rooms = fs.readdirSync(path.join(palaceDir(slug), "rooms")); } catch { return false; }
    return rooms.some((room) => countRoomEntries(slug, room) > 0); // a stray file: countRoomEntries returns 0
  } catch {
    return false;
  }
}

/**
 * v3.6 Wave 3 — hosted: the one-line state of a session_start whose project could not be routed (routed_by "none").
 * Nothing is guessed: the agent is told to name a project, and that unnamed writes are staged, not filed in main.
 */
export function unroutedState(portfolio: Array<{ slug: string }>): string {
  const names = portfolio.slice(0, 6).map((p) => p.slug).join(", ");
  return `No project matched this session (routed_by: none), so nothing was guessed. Ask the user which project this is${names ? ` (active: ${names})` : ""} and pass it as project on session_start and every later call; writes without a project are staged in _unclaimed, not filed into a project.`;
}

/**
 * Project a full CorrectionRecord to the slim payload shape.
 *
 * KPI counters (retrieved_count, heeded_count, precision, proof_confidence, etc.)
 * are stripped — they are internal bookkeeping and add ~60 tokens per correction
 * without helping the LLM act. The agent reads `rule` + `severity` to comply.
 *
 * `context` is included only when it contains materially more text than `rule`
 * (i.e. len > rule.len + 20 chars). When rule == context (the common case),
 * omitting context saves ~50% of per-correction payload.
 */
function toSlimCorrection(c: CorrectionRecord, asOfDay: string): SlimCorrection {
  const slim: SlimCorrection = {
    id: c.id,
    severity: c.severity,
    // 3.5.4: the whole rule (derived from context for rules 3.5.3 stored cut), bounded with a visible "…".
    rule: displayRule(c),
    // Evolution p4 — additive presentation tag; see this file's import
    // comment on `tierOf` for why it is recomputed rather than read off
    // `c.tier`. Never fed back into ranking/budget — see applyCorrectionBudget,
    // which only ever reads `severity`/`rule`/`context` from this shape.
    tier: tierOf(c, asOfDay),
  };
  // v3.6 Wave 2A: set only on a user-scope rule, so a project rule's slim shape is unchanged.
  if (c.scope === "user") slim.scope = "user";
  const rule = fullRuleOf(c);
  let ctx = (c.context ?? "").trim();
  // The rule is already in `rule` (whole since 3.5.4): keep only what context adds.
  if (rule && ctx.startsWith(rule)) ctx = ctx.slice(rule.length).trim();
  // Include context only when it adds ≥20 chars of additional content.
  if (ctx && ctx !== rule && ctx.length >= 20) {
    slim.context = sliceAtWord(ctx, 300);
  }
  return slim;
}

/** v3.6 Wave 2A — at most this many P1 rules are shown in `advisory_rules`; the rest are counted in `rules_more`. */
const ADVISORY_RULES_MAX = 10;
/** At most this many design principles are shown in `principles`; the rest are counted in `principles_more`. */
const PRINCIPLES_MAX = 10;

/** An advisory (P1) rule for the payload: the rule only, no context and no KPI fields; `scope` only on a user rule. */
function toAdvisoryRule(c: CorrectionRecord): SlimCorrection {
  return { id: c.id, severity: c.severity, rule: displayRule(c), ...(c.scope === "user" ? { scope: "user" as const } : {}) };
}

/** A design principle for the payload: rule + optional tradeoff; `scope` only on a user principle. */
function toSlimPrinciple(c: CorrectionRecord): SlimCorrection {
  return {
    id: c.id,
    severity: c.severity,
    rule: displayRule(c),
    ...(c.scope === "user" ? { scope: "user" as const } : {}),
    ...(c.tradeoff ? { tradeoff: sliceAtWord(c.tradeoff, 160) } : {}),
  };
}

/**
 * In-memory copies tagged by the scope they were READ from (never by what the file claims): user-scope records get
 * `scope: "user"`, project records lose any `scope` field. The tag decides the render marker and the outcome ledger.
 */
function tagScope(records: CorrectionRecord[], user: boolean): CorrectionRecord[] {
  return records.map((r) => {
    const { scope: _ignored, ...rest } = r;
    return user ? { ...rest, scope: "user" as const } : rest;
  });
}

/**
 * Keep the first record of each distilled rule identity (distillRuleIdentity of the whole rule), skipping identities
 * already in `seen`, and add the kept identities to `seen`. Callers list user-scope records first so the user record
 * wins a cross-scope duplicate. An empty identity never matches anything.
 */
function dedupeByRuleIdentity(records: CorrectionRecord[], seen: Set<string>): CorrectionRecord[] {
  const out: CorrectionRecord[] = [];
  for (const r of records) {
    const key = distillRuleIdentity(fullRuleOf(r));
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push(r);
  }
  return out;
}

/**
 * Hard per-section budget cap for the session_start payload.
 *
 * BUDGET BASIS: the `*_total` budgets are measured against the JSON-SERIALIZED
 * length of each item (`JSON.stringify(item).length` summed per section), NOT
 * raw field chars — so keys, quotes, and escapes count against the budget.
 * Per-field limits (`correction_context`, `insights_title`, …) ARE raw char caps
 * applied to the field text before serialization.
 *
 * Token estimate: chars / 4 (conservative; real tokenizer would give ~same for English prose).
 * P0 corrections ALWAYS survive the cap regardless of position — they are the
 * highest-priority behavioral rules and must never be silently trimmed. When
 * P0s alone exceed corrections_total, the section intentionally exceeds its
 * budget (see applyCorrectionBudget).
 *
 * Budget allocation (serialized chars — divide by 4 for token equiv):
 *   corrections:     1200 (~300 tokens)  — P0s always kept, may overflow on dense P0s
 *   insights:        700  (~175 tokens)
 *   active_rooms:    500  (~125 tokens)
 *   recent_captures: 550  (~140 tokens)
 *   recent briefs:   300+250 raw chars (today+yesterday, per-field caps)
 *   behavior_rules:  per-field caps only (when≤100, do≤120 raw chars)
 *   continuity:      500  (~125 tokens) — F2 continuity wave (2026-07-31)
 *   advisory_rules:  1200 (~300 tokens) — v3.6 Wave 2A advisory (P1) block, see applyAdvisoryBudget
 *   other sections:  unbounded (already small or absent-when-empty)
 *
 * Total: ~6000 serialized chars → ~1500 tokens for the pre-v3.6 sections, plus
 * the advisory block's 1200 chars → ~300 tokens = ~1800 tokens documented total
 * (target: ≤1800 tokens median, ≤1500 without the advisory block; the v3.6 token
 * budget is docs/proposals/2026-11-27-fable-5-2-agent-first-architecture.md §2.5).
 * The advisory budget never touches a P0: it applies to P1 rules only, and every
 * active P1 it does not show is counted in `rules_more` (never dropped silently).
 */
const SECTION_CHAR_LIMITS = {
  // correction_rule: removed in 3.5.4 — rules are shown whole (bounded by RULE_RENDER_MAX in toSlimCorrection).
  correction_context: 250,   // per item context field (raw chars, only when included)
  corrections_total: 1200,   // total serialized corrections budget (JSON chars)
  insights_title: 180,       // per insight title (raw chars)
  insights_total: 700,       // total insights budget (JSON chars)
  rooms_one_liner: 160,      // per room one_liner (raw chars)
  rooms_total: 500,          // total rooms budget (JSON chars)
  recent_today: 300,         // today brief (raw chars)
  recent_yesterday: 250,     // yesterday brief (raw chars)
  capture_question: 80,      // per capture question (raw chars)
  capture_answer: 180,       // per capture answer (raw chars)
  captures_total: 550,       // total captures budget (JSON chars)
  rule_when: 100,            // behavior rule when (raw chars)
  rule_do: 120,              // behavior rule do (raw chars)
  // M7 fix (review, 2026-07-31): BYTES, not raw chars. CJK runs ~1 char/token
  // but 3 bytes/char in UTF-8 — a char-based cap (the old value here) let CJK
  // titles blow the intended byte/token budget ~4-8x while "looking" capped.
  continuity_title: 120,      // per continuity entry title (UTF-8 BYTES)
  continuity_next_step: 160,  // per continuity entry next_step (UTF-8 BYTES, only when present)
  continuity_total: 500,     // total serialized continuity budget (JSON chars)
  advisory_total: 1200,      // total serialized advisory_rules budget (JSON chars, P1 only; first P1 always shown)
  principles_total: 1200,    // total serialized principles budget (JSON chars; first principle always shown)
} as const;

/**
 * v3.6 Wave 2A — which ranked P1s the advisory block shows. Admits P1s in rank order while fewer than
 * ADVISORY_RULES_MAX are shown and the serialized block (JSON.stringify of the shown toAdvisoryRule items,
 * i.e. the per-item JSON lengths plus the array's brackets and commas) stays within advisory_total; stops at
 * the first P1 that does not fit. The first P1 is always admitted, however long. The caller counts every
 * P1 not returned in `rules_more`. Never sees a P0.
 */
function applyAdvisoryBudget(p1Ranked: CorrectionRecord[]): CorrectionRecord[] {
  const shown: CorrectionRecord[] = [];
  let used = 1; // "[" (each item then adds its JSON length + one "," or the closing "]")
  for (const c of p1Ranked) {
    if (shown.length >= ADVISORY_RULES_MAX) break;
    const itemSize = JSON.stringify(toAdvisoryRule(c)).length + 1;
    if (shown.length > 0 && used + itemSize > SECTION_CHAR_LIMITS.advisory_total) break;
    shown.push(c);
    used += itemSize;
  }
  return shown;
}

/** Independent budget for design principles (same shape as applyAdvisoryBudget). */
function applyPrinciplesBudget(ranked: CorrectionRecord[]): CorrectionRecord[] {
  const shown: CorrectionRecord[] = [];
  let used = 1;
  for (const c of ranked) {
    if (shown.length >= PRINCIPLES_MAX) break;
    const itemSize = JSON.stringify(toSlimPrinciple(c)).length + 1;
    if (shown.length > 0 && used + itemSize > SECTION_CHAR_LIMITS.principles_total) break;
    shown.push(c);
    used += itemSize;
  }
  return shown;
}

/** Apply per-section char limits to slim corrections, respecting P0 priority. */
function applyCorrectionBudget(corrections: SlimCorrection[]): SlimCorrection[] {
  // P0s are unconditionally included (they are the non-negotiable behavioral rules).
  // P1s fill remaining budget. Both categories are already ranked by rankCorrections.
  const p0s = corrections.filter(c => c.severity === "p0");
  const p1s = corrections.filter(c => c.severity !== "p0");

  const trimmedP0s: SlimCorrection[] = p0s.map(c => ({
    ...c,
    context: c.context ? sliceAtWord(c.context, SECTION_CHAR_LIMITS.correction_context) : undefined,
  }));

  // INTENTIONAL P0 OVERFLOW: P0s always survive — when the trimmed P0s alone
  // exceed corrections_total, `budget` goes NEGATIVE, zero P1s are admitted,
  // and the section EXCEEDS its cap. P0 completeness beats the byte budget:
  // silently dropping a non-negotiable behavioral rule is worse than a fat
  // payload. Controlled, not accidental — covered by the P0-overflow test.
  let budget = SECTION_CHAR_LIMITS.corrections_total - JSON.stringify(trimmedP0s).length;
  const trimmedP1s: SlimCorrection[] = [];
  for (const c of p1s) {
    const trimmed: SlimCorrection = {
      ...c,
      context: c.context ? sliceAtWord(c.context, SECTION_CHAR_LIMITS.correction_context) : undefined,
    };
    const itemSize = JSON.stringify(trimmed).length;
    if (budget - itemSize < 0) break; // no room left for P1s
    trimmedP1s.push(trimmed);
    budget -= itemSize;
  }
  return [...trimmedP0s, ...trimmedP1s];
}

/**
 * Strip markdown ATX headers from a journal fragment before embedding it into
 * a card field. `extractSection(content, "next")` returns the section heading
 * line ("## Next") followed by the body, so a naive embed leaks
 * "Trajectory: ## Next…" into the card. We drop entire heading lines
 * (`^#+\s.*`) rather than just the `#` markers — otherwise "## Next" collapses
 * to a stray "Next" line in front of the real content. Blank lines are then
 * collapsed and the result trimmed.
 */
function stripMarkdownHeaders(text: string): string {
  return text
    .split("\n")
    .filter((line) => !/^\s*#+\s/.test(line))
    .join("\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

/** Cards v2 (G6). */
export type SessionStartMode = "cards" | "full";

export interface SessionStartInput {
  project?: string;
  context?: string;
  /**
   * v3.4.42 working-memory wave — the CALLER's own Claude Code session id
   * (e.g. `CLAUDE_SESSION_ID` / stdin's `session_id`), used ONLY to exclude
   * this session's own working-memory file from the cross-window "live"
   * continuity line (design doc §Consume 1) — a session must never report
   * itself as "another session, live elsewhere". Optional and best-effort:
   * the MCP `session_start` path has no Claude Code session id available at
   * all and omits this; in that case the live line simply shows the newest
   * non-stale working-memory file regardless of whose it is (the documented
   * graceful degradation from the design doc).
   */
  sid?: string;
  /**
   * Cards v2 (G6): "cards" loads Owner → HARD RULES (P0s and behaviour policies) → State plus the pending-review count and the Portfolio, and nothing else (side effects unchanged);
   * "full" is the complete payload. Core defaults to "full"; the MCP tool, hook-start and the SDK pass "cards".
   */
  mode?: SessionStartMode;
}

/**
 * Slim correction record — only the fields an LLM needs at session orientation.
 * KPI counters (retrieved_count, heeded_count, precision, proof_confidence, etc.)
 * are internal bookkeeping and omitted here to reduce payload size.
 * Context is omitted when it is identical to rule (saves ~50% of correction tokens).
 */
export interface SlimCorrection {
  id: string;
  severity: "p0" | "p1";
  rule: string;
  /** Only present when meaningfully different from rule (i.e. has more content). */
  context?: string;
  /**
   * Evolution p4 (2026-09-17) — soft-constraint ladder tag, computed FRESH by
   * `tierOf()` at render time (never read off the stored `CorrectionRecord.tier`
   * cache — see that field's doc comment). ADDITIVE PRESENTATION ONLY:
   * renderers append it as a suffix tag; nothing in this file's P0 selection,
   * `rankCorrections`/activation ordering, or `applyCorrectionBudget` char-cap
   * logic reads this field. Optional only for structural back-compat with any
   * hand-built pre-p4 fixture — every record `toSlimCorrection` actually
   * produces has one.
   */
  tier?: "gate" | "nudge" | "watch";
  /**
   * v3.6 Wave 2A — "user" on a rule from the user scope (`<root>/user/corrections/`), which applies in every
   * project; renderers mark it "(all projects)". Absent on a project rule.
   */
  scope?: "user";
  /** Optional decision trade-off for `kind: "principle"` records. Absent on regular rules. */
  tradeoff?: string;
}

export interface SessionStartResult {
  project: string;
  /** Cards v2 (G6) — the branch that produced this result; absent only on hand-built fixtures, which renderers read as "full". */
  mode?: SessionStartMode;
  /** Cards v1 — absent when no card. */
  owner?: { version: number; body: string };
  state?: StateCard;
  identity: string;
  insights: Array<{ title: string; confirmed: number; severity: string; trend?: string }>;
  active_rooms: Array<{ name: string; salience: number; one_liner: string; topics?: string[]; last_updated: string; stale: boolean }>;
  cross_project: Array<{ title: string; from_project: string; relevance: number }>;
  /**
   * Wave 2 (F2, continuity wave 2026-07-31) — cross-project RECENCY card.
   * Top 3 most-recent entries from the global recent-sessions ledger
   * (`recency-index.ts`), regardless of which project they were filed
   * under. Deliberately NOT relevance-scored (that's `cross_project`
   * above, via `recallInsights`) — pure "what happened most recently,
   * anywhere", so a session that got misfiled under the wrong slug (the F1
   * incident) is still visible from every other project's cold start.
   * OMITTED (undefined) when the recency index is empty or unavailable —
   * absent from JSON, no noise on a fresh/solo-project store.
   */
  continuity?: Array<{
    ago: string;
    slug: string;
    title: string;
    next_step?: string;
    /**
     * Identity-trust (CRITICAL-1 followup, 2026-08-20): true when this entry
     * came from a working-memory-rescue ledger append — an unauthenticated,
     * self-claimed `cwd` majority-vote (storage/working-memory.ts's
     * `distillOneSession`), not a verified identity signal. Present ONLY
     * when true (never `false`) — omitted for every trusted entry. Renderers
     * (CLI hook-start, MCP formatTerse) must visibly label an entry carrying
     * this flag; the entries array itself is already tiered so an untrusted
     * entry can never DISPLACE a trusted one out of the top-3 by recency
     * alone (see sessionStart()'s continuity-assembly comment for the full
     * rationale — this cannot simply exclude rescue entries the way
     * journalSearch/session-start's other readers do, because a genuinely
     * crashed session's own rescue appearing in the SAME call's continuity
     * is a shipped, tested acceptance criterion).
     */
    untrusted?: boolean;
    /**
     * Fable option 2 (label-not-scope, 2026-08-30, wave/pipe-w4b-continuity-
     * label) — true when this entry's `slug` is the SAME project the caller
     * is currently in; false when it is recent work filed under a DIFFERENT
     * project. Continuity stays deliberately cross-project (see this field's
     * containing array's own doc comment) — this is presentation/attribution
     * ONLY, never a filter: every cross-project entry still appears here.
     * Always populated by sessionStart()'s own continuity assembly (both the
     * ledger-sourced entries and the working-memory "live" line below), but
     * optional in the type so an entry built before this field existed (e.g.
     * a hand-built fixture in a renderer's own unit test) degrades
     * gracefully — see `isCurrentProjectContinuityEntry`'s doc comment for
     * the single derivation point renderers should call instead of
     * re-deriving the slug comparison inline three times.
     */
    is_current_project?: boolean;
  }>;
  /**
   * Fable option 2 (label-not-scope, 2026-08-30) — true only when EVERY
   * surfaced `continuity` entry is cross-project (none match the current
   * project). Lets a renderer frame the WHOLE block as orientation ("recent
   * — other projects", not "your own continuity") instead of computing that
   * framing per-entry. Derived ONCE here from the same `is_current_project`
   * flags set on each entry above — renderers read this field rather than
   * re-deriving it. Absent (undefined) when `continuity` itself is
   * absent/empty, matching the established absent-when-empty contract
   * shared by `predicted_risks` / `mirror_available` / `ab_arm`.
   */
  continuity_all_cross_project?: boolean;
  recent: { today: string | null; yesterday: string | null; older_count: number };
  /**
   * Capture-log entries written by `journal_capture` that have NOT yet been
   * committed via `session_end`. Surfaced so the agent sees in-flight work
   * instead of "No memory found". Empty array when there are none.
   */
  recent_captures: Array<{ date: string; question: string; answer: string }>;
  watch_for: WatchForPattern[];
  /**
   * Every active P0 of the project and (when userScopeEnabled()) of the user scope, ranked, deduplicated by rule
   * identity (the user-scope record wins). Never capped: no P0 is ever dropped.
   */
  corrections: SlimCorrection[];
  /**
   * v3.6 Wave 2A — active P1 rules of both scopes, ranked, deduplicated against each other and against the P0s,
   * at most 10 and at most SECTION_CHAR_LIMITS.advisory_total serialized chars (the first P1 always shown), rule only
   * (no context). Absent when there is none to show, and in the A/B OFF arm.
   */
  advisory_rules?: SlimCorrection[];
  /**
   * Active design principles (`kind: "principle"`) of both scopes, ranked and deduplicated.
   * Partitioned out of `corrections` and `advisory_rules` so they are never double-rendered.
   * Absent when empty and in the A/B OFF arm.
   */
  principles?: SlimCorrection[];
  /** Active design principles omitted by the budget cap. Absent when 0. */
  principles_more?: number;
  /**
   * v3.6 Wave 4 — owner-activated Habits (user/habits.json, status "active") that apply to this project: one
   * imperative sentence each (≤120 chars), at most 8. Candidates and proposals are never here. Absent when empty,
   * when the user scope is disabled, and in the A/B OFF arm.
   */
  habits?: Array<{ id: string; do: string; observed_days: number }>;
  /** v3.6 Wave 2A — active P1 rules not shown in `advisory_rules`. Absent when 0. */
  rules_more?: number;
  /**
   * Fix #2 (dual-channel capture gate, 2026-09-11) — captures awaiting
   * review in corrections/_pending/ (staged string-form corrections, hook
   * captures, incomplete structured input, failed insights). COUNT + up to 3
   * ids ONLY — staged CONTENT is deliberately never rendered at session_start
   * (pending is an untrusted staging area; review happens through check()'s
   * structured form, whose output is fenced). OMITTED when empty, matching
   * the absent-when-empty convention (predicted_risks / mirror_available).
   * Renderers surface this as ≤2 compact lines.
   */
  pending_corrections?: { count: number; ids: string[] };
  resume: {
    last_date: string | null;
    last_trajectory: string | null;
    sessions_count: number;
  } | null;
  /**
   * Always-loaded behavior policies — IF-THEN rules that govern agent
   * conduct. Surfaced at the TOP of session_start above insights/rooms so
   * the agent treats them as commitments, not advisory context.
   */
  behavior_rules: BehaviorRule[];
  /**
   * Dream cron health — null when healthy, populated when ≥2 consecutive
   * failure nights detected. Surfaced as a red banner so users notice the
   * awareness backfill is broken instead of finding out days later.
   */
  dream_health: DreamHealth | null;
  /**
   * READ-ONLY store-integrity one-liner from the store-doctor. `null` when the
   * store is healthy (status === 'ok') so a healthy session_start stays SILENT
   * about it — the line ONLY appears on warn/red. Never blocks recall: the
   * doctor is lock-free and best-effort (a failure here leaves this null).
   */
  store_doctor: string | null;
  /**
   * Project narrative spine summary. Null when no pipeline files exist.
   * Shape: { active_phase, closed_count, last_synthesis, stale_days }
   */
  pipeline: {
    active_phase: string | null;
    active_phase_goal: string | null;
    active_phase_opened: string | null;
    active_phase_stale_days: number;
    closed_count: number;
    last_synthesis: string | null;
  } | null;
  /**
   * North-star alignment metric — correction precision (heeded/retrieved).
   * Null when the project has zero retrieval outcome data (no fake claims).
   * Populated automatically once corrections have been surfaced and outcomes recorded.
   */
  alignment: {
    precision: number;
    retrieved: number;
    heeded: number;
    recurred: number;
  } | null;
  /**
   * Wave 5 — corrections-derived behavioral profile (top 2). READ-only at
   * session_start; derivation happens async in consolidation. Empty when no
   * profile exists yet. The prior pushed EARLY (memory becoming understanding).
   */
  blind_spots: Array<{ tendency: string; severity: "p0" | "p1"; evidence_count: number }>;
  /**
   * Wave 5 — forward anticipation against the active phase goal + latest `## Next`
   * trajectory (top 2 risks). OMITTED (undefined) when likelihood is low or no
   * profile exists — absent from JSON when empty, saving ~20 bytes per cold project.
   */
  predicted_risks?: Array<{ tendency: string; likelihood: "high" | "medium" | "low"; matched: string[] }>;
  /**
   * Loop 4 — real-time RECOGNITION. A compact, deterministically-ordered
   * snapshot of WHO / WHAT-THEY-CAN-DO / PROJECT+PROGRESS / WHAT-KIND-OF-PERSON,
   * assembled from LOCAL stores only (zero network, no LLM on the hot path).
   * Always present. WHO is `'unknown'` when no identity card exists (never
   * fabricated); the person profile always carries an explicit low-confidence
   * caveat.
   */
  recognition: RecognitionPayload;
  /**
   * Loop 9 — one-line pointer to The Mirror, populated ONLY when a correctable
   * self-model can be assembled for this project (≥1 active correction or a
   * stored blind-spots profile). Null otherwise so a fresh project stays SILENT.
   * Cheap to compute on the hot path: we count active corrections / probe the
   * profile, we do NOT assemble the full reflection here (that's `ar mirror`).
   * OMITTED (undefined ⇒ dropped from JSON) when no mirror exists, so a fresh
   * project adds ZERO bytes to the session_start payload budget.
   */
  mirror_available?: string;
  /**
   * fix5 (2026-09-11) — number of `_unclaimed/` staged sessions awaiting an
   * explicit claim (failed/zero-confidence resolutions, kill-9 rescue
   * cards). OMITTED (undefined) when zero — the established absent-when-
   * empty contract shared by predicted_risks / mirror_available / ab_arm —
   * so a clean store pays zero payload bytes. Renderers surface at most ONE
   * line for this ("N unclaimed session cards await claim — ar claim --list").
   */
  unclaimed_cards?: number;
  empty_state?: string;
  /**
   * Hosted only: the server-derived session reference (TenantContext.sessionRef). An agent may pass
   * it back to session_end to stay in this session. OMITTED when the tenant scope has none, and
   * always outside a tenant scope, so local payloads are unchanged.
   */
  session_ref?: string;
  /**
   * v3.6 Wave 3 — hosted only: how `project` was chosen (routeTenantProject: explicit → context → the credential's
   * last_project → recency → default/none). "none" means no evidence picked a project and writes are staged in
   * `_unclaimed`. OMITTED outside a tenant scope, so local payloads are unchanged.
   */
  routed_by?: RoutedBy;
  /**
   * Set only when the caller NAMED a project that is an owner-created alias (a project merged into this one, see
   * storage/project-aliases.ts): the old name the caller passed. The text output carries one line telling the agent to
   * use `project` from now on. Absent otherwise, so existing payloads are unchanged.
   */
  project_alias_of?: string;
  /** With project_alias_of: "merge" when the alias was left by `ar project merge`, "manual" for `ar project alias`. */
  project_alias_kind?: "merge" | "manual";
  /**
   * v3.6 Wave 3 — Portfolio panorama: up to 6 active projects (`slug, goal, next, blockers, age_days, current`,
   * plus `card_age_days, stale, behind`: how far each state card can be trusted) from the store's state cards and
   * recency index. Unnamed call (absent/"auto"): present when at least two projects are active, or whenever routing
   * found no project (routed_by "none"). Named call: the OTHER active projects only (`portfolio_compact` true),
   * present when at least one is active.
   */
  portfolio?: PortfolioEntry[];
  /** Active projects past the portfolio cap (slug + activity age), newest first. Absent when none. */
  portfolio_more?: PortfolioOverflowEntry[];
  /** Pairs of active slugs that look like one project under two names (≤ 2). Absent when none. */
  portfolio_split_slugs?: Array<[string, string]>;
  /** True when the caller named a project: `portfolio` excludes it and renders as one compact line. */
  portfolio_compact?: boolean;
  /**
   * C4 A/B experiment — which arm this session ran.
   *
   * Present ONLY when AR_AB_ENABLED=1. When the experiment is disabled (default)
   * this field is absent from the JSON payload — no bytes wasted, no agent nudge.
   *
   * "on"  = full injection as normal.
   * "off" = "this agent has no advisory correction memory today" (ruling
   *         2026-07-03, amended 2026-11-28): the P0 HARD RULES stay in
   *         `corrections` (a hard rule is never an experiment variable) and
   *         are recorded as retrieved; everything else correction-derived is
   *         absent/empty — advisory_rules/rules_more/habits/pending absent,
   *         watch_for:[], predicted_risks absent, blind_spots:[],
   *         mirror_available absent, alignment:null, recognition.person absent. Insights/rooms/captures (journal
   *         lineage) are IDENTICAL across arms — v1 manipulates corrections
   *         only; insights remain a documented non-manipulated variable.
   *
   * The terse formatter appends a quiet trailing marker (not a banner) so the
   * transcript records the arm without priming the agent to behave differently.
   */
  ab_arm?: Arm;
}

export async function sessionStart(input: SessionStartInput): Promise<SessionStartResult> {
  // Reset owned-files state from any previous session in the same process
  resetOwnedFiles();

  // v3.6 Wave 3: hosted requests are routed by evidence strength (and echo routed_by); local resolution is unchanged.
  const route = isTenantScoped() ? await routeTenantProject(input.project, input.context) : null;
  const slug = route ? route.slug : await resolveProject(input.project);
  // Hosted: named means the router took it as an explicit choice ("AUTO" or "  " fold to auto there).
  const projectNamed = route ? route.routed_by === "explicit" : Boolean(input.project && input.project !== "auto");
  // An explicitly named project reached through an owner-created alias: say so (read-only lookup, nothing written).
  let projectAliasOf: string | undefined;
  let projectAliasKind: "merge" | "manual" | undefined;
  if (projectNamed && typeof input.project === "string") {
    const named = isTenantScoped() ? input.project.trim().toLowerCase() : input.project;
    const a = resolveProjectAlias(named);
    if (a.via !== undefined && a.slug === slug) {
      projectAliasOf = a.via;
      const table = readProjectAliases().aliases;
      projectAliasKind = Object.prototype.hasOwnProperty.call(table, a.via) && table[a.via].merge_id === null ? "manual" : "merge";
    }
  }
  // Cards v2 (G6): "cards" skips every read below that is not Owner / HARD RULES / State; side effects run in both modes.
  const mode: SessionStartMode = input.mode ?? "full";
  const full = mode === "full";
  // fix5 (2026-09-11): ensurePalaceInitialized no-ops for the `_unclaimed`
  // staging sentinel internally (palace/rooms.ts) — a failed resolution must
  // not scaffold a palace anywhere, and everything below degrades to empty
  // reads for the sentinel. Call left unconditional so the gate lives in ONE
  // place (the function itself), not per-caller.
  ensurePalaceInitializedForRead(slug); // a read of a project with no palace yet does not create one

  // C2 (2026-07-26) — idempotency: getSessionId() is process-scoped, a
  // workable identity for one MCP-server lifetime. claimSessionStartOnce
  // returns true only on the FIRST session_start call for (this session,
  // slug); every subsequent call in the same process for the same project
  // must skip the once-per-session write side effects below (correction
  // "retrieved" outcomes, behavior-policy hit bump) while STILL recomputing
  // and returning the full read-side payload — an agent recovering from a
  // context wipe legitimately re-calls session_start and must still get full
  // context.
  const sessionId = getSessionId();
  const isFirstCallThisSession = claimSessionStartOnce(slug);
  const sessionRef = requestSessionRef();

  // C4 A/B experiment — assign the arm FIRST so every correction-derived
  // section below can gate on it. OFF semantics (orchestrator ruling
  // 2026-07-03, amended by the owner 2026-11-28): "this agent has no advisory
  // correction memory today" — the P1 advisory rules (and rules_more), habits,
  // pending count, watch_for, predicted_risks, blind_spots, mirror_available,
  // the alignment KPI block, and correction-derived recognition tendencies are
  // ALL absent/empty in OFF payloads. The P0 HARD RULES are never suppressed:
  // a hard rule is not an experiment variable. Insights/rooms/captures (journal lineage)
  // stay in both arms — v1 manipulates corrections only.
  //
  // When AR_AB_ENABLED is not set (default), abAssignment is null and every
  // session gets full injection as before — no degradation, no ledger write.
  // AR_AB_FORCE without AR_AB_ENABLED=1 is a loud no-op (stderr warning).
  let abAssignment: ABAssignment | null = null;
  if (isExperimentEnabled()) {
    abAssignment = assignArm(slug);
  } else {
    warnForcedWithoutEnabled();
  }
  const abArm: Arm | null = abAssignment?.arm ?? null;

  // 1. Identity — first meaningful lines, skipping YAML frontmatter keys and empty template stubs.
  // Cards v2: cards mode renders no Intention line, so identity.md is not read and `identity` is the slug.
  let identity = slug;
  if (full) {
    const rawIdentity = readIdentity(slug);
    const identityLines = rawIdentity.split("\n").filter((l) => {
      const t = l.trim();
      if (!t) return false;
      if (t.startsWith("---")) return false;
      if (t.startsWith(">")) return false;
      // Skip raw YAML frontmatter key-value lines like "project: foo" or "created: ..."
      if (/^[a-z_]+:\s/.test(t)) return false;
      // Skip unfilled template stubs
      if (t.startsWith("_(fill in")) return false;
      return true;
    });
    identity = identityLines.slice(0, 2).map((l) => l.trim().replace(/^#+\s*/, "")).join(" ").trim() || slug;
  }

  // Cards v1 — readers never throw (stderr line + null); try is belt-and-braces.
  let ownerCard: SessionStartResult["owner"];
  let stateCard: StateCard | undefined;
  try { const ic = readIdentityCard(); if (ic?.body.trim()) ownerCard = { version: ic.version, body: ic.body }; } catch { /* omit */ }
  try { stateCard = readStateCard(slug) ?? undefined; } catch { /* omit */ }

  // 2. Top insights from awareness state — sort by confirmations DESC, recency DESC.
  // Cards v2: the whole insights block (awareness state, dashboard archive, insights index) is full-mode only.
  const insights: SessionStartResult["insights"] = [];
  if (full) {
  const state = readAwarenessState();
  let sortedInsights = (state?.topInsights ?? []).slice().sort((a, b) => {
    if (b.confirmations !== a.confirmations) return b.confirmations - a.confirmations;
    // Tiebreak: most recently confirmed first
    return (b.lastConfirmed ?? "").localeCompare(a.lastConfirmed ?? "");
  });

  // Filter out insights archived via the dashboard (Supabase sync-back).
  // Case-insensitive match — dedup elsewhere normalizes to lowercase, so the
  // archive filter must too (else "Bug Fix" fails to suppress "bug fix").
  const archivedLower = new Set((await fetchDashboardArchivedTitles()).map((t) => t.toLowerCase()));
  if (archivedLower.size > 0) {
    sortedInsights = sortedInsights.filter(i => !archivedLower.has(i.title.toLowerCase()));
  }

  // Cap startup noise: top 3 awareness insights (was 8). Anything below the
  // top 3 by salience pollutes more than it informs at session-start. Agents
  // can pull deeper via recall() on demand.
  insights.push(...sortedInsights.slice(0, 3).map((i) => ({
    title: sliceAtWord(i.title, 200),
    confirmed: i.confirmations ?? 1,
    severity: i.severity ?? "important",
    trend: i.trend as string | undefined,
  })));

  // 2b. P0-3 — guarantee a session-1 insight is visible at session-2.
  // Confirmation count must control ORDER/verbosity, never EXISTENCE. The
  // global awareness `topInsights` only receives an index insight once
  // `promoteConfirmedInsights` fires (confirmed_count >= 3), so a brand-new
  // single-confirmation insight stored by session_end can be absent from
  // `topInsights` while living in the project-scoped insights-index. Surface
  // those directly so they appear from confirmation count 1.
  const index = readInsightsIndex();
  const projectIndexInsights = index.insights
    .filter((i) => (i.projects ?? []).includes(slug))
    .filter((i) => !archivedLower.has(i.title.toLowerCase()))
    .sort((a, b) => b.confirmed_count - a.confirmed_count || (b.last_confirmed ?? "").localeCompare(a.last_confirmed ?? ""));

  // RESERVED SLOTS: project-scoped index insights get their own budget (up to 2)
  // ON TOP of the awareness top-3. If we shared one cap, an established project
  // whose global awareness already has 3+ insights would never surface a fresh
  // session-1 insight — the cap would be full before this loop ran. P0-3 requires
  // existence, not just ordering, so the budget must be independent.
  const seenTitles = new Set(insights.map((i) => i.title.toLowerCase()));
  const PROJECT_INSIGHT_BUDGET = 2;
  let projectAdded = 0;
  for (const idx of projectIndexInsights) {
    if (projectAdded >= PROJECT_INSIGHT_BUDGET) break;
    if (seenTitles.has(idx.title.toLowerCase())) continue;
    insights.push({
      title: sliceAtWord(idx.title, 200),
      confirmed: idx.confirmed_count ?? 1,
      severity: idx.severity ?? "important",
      trend: undefined,
    });
    seenTitles.add(idx.title.toLowerCase());
    projectAdded++;
  }
  // Keep highest-confirmed first (order, not existence, is the threshold's job).
  // Total visible = up to 3 awareness + up to 2 project-scoped = max 5.
  insights.sort((a, b) => b.confirmed - a.confirmed);
  } // end full-mode insights block

  // 3. Active rooms — top 3 by salience (was 5). Same noise-cap rationale.
  // Call listRooms ONCE — it internally scans every room via countRoomEntries
  // to enforce the empty-last sort. Reuse the result for both active_rooms and
  // the hasPalaceContent check below (avoids a 2nd full sort + 3rd scan pass).
  const allRooms = full ? listRooms(slug) : []; // Cards v2: no palace scan in cards mode
  const rooms = allRooms.slice(0, 3);
  const active_rooms: Array<{ name: string; salience: number; one_liner: string; topics?: string[]; last_updated: string; stale: boolean }> = rooms.map((r) => ({
    name: r.name,
    salience: r.salience,
    one_liner: sliceAtWord(r.description, 200),
    last_updated: r.updated,
    stale: isRoomStale(r),
  }));

  // 3b. Populate topics from room description (clean semantic labels)
  //     Previously extracted from raw file content — produced noisy date/name keywords.
  //
  // W5c content-quality fix (2026-08-31) — `meta.description` defaults to the
  // static DEFAULT_PALACE_ROOMS scaffold string and is rendered IDENTICALLY
  // whether the room holds 10 real entries or 0: a brand-new, untouched
  // "Blockers" room emitted the exact same "topics" as a fully-populated one.
  // Suppress topics (never emit the field) when EITHER holds:
  //   - the room has zero real entries (countRoomEntries — the same disk-truth
  //     check listRooms() above already computed once per room for the sort,
  //     so this is a second cheap regex scan, not new I/O shape), or
  //   - meta.description is still byte-identical to the unedited default
  //     template for this slug (a scaffold stub, not curated content).
  // Either signal alone means the description is template noise, not a
  // human/agent-authored summary — extracting "keywords" from it is
  // misleading regardless of how clean the keywords look. Custom rooms (no
  // matching default slug, or an edited description) are unaffected and keep
  // deriving topics exactly as before. Deliberately NOT switching to deriving
  // topics from raw room content instead (option B considered and rejected):
  // that is the ORIGINAL design this very block replaced, per the comment
  // above — "produced noisy date/name keywords" — re-adding it here would
  // resurrect a defect this code already fixed once.
  const defaultDescBySlug = new Map(DEFAULT_PALACE_ROOMS.map((r) => [r.slug as string, r.description as string]));
  for (let i = 0; i < active_rooms.length; i++) {
    const meta = rooms[i]; // RoomMeta, aligned with active_rooms by index
    if (!meta.description) continue;
    const roomIsEmpty = countRoomEntries(slug, meta.slug) === 0;
    const isUneditedDefault = defaultDescBySlug.get(meta.slug) === meta.description;
    if (roomIsEmpty || isUneditedDefault) continue;
    const topics = extractKeywords(meta.description, 4);
    if (topics.length > 0) active_rooms[i].topics = topics;
  }

  // 4. Cross-project insights matching current context — cap at 1 (was 5).
  // The top match is almost always the only one worth surfacing at startup;
  // additional hits are noise. Agents can pull more via recall() when needed.
  //
  // W4 (2026-08-30) — wired onto the shared SCOPE stage (retrieval/scope.ts's
  // `applyScope`, the same seam recall-insight.ts:56 already consumes) with
  // scope:"all" — a DELIBERATE no-op, not a placeholder. `cross_project` is,
  // by name and by this block's own original comment, meant to surface the
  // single most relevant insight regardless of which project it came from —
  // `recallInsights()`'s own project-correlation boost (projectBoost 1.2x
  // same-project / 1.1x multi-project, palace/insights-index.ts) already
  // encodes "prefer this project's own insights" as a RANKING signal, not an
  // exclusion filter. Applying `scope:"project"` here would hard-exclude
  // every genuinely transferable cross-project insight (defeating this
  // block's whole purpose); `scope:"global"` would wrongly exclude same-
  // project matches too. SessionStartInput exposes no caller-supplied scope
  // knob (unlike RecallInsightInput.scope) — "all" preserves today's tested
  // behavior byte-for-byte (session-start-injection.test.mjs /
  // composite-tools.test.mjs assert on this array) while routing the block
  // through the same shared stage every other scope-attributed consumer
  // uses, so a future caller-supplied scope option is a one-line change
  // here instead of a fresh migration.
  const context = input.context ?? slug;
  const matched = full ? applyScope(recallInsights(context, 1, slug), slug, "all") : []; // Cards v2: full mode only
  const cross_project = matched.map((i) => ({
    title: sliceAtWord(i.title, 100),
    from_project: (i.projects?.[0] ?? (i.source ?? "unknown").replace(/\s+\d{4}-\d{2}-\d{2}.*$/, "")).slice(0, 30),
    relevance: Math.round((i.relevance ?? 0) * 100) / 100,
  }));

  // Train C (C-2, 2026-08-12 wave) — best-effort orphan rescue, run BEFORE
  // continuity assembly below. Reuses the SAME sweep the CLI's `hook-start`
  // case calls (rescueOrphanedWorkingMemory, storage/working-memory.ts) —
  // single source, so ANY host that calls the MCP `session_start` tool
  // (Codex/Cursor/raw MCP, doctrine 2026-07-26: the customer's only action
  // is describing intent, no hooks required) self-heals prior crashed
  // sessions the exact same way the CLI hook already does. Synchronous
  // (like the CLI call site) rather than deferred via setImmediate (contrast
  // `autoBackfill` below): its own module doc already establishes
  // wmList()'s full-directory scan as acceptable at this call frequency
  // (session_start/hook-start, NOT the per-tool-call hot path C-1 guards).
  //
  // M2 fix (review, post-build): this used to run AFTER `result` was
  // assembled, on the theory that a slow/failed sweep should never affect
  // what the call returns — but that ordering directly contradicted this
  // module's OWN acceptance criterion (a rescue must be visible from the
  // SAME session_start call that performed it): `readRecentSessions(3)`
  // right below reads whatever `rescueOrphanedWorkingMemory` just appended,
  // so the rescue must run BEFORE that read, not after the whole payload
  // (including continuity) was already built from a stale ledger. Moving it
  // earlier does not reintroduce the "slow sweep affects the response"
  // concern that motivated the original placement: the sweep is still
  // wrapped in its own try/catch, is already documented as best-effort and
  // never-throwing by its own contract, and this call site was already
  // accepted as an acceptable synchronous cost at session_start/hook-start
  // frequency (not the ambient-capture hot path) — only its POSITION within
  // sessionStart() changed, not its cost or its failure semantics.
  // Deferred inside a read (it writes journal entries and the recency ledger): a crashed session is recovered by
  // the next flush, so only the same call's full-mode continuity no longer shows it.
  try {
    void bookkeep({ key: "wm-rescue", apply: () => { rescueOrphanedWorkingMemory(); } });
  } catch {
    // rescueOrphanedWorkingMemory never throws — guard kept so a future
    // change to that contract can never break session_start.
  }

  // fix5 (2026-09-11) — _unclaimed lifecycle, run at the SAME sweep point as
  // the orphan rescue above (session_start is the one lifecycle moment every
  // host reaches — hooks and hook-less alike): (1) the 14-day TTL moves
  // expired staged sessions to _unclaimed/_archive/ (never deletes), then
  // (2) the surviving staged sessions are counted for the single claim-prompt
  // line below. Both are best-effort and never throw by their own contracts;
  // the guard mirrors the rescue call's.
  let unclaimedCount = 0;
  try {
    void bookkeep({ key: "unclaimed-ttl", apply: () => { archiveExpiredUnclaimed(); } }); // both modes: the TTL sweep is maintenance, not payload
    unclaimedCount = full ? countUnclaimedSessions() : 0;
  } catch {
    unclaimedCount = 0;
  }

  // 4b. Continuity — cross-project recency card (F2, continuity wave 2026-07-31).
  // Pure recency, no relevance scoring (see `cross_project` above for that) —
  // reads a project-agnostic ledger so recent work filed under ANOTHER slug
  // stays visible even when THIS project has no journal entries of its own
  // yet. Best-effort: a missing/corrupt index must never break orientation.
  let continuity: SessionStartResult["continuity"];
  if (full) try { // Cards v2: cards mode reads no recency index
    // Identity-trust (CRITICAL-1 followup, 2026-08-20): a working-memory-
    // rescue ledger entry (recency-index.ts's `source` tag, set by
    // storage/working-memory.ts's `distillOneSession`) is filed under an
    // unauthenticated cwd-guess — the red-team CRITICAL-2 fixture showed
    // this exact field surfacing a hijacked title verbatim in `continuity`,
    // printed automatically into every session's context via the CLI's
    // hook-start "📓 Today:"/continuity render, with zero agent action
    // required.
    //
    // UNLIKE journalSearch/session-start's own recent-briefs/resume readers
    // (which exclude rescue-sourced content outright — see
    // journal-filter.ts's isRescueSourcedContent), `continuity` cannot use
    // blanket exclusion: a genuinely crashed session's OWN rescue is a
    // shipped, tested product feature (session-start-wm-rescue-ordering.
    // test.mjs's M2 acceptance criterion, working-memory-wave.test.mjs's
    // "e2e crash-rescue round trip" — both require a just-rescued session to
    // appear in continuity). Excluding it outright would silence a real
    // crash-recovery signal the owner explicitly wanted ("like a human
    // brain — you need to know what happened 10 minutes before").
    //
    // Fix: mirror resurrect()'s own two-tier approach instead of excluding —
    // trusted entries always sort ahead of untrusted ones (a rescue entry
    // can never DISPLACE a genuine entry out of the top-3 by recency alone,
    // regardless of how fresh its self-claimed mtime is), and every
    // untrusted entry is tagged (`untrusted: true`) so both renderers (CLI
    // hook-start, MCP formatTerse) can visibly label it rather than
    // presenting it as verified memory. Over-fetch past the eventual
    // `.slice(0, 3)` cap so an untrusted entry occupying one of the naive
    // top-3-by-recency ledger rows doesn't silently shrink the visible
    // TRUSTED continuity list below 3 entries.
    const recentSessions = readRecentSessions(20);
    const tiered = [...recentSessions].sort((a, b) => {
      const aUntrusted = isRescueSourceTag(a.source);
      const bUntrusted = isRescueSourceTag(b.source);
      if (aUntrusted !== bUntrusted) return aUntrusted ? 1 : -1;
      return 0; // stable — readRecentSessions is already newest-first within each tier
    }).slice(0, 3);
    if (tiered.length > 0) {
      continuity = tiered.map((s) => ({
        ago: formatAgo(s.ts),
        slug: s.slug,
        // M7 fix: BYTE-based truncation (truncateUtf8Bytes), not sliceAtWord's
        // char-based truncation — see continuity_title/continuity_next_step's
        // doc comment above.
        title: truncateUtf8Bytes(s.title, SECTION_CHAR_LIMITS.continuity_title),
        next_step: s.next_step ? truncateUtf8Bytes(s.next_step, SECTION_CHAR_LIMITS.continuity_next_step) : undefined,
        // Identity-trust (2026-08-20): present ONLY when true (never `false`)
        // — matches recency-index.ts's own `source` field convention so
        // pre-existing/legacy entries with no signal at all are correctly
        // treated as trusted.
        untrusted: isRescueSourceTag(s.source) ? true : undefined,
        // Fable option 2 (label-not-scope, 2026-08-30): label, don't filter —
        // see isCurrentProjectContinuityEntry's doc comment. Compares
        // against the RESOLVED `slug` (post resolveProject, in scope from
        // this function's top), never raw input.
        is_current_project: isCurrentProjectContinuityEntry({ slug: s.slug }, slug),
      }));
    }
  } catch {
    continuity = undefined;
  }

  // 4c. Working-memory "live" line (v3.4.42 working-memory wave, design doc
  // §Consume 1) — a cross-window signal that ANOTHER Claude Code session is
  // (or was, within WM_LIVE_WINDOW_MS) actively running elsewhere RIGHT NOW,
  // as opposed to `continuity` above (F2) which is pure history of ENDED
  // sessions. Prepended to the SAME `continuity` array (not a separate
  // field) so both existing renderers — the CLI's hook-start line-by-line
  // render and the MCP server's formatTerse — surface it automatically
  // through the render path they already have, with no second code path to
  // keep in sync. Max one entry, newest non-self WM file only; omitted
  // entirely when none qualify. Best-effort: any WM read failure must never
  // break orientation.
  if (full) try { // Cards v2: cards mode shows no live line
    const now = Date.now();
    const candidates = wmList().filter(
      (f) => now - f.mtimeMs < WM_LIVE_WINDOW_MS && (!input.sid || f.sid !== input.sid),
    );
    if (candidates.length > 0) {
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      const newest = candidates[0];
      const wmLines = wmRead(newest.sid);
      if (wmLines.length > 0) {
        const lastLine = wmLines[wmLines.length - 1];
        // M2 fix (review, post-build): the raw `path.basename(cwd)` fallback
        // bypassed `isValidProjectSlug` entirely — unlike `guessSlugFromWmLines`
        // itself (which gates every candidate through that same check) and
        // unlike F1's own claim-not-generate policy. A cwd basename can be a
        // deny-listed word ("build", "test", …), a UUID-shaped segment, or a
        // dotfile-style name, any of which would otherwise surface directly
        // as a "project" in the live continuity line. Validate before using
        // it; fall back to the documented "auto" sentinel otherwise.
        const cwdBase = lastLine.cwd ? path.basename(lastLine.cwd) : null;
        // B1 fix round 1: the one detector mapping (shape-only names normalize, invalid → null).
        const validCwdBase = cwdBase ? slugForDetectedName(cwdBase) : null;
        const liveSlug = guessSlugFromWmLines(wmLines) ?? validCwdBase ?? "auto";
        const liveEntry = {
          ago: formatAgo(new Date(newest.mtimeMs).toISOString()),
          slug: liveSlug,
          title: truncateUtf8Bytes(`🔴 live — ${lastLine.prompt}`, SECTION_CHAR_LIMITS.continuity_title),
          // Fable option 2 (label-not-scope, 2026-08-30) — same labeling as
          // the ledger-sourced entries above; the "live" line is prepended
          // to the SAME `continuity` array and must carry the same label.
          is_current_project: isCurrentProjectContinuityEntry({ slug: liveSlug }, slug),
        };
        continuity = continuity ? [liveEntry, ...continuity] : [liveEntry];
      }
    }
  } catch {
    // never break orientation over a best-effort live signal
  }

  // 5. Recent journal briefs — today + yesterday only.
  //
  // Identity-trust (W4, 2026-08-30, wave/pipe-w4-session): both this block
  // AND the "resume" block below now source content exclusively through
  // `readTierCandidates("journal", slug)` — the trust-safe FETCH stage — in
  // place of a raw fs.readdirSync+readFileSync scan. The rescue-quarantine
  // choke (`isRescueSourcedContent`) is now STRUCTURAL: every candidate this
  // function ever sees has ALREADY been trust-filtered by the shared reader
  // (its safe-by-default posture, no opt-in flag) rather than each of these
  // 2 call sites re-deriving the choke inline (this file's own prior "1
  // place vs every consumer independently deciding" gap — see candidates.ts's
  // header for the class of bug this closes). Deliberately NOT using
  // `includeUntrusted: true`: that flag is a workspace-wide-guarded escape
  // hatch reserved for retrieval/query-memory.ts's own mandatory trust-filter
  // pipeline stage (identity-trust-completeness.test.mjs's PART E scans ALL
  // 4 packages and fails the build if any other call site sets it) — every
  // OTHER caller, this one included, gets the reader's DEFAULT trusted-only
  // output, no inline `.untrusted` check needed at all.
  //
  // CHARACTERIZED behavior change, OUT OF the "non-rescue fixture" byte-
  // identical equivalence scope (which is unaffected — there is nothing to
  // diverge on when no rescue-tagged file exists): the pre-migration
  // `olderCount`'s own documented residual ("a rescue card older than
  // yesterday can still inflate this count by one") is now CLOSED as a
  // structural side effect, not silently reintroduced — a rescue-tagged old
  // file is excluded from `allJournalCandidates` entirely, the same as a
  // rescue-tagged today/yesterday file always was. This is a genuine, if
  // minor, correctness IMPROVEMENT (closing a previously-tracked gap), not a
  // regression — see this wave's report.
  //
  // Single fetch reused by BOTH this block and the "resume" block below
  // (PERF precedent already established in this file — see the corrections
  // single-read comment further down) — one readTierCandidates() call
  // instead of two independent raw directory scans.
  const dirs = journalDirs(slug);
  const today = todayISO();
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);

  let todayBrief: string | null = null;
  let yesterdayBrief: string | null = null;
  let olderCount = 0;

  // isJournalFile mirrors the OLD raw-scan filter exactly: readTierCandidates's
  // own journal-live reader (via listJournalFiles) additionally surfaces
  // capture/log files (`*-log.md`, `*--capture--*`) that isJournalFile
  // excludes — filtering here reconstructs the identical candidate set the
  // old `fs.readdirSync(dir).filter(isJournalFile)` scan produced.
  const allJournalCandidates: MemoryCandidate[] = full
    ? readTierCandidates("journal", slug).filter((c) => isJournalFile(c.file))
    : []; // Cards v2: no journal scan in cards mode (recent briefs and resume stay empty)

  // Reconstruct the EXACT pre-migration traversal order for THIS block: dirs
  // in journalDirs() order (primary, then legacy), WITHIN each dir sorted by
  // filename DESCENDING — the old `.sort().reverse()` per-dir behavior.
  // readTierCandidates's own natural order is dir-then-raw-filesystem-order
  // (no per-dir alpha sort) — matches the "resume" block's OLD traversal
  // (which never sorted within a dir either, see that block's own comment
  // below) but NOT this block's, so the regrouping below is specific to this
  // block only.
  const candidatesByDir = new Map<string, MemoryCandidate[]>();
  for (const c of allJournalCandidates) {
    const dir = path.dirname(c.sourcePath);
    const bucket = candidatesByDir.get(dir);
    if (bucket) bucket.push(c);
    else candidatesByDir.set(dir, [c]);
  }
  const recentOrderedCandidates: MemoryCandidate[] = [];
  for (const dir of dirs) {
    const bucket = candidatesByDir.get(dir);
    if (!bucket) continue;
    bucket.sort((a, b) => (a.file < b.file ? 1 : a.file > b.file ? -1 : 0)); // filename DESC
    recentOrderedCandidates.push(...bucket);
  }

  for (const candidate of recentOrderedCandidates) {
    const d = candidate.date;
    if (!d) continue; // mirrors the old `if (!dateMatch) continue`
    if (d === today) {
      const brief = extractSection(candidate.content, "brief");
      const raw = brief ? brief : candidate.content.split("\n").slice(0, 3).join(" ");
      const entry = sliceAtWord(stripMarkdownHeaders(raw), SECTION_CHAR_LIMITS.recent_today);
      todayBrief = todayBrief ? `${todayBrief} | ${entry}` : entry;
    } else if (d === yesterday && !yesterdayBrief) {
      const brief = extractSection(candidate.content, "brief");
      const raw = brief ? brief : candidate.content.split("\n").slice(0, 3).join(" ");
      yesterdayBrief = sliceAtWord(stripMarkdownHeaders(raw), SECTION_CHAR_LIMITS.recent_yesterday);
    } else if (d < yesterday) {
      olderCount++;
    }
  }

  // 6. Watch for — predictive warnings from past corrections.
  // A/B OFF arm: suppressed entirely (correction-derived; ruling 2026-07-03).
  const watch_for: WatchForPattern[] = [];
  if (full && abArm !== "off") {
    const alignLog = readAlignmentLog(slug);
    watch_for.push(...extractWatchPatterns(alignLog, 2));

    // 8b. Decision calibration warnings
    const calibration = computeDecisionCalibration(slug);
    for (const cal of calibration) {
      watch_for.push({
        pattern: cal.pattern,
        frequency: cal.sample_size,
        suggestion: cal.suggestion,
      });
    }
  }

  // 7. P0 corrections — always-load behavioral rules, ALL of them (v3.6 Wave 2A removed the old 10 cap: a P0 is
  // never dropped), of the project and of the user scope.
  // P5: rank by severity → proof_confidence → recency → proof_count (the order they are shown in).
  // We read the FULL records for outcome tracking, then slim them for the payload.
  //
  // PERF (2026-07-27): read the corrections directory ONCE for this whole
  // request and reuse the in-memory array for every downstream derivation
  // (readP0Corrections / getCorrectionKPIs / predictCorrection's active-list /
  // buildRecognition -> readCapabilities' active-list) instead of each
  // independently re-scanning corrections/*.json. Measured on real dist code
  // at 50k correction files: readCorrections() ≈1030ms/scan, and
  // session_start's end-to-end time was ≈3x that (≈3649ms) because the 3
  // call sites named in the original ask each triggered their own scan;
  // tracing the FULL call graph turned up a 4th independent scan site
  // (buildRecognition's readCapabilities, also fixed here) that the original
  // measurement's "3x" estimate had not isolated. All four now derive from
  // this single read. (store-doctor's checkOutcomesDivergence — a separate,
  // deliberately cross-PROJECT, read-only integrity scan documented as safe
  // for the hot path — is NOT one of these; it scans every project's ledger,
  // not just this one, and is out of scope for this project-scoped fix.)
  const allCorrectionsOnce = readCorrections(slug);
  const activeCorrectionsOnce = readActiveCorrections(slug, allCorrectionsOnce);
  // v3.6 Wave 2A — user-scope rules apply in every project. Read once, and only when the user scope is enabled
  // (always in a tenant scope; locally AGENT_RECALL_USER_RULES=1). readCorrections never creates a directory.
  const userScopeOn = userScopeEnabled();
  const userCorrectionsOnce = userScopeOn ? readCorrections(USER_SCOPE_PROJECT) : [];
  // Partition design principles (`kind: "principle"`) out of HARD RULES and Advisory rules so they
  // render under their own dedicated section and are never double-rendered.
  // Share `seenRuleIdentities` so a principle duplicating an existing hard/advisory rule never renders twice.
  const isPrinciple = (r: CorrectionRecord): boolean => r.kind === "principle";
  const seenRuleIdentities = new Set<string>();
  const p0Pool = dedupeByRuleIdentity([
    ...tagScope(readP0Corrections(USER_SCOPE_PROJECT, userCorrectionsOnce).filter((r) => !isPrinciple(r)), true),
    ...tagScope(readP0Corrections(slug, allCorrectionsOnce).filter((r) => !isPrinciple(r)), false),
  ], seenRuleIdentities);
  const severityRanked = rankCorrections(p0Pool);
  // P1: active P1s of both scopes, deduplicated against each other and against the P0s above, ranked; at most
  // ADVISORY_RULES_MAX and at most SECTION_CHAR_LIMITS.advisory_total serialized chars are shown (the first P1
  // always), the rest counted. `p1Shown` is the post-budget list: it alone feeds the payload, the "retrieved"
  // outcomes and `hasRules`.
  const p1Ranked = rankCorrections(dedupeByRuleIdentity([
    ...tagScope(readActiveCorrections(USER_SCOPE_PROJECT, userCorrectionsOnce).filter((r) => r.severity !== "p0" && !isPrinciple(r)), true),
    ...tagScope(activeCorrectionsOnce.filter((r) => r.severity !== "p0" && !isPrinciple(r)), false),
  ], seenRuleIdentities));
  const p1Shown = applyAdvisoryBudget(p1Ranked);
  const p1More = p1Ranked.length - p1Shown.length;
  const principleRanked = rankCorrections(dedupeByRuleIdentity([
    ...tagScope(readActiveCorrections(USER_SCOPE_PROJECT, userCorrectionsOnce).filter(isPrinciple), true),
    ...tagScope(activeCorrectionsOnce.filter(isPrinciple), false),
  ], seenRuleIdentities));
  const principlesShown = applyPrinciplesBudget(principleRanked);
  const principlesMoreVal = principleRanked.length - principlesShown.length;
  // Evolution p3 (AGENT_RECALL_ACTIVATION=1, default OFF): activation
  // TIE-BREAK applied strictly AFTER rankCorrections' own severity/
  // proof_confidence keys (see activation.ts::activationTieBreak's own doc
  // comment) — never touches WHICH corrections survive (applyCorrectionBudget
  // below is unchanged and still receives every item, just possibly
  // reordered). The `activationEnabled()` check short-circuits BEFORE
  // `loadAssocGraph` so flag-off performs ZERO file reads and returns
  // `severityRanked` completely untouched — byte-identical to pre-p3.
  const rawCorrections = activationEnabled()
    ? activationTieBreak(severityRanked, {
        project: slug,
        graph: loadAssocGraph(getRoot()),
        asOfDay: todayDayString(),
      })
    : severityRanked;

  // P0-B: auto-record "retrieved" outcome for each surfaced correction.
  // Automaticity Law: only automatic instrumentation captures real data.
  // Guard 1 (C2, session-scoped): isFirstCallThisSession — a repeat
  // session_start call within the SAME process session must never re-fire
  // this loop at all (cheap idempotent re-read).
  // Guard 2 (pre-existing, per-day): fire at most once per correction per
  // calendar day — a secondary safety net that also covers a NEW process
  // (e.g. MCP server restart) re-recording within the same day.
  //
  // A/B: "retrieved" is ONLY recorded when the correction is actually injected.
  // The OFF arm still injects the P0 hard rules (2026-11-28: the experiment never
  // suppresses a P0), so those are recorded; the P1s it suppresses never are —
  // recording them would falsely inflate the precision numerator.
  if (isFirstCallThisSession) {
    // Local-TZ date for the 1/day guard (Sprint-0 review: toISOString is UTC,
    // which breaks the guard for users in UTC+5..+14 — e.g. 07:50 local in UTC+8
    // is "yesterday" in UTC). "sv" locale formats as YYYY-MM-DD.
    const todayStr = new Date().toLocaleDateString("sv");
    const nowISO = new Date().toISOString();
    // v3.6 Wave 2A: every rule actually returned — the P0s and the shown P1s — each in its own ledger.
    for (const c of abArm === "off" ? rawCorrections : [...rawCorrections, ...p1Shown, ...principlesShown]) {
      if (c.last_retrieved && new Date(c.last_retrieved).toLocaleDateString("sv") === todayStr) continue; // already counted today
      const ledger = c.scope === "user" ? USER_SCOPE_PROJECT : slug;
      try {
        // Ranking input (retrieved_count, last_retrieved, the alignment KPI): queued inside a read.
        await bookkeep({ key: `retrieved:${ledger}:${c.id}`, apply: () => recordOutcome({
          correction_id: c.id,
          project: ledger,
          kind: "retrieved",
          at: nowISO,
          evidence: "surfaced at session_start",
          session_id: sessionId,
        }) });
      } catch {
        // Outcome tracking must NEVER break orientation — swallow all errors
      }
    }
  }

  // Slim corrections: strip KPI fields, keep only what the LLM acts on.
  // applyCorrectionBudget ensures P0s always survive the total char cap.
  // A/B OFF arm: the P0 hard rules are shown in both arms (owner 2026-11-28: a hard rule is never an experiment
  // variable); the OFF arm drops only the P1 advisory block and the correction-derived KPI surfaces below.
  // Evolution p4: same "as of" day activation's tie-break already computes
  // for this call (todayDayString() — local calendar day) — reused here so
  // both p3's and p4's per-record math share one "now" for this request.
  const correctionsSlim = applyCorrectionBudget(
    rawCorrections.map((c) => toSlimCorrection(c, todayDayString())),
  );
  const corrections: SlimCorrection[] = correctionsSlim;
  // v3.6 Wave 2A advisory block — absent when empty and in the A/B OFF arm (correction-derived).
  const advisorySlim = p1Shown.map(toAdvisoryRule);
  const advisoryRules: SlimCorrection[] | undefined = abArm !== "off" && advisorySlim.length > 0 ? advisorySlim : undefined;
  const rulesMore: number | undefined = abArm !== "off" && p1More > 0 ? p1More : undefined;
  const principlesSlim = principlesShown.map(toSlimPrinciple);
  const principles: SlimCorrection[] | undefined = abArm !== "off" && principlesSlim.length > 0 ? principlesSlim : undefined;
  const principlesMore: number | undefined = abArm !== "off" && principlesMoreVal > 0 ? principlesMoreVal : undefined;
  // v3.6 Wave 4 — owner-activated habits (user scope only; readHabits never creates a file). Rule-like, so the A/B
  // OFF arm suppresses them like every correction surface.
  let habits: SessionStartResult["habits"];
  if (userScopeOn && abArm !== "off") {
    const active = activeHabitsFor(slug);
    if (active.length > 0) habits = active.map((h) => ({ id: h.id, do: h.do, observed_days: h.observed_days }));
  }

  // 7b. Fix #2 (dual-channel capture gate, 2026-09-11): pending-review
  // counter. listPendingCorrections runs the TTL/cap sweep, so an expired
  // capture never lingers in the count. COUNT + ids only — never staged
  // content (see the result field's doc comment). Correction-derived, so the
  // A/B OFF arm suppresses it like every other correction surface.
  // Best-effort: a pending-store failure must never break orientation.
  let pendingCorrections: SessionStartResult["pending_corrections"];
  if (abArm !== "off") {
    try {
      // v3.6 Wave 2A: user-scope proposals count too (count only — their text is never shown here).
      const staged = [
        ...await listPendingCorrections(slug),
        ...(userScopeOn ? await listPendingCorrections(USER_SCOPE_PROJECT) : []),
      ];
      if (staged.length > 0) { // Cards v2: surfaced in both modes — session_start is the only place an agent learns that staged items await check() before the TTL expires them
        pendingCorrections = { count: staged.length, ids: staged.slice(0, 3).map((p) => p.id) };
      }
    } catch {
      // swallow — orientation must never fail on the staging store
    }
  }

  // 8. Resume block — structured re-entry briefing for returning sessions
  const sessionsCount = olderCount + (yesterdayBrief ? 1 : 0) + (todayBrief ? 1 : 0);
  let resume: SessionStartResult["resume"] = null;

  if (sessionsCount > 0) {
    // Find the most recent journal file across all journal dirs.
    //
    // Identity-trust (CRITICAL-1 followup, 2026-08-20): a rescue card can
    // share the SAME date (even today's) as a genuine card — both are
    // written via session-card.ts's single `writeSessionCard` under the
    // identical `<date>--card--<sid>.md` convention — so picking "the
    // lexicographically newest matching filename" blindly (pre-fix
    // behavior) could hand the trajectory extraction below a hijacked
    // rescue card's fabricated content instead of the real most-recent
    // session's. Stop at the first candidate that is NOT rescue-sourced.
    //
    // W4 migration (2026-08-30): reuses `allJournalCandidates` (built above,
    // for the "recent" block; already trust-filtered by readTierCandidates'
    // own safe-by-default posture — see that block's comment for why this
    // never sets `includeUntrusted: true`) rather than re-scanning the
    // journal directories a second time — one readTierCandidates() fetch
    // serves both blocks. `allJournalCandidates` is ALREADY in the exact
    // order the pre-migration `dateCandidates` array was built in: dirs in
    // journalDirs() order, raw (unsorted) per-dir filesystem order — this
    // block's OLD loop, unlike the "recent" block's, never applied a
    // per-dir filename sort — then readTierCandidates's own underlying
    // `listJournalFiles()` applies the identical final stable sort-by-date-
    // descending the old `dateCandidates.sort(...)` line applied. Same
    // construction procedure, same input dirs, same order — no re-sort
    // needed here. The first entry is, by construction, the most recent
    // TRUSTED candidate — no per-candidate `.untrusted` check needed (a
    // rescue-sourced entry, even one sharing today's date with a genuine
    // card, was already excluded upstream).
    const mostRecent = allJournalCandidates[0];
    const mostRecentDate: string | null = mostRecent?.date ?? null;
    const mostRecentContent: string | null = mostRecent?.content ?? null;

    let lastTrajectory: string | null = null;
    if (mostRecentContent) {
      // session_end writes trajectory under "## Next" — use "next" key to extract it
      const trajectorySection = extractSection(mostRecentContent, "next") ?? extractSection(mostRecentContent, "trajectory");
      if (trajectorySection) {
        // Strip the leading "## Next" (or any markdown header) so it never
        // leaks into the rendered card as "Trajectory: ## Next…".
        lastTrajectory = sliceAtWord(stripMarkdownHeaders(trajectorySection), 200);
      }
    }

    resume = {
      last_date: mostRecentDate,
      last_trajectory: lastTrajectory,
      sessions_count: sessionsCount,
    };
  }

  // 8c. Recent captures — journal_capture writes that pre-date any session_end.
  // These live in `*-log.md` / `--capture--` files the orientation path skips,
  // so without this an agent that captured 4 things sees "No memory found".
  const recentCaptures: CaptureLogEntry[] = full ? readRecentCaptures(slug, 5) : []; // Cards v2: full mode only

  // 9. Empty state detection — guide first-time agents on THIS project.
  // The filesystem is the single source of truth: ANY committed store
  // (resume/journal/corrections) OR uncommitted store (captures) OR real
  // palace content makes the project non-empty. session_end is NOT a
  // prerequisite for visibility.
  //
  // Short-circuit order is cheapest-first: in-memory checks (resume,
  // corrections, briefs) before the fs/palace scans (captures, room content).
  //
  // hasPalaceContent: a freshly-initialized palace has scaffold rooms with
  // zero `### ` entries — those don't count. countRoomEntries() (palace's own
  // public helper) tells a real room from scaffold without touching palace
  // internals, so "non-empty" is precise rather than `active_rooms.length > 0`.
  const hasPalaceContent = allRooms.some((r) => countRoomEntries(slug, r.slug) > 0);
  const hasCaptures = full && (recentCaptures.length > 0 || hasCaptureLogs(slug));

  // A/B: use correctionsSlim (pre-suppression), NOT the arm-gated `corrections`,
  // so empty-state detection is arm-independent — an OFF-arm session on a
  // corrections-only project must not flash the "No memory found" banner.
  // Cards v1: a state card with any field filled is project memory; a frontmatter-only file is not.
  const hasStateContent = Boolean(stateCard && stateCardHasContent(stateCard));
  // v3.6 Wave 2A: advisory (P1) rules are rules shown to the agent, so they make the project non-empty too.
  const hasRules = correctionsSlim.length > 0 || advisorySlim.length > 0 || principlesSlim.length > 0;
  const isEmpty = full
    ? !resume && !hasRules && !todayBrief && !yesterdayBrief && olderCount === 0 && !hasCaptures && !hasPalaceContent && !hasStateContent
    : !ownerCard && !hasRules && !hasStateContent && readBehaviorPolicies(slug).rules.length === 0; // Cards v2: empty when it would render no card and no rule (P0 or behaviour policy)

  // Trigger backfill if Supabase is configured (non-blocking)
  const sbConfig = readSupabaseConfig();
  if (sbConfig) {
    // Owner opt-in sync to the owner's own Supabase; never on the hosted server. Queued so a read pushes nothing.
    void bookkeep({ key: `backfill:${slug}`, apply: () => { setImmediate(() => { void autoBackfill(slug); }); } });
  }

  // Behavior policies — always-loaded high-salience rules. Bump hit counter
  // FIRST so the returned objects reflect post-bump state (the on-disk store
  // and the result payload agree on what an agent saw this session).
  // C2: gated on isFirstCallThisSession — the hits counter has no per-day
  // guard of its own, so without this a repeat session_start call in the
  // same session would double (or triple, ...) count every rule's hits.
  // Cards v2: behaviour policies are always-follow rules the owner registered, so they render in BOTH modes (right
  // before the HARD RULES, as before) and the load is counted in both — nothing registered as a rule goes silent by default.
  if (isFirstCallThisSession && readBehaviorPolicies(slug).rules.length > 0) void bookkeep({ key: `policy-load:${slug}`, apply: () => recordPolicyLoad(slug) });
  const behaviorRules = readBehaviorPolicies(slug).rules;

  // North-star alignment metric — correction precision (heeded/retrieved).
  // Wrapped in try/catch so a corrupt or unreadable corrections dir never
  // breaks session orientation. Null when no outcome data exists yet
  // (retrieved === 0) — no fake claims.
  // A/B OFF arm: suppressed (correction-derived KPI; ruling 2026-07-03).
  let alignment: SessionStartResult["alignment"] = null;
  if (full && abArm !== "off") {
    try {
      // Deliberately NOT fed the `allCorrectionsOnce` snapshot: the P0-B loop
      // above WROTE retrieved_count/last_retrieved to disk after that snapshot
      // was taken, and this KPI must include those same-call increments — a
      // never-retrieved P0 surfaced right now is exactly the moment `alignment`
      // should first appear (kpis.retrieved > 0 gate below). Reproduced as a
      // regression by the 2026-07-27 integration review; pinned by
      // test/session-start-alignment-freshness.test.mjs. Cost: one extra
      // corrections scan per session_start (2 total, down from 5 pre-dedup) —
      // correctness over the last scan's savings, because re-deriving
      // recordOutcome's guard semantics in memory here would be a second
      // source of truth for the counter formulas.
      const kpis = getCorrectionKPIs(slug);
      if (kpis.retrieved > 0) {
        alignment = {
          precision: kpis.precision,
          retrieved: kpis.retrieved,
          heeded: kpis.heeded,
          recurred: kpis.recurred,
        };
      }
    } catch {
      // alignment remains null — session_start must always succeed
    }
  }

  // Dream cron health — surface when broken for ≥2 nights
  const dreamHealthRaw = getDreamHealth();
  const dreamHealth: DreamHealth | null = dreamHealthRaw.banner ? dreamHealthRaw : null;

  // Store-doctor health line — ONE line, ONLY on warn/red, silent on ok.
  // Best-effort and lock-free: any failure leaves the line null and never
  // blocks orientation/recall.
  let storeDoctorLine: string | null = null;
  try {
    storeDoctorLine = storeDoctorBanner(runStoreDoctor());
  } catch {
    storeDoctorLine = null;
  }

  // Pipeline narrative spine summary — null if no pipeline files exist for project
  const pipelineMilestones = full ? listMilestones(slug) : []; // Cards v2: full mode only
  let pipeline: SessionStartResult["pipeline"] = null;
  if (pipelineMilestones.length > 0) {
    const active = pipelineMilestones.find((m) => m.meta.status === "active") ?? null;
    const closedList = pipelineMilestones.filter((m) => m.meta.status === "closed");
    const lastClosed = closedList[closedList.length - 1] ?? null;
    const staleDays = active && active.meta.opened
      ? Math.max(0, Math.round((Date.now() - new Date(active.meta.opened).getTime()) / 86400000))
      : 0;
    pipeline = {
      active_phase: active?.meta.phase ?? null,
      active_phase_goal: active?.sections.goal && active.sections.goal !== "(in progress)" ? active.sections.goal : null,
      active_phase_opened: active?.meta.opened ?? null,
      active_phase_stale_days: staleDays,
      closed_count: closedList.length,
      last_synthesis:
        lastClosed && lastClosed.sections.synthesis && lastClosed.sections.synthesis !== "(in progress)"
          ? lastClosed.sections.synthesis
          : null,
    };
  }

  // Wave 5: Blind Spots (READ-only) + forward anticipation. Both are best-effort
  // — never break orientation. Derivation runs async in consolidation; here we
  // only READ the profile and run the (synchronous) predictor over the active
  // phase goal + latest `## Next` trajectory.
  // A/B OFF arm: blind_spots + predicted_risks are correction-derived —
  // suppressed entirely (ruling 2026-07-03). The predictor is not even run.
  let blindSpots: SessionStartResult["blind_spots"] = [];
  // predicted_risks is optional — undefined when empty (absent from JSON, saves ~20 bytes/project).
  let predictedRisks: NonNullable<SessionStartResult["predicted_risks"]> | undefined;
  if (full && abArm !== "off") {
    try {
      const profile = readBlindSpots(slug);
      if (profile) {
        blindSpots = profile.blind_spots.slice(0, 2).map((b) => ({
          tendency: sliceAtWord(b.tendency, 160),
          severity: b.severity,
          evidence_count: b.evidence_count,
        }));
      }
    } catch {
      blindSpots = [];
    }
    try {
      const planParts: string[] = [];
      if (pipeline?.active_phase_goal) planParts.push(pipeline.active_phase_goal);
      if (resume?.last_trajectory) planParts.push(resume.last_trajectory);
      const planText = planParts.join(". ").trim();
      if (planText) {
        const pred = await predictCorrection({ plan: planText, project: slug, preloadedCorrections: activeCorrectionsOnce });
        if (pred.likelihood !== "low" && pred.top_risks.length > 0) {
          predictedRisks = pred.top_risks.slice(0, 2).map((r) => ({
            tendency: sliceAtWord(r.tendency, 160),
            likelihood: pred.likelihood,
            matched: r.matched,
          }));
        }
      }
    } catch {
      predictedRisks = undefined;
    }
  }

  // Loop 9 — cheap pointer to The Mirror. We do NOT assemble the reflection on
  // the hot path; we only note it EXISTS when there is real data to reflect (a
  // stored blind-spots profile OR ≥1 active correction). Best-effort: a failure
  // here leaves the pointer null and never breaks orientation.
  // A/B OFF arm: suppressed — the pointer names correction counts (correction-
  // derived). With corrections=[] and blindSpots=[] it would self-suppress
  // anyway, but the explicit gate keeps the contract robust to future edits.
  let mirrorAvailable: string | undefined;
  if (full && abArm !== "off") {
    try {
      const hasProfile = blindSpots.length > 0;
      // corrections is now SlimCorrection[] (no `active` field) — count length directly.
      // All surfaced corrections are already active (readP0Corrections filters inactive).
      const activeCorrections = corrections.length;
      if (hasProfile || activeCorrections > 0) {
        mirrorAvailable =
          `The Mirror is available — run \`ar mirror --project ${slug}\` to see, and correct, ` +
          `what I've noticed about how you think (${activeCorrections} corrections grounding it).`;
      }
    } catch {
      mirrorAvailable = undefined;
    }
  }

  // Loop 4 — real-time recognition snapshot. Pure-local assembler over the
  // already-resolved slug (no re-detection ⇒ no git shell-out on the hot path).
  // Best-effort: a degraded recognition must never break orientation.
  const degradedRecognition = (): RecognitionPayload => ({
    who: { name: "unknown", role: null, owner: null, unknown: true },
    can_do: { skills: [], permissions: [] },
    project: { slug, last_journal_date: null, status: "empty", trajectory: null, rooms: [] },
    person: { tendencies: [], caveat: "" },
  });
  // Cards v2: cards mode skips the assembler (skills/capabilities scans) and returns the degraded shape.
  let recognition: RecognitionPayload = degradedRecognition();
  if (full) {
    try {
      // PERF: reuse the corrections array read once above instead of letting
      // buildRecognition -> readCapabilities re-scan corrections/*.json.
      recognition = buildRecognition(slug, { preloadedCorrections: activeCorrectionsOnce });
    } catch {
      recognition = degradedRecognition();
    }
  }

  // A/B OFF arm: recognition.person tendencies derive from the blind-spots
  // profile (corrections lineage) — strip the person block regardless of
  // content (ruling 2026-07-03). who/can_do/project are NOT correction-derived
  // and stay.
  if (abArm === "off" && recognition.person) {
    const { person: _correctionDerived, ...rest } = recognition;
    recognition = rest;
  }

  // Apply per-section char budgets to insights and rooms.
  const insightsBudgeted = (() => {
    let budget = SECTION_CHAR_LIMITS.insights_total;
    const out: typeof insights = [];
    for (const i of insights) {
      const trimmed = { ...i, title: sliceAtWord(i.title, SECTION_CHAR_LIMITS.insights_title) };
      const size = JSON.stringify(trimmed).length;
      if (budget - size < 0) break;
      out.push(trimmed);
      budget -= size;
    }
    return out;
  })();

  const roomsBudgeted = (() => {
    let budget = SECTION_CHAR_LIMITS.rooms_total;
    const out: typeof active_rooms = [];
    for (const r of active_rooms) {
      const trimmed = { ...r, one_liner: sliceAtWord(r.one_liner, SECTION_CHAR_LIMITS.rooms_one_liner) };
      const size = JSON.stringify(trimmed).length;
      if (budget - size < 0) break;
      out.push(trimmed);
      budget -= size;
    }
    return out;
  })();

  // recent_captures: suppress "Auto-captured" label (not useful), apply budget.
  const capturesBudgeted = (() => {
    let budget = SECTION_CHAR_LIMITS.captures_total;
    const out: Array<{ date: string; question: string; answer: string }> = [];
    for (const c of recentCaptures) {
      // Suppress generic "Auto-captured" question — it adds no signal for the agent.
      const q = c.question && c.question !== "Auto-captured"
        ? sliceAtWord(c.question, SECTION_CHAR_LIMITS.capture_question)
        : "";
      const a = sliceAtWord(c.answer, SECTION_CHAR_LIMITS.capture_answer);
      const item = { date: c.date, question: q, answer: a };
      const size = JSON.stringify(item).length;
      if (budget - size < 0) break;
      out.push(item);
      budget -= size;
    }
    return out;
  })();

  // continuity: apply total JSON-serialized budget (per-field raw caps
  // already applied above, at construction time). Omit the whole field
  // (undefined) when nothing fits or the source array was empty — the
  // established "absent-when-empty" contract shared by predicted_risks /
  // mirror_available / ab_arm above.
  const continuityBudgeted: SessionStartResult["continuity"] = continuity
    ? (() => {
        let budget = SECTION_CHAR_LIMITS.continuity_total;
        const out: NonNullable<SessionStartResult["continuity"]> = [];
        for (const c of continuity) {
          const size = JSON.stringify(c).length;
          if (budget - size < 0) break;
          out.push(c);
          budget -= size;
        }
        return out.length > 0 ? out : undefined;
      })()
    : undefined;

  // Fable option 2 (label-not-scope, 2026-08-30) — derived ONCE here from
  // the per-entry `is_current_project` flags set at construction time
  // above, AFTER budgeting (an entry trimmed by the budget loop must not
  // count towards this signal). Absent when continuity itself is absent —
  // matches the absent-when-empty contract used elsewhere in this payload.
  const continuityAllCrossProject: boolean | undefined =
    continuityBudgeted && continuityBudgeted.length > 0
      ? continuityBudgeted.every((c) => !isCurrentProjectContinuityEntry(c, slug))
      : undefined;

  // behavior_rules: apply per-field char limits to when/do.
  const rulesBudgeted = behaviorRules.map((r) => ({
    ...r,
    when: sliceAtWord(r.when, SECTION_CHAR_LIMITS.rule_when),
    do: sliceAtWord(r.do, SECTION_CHAR_LIMITS.rule_do),
  }));

  // v3.6 Wave 3 — Portfolio panorama (cards and full; lite and resume never reach here). Unnamed/auto call: the
  // full section, shown with ≥2 active projects (counting those past the cap), or with any when routing found
  // none. Named call: the compact one-line "Other projects" list instead — the named project's own state card
  // is already above it, so the current project is left out — shown only when another project is active.
  let portfolio: PortfolioEntry[] | undefined;
  let portfolioView: PortfolioView | undefined;
  // The current project's card was read above: handed over, so a broken card is read (and warned about) once.
  const currentCard = stateCard ?? null;
  if (!projectNamed) {
    const v = buildPortfolioView(slug, new Date(), PORTFOLIO_MAX, { currentCard });
    const total = v.entries.length + v.more.length;
    if (total >= 2 || (route?.routed_by === "none" && total > 0)) portfolioView = v;
  } else {
    const v = buildPortfolioView(slug, new Date(), PORTFOLIO_MAX, { othersOnly: true, currentCard });
    if (v.entries.length > 0) portfolioView = v;
  }
  if (portfolioView) portfolio = portfolioView.entries;
  const unrouted = route?.routed_by === "none";

  const result: SessionStartResult = {
    project: slug,
    mode,
    ...(ownerCard ? { owner: ownerCard } : {}),
    ...(stateCard ? { state: stateCard } : {}),
    identity,
    insights: insightsBudgeted,
    active_rooms: roomsBudgeted,
    cross_project,
    continuity: continuityBudgeted,
    continuity_all_cross_project: continuityAllCrossProject,
    recent: { today: todayBrief, yesterday: yesterdayBrief, older_count: olderCount },
    recent_captures: capturesBudgeted,
    watch_for,
    corrections,
    ...(advisoryRules ? { advisory_rules: advisoryRules } : {}),
    ...(rulesMore !== undefined ? { rules_more: rulesMore } : {}),
    ...(principles ? { principles } : {}),
    ...(principlesMore !== undefined ? { principles_more: principlesMore } : {}),
    ...(habits ? { habits } : {}),
    ...(pendingCorrections ? { pending_corrections: pendingCorrections } : {}),
    resume,
    behavior_rules: rulesBudgeted,
    dream_health: dreamHealth,
    store_doctor: storeDoctorLine,
    pipeline,
    alignment,
    blind_spots: blindSpots,
    // Omit predicted_risks entirely when empty — absent from JSON saves bytes.
    predicted_risks: predictedRisks && predictedRisks.length > 0 ? predictedRisks : undefined,
    // Suppress recognition.person when tendencies is empty — the caveat string alone
    // wastes ~70 bytes with no actionable content. RecognitionPayload.person is
    // optional (absent-when-empty contract); destructuring drops the key entirely.
    recognition: recognition.person && recognition.person.tendencies.length === 0
      ? (({ person: _omitEmptyPerson, ...rest }: RecognitionPayload): RecognitionPayload => rest)(recognition)
      : recognition,
    mirror_available: mirrorAvailable,
    // fix5: absent-when-zero — see the field's doc comment above.
    unclaimed_cards: unclaimedCount > 0 ? unclaimedCount : undefined,
    // Hosted: a new user has no CLI, so the text names only tools the agent can call here. Rules go through
    // check's structured human_correction (remember only stores notes, which never become HARD RULES); behind
    // the owner gate they are proposals until the owner approves them.
    empty_state: unrouted
      ? unroutedState(portfolio ?? [])
      : !isEmpty ? undefined : isTenantScoped()
      ? hostedEmptyState(slug, agentCorrectionsStaged(), !full && hasProjectMemoryFiles(slug))
      : full
        ? "No memory found for this project. Try `ar bootstrap` in a terminal to import existing projects, or start working and use remember() to save decisions."
        : `No cards yet for ${slug} — session_end writes the state card; ar identity init creates the owner card.`,
    // C4: ab_arm is included only when the experiment is running (saves bytes otherwise).
    ab_arm: abArm ?? undefined,
    // Hosted derived session (absent-when-unset: no key at all locally).
    ...(sessionRef !== undefined ? { session_ref: sessionRef } : {}),
    // v3.6 Wave 3 (absent-when-unset: no routed_by locally; no portfolio keys when the section is not shown).
    ...(route ? { routed_by: route.routed_by } : {}),
    ...(projectAliasOf !== undefined ? { project_alias_of: projectAliasOf, project_alias_kind: projectAliasKind ?? "merge" } : {}),
    ...(portfolio ? { portfolio } : {}),
    ...(portfolioView && portfolioView.more.length > 0 ? { portfolio_more: portfolioView.more } : {}),
    ...(portfolioView && portfolioView.split.length > 0 ? { portfolio_split_slugs: portfolioView.split } : {}),
    ...(portfolioView && projectNamed ? { portfolio_compact: true } : {}),
  };

  // C4: fill in the injected_count + payload_tokens in the ledger row now that
  // we know the final payload shape. Best-effort — never delays the return.
  if (abAssignment) {
    const injectedCount = corrections.length; // OFF arm: the P0 hard rules it still shows (P1s are never injected there)
    const payloadTokens = Math.round(JSON.stringify(corrections).length / 4);
    logABResult(slug, abAssignment.session_key, injectedCount, payloadTokens);
  }

  // C2 — lifecycle telemetry: counters only, never transcript content.
  // dup=true means this call's write-phase was idempotent-suppressed (a
  // repeat session_start for this process's session + project).
  // Pure telemetry, never read back by behaviour; queued so the call itself writes nothing (stamped now, not at flush).
  const calledAt = new Date().toISOString();
  const wasDup = !isFirstCallThisSession;
  void bookkeep({ apply: () => recordLifecycleEvent("session_start", sessionId, slug, wasDup, calledAt) });

  return result;
}

async function autoBackfill(project: string): Promise<void> {
  try {
    // F2 fix (independent review, 2026-07-20): was a raw path.join with NO
    // sanitization and no existing-dir reuse at all — routes through
    // paths.ts now, so backfill scans the SAME dir session_start itself uses.
    const projectDir = projectSubPath(project);
    if (!fs.existsSync(projectDir)) return;

    // Identity-trust (P0 trust-class closure, 2026-08-30, wave/pipe-p0-trustclass,
    // gap #5): was a raw fs.readdirSync+readFileSync scan of BOTH the
    // journal and palace/rooms directories with ZERO rescue-tag check,
    // feeding straight into backfill() -> Supabase's ar_entries.body — the
    // root cause behind gap #6 (recall-backend.ts surfacing that content
    // with no way to represent "untrusted"). gatherProjectBackfillFiles
    // (supabase/sync.ts) sources the SAME two directories exclusively via
    // readTierCandidates, which is trust-tagged + safe-by-default.
    const files = gatherProjectBackfillFiles(project);
    if (files.length > 0) {
      await backfill(project, files);
    }
  } catch {
    // Silent — backfill failure must not break session_start
  }
}
