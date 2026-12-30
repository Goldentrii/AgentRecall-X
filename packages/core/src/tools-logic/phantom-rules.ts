/**
 * phantom-rules.ts — v3.6 Wave 5: Phantom Rule diagnostics & Rule Health summary.
 *
 * A "phantom rule" is an active rule on disk whose write cost was paid, yet
 * either never reaches agents or fails to change behavior when surfaced.
 *
 * Five deterministic subclasses (Fable 5.2 §4.4):
 *   - "failing"          : surfaced (`retrieved_count >= 1`) yet has recurrence (effective recurrence >= 1 —
 *                          see RECURRENCE BASIS below; craft self-reports do not count).
 *                          Emits a concrete `rewrite_hint` (never auto-demotes or overwrites!).
 *   - "undelivered"      : active on disk with `retrieved_count === 0` (never surfaced yet, or P1 never pulled).
 *   - "truncated_legacy" : pre-3.5.4 record whose raw `rule` was cut at <= 100 chars while `fullRuleOf` is longer.
 *   - "silent"           : surfaced >= SILENT_RETRIEVAL_FLOOR times with 0 heeded and 0 recurrence.
 *   - "stale"            : `isStaleCorrection(record)` is true.
 *
 * Plus the FLAGGED classes (R2-L5, 2026-11-28) — RULE_QUALITY_FLAGS below: an active rule whose TEXT suggests it is
 * not a lasting rule (the agent's own narration, a context-free evaluative fragment, a one-release version-bump
 * decision). FLAG-ONLY (owner decision 2026-11-28): delivery to agents is unchanged everywhere; the owner sees the
 * list on hosted /review ("Rules flagged for review") and the count on /connect, and rewrites, re-approves or retracts.
 *
 * Also computes the 3-column Rule Health summary shown on `/connect`:
 *   - `holding`     : surfaced >= 1 time, 0 (effective) recurrences
 *   - `failing`     : surfaced >= 1 time, >= 1 (effective) recurrence
 *   - `undelivered` : 0 retrievals so far
 *
 * RECURRENCE BASIS (v3.6.1 Wave 4). The on-disk `recurrence_count` is re-derived
 * by recomputeCorrectionCounters, which adds one for EVERY `recurred` event —
 * including agent-craft "craft-self-report:" events (a worker reporting its own
 * violation; WEAK evidence, see heed-tiers.ts). Rule Health must not call a rule
 * "failing" on that alone, so every judgement here (failing / holding / silent
 * and the health summary) uses
 *     effective recurrence = max(0, recurrence_count − #craft-self-report recurred events)
 * counted from the outcomes ledger (one readOutcomeEventsByCorrection per scope).
 * A rule whose only recurrences are craft self-reports is never "failing" and
 * gets no rewrite_hint. Every other recurred source (session-end markers,
 * dream-audit, owner-recorrection, craft-independent-verifier, …) counts exactly
 * as before. The stored counters and recomputeCorrectionCounters are untouched;
 * PhantomFinding.recurrence_count keeps reporting the raw on-disk value.
 *
 * Pure read over `getRoot()`. Never mutates files or creates directories; never throws.
 */
import * as fs from "node:fs";
import { getRoot, credentialKeyOf } from "../types.js";
import { projectsRootDir, USER_SCOPE_PROJECT } from "../storage/paths.js";
import { isValidProjectSlug } from "../storage/project.js";
import {
  readActiveCorrections,
  readOutcomeEventsByCorrection,
  displayRule,
  fullRuleOf,
  isStaleCorrection,
  isLikelyRealCorrection,
  WHY_SEPARATOR,
  type CorrectionRecord,
} from "../storage/corrections.js";
import { CRAFT_SELF_REPORT_PREFIX, CRAFT_INDEPENDENT_VERIFIER_PREFIX } from "../storage/heed-tiers.js";

export const SILENT_RETRIEVAL_FLOOR = 10;

/** R2-L5 — classes flagged for the owner's review (see RULE_QUALITY_FLAGS). Flag-only: delivery is unchanged. */
export type FlagKind = "agent_speech" | "fragment" | "version_pinned";

export type PhantomKind =
  | "failing"
  | "overridden_principle"
  | "undelivered"
  | "truncated_legacy"
  | "silent"
  | "stale"
  | FlagKind;

type FlagInput = Pick<CorrectionRecord, "rule" | "context" | "applies_when" | "authored_by">;

/** The why a structured capture stored after WHY_SEPARATOR, trimmed ("" when none). */
function whyOf(rec: FlagInput): string {
  const ctx = rec.context ?? "";
  const i = ctx.indexOf(WHY_SEPARATOR);
  return i < 0 ? "" : ctx.slice(i + WHY_SEPARATOR.length).trim();
}

// First-person agent narration: "let me / I'll / I will / I'm going to / I am going to" + a work verb, optionally
// after one short lead clause ("Before re-running the sweep, let me set up …", "Now let me …"). The verb list is
// what keeps a human's "Let me be clear: never push" or "I'll say it again" out of the class.
const AGENT_WORK_VERB =
  "(?:set\\s+up|check|run|re-?run|look|verify|fix|try|start|read|update|create|add|write|dig|investigate|test|review|confirm|inspect|search|grep|open|launch|dispatch|spawn|build|install|patch|draft|summari[sz]e|trace|compare|isolate|first)";
const AGENT_SPEECH_EN = new RegExp(
  `^(?:[^.!?;:\\n]{0,80},\\s*|now\\s+|first,?\\s+|okay,?\\s+|ok,?\\s+)?(?:let\\s+me|i'?ll|i\\s+will|i'?m\\s+going\\s+to|i\\s+am\\s+going\\s+to)\\s+(?:now\\s+|first\\s+|quickly\\s+)?${AGENT_WORK_VERB}\\b`,
  "i",
);
const AGENT_SPEECH_ZH = /^(?:[^。！？\n]{0,30}[，,]\s*)?(?:让我|我来|我先)(?:先|来)?(?:看看|看一下|检查|运行|跑|试试|修|查|确认|验证|搜)/;
// A clause that carries a ban makes the sentence the owner's rule, however it opens ("I'll review every PR myself;
// never merge without me", "我先看看再决定，别自己动生产库").
// 别 only as a ban (别再 / 别自己 / at the start of a clause), never inside a word such as 特别 or 区别.
const BAN_CLAUSE = /\b(?:never|don'?t|do\s+not|must\s+not|mustn'?t)\b|不要|别再|别自己|(?:^|[，,。；;：:！!？?\s])别|禁止|不得|不准|切勿|绝不/i;

// A full x.y.z version next to a bump-size word: a decision about ONE release ("Keep it a patch: 3.4.36"), true for a
// day, then stale. Not a release/publish word ("Never publish 2.0.0 without owner approval" is a gate), not a rule
// with a ban (BAN_CLAUSE), not an example ("e.g. 1.2.3 → 1.2.4"), and never a limit NEXT TO the version
// ("below 2.17.1", "past 4.0.0", ">= 1.2.3", "2.17.1 or later" are lasting constraints; "…, ship it after lunch" is
// not a limit on the version). IP addresses never match (4 parts).
const PINNED_RELEASE_VERSION = /(?<![\d.])\d+\.\d+\.\d+(?![\d.]*\d)/;
const BUMP_SIZE_WORD = /\b(?:patch|minor|major|bump)\b|小版本|大版本/i;
const EXAMPLE_MARKER = /\be\.g\.|\bfor\s+(?:example|instance)\b|→|->|例如|比如/i;
const LIMIT_NEAR_VERSION = new RegExp(
  String.raw`(?:\b(?:below|above|under|over|until|till|before|after|past|since|at\s+least|at\s+most)\s+(?:version\s+|v)?|[<>≤≥]=?\s*)\d+\.\d+\.\d+` +
    String.raw`|\d+\.\d+\.\d+\s*(?:\+|or\s+(?:later|newer|higher|above|earlier|older|lower|below)\b|及以上|以上|以下|之前|之后)`,
  "i",
);

// A declarative sentence opened by a determiner/pronoun subject ("A small version is enough.") — a statement about
// something no longer in view, not an instruction.
const DECLARATIVE_SUBJECT = /^(?:a|an|the|this|that|these|those|it|it'?s|its|that'?s)\s/i;
// Evidence the sentence is context-free: its predicate is a RELATIVE judgment that only means something against the
// conversation it came from ("is enough", "is fine", "will do", "is too long"). A concrete fact keeps a referent of
// its own ("This repo is PUBLIC.", "The staging DB is read-only.") and is not a fragment.
const RELATIVE_JUDGMENT =
  /\b(?:is|are|was|were|seems?|looks?|sounds?)\s+(?:(?:good|fine|ok|okay|just|probably|already)\s+)?(?:enough|fine|ok|okay|good|better|best|sufficient|plenty|overkill|unnecessary|too\s+(?:much|many|long|short|big|small|early|late))\b|\b(?:will|would|should)\s+do\b/i;
const FRAGMENT_MAX = 80;

/** True when the record carries a why or an applies_when (it came through the structured form). */
function isStructured(rec: FlagInput): boolean {
  return Boolean(whyOf(rec)) || (Array.isArray(rec.applies_when) && rec.applies_when.length > 0);
}

export interface QualityFlagRow {
  kind: FlagKind;
  test: (rule: string, rec: FlagInput) => boolean;
  /** Shown with the diagnosis: how the owner can fix or retract it. */
  hint: string;
}

/**
 * R2-L5 — one row per flagged class (class-not-instance: a new class is a new row). Order = priority. Every row
 * skips structured records (why/applies_when): those passed the structured form and say why they exist.
 */
export const RULE_QUALITY_FLAGS: readonly QualityFlagRow[] = [
  {
    kind: "agent_speech",
    test: (rule, rec) => !isStructured(rec) && !BAN_CLAUSE.test(rule) && (AGENT_SPEECH_EN.test(rule) || AGENT_SPEECH_ZH.test(rule)),
    hint: "If this is the agent's narration, retract it; if it is your own gate, rewrite it as 'Wait for my review before …'",
  },
  {
    kind: "version_pinned",
    test: (rule, rec) =>
      !isStructured(rec) && !BAN_CLAUSE.test(rule) && !EXAMPLE_MARKER.test(rule) &&
      PINNED_RELEASE_VERSION.test(rule) && BUMP_SIZE_WORD.test(rule) && !LIMIT_NEAR_VERSION.test(rule),
    hint: "A decision about one release (an exact version) is not a lasting rule; restate the general policy (e.g. 'Propose a patch bump unless the owner asks for more') or retract it.",
  },
  {
    kind: "fragment",
    test: (rule, rec) =>
      !isStructured(rec) && rule.length <= FRAGMENT_MAX && DECLARATIVE_SUBJECT.test(rule) && RELATIVE_JUDGMENT.test(rule) &&
      !isLikelyRealCorrection(rule).ok,
    hint: "A fragment with no why and no applies_when; restate it as WHEN <trigger> -> DO <action> with a why, or retract it.",
  },
];

/**
 * R2-L5 — the flagged class of an active rule, or null. A rule the owner approved at /review (a well-formed
 * authored_by credential ref) is never flagged. Flag-only: callers must not change delivery on it. Pure; never throws.
 */
export function ruleQualityFlag(rec: FlagInput): FlagKind | null {
  try {
    if (credentialKeyOf(rec.authored_by)) return null;
    const rule = fullRuleOf(rec).replace(/\s+/g, " ").trim();
    if (!rule) return null;
    for (const row of RULE_QUALITY_FLAGS) if (row.test(rule, rec)) return row.kind;
  } catch {
    // a malformed record is simply not flagged
  }
  return null;
}

export interface PhantomFinding {
  id: string;
  scope: "user" | "project";
  project: string;
  severity: "p0" | "p1";
  rule: string;
  kind: PhantomKind;
  retrieved_count: number;
  recurrence_count: number;
  /** Present on `failing` rules: a deterministic suggestion for owner-gated rewrite (`superseded_by`). */
  rewrite_hint?: string;
}

export interface RuleHealthSummary {
  total_active: number;
  /** Surfaced >= 1 time with 0 recurrences. */
  holding: number;
  /** Surfaced >= 1 time with >= 1 recurrence. */
  failing: number;
  /** Active, 0 retrievals so far. */
  undelivered: number;
  /**
   * R2-L5 — active rules flagged for the owner's review (RULE_QUALITY_FLAGS). Counted HERE ONLY: a flagged rule is not
   * also counted in holding/failing/undelivered, so the four numbers partition total_active.
   */
  flagged?: number;
}

export interface PhantomDiagnosticsReport {
  health: RuleHealthSummary;
  phantoms: PhantomFinding[];
}

function buildRewriteHint(rule: string): string {
  const parts: string[] = [];
  if (rule.length > 140 || /\band\b|；|;/i.test(rule)) {
    parts.push("Split into one single-action rule per constraint");
  }
  if (!/^(never|always|ask|use|run|check|do not|don't|prefer|keep|avoid|不要|禁止|必须|先|用)/i.test(rule.trim())) {
    parts.push("Start with a direct imperative verb (e.g. 'Ask before ...' or 'Never ...')");
  }
  parts.push("State WHEN <trigger> -> DO <exact action> so the boundary is literal");
  return parts.join("; ") + ".";
}

function listScopes(): Array<{ scope: "user" | "project"; target: string; label: string }> {
  const out: Array<{ scope: "user" | "project"; target: string; label: string }> = [];
  try {
    const root = getRoot();
    if (!fs.existsSync(root)) return [];
    if (fs.existsSync(`${root}/user/corrections`)) {
      out.push({ scope: "user", target: USER_SCOPE_PROJECT, label: "user" });
    }
    const pDir = projectsRootDir();
    if (fs.existsSync(pDir)) {
      const slugs = fs.readdirSync(pDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && isValidProjectSlug(e.name))
        .map((e) => e.name)
        .sort();
      for (const s of slugs) out.push({ scope: "project", target: s, label: s });
    }
  } catch {
    return [];
  }
  return out;
}

/**
 * Per-rule count of `recurred` events whose evidence is a craft self-report,
 * for one scope's ledger. Never throws (an unreadable ledger → empty map, i.e.
 * the raw counters are used exactly as before).
 */
function craftSelfReportRecurrences(target: string): Map<string, number> {
  const out = new Map<string, number>();
  try {
    for (const [id, events] of readOutcomeEventsByCorrection(target)) {
      let n = 0;
      for (const ev of events) {
        if (ev.kind === "recurred" && (ev.evidence ?? "").toLowerCase().startsWith(CRAFT_SELF_REPORT_PREFIX)) n += 1;
      }
      if (n > 0) out.set(id, n);
    }
  } catch {
    // degrade to raw counters
  }
  return out;
}

/**
 * Per-rule count of distinct `(day, target)` adjudicated overrides (`kind === "overridden"`
 * with `craft-independent-verifier:` or `owner-` evidence). Loose self-reports never count.
 */
function adjudicatedOverrideDays(target: string): Map<string, number> {
  const out = new Map<string, number>();
  try {
    for (const [id, events] of readOutcomeEventsByCorrection(target)) {
      const days = new Set<string>();
      for (const ev of events) {
        if (ev.kind !== "overridden") continue;
        const text = (ev.evidence ?? "").toLowerCase();
        if (!text.startsWith(CRAFT_INDEPENDENT_VERIFIER_PREFIX) && !text.startsWith("owner-")) continue;
        const day = (ev.at ?? "").slice(0, 10);
        if (/^\d{4}-\d{2}-\d{2}$/.test(day)) days.add(`${day}|${target}`);
      }
      if (days.size > 0) out.set(id, days.size);
    }
  } catch {
    // degrade gracefully
  }
  return out;
}

/** Effective recurrence: raw on-disk recurrence_count minus craft self-report recurrences, floored at 0. */
function effectiveRecurrence(rec: CorrectionRecord, selfReports: Map<string, number>): number {
  return Math.max(0, (rec.recurrence_count ?? 0) - (selfReports.get(rec.id) ?? 0));
}

function classifyOne(
  rec: CorrectionRecord,
  scope: "user" | "project",
  projectLabel: string,
  nowMs: number,
  effRecurred: number,
  overrideDays: number = 0,
): PhantomFinding | null {
  const retrieved = rec.retrieved_count ?? 0;
  // Raw on-disk value — reported unchanged in every finding.
  const recurred = rec.recurrence_count ?? 0;
  const heeded = rec.heeded_count ?? 0;
  const shown = displayRule(rec);
  const full = fullRuleOf(rec);

  // Principles are trade-off guides, never imperative bans: do NOT classify them as
  // failing/silent/stale from last_retrieved (auto-injection refreshes last_retrieved daily).
  if (rec.kind === "principle") {
    if (overrideDays >= 2) {
      return {
        id: rec.id,
        scope,
        project: projectLabel,
        severity: rec.severity,
        rule: shown,
        kind: "overridden_principle",
        retrieved_count: retrieved,
        recurrence_count: rec.overridden_count ?? overrideDays,
        rewrite_hint: "Principle was overridden repeatedly with verified evidence — refine its trade-off or retire it.",
      };
    }
    return null;
  }

  // Priority order: flagged > failing > truncated_legacy > stale > undelivered > silent
  // Judgements use the EFFECTIVE recurrence (craft self-reports excluded).
  const flagged = ruleQualityFlag(rec);
  if (flagged) {
    return {
      id: rec.id,
      scope,
      project: projectLabel,
      severity: rec.severity,
      rule: shown,
      kind: flagged,
      retrieved_count: retrieved,
      recurrence_count: recurred,
      rewrite_hint: RULE_QUALITY_FLAGS.find((r) => r.kind === flagged)!.hint,
    };
  }
  if (retrieved >= 1 && effRecurred >= 1) {
    return {
      id: rec.id,
      scope,
      project: projectLabel,
      severity: rec.severity,
      rule: shown,
      kind: "failing",
      retrieved_count: retrieved,
      recurrence_count: recurred,
      rewrite_hint: buildRewriteHint(shown),
    };
  }
  if ((rec.rule ?? "").length <= 100 && full.length > (rec.rule ?? "").length + 5) {
    return {
      id: rec.id,
      scope,
      project: projectLabel,
      severity: rec.severity,
      rule: shown,
      kind: "truncated_legacy",
      retrieved_count: retrieved,
      recurrence_count: recurred,
    };
  }
  if (isStaleCorrection(rec, nowMs)) {
    return {
      id: rec.id,
      scope,
      project: projectLabel,
      severity: rec.severity,
      rule: shown,
      kind: "stale",
      retrieved_count: retrieved,
      recurrence_count: recurred,
    };
  }
  if (retrieved === 0) {
    return {
      id: rec.id,
      scope,
      project: projectLabel,
      severity: rec.severity,
      rule: shown,
      kind: "undelivered",
      retrieved_count: 0,
      recurrence_count: recurred,
    };
  }
  if (retrieved >= SILENT_RETRIEVAL_FLOOR && heeded === 0 && effRecurred === 0) {
    return {
      id: rec.id,
      scope,
      project: projectLabel,
      severity: rec.severity,
      rule: shown,
      kind: "silent",
      retrieved_count: retrieved,
      recurrence_count: recurred,
    };
  }
  return null;
}

export function diagnosePhantomRules(nowMs: number = Date.now()): PhantomDiagnosticsReport {
  const health: RuleHealthSummary = { total_active: 0, holding: 0, failing: 0, undelivered: 0, flagged: 0 };
  const phantoms: PhantomFinding[] = [];

  try {
    for (const s of listScopes()) {
      const active = readActiveCorrections(s.target);
      // One ledger read per scope (only when the scope has active rules).
      const selfReports = active.length > 0 ? craftSelfReportRecurrences(s.target) : new Map<string, number>();
      const overrideDays = active.length > 0 ? adjudicatedOverrideDays(s.target) : new Map<string, number>();
      for (const rec of active) {
        health.total_active += 1;
        const retrieved = rec.retrieved_count ?? 0;
        const effRecurred = effectiveRecurrence(rec, selfReports);
        const finding = classifyOne(rec, s.scope, s.label, nowMs, effRecurred, overrideDays.get(rec.id) ?? 0);
        if (finding && (finding.kind === "overridden_principle" || RULE_QUALITY_FLAGS.some((r) => r.kind === finding.kind))) {
          // Flagged: counted once, here only (never also as holding/failing/undelivered).
          health.flagged! += 1;
          phantoms.push(finding);
          continue;
        }
        if (retrieved === 0) health.undelivered += 1;
        else if (effRecurred >= 1) health.failing += 1;
        else health.holding += 1;
        if (finding) phantoms.push(finding);
      }
    }
  } catch {
    // degrade gracefully
  }

  return { health, phantoms };
}
