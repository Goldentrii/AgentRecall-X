/**
 * phantom-rules.ts — v3.6 Wave 5: Phantom Rule diagnostics & Rule Health summary.
 *
 * A "phantom rule" is an active rule on disk whose write cost was paid, yet
 * either never reaches agents or fails to change behavior when surfaced.
 *
 * Five deterministic subclasses (Fable 5.2 §4.4):
 *   - "failing"          : surfaced (`retrieved_count >= 1`) yet has recurrence (`recurrence_count >= 1`).
 *                          Emits a concrete `rewrite_hint` (never auto-demotes or overwrites!).
 *   - "undelivered"      : active on disk with `retrieved_count === 0` (never surfaced yet, or P1 never pulled).
 *   - "truncated_legacy" : pre-3.5.4 record whose raw `rule` was cut at <= 100 chars while `fullRuleOf` is longer.
 *   - "silent"           : surfaced >= SILENT_RETRIEVAL_FLOOR times with 0 heeded and 0 recurrence.
 *   - "stale"            : `isStaleCorrection(record)` is true.
 *
 * Also computes the 3-column Rule Health summary shown on `/connect`:
 *   - `holding`     : surfaced >= 1 time, 0 recurrences
 *   - `failing`     : surfaced >= 1 time, >= 1 recurrence
 *   - `undelivered` : 0 retrievals so far
 *
 * Pure read over `getRoot()`. Never mutates files or creates directories; never throws.
 */
import * as fs from "node:fs";
import { getRoot } from "../types.js";
import { projectsRootDir, USER_SCOPE_PROJECT } from "../storage/paths.js";
import { isValidProjectSlug } from "../storage/project.js";
import {
  readActiveCorrections,
  displayRule,
  fullRuleOf,
  isStaleCorrection,
  type CorrectionRecord,
} from "../storage/corrections.js";

export const SILENT_RETRIEVAL_FLOOR = 10;

export type PhantomKind =
  | "failing"
  | "undelivered"
  | "truncated_legacy"
  | "silent"
  | "stale";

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

function classifyOne(
  rec: CorrectionRecord,
  scope: "user" | "project",
  projectLabel: string,
  nowMs: number,
): PhantomFinding | null {
  const retrieved = rec.retrieved_count ?? 0;
  const recurred = rec.recurrence_count ?? 0;
  const heeded = rec.heeded_count ?? 0;
  const shown = displayRule(rec);
  const full = fullRuleOf(rec);

  // Priority order: failing > truncated_legacy > stale > undelivered > silent
  if (retrieved >= 1 && recurred >= 1) {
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
  if (retrieved >= SILENT_RETRIEVAL_FLOOR && heeded === 0 && recurred === 0) {
    return {
      id: rec.id,
      scope,
      project: projectLabel,
      severity: rec.severity,
      rule: shown,
      kind: "silent",
      retrieved_count: retrieved,
      recurrence_count: 0,
    };
  }
  return null;
}

export function diagnosePhantomRules(nowMs: number = Date.now()): PhantomDiagnosticsReport {
  const health: RuleHealthSummary = { total_active: 0, holding: 0, failing: 0, undelivered: 0 };
  const phantoms: PhantomFinding[] = [];

  try {
    for (const s of listScopes()) {
      for (const rec of readActiveCorrections(s.target)) {
        health.total_active += 1;
        const retrieved = rec.retrieved_count ?? 0;
        const recurred = rec.recurrence_count ?? 0;
        if (retrieved === 0) health.undelivered += 1;
        else if (recurred >= 1) health.failing += 1;
        else health.holding += 1;

        const finding = classifyOne(rec, s.scope, s.label, nowMs);
        if (finding) phantoms.push(finding);
      }
    }
  } catch {
    // degrade gracefully
  }

  return { health, phantoms };
}
