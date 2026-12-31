/**
 * check — measure understanding gap with predictive guidance.
 *
 * Replaces: alignment_check (enhanced with past-delta analysis)
 * Phase 5: auto-promotes strong correction patterns (3+) to awareness.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { resolveProject } from "../storage/project.js";
import { USER_SCOPE_PROJECT, isUserScopeProject, userScopeEnabled } from "../storage/paths.js";
import { todayISO } from "../storage/fs-utils.js";
import { extractKeywords, generateSlug } from "../helpers/auto-name.js";
import { scrubForCloud } from "../storage/content-guard.js";
import { generateTags } from "../helpers/tag-generator.js";
import { writeCorrection, readCorrections, splitSentences, detectSeverity, WHY_SEPARATOR, RULE_STORE_MAX } from "../storage/corrections.js";
import {
  stagePendingCorrection,
  listPendingCorrections,
  resolvePendingCorrection,
  validateStructuredCorrection,
  proposalDigest,
  proposalIdMatchesDigest,
  findRecorrectionTargets,
  recordOwnerRecorrection,
  type PendingRecord,
} from "../storage/pending.js";
import { classifyFailureClass, checkAction, type CheckActionResult } from "./check-action.js";
import { getSessionId } from "../storage/session.js";
import { agentCorrectionsStaged, ownerReviewUrl, requestCredential, toCredentialRef, credentialKeyOf } from "../types.js";
import { withLock, LockContentionError } from "../storage/filelock.js";
import { recordLifecycleEvent } from "../storage/lifecycle-telemetry.js";
import {
  readAlignmentLog as readLog,
  appendAlignmentRecord,
  extractWatchPatterns,
  type AlignmentRecord,
  type WatchForPattern,
} from "../helpers/alignment-patterns.js";
import { awarenessUpdate } from "./awareness-update.js";
import { listRooms } from "../palace/rooms.js";
import { readTierCandidates } from "../retrieval/candidates.js";
import { palaceWrite } from "./palace-write.js";
import { predictCorrection, type PredictCorrectionResult } from "./predict-correction.js";

export interface EvidenceFactor {
  factor: string;
  direction: "supports" | "weakens";
  weight?: number;
}

/**
 * Fix #2 (dual-channel capture gate, 2026-09-11) — the STRUCTURED
 * human_correction form, the ONLY path into the active corrections ledger.
 * All fields optional at the type level (the MCP schema mirrors this);
 * completeness is enforced by validateStructuredCorrection with an
 * agent_instruction on failure. In an agent channel (owner gate, see
 * TenantContext.stageAgentCorrections) even the valid structured form is only
 * STAGED and confirmPendingCorrection is the single activation path; the rest
 * of this comment describes the local, ungated path. `pending_id` resolves a staged _pending/
 * item: with a valid {rule,why,applies_when} it PROMOTES it (default
 * resolution), with `resolution:"reject"` it discards it to
 * _pending/_rejected.jsonl (rule/why/applies_when not required for reject;
 * `why` doubles as the reject reason).
 */
export interface HumanCorrectionStructured {
  rule?: string;
  why?: string;
  applies_when?: string[];
  pending_id?: string;
  resolution?: "promote" | "reject";
  /**
   * v3.6 Wave 2 — where the rule lives. "project" (default, same as absent): the resolved project's
   * corrections. "user": the user scope (`<root>/user/corrections/`), a rule for EVERY project of this
   * memory; staging, activation and pending_id resolution all target the user scope, while the rest of
   * check() (goal, action matching, alignment log) keeps the resolved project. Refused (nothing stored)
   * when the store has the user scope disabled (userScopeEnabled). Any other value is invalid.
   */
  scope?: "user" | "project";
  /**
   * Optional rule kind: "correction" (default, authoritative behavioral rule) or
   * "principle" (durable decision principle used to resolve trade-offs).
   */
  kind?: "correction" | "principle";
  /** Optional trade-off polarity for principles (e.g. "prefer A over B when C"). */
  tradeoff?: string;
}

export interface CheckInput {
  goal: string;
  confidence: "high" | "medium" | "low";
  assumptions?: string[];
  /**
   * Fix #2 (dual-channel capture gate, 2026-09-11) — additive union.
   * STRING form: STAGED to corrections/_pending/ for review — it no longer
   * reaches the active ledger, the alignment-log `corrections` field, or
   * watch_for. STRUCTURED form: validated {rule, why, applies_when} →
   * active ledger via writeCorrection (and feeds the alignment log).
   */
  human_correction?: string | HumanCorrectionStructured;
  /**
   * Fix #2 — capture-channel provenance for the staging path (e.g. the CLI
   * hook passes "hook-correction" so staged rows carry hook provenance).
   * Additive + optional; ignored on the structured/active path.
   */
  correction_source?: string;
  delta?: string;
  project?: string;
  prior?: number;
  evidence?: EvidenceFactor[];
  posterior?: number;
  outcome?: "confirmed" | "rejected" | "partial" | string;
  decision_id?: string;
  /**
   * C3 (TOW2-329) — what you're about to DO, one sentence, when this call is a
   * pre-action safety check rather than (or in addition to) an alignment
   * check. Provide this before publish/deploy/delete/credential/external-send/
   * irreversible-write actions. When set, `check()` folds in check_action's
   * matcher (see `action_check` on the result) so the SAME pre-action
   * correction-matching capability is reachable through the default 5-tool
   * surface, without exposing the standalone `check_action` tool.
   */
  action_description?: string;
}

export interface WatchFor {
  pattern: string;
  frequency: number;
  suggestion: string;
}

export interface PastDelta {
  date: string;
  goal: string;
  delta: string;
}

export interface CheckResult {
  recorded: boolean;
  project: string;
  watch_for: WatchFor[];
  similar_past_deltas: PastDelta[];
  auto_promoted?: number;
  decision_id?: string;
  decision_trail_saved?: boolean;
  calibration_note?: string;
  /**
   * Set when the correction quality gate rejected the human_correction
   * (Sprint-0 review: silent gate rejection = invisible data loss). The
   * caller should rephrase as an actionable rule and retry.
   */
  correction_gate_rejected?: string;
  /**
   * fix6-locks (review LOW-3, same "never silent" doctrine as
   * correction_gate_rejected): set when this call's alignment record could
   * NOT be persisted because another live process held the alignment-log
   * lock past the timeout. The record still informed THIS result's
   * watch_for/similar_past_deltas; it is absent from future calls' history.
   *
   * A12 (2026-10-12): the writer now takes the lock with waitForLiveHolder
   * (see the RMW below), so a live holder is waited out instead of skipped —
   * this flag is reachable only past filelock's 60s pathological hard cap
   * (or a crash-orphaned lock whose owner record never becomes readable).
   * Routine CPU starvation (CI run 38242013300: 29/40 records lost on a
   * 2-vCPU windows runner) can no longer set it.
   */
  alignment_log_skipped?: true;
  /**
   * Fix #2 (dual-channel capture gate, 2026-09-11) — outcome of the
   * human_correction disposition when it did NOT directly become an active
   * record: "staged" (string form → _pending/), "rejected_junk" (hard noise
   * → _pending/_rejected.jsonl), "invalid_structured" (structured form
   * failed completeness → staged + agent_instruction), "promoted" /
   * "review_rejected" (pending_id resolution), "not_found" (unknown
   * pending_id). Absent on the plain valid-structured path.
   */
  correction_pending?: {
    id?: string;
    status: "staged" | "rejected_junk" | "invalid_structured" | "promoted" | "review_rejected" | "not_found" | "staging_failed";
    reason?: string;
    agent_instruction?: string;
    /** v3.6: "user" when this disposition targeted the user scope (human_correction.scope "user"). */
    scope?: "user";
  };
  /**
   * Wave 5 — forward anticipation: does this goal resemble a tendency the user
   * has been corrected on? Pushed as an early prior, not a fact pulled late.
   * Absent when prediction could not run or no blind-spots profile exists.
   */
  prediction?: PredictCorrectionResult;
  /**
   * C3 (TOW2-329) — present only when `action_description` was provided.
   * REUSES check_action's matcher (`checkAction` in ./check-action.js) verbatim
   * — no duplicated matching logic. Carries the same matching_rules /
   * matching_corrections / matching_insights / warning / verdict shape as the
   * standalone check_action tool. `verdict: "blocked"` means an authoritative
   * P0 correction OVERRIDES the plan — matching_corrections is already sorted
   * P0-before-P1 (severity DESC, then match strength), so the blocking
   * correction (if any) always leads that list.
   */
  action_check?: CheckActionResult;
  /**
   * v3.6 Wave 5 (E3) — ids of already-surfaced active rules this human_correction
   * re-states. Each got one `recurred` outcome with "owner-recorrection:" evidence
   * (ADJUDICATED tier). Absent when the correction matched no surfaced rule.
   */
  owner_recorrection?: { correction_ids: string[] };
}

// A14 (2026-10-12): the local writeAlignmentLog (locked whole-file RMW) is
// gone — alignment-log.json is append-only NDJSON now, owned by
// helpers/alignment-patterns.ts (appendAlignmentRecord: scrub-per-line,
// legacy-array migration, size-gated compaction). See that module's header
// for why the RMW could not be made robust on a starved runner.

// Severity classification: Fix #2 review fix (2026-09-11, code-review MEDIUM)
// — this file used to carry its own inline p0Patterns copy, documented as
// "kept byte-identical to storage/corrections.ts's detectSeverity" and it had
// ALREADY drifted twice (see the C-1 history in detectSeverity's doc comment).
// corrections.ts now EXPORTS detectSeverity precisely so staging and capture
// share one classifier; this file reuses it (class-not-instance: the
// classifier exists once). Applied to the structured form's RULE sentence only
// — the why/evidence must never escalate severity (see the severity-rule-only
// battery test).

/**
 * Fix #2 review fix (2026-09-11, code-review MEDIUM — class-not-instance):
 * capture-channel table for `correction_source` → pending channel. A source
 * value not in this table stages as "check_string" but its RAW value is still
 * carried in the staged row's provenance (never silently discarded).
 */
const SOURCE_CHANNEL_TABLE: Record<string, "hook"> = {
  "hook-correction": "hook",
};

// WHY_SEPARATOR joins rule and why in a correction's stored text; confirmPendingCorrection splits a staged row on it.

/** Owner gate — caps on a proposal, so the owner always reads ALL of what approving it activates. */
export const PROPOSAL_RULE_MAX = 200;
/** RULE_STORE_MAX lives in corrections.ts (one constant for check and the renderers); re-exported for callers of check. */
export { RULE_STORE_MAX };
export const PROPOSAL_WHY_MAX = 600;
/** applies_when becomes tags and context keys on activation, so it is capped as well: entries, and characters per entry. */
export const PROPOSAL_WHEN_MAX_ITEMS = 8;
export const PROPOSAL_WHEN_ITEM_MAX = 60;
export const PROPOSAL_TRADEOFF_MAX = 400;
const PRINCIPLE_BAN_RE = /^\s*(?:never|do\s+not|don'?t|must\s+not|forbidden|禁止|不得|切勿|绝不)\b/i;

function overCaps(rule: string, why: string, appliesWhen: readonly string[], tradeoff?: string): string {
  return [
    rule.length > PROPOSAL_RULE_MAX ? `rule: longer than ${PROPOSAL_RULE_MAX} characters` : "",
    why.length > PROPOSAL_WHY_MAX ? `why: longer than ${PROPOSAL_WHY_MAX} characters` : "",
    appliesWhen.length > PROPOSAL_WHEN_MAX_ITEMS ? `applies_when: more than ${PROPOSAL_WHEN_MAX_ITEMS} entries` : "",
    appliesWhen.some((w) => w.length > PROPOSAL_WHEN_ITEM_MAX) ? `applies_when: an entry longer than ${PROPOSAL_WHEN_ITEM_MAX} characters` : "",
    tradeoff && tradeoff.length > PROPOSAL_TRADEOFF_MAX ? `tradeoff: longer than ${PROPOSAL_TRADEOFF_MAX} characters` : "",
  ].filter(Boolean).join("; ");
}

/**
 * Owner gate — reduce agent-written proposal text to what a human reviewer can
 * see: letters, marks, digits, punctuation, symbols and plain spaces. Controls,
 * newlines and every format character (zero-width, bidi, U+E00xx tags, BOM) are
 * invisible in a terminal yet would be activated verbatim, so they become a
 * space; runs of spaces collapse.
 */
export function cleanProposalText(s: string): string {
  return s.replace(/[^\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}]/gu, " ").replace(/\p{Zs}+/gu, " ").trim();
}

/** A staged proposal exactly as approving it would activate it. */
export interface StagedProposal {
  rule: string;
  why: string;
  applies_when: string[];
  digest: string;
  rule_kind?: "correction" | "principle";
  tradeoff?: string;
}

/**
 * Owner gate — parse a staged row into the proposal it carries, or null when
 * the row is not a complete, intact `check_structured_unconfirmed` proposal.
 * The operator CLI prints this and confirmPendingCorrection activates this, so
 * what the owner reads is what becomes active. A row whose stored digest or
 * id does not match its content (edited on disk, or written by older code) is
 * refused.
 */
export function readStagedProposal(row: PendingRecord): StagedProposal | null {
  if (row.kind !== "correction" || row.channel !== "check_structured_unconfirmed") return null;
  const cut = row.context.indexOf(WHY_SEPARATOR);
  if (cut < 0 || !row.applies_when?.length) return null;
  const rule = row.context.slice(0, cut).trim();
  const why = row.context.slice(cut + WHY_SEPARATOR.length).trim();
  if (!rule || !why) return null;
  // Over the caps (older code, or edited): the owner could not read all of it, so it is not approvable.
  if (overCaps(rule, why, row.applies_when, row.tradeoff)) return null;
  const digest = proposalDigest(row.context, row.applies_when, row.rule_kind, row.tradeoff);
  // The stored digest AND the id must both name this exact content: the owner approves by id.
  if (row.digest !== digest || !proposalIdMatchesDigest(row.id, digest)) return null;
  return {
    rule,
    why,
    applies_when: row.applies_when,
    digest,
    ...(row.rule_kind === "principle" ? { rule_kind: "principle" as const } : {}),
    ...(row.tradeoff ? { tradeoff: row.tradeoff } : {}),
  };
}

/** Partial captures an agent may still discard or complete; a proposal awaiting the owner is not one. */
function refuseUnlessPartialCapture(row: PendingRecord): string | undefined {
  return row.channel === "check_structured_unconfirmed"
    ? "this proposal is waiting for the owner; only the owner can reject or replace it"
    : undefined;
}

export interface ConfirmPendingResult {
  ok: boolean;
  /** Id of the new active correction, when ok and it is a new record (not merged into an existing one). */
  correction_id?: string;
  /** True when ok but the rule folded into an already-active correction with the same identity (its text is kept). */
  merged?: boolean;
  rule?: string;
  /** Why it was not confirmed, when !ok. */
  reason?: string;
}

/**
 * Owner gate — the ONLY way a correction staged from an agent channel becomes
 * active. Refuses to run inside an agent channel (TenantContext
 * .stageAgentCorrections), so no MCP tool call can reach it; the hosted
 * operator CLI calls it from a plain tenant scope.
 *
 * Confirms a row only when it carries a complete {rule, why, applies_when}.
 * The write goes through check()'s normal validated path, so the quality gate,
 * severity classifier and audit trail are the same as a direct capture.
 *
 * v3.6: `project` may be USER_SCOPE_PROJECT (a user-scope proposal, staged under
 * `<root>/user/corrections/_pending/`). That sentinel is taken as is — never passed
 * through resolveProject, which refuses it — and the inner check() runs with
 * scope "user" and the trusted `userScopeOnly` origin, so the active record lands
 * in `<root>/user/corrections/` and no project-side file (alignment log,
 * telemetry, palace) is written for the confirmation.
 */
export async function confirmPendingCorrection(project: string, id: string): Promise<ConfirmPendingResult> {
  if (agentCorrectionsStaged()) {
    return { ok: false, reason: "only the owner (operator) can confirm a correction; this is an agent channel" };
  }
  const userScope = isUserScopeProject(project);
  if (userScope && !userScopeEnabled()) {
    return { ok: false, reason: "the user scope (rules for every project) is not enabled on this store" };
  }
  const slug = userScope ? USER_SCOPE_PROJECT : await resolveProject(project);
  let rows: PendingRecord[];
  try {
    rows = await listPendingCorrections(slug, { strict: true });
  } catch (err) {
    return { ok: false, reason: `could not read the staged corrections: ${err instanceof Error ? err.message : String(err)}` };
  }
  const row = rows.find((r) => r.id === id);
  if (!row) return { ok: false, reason: `pending correction not found: ${id}` };
  const proposal = readStagedProposal(row);
  if (!proposal) {
    return {
      ok: false,
      rule: row.rule,
      reason: "this capture has no complete {rule, why, applies_when}, so it cannot be confirmed as it stands; " +
        "have the agent re-submit it in the structured form, or reject it",
    };
  }
  const { rule, why, applies_when, rule_kind, tradeoff } = proposal;
  // Counted, not matched by id: stores written before 3.5.4 can hold two records with one id (date + rule slug).
  const before = readCorrections(slug);
  const beforeIds = new Set(before.map((c) => c.id));
  const added = (): { grew: boolean; id?: string } => {
    const now = readCorrections(slug);
    return { grew: now.length > before.length, id: now.find((c) => !beforeIds.has(c.id))?.id };
  };
  let res: CheckResult;
  try {
    res = await check({
      goal: `owner confirmation of staged correction ${id}`,
      confidence: "high",
      // User scope: no project — check() never resolves one under userScopeOnly.
      ...(userScope ? {} : { project: slug }),
      human_correction: {
        rule,
        why,
        applies_when,
        pending_id: id,
        ...(userScope ? { scope: "user" as const } : {}),
        ...(rule_kind === "principle" ? { kind: "principle" as const } : {}),
        ...(tradeoff ? { tradeoff } : {}),
      },
    }, { authoredBy: credentialKeyOf(row.authored_by), skipRecorrection: true, ...(userScope ? { userScopeOnly: true } : {}) });
  } catch (err) {
    // The write may or may not have happened: say which, never a bare failure.
    const a = added();
    const detail = err instanceof Error ? err.message : String(err);
    return a.grew
      ? { ok: true, rule, ...(a.id ? { correction_id: a.id } : {}), reason: `activated, but the confirmation did not finish cleanly: ${detail}` }
      : { ok: false, rule, reason: `confirmation failed before the correction was written: ${detail}` };
  }
  if (res.correction_gate_rejected) return { ok: false, rule, reason: res.correction_gate_rejected };
  const a = added();
  const where = a.grew ? (a.id ? { correction_id: a.id } : {}) : { merged: true };
  if (res.correction_pending?.status !== "promoted") {
    // The active write succeeded (no gate rejection) but the staged row could not be retired.
    return { ok: true, rule, ...where, reason: `activated; the staged row was not removed (${res.correction_pending?.reason ?? res.correction_pending?.status ?? "unknown"})` };
  }
  return { ok: true, rule, ...where };
}

/** What only trusted code (never a tool call) can say about a check(). */
export interface CheckOrigin {
  /** Credential id ("token:<id>") of the agent that proposed the staged correction being activated (confirmPendingCorrection). */
  authoredBy?: string;
  /**
   * v3.6 — confirmPendingCorrection activating a USER-scope proposal. No project is resolved (there is
   * none), only the human_correction is processed (it must carry scope "user"), and check() returns right
   * after it: no alignment log, telemetry, palace, prediction or action matching is attributed to any
   * project for the confirmation. Unreachable from a tool call: tools never pass an origin.
   */
  userScopeOnly?: boolean;
  /**
   * v3.6 Wave 5 (E3) — set by confirmPendingCorrection: the owner's approval of a staged proposal is not a
   * second re-correction (the proposal already recorded it when it was staged). Trusted code only.
   */
  skipRecorrection?: boolean;
}

/**
 * v3.6 — human_correction.scope gate. undefined / "project" keep the pre-3.6 behaviour; "user" is allowed only
 * when the store has the user scope enabled; anything else is refused. A refusal stores nothing.
 */
function scopeRefusal(scope: unknown): { reason: string; agent_instruction: string } | undefined {
  if (scope === undefined || scope === "project") return undefined;
  if (scope === "user") {
    if (userScopeEnabled()) return undefined;
    return {
      reason: "scope: the user scope is not enabled on this store",
      agent_instruction:
        "The user scope (rules that apply to every project) is not enabled on this store, so nothing was stored. " +
        "To record the rule for this project only, call check() again without scope (or with scope \"project\"). " +
        "The store owner can enable user rules locally with AGENT_RECALL_USER_RULES=1.",
    };
  }
  const shown = typeof scope === "string" ? JSON.stringify(scope.slice(0, 40)) : typeof scope;
  return {
    reason: `scope: must be "user" or "project" (got ${shown})`,
    agent_instruction:
      "human_correction.scope must be \"user\" (a rule for every project of this memory) or \"project\" " +
      "(the default: this project only). Call check() again with one of those, or without scope. Nothing was stored.",
  };
}

export async function check(input: CheckInput, origin: CheckOrigin = {}): Promise<CheckResult> {
  const hcIn = input.human_correction;
  const hcScope: unknown = hcIn && typeof hcIn === "object" ? (hcIn as { scope?: unknown }).scope : undefined;
  const userOnly = origin.userScopeOnly === true;
  if (userOnly && hcScope !== "user") {
    throw new Error('check(): userScopeOnly requires a structured human_correction with scope "user"');
  }
  // userScopeOnly never resolves a project: the sentinel is refused by resolveProject, and nothing below
  // the correction disposition runs (early return after it).
  const slug = userOnly ? USER_SCOPE_PROJECT : await resolveProject(input.project);
  // v3.6: where the correction itself is staged / written / resolved. Everything else keeps `slug`.
  const userScope = hcScope === "user";
  const target = userScope ? USER_SCOPE_PROJECT : slug;
  const refusedScope = hcIn && typeof hcIn === "object" ? scopeRefusal(hcScope) : undefined;

  // Set when the correction quality gate rejects a human_correction (surfaced
  // in the result so the rejection is never silent).
  let gateRejection: string | undefined;
  // Fix #2 — staging/promotion outcome for the caller (see CheckResult doc).
  let correctionPending: CheckResult["correction_pending"];
  // Fix #2 — set ONLY by the validated structured form; feeds the alignment
  // record's `corrections` field below (the string form no longer does).
  let activatedRule: string | undefined;
  // v3.6 E3 — surfaced rules this correction re-states (recorded as owner re-corrections).
  let recorrected: string[] = [];
  const noteRecorrection = async (rule: string, targets?: ReturnType<typeof findRecorrectionTargets>): Promise<void> => {
    if (origin.skipRecorrection) return;
    const hits = targets ?? findRecorrectionTargets(target, rule);
    if (hits.length === 0) return;
    const r = await recordOwnerRecorrection(target, hits, { source: "check human_correction", session_id: getSessionId() });
    recorrected = [...new Set([...recorrected, ...r.recorded])];
  };

  // 1a. Fix #2 (dual-channel capture gate): human_correction disposition.
  const hc = input.human_correction;
  if (typeof hc === "string") {
    if (!hc.trim()) {
      // Review fix (2026-09-11, code-review LOW): a whitespace-only string is
      // content-free — report it instead of silently no-op'ing (the pre-fix
      // gate would have rejected it as "too short").
      correctionPending = { status: "rejected_junk", reason: "empty human_correction — nothing to capture" };
    } else {
      // Legacy STRING form → STAGED to corrections/_pending/, never active.
      const stageRes = await stagePendingCorrection(slug, {
        kind: "correction",
        channel: SOURCE_CHANNEL_TABLE[input.correction_source ?? ""] ?? "check_string",
        text: hc,
        reason: "string-form human_correction — awaiting structured confirmation via check()",
        // Provenance carries the raw source when supplied (a source value
        // missing from SOURCE_CHANNEL_TABLE is preserved here, not discarded).
        source: input.correction_source ?? getSessionId(),
      });
      if (stageRes.staged) {
        correctionPending = {
          id: stageRes.id,
          status: "staged",
          agent_instruction: agentCorrectionsStaged()
            ? `human_correction was STAGED for the owner, not activated. On this server only the owner can confirm a ` +
              `correction. To give them a complete proposal, call check() again with human_correction as an OBJECT: ` +
              `{rule: "<ONE imperative sentence>", why: "<concrete evidence>", applies_when: ["<context>", ...], ` +
              `pending_id: "${stageRes.id}"}; it stays staged. To discard it: {pending_id: "${stageRes.id}", resolution: "reject"}.`
            : `human_correction was STAGED for review, not activated. To activate it, re-call check() with ` +
              `human_correction as an OBJECT: {rule: "<ONE imperative sentence>", why: "<concrete evidence>", ` +
              `applies_when: ["<context>", ...], pending_id: "${stageRes.id}"}. ` +
              `To discard it: {pending_id: "${stageRes.id}", resolution: "reject"}.`,
        };
      } else if (stageRes.rejected) {
        correctionPending = { status: "rejected_junk", reason: stageRes.reason };
      } else {
        // Review fix (2026-09-11, code-review LOW): an I/O staging failure is
        // NOT junk — label it honestly (it is still audit-logged best-effort
        // by stagePendingCorrection itself).
        correctionPending = { status: "staging_failed", reason: stageRes.reason };
      }
    }
  } else if (hc && typeof hc === "object" && refusedScope) {
    // v3.6: an invalid scope, or "user" on a store without the user scope — nothing is staged or written.
    gateRejection = refusedScope.reason;
    correctionPending = { status: "invalid_structured", ...refusedScope };
  } else if (hc && typeof hc === "object") {
    if (hc.resolution === "reject") {
      if (!hc.pending_id) {
        correctionPending = { status: "not_found", reason: "resolution:'reject' requires a pending_id" };
      } else {
        const res = await resolvePendingCorrection(target, hc.pending_id, "reject", {
          reason: hc.why,
          // Owner gate: an agent may discard a partial capture, never a proposal awaiting the owner.
          ...(agentCorrectionsStaged() ? { refuse: refuseUnlessPartialCapture } : {}),
        });
        correctionPending = res.success
          ? { id: hc.pending_id, status: "review_rejected" }
          : { id: hc.pending_id, status: "not_found", reason: res.error };
      }
    } else {
      // Owner gate: in an agent channel the proposal is cleaned BEFORE validation,
      // so what is validated, staged, shown to the owner and activated is one text.
      const gated = agentCorrectionsStaged();
      const proposed = gated
        ? {
            ...hc,
            rule: typeof hc.rule === "string" ? cleanProposalText(hc.rule) : hc.rule,
            why: typeof hc.why === "string" ? cleanProposalText(hc.why) : hc.why,
            ...(typeof hc.tradeoff === "string" ? { tradeoff: cleanProposalText(hc.tradeoff) } : {}),
            applies_when: Array.isArray(hc.applies_when) ? hc.applies_when.map((t) => cleanProposalText(String(t))).filter(Boolean) : hc.applies_when,
          }
        : hc;
      const cleanTradeoff = typeof proposed.tradeoff === "string" && proposed.tradeoff.trim()
        ? (gated ? proposed.tradeoff.trim() : proposed.tradeoff.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim())
        : undefined;
      const validation = validateStructuredCorrection(proposed);
      const principleBanErr = validation.ok && proposed.kind === "principle" && PRINCIPLE_BAN_RE.test(proposed.rule ?? "")
        ? "principle cannot use hard-ban phrasing (record bans as kind:'correction' so they stay in HARD RULES)"
        : "";
      const tradeoffTooLong = !gated && validation.ok && cleanTradeoff && cleanTradeoff.length > PROPOSAL_TRADEOFF_MAX
        ? `tradeoff: longer than ${PROPOSAL_TRADEOFF_MAX} characters`
        : "";
      const tooLong = gated && validation.ok
        ? overCaps(proposed.rule ?? "", proposed.why ?? "", proposed.applies_when ?? [], cleanTradeoff)
        : "";
      // Local channel: the rule is stored whole, so an over-long one is refused, never cut.
      const ruleTooLong = !gated && validation.ok && (proposed.rule ?? "").trim().length > RULE_STORE_MAX
        ? `rule: longer than ${RULE_STORE_MAX} characters`
        : "";
      if (principleBanErr) {
        gateRejection = principleBanErr;
        correctionPending = {
          status: "invalid_structured",
          reason: principleBanErr,
          agent_instruction:
            "Hard bans ('Never...', 'Do not...', 'Must not...') belong in HARD RULES as kind:'correction'. " +
            "Re-call check() with kind:'correction' (or omit kind), or rewrite the principle as a durable trade-off.",
        };
      } else if (tradeoffTooLong) {
        gateRejection = tradeoffTooLong;
        correctionPending = {
          status: "invalid_structured",
          reason: tradeoffTooLong,
          agent_instruction: `Shorten tradeoff to at most ${PROPOSAL_TRADEOFF_MAX} characters and call check() again. Nothing was stored.`,
        };
      } else if (ruleTooLong) {
        gateRejection = ruleTooLong;
        correctionPending = {
          status: "invalid_structured",
          reason: ruleTooLong,
          agent_instruction:
            `The rule is longer than ${RULE_STORE_MAX} characters. Split it into separate rules of at most ${RULE_STORE_MAX} ` +
            `characters, one behavior each, and call check() once per rule. Nothing was stored.`,
        };
      } else if (tooLong) {
        // Not staged: the owner must be able to read all of what they approve.
        gateRejection = tooLong;
        correctionPending = {
          status: "invalid_structured",
          reason: tooLong,
          agent_instruction: `Shorten it and call check() again: rule at most ${PROPOSAL_RULE_MAX} characters, why at most ${PROPOSAL_WHY_MAX}, applies_when at most ${PROPOSAL_WHEN_MAX_ITEMS} entries of at most ${PROPOSAL_WHEN_ITEM_MAX} characters. Nothing was staged.`,
        };
      } else if (!validation.ok) {
        // Incomplete structured form: rejected with a restructure instruction,
        // and STAGED (never silently dropped).
        const reason = validation.failures.map((f) => `${f.field}: ${f.reason}`).join("; ");
        gateRejection = reason;
        const stageRes = await stagePendingCorrection(target, {
          kind: "correction",
          ...(hc.kind === "principle" ? { rule_kind: "principle" as const } : {}),
          ...(typeof hc.tradeoff === "string" && hc.tradeoff.trim() ? { tradeoff: hc.tradeoff.trim() } : {}),
          channel: "check_structured_incomplete",
          text: [hc.rule?.trim(), hc.why?.trim()].filter(Boolean).join("\n\nWhy: ") || "(empty structured correction)",
          rule: hc.rule,
          applies_when: hc.applies_when,
          reason,
          source: getSessionId(),
        });
        correctionPending = {
          ...(stageRes.id ? { id: stageRes.id } : {}),
          status: "invalid_structured",
          reason,
          agent_instruction: validation.agent_instruction,
        };
      } else if (agentCorrectionsStaged()) {
        // Owner gate: in an agent channel a COMPLETE structured correction is a
        // proposal. It is staged with everything the owner needs (rule, why,
        // applies_when) and only confirmPendingCorrection() can activate it.
        const rule = proposed.rule!;
        const stageRes = await stagePendingCorrection(target, {
          kind: "correction",
          ...(hc.kind === "principle" ? { rule_kind: "principle" as const } : {}),
          ...(cleanTradeoff ? { tradeoff: cleanTradeoff } : {}),
          channel: "check_structured_unconfirmed",
          text: `${rule}${WHY_SEPARATOR}${proposed.why!}`,
          // The whole rule (already capped at PROPOSAL_RULE_MAX): what the owner reads is what activates.
          rule,
          keepWholeRule: true,
          applies_when: proposed.applies_when,
          // Principles are always P1 trade-off guides, never P0 hard rules.
          severity: hc.kind === "principle" ? "p1" : detectSeverity(rule),
          reason: "structured correction from an agent channel — awaiting the owner's confirmation",
          source: getSessionId(),
          authoredBy: requestCredential(),
        });
        if (stageRes.staged) {
          // E3: a NEW proposal restating a surfaced rule is a human re-correction (a merged re-submission is not new).
          if (!stageRes.merged) await noteRecorrection(rule);
          // A pending_id names the earlier PARTIAL capture this completes. Staging
          // already retired same-rule partials; this covers a reworded rule. A
          // proposal awaiting the owner is never retired from here.
          if (hc.pending_id && hc.pending_id !== stageRes.id) {
            await resolvePendingCorrection(target, hc.pending_id, "reject", {
              reason: `superseded by ${stageRes.id}`,
              refuse: refuseUnlessPartialCapture,
            });
          }
          correctionPending = {
            id: stageRes.id,
            status: "staged",
            agent_instruction:
              (userScope
                ? "The rule was STAGED as a USER rule for the owner's confirmation and is NOT active. Once the owner " +
                  `approves it, it applies to ALL projects of this memory, not only "${slug}". `
                : "The correction was STAGED for the owner's confirmation and is NOT active. ") +
              "On this server agents cannot " +
              "activate corrections. Tell the user it is waiting for the owner to confirm" +
              (ownerReviewUrl() ? ` in the browser at ${ownerReviewUrl()}` : "") + "; do not retry or re-submit it.",
          };
        } else if (stageRes.rejected) {
          correctionPending = { status: "rejected_junk", reason: stageRes.reason };
        } else {
          correctionPending = { status: "staging_failed", reason: stageRes.reason };
        }
      } else {
        // Validated STRUCTURED form → the active corrections ledger.
        try {
          const rule = hc.rule!.trim();
          const why = hc.why!.trim();
          const appliesWhen = hc.applies_when!;
          const corrText = `${rule}${WHY_SEPARATOR}${why}`;
          const corrDate = todayISO();
          // 3.5.4: the WHOLE rule is stored (it used to be the first sentence cut
          // to 100 characters, which dropped instructions after the cut). Length
          // is bounded by RULE_STORE_MAX above.
          // One line: a line break inside a rule could forge lines in the HARD RULES block.
          // Scrubbed here, not only in writeCorrection: the id below is cut from it.
          const corrRule = scrubForCloud(rule.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim());
          // Severity from the RULE sentence ONLY — evidence text must never
          // escalate a p1 preference into a p0 override. Shared classifier
          // (corrections.ts detectSeverity) — see the module-level note above.
          const corrKind = hc.kind === "principle" ? "principle" : "correction";
          // Principles are trade-off guides, never P0 HARD RULES.
          const severity: "p0" | "p1" = corrKind === "principle" ? "p1" : detectSeverity(rule);
          // applies_when tokens fold into tags (the existing p1 context-match
          // mechanism) alongside the auto-generated ones.
          const corrTags = Array.from(new Set([...generateTags(`${rule} ${why}`), ...appliesWhen]));
          // Id = date + the opening's [a-z0-9] slug. A rule with no Latin letters
          // (pure Chinese, say) has an empty slug, so it takes a content hash
          // instead of the bare "date--" every such rule used to share.
          // writeCorrection makes the id unique within the project.
          const slugPart = corrRule.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 30);
          const corrId = slugPart.replace(/-/g, "")
            ? `${corrDate}-${slugPart}`
            : `${corrDate}-r${crypto.createHash("sha256").update(corrRule).digest("hex").slice(0, 8)}`;
          // E3: matched BEFORE the write — on-write consolidation folds a same-identity rule into the
          // existing record, after which "was it already surfaced" can no longer be told apart.
          const recorrectionTargets = origin.skipRecorrection || corrKind === "principle" ? [] : findRecorrectionTargets(target, corrRule);
          const corrTradeoff = cleanTradeoff ? cleanTradeoff.slice(0, PROPOSAL_TRADEOFF_MAX) : undefined;
          const writeResult = await writeCorrection(target, {
            id: corrId,
            date: corrDate,
            severity,
            kind: corrKind,
            ...(corrTradeoff ? { tradeoff: corrTradeoff } : {}),
            project: target,
            rule: corrRule,
            context: corrText,
            tags: corrTags,
            applies_when: appliesWhen,
            // RD-1 (owner decision 2026-07-14): failure_class is auto-derived at
            // capture — keyword classifier over the FULL correction text (rule +
            // why for the structured form), using only the shared tokenize/
            // overlap grammar. Zero/tied hits → "other".
            failure_class: classifyFailureClass(`${rule} ${why}`),
            // C2 (2026-07-26): stamp the recording session's identity into the
            // existing `holder` field (documented as "who recorded this — defaults
            // to date/session proxy") so corrections captured via check() carry a
            // consistent session identity, same as corrections.ts's own recordOutcome
            // call sites in session-start.ts/session-end.ts.
            holder: getSessionId(),
            // Hosted: the agent credential that proposed this rule (the owner approved it); see PendingRecord.authored_by.
            ...(toCredentialRef(origin.authoredBy) ? { authored_by: toCredentialRef(origin.authoredBy) } : {}),
          });
          if (!writeResult.written) {
            // Surface the gate rejection instead of silently dropping the
            // correction — the agent must know it was NOT stored.
            gateRejection = writeResult.reason ?? "rejected by correction quality gate";
          } else {
            activatedRule = rule;
            if (recorrectionTargets.length > 0) await noteRecorrection(corrRule, recorrectionTargets);
            if (hc.pending_id) {
              const res = await resolvePendingCorrection(target, hc.pending_id, "promote", {
                correction_id: writeResult.id,
              });
              correctionPending = res.success
                ? { id: hc.pending_id, status: "promoted" }
                : { id: hc.pending_id, status: "not_found", reason: res.error };
            }
          }
        } catch (err) {
          // Review fix (2026-09-11, code-review MEDIUM): a throw on the
          // validated-structured write path must never be a SILENT loss —
          // surface it on the same never-silent field the gate uses. (The
          // string/insight paths already guarantee "lands in _pending/ or the
          // audit log"; this closes the last silent window.)
          gateRejection = `correction write failed: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
    }
  }

  // v3.6: every disposition that targeted the user scope says so.
  if (correctionPending && userScope) correctionPending = { ...correctionPending, scope: "user" };

  // v3.6: the owner's confirmation of a user-scope proposal stops here — there is no project to record
  // an alignment check, telemetry, prediction or action match against.
  if (userOnly) {
    return {
      recorded: false,
      project: USER_SCOPE_PROJECT,
      watch_for: [],
      similar_past_deltas: [],
      correction_gate_rejected: gateRejection,
      ...(correctionPending ? { correction_pending: correctionPending } : {}),
    };
  }

  // 1. Record this alignment check. Fix #2: the `corrections` field is fed
  // ONLY by the validated structured form (activatedRule) — the string form
  // stages to _pending/ and must not seed watch_for/auto-promote from here.
  //
  // DELTA SIDE-DOOR (review fix 2026-09-11, code-review HIGH-1):
  // extractWatchPatterns treats `past.delta` as a correction too
  // (helpers/alignment-patterns.ts — `if (past.delta) corrections.push(...)`),
  // and the two string-form callers this gate exists for (the CLI hook and
  // `ar correct`) pack the SAME un-reviewed correction text into `delta`.
  // Recording delta alongside a NON-activated human_correction would therefore
  // re-open the exact watch_for/auto-promote bypass the corrections-field flip
  // just closed. Class rule: an alignment record may carry corrective
  // free-text (corrections OR delta) only from the validated channel — so
  // delta is recorded when no human_correction was supplied (pure alignment
  // note) or when the structured form activated; it is suppressed whenever the
  // accompanying human_correction was merely staged/rejected.
  //
  // Owner gate: in an agent channel NOTHING is the validated channel, so delta
  // is never recorded there. Otherwise check({delta: 'Correction: "Never …"'})
  // with no human_correction at all would seed watch_for ("P0 correction —
  // follow this rule strictly") and, after three repeats, an auto-promoted
  // insight: the same always-loaded text the gate exists to stop.
  const deltaAllowed = !agentCorrectionsStaged() && (input.human_correction === undefined || activatedRule !== undefined);
  //
  // Scrubbed field by field, not only as the serialized log line, where a tab is
  // an escape sequence that hides a secret: step 4 takes lesson keywords from it.
  const record: AlignmentRecord = {
    date: todayISO(),
    goal: scrubForCloud(input.goal),
    confidence: input.confidence,
    assumptions: (input.assumptions ?? []).map((a) => scrubForCloud(a)),
    corrections: activatedRule ? [scrubForCloud(activatedRule)] : undefined,
    delta: deltaAllowed && input.delta ? scrubForCloud(input.delta) : undefined,
  };

  // fix6-locks: alignment-log.json is PER-PROJECT and appended by every
  // check() call from every live session on that project — the old unlocked
  // read→push→write span dropped concurrent sessions' records
  // (alignment-log-concurrency.test.mjs reproduced 31/40 lost on main HEAD).
  // Lock name is project-scoped, mirroring `corrections-${project}`.
  //
  // A12 CI windows-latest regression fix (2026-10-12, run 38242013300): on a
  // starved 2-vCPU runner a perfectly healthy holder sits DESCHEDULED past
  // the 5s no-progress deadline, reads as "wedged", and every spurious
  // LockContentionError took the skip branch below — 29/40 alignment records
  // permanently lost. Unlike recordOutcome's materialized counters (lossless
  // _outcomes.jsonl ledger, self-healing re-derivation) this file IS the only
  // store, so a skip here is unrecoverable data loss, not a stale cache.
  // waitForLiveHolder waits out a live holder instead of misdiagnosing it
  // (dead-reclaim and never-steal unchanged; 60s hard cap) — the same opt-in
  // recordOutcome took in corrections.ts for the identical failure shape.
  // The catch below is therefore reachable only past the 60s pathological
  // hard cap or on a crash lock whose owner record stays unreadable; it is
  // kept as a loud last resort because throwing there would lose the whole
  // check() result on top of the record.
  // A14 (2026-10-12, CI run 38255969731): run #4 lost 28/40 records AGAIN —
  // waitForLiveHolder was not enough. Root cause was one layer down: a
  // swallowed lock-RELEASE failure (NTFS: an external dir pin makes rmdir
  // fail EPERM) left a stale lock dir; every waiter then threw
  // LockContentionError (ownerless wreckage gives waitForLiveHolder nothing
  // to wait on) and this catch's old skip branch dropped each record. Two
  // structural changes close the CLASS, not the instance:
  //   1. filelock: release retries + tombstones wreckage (released: true →
  //      immediately reclaimable), so the lock self-heals in ms, not 30s.
  //   2. THIS WRITE IS AN APPEND (NDJSON, appendAlignmentRecord): even if
  //      the lock still times out, the fallback below appends WITHOUT the
  //      lock — append-vs-append is lossless by construction, and the
  //      fallback itself never compacts (A14 review FIX 2: compaction is a
  //      whole-file rewrite, gated on {locked:true}), so two fallback
  //      writers during lock wreckage are both pure appends. A record is
  //      lost only if the append itself throws (disk full/EACCES) —
  //      surfaced via alignment_log_skipped.
  // The lock (waitForLiveHolder, as A12) stays on the primary path so
  // migration/compaction stay exclusive and holds stay bounded-tiny.
  const priorLog = readLog(slug);
  let alignmentLogSkipped = false;
  try {
    await withLock(`alignment-${slug}`, () => {
      appendAlignmentRecord(slug, record, { locked: true });
    }, { waitForLiveHolder: true });
  } catch (err) {
    if (err instanceof LockContentionError) {
      console.error(
        `[agent-recall] check(): ${err.message} — appending the alignment record WITHOUT the lock (lossless fallback).`,
      );
      try {
        appendAlignmentRecord(slug, record);
      } catch (appendErr) {
        console.error(
          `[agent-recall] check(): lock-free alignment append failed too (${(appendErr as Error).message}) — this record was NOT persisted.`,
        );
        alignmentLogSkipped = true;
      }
    } else {
      throw err;
    }
  }
  const trimmed: AlignmentRecord[] = [...priorLog, record].slice(-50);

  // 2. Find similar past goals — check BOTH alignment-log AND palace alignment room
  const goalKeywords = extractKeywords(input.goal, 5);
  const similarDeltas: PastDelta[] = [];

  // 2a. From alignment-log.json
  for (const past of trimmed.slice(0, -1)) {
    if (!past.delta && !past.corrections?.length) continue;

    const pastKeywords = extractKeywords(past.goal, 5);
    const overlap = goalKeywords.filter((k) => pastKeywords.some((pk) => pk.includes(k) || k.includes(pk)));

    if (overlap.length >= 2) {
      similarDeltas.push({
        date: past.date,
        goal: past.goal.slice(0, 80),
        delta: (past.delta ?? past.corrections?.join("; ") ?? "").slice(0, 200),
      });
    }
  }

  // 2b. From palace alignment room — rich correction history agents store there.
  // Wave 3a (P0 palace-room KNOWN-GAP closure, 2026-08-30): routed through the
  // shared, trust-safe FETCH stage (readTierCandidates) instead of this
  // surface's own raw fs.readdirSync+readFileSync glob — a rescue-tagged room
  // file's parsed "Human correction"/"Delta" excerpt can no longer be echoed
  // back through similar_past_deltas. README.md/_room.json are excluded here
  // (as before) since readTierCandidates includes README.md by default and
  // _room.json is not a `.md` entry parsed by the `### DATE` pattern below.
  try {
    const rooms = listRooms(slug);
    const alignmentRoom = rooms.find((r) => r.name.toLowerCase() === "alignment" || r.slug === "alignment");
    if (alignmentRoom) {
      const candidates = readTierCandidates("palace-room", slug, { room: alignmentRoom.slug });
      for (const candidate of candidates) {
        if (candidate.file === "README.md") continue;
        const content = candidate.content;
        // Parse entries: ### DATE — CONFIDENCE blocks with Goal + Human correction
        const entryPattern = /###\s+(\d{4}-\d{2}-\d{2})[^\n]*\n([\s\S]*?)(?=###|\s*$)/g;
        let match: RegExpExecArray | null;
        while ((match = entryPattern.exec(content)) !== null) {
          const date = match[1];
          const block = match[2];
          const goalMatch = block.match(/\*\*Goal\*\*:\s*(.+)/);
          const correctionMatch = block.match(/\*\*Human correction\*\*:\s*([\s\S]+?)(?=\*\*|$)/);
          const deltaMatch = block.match(/\*\*Delta\*\*:\s*([\s\S]+?)(?=\*\*|$)/);
          if (!goalMatch) continue;

          const pastGoal = goalMatch[1].trim();
          const correction = correctionMatch?.[1].trim() ?? "";
          const delta = deltaMatch?.[1].trim() ?? correction;
          if (!delta) continue;

          const pastKeywords = extractKeywords(pastGoal, 5);
          const overlap = goalKeywords.filter((k) => pastKeywords.some((pk) => pk.includes(k) || k.includes(pk)));
          // Also check if goal keywords appear in the correction text (broader match)
          const correctionKeywords = extractKeywords(delta, 5);
          const correctionOverlap = goalKeywords.filter((k) => correctionKeywords.some((ck) => ck.includes(k) || k.includes(ck)));

          if (overlap.length >= 1 || correctionOverlap.length >= 2) {
            similarDeltas.push({
              date,
              goal: pastGoal.slice(0, 80),
              delta: delta.slice(0, 200),
            });
          }
        }
      }
    }
  } catch {
    // Palace alignment room is optional
  }

  // 3. Extract patterns using shared helper
  const watchFor = extractWatchPatterns(trimmed, 3);

  // 4. Phase 5: auto-promote strong patterns (3+) to awareness
  // Quality gate: skip patterns that are raw speech fragments, not actionable insights.
  let autoPromoted = 0;
  // Owner gate: an agent channel never promotes a watch pattern into an insight.
  for (const w of agentCorrectionsStaged() ? [] : watchFor) {
    if (w.frequency >= 3) {
      const words = w.pattern.split(/\s+/).filter((word: string) => word.length > 1);
      // Quality filters: must be ≥5 meaningful words and contain an action verb signal
      const hasActionSignal = /\b(don't|never|always|must|should|use|avoid|prefer|stop|skip|check|verify|wait|need)\b/i.test(w.pattern);
      if (words.length < 5 || !hasActionSignal) continue;
      try {
        // W4 fix (2026-08-30, root-cause of the PROJECT_INSIGHT_BUDGET
        // never-fired gap — session-start.ts's project-scoped insight slot,
        // :439-474): this call previously omitted BOTH `project` (top-level)
        // and `source_project` (per-insight) — `awarenessUpdate` derives
        // `IndexedInsight.projects` from the TOP-LEVEL `project` field only
        // (see awareness-update.ts's `addIndexedInsight` call: `projects:
        // input.project ? [input.project] : undefined`), so every insight
        // auto-promoted here got `projects: undefined` forever and could
        // never match session-start.ts's `(i.projects ?? []).includes(slug)`
        // filter. `source_project` separately stamps `Insight.source_project`
        // in awareness.md's topInsights (palace/awareness.ts's `addInsight`,
        // defaults to "_global" when omitted) — a different store, same
        // missing-attribution bug. Matches the exact pattern already used at
        // session-end.ts:650/653 and smart-remember.ts:226/229 (both pass
        // `project: slug` top-level AND `source_project: slug` per-insight)
        // — not an invented convention. `slug` is already resolved above
        // (line 128). Additive/non-regressing: worst case is correctly
        // attributing an insight that was previously mis-filed global.
        await awarenessUpdate({
          insights: [{
            title: `Human preference: ${w.pattern.slice(0, 60)}`,
            evidence: `Detected from ${w.frequency} corrections in alignment log`,
            applies_when: w.pattern.split(/[\s\-:()]+/).filter((word: string) => word.length > 3).slice(0, 5),
            source: `check auto-promote ${todayISO()}`,
            source_project: slug,
            severity: "important",
          }],
          project: slug,
        });
        autoPromoted++;
      } catch {
        // Best effort
      }
    }
  }

  // 5. Decision trail: persist when outcome is closed. ID only generated when writing.
  let decisionId: string | undefined;
  let decisionTrailSaved = false;
  let calibrationNote: string | undefined;

  if (input.outcome !== undefined) {
    decisionId = input.decision_id ?? `decision-${Date.now()}`;
    try {
      const decisionContent = [
        `# Decision: ${input.goal}`,
        ``,
        `## Summary`,
        `- Prior: ${input.prior ?? "not set"}`,
        `- Posterior: ${input.posterior ?? "not set"}`,
        `- Outcome: ${input.outcome}`,
        `- Date: ${todayISO()}`,
        `- Confidence: ${input.confidence}`,
        ``,
        input.evidence?.length ? `## Evidence chain` : "",
        ...(input.evidence ?? []).map(
          (e, i) =>
            `${i + 1}. [${e.direction}] ${e.factor}${e.weight !== undefined ? ` (weight: ${e.weight})` : ""}`
        ),
        ``,
        input.assumptions?.length ? `## Assumptions` : "",
        ...(input.assumptions ?? []).map((a) => `- ${a}`),
        input.delta ? `\n## Correction\n${input.delta}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      const topicSlug = generateSlug(input.goal, { room: "decisions" }).slug;
      await palaceWrite({
        room: "decisions",
        topic: topicSlug,
        content: decisionContent,
        project: slug,
      });
      decisionTrailSaved = true;

      // Simple calibration hint: flag when prior is high but outcome is rejected
      if (
        input.prior !== undefined &&
        input.prior >= 0.7 &&
        input.outcome === "rejected"
      ) {
        calibrationNote = `Prior was ${input.prior} but outcome was rejected — consider revisiting confidence calibration for similar goals.`;
      } else if (
        input.prior !== undefined &&
        input.prior <= 0.3 &&
        input.outcome === "confirmed"
      ) {
        calibrationNote = `Prior was ${input.prior} but outcome was confirmed — you may be underestimating confidence on similar goals.`;
      }
    } catch {
      // Best effort — never block the check flow
    }
  }

  // 6. Wave 5: forward anticipation — predict whether this goal is likely to be
  // corrected, based on the corrections-derived Blind-Spots profile. Pushed as
  // an early prior. Best-effort: prediction must never break the check flow.
  let prediction: PredictCorrectionResult | undefined;
  try {
    prediction = await predictCorrection({ plan: input.goal, project: slug });
  } catch {
    prediction = undefined;
  }
  // Over-confidence guard: a high-likelihood prediction against a high-confidence
  // self-assessment is exactly the mismatch worth flagging before acting.
  if (prediction && prediction.likelihood === "high" && input.confidence === "high") {
    const guardLine =
      "OVER-CONFIDENCE GUARD: a prior correction predicts this plan is likely to be corrected — reconcile first.";
    calibrationNote = calibrationNote ? `${calibrationNote} ${guardLine}` : guardLine;
  }

  // 7. C3 (TOW2-329) — fold check_action's pre-action matcher into the default
  // surface. Only runs when the caller supplied `action_description`; reuses
  // `checkAction` verbatim (same matching_rules/corrections/insights + verdict
  // semantics, incl. `blocked` for an authoritative P0 match) so the standalone
  // check_action tool's capability is reachable through the default 5 tools
  // without duplicating its matching logic. Best-effort: must never break the
  // check flow.
  let actionCheck: CheckActionResult | undefined;
  const actionDescription = input.action_description?.trim();
  if (actionDescription) {
    try {
      actionCheck = await checkAction({ action_description: actionDescription, project: slug });
    } catch {
      actionCheck = undefined;
    }
  }

  // C2 — lifecycle telemetry: counters only, never transcript content.
  // check() has no idempotency-suppression concept (task scope is limited to
  // session_start/session_end), so dup is always false here.
  recordLifecycleEvent("check", getSessionId(), slug, false);

  return {
    recorded: true,
    project: slug,
    watch_for: watchFor,
    similar_past_deltas: similarDeltas.slice(0, 3),
    auto_promoted: autoPromoted > 0 ? autoPromoted : undefined,
    decision_id: decisionId,
    decision_trail_saved: decisionTrailSaved || undefined,
    calibration_note: calibrationNote,
    correction_gate_rejected: gateRejection,
    ...(alignmentLogSkipped ? { alignment_log_skipped: true as const } : {}),
    ...(correctionPending ? { correction_pending: correctionPending } : {}),
    ...(prediction ? { prediction } : {}),
    ...(actionCheck ? { action_check: actionCheck } : {}),
  };
}
