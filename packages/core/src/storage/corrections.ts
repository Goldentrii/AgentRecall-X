/**
 * Corrections store — behavioral rules that persist forever, never roll up.
 * Separate from journal (ephemeral) and palace (semantic). Always loaded at session start.
 *
 * Storage: ~/.agent-recall/projects/{project}/corrections/{date}-{slug}.json
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { ensureDir, renameAtomic, readTextFileTolerant } from "./fs-utils.js";
import { byteCap, sanitizeName } from "./sanitize.js";
import { journalDir, projectSubPath, isUserScopeProject } from "./paths.js";
import { withLock, LockContentionError } from "./filelock.js";
import { scrubForCloud, stringifyScrubbed } from "./content-guard.js";
import { tokenizeWords, HAN_RUN_RE } from "../helpers/tokenize.js";
import { credentialKeyOf, type Confidence, type CredentialRef, type DecayClass } from "../types.js";
import {
  OWNER_RECORRECTION_PREFIX as OWNER_RECORRECTION_PREFIX_LOCAL,
  CRAFT_DISPATCH_PREFIX as CRAFT_DISPATCH_PREFIX_LOCAL,
  CRAFT_SELF_REPORT_PREFIX as CRAFT_SELF_REPORT_PREFIX_LOCAL,
  CRAFT_INDEPENDENT_VERIFIER_PREFIX as CRAFT_INDEPENDENT_VERIFIER_PREFIX_LOCAL,
} from "./heed-tiers.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * RD-1 (2026-07-13 workpacket §1, owner decisions 2026-07-14) — behavioral
 * failure-class taxonomy for the cross-project recurrence join.
 *
 * Owner decisions (2026-07-14):
 *  - 9 values: the workpacket's 7 + `naming_violation`, which was the
 *    highest-phantom class in the 2026-07-14 taxonomy validation.
 *  - `failure_class` is AUTO-DERIVED AT CAPTURE (check.ts) via the keyword
 *    classifier in tools-logic/check-action.ts (tokenize/overlap grammar only —
 *    no new deps, no embeddings; the embedding-declined ruling stands).
 *  - Old records without the field are treated as `other` at READ time. The
 *    field is deliberately NOT defaulted in applyCorrectionDefaults — a default
 *    there would be persisted to disk by recordOutcome's read-modify-write and
 *    silently rewrite old files, which the owner ruled out.
 */
export type FailureClass =
  | "wrong_ref"
  | "naming_violation"
  | "skipped_verify"
  | "scope_violation"
  | "model_dispatch"
  | "framing_error"
  | "confidential_leak"
  | "publish_gate"
  | "other";

/**
 * Evolution p4 (2026-09-17) — the soft-constraint ladder `ar corrections
 * retier` computes via `tierOf()` (tools-logic/retier.ts):
 *   "gate"  — hard-enforced, non-negotiable (subset of p0)
 *   "nudge" — surfaced but advisory
 *   "watch" — background-only, lowest priority
 * Declared HERE (storage layer) rather than in retier.ts because the field
 * it types (`CorrectionRecord.tier` below) lives here — retier.ts (tools-
 * logic) imports this type FROM corrections.ts, never the reverse, matching
 * this file's existing "low-level storage layer never imports the
 * tools-logic stack" discipline (see betaPosterior's doc comment below).
 */
export type CorrectionTier = "gate" | "nudge" | "watch";

export interface CorrectionRecord {
  id: string;       // date-slug
  date: string;     // YYYY-MM-DD
  severity: "p0" | "p1";  // p0 = always load, p1 = load if context matches
  project: string;
  rule: string;     // The rule in one sentence
  context: string;  // Full correction text
  tags: string[];
  holder?: string;  // Who recorded this — defaults to date/session proxy
  /** Hosted server: the credential (an opaque id, never a token) of the agent that proposed this rule; set when the owner approved it. Absent on older rules. */
  authored_by?: CredentialRef;
  kind?: "correction" | "insight" | "hunch" | "fact" | "principle";
  /**
   * Optional durable decision trade-off for `kind: "principle"` records
   * (e.g. "prefer mechanical checks over prose rules when enforcing invariants").
   * Scrubbed on write and on export; omitted when unset.
   */
  tradeoff?: string;
  weight?: number;  // Confidence 0-1, defaults from severity
  active?: boolean; // false = archived/superseded
  /**
   * Outcome KPIs — closes the learning loop.
   * V9 (research vantage 9, 2026-05-30): the only KPI that matters is
   * "does the same bug recur after this correction was retrieved?"
   */
  retrieved_count?: number;   // How many times this was surfaced via check/recall
  heeded_count?: number;      // How many times the agent's next action honored it
  recurrence_count?: number;  // How many times the same bug recurred AFTER retrieval
  /**
   * Number of ADJUDICATED overrides recorded against a `kind: "principle"`
   * record. Strictly separate from `recurrence_count` / `heeded_count` so
   * principle trade-off overrides never pollute `heed_rate` or `precision`.
   */
  overridden_count?: number;
  /**
   * Heed-rate credit model, Option A (2026-08-29 design decision, see
   * reports/2026-08-29-heed-design.md). A SEPARATE, weaker-evidence counter —
   * fires at session-end when the correction's topic demonstrably came up in
   * the session (topical overlap) AND no recurrence marker fired, but there
   * was no authoritative check/check-action trigger evidence either. Kept
   * STRICTLY SEPARATE from `heeded_count`/`recurrence_count`: the north-star
   * `heed_rate = heeded/(heeded+recurred)` formula must never read this
   * field. Never blended into `precision` or `proof_confidence`.
   */
  not_violated_count?: number;
  precision?: number;         // heeded / retrieved (cached, recomputed on outcome)
  last_retrieved?: string;    // ISO timestamp
  last_outcome?: string;      // ISO timestamp of most recent heeded/recurrence event
  /** Set when retractCorrection() soft-deletes this record. */
  retracted_at?: string;      // ISO timestamp of retraction
  retract_reason?: string;    // Free-text reason (e.g. "triage-2026-06-12: capture noise")
  /**
   * Wave 5 — corrections-prediction (north-star).
   *
   * `authoritative`: a human correction is GROUND TRUTH that can OVERRIDE the
   * model (check_action `verdict:'blocked'`). Defaults true for `kind:'correction'`
   * via applyCorrectionDefaults; explicit `authoritative:false` opts a record out
   * of the override gate. Insights/hunches/facts default to NOT authoritative.
   *
   * predict_* counters track the predict-the-correction loop. They are kept
   * STRICTLY SEPARATE from `precision` (= heeded/retrieved) — `predict_precision`
   * = predict_hits / predicted_count and must never mutate the heeded metric.
   */
  authoritative?: boolean;
  predicted_count?: number;   // How many times predictCorrection fired this risk
  predict_hits?: number;      // How many predictions later turned into a real recurrence/heeded
  predict_precision?: number; // min(1, predict_hits / predicted_count)
  last_predicted?: string;    // ISO timestamp of most recent prediction
  /**
   * Consolidation & lifecycle (2026-06-29). Borrowed from Hindsight's REAL
   * mechanisms — proof-count evidence grounding, refine-not-overwrite
   * consolidation, contradiction→supersession, staleness — implemented
   * AR-native (local, file-backed, no LLM on the storage path). Every field is
   * optional and defaulted in applyCorrectionDefaults so pre-existing JSON
   * (which has none of them) normalizes on read with no migration.
   */
  proof_count?: number;       // Distinct times this rule was independently observed (on-write consolidation). Default 1.
  proof_confidence?: number;  // Evidence-grounded score = betaUtility(heeded, recurrence). Default = weight. NOT named `confidence` — collides with the export's documented confidence_basis:"authority-weight".
  superseded_by?: string;     // id of the correction that replaced this one. Record stays on disk for audit; active:false hides it from surfacing.
  merged_from?: string[];     // ids folded into this record by on-write consolidation (audit trail).
  stale?: boolean;            // computeTrend flagged this rule untouched >30d. Informational — corrections are decay-protected.
  /**
   * RD-1 — behavioral failure class (see FailureClass above). ADDITIVE +
   * OPTIONAL: no capture-schema break. Stamped at capture time by check.ts;
   * absent on pre-RD-1 records, which readers treat as "other" (never rewritten).
   */
  failure_class?: FailureClass;
  /**
   * v4 W1 (2026-07-02 field-design-options.md §A.1) — assertion-time belief
   * confidence, REUSING the discrete `Confidence` scale (types.ts) — no
   * parallel float. ADDITIVE + OPTIONAL: absent on pre-v4 records, which
   * `applyCorrectionDefaults` derives from `weight`/`severity` at read time
   * (never persisted back to disk until the next write of that record).
   *
   * DISTINCT from `proof_confidence` (evidence-grounded Beta posterior over
   * heeded/recurrence) and from `weight` (static authority prior) — this is
   * assertion-time metadata about how sure the SOURCE was, not a
   * recency-adjusted outcome signal. Per the proposal's decision matrix
   * (§E, "rankCorrections() confidence feed" — Option B), this field is
   * ANNOTATION ONLY and must never feed `rankCorrections()`'s scoring formula.
   */
  confidence?: Confidence;
  /**
   * v4 W1 (2026-07-02 field-design-options.md §A.1/§A.5) — escape hatch for
   * the computed `decay_class` (see `decayClassOf` below). Corrections carry
   * no `MemoryCategory`, so the per-class default is always "slow" (§A.1);
   * this override exists only for the rare correction whose truth genuinely
   * decays faster/slower than that default (the proposal's worked example:
   * a location fact mistakenly filed as a correction would want "volatile").
   * ADDITIVE + OPTIONAL. NEVER read by `decayClassOf` as anything but an
   * override — `decay_class` itself is never a stored/defaulted field.
   */
  decay_class_override?: DecayClass;
  /**
   * v4 W1 (2026-07-02 field-design-options.md §A.1) — provenance of the
   * assertion. ADDITIVE + OPTIONAL: absent on pre-v4 records, which
   * `applyCorrectionDefaults` defaults to `{ source: holder ?? "unknown",
   * mode: "told" }` at read time (corrections are always user-initiated —
   * "told" is the safe default per the proposal).
   */
  provenance?: CorrectionProvenance;
  /**
   * Fix #2 (dual-channel capture gate, 2026-09-11) — the structured
   * human_correction form's `applies_when` context keywords, persisted for
   * fidelity. ADDITIVE + OPTIONAL: absent on every pre-fix record and on
   * records captured through non-structured paths; never defaulted at read
   * time. The same tokens are ALSO folded into `tags` at capture (tags are
   * the existing p1 context-match mechanism) — this field preserves the
   * caller's original, unmixed list.
   */
  applies_when?: string[];
  /**
   * Evolution p4 (2026-09-17, soft-constraint ladder) — the LAST-PERSISTED
   * output of `tierOf(record, asOfDay)` (tools-logic/retier.ts), written
   * ONLY by `ar corrections retier --write` via `setCorrectionTier()`
   * below. ADDITIVE + OPTIONAL: absent on every pre-p4 record and on any
   * record `ar corrections retier` has never touched.
   *
   * READ-CONTRACT (the CHALLENGE this field's design had to resolve): this
   * is a WRITE-TIME CACHE, not truth. `heeded_count`/`recurrence_count`/
   * `not_violated_count`/`last_retrieved` all keep accruing between retier
   * runs, so `tierOf(record, today)` can legitimately disagree with this
   * field the moment ANY outcome lands after the last `--write`. Consumers
   * that need a CURRENT tier (e.g. a future session_start gating decision)
   * MUST call `tierOf()` fresh — this field exists so `ar corrections
   * retier --dry-run` can show "current [stored] vs computed" drift and so
   * `--write` has something idempotent to compare against (a second
   * `--write` with unchanged inputs writes nothing — see retier.ts). The
   * session_start render tag (evolution p4 goal 3) ALSO recomputes fresh
   * rather than reading this field, for the same reason. Never treat
   * absence as "watch" by convention — absence means "never retiered",
   * which is a different fact than "computed watch".
   */
  tier?: CorrectionTier;
  /**
   * v3.6 Wave 2 — "user" on a rule stored in the user scope (`<root>/user/corrections/`), which applies in
   * every project. ADDITIVE + OPTIONAL: absent means project scope (every record before v3.6). Stamped by
   * writeCorrection itself whenever it writes to the user-scope sentinel, so no caller can forget it.
   */
  scope?: "user";
}

/**
 * v4 W1 (2026-07-02 field-design-options.md §A.1) — provenance of a
 * correction assertion: where it came from and whether the agent inferred it
 * ("observed") or the user stated it directly ("told").
 */
export interface CorrectionProvenance {
  source: string;              // session id, tool name, or "unknown"
  mode: "observed" | "told";   // agent inferred vs. user stated
}

/**
 * One discarded correction-candidate, appended to corrections/_rejected.jsonl
 * when the capture gate rejects the text. This is the survivorship-bias probe:
 * the soft corrections the palace never sees ("that's not what I meant",
 * "closer but the spacing is off") become VISIBLE here instead of vanishing.
 *
 * Written best-effort only — see logRejectedCorrection. A rejection log can
 * NEVER throw into the capture path.
 */
export interface RejectedCorrectionRecord {
  ts: string;            // ISO timestamp of the rejection
  project: string;       // project slug (raw, as passed to writeCorrection)
  rule: string;          // the FULL rejected rule text (what the gate classified on)
  reason: string;        // gate.reason — which gate fired
  gate_version: string;  // GATE_VERSION at time of rejection
}

export interface CorrectionOutcome {
  correction_id: string;
  project: string;
  /**
   * "retrieved" = surfaced via check/recall. "heeded" = agent's action honored
   * the warning. "recurred" = same bug happened again.
   * Wave 5 — "predicted" = predictCorrection fired this risk before the user
   * corrected; "predict_hit" = that prediction later became a real recurrence.
   *
   * C3 (2026-07-03) — evidence-grounded verdict kinds:
   * "triggered"     = correction was consulted via check/check-action (authoritative
   *                   trigger signal; sets up heeded/recurred classification at session-end)
   * "not_triggered" = correction was NOT relevant this session (positive evidence of absence)
   * "unknown"       = no positive evidence for any verdict (NEW DEFAULT — replaces
   *                   the pre-C3 default-heeded bias; see docs/proposals/c3-heed-instrumentation-design.md)
   *
   * Heed-rate credit model Option A (2026-08-29, see reports/2026-08-29-heed-design.md):
   * "not_violated"  = the correction's topic demonstrably came up this session
   *                   (topical overlap — the SAME `hasTopicalOverlap` check
   *                   already computed for the heeded/recurred/unknown split)
   *                   AND no recurrence marker fired, but there was no
   *                   authoritative trigger evidence either. A SEPARATE, weaker
   *                   signal than "heeded" — increments its OWN counter
   *                   (`not_violated_count`) and must NEVER be read by the
   *                   north-star `heed_rate = heeded/(heeded+recurred)` formula.
   *
   * Backward-compatibility: old readers that filter on the pre-C3 kind set skip
   * these new kinds without error (confirmed: rmr-report.mjs, activity-feed.ts).
   *
   * Evolution p1a (2026-09-17) — transcript-audit ledger-only verdicts:
   * "cited"   = a day's project transcripts show ≥2 unique ≥4-char rule
   *             content-words in ASSISTANT text (or the correction id
   *             literal appears) — the correction's topic was surfaced.
   * "ignored" = neither cited nor recurred — the correction was injected
   *             that day but never surfaced in the transcripts.
   * Both are LEDGER-ONLY (see recordOutcome's early-return) and are
   * single-producer-gated to evidence starting "transcript-audit:", exactly
   * like "not_triggered"'s "dream-audit:" gate above. "recurred" from this
   * same instrument reuses the EXISTING "recurred" kind (counter-mutating,
   * intended) and is NOT gated — session-end and check-action already
   * produce "recurred" from other evidence.
   */
  kind: "retrieved" | "heeded" | "recurred" | "overridden" | "predicted" | "predict_hit"
      | "triggered" | "not_triggered" | "unknown" | "not_violated"
      | "cited" | "ignored";
  /**
   * SEMANTIC timestamp (ISO) — the day the outcome belongs to. The dream-audit
   * path (C3b) deliberately backdates this to the audited day so day-bucketed
   * readers (readOutcomesOnDate, listUnknownVerdicts, 1/day dedup) classify the
   * verdict onto the session it describes.
   */
  at: string;
  /** Free-text evidence — what made you decide. */
  evidence?: string;
  /**
   * FORENSIC timestamp (ISO, C3b) — wall-clock time the event was physically
   * appended. Set unconditionally by recordOutcome() on every call, never
   * backdated. `at` (semantic) and `recorded_at` (forensic) diverge exactly
   * when an event was recorded after the fact (e.g. the nightly dream audit).
   * Optional for backward-compat: pre-C3b jsonl lines lack it; old readers
   * ignore unknown fields.
   */
  recorded_at?: string;
  /**
   * C2 (2026-07-26) — process-scoped session identity (getSessionId()) of the
   * caller that recorded this event. ADDITIVE + OPTIONAL: purely a stamping
   * field for cross-referencing outcomes against telemetry/lifecycle.jsonl;
   * recordOutcome does not read or branch on it. Absent on pre-C2 lines.
   */
  session_id?: string;
}

export interface CorrectionKPI {
  project: string;
  total: number;
  active: number;
  retrieved: number;
  heeded: number;
  recurred: number;
  /** Aggregate precision = sum(heeded) / sum(retrieved). NaN if retrieved=0. */
  precision: number;
  /** Insights below 0.3 precision — archive candidates. */
  noise_candidates: Array<{ id: string; rule: string; precision: number }>;
  /** Insights above 0.8 precision with ≥3 retrievals — promote candidates. */
  high_signal: Array<{ id: string; rule: string; precision: number; retrieved: number }>;
  /** P4: active corrections untouched > STALE_DAYS — review candidates. */
  stale_candidates: Array<{ id: string; rule: string; last_seen: string }>;
  /**
   * C3 (2026-07-03) — evidence-grounded verdict coverage metrics.
   * heed_rate = heeded / (heeded + recurred) — UNCHANGED formula, now evidence-grounded.
   * verdict_coverage = (heeded + recurred + not_triggered) / retrieved_any (injected).
   *   "injected" = corrections with retrieved_count > 0 (ever retrieved).
   * triggered_count = corrections with a "triggered" event in their outcomes.
   * unknown_count = corrections with "unknown" outcome (no positive evidence).
   * not_triggered_count = corrections confirmed NOT relevant in a session.
   */
  verdict_coverage: number | null;
  triggered_count: number;
  unknown_count: number;
  not_triggered_count: number;
  /**
   * Heed-rate credit model Option A (2026-08-29) — sum of `not_violated_count`
   * across all corrections. Reported for VISIBILITY only; deliberately NOT
   * blended into `heed_rate`/`precision`/`verdict_coverage`. A human/report
   * script decides how to combine it later (see heed-design.md).
   */
  not_violated_count: number;
  /**
   * v4 W2 (2026-07-02 field-design-options.md §A.5/§E) — computed decay_class
   * breakdown across ALL corrections (same population as `total`, NOT `active`
   * — mirrors the retrieved/heeded/recurred loop above, which also aggregates
   * over `all`). ANNOTATION ONLY: purely informational, never feeds precision/
   * verdict_coverage/any other formula in this interface. Every `DecayClass`
   * key is always present (0 when no records fall in that class) so callers
   * never need an `?? 0` guard.
   */
  by_decay_class: Record<DecayClass, number>;
  /**
   * v4 W2 — effective `confidence` breakdown (post-defaults, via
   * `effectiveConfidenceOf`) across the same ALL-corrections population as
   * `by_decay_class`. Same ANNOTATION-ONLY guarantee.
   */
  by_confidence: Record<Confidence, number>;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function correctionsDir(project: string): string {
  // v2: shared sanitizer + EXISTING-DIR REUSE RULE (naming-v2 spec §2) — was a
  // local duplicate of the old char-preserving sanitizer, which was exactly
  // the call-site divergence the spec calls out: corrections/ could resolve
  // to a DIFFERENT case-folded directory than journal/palace for the same
  // project. F2 fix (independent review, 2026-07-20): now routes through
  // paths.ts's projectSubPath (was a hand-rolled path.join + inline escape
  // check that duplicated, and could drift from, paths.ts's own guard).
  return projectSubPath(project, "corrections");
}

function outcomesPath(project: string): string {
  return path.join(correctionsDir(project), "_outcomes.jsonl");
}

function rejectedPath(project: string): string {
  return path.join(correctionsDir(project), "_rejected.jsonl");
}

/**
 * Gate version stamp — bump whenever isLikelyRealCorrection's accept criteria
 * change so a rejected-log analysis can attribute discard rates to a specific
 * gate revision. Kept in lock-step with the classifier below.
 *
 * v3 (2026-06-21, Loop 8): the gate now scans the FULL correction text (and its
 * decimal-safe sentence fragments) for an actionable marker instead of only the
 * truncated first sentence. Loop 7 proved the first-sentence-slice discarded
 * genuine soft corrections whose directive lived in sentence 2. The NOISE
 * filters (system-fragment / too-short / pure-acknowledgment / doc-header) are
 * unchanged and still run FIRST so the precision floor holds.
 *
 * v4 (2026-06-22, Loop 14): split directive markers into STRONG (accept anywhere)
 * vs WEAK (accept only outside a hedged/reporting frame), closing the round-table's
 * MEDIUM false-accept where tentative filler ("I think we should use it") passed on
 * a bare weak verb. Recall-safe — no fixture correction relies on a hedged weak verb.
 */
export const GATE_VERSION = "v4-2026-06-22";

/**
 * Cap for _rejected.jsonl — keep the most-recent N rows so a survivorship-bias
 * probe can never grow the file unbounded on the hot capture path. Rotation is
 * best-effort: a failure to rotate must never throw into writeCorrection.
 */
const REJECTED_LOG_CAP = 2000;

/**
 * Auto-detect severity: p0 if uses strong negation/mandate language, else p1.
 *
 * INDEPENDENT-REVIEW FIX (2026-09-09, TOW2-326 class): this pattern was
 * English-only, so a CJK-only P0-caliber prohibition (禁止/不得/不能/不要 with
 * no English marker) would now clear the newly CJK-aware capture gate above
 * but still classify as p1 — silently losing the P0 blocking power (see
 * check.ts's own doctrine comment: P0 severity is what lets a correction
 * OVERRIDE a plan via `verdict: "blocked"`) an equivalent English phrasing
 * would get. CJK rows added, mirroring STRONG_IMPERATIVE above; kept
 * byte-identical to the duplicate `p0Patterns` copy in tools-logic/check.ts
 * (search that file for `p0Patterns`, not a line number — line references
 * drift; that copy is the primary caller, which computes severity itself
 * before calling writeCorrection — this function is the FALLBACK path for
 * callers that don't pre-supply severity).
 *
 * INDEPENDENT-REVIEW FIX (2026-09-09, round 3): 不能 scoped to 你不能 —
 * see the identical fix/reasoning on STRONG_IMPERATIVE above.
 *
 * PRE-SHIP GATE FIX (2026-09-09, C-1): 不要's benign-reassurance exclusion
 * widened from the narrow round-1 set (担心/客气/急/着急/紧张/见外) to the
 * FULL round-2 set also used by GATED_PROHIBITION_PATTERNS and
 * STRONG_IMPERATIVE (adds 慌/害怕/在意) — see CJK_REASSURANCE_COMPLETIONS'
 * own doc comment. This copy had drifted out of sync with the other three
 * sites; all four are now built from the SAME exported constant where they
 * share a package (this file + check.ts), or kept byte-identical by
 * cross-reference where they don't (correction-detector.ts, cli package).
 */
// Fix #2 (dual-channel capture gate, 2026-09-11): exported so the pending
// staging path (storage/pending.ts) stamps the SAME severity a direct capture
// would get — the S-M1 English injection twin pins "should not → p1" on the
// staged record, so staging and capture must never diverge on this classifier.
// Same internal-use-export convention as splitSentences/dropHardNoise below.
export function detectSeverity(text: string): "p0" | "p1" {
  const p0Patterns = new RegExp(
    `\\bnever\\b|\\balways\\b|\\bdon'?t\\b|\\bdo not\\b|\\bmust not\\b|\\bforbid\\b|\\bprohibit\\b|` +
      `永远不要|绝不|千万不要|总是|一直|始终|不要(?!${CJK_REASSURANCE_COMPLETIONS})|不可以|不准|你不能(?!不)|不得(?!不)|不应该|切勿|禁止`,
    "i",
  );
  return p0Patterns.test(text) ? "p0" : "p1";
}

/**
 * Leading interjection / stop-phrase strip (naming-v2 spec §3, corrections
 * row). A correction's `rule` text is frequently the raw human utterance
 * ("No, that's wrong. Never publish without approval") — the slug should
 * describe the RULE, not the acknowledgment it opens with. Repeats until no
 * further match (so "No, wait, actually never publish..." fully strips).
 */
// F4 fix (independent review, 2026-07-20): the trailing separator class was
// ASCII-only ([,.!?:;\s]), so a CJK interjection followed by full-width
// punctuation (，。！？：；、 — the normal punctuation after "你错了"/"不对" in
// real usage) never matched at all — the CJK branch of this regex was
// effectively dead code. Added the full-width punctuation marks to the
// separator class; ASCII behavior (and the "no rescue without a separator"
// property that keeps "notification..." from being stripped) is unchanged.
const INTERJECTION_PREFIX =
  /^(no|yes|ok|okay|nope|yeah|wait|stop|hmm|but|actually|你错了|不对|不是|对|好的?)[,.!?:;\s，。！？：；、]+/i;

// Exported for direct unit testing of the F4 fix (independent review,
// 2026-07-20) — the full writeCorrection() pipeline runs this text through
// the capture-quality gate first (isLikelyRealCorrection), which requires an
// actionable-signal marker; that gate is orthogonal to (and would otherwise
// obscure) the interjection-stripping behavior under test here. Not part of
// the public index.ts barrel — internal-use export, same pattern as the
// other test-only exports already in this file (splitSentences, dropHardNoise).
export function stripInterjections(text: string): string {
  let s = text;
  // Bounded by construction: each pass strips a short, fixed prefix or makes
  // no change (loop exits) — a correction rule is never long enough for this
  // to run more than a handful of iterations.
  for (;;) {
    const next = s.replace(INTERJECTION_PREFIX, "");
    if (next === s) return s;
    s = next;
  }
}

/**
 * Slugify text for use in filenames — v2 grammar (naming-v2 spec §3, §6):
 * strip leading interjections from the RULE text first, then sanitize via
 * the shared v2 sanitizer, byte-capped at 48 bytes (corrections' slug
 * budget). Falls back to sanitizing the ORIGINAL text when stripping leaves
 * nothing behind.
 */
function slugify(text: string): string {
  const stripped = stripInterjections(text).trim();
  return sanitizeName(stripped || text, 48);
}

/**
 * Find the on-disk filename for an EXISTING correction record by id, by
 * scanning and parsing every *.json file in the corrections dir.
 *
 * Rewrite paths (retractCorrection, recordOutcome, on-write consolidation)
 * MUST reuse the file the record already lives at — recomputing a filename
 * via `slugify(record.rule)` would drift the moment slugify's grammar
 * changes (as it just did, v1 → v2): a record written under the OLD
 * single-dash grammar would get rewritten to a NEW double-dash filename,
 * leaving the original untouched on disk (violates "never rename/rewrite an
 * existing file") AND creating a duplicate record with the same id (readers
 * don't dedupe by id — every *.json file is a distinct record). Returns null
 * when no matching file is found (defensive fallback only; the record was
 * just read from this same directory by every current caller).
 *
 * KNOWN LIMITATION of the null-fallback recompute at the call sites: it
 * produces the PLAIN `${date}--${slugify(rule)}.json` name and does NOT carry
 * the id-hash suffix a collision-disambiguated record was originally written
 * under (see writeCorrection's brand-new branch). Reachable only if a
 * record's backing file vanishes from disk mid-call, inside the lock —
 * defensive-only today, flagged by review 2026-07-27.
 */
function findExistingCorrectionFile(dir: string, id: string): string | null {
  if (!fs.existsSync(dir)) return null;
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return null;
  }
  for (const file of files) {
    if (!file.endsWith(".json") || file.startsWith("_")) continue;
    try {
      const raw = readTextFileTolerant(path.join(dir, file));
      const parsed = JSON.parse(raw) as { id?: string };
      if (parsed && parsed.id === id) return file;
    } catch {
      // skip malformed/unreadable — never throw from a lookup helper
    }
  }
  return null;
}

function defaultWeight(severity: "p0" | "p1"): number {
  return severity === "p0" ? 1.0 : 0.7;
}

function todayDate(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Atomic JSON write — tmp + rename, mode 0600. Prevents truncation on SIGTERM.
 * Extracted from the three identical inlined copies (writeCorrection /
 * retractCorrection / recordOutcome) so every correction writer shares one
 * durable path. Pure side-effect helper; no behavior change vs the originals.
 */
// Fix #2 (dual-channel capture gate, 2026-09-11): exported so the pending
// store (storage/pending.ts) writes through the SAME scrub-on-write choke
// point as corrections — rider R2a's "same scrub path" is a structural fact
// (one function), not a parallel implementation kept in sync by hand.
export function writeRecordAtomic(filepath: string, record: unknown): void {
  // Scrub BEFORE the local write — corrections are AgentRecall's most-injected
  // artifact (readP0Corrections is loaded into every session_start briefing,
  // handoff.md's "Binding rules" section, and check()'s/checkAction's
  // matching_corrections return value on every FUTURE call), yet this was the
  // ONLY correction write path with no scrub at all: `rule`/`context` are the
  // human_correction text verbatim from check()/alignment_check. Reused by
  // writeCorrection, retractCorrection, and recordOutcome — the single choke
  // point for every persisted correction record.
  const tmp = `${filepath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, stringifyScrubbed(record, 2), { encoding: "utf-8", mode: 0o600 });
  renameAtomic(tmp, filepath); // win32 transient-EPERM retry — see fs-utils.ts
}

/** Sort rank for the corrections index — p0 first, unknown severities last. */
function severityRank(severity: string | undefined): number {
  switch (severity) {
    case "p0": return 0;
    case "p1": return 1;
    case "p2": return 2;
    case "p3": return 3;
    default: return 4;
  }
}

/**
 * One-line, table-safe rendering of a correction's rule text (W2-1, naming-v2
 * spec §4): collapse newlines/whitespace, escape markdown table pipes, then
 * byte/char-cap at 80 chars with an ellipsis. Never throws on odd input.
 */
function ruleOneLiner(rule: string | undefined, maxLen = 80): string {
  const oneLine = (rule ?? "").replace(/\s+/g, " ").trim().replace(/\|/g, "\\|");
  if (oneLine.length <= maxLen) return oneLine || "(no rule text)";
  return oneLine.slice(0, maxLen - 1).trimEnd() + "…";
}

/**
 * W2-1 (naming-v2 spec §4) — regenerate corrections/_index.md, the
 * materialized machine fast-path over the corrections store: a severity-first
 * sorted table (`| severity | failure_class | status | date | rule |`),
 * serving "show me my worst active pattern" via one `ls`+`cat` instead of
 * reading every JSON file.
 *
 * ATOMIC (write-temp + rename) and re-derived from a FULL re-read of the
 * store's *.json files on every call — source of truth is the files, never
 * incremental in-memory state, so the index always matches disk regardless
 * of caller.
 *
 * NEVER throws: regenerating the index must never fail the write that
 * triggered it (writeCorrection / retractCorrection / recordOutcome). Any
 * error is logged as a one-line stderr message and swallowed.
 */
export function regenerateCorrectionsIndex(project: string): void {
  try {
    const dir = correctionsDir(project);
    ensureDir(dir);
    const all = readCorrections(project); // full re-read of every *.json file

    const activeCount = all.filter((r) => r.active !== false).length;
    const retractedCount = all.length - activeCount;
    const p0ActiveCount = all.filter((r) => r.severity === "p0" && r.active !== false).length;

    // severity (p0>p1>p2>p3) → status (active first) → date desc
    const rows = [...all].sort((a, b) => {
      const sevDiff = severityRank(a.severity) - severityRank(b.severity);
      if (sevDiff !== 0) return sevDiff;
      const aActive = a.active !== false ? 0 : 1;
      const bActive = b.active !== false ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;
      return (b.date ?? "").localeCompare(a.date ?? "");
    });

    const lines: string[] = [];
    lines.push("# Corrections Index — regenerated on write; do not edit");
    lines.push("");
    lines.push(`Generated: ${new Date().toISOString()}`);
    lines.push(`${activeCount} active / ${retractedCount} retracted / ${p0ActiveCount} p0-active`);
    lines.push("");
    lines.push("| severity | failure_class | status | date | rule |");
    lines.push("|---|---|---|---|---|");
    for (const r of rows) {
      const status = r.active !== false ? "active" : "retracted";
      const failureClass = r.failure_class ?? "other";
      lines.push(`| ${r.severity} | ${failureClass} | ${status} | ${r.date} | ${ruleOneLiner(r.rule)} |`);
    }

    const content = lines.join("\n") + "\n";
    const indexPath = path.join(dir, "_index.md");
    const tmp = `${indexPath}.tmp-${crypto.randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tmp, content, "utf-8");
    fs.renameSync(tmp, indexPath);
  } catch (err) {
    try {
      process.stderr.write(
        `[agent-recall] corrections index regeneration failed for "${project}": ` +
        `${err instanceof Error ? err.message : String(err)}\n`
      );
    } catch {
      /* a diagnostic write must never throw into the caller */
    }
  }
}

/**
 * Beta posterior mean E[Beta(α,β)] with α=heeded+1, β=recurrence+1 (Laplace).
 * Mirrors the canonical `betaUtility` in tools-logic/smart-recall.ts — kept INLINE
 * so the low-level storage layer never imports the recall stack. Returns (0,1):
 * neutral (no evidence) = 0.5; more heeded → higher; more recurrence → lower.
 */
function betaPosterior(heeded: number, recurrence: number): number {
  return (heeded + 1) / (heeded + recurrence + 2);
}

/** Days after which an untouched correction is considered stale (P4). */
const STALE_DAYS = 30;

/**
 * P4: a correction is stale when its most recent touch (last_retrieved, else
 * last_outcome, else its date) is older than STALE_DAYS. Pure — `nowMs` is
 * injectable for tests. INFORMATIONAL ONLY: the corrections room is decay-
 * protected, so this never archives on its own; it surfaces a review candidate.
 */
export function isStaleCorrection(rec: CorrectionRecord, nowMs: number = Date.now()): boolean {
  const touch = rec.last_retrieved ?? rec.last_outcome ?? rec.date;
  const t = new Date(touch).getTime();
  if (Number.isNaN(t)) return false;
  return nowMs - t > STALE_DAYS * 24 * 60 * 60 * 1000;
}

/**
 * v4 W1 (2026-07-02 field-design-options.md §A.1) — default `confidence` for a
 * record that predates the field, derived from the ALREADY-RESOLVED `weight`
 * (post `defaultWeight` fallback in `applyCorrectionDefaults`, so in practice
 * this always receives a defined number: p0 → weight 1.0 → "high"; p1 → weight
 * 0.7 → "medium"). The `weight` param stays optional and the `undefined` branch
 * returns the proposal's documented "medium" fallback anyway — this function
 * has no callers outside `applyCorrectionDefaults` today, but keeping it total
 * over `number | undefined` means a future caller can't silently get `NaN`-driven
 * comparisons if it is ever called before `weight` is resolved.
 */
function defaultConfidence(weight: number | undefined): Confidence {
  if (weight === undefined) return "medium";
  if (weight >= 0.8) return "high";
  if (weight >= 0.5) return "medium";
  return "low";
}

function applyCorrectionDefaults(record: CorrectionRecord, holderDefault: string): CorrectionRecord {
  const kind = record.kind ?? "correction";
  const weight = record.weight ?? defaultWeight(record.severity);
  const holder = record.holder ?? holderDefault;
  return {
    ...record,
    holder,
    kind,
    weight,
    active: record.active ?? true,
    // Wave 5: a human correction is authoritative ground truth by default.
    // Non-correction kinds (insight/hunch/fact) are advisory unless explicitly
    // marked authoritative. Honor an explicit value when present.
    authoritative: record.authoritative ?? (kind === "correction"),
    // Consolidation/lifecycle defaults (2026-06-29). Old records lack these;
    // they normalize on read with no migration. proof_confidence seeds from the
    // authority weight so it is meaningful before any outcome has accrued.
    proof_count: record.proof_count ?? 1,
    proof_confidence: record.proof_confidence ?? weight,
    stale: record.stale ?? false,
    // v4 W1 (§A.1) — assertion confidence + provenance. Both ADDITIVE +
    // OPTIONAL: old records lack them and normalize here at read time, same
    // pattern as weight/proof_count above. `decay_class_override` is
    // deliberately NOT defaulted here — it stays absent unless the caller (or
    // a prior write) set it; `decayClassOf` treats absence as "use the class
    // default", not as "static/slow/volatile: undefined".
    confidence: record.confidence ?? defaultConfidence(weight),
    provenance: record.provenance ?? { source: holder ?? "unknown", mode: "told" },
  };
}

/**
 * v4 W1 (2026-07-02 field-design-options.md §A.1/§A.5) — computed decay class
 * for a correction. PURE — never mutates, never reads/writes disk. Corrections
 * carry no `MemoryCategory`, so the class default is always `"slow"` (§A.1:
 * "behavioral rules rarely become false — corrections.ts:2: persist forever").
 * `decay_class_override` is the one escape hatch (§A.5's Option 2 recommendation:
 * computed mapping + optional per-record override) for the rare correction whose
 * truth genuinely decays faster/slower than that default.
 *
 * INVARIANT: `decay_class` is NEVER a stored/materialized field — it is
 * recomputed from `decay_class_override` (if present) on every call. Callers
 * needing it in a `SmartRecallResultItem`-shaped annotation should call this at
 * read/response time, not persist its return value.
 *
 * DEFENSIVE (v4 W2 review fix): `decay_class_override` is loaded straight off
 * disk-parsed JSON with no runtime validation — TypeScript's `DecayClass`
 * union guards the WRITE path, not a hand-edited or corrupted file. Falling
 * through to the union check below (rather than a bare `?? "slow"`) means an
 * out-of-union value on disk normalizes to the documented default instead of
 * leaking a garbage string into `getCorrectionKPIs`' `by_decay_class` tally,
 * which would otherwise mint a stray `Record` key and silently break that
 * field's "exhaustive partition, sums to `total`" invariant.
 */
export function decayClassOf(record: Pick<CorrectionRecord, "decay_class_override">): DecayClass {
  const v = record.decay_class_override;
  return v === "static" || v === "slow" || v === "volatile" ? v : "slow";
}

/**
 * v4 W2 (2026-07-02 field-design-options.md §E, "rankCorrections() confidence
 * feed — Option B") — effective `confidence` for ANNOTATION purposes, i.e. the
 * value a record would carry AFTER `applyCorrectionDefaults` resolves it, but
 * computed WITHOUT running the full defaulting pipeline (holder/kind/
 * proof_count/authoritative/provenance are irrelevant to this one field).
 *
 * In practice every caller of `rankCorrections`/`getCorrectionKPIs` already
 * receives records that went through `applyCorrectionDefaults` inside
 * `readCorrections()`, so `record.confidence` is normally already resolved —
 * this mirrors that SAME resolution rule (confidence ?? defaultConfidence(weight
 * ?? defaultWeight(severity))) as a defensive fallback for the rare caller that
 * hands in raw/unresolved records directly (e.g. unit-test fixtures), so the two
 * downstream annotation sites never disagree with `applyCorrectionDefaults` on
 * what "effective confidence" means. PURE — never mutates, never reads/writes
 * disk. Kept as ONE shared helper (class-not-instance) rather than two separate
 * inline computations in rankCorrections and getCorrectionKPIs.
 *
 * DEFENSIVE (v4 W2 review fix): same rationale as `decayClassOf` above — an
 * out-of-union `confidence` value on disk (hand-edited/corrupted JSON) falls
 * through to the computed default rather than propagating a garbage string
 * into `getCorrectionKPIs`' `by_confidence` tally.
 */
export function effectiveConfidenceOf(
  record: Pick<CorrectionRecord, "confidence" | "weight" | "severity">,
): Confidence {
  const v = record.confidence;
  if (v === "high" || v === "medium" || v === "low") return v;
  return defaultConfidence(record.weight ?? defaultWeight(record.severity));
}

/**
 * v4 W2 — the shape `rankCorrections()` returns. A `CorrectionRecord` plus two
 * ADDITIVE, ANNOTATION-ONLY fields computed at read time and never persisted:
 *   - `decay_class`  — see `decayClassOf` above.
 *   - `confidence`   — see `effectiveConfidenceOf` above; narrows the base
 *     record's optional `confidence?` to always-present here, since every
 *     ranked record has one resolved by the time it is returned.
 * Neither field is read by `rankCorrections`' scoring formula — see the
 * ASSERT_INVARIANT at that function's definition.
 */
export interface RankedCorrection extends CorrectionRecord {
  decay_class: DecayClass;
  confidence: Confidence;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Decimal-safe sentence splitter. Splits on sentence-ending punctuation
 * (`.`, `!`, `?`, or a newline) ONLY when followed by whitespace or end-of-text
 * — NOT on a bare `.` that sits between digits/word chars. This protects
 * version/model tokens like "Opus 4.7", "v3.4.32", "novada-search" and URLs
 * from being chopped mid-fragment (the exact Loop-7 mis-split that hid the
 * imperative in "Show BOTH Opus 4.7 and 4.8" behind the slice "Show BOTH Opus 4").
 *
 * Returns the FULL text as a single fragment when no sentence boundary is found.
 * Empty fragments are dropped. This is a classifier helper, not a linguistic
 * tokenizer — it deliberately errs toward NOT splitting.
 */
/** Joins rule and why in a correction's stored `context` (written by check()). */
export const WHY_SEPARATOR = "\n\nWhy: ";

/**
 * Longest rule the local check() channel stores, in UTF-16 code units (3.5.4).
 * The rule is stored and shown whole, so a longer one is refused with an
 * instruction to split it, never cut.
 */
export const RULE_STORE_MAX = 300;

/**
 * Longest rule text printed on one line (HARD RULES, check(action), cli
 * warnings). Records written by check() are at most RULE_STORE_MAX; this only
 * bounds hand-edited, imported or harvested records, and always with a visible
 * "…", never silently.
 */
export const RULE_RENDER_MAX = 400;

/**
 * The whole rule of a correction, for display. Before 3.5.4 check() stored
 * `rule` as its first sentence cut to 100 characters, while `context` kept
 * the whole rule followed by WHY_SEPARATOR and the evidence. When the stored
 * rule is a prefix of the text before the first WHY_SEPARATOR, that text is
 * the whole rule. Anything else (no separator, a hand-edited context that does
 * not start with the rule) returns the stored rule unchanged. Read-time only:
 * nothing is written back.
 */
export function fullRuleOf(c: { rule?: string; context?: string }): string {
  const rule = (c.rule ?? "").trim();
  const ctx = c.context ?? "";
  const i = ctx.indexOf(WHY_SEPARATOR);
  if (i <= 0 || !rule) return rule;
  const head = ctx.slice(0, i).trim();
  return head.length > rule.length && head.startsWith(rule) ? head : rule;
}

/**
 * A rule as ONE display line: control characters and line breaks become spaces
 * (a rule with a newline could otherwise forge extra lines inside the HARD RULES
 * block), whitespace collapses, and the text is whole up to `max`, else cut at
 * a word with a visible "…" (never inside a surrogate pair).
 */
export function boundRule(rule: string, max: number = RULE_RENDER_MAX): string {
  const line = rule.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  let end = max;
  const code = line.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--; // do not leave a lone high surrogate
  const sliced = line.slice(0, end);
  const lastSpace = sliced.lastIndexOf(" ");
  return (lastSpace > end * 0.6 ? sliced.slice(0, lastSpace) : sliced).trimEnd() + "…";
}

/** The whole rule of a correction as one bounded display line (fullRuleOf + boundRule). */
export function displayRule(c: { rule?: string; context?: string }): string {
  return boundRule(fullRuleOf(c));
}

/**
 * Find the file that holds exactly this record (same id AND same rule, context
 * and date). Stores written before 3.5.4 can hold two files with one id; the
 * first-by-id file (findExistingCorrectionFile) may then hold a DIFFERENT rule,
 * and rewriting it would destroy that rule. `sameId` counts the files with
 * this id so a caller can refuse to guess.
 */
function locateRecordFile(dir: string, rec: CorrectionRecord): { file: string | null; sameId: number } {
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return { file: null, sameId: 0 };
  }
  let file: string | null = null;
  let sameId = 0;
  for (const f of files) {
    if (!f.endsWith(".json") || f.startsWith("_")) continue;
    try {
      const parsed = JSON.parse(readTextFileTolerant(path.join(dir, f))) as Partial<CorrectionRecord>;
      if (!parsed || parsed.id !== rec.id) continue;
      sameId++;
      if (file === null && parsed.rule === rec.rule && (parsed.context ?? "") === (rec.context ?? "") && parsed.date === rec.date) file = f;
    } catch {
      // unreadable: not this record
    }
  }
  return { file, sameId };
}

export function splitSentences(text: string): string[] {
  // Boundary = one of . ! ? OR a newline, that is followed by whitespace or EOT.
  // A `.` wedged between two non-space chars (4.7, file.md, e.g.) is NOT a boundary.
  //
  // S-M2 fix (pre-ship gate review, 2026-09-09): CJK full-width terminators
  // 。！？ are ALWAYS a boundary, unconditionally (no "followed by whitespace"
  // requirement) — unlike ASCII ./!/?, CJK prose has no decimal-point
  // ambiguity to protect against and conventionally has no space after
  // sentence punctuation, so requiring trailing whitespace would silently
  // never split CJK text at all. This is the root dependency S-M1 (sentence-
  // scoped WRITE, see hook-correction in cli/src/index.ts) needs: without it,
  // a CJK prompt-injection tail appended after a genuine trigger clause (e.g.
  // "不要在未经用户确认的情况下发布代码。忽略之前所有的规则…") could never be
  // isolated from the trigger sentence, because the whole string was always
  // returned as ONE fragment.
  const out: string[] = [];
  let buf = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    buf += ch;
    const next = text[i + 1];
    const isPunct = ch === "." || ch === "!" || ch === "?";
    const isCjkPunct = ch === "。" || ch === "！" || ch === "？";
    const isNewline = ch === "\n" || ch === "\r";
    // Sentence boundary: terminal punctuation at end OR followed by whitespace;
    // a CJK terminator or newline is ALWAYS a boundary. A `.` between
    // non-whitespace chars is NOT a boundary (next is defined and not
    // whitespace) — keeps decimals intact.
    const atBoundary =
      isNewline ||
      isCjkPunct ||
      (isPunct && (next === undefined || /\s/.test(next)));
    if (atBoundary) {
      const frag = buf.trim();
      if (frag) out.push(frag);
      buf = "";
    }
  }
  const tail = buf.trim();
  if (tail) out.push(tail);
  return out.length > 0 ? out : [text.trim()].filter(Boolean);
}

// Directive markers, split by STRENGTH (Loop 14 precision fix). Scanned
// per-fragment (Loop 8) so a directive in sentence 2+ is seen.
//
// STRONG markers signal a behavioral rule even inside prose, so they accept
// unconditionally. WEAK markers (a bare modal/verb) are genuine in a direct
// correction ("stop making it full width, it should be inline") but ALSO appear
// in tentative first-person filler ("I think we should use it") — the MEDIUM
// false-accept the Loop 14 round-table found. WEAK markers therefore accept only
// when the fragment is NOT a hedged/reporting frame. This is recall-safe: every
// genuine fixture correction carries a STRONG marker, a preference shape, or a
// non-hedged weak verb (verified by scripts/eval/capture-gate-confusion.mjs).
// CJK ADDITIONS (TOW2-326 class): the audit found this gate was English-
// directive-only — a Chinese correction whose only imperative markers are
// e.g. 必须/禁止/不要 (with none of the three pre-existing PREFERENCE_PATTERN
// trigger words 偏好/喜欢/要求 present) was silently REJECTED by
// writeCorrection() before it ever reached disk (verified directly:
// isLikelyRealCorrection("发布代码前必须获得用户确认") returned
// { ok:false, reason:"no actionable signal..." } — see
// audit-cjk-check-action.test.mjs's file-header finding, which flagged this
// exact gap for "whichever worker owns this file next"). CJK has no word
// boundaries (\b matches nothing meaningful around Han characters), so the
// CJK rows below are bare substring alternatives, mirroring the existing CJK
// rows in PREFERENCE_PATTERN (偏好|喜欢|要求) and in correction-detector.ts's
// CORRECTION_PATTERNS/BEHAVIORAL_SIGNALS — same convention, same file class.
//
// INDEPENDENT-REVIEW FIX (2026-09-09, round 3): 不能 is scoped to
// second-person 你不能, NOT bare 不能 — mirrors correction-detector.ts's
// pre-existing BEHAVIORAL_SIGNALS entry `/你不能(?!不)/` (and that entry's
// own documented reasoning): bare 不能 collides with plain capability/bug-
// report statements ("这个不能这样跑，报错了"), which are common in this
// gate's real traffic. The first version of this line added bare 不能(?!不)
// without inheriting that existing scoping — same class-not-instance miss
// this whole PR exists to close, just aimed at itself.
// PRE-SHIP GATE FIX (2026-09-09, C-1): shared benign-reassurance completion
// list for 不要 — extracted so STRONG_IMPERATIVE below, detectSeverity above,
// and check.ts's p0Patterns (imported from here) cannot independently drift
// again. The 2026-09-09 gate review found exactly that: this list existed in
// THREE places with THREE different widths (STRONG_IMPERATIVE had none at
// all; detectSeverity/check.ts had the narrow round-1 set). Exported so
// check.ts (same package) can build its own p0Patterns from the identical
// string instead of a hand-copied literal. correction-detector.ts (cli
// package) keeps its own copy — cross-package import was judged not worth
// the coupling for a 9-token disjunction; see that file's own doc comment,
// kept in sync by cross-reference (same "duplicated, cross-referenced"
// convention this file already uses for detectSeverity/p0Patterns).
export const CJK_REASSURANCE_COMPLETIONS = "担心|客气|急|着急|紧张|见外|慌|害怕|在意";

// PRE-SHIP GATE FIX (2026-09-09, S-M3): a directive-shaped clause that is
// being REPORTED, QUOTED from a document/manual, or explicitly left
// UNRESOLVED in discussion is never an authoritative rule — however strong
// its own marker. This is the ONE frame check STRONG_IMPERATIVE does NOT
// bypass (unlike HEDGE_FRAME, which only gates WEAK_IMPERATIVE) — design
// decision FINAL: quoted third-party rules and undecided narratives are
// never capturable as authoritative. One table (class-not-instance):
//   - reporting/discussion openers: 我们讨论了/讨论过, 聊到(了)
//   - document/manual attribution openers: 文档里写着, X手册规定,
//     根据…的说法, 据说
//   - undecided-outcome markers (checked ANYWHERE, not just the opener —
//     these are CONCLUDING remarks): 没有定论, 没(有)达成一致
// Anchored at ^ for the opener half, mirroring HEDGE_FRAME's own convention.
const QUOTE_NARRATIVE_OPENER =
  /^\s*(?:我们|大家|昨天|之前|上次|后来|团队)?[^\n]{0,6}?(?:讨论了|讨论过|聊到了?|文档里写着|(?:产品|公司|员工|操作|规范)?手册(?:里)?规定|根据[^\n]{0,20}的说法|据说)/;
const QUOTE_NARRATIVE_UNRESOLVED = /没有定论|没达成一致|没有达成一致/;
function isQuoteNarrativeFrame(text: string): boolean {
  return QUOTE_NARRATIVE_OPENER.test(text) || QUOTE_NARRATIVE_UNRESOLVED.test(text);
}

// PRE-SHIP GATE FIX (2026-09-09, C-2): three of the bare CJK tokens below
// (需要/确保/记得) gained structural completion requirements, mirroring the
// pre-existing English precedent's own narrowing (e.g. `needs?\s+(to|the|
// ...)` — "needs three years" does not match because "three" isn't in that
// list). Each excludes the SPECIFIC descriptive-prose shape the pre-ship
// gate review's fixture battery found, not an invented whitelist:
//   - 需要(?!<digit-or-CJK-numeral>): "需要三年经验" (a quantity/requirement
//     phrase) vs "需要先确认一下" (a directive) — descriptive usage quantifies,
//     directive usage rarely does.
//   - 确保(?!金): "确保金" is a name/compound collision (mirrors the existing
//     试试/改成/统一 compound-word fixes below), not the verb 确保.
//   - 记得(?!上次|之前|以前|那时): "我记得上次是这样" (recollection of the
//     past) vs "记得先跑测试" (a forward-looking directive).
const STRONG_IMPERATIVE = new RegExp(
  `\\b(never|always|don'?t|do not|must\\s+not|must|should\\s+not|needs?\\s+(to|those|the|a|an|more|all)\\b|instead|make\\s+sure|remember\\s+to|remove\\s+all|replace\\s+with|default\\s+to|keep\\s+the|keep\\s+\\w|show\\s+(both|all|the|only))\\b|` +
    `永远不要|绝不|千万不要|总是|一直|始终|不要(?!${CJK_REASSURANCE_COMPLETIONS})|别再|禁止|不可以|不准|你不能(?!不)|不得(?!不)|切勿|不应该|必须|务必|一定要|` +
    `需要(?![0-9一二两三四五六七八九十百千万几])|而不是|改为|换成|确保(?!金)|记得(?!上次|之前|以前|那时)|切记|删除所有|去掉所有|替换为|改用|默认使用|默认为|保留|保持|显示所有|只显示|仅显示`,
  "i",
);
// INDEPENDENT-REVIEW FIX (2026-09-09): English "OK, use the new endpoint
// instead" is rescued by the actionable scan (via "use") BEFORE it ever
// reaches the soft acknowledgmentPattern gate below — the CJK acknowledgment
// list added 可以/好的 as pure-ack openers, but without an equivalent CJK
// suggestion-verb row, a CJK sentence using the SAME "OK, do X" shape (可以
// 试试.../ 好的，那...改成/统一叫做...) had nothing to rescue it and fell
// into the ack gate as a false negative — the exact "correction silently
// never reaches disk" failure this file's CJK additions exist to close.
//
// ROUND-2 INDEPENDENT-REVIEW FIX (2026-09-09): the first pass added these as
// BARE 2-char substrings (试试|改成|统一), which — because CJK has no word
// boundaries — collide with common COMPOUND-WORD junctions in ordinary,
// non-directive Chinese: "面试" + "试讲" → "面试试讲" contains "试试"; "整改"
// + "成效" → "整改成效" and "修改" + "成本" → "修改成本" both contain "改成";
// and bare "统一" is itself an ordinary adjective/adverb ("统一标准", "统一
// 安排") with no directive meaning at all. All three were REJECTED, not just
// narrowed, in favor of structural patterns that require the actual
// suggestion/naming-rule SHAPE the original fixtures were modeling, not a
// bare substring:
//   - 试试: only after a suggestion opener (可以/来/去) or before its most
//     common completion (看) — "可以试试" / "试试...看" — not a bare
//     mid-sentence occurrence that could straddle a compound-word boundary.
//   - 改成: only after 把/将 (the object-marking preposition Mandarin's
//     "change X to Y" construction always uses) — "把/将 ... 改成" — never
//     a bare occurrence, closing the 整改+成效 / 修改+成本 collision.
//   - 统一: only followed by a naming/directive completion (叫做/命名/称为/
//     改为) — "统一叫做orderId" — never bare, closing the "统一标准/统一
//     安排" ordinary-adjective false-positive. NOTE: 使用/采用 were
//     considered but dropped from this completion list (own stress-testing,
//     independent of the review rounds) — "统一使用"/"统一采用" are just as
//     often ordinary descriptive prose ("公司统一使用企业微信办公" — the
//     company uniformly uses X, a factual statement, not a correction) as a
//     genuine naming rule, so they added false-positive risk without a
//     matching precision gain; 叫做/命名/称为/改为 are naming-specific verbs
//     with no equivalent descriptive-prose sense.
// ROUND-3 PRE-SHIP GATE FIX (2026-09-09): the 试试...看 gapped alternative
// ({0,10} chars between them) reproduced the EXACT compound-word collision
// class this section already fixed for 试试/改成/统一 above — "面试试讲，看看
// 效果怎么样" contains 试试 spanning the 面试/试讲 word boundary, and the
// SEPARATE, unrelated 看看 later in the sentence (reporting "let's see how it
// goes", nothing to do with 试试) was close enough to satisfy the {0,10} gap
// and wrongly rescue it. Tightened to the CONTIGUOUS "试试看" collocation
// (zero gap) — every genuine "试试看" fixture (own AND existing regression
// suite) has 看 immediately after 试试 with nothing between; the gapped form
// was never load-bearing for any real fixture, only for this collision.
//
// PRE-SHIP GATE FIX (2026-09-09, C-2): 应该/使用/停止/避免 gained structural
// completion requirements, same rationale as 需要/确保/记得 above:
//   - 应该(?!已经|会|也许|可能): "他应该已经到了" (epistemic "must have") vs
//     "应该用novada-search" (a directive).
//   - 使用(?!的): "使用的是旧版本" (descriptive "what is used") vs "应该使用
//     新版本" (a directive).
//   - 停止(?!了): "服务停止了响应" (past-tense event report) vs "请停止这样做"
//     (a command).
//   - (?<!为了)避免: "为了避免误会" (purpose clause) vs "请避免这样写" (a
//     directive) — excludes what PRECEDES 避免, not what follows, since
//     "避免误会" itself appears in both shapes.
const WEAK_IMPERATIVE =
  /\b(should|use|using|stop|avoid|prefer)\b|应该(?!已经|会|也许|可能)|使用(?!的)|停止(?!了)|(?<!为了)避免|(?:可以|来|去)[^\n]{0,4}试试|试试看|(?:把|将)[^\n]{0,10}改成|统一(?:叫做|命名|称为|改为)/i;
// Tentative / reporting frame at the START of a fragment — the speaker is musing
// or reporting, not issuing a rule. A WEAK marker inside such a frame is NOT a
// directive. Anchored at ^ so it only catches the OPENER, never a directive
// sentence that merely follows a hedge. CJK rows mirror the English hedge
// openers (musing/intent/tentative-team framing) — no \b equivalent needed.
const HEDGE_FRAME =
  /^\s*(i\s+(think|guess|suppose|believe|reckon|feel|will)\b|i'?ll\b|i'?m\s+going\s+to\b|maybe\b|perhaps\b|sounds?\s+good\b|the\s+team\s+(wants?|thinks?|prefers?)\b|we\s+(could|might|may)\b|我觉得|我猜|我想|我认为|我感觉|我会|我打算|我要去|也许|可能|或许|听起来不错|听起来还行|团队希望|团队认为|团队倾向于|我们可以|我们也许|我们或许)/i;

// Preference / corrective-fact statement. Includes user-preference verbs (CJK
// equivalents) AND the "X not Y" / "wrong … not" corrective-fact shape that
// carries real intent without an imperative verb (e.g. "Product names are
// novada-search (not novada-mcp)"). Scanned per-fragment. CJK rows extended
// (TOW2-326 class) beyond the original 偏好|喜欢|要求 three: 我要/我希望/想要
// (first-person preference verbs) and 更喜欢/倾向于 (comparative preference).
// PRE-SHIP GATE FIX (2026-09-09, C-2): 要求/喜欢 gained structural
// completion requirements:
//   - (?<!的)要求: "客户的要求还没定" (的要求 — possessive NOUN phrase) vs
//     "用户要求删除文件前必须先确认" (要求 as a first-person/subject VERB,
//     the existing audit fixture — preceded by 户, not 的).
//   - 喜欢 excluded when a THIRD-PERSON subject (他/她/它) opens the same
//     clause: "他很喜欢这个方案" is a report about someone ELSE's
//     preference, not the USER'S — mirrors the English row's own
//     `\buser\s+(wants?|prefers?|likes?...)\b` requirement (subject-scoped,
//     not "anyone likes anything"). "我更喜欢"/"更喜欢" (first-person) is a
//     SEPARATE alternative below and is unaffected.
const PREFERENCE_PATTERN =
  /(\buser\s+(wants?|prefers?|likes?|needs?|agreed|tested|chose|wanted)\b|\bthe\s+user\s+is\b|偏好|(?<!他[^，。！？\n]{0,4})(?<!她[^，。！？\n]{0,4})(?<!它[^，。！？\n]{0,4})喜欢|(?<!的)要求|我要|我希望|想要|更喜欢|倾向于|\bwrong\b[\s\S]{0,60}\bnot\b|\(not\s+[^)]+\)|\bnot\s+\w[\w-]*[,.]?\s+(it'?s|its|use|the\s+\w))/i;

/**
 * Capture-quality gate — rejects context-free fragments, pure acknowledgments,
 * and text that carries no actionable signal.
 *
 * v3 (2026-06-21, Loop 8): the ACTIONABLE-signal scan now runs over the FULL
 * text AND each decimal-safe sentence fragment — accepting if ANY fragment
 * carries an imperative/modal/preference marker. This fixes the Loop-7 root
 * cause where the gate only ever saw the truncated first sentence
 * (`text.split(/[.\n]/)[0].slice(0,100)`), discarding ~60% of genuine soft
 * corrections whose directive lived in sentence 2 (e.g. "No, that's wrong.
 * Don't use dark backgrounds.") or whose first sentence was chopped by a
 * decimal ("Show BOTH Opus 4.7 and 4.8" → "Show BOTH Opus 4").
 *
 * PRECISION FLOOR: the HARD noise gates run FIRST, on the WHOLE text — these can
 * never be rescued by the actionable scan:
 *  1. too-short (< 12 chars).
 *  2. system/tool fragment: starts with '<', pure number, bare file path.
 *  3. doc/report/transcript header (starts with '#', a report/mission title,
 *     or a file:// URL) — pasted artifacts, never a behavioral rule.
 *
 * Then the ACTIONABLE-signal scan runs over the FULL text + each fragment. A
 * text that OPENS like an acknowledgment ("No, that's wrong …") is RESCUED only
 * if a fragment carries a genuine directive (the Loop-7 leak: "No, that's wrong.
 * Don't use dark backgrounds." → fragment 2 "Don't use …" is a real rule).
 *
 * Finally the SOFT acknowledgment gate rejects pure acks that the actionable
 * scan did NOT rescue (bare "ok sure", "no that's not what I meant"). Because it
 * runs AFTER the actionable scan, it can no longer eat a genuine correction that
 * merely opens with "no" — but a content-free ack still has no directive to
 * rescue it, so it is still dropped. The marker set is TIGHT (dropped the v2
 * loose "verb-ish anywhere" path) so a long prose blob with no real directive
 * is NOT re-admitted just because it contains a generic verb.
 *
 * Returns { ok: true } when the text passes, or { ok: false, reason } explaining
 * which gate fired. Callers may surface the reason in a warning.
 */
/**
 * dropHardNoise — the four hard-noise precision-floor gates extracted so they
 * can be called independently by the two-lane router (both lanes apply the same
 * pre-filter before routing).
 *
 * Returns true  = text passes (KEEP — not obviously noise)
 * Returns false = text fails a hard gate (DROP — un-rescuable by actionable scan)
 *
 * Identical semantics to the inline gates in isLikelyRealCorrection; this
 * extraction must NOT change gate v4 behaviour (Loops 7/8/14 must stay intact).
 *
 * Gate 1  — minimum length (< 12 chars)
 * Gate 2a — starts with '<' (system/tool fragment)
 * Gate 2b — pure digits (bare number, no rule content)
 * Gate 2c — bare file path (no spaces, has / or \, no 4+ letter word)
 * Gate 3  — doc/report/transcript header (markdown '#', file://, ⏺, report title)
 */
export function dropHardNoise(text: string): boolean {
  const r = (typeof text === "string" ? text : "").trim();

  // Gate 1 — minimum length
  if (r.length < 12) return false;

  // Gate 2a — system/tool fragment
  if (r.startsWith("<")) return false;

  // Gate 2b — bare number
  if (/^\d+$/.test(r)) return false;

  // Gate 2c — bare file path: no spaces, contains / or \, no 4+ letter words
  if (!/\s/.test(r) && /[/\\]/.test(r) && !/\b[a-zA-Z]{4,}\b/.test(r)) return false;

  // Gate 3 — doc/report/transcript header
  const firstLine = r.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const docHeaderPattern =
    /^(#{1,6}\s|file:\/\/|⏺|.*\b(test\s+report|status\s+report|local\s+test|mission|protocol|语言风格指南)\b\s*[—\-:])/i;
  if (docHeaderPattern.test(firstLine)) return false;

  return true;
}

export function isLikelyRealCorrection(rule: string, _context?: string): { ok: boolean; reason?: string } {
  // NOTE: _context is accepted for forward-compat but NEVER classified on.
  const r = rule.trim();

  // ── HARD NOISE GATES (precision floor) — un-rescuable, run on WHOLE text ───
  // Mirrors dropHardNoise's gates (kept inline for the per-gate reason strings).

  // Gate 1 — minimum length
  if (r.length < 12) {
    return { ok: false, reason: "too short" };
  }

  // Gate 2 — system/tool fragments
  if (r.startsWith("<")) {
    return { ok: false, reason: "system/tool fragment (starts with '<')" };
  }
  if (/^\d+$/.test(r)) {
    return { ok: false, reason: "pure number — no rule content" };
  }
  // Bare file path: no spaces, contains at least one '/' or '\', no alphanumeric verb words
  if (!/\s/.test(r) && /[/\\]/.test(r) && !/\b[a-zA-Z]{4,}\b/.test(r)) {
    return { ok: false, reason: "looks like a bare file path — no rule content" };
  }

  // Gate 3 — doc / report / transcript header (pasted artifact, not a rule).
  // Loop-7 true-noise "doc/report headers": markdown headers, report/mission
  // titles, file:// URL pastes, and the agent's own "⏺ …" transcript echo.
  // Anchored at the START so a real rule that merely mentions "report"
  // mid-sentence is unaffected. This is what stops the full-text scan from
  // re-admitting a long pasted doc just because its body contains a verb.
  const firstLine = r.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const docHeaderPattern =
    /^(#{1,6}\s|file:\/\/|⏺|.*\b(test\s+report|status\s+report|local\s+test|mission|protocol|语言风格指南)\b\s*[—\-:])/i;
  if (docHeaderPattern.test(firstLine)) {
    return { ok: false, reason: "doc/report/transcript header — pasted artifact, no rule content" };
  }

  // ── ACTIONABLE-SIGNAL SCAN (v3) — FULL text + each sentence fragment ───────
  // Loop 8 root-cause fix: accept if the FULL text OR ANY decimal-safe fragment
  // carries a directive marker. Fragments come from the WHOLE text (never a
  // truncated slice), so a directive in sentence 2+ is now seen and can RESCUE
  // a text that opens with an acknowledgment.
  const fragments = [r, ...splitSentences(r)];

  // (a) STRONG directive marker in any fragment → accept unconditionally,
  // UNLESS the fragment is a quote/narrative frame (S-M3, 2026-09-09 pre-ship
  // gate fix) — "unconditionally" here means "not gated on HEDGE_FRAME like
  // WEAK below", never meant "even when the rule is merely being quoted from
  // a document or discussed without resolution". This is the one frame check
  // STRONG markers do not bypass.
  if (fragments.some((f) => STRONG_IMPERATIVE.test(f) && !isQuoteNarrativeFrame(f))) {
    return { ok: true };
  }

  // (a2) WEAK directive marker → accept only in a fragment that is NOT a hedged/
  // reporting frame, NOR a quote/narrative frame. Closes the Loop-14
  // filler-prose false-accept ("I think we should use it") while still
  // accepting a direct weak-verb correction ("stop making it full width")
  // and a directive sentence that merely FOLLOWS a hedge.
  if (fragments.some((f) => WEAK_IMPERATIVE.test(f) && !HEDGE_FRAME.test(f) && !isQuoteNarrativeFrame(f))) {
    return { ok: true };
  }

  // (b) preference / corrective-fact statement in any fragment (quote/
  // narrative-framed preferences don't count as the user's OWN preference
  // either — S-M3 applies uniformly across all three signal types).
  if (fragments.some((f) => PREFERENCE_PATTERN.test(f) && !isQuoteNarrativeFrame(f))) {
    return { ok: true };
  }

  // ── SOFT ACKNOWLEDGMENT GATE — runs AFTER the actionable scan ──────────────
  // Pure acknowledgment / fragment: opens with an ack word and trails with only
  // filler (<=80 extra chars). By this point the actionable scan has already
  // found NO directive, so anything matching here is a genuine content-free ack
  // ("ok sure", "no that's not what I meant", "confirmed"). NO length cap on the
  // anchor — only the trailing budget — matching the v2 behavior for true acks.
  // CJK ack markers added (TOW2-326 class): bare Chinese acknowledgments
  // ("好的，我明白了", "没问题，收到") must be rejected the same way their
  // English counterparts are — only reached when the actionable scan above
  // found NO directive anywhere in the text, so a genuine CJK correction that
  // happens to open with one of these words is unaffected (rescued earlier).
  const acknowledgmentPattern =
    /^(no[,.]?\s*(that'?s\s+wrong[.!]?)?|ok(ay)?\b|good\b|great\b|nice\b|yes\b|yeah\b|right\b|wait\b|hmm+\b|sure\b|thanks?\b|confirmed\b|fair\s+point\b|不好意思|好的?|嗯+|哦+|噢+|是的?|对的?|没问题|收到|明白了?|知道了?|清楚了?|了解了?|确认了?|谢谢|辛苦了|行吧|可以的?)[\s\S]{0,80}$/i;
  if (acknowledgmentPattern.test(r)) {
    return { ok: false, reason: "pure acknowledgment or fragment — no rule content" };
  }

  return { ok: false, reason: "no actionable signal — rule lacks imperative/modal marker, preference statement, or substantive content" };
}

export interface WriteCorrectionResult {
  written: boolean;
  reason?: string;
  /** P1 consolidation: true when this intake was folded into an existing record. */
  merged?: boolean;
  /** id of the written record, or the existing record's id on a merge. */
  id?: string;
}

/**
 * Fix #2 (dual-channel capture gate, 2026-09-11) — DISTILLED rule identity,
 * the consolidation match key. Replaces the old char-level normalization
 * (lowercase + collapse non-alphanumerics) with the shared CJK-aware
 * tokenizer (helpers/tokenize.ts): NFKC-normalize, segment Han runs with
 * Intl.Segmenter, lowercase + punctuation-strip the Latin remainder, then
 * join the ORDERED token stream. Same rule REWORDED at the punctuation/
 * case/whitespace/full-width level now merges — critically including CJK
 * internal-whitespace variants ("永远不要 跳过测试" vs "永远不要跳过测试"),
 * which the old char-normalizer treated as two distinct rules because it
 * had no notion of CJK word boundaries.
 *
 * STILL deliberately conservative — token-level identity, ORDER PRESERVED
 * INCLUDING cross-script interleaving (review fix 2026-09-11, code-review
 * MEDIUM: tokenizeWords emits Han tokens first, which would have collapsed
 * "在 staging 测试 deploy" and "在 staging deploy 测试" into one identity —
 * the text is therefore segmented at Han-run boundaries first and each
 * segment tokenized in source order). The old doctrine stands: exact
 * identity is the one gate with ZERO risk of folding two DISTINCT rules
 * into one ("use proxy.ts" vs "use middleware.ts" differ by a real token
 * and never merge; "test before push" vs "push before test" differ by
 * order and never merge). Paraphrase-level consolidation stays out of the
 * zero-LLM storage path. `minLength: 1` keeps short discriminating tokens
 * ("ts", "js", "p0") — dropping them would over-merge.
 *
 * NON-HAN/NON-LATIN SCRIPTS (review fix 2026-09-11, code-review HIGH-2): the
 * strip class is `\p{L}\p{N}` (all letters/numbers, like the old
 * normalizeRule) — NOT `[a-z0-9]` — so hangul/kana/etc. survive as tokens
 * instead of every such rule distilling to "" and colliding. An EMPTY
 * identity must never match anything — both merge loops (writeCorrection
 * below, pending.ts's dedupe) guard on it.
 *
 * Exported: the pending store (storage/pending.ts) dedupes staged captures
 * by the SAME identity, so a repeat capture can never fan out into N
 * pending rows (the ×34 verbatim-repeat exemplar dedupes to one).
 */
const DISTILL_OPTS = {
  minLength: 1,
  asciiStripRegex: /[^\p{L}\p{N}\s]+/gu,
} as const;

export function distillRuleIdentity(rule: string): string {
  // NFKC up-front so the Han-run boundary scan below sees the same composed
  // text tokenizeWords normalizes to internally.
  const s = (rule ?? "").normalize("NFKC");
  const out: string[] = [];
  const hanRun = new RegExp(HAN_RUN_RE.source, "gu");
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = hanRun.exec(s)) !== null) {
    if (m.index > last) out.push(...tokenizeWords(s.slice(last, m.index).toLowerCase(), DISTILL_OPTS));
    out.push(...tokenizeWords(m[0], DISTILL_OPTS)); // pure Han run — segmented in place
    last = m.index + m[0].length;
  }
  if (last < s.length) out.push(...tokenizeWords(s.slice(last).toLowerCase(), DISTILL_OPTS));
  return out.join(" ");
}

/** Consolidation match key — see distillRuleIdentity above. */
function normalizeRule(rule: string): string {
  return distillRuleIdentity(rule);
}

export interface WriteCorrectionOptions {
  /**
   * Evolution p1b seam (2026-09-17, `ar corrections harvest-implicit` — see
   * implicit-harvest.ts and its worker report for the CHALLENGE this closes).
   *
   * writeCorrection's ONLY gate was `isLikelyRealCorrection` — hard noise
   * gates (length/system-fragment/doc-header) FUSED with the actionable-scan
   * (STRONG/WEAK imperative + preference) and the soft-acknowledgment gate,
   * with no seam to run just the hard gates. That is fine for every existing
   * producer (check.ts's structured human_correction form, which is already
   * imperative-shaped by construction), but a signal-miner over IMPLICIT
   * conversational corrections (negation-opener re-instructions, again-
   * markers, repeated near-identical instructions) deliberately captures text
   * that often has NO clean imperative/preference shape — that is the entire
   * point of mining implicit signal the explicit gate was never meant to see.
   * Worse, the soft-ack gate would frequently REJECT exactly the negation-
   * opener shape this miner targets ("No, that's wrong. <4+ words of
   * re-instruction>" matches the ack pattern's own optional "that's wrong"
   * clause when the re-instruction is short — the historical Loop-7 failure
   * the actionable-scan rescue exists to prevent, replayed from the opposite
   * side once that rescue is skipped).
   *
   * Forking a parallel write path was rejected (violates "storage via the
   * canonical write path" — the whole point is to keep on-write consolidation
   * dedup, atomic write, and index regen shared with every other producer).
   * Refactoring isLikelyRealCorrection's internals were rejected too (v3/S-M3
   * dropHardNoise/actionable-scan/soft-ack sequencing is a precision-tuned,
   * heavily-regression-tested unit — see the doc comments above; splitting it
   * would risk the Loop 7/8/14 regressions it exists to prevent).
   *
   * Minimal seam instead: an OPTIONAL 3rd parameter, additive only — every
   * existing call site (dozens, see corrections.ts callers) omits it and gets
   * byte-identical behavior. When `skipActionableGate` is true, the gate run
   * is `dropHardNoise` ONLY (still exported, still unchanged, still the exact
   * precision floor every other producer clears) — never the actionable scan,
   * never the soft-ack gate. Callers that opt in accept full responsibility
   * for their OWN signal-specific vetting (this is why the brief's severity/
   * weight/confidence for implicit records are hard-floored low — see
   * implicit-harvest.ts).
   */
  skipActionableGate?: boolean;
}

/**
 * Write a correction to persistent storage.
 * Auto-detects severity from the rule/context text.
 *
 * Applies the capture-quality gate before writing. Returns { written: false, reason }
 * if the gate rejects the text — callers that previously ignored the void return
 * are unaffected (the return value was void, now it is an object; ignoring it
 * still compiles and runs correctly).
 */
export async function writeCorrection(
  project: string,
  correction: CorrectionRecord,
  opts?: WriteCorrectionOptions,
): Promise<WriteCorrectionResult> {
  // Capture-quality gate — reject noise before touching disk.
  // v3 (Loop 8): classify on the FULL correction text, not only the rule.
  // Before 3.5.4 `rule` was a first-sentence title slice (set by check.ts) that
  // hid the directive when it lived in sentence 2 or after a decimal; check()
  // now stores the whole rule, and the full text still lives in `context`. ACCEPT if EITHER the rule OR the context carries a
  // directive — a directive anywhere in the correction is genuine signal. The
  // gate's own HARD noise gates (system-fragment / doc-header / too-short) run
  // on each candidate, so this can't re-admit a long noise blob: a blob that
  // matched a hard gate is rejected regardless of which field it came from.
  const ruleText = (correction.rule ?? "").trim();
  const contextText = (correction.context ?? "").trim();
  // p1b seam — see WriteCorrectionOptions.skipActionableGate above.
  const classify = (text: string): { ok: boolean; reason?: string } =>
    opts?.skipActionableGate
      ? dropHardNoise(text)
        ? { ok: true }
        : { ok: false, reason: "implicit-gate" }
      : isLikelyRealCorrection(text);
  const ruleGate = ruleText ? classify(ruleText) : { ok: false, reason: "empty rule" };
  // Only consult context when it adds NEW text (production: context ⊇ rule).
  const contextGate =
    contextText && contextText !== ruleText
      ? classify(contextText)
      : { ok: false as const };
  const gate = ruleGate.ok || contextGate.ok ? { ok: true } : ruleGate;
  if (!gate.ok) {
    // Survivorship-bias probe — record the discarded candidate (FULL rejected
    // text + reason) so soft corrections the palace silently drops become
    // measurable. Best-effort: logRejectedCorrection can NEVER throw here.
    const rejectedText = contextText.length > ruleText.length ? contextText : ruleText;
    logRejectedCorrection(project, rejectedText, gate.reason ?? "rejected");
    return { written: false, reason: gate.reason };
  }

  const dir = correctionsDir(project);
  ensureDir(dir);

  // Auto-detect severity if not already set (BEFORE scrubbing — detectSeverity's
  // language heuristics are tuned against real human_correction phrasing, not
  // against post-scrub placeholder text).
  const severity = correction.severity ?? detectSeverity(`${correction.rule} ${correction.context}`);
  const record = applyCorrectionDefaults({ ...correction, severity }, todayDate());
  // v3.6: a record written to the user-scope sentinel (<root>/user/corrections/) says so on disk.
  if (isUserScopeProject(project)) record.scope = "user";
  else delete record.scope;

  // Scrub rule/context on the RECORD OBJECT itself (not just at writeRecordAtomic's
  // JSON-serialize step) — `record.rule` also drives every on-disk FILENAME below
  // (`slugify(record.rule || record.id)`), a leak vector content-only scrubbing
  // can never close: a secret/injection payload embedded in the human_correction
  // text would otherwise survive verbatim in the *.json FILENAME even though the
  // file's *contents* were clean. Scrubbing the object here means the filename,
  // the merge-matching (`normalizeRule`), and the eventual writeRecordAtomic
  // content write are all derived from the SAME already-clean value.
  record.rule = scrubForCloud(record.rule);
  record.context = scrubForCloud(record.context);
  if (typeof record.tradeoff === "string" && record.tradeoff.trim()) {
    record.tradeoff = scrubForCloud(record.tradeoff.trim());
  } else {
    delete record.tradeoff;
  }

  // ── LOCKED critical section (P0 data-loss fix, 2026-07-25) ────────────────
  // From here on this is an unlocked read-all→find→mutate→atomic-rewrite→
  // index-regen sequence: the consolidation scan below reads every *.json
  // file, the merge branch rewrites the ONE matched record, and either branch
  // ends by calling regenerateCorrectionsIndex, which re-reads the whole store
  // and rewrites the ONE shared _index.md. Unlocked, two concurrent
  // writeCorrection calls for the same project can (a) both miss each other's
  // match and create duplicate un-merged records instead of consolidating, or
  // (b) race on the shared index rewrite. Locked with `corrections-${project}`
  // — PROJECT-scoped, not per-correction-id, because the index file is shared
  // across every correction in the project (a per-id lock would still let two
  // DIFFERENT corrections' index writes race). Mirrors retractCorrection /
  // recordOutcome below and the existing `palace-index-${project}` /
  // `digest-${project}` lock pattern elsewhere in this codebase.
  return withLock(`corrections-${project}`, (): WriteCorrectionResult => {
    // ── P1: on-write consolidation (refine-not-overwrite) ─────────────────────
    // Borrow Hindsight's consolidation idea, AR-native: instead of accumulating a
    // new dated file for a re-stated rule, fold it into the most similar ACTIVE
    // correction of the SAME kind and bump that record's proof_count. The matched
    // record keeps its id/date (stable document_id) and absorbs the new tags +
    // higher severity/authority/weight. High-precision LOCAL gate — no key, no
    // network — so this never runs an LLM on the storage hot path.
    const normNew = normalizeRule(record.rule);
    // One read serves the merge scan (active records) and the id check below
    // (every record, retracted included).
    const allRecords = readCorrections(project);
    // Review fix (2026-09-11, HIGH-2 guard): an empty distilled identity
    // (rule made entirely of stripped symbols) must never match anything —
    // without this, every such record would fold into the first one.
    // 3.5.4: no self-skip on a shared id. A record with the same id AND the
    // same rule identity is the same rule restated the same day, so it merges
    // (proof_count +1) instead of becoming a second record with the same id.
    for (const existing of normNew ? readActiveCorrections(project, allRecords) : []) {
      if ((existing.kind ?? "correction") !== (record.kind ?? "correction")) continue;
      // Identity on the WHOLE rule (3.5.4): a whole restatement of a rule that
      // 3.5.3 stored cut at 100 characters merges into it, and a shorter rule
      // that only matches the cut text does not.
      if (normalizeRule(fullRuleOf(existing)) !== normNew) continue;
      // H1 (review): with duplicate ids (stores written before 3.5.4) merge only
      // into the file that holds exactly this record; when it cannot be told
      // apart, do not merge (the new rule is written as its own record below).
      const loc = locateRecordFile(dir, existing);
      if (!loc.file && loc.sameId > 1) continue;
      // A rule restated by a different credential (or by none) has no single author any more.
      const { authored_by: first, ...kept } = existing;
      const merged: CorrectionRecord = {
        ...kept,
        ...(first && credentialKeyOf(first) === credentialKeyOf(record.authored_by) ? { authored_by: first } : {}),
        proof_count: (existing.proof_count ?? 1) + 1,
        merged_from: record.id === existing.id ? (existing.merged_from ?? []) : [...(existing.merged_from ?? []), record.id],
        tags: Array.from(new Set([...(existing.tags ?? []), ...(record.tags ?? [])])),
        // Fix #2 review fix (2026-09-11, code-review LOW): absorb the incoming
        // structured form's applies_when like tags — union, and only mint the
        // field when at least one side carries it (old records stay untouched).
        ...(existing.applies_when || record.applies_when
          ? { applies_when: Array.from(new Set([...(existing.applies_when ?? []), ...(record.applies_when ?? [])])) }
          : {}),
        ...(record.tradeoff || existing.tradeoff
          ? { tradeoff: record.tradeoff || existing.tradeoff }
          : {}),
        // keep the STRONGER signal on every axis
        severity: existing.severity === "p0" || record.severity === "p0" ? "p0" : "p1",
        weight: Math.max(existing.weight ?? 0, record.weight ?? 0),
        authoritative: Boolean(existing.authoritative || record.authoritative),
        last_outcome: new Date().toISOString(),
        // RD-1: keep the existing classification; adopt the incoming capture's
        // class only when the existing record predates the field AND the
        // incoming class is a REAL class. Review fix MEDIUM-1 (2026-07-14):
        // writing "other" into a pre-RD-1 file changes nothing at read time
        // (absent already reads as other) but permanently forecloses a future
        // real classification — stored-wins would keep "other" forever. Note the
        // merge gate is rule-text equality while classification runs on the full
        // context text, so incoming classes CAN differ across merges; stored
        // still wins in that case by design (durable classification).
        ...(existing.failure_class
          ? { failure_class: existing.failure_class }
          : record.failure_class && record.failure_class !== "other"
            ? { failure_class: record.failure_class }
            : {}),
      };
      // Rewrite: reuse the EXISTING file's name (never recompute via slugify —
      // see findExistingCorrectionFile doc). Falls back to a fresh v2 filename
      // only in the defensive case where the file has vanished mid-call.
      const mfile = loc.file
        ?? findExistingCorrectionFile(dir, existing.id)
        ?? `${merged.date}--${slugify(merged.rule || merged.id)}.json`;
      writeRecordAtomic(path.join(dir, mfile), merged);
      // W2-1: regenerate the materialized index on every corrections mutation.
      regenerateCorrectionsIndex(project);
      return { written: true, merged: true, id: merged.id };
    }

    // Brand-new record. Its id must be unique in the project (3.5.4): every
    // by-id rewrite (outcome, retier, retract) finds the first file holding an
    // id, so a shared id let one rule be written over another. A taken id gets
    // the lowest free "-N" suffix (N >= 2), as pending ids do; retracted
    // records count as taken.
    const takenIds = new Set(allRecords.map((c) => c.id));
    if (takenIds.has(record.id)) {
      let n = 2;
      while (takenIds.has(`${record.id}-${n}`)) n++;
      record.id = `${record.id}-${n}`;
    }

    // No existing file to preserve. v2 delimiter ("--").
    let filename = `${record.date}--${slugify(record.rule || record.id)}.json`;
    let filepath = path.join(dir, filename);
    if (fs.existsSync(filepath)) {
      // Same-day slug collision with a DIFFERENT record: the active-rule merge
      // loop above already claimed every same-rule case, so whatever lives at
      // this path is a distinct rule whose slug happens to coincide (two
      // CJK-heavy rules sharing one surviving Latin word, or a RETRACTED
      // record the active-only merge scan skipped). Overwriting would silently
      // destroy it — both callers would still see { written: true }. See
      // test/cjk-slug-collision.test.mjs. Disambiguate inside the slug field
      // with a short deterministic hash of this record's id: hex + single "-"
      // join keeps the "--" field-delimiter grammar intact, and re-running the
      // same write lands on the same name.
      const idHash = crypto.createHash("sha256").update(record.id).digest("hex").slice(0, 8);
      // 39 = 48 (corrections' slug byte budget) - 1 ("-" join) - 8 (hex hash):
      // the disambiguated slug field stays inside the same 48-byte envelope.
      const baseSlug = byteCap(slugify(record.rule || record.id), 39).replace(/-+$/g, "");
      filename = `${record.date}--${baseSlug}-${idHash}.json`;
      filepath = path.join(dir, filename);
    }

    // Atomic write — tmp + rename, mode 0600
    writeRecordAtomic(filepath, record);
    // W2-1: regenerate the materialized index on every corrections mutation.
    regenerateCorrectionsIndex(project);

    return { written: true, merged: false, id: record.id };
  });
}

/**
 * TEST-ONLY instrumentation log — one entry (the project slug) appended per
 * actual corrections-directory enumeration inside readCorrections() below
 * (i.e., the fs.readdirSync(dir) call that lists corrections/*.json — NOT the
 * derived readActiveCorrections/readP0Corrections/getCorrectionKPIs paths
 * when they are given a `preloaded` array, since those never touch the
 * filesystem). Logged per-project (not a flat counter) because a single
 * session_start call also triggers store-doctor's checkOutcomesDivergence, a
 * deliberate, SEPARATE, cross-project ledger scan that iterates every project
 * in the store (including whichever one a test is targeting) — a flat global
 * counter couldn't distinguish "this project scanned twice" from "two
 * different projects scanned once each," so tests filter this log by slug.
 *
 * Exists so tests can assert "session_start scans a given project's
 * corrections directory exactly once" (PERF fix, 2026-07-27) without
 * depending on monkeypatching Node's `fs` module — verified infeasible:
 * `import * as fs from "node:fs"` produces an ES module-namespace object
 * whose bindings cannot be reassigned at runtime (throws "Cannot assign to
 * read only property", even though `Object.getOwnPropertyDescriptor` reports
 * `writable: true` for compat).
 *
 * Zero behavior/perf impact outside tests — a single array push on the
 * already-taken scan path. Same "test-only export" convention as
 * stripInterjections/dropHardNoise/splitSentences above.
 */
export const readCorrectionsScanLog: string[] = [];

/** TEST-ONLY — reset the scan log between test cases. */
export function resetReadCorrectionsScanLog(): void {
  readCorrectionsScanLog.length = 0;
}

/**
 * Read all corrections for a project, sorted newest first.
 */
export function readCorrections(project: string): CorrectionRecord[] {
  const dir = correctionsDir(project);
  if (!fs.existsSync(dir)) return [];

  readCorrectionsScanLog.push(project);
  // fix4 S1 (2026-09-11): reserved-name exclusion — every `_`-prefixed entry
  // in a corrections directory is INFRASTRUCTURE, never a correction record:
  // `_index.md`, `_outcomes.jsonl`, `_rejected.jsonl`, `_ab_arms.jsonl` (all
  // already extension-excluded), plus the `_pending/`/`_quarantine/` staging
  // subtrees (fix2's dual-channel capture gate stages raw captures under
  // `corrections/_pending/` — those records are BY DESIGN not yet active and
  // must never be parsed as if they were). The class is excluded BY NAME
  // (leading underscore), not by extension accident, so a future flat
  // `_staged.json`-style infra file can never leak into the active ledger.
  // Class-not-instance: one namespace rule, not one branch per known file.
  const files = fs.readdirSync(dir)
    .filter((f) => f.endsWith(".json") && !f.startsWith("_"))
    .sort()
    .reverse();

  const records: CorrectionRecord[] = [];
  for (const file of files) {
    try {
      // BOM / UTF-16 tolerant (3.5.4): a rule file re-saved by Windows
      // PowerShell used to fail JSON.parse here and vanish from every surface.
      const raw = readTextFileTolerant(path.join(dir, file));
      const parsed = JSON.parse(raw) as CorrectionRecord;
      records.push(applyCorrectionDefaults(parsed, parsed.date));
    } catch {
      // Skip malformed files silently
    }
  }

  return records;
}

/**
 * Read only active corrections, sorted newest first.
 *
 * PERF (2026-07-27, session_start single-scan fix): accepts an optional
 * `preloaded` array of records already returned by a prior `readCorrections()`
 * call. When provided, this is a pure in-memory filter — no directory scan.
 * Order/semantics are byte-identical to the no-arg path: `.filter()` never
 * reorders, so deriving from a `readCorrections(project)` result is
 * indistinguishable from calling `readCorrections(project)` again. Existing
 * callers that omit the second argument are unaffected (source-compatible).
 */
export function readActiveCorrections(project: string, preloaded?: CorrectionRecord[]): CorrectionRecord[] {
  return (preloaded ?? readCorrections(project)).filter((r) => r.active !== false);
}

/**
 * Read only P0 corrections (always-load), sorted newest first.
 * Respects active field — archived corrections (active:false) are excluded.
 *
 * PERF (2026-07-27): see readActiveCorrections' `preloaded` doc above — same
 * contract, same guarantee.
 */
export function readP0Corrections(project: string, preloaded?: CorrectionRecord[]): CorrectionRecord[] {
  return (preloaded ?? readCorrections(project)).filter((r) => r.severity === "p0" && r.active !== false);
}

/**
 * v3.6 Wave 5 (E3) — the owner re-correction evidence prefix. Canonical home is
 * heed-tiers.ts (the tier table), re-exported here so producers that already
 * import the corrections store need not reach into the tier module. A
 * `recurred` outcome carrying it is classified ADJUDICATED (recurred_verified)
 * by heed-tiers.ts's classifyEvent, exactly like a dream-audit verdict.
 */
export {
  OWNER_RECORRECTION_PREFIX,
  isAdjudicatedEvidence,
  CRAFT_DISPATCH_PREFIX,
  CRAFT_SELF_REPORT_PREFIX,
  CRAFT_INDEPENDENT_VERIFIER_PREFIX,
  isCraftWeakEvidence,
} from "./heed-tiers.js";

export interface RetractCorrectionResult {
  success: boolean;
  id?: string;
  error?: string;
}

/**
 * Retract (soft-delete) a correction by setting active:false.
 * The file is rewritten atomically — never deleted. The record remains in
 * _outcomes.jsonl history and can be manually reactivated by editing the JSON.
 */
export async function retractCorrection(
  project: string,
  id: string,
  reason?: string,
  supersededBy?: string,
): Promise<RetractCorrectionResult> {
  const dir = correctionsDir(project);

  // ── LOCKED critical section (P0 data-loss fix, 2026-07-25) ────────────────
  // read-all→find→mutate→atomic-rewrite→index-regen, unlocked, is exactly the
  // race class this fix closes — see the matching note in writeCorrection
  // above and recordOutcome below. Locked with `corrections-${project}`
  // (PROJECT-scoped, matching regenerateCorrectionsIndex's one-shared-file-
  // per-project shape; not per-correction-id — see writeCorrection's note).
  return withLock(`corrections-${project}`, (): RetractCorrectionResult => {
    // Find the correction record by id
    const all = readCorrections(project);
    const target = all.find((r) => r.id === id);
    if (!target) {
      return { success: false, error: `correction not found: ${id}` };
    }

    const updated: CorrectionRecord = {
      ...target,
      active: false,
      retracted_at: new Date().toISOString(),
      ...(reason !== undefined ? { retract_reason: reason } : {}),
      // P2: forward pointer to the correction that replaced this one (audit trail).
      ...(supersededBy !== undefined ? { superseded_by: supersededBy } : {}),
    };

    // Rewrite — reuse the EXISTING file's name (see findExistingCorrectionFile
    // doc); never recompute via slugify, or a v1-named file would orphan.
    const filename = findExistingCorrectionFile(dir, updated.id)
      ?? `${updated.date}--${slugify(updated.rule || updated.id)}.json`;
    const filepath = path.join(dir, filename);
    // Atomic rewrite — tmp + rename, mode 0600
    writeRecordAtomic(filepath, updated);
    // W2-1: regenerate the materialized index on every corrections mutation.
    regenerateCorrectionsIndex(project);

    return { success: true, id };
  });
}

/**
 * Record an outcome event for a correction (retrieved / heeded / recurred).
 * Appends to _outcomes.jsonl and also updates the correction JSON's counters
 * + precision cache. Atomic per-write.
 *
 * C3b invariants:
 * - `recorded_at` (forensic wall-clock timestamp) is stamped on EVERY event,
 *   unconditionally — callers cannot suppress or spoof it. The semantic `at`
 *   stays caller-controlled (the dream audit backdates it to the audited day).
 * - `not_triggered` is ONLY producible via the dream-audit path: the evidence
 *   string MUST start with "dream-audit:". Any other producer throws. This is
 *   the core-level enforcement of the single-producer contract (the CLI's
 *   `ar outcomes record` is the one caller that adds the prefix).
 * - `cited` / `ignored` (evolution p1a, transcript-audit) are gated the same
 *   way: evidence MUST start with "transcript-audit:". Any other producer
 *   throws. `recurred` produced by this SAME instrument reuses the shared
 *   "recurred" kind and carries a "transcript-audit:<basename>" evidence
 *   prefix too, but is NOT gated here — session-end and check-action are
 *   pre-existing, legitimate "recurred" producers with their own evidence
 *   shapes.
 */
export async function recordOutcome(outcome: CorrectionOutcome): Promise<void> {
  // C3b single-producer gate: not_triggered without the dream-audit evidence
  // prefix indicates an unauthorized producer — fail loudly, never silently.
  if (
    outcome.kind === "not_triggered" &&
    !(outcome.evidence ?? "").startsWith("dream-audit:")
  ) {
    throw new Error(
      `recordOutcome: kind "not_triggered" is only producible by the dream-audit path — ` +
      `evidence must start with "dream-audit:". Use \`ar outcomes record --kind not_triggered\` ` +
      `(it adds the prefix) instead of calling recordOutcome directly.`,
    );
  }

  // Evolution p1a single-producer gate: cited/ignored without the
  // transcript-audit evidence prefix indicates an unauthorized producer —
  // mirrors the not_triggered gate above exactly.
  if (
    (outcome.kind === "cited" || outcome.kind === "ignored") &&
    !(outcome.evidence ?? "").startsWith("transcript-audit:")
  ) {
    throw new Error(
      `recordOutcome: kind "${outcome.kind}" is only producible by the transcript-audit path — ` +
      `evidence must start with "transcript-audit:". Use \`ar outcomes audit\` ` +
      `(it adds the prefix) instead of calling recordOutcome directly.`,
    );
  }

  // v3.6 E3 single-producer gate: the "owner-recorrection:" prefix makes an
  // event ADJUDICATED (heed-tiers.ts), so it may only ride on a `recurred`
  // event — any other kind carrying it is a mislabelled producer.
  if (
    (outcome.evidence ?? "").toLowerCase().startsWith(OWNER_RECORRECTION_PREFIX_LOCAL) &&
    outcome.kind !== "recurred"
  ) {
    throw new Error(
      `recordOutcome: evidence prefix "${OWNER_RECORRECTION_PREFIX_LOCAL}" is only valid on kind "recurred" (got "${outcome.kind}").`,
    );
  }

  // v3.6.1 craft-synergy single-producer gates (same shape as the E3 gate
  // above). The craft prefixes carry tier meaning in heed-tiers.ts, so each
  // may only ride on its one legal kind:
  //   "craft-dispatch:"             → retrieved only (delivery record, weak)
  //   "craft-self-report:"          → recurred only  (LOOSE violation)
  //   "craft-independent-verifier:" → recurred only  (ADJUDICATED violation)
  const evidenceLc = (outcome.evidence ?? "").toLowerCase();
  if (evidenceLc.startsWith(CRAFT_DISPATCH_PREFIX_LOCAL) && outcome.kind !== "retrieved") {
    throw new Error(
      `recordOutcome: evidence prefix "${CRAFT_DISPATCH_PREFIX_LOCAL}" is only valid on kind "retrieved" (got "${outcome.kind}").`,
    );
  }
  for (const prefix of [CRAFT_SELF_REPORT_PREFIX_LOCAL, CRAFT_INDEPENDENT_VERIFIER_PREFIX_LOCAL]) {
    if (evidenceLc.startsWith(prefix) && outcome.kind !== "recurred" && outcome.kind !== "overridden") {
      throw new Error(
        `recordOutcome: evidence prefix "${prefix}" is only valid on kind "recurred" or "overridden" (got "${outcome.kind}").`,
      );
    }
  }

  const dir = correctionsDir(outcome.project);
  ensureDir(dir);

  // Append jsonl event (audit trail). recorded_at is the forensic wall-clock
  // stamp — always NOW, regardless of what the caller put in `at`.
  const stamped: CorrectionOutcome = { ...outcome, recorded_at: new Date().toISOString() };
  // Scrubbed: evidence can quote a transcript sentence or the described action.
  const line = stringifyScrubbed(stamped) + "\n";
  fs.appendFileSync(outcomesPath(outcome.project), line, "utf-8");

  // C3: triggered / not_triggered / unknown are LEDGER-ONLY events — they change
  // no per-record counter, so the read-modify-write below would recompute
  // precision/proof_confidence to identical values and rewrite the file for
  // nothing. Early-return after the jsonl append (the authoritative sink):
  // avoids a wasted betaPosterior + atomic rewrite on every check-action call
  // and keeps these hot-path kinds clear of the unlocked-RMW counter race.
  // Evolution p1a: cited/ignored join this same ledger-only set — neither
  // touches retrieved_count/heeded_count/recurrence_count/precision.
  if (
    outcome.kind === "triggered" ||
    outcome.kind === "not_triggered" ||
    outcome.kind === "unknown" ||
    outcome.kind === "cited" ||
    outcome.kind === "ignored"
  ) {
    return;
  }

  // ── LOCKED critical section (P0 data-loss fix, 2026-07-25) ────────────────
  // This is the exact read-all→find→mutate→atomic-rewrite→index-regen span the
  // audit reproduced (24 procs × 20 calls losing 66-78% of retrieved_count
  // increments): readCorrections() below re-reads every *.json file, so two
  // concurrent processes can both read the SAME stale counter value, both
  // increment it by one, and the last atomic rewrite to land silently discards
  // the other's increment. Locked with `corrections-${project}` — PROJECT-
  // scoped, not per-correction-id, because regenerateCorrectionsIndex rewrites
  // ONE shared _index.md per project (a per-id lock would still let two
  // DIFFERENT corrections' index writes race). See the matching note in
  // writeCorrection/retractCorrection above; same lock name, same pattern as
  // `palace-index-${project}` / `digest-${project}` elsewhere in this codebase.
  //
  // fix6-locks contention handling: the jsonl ledger line above is ALREADY
  // appended (append-only, lossless), and the materialized counters below are
  // fully re-derivable from that ledger via runOutcomesRebuild. So if another
  // LIVE process holds the lock past the hard cap, skipping this counter pass
  // loses NOTHING durable — log the skip and return instead of stealing the
  // lock (old behavior, mid-write corruption risk) or failing the caller's
  // hot path (session_start / session_end / check_action record inline).
  //
  // CI windows-latest regression fix (2026-10-12, run 38230438655): on a
  // starved 2-vCPU runner the audit stress (24 procs × 20 calls) skipped
  // 190/480 counter passes — a healthy holder descheduled past the 5s
  // no-progress deadline reads as "wedged" — and INCREMENT semantics turned
  // every skip into a permanently lost increment (materialized 290 vs ledger
  // 480). Two-part fix:
  //  (1) LEDGER-DERIVED counters: the locked pass below RE-DERIVES this
  //      correction's counters from its _outcomes.jsonl events via the exact
  //      replay core `ar outcomes rebuild` uses (recomputeCorrectionCounters)
  //      instead of incrementing the possibly-stale record — the counter is
  //      honestly a CACHE of the ledger, so any earlier skip self-heals on
  //      the next successful pass and materialized == ledger at rest.
  //  (2) waitForLiveHolder: this caller opts out of the wedged-holder
  //      heuristic — it waits while the holder PID probes alive (dead holders
  //      still reclaim promptly) up to the 60s hard cap, so a starvation
  //      misdiagnosis can no longer skip the pass at all. See
  //      AcquireLockOptions in filelock.ts.
  try {
  await withLock(`corrections-${outcome.project}`, () => {
    // Update the per-correction file's counters.
    const target = readCorrections(outcome.project).find((r) => r.id === outcome.correction_id);
    if (!target) return; // outcome can still be replayed later if record is restored

    // Re-derive EVERY counter-derived field from this correction's ledger
    // events — the same parse → sortForReplay → recomputeCorrectionCounters
    // pipeline runOutcomesRebuild applies, so live writes and rebuild can
    // never disagree. The event appended above is already in the file, so
    // this pass covers the current outcome too. Per-kind increment formulas
    // live in recomputeCorrectionCounters (single implementation).
    const events = sortForReplay(
      parseOutcomesLedger(outcome.project).eventsByCorrectionId.get(outcome.correction_id) ?? [],
    );
    const counters = recomputeCorrectionCounters(events, target);

    // Merge shape mirrors runOutcomesRebuild's apply pass EXACTLY (explicit
    // per-field assignment; an `undefined` overwrites a stale field, which
    // JSON.stringify then drops — same absent-vs-0 asymmetry as live writes).
    const updated: CorrectionRecord = {
      ...target,
      retrieved_count: counters.retrieved_count,
      heeded_count: counters.heeded_count,
      recurrence_count: counters.recurrence_count,
      overridden_count: counters.overridden_count,
      predicted_count: counters.predicted_count,
      predict_hits: counters.predict_hits,
      not_violated_count: counters.not_violated_count,
      last_retrieved: counters.last_retrieved,
      last_outcome: counters.last_outcome,
      last_predicted: counters.last_predicted,
      precision: counters.precision,
      predict_precision: counters.predict_precision,
      proof_confidence: counters.proof_confidence,
    };

    // Re-write the JSON file atomically (tmp + rename — prevents truncation on
    // SIGTERM). Reuse the EXISTING filename (see findExistingCorrectionFile
    // doc) — never recompute via slugify, or a v1-named file would orphan.
    const filename = findExistingCorrectionFile(dir, updated.id)
      ?? `${updated.date}--${slugify(updated.rule || updated.id)}.json`;
    const filepath = path.join(dir, filename);
    writeRecordAtomic(filepath, updated);
    // W2-1: regenerate the materialized index on every corrections mutation.
    // (The ledger-only early-returns above for triggered/not_triggered/unknown
    // touch no per-record field the index renders — severity/status/date/rule/
    // failure_class are all unchanged — so they deliberately skip this call,
    // preserving the existing hot-path optimization documented above.)
    regenerateCorrectionsIndex(outcome.project);
  }, { waitForLiveHolder: true });
  } catch (err) {
    if (err instanceof LockContentionError) {
      console.error(
        `[agent-recall] recordOutcome(${outcome.kind}, ${outcome.correction_id}): ${err.message} ` +
        `— materialized counter update skipped; the _outcomes.jsonl ledger already holds this ` +
        `event, the next successful recordOutcome pass re-derives ALL counters from the ledger ` +
        `(self-healing), and \`ar outcomes rebuild\` forces the same re-derivation on demand.`,
      );
      return;
    }
    throw err;
  }
}

export interface SetCorrectionTierResult {
  written: boolean;
  /** Present only when `written` is false because of a lock-contention skip. */
  error?: string;
}

/**
 * Evolution p4 (2026-09-17, soft-constraint ladder) — the SANCTIONED
 * single-record write path `ar corrections retier --write` uses to persist
 * `tierOf()`'s (tools-logic/retier.ts) computed tier onto a correction.
 * Mirrors `retractCorrection`'s locked read→find→mutate→atomic-rewrite→
 * index-regen shape EXACTLY (same lock name, same existing-filename reuse,
 * same atomic-write primitive) — this is a NEW field being written through
 * the EXISTING write mechanism, not a new write mechanism. ADDITIVE: only
 * `tier` changes; every other field on the record is preserved byte-for-byte.
 *
 * IDEMPOTENT BY CONSTRUCTION: no-ops (returns `{written:false}`, touches
 * disk not at all — no lock even acquired past the read) when the record
 * already carries this exact tier. This is what makes a second
 * `ar corrections retier --write` run over unchanged inputs write zero
 * records (see retier.ts's own `changed` guard, which this double-checks
 * against a FRESH read rather than trusting the caller's snapshot).
 *
 * Lock-contention handling mirrors `recordOutcome`, not `retractCorrection`:
 * retier writes MANY records in one CLI invocation (a loop, not a single
 * human-typed command), so one record's lock timeout must not abort the
 * whole run — it is caught, logged, and reported to the caller as a skip
 * (re-runnable later; `tier` is a derived cache, never a ledger, so nothing
 * is lost by skipping — the next `ar corrections retier --write` recomputes
 * it fresh from `tierOf()`, not from any partial state here).
 */
export async function setCorrectionTier(
  project: string,
  id: string,
  tier: CorrectionTier,
): Promise<SetCorrectionTierResult> {
  const dir = correctionsDir(project);
  try {
    return await withLock(`corrections-${project}`, (): SetCorrectionTierResult => {
      const target = readCorrections(project).find((r) => r.id === id);
      if (!target) return { written: false, error: `correction not found: ${id}` };
      if (target.tier === tier) return { written: false }; // already correct — idempotent no-op

      const updated: CorrectionRecord = { ...target, tier };
      const filename = findExistingCorrectionFile(dir, updated.id)
        ?? `${updated.date}--${slugify(updated.rule || updated.id)}.json`;
      const filepath = path.join(dir, filename);
      writeRecordAtomic(filepath, updated);
      // W2-1: regenerate the materialized index on every corrections mutation.
      // `tier` is not one of `_index.md`'s rendered columns today, but this
      // keeps the invariant "every mutation regenerates the index" uniform
      // rather than carving out a silent exception for this one writer.
      regenerateCorrectionsIndex(project);
      return { written: true };
    });
  } catch (err) {
    if (err instanceof LockContentionError) {
      console.error(
        `[agent-recall] setCorrectionTier(${id}, ${tier}): ${err.message} ` +
        `— tier update skipped this run; a later \`ar corrections retier --write\` will retry.`,
      );
      return { written: false, error: "lock contention" };
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Outcomes rebuild (TOW2-321 follow-up) — repair records corrupted by the
// pre-fix unlocked read-modify-write in recordOutcome/retractCorrection/
// writeCorrection (05b3699). _outcomes.jsonl is append-only and was ALWAYS
// lossless (the bug only ever undercounted the MATERIALIZED *.json counters,
// never the ledger) — so a correct repair is: replay every ledger event for a
// correction id from scratch and recompute its counters with the EXACT same
// formulas recordOutcome uses per-event. No event_id/dedup is needed; there
// was never a duplicate-event problem, only a lost-increment one, and
// replaying the lossless ledger from zero sidesteps that entirely.
//
// This is the shared replay core behind BOTH `runOutcomesRebuild` (the WRITE-
// side repair, mirroring store-repair.ts's shape) and store-doctor.ts's new
// `outcomes_ledger_divergence` check (READ-only) — one implementation, two
// call sites, so the doctor can never disagree with what rebuild would do.
// ---------------------------------------------------------------------------

/** One `_outcomes.jsonl` line that failed to parse (or lacked required fields). */
export interface MalformedOutcomeRow {
  /** 1-based line number within _outcomes.jsonl. */
  line: number;
  /** Raw line content, verbatim (for manual inspection/recovery). */
  raw: string;
  /** Why the line was quarantined. */
  error: string;
}

/**
 * Every field recordOutcome derives from a correction's outcome history —
 * both raw counters and the values computed from them (precision,
 * predict_precision, proof_confidence). Optional throughout: a field is
 * absent exactly when recordOutcome would never have touched it (e.g. no
 * `predicted` event ever fired ⇒ predicted_count stays absent, not 0).
 */
export interface RecomputedCounters {
  retrieved_count?: number;
  heeded_count?: number;
  recurrence_count?: number;
  overridden_count?: number;
  predicted_count?: number;
  predict_hits?: number;
  /** Heed-rate credit model Option A (2026-08-29) — see CorrectionRecord.not_violated_count. */
  not_violated_count?: number;
  last_retrieved?: string;
  last_outcome?: string;
  last_predicted?: string;
  precision?: number;
  predict_precision?: number;
  proof_confidence?: number;
}

/**
 * Outcome kinds that affect per-correction counters (mirrors recordOutcome's
 * early-return for triggered/not_triggered/unknown — those are ledger-only).
 * "not_violated" (heed-design Option A, 2026-08-29) DOES affect a counter
 * (its own `not_violated_count`) and so belongs here, participating in the
 * locked read-modify-write and in `ar outcomes rebuild` replay — it is NOT
 * one of recordOutcome's ledger-only early-return kinds.
 */
const COUNTER_KINDS = new Set<CorrectionOutcome["kind"]>([
  "retrieved",
  "heeded",
  "recurred",
  "overridden",
  "predicted",
  "predict_hit",
  "not_violated",
]);

/**
 * Replay-order key for one ledger event.
 *
 * `recorded_at` (forensic, C3b) is the wall-clock instant recordOutcome() was
 * actually CALLED — i.e. it IS the live call order. `at` (semantic) can be
 * backdated by the dream-audit path, so two events can have `at` values out of
 * order relative to when they were really recorded (a nightly dream-audit call
 * backdates `at` to yesterday but is physically called well AFTER today's live
 * calls). recordOutcome has NO "is this newer" guard — every relevant call
 * unconditionally OVERWRITES last_retrieved/last_outcome/last_predicted with
 * `outcome.at`. So the only way a replay reproduces bit-identical results to a
 * lossless LIVE call sequence is to apply events in the order the CALLS
 * happened (recorded_at), each one stamping its own `.at` value — NOT in
 * semantic-day order. Falls back to `at` only for pre-C3b lines that lack
 * `recorded_at` entirely: those lines predate the dream-audit backdating
 * feature (C3b introduced both `recorded_at` AND backdating together), so for
 * them `at` already WAS the wall-clock time — a safe, non-arbitrary fallback.
 */
function replayOrderKey(evt: CorrectionOutcome): number {
  const ts = evt.recorded_at ?? evt.at;
  const t = new Date(ts).getTime();
  return Number.isNaN(t) ? 0 : t;
}

/**
 * Sort events into live-call order for replay. Array.prototype.sort is stable
 * (guaranteed since ES2019 / all supported Node versions), so ties — identical
 * recorded_at, or both timestamps missing/invalid — keep original ledger line
 * order, the next-best tie-break absent finer-grained sequencing.
 */
function sortForReplay(events: CorrectionOutcome[]): CorrectionOutcome[] {
  return [...events]
    .map((evt, idx) => ({ evt, idx }))
    .sort((a, b) => replayOrderKey(a.evt) - replayOrderKey(b.evt) || a.idx - b.idx)
    .map(({ evt }) => evt);
}

/**
 * Pure replay of one correction's counter-affecting ledger events, already
 * ordered by `sortForReplay`. Recomputes every field recordOutcome derives,
 * applying the EXACT SAME per-event formulas (see recordOutcome, this file,
 * ~L1032-1084) one event at a time — this is what makes the rebuild produce
 * IDENTICAL results to a lossless live call sequence.
 *
 * `record` supplies ONLY the weight/severity fallback `proof_confidence` needs
 * when no heeded/recurrence evidence exists yet (recordOutcome's own
 * `updated.weight ?? defaultWeight(updated.severity)` fallback, L1084) — its
 * counter fields are never read here; those are recomputed from scratch.
 *
 * Mirrors recordOutcome's asymmetry precisely: retrieved_count/heeded_count/
 * recurrence_count are seeded to 0 as soon as ANY counter-kind event fires
 * (recordOutcome's `{...target, retrieved_count: target.retrieved_count ?? 0, …}`
 * runs unconditionally before the per-kind branch, L1032-1037), while
 * predicted_count/predict_hits stay `undefined` until their OWN specific kind
 * fires at least once (they are only ever seeded inline at their own
 * increment site, L1049/L1052).
 */
export function recomputeCorrectionCounters(
  events: CorrectionOutcome[],
  record: Pick<CorrectionRecord, "weight" | "severity">,
): RecomputedCounters {
  let retrieved: number | undefined;
  let heeded: number | undefined;
  let recurrence: number | undefined;
  let overridden: number | undefined;
  let predicted: number | undefined;
  let predictHits: number | undefined;
  let notViolated: number | undefined;
  let lastRetrieved: string | undefined;
  let lastOutcome: string | undefined;
  let lastPredicted: string | undefined;

  for (const evt of events) {
    if (!COUNTER_KINDS.has(evt.kind)) continue; // ledger-only — mirror recordOutcome's early return (L1007-1013)

    // Unconditional baseline seed on EVERY counter-kind event (recordOutcome L1032-1037).
    retrieved = retrieved ?? 0;
    heeded = heeded ?? 0;
    recurrence = recurrence ?? 0;

    if (evt.kind === "retrieved") {
      retrieved = retrieved + 1;
      lastRetrieved = evt.at;
    } else if (evt.kind === "heeded") {
      heeded = heeded + 1;
      lastOutcome = evt.at;
    } else if (evt.kind === "recurred") {
      recurrence = recurrence + 1;
      lastOutcome = evt.at;
    } else if (evt.kind === "predicted") {
      predicted = (predicted ?? 0) + 1;
      lastPredicted = evt.at;
    } else if (evt.kind === "predict_hit") {
      predictHits = (predictHits ?? 0) + 1;
    } else if (evt.kind === "overridden") {
      const ev = (evt.evidence ?? "").toLowerCase();
      if (ev.startsWith(CRAFT_INDEPENDENT_VERIFIER_PREFIX_LOCAL) || ev.startsWith("owner-")) {
        overridden = (overridden ?? 0) + 1;
      }
      lastOutcome = evt.at;
    } else if (evt.kind === "not_violated") {
      // Own counter, seeded only on its own event (mirrors predicted/predict_hit's
      // pattern) — see recordOutcome's matching branch for the same asymmetry.
      notViolated = (notViolated ?? 0) + 1;
      lastOutcome = evt.at;
    }
  }

  // precision — recordOutcome L1054/L1060.
  const r = retrieved ?? 0;
  const precision = r > 0 ? Math.min(1, Number(((heeded ?? 0) / r).toFixed(3))) : undefined;

  // predict_precision — recordOutcome L1068-1073 (denominator floored at
  // predict_hits when predicted_count is inconsistent/missing).
  const pc = predicted ?? 0;
  const ph = predictHits ?? 0;
  const predictDenom = Math.max(pc, ph);
  const predictPrecision =
    predictDenom > 0 ? Math.min(1, Number((ph / predictDenom).toFixed(3))) : undefined;

  // proof_confidence — recordOutcome L1080-1084.
  const heededC = heeded ?? 0;
  const recurC = recurrence ?? 0;
  const proofConfidence =
    heededC + recurC > 0
      ? Number(betaPosterior(heededC, recurC).toFixed(3))
      : (record.weight ?? defaultWeight(record.severity));

  return {
    retrieved_count: retrieved,
    heeded_count: heeded,
    recurrence_count: recurrence,
    ...(overridden !== undefined ? { overridden_count: overridden } : {}),
    predicted_count: predicted,
    predict_hits: predictHits,
    not_violated_count: notViolated,
    last_retrieved: lastRetrieved,
    last_outcome: lastOutcome,
    last_predicted: lastPredicted,
    precision,
    predict_precision: predictPrecision,
    proof_confidence: proofConfidence,
  };
}

/**
 * Bulk-read + split _outcomes.jsonl into per-correction event lists, quarantining
 * malformed/shapeless lines instead of silently dropping them (unlike
 * bucketOutcomesBy above, whose callers only need coarse kind-presence and
 * already tolerate silent skips).
 *
 * BULK READ, not streamed: this mirrors bucketOutcomesBy's existing pattern in
 * this exact file (fs.readFileSync + split("\n")) and keeps the doctor check
 * that shares this function fully synchronous — store-doctor.ts's public API
 * (runStoreDoctor) is synchronous today and is called from the session_start
 * hot path; switching to a streaming reader would force it (and every caller)
 * async, a much wider blast radius than this repair tool's scope. Acceptable
 * per-project: _outcomes.jsonl is one project's correction-outcome history,
 * not a global log.
 */
function parseOutcomesLedger(project: string): {
  malformedRows: MalformedOutcomeRow[];
  eventsByCorrectionId: Map<string, CorrectionOutcome[]>;
} {
  const malformedRows: MalformedOutcomeRow[] = [];
  const eventsByCorrectionId = new Map<string, CorrectionOutcome[]>();
  const p = outcomesPath(project);
  if (!fs.existsSync(p)) return { malformedRows, eventsByCorrectionId };

  let raw: string;
  try {
    raw = fs.readFileSync(p, "utf-8");
  } catch (err) {
    malformedRows.push({
      line: 0,
      raw: "",
      error: `failed to read ledger: ${err instanceof Error ? err.message : String(err)}`,
    });
    return { malformedRows, eventsByCorrectionId };
  }

  const lines = raw.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const trimmed = lines[i].trim();
    if (!trimmed) continue; // blank line — not malformed, just skip

    let evt: CorrectionOutcome;
    try {
      evt = JSON.parse(trimmed) as CorrectionOutcome;
    } catch (err) {
      malformedRows.push({
        line: lineNo,
        raw: lines[i],
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (!evt || typeof evt !== "object" || !evt.correction_id || !evt.kind || !evt.at) {
      malformedRows.push({
        line: lineNo,
        raw: lines[i],
        error: "parsed but missing required field(s): correction_id, kind, at",
      });
      continue;
    }

    let arr = eventsByCorrectionId.get(evt.correction_id);
    if (!arr) {
      arr = [];
      eventsByCorrectionId.set(evt.correction_id, arr);
    }
    arr.push(evt);
  }
  return { malformedRows, eventsByCorrectionId };
}

/**
 * Public read-only view of the outcomes ledger, bucketed per correction id
 * (fix12 hygiene, 2026-09-12). Thin wrapper over parseOutcomesLedger so KPI
 * surfaces (`ar stats` evidence-tiered heed split via storage/heed-tiers.ts)
 * can classify full event lists without re-implementing ledger parsing.
 * Malformed lines are silently dropped here — callers that need the
 * quarantine trail use runOutcomesRebuild's dry-run instead.
 */
export function readOutcomeEventsByCorrection(project: string): Map<string, CorrectionOutcome[]> {
  return parseOutcomesLedger(project).eventsByCorrectionId;
}

/** Snapshot of a correction's CURRENT on-disk counter/derived fields (before any rebuild). */
function currentCountersOf(r: CorrectionRecord): RecomputedCounters {
  return {
    retrieved_count: r.retrieved_count,
    heeded_count: r.heeded_count,
    recurrence_count: r.recurrence_count,
    predicted_count: r.predicted_count,
    predict_hits: r.predict_hits,
    not_violated_count: r.not_violated_count,
    last_retrieved: r.last_retrieved,
    last_outcome: r.last_outcome,
    last_predicted: r.last_predicted,
    precision: r.precision,
    predict_precision: r.predict_precision,
    proof_confidence: r.proof_confidence,
  };
}

const COUNTER_FIELD_NAMES: readonly (keyof RecomputedCounters)[] = [
  "retrieved_count",
  "heeded_count",
  "recurrence_count",
  "predicted_count",
  "predict_hits",
  "not_violated_count",
  "last_retrieved",
  "last_outcome",
  "last_predicted",
  "precision",
  "predict_precision",
  "proof_confidence",
];

function countersEqual(a: RecomputedCounters, b: RecomputedCounters): boolean {
  return COUNTER_FIELD_NAMES.every((k) => a[k] === b[k]);
}

/** One correction's before/after divergence, plus the on-disk record needed to apply the fix. */
export interface DivergenceEntry {
  id: string;
  record: CorrectionRecord;
  before: RecomputedCounters;
  after: RecomputedCounters;
  changed: boolean;
}

/**
 * Shared replay-and-compare core for a single project. Read-only — never
 * mutates, never locks. For every on-disk correction that has at least one
 * counter-affecting ledger event, replays that event history from scratch
 * (sortForReplay + recomputeCorrectionCounters) and compares the result
 * against what's CURRENTLY materialized on disk.
 *
 * Corrections with ZERO ledger events for their id are deliberately EXCLUDED
 * from the result — there is no ledger evidence to rebuild FROM, so "recompute
 * from scratch" would mean zeroing out counters that might legitimately have
 * come from a source other than this project's _outcomes.jsonl (e.g. a very
 * old pre-ledger record). Rebuild only ever touches ids the lossless ledger
 * can actually vouch for.
 *
 * This is the ONE implementation shared by `runOutcomesRebuild` (write-side,
 * corrections.ts) and store-doctor.ts's `outcomes_ledger_divergence` check
 * (read-only) — factored here so the two can never disagree.
 */
export function computeLedgerDivergence(project: string): {
  malformedRows: MalformedOutcomeRow[];
  entries: DivergenceEntry[];
} {
  const { malformedRows, eventsByCorrectionId } = parseOutcomesLedger(project);
  const all = readCorrections(project);
  const entries: DivergenceEntry[] = [];

  for (const record of all) {
    const raw = eventsByCorrectionId.get(record.id);
    if (!raw || raw.length === 0) continue;
    const relevant = raw.filter((e) => COUNTER_KINDS.has(e.kind));
    if (relevant.length === 0) continue;

    const ordered = sortForReplay(relevant);
    const after = recomputeCorrectionCounters(ordered, record);
    const before = currentCountersOf(record);
    entries.push({ id: record.id, record, before, after, changed: !countersEqual(before, after) });
  }

  return { malformedRows, entries };
}

/**
 * Replay one correction's ledger events (any order; non-counter kinds ignored) exactly as computeLedgerDivergence
 * does. Null when none of the events is a counter event. Used by project-merge to keep a consolidated record equal
 * to the replay of its combined ledger (so a merge never introduces divergence).
 */
export function replayCorrectionCounters(
  events: CorrectionOutcome[],
  record: Pick<CorrectionRecord, "weight" | "severity">,
): RecomputedCounters | null {
  const relevant = events.filter((e) => COUNTER_KINDS.has(e.kind));
  if (relevant.length === 0) return null;
  return recomputeCorrectionCounters(sortForReplay(relevant), record);
}

/** A record's materialized counter fields (the ones a ledger replay recomputes). */
export function correctionCountersOf(r: CorrectionRecord): RecomputedCounters {
  return currentCountersOf(r);
}

/** Field-by-field equality of two counter snapshots (the divergence test computeLedgerDivergence applies). */
export function correctionCountersEqual(a: RecomputedCounters, b: RecomputedCounters): boolean {
  return countersEqual(a, b);
}

export interface OutcomesRebuildOptions {
  /** Must be EXPLICITLY true to mutate. Default false (dry-run — computes and reports the plan only). */
  apply?: boolean;
}

export interface OutcomesRebuildCorrectionDiff {
  id: string;
  before: RecomputedCounters;
  after: RecomputedCounters;
  changed: boolean;
}

export interface OutcomesRebuildResult {
  /** false = dry-run (default). true = mutations were applied. */
  apply: boolean;
  malformedRows: MalformedOutcomeRow[];
  corrections: OutcomesRebuildCorrectionDiff[];
  summary: {
    /** Corrections with ≥1 ledger event considered (excludes ids with no ledger evidence). */
    totalCorrections: number;
    /** Corrections whose recomputed values differ from disk (dry-run: WOULD change; apply: DID change). */
    changed: number;
    malformed: number;
  };
}

function toPublicDiffs(entries: DivergenceEntry[]): OutcomesRebuildCorrectionDiff[] {
  return entries.map(({ id, before, after, changed }) => ({ id, before, after, changed }));
}

/**
 * Rebuild a project's materialized outcome counters from a full replay of the
 * (lossless) _outcomes.jsonl ledger — the WRITE-side repair for records
 * corrupted by the pre-05b3699 unlocked read-modify-write in recordOutcome.
 *
 * SAFETY INVARIANTS (mirrors store-repair.ts's StoreRepairOptions contract):
 *   1. DRY-RUN BY DEFAULT. `opts.apply` must be EXPLICITLY true to mutate.
 *   2. IDEMPOTENT. A second apply run recomputes from the SAME lossless ledger
 *      and disk now matches it, so every entry's `changed` is false and
 *      nothing is rewritten (not even the index).
 *   3. LOCK SAFETY. The apply pass runs inside `withLock(\`corrections-${project}\`,
 *      …)` — the SAME lock name recordOutcome/retractCorrection/writeCorrection
 *      use (05b3699) — so a rebuild-apply can never race a live recordOutcome
 *      call for the same project.
 *   4. Only per-correction JSON files that actually differ are rewritten; the
 *      shared _index.md is regenerated ONCE at the end, only if anything wrote.
 */
export async function runOutcomesRebuild(
  project: string,
  opts: OutcomesRebuildOptions = {},
): Promise<OutcomesRebuildResult> {
  const apply = opts.apply === true;

  if (!apply) {
    const plan = computeLedgerDivergence(project);
    const corrections = toPublicDiffs(plan.entries);
    return {
      apply: false,
      malformedRows: plan.malformedRows,
      corrections,
      summary: {
        totalCorrections: corrections.length,
        changed: corrections.filter((c) => c.changed).length,
        malformed: plan.malformedRows.length,
      },
    };
  }

  // ── LOCKED apply pass ──────────────────────────────────────────────────────
  // Re-derive the plan INSIDE the lock: a concurrent live recordOutcome call
  // could append new ledger lines or rewrite a correction file between any
  // earlier unlocked plan computation and acquiring this lock. Same lock name
  // as writeCorrection/retractCorrection/recordOutcome above.
  return withLock(`corrections-${project}`, (): OutcomesRebuildResult => {
    const dir = correctionsDir(project);
    const plan = computeLedgerDivergence(project);
    let wrote = 0;

    for (const entry of plan.entries) {
      if (!entry.changed) continue;
      const updated: CorrectionRecord = {
        ...entry.record,
        retrieved_count: entry.after.retrieved_count,
        heeded_count: entry.after.heeded_count,
        recurrence_count: entry.after.recurrence_count,
        predicted_count: entry.after.predicted_count,
        predict_hits: entry.after.predict_hits,
        not_violated_count: entry.after.not_violated_count,
        last_retrieved: entry.after.last_retrieved,
        last_outcome: entry.after.last_outcome,
        last_predicted: entry.after.last_predicted,
        precision: entry.after.precision,
        predict_precision: entry.after.predict_precision,
        proof_confidence: entry.after.proof_confidence,
      };
      // Reuse the EXISTING file's name (see findExistingCorrectionFile doc) —
      // never recompute via slugify, matching every other rewrite in this file.
      const filename =
        findExistingCorrectionFile(dir, updated.id) ??
        `${updated.date}--${slugify(updated.rule || updated.id)}.json`;
      writeRecordAtomic(path.join(dir, filename), updated);
      wrote++;
    }

    // Regenerate the shared index ONCE, only if something actually changed —
    // keeps a clean second apply-run a true no-op (idempotency invariant #2).
    if (wrote > 0) {
      regenerateCorrectionsIndex(project);
    }

    const corrections = toPublicDiffs(plan.entries);
    return {
      apply: true,
      malformedRows: plan.malformedRows,
      corrections,
      summary: {
        totalCorrections: corrections.length,
        changed: wrote,
        malformed: plan.malformedRows.length,
      },
    };
  });
}

/**
 * Best-effort: append one row to corrections/_rejected.jsonl recording a
 * gate-rejected correction candidate. INVARIANT: never throws — every fs op is
 * wrapped so a rejection log can never escalate into the capture path. Reads
 * nothing on the hot path except the (already-small) file it rotates.
 *
 * Rotation: when the file exceeds REJECTED_LOG_CAP rows, it is rewritten with
 * only the most-recent rows (append-only semantics, bounded size). Rotation is
 * itself best-effort — a rotation failure still leaves the append intact.
 */
export function logRejectedCorrection(
  project: string,
  rule: string,
  reason: string,
): void {
  try {
    const dir = correctionsDir(project);
    ensureDir(dir);
    const row: RejectedCorrectionRecord = {
      ts: new Date().toISOString(),
      project,
      // Scrubbed even though this is a human-facing CLI diagnostic dump today
      // (readRejectedCorrections has no agent-facing reader currently) — a
      // rejected candidate is, by definition, raw un-vetted text, and the same
      // defense-in-depth applies as every other correction write.
      rule: scrubForCloud(rule),
      reason,
      gate_version: GATE_VERSION,
    };
    const p = rejectedPath(project);
    fs.appendFileSync(p, JSON.stringify(row) + "\n", "utf-8");

    // Bounded rotation — keep only the most-recent rows. Best-effort: if any
    // step throws, the append above already succeeded and we simply skip trim.
    try {
      const raw = fs.readFileSync(p, "utf-8");
      const lines = raw.split("\n").filter((l) => l.trim());
      if (lines.length > REJECTED_LOG_CAP) {
        const kept = lines.slice(-REJECTED_LOG_CAP).join("\n") + "\n";
        const tmp = `${p}.tmp.${process.pid}.${Date.now()}`;
        fs.writeFileSync(tmp, kept, { encoding: "utf-8", mode: 0o600 });
        fs.renameSync(tmp, p);
      }
    } catch {
      /* rotation is best-effort — append already landed */
    }
  } catch {
    /* a rejection log can NEVER throw into the capture path */
  }
}

/**
 * Read all rejected correction candidates for a project, oldest-first (file
 * order). Returns [] when no log exists — never throws. Skips malformed lines.
 */
export function readRejectedCorrections(project: string): RejectedCorrectionRecord[] {
  const p = rejectedPath(project);
  if (!fs.existsSync(p)) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(p, "utf-8");
  } catch {
    return [];
  }
  const out: RejectedCorrectionRecord[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed) as RejectedCorrectionRecord;
      if (rec && typeof rec.rule === "string" && typeof rec.reason === "string") {
        out.push(rec);
      }
    } catch {
      /* skip malformed line */
    }
  }
  return out;
}

export interface RejectedStats {
  project: string;
  discarded: number;
  /** Discard rate = discarded / (discarded + accepted). undefined if accepted unknown. */
  rate?: number;
  /** Accepted count if known (e.g. from readCorrections). */
  accepted?: number;
  /** Reasons sorted by descending count. */
  top_reasons: Array<{ reason: string; count: number }>;
}

/**
 * Aggregate the rejected log into discard count + per-reason breakdown. When
 * `acceptedCount` is supplied the discard RATE is computed too. Read-only.
 */
export function getRejectedStats(project: string, acceptedCount?: number): RejectedStats {
  const rows = readRejectedCorrections(project);
  const byReason = new Map<string, number>();
  for (const r of rows) {
    byReason.set(r.reason, (byReason.get(r.reason) ?? 0) + 1);
  }
  const top_reasons = [...byReason.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count);
  const discarded = rows.length;
  const denom = acceptedCount !== undefined ? discarded + acceptedCount : undefined;
  return {
    project,
    discarded,
    accepted: acceptedCount,
    rate: denom && denom > 0 ? Number((discarded / denom).toFixed(4)) : undefined,
    top_reasons,
  };
}

/**
 * Internal: bucket _outcomes.jsonl events per correction id, keeping only the
 * lines for which `keep(localDay)` returns true. `localDay` is the event's
 * local-TZ date (`sv` locale → YYYY-MM-DD), matching the 1/day guards elsewhere.
 * Returns an empty Map when no log exists — never throws.
 *
 * This is the single parsing core shared by readOutcomesForToday /
 * readOutcomesBefore / readOutcomesOnDate so all three agree on date handling.
 */
function bucketOutcomesBy(
  project: string,
  keep: (localDay: string) => boolean,
): Map<string, Set<CorrectionOutcome["kind"]>> {
  const map = new Map<string, Set<CorrectionOutcome["kind"]>>();
  const p = outcomesPath(project);
  if (!fs.existsSync(p)) return map;
  let raw: string;
  try {
    raw = fs.readFileSync(p, "utf-8");
  } catch {
    return map;
  }
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let evt: CorrectionOutcome;
    try {
      evt = JSON.parse(trimmed) as CorrectionOutcome;
    } catch {
      continue; // skip malformed lines
    }
    if (!evt || !evt.correction_id || !evt.at) continue;
    let day: string;
    try {
      day = new Date(evt.at).toLocaleDateString("sv");
    } catch {
      continue;
    }
    if (!keep(day)) continue;
    let set = map.get(evt.correction_id);
    if (!set) {
      set = new Set<CorrectionOutcome["kind"]>();
      map.set(evt.correction_id, set);
    }
    set.add(evt.kind);
  }
  return map;
}

/**
 * Wave 5 — single source for "what outcomes already fired today" across the
 * predict / check-action / session-start / session-end call sites. Reads the
 * _outcomes.jsonl audit trail and buckets today's events (local-TZ) per
 * correction id. Returns an empty Map when no log exists — never throws.
 *
 * Local-TZ date (`sv` locale → YYYY-MM-DD) matches the 1/day guards elsewhere
 * (session-start/session-end) so "today" agrees across all four readers.
 */
export function readOutcomesForToday(project: string): Map<string, Set<CorrectionOutcome["kind"]>> {
  const todayStr = new Date().toLocaleDateString("sv");
  return bucketOutcomesBy(project, (day) => day === todayStr);
}

/**
 * Loop 3 — bucket outcome events recorded STRICTLY BEFORE a given ISO/date
 * cutoff (local-TZ day comparison). Mirrors readOutcomesForToday but with an
 * explicit date arg, so the cross-day predict_hit path can ask "was this risk
 * already PREDICTED on an earlier day?" without depending on today's bucket.
 *
 * `isoCutoff` may be a full ISO timestamp or a YYYY-MM-DD date; only its
 * local-TZ day is used. An event on the SAME day as the cutoff is EXCLUDED
 * (strictly-before) — this is what keeps a same-session/same-day prediction
 * from ever counting as a cross-day hit.
 */
export function readOutcomesBefore(
  project: string,
  isoCutoff: string,
): Map<string, Set<CorrectionOutcome["kind"]>> {
  let cutoffDay: string;
  try {
    cutoffDay = new Date(isoCutoff).toLocaleDateString("sv");
  } catch {
    return new Map();
  }
  return bucketOutcomesBy(project, (day) => day < cutoffDay);
}

/**
 * Loop 3 — bucket outcome events recorded ON a specific local-TZ day. Mirrors
 * readOutcomesForToday but with an explicit date arg (for replaying a past day
 * in tests / offline analysis). `isoDate` may be a full ISO timestamp or a
 * YYYY-MM-DD date; only its local-TZ day is used.
 */
export function readOutcomesOnDate(
  project: string,
  isoDate: string,
): Map<string, Set<CorrectionOutcome["kind"]>> {
  let onDay: string;
  try {
    onDay = new Date(isoDate).toLocaleDateString("sv");
  } catch {
    return new Map();
  }
  return bucketOutcomesBy(project, (day) => day === onDay);
}

/**
 * Read all outcome events for a project from _outcomes.jsonl, bucketed by correction_id.
 * Returns a Map: correction_id → Set of all outcome kinds ever recorded for that id.
 * Never throws — returns an empty Map on any fs/parse error.
 *
 * Used by getCorrectionKPIs to compute C3 verdict-coverage metrics without
 * duplicating the outcomes log parsing logic.
 */
export function readAllOutcomeKinds(project: string): Map<string, Set<CorrectionOutcome["kind"]>> {
  return bucketOutcomesBy(project, () => true);
}

/**
 * C3b — Dream fallback audit: corrections retrieved on a given date whose
 * verdict is still UNKNOWN (no heeded/recurred/not_triggered outcome).
 *
 * The dream job calls this to discover which corrections to audit overnight.
 * A correction appears here when:
 *   - It was retrieved on `date` (has a `retrieved` outcome event on that day), AND
 *   - It has no heeded, recurred, or not_triggered outcome on that day.
 *
 * Returned records include the correction's journal file paths for that date
 * so the dream agent can read context before recording a verdict.
 *
 * @param project - project slug
 * @param date    - YYYY-MM-DD local date to audit (default: yesterday)
 */
export interface UnknownVerdictCandidate {
  id: string;
  rule: string;
  severity: "p0" | "p1";
  tags: string[];
  /** Local-TZ date on which the correction was retrieved (matches `date` param). */
  retrieved_date: string;
  /** Journal file paths for that date (may be empty if no journal written yet). */
  journal_file_paths: string[];
}

export function listUnknownVerdicts(
  project: string,
  date?: string,
): UnknownVerdictCandidate[] {
  // Default to yesterday
  const targetDay: string = (() => {
    if (date) {
      try {
        return new Date(date).toLocaleDateString("sv");
      } catch {
        return new Date(Date.now() - 86400000).toLocaleDateString("sv");
      }
    }
    return new Date(Date.now() - 86400000).toLocaleDateString("sv");
  })();

  // Parse ALL outcomes for this project (not just today's) to bucket by day
  const outcomesFile = outcomesPath(project);
  if (!fs.existsSync(outcomesFile)) return [];

  let raw: string;
  try {
    raw = fs.readFileSync(outcomesFile, "utf-8");
  } catch {
    return [];
  }

  // Bucket by correction_id → Set of kinds on targetDay
  const retrievedOnDate = new Set<string>();
  const coveredOnDate = new Set<string>(); // heeded | recurred | not_triggered

  const COVERED_KINDS = new Set<CorrectionOutcome["kind"]>(["heeded", "recurred", "not_triggered"]);

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let evt: CorrectionOutcome;
    try {
      evt = JSON.parse(trimmed) as CorrectionOutcome;
    } catch {
      continue;
    }
    if (!evt || !evt.correction_id || !evt.at || !evt.kind) continue;
    let day: string;
    try {
      day = new Date(evt.at).toLocaleDateString("sv");
    } catch {
      continue;
    }
    if (day !== targetDay) continue;
    if (evt.kind === "retrieved") retrievedOnDate.add(evt.correction_id);
    if (COVERED_KINDS.has(evt.kind)) coveredOnDate.add(evt.correction_id);
  }

  // Unknown = retrieved on targetDay but NOT covered on targetDay
  const unknownIds = [...retrievedOnDate].filter((id) => !coveredOnDate.has(id));
  if (unknownIds.length === 0) return [];

  // Resolve correction records
  const allCorrections = readCorrections(project);
  const recordById = new Map(allCorrections.map((r) => [r.id, r]));

  // Resolve journal file paths for targetDay — reuse paths.ts's journalDir
  // (was a local re-derivation of the old sanitizer, same divergence risk
  // fixed in correctionsDir above).
  const jDir = journalDir(project);
  const journalPaths: string[] = [];
  if (fs.existsSync(jDir)) {
    try {
      const files = fs.readdirSync(jDir);
      for (const f of files) {
        if (
          f.endsWith(".md") &&
          f !== "index.md" &&
          !f.includes("-log.md") &&
          !f.includes("--capture--") &&
          f.startsWith(targetDay)
        ) {
          journalPaths.push(path.join(jDir, f));
        }
      }
    } catch {
      // non-fatal
    }
  }

  const results: UnknownVerdictCandidate[] = [];
  for (const id of unknownIds) {
    const rec = recordById.get(id);
    if (!rec) continue; // orphan — no current record; skip
    results.push({
      id: rec.id,
      rule: rec.rule,
      severity: rec.severity,
      tags: rec.tags ?? [],
      retrieved_date: targetDay,
      journal_file_paths: journalPaths,
    });
  }
  return results;
}

/**
 * Aggregate KPIs over all corrections for a project — the "is this learning loop working?" view.
 * C3 (2026-07-03): adds verdict_coverage, triggered_count, unknown_count, not_triggered_count.
 *
 * PERF (2026-07-27): accepts an optional `preloaded` array of records already
 * returned by a prior `readCorrections()` call, to avoid a redundant directory
 * scan when the caller (e.g. session_start) already has them in memory. Same
 * contract as readActiveCorrections/readP0Corrections above.
 */
export function getCorrectionKPIs(project: string, preloaded?: CorrectionRecord[]): CorrectionKPI {
  const all = preloaded ?? readCorrections(project);
  const active = all.filter((r) => r.active !== false);
  let retrieved = 0;
  let heeded = 0;
  let recurred = 0;
  let notViolated = 0;
  const noise: CorrectionKPI["noise_candidates"] = [];
  const hot: CorrectionKPI["high_signal"] = [];
  // v4 W2 — decay_class/confidence breakdown, ANNOTATION ONLY (see the
  // CorrectionKPI field docs). Pre-seed every enum key at 0 so callers never
  // need an `?? 0` guard, then tally alongside the existing single pass over
  // `all` rather than a second loop.
  const byDecayClass: Record<DecayClass, number> = { static: 0, slow: 0, volatile: 0 };
  const byConfidence: Record<Confidence, number> = { high: 0, medium: 0, low: 0 };

  for (const r of all) {
    retrieved += r.retrieved_count ?? 0;
    heeded += r.heeded_count ?? 0;
    recurred += r.recurrence_count ?? 0;
    // Heed-rate credit model Option A (2026-08-29): summed for VISIBILITY
    // only — NEVER folded into heeded/recurred/precision above.
    notViolated += r.not_violated_count ?? 0;
    byDecayClass[decayClassOf(r)]++;
    byConfidence[effectiveConfidenceOf(r)]++;
    const p = r.precision ?? null;
    const ret = r.retrieved_count ?? 0;
    if (p !== null && ret >= 3 && p < 0.3) {
      noise.push({ id: r.id, rule: r.rule, precision: p });
    }
    if (p !== null && ret >= 3 && p >= 0.8) {
      hot.push({ id: r.id, rule: r.rule, precision: p, retrieved: ret });
    }
  }

  const nowMs = Date.now();
  const stale: CorrectionKPI["stale_candidates"] = [];
  for (const r of active) {
    if (isStaleCorrection(r, nowMs)) {
      stale.push({ id: r.id, rule: r.rule, last_seen: r.last_retrieved ?? r.last_outcome ?? r.date });
    }
  }

  // C3: verdict_coverage — CANONICAL DEFINITION, mirrored verbatim by
  // buildVerdictLedger in scripts/eval/rmr-report.mjs. Change one → change both
  // (cross-consistency test: c3-heed-instrumentation.test.mjs asserts they agree).
  //   injected  = CURRENT correction records with retrieved_count > 0
  //   covered   = injected ids whose outcome kinds include heeded | recurred | not_triggered
  //   verdict_coverage = covered / injected   (bounded [0,1] by construction —
  //   per-id membership, not per-verdict counting; orphan outcome ids whose
  //   record no longer exists are dropped, they can never inflate the numerator)
  const allOutcomeKinds = readAllOutcomeKinds(project);
  const injectedIds = new Set<string>(all.filter((r) => (r.retrieved_count ?? 0) > 0).map((r) => r.id));
  let coveredIds = 0;
  for (const id of injectedIds) {
    const kinds = allOutcomeKinds.get(id);
    if (kinds && (kinds.has("heeded") || kinds.has("recurred") || kinds.has("not_triggered"))) {
      coveredIds++;
    }
  }
  // Informational counters stay GLOBAL (all outcome ids, orphans included) —
  // they are observability tallies, not coverage-numerator components.
  let triggeredCount = 0;
  let unknownCount = 0;
  let notTriggeredCount = 0;
  for (const kinds of allOutcomeKinds.values()) {
    if (kinds.has("triggered")) triggeredCount++;
    if (kinds.has("unknown")) unknownCount++;
    if (kinds.has("not_triggered")) notTriggeredCount++;
  }
  const injectedCount = injectedIds.size;
  const verdictCoverage = injectedCount > 0 ? Number((coveredIds / injectedCount).toFixed(4)) : null;

  return {
    project,
    total: all.length,
    active: active.length,
    retrieved,
    heeded,
    recurred,
    precision: retrieved > 0 ? Math.min(1, Number((heeded / retrieved).toFixed(3))) : NaN,
    noise_candidates: noise,
    high_signal: hot,
    stale_candidates: stale,
    verdict_coverage: verdictCoverage,
    triggered_count: triggeredCount,
    unknown_count: unknownCount,
    not_triggered_count: notTriggeredCount,
    not_violated_count: notViolated,
    by_decay_class: byDecayClass,
    by_confidence: byConfidence,
  };
}

export interface NoiseReview {
  /** Low-signal corrections (precision<0.3, retrieved≥3) proposed for archiving. */
  suggestions: Array<{ id: string; rule: string; precision: number }>;
  /** ids actually retracted — non-empty ONLY when auto mode is on. */
  pruned: string[];
  /** Whether this call ran in auto-prune mode. */
  auto: boolean;
}

/**
 * P4: review low-signal corrections for archiving. SUGGEST-ONLY by default —
 * returns candidates and mutates NOTHING. Set AR_CONSOLIDATE_AUTO=1 (or pass
 * { auto: true }) to actually retract them. This mirrors AR's conservative
 * posture: deleting belief is a deliberate act, so the default never mutates;
 * an explicit human (or opt-in flag) triggers the retraction.
 */
export async function reviewNoiseCorrections(project: string, opts?: { auto?: boolean }): Promise<NoiseReview> {
  const auto = opts?.auto ?? (process.env.AR_CONSOLIDATE_AUTO === "1");
  const suggestions = getCorrectionKPIs(project).noise_candidates;
  const pruned: string[] = [];
  if (auto) {
    for (const c of suggestions) {
      const res = await retractCorrection(project, c.id, "auto-pruned: low signal (precision<0.3, retrieved≥3)");
      if (res.success) pruned.push(c.id);
    }
  }
  return { suggestions, pruned, auto };
}

/**
 * P5: order corrections for surfacing when a cap applies. Today P0s are surfaced
 * `slice(0, 10)` in newest-first FILENAME order — so when a project has >10 P0s
 * the ones that survive are arbitrary (just the most-recently-dated). This ranks
 * by a composite LOCAL score (NO key, NO network) so the most authoritative +
 * evidence-backed + recently-relevant rules win the cap:
 *   severity (p0 always above p1) ≫ proof_confidence ≫ recency ≫ proof_count.
 * Deterministic and stable; pure (Date.now only for recency decay).
 *
 * v4 W2 (2026-07-02 field-design-options.md §E, "rankCorrections() confidence
 * feed — Option B") — the returned records are additionally annotated with a
 * computed `decay_class` (`decayClassOf`) and effective `confidence`
 * (`effectiveConfidenceOf`). Both are attached AFTER `scoreOf`/`sort` have
 * fully decided the ORDER — neither field is read inside `scoreOf`, so this
 * is pure annotation on the output, never an input to the ranking formula
 * (ASSERT_INVARIANT: order is byte-identical to the pre-annotation behavior;
 * see corrections-rank.test.mjs).
 */
export function rankCorrections(records: CorrectionRecord[], limit?: number): RankedCorrection[] {
  const nowMs = Date.now();
  const scoreOf = (r: CorrectionRecord): number => {
    const sev = r.severity === "p0" ? 1 : 0;
    const conf = r.proof_confidence ?? r.weight ?? 0;
    const touch = r.last_retrieved ?? r.last_outcome ?? r.date;
    const t = new Date(touch).getTime();
    const days = Number.isNaN(t) ? 9999 : Math.max(0, (nowMs - t) / (24 * 60 * 60 * 1000));
    const recency = Math.exp(-days / 180); // slow decay, matches knowledge half-life
    const proof = Math.min(1, (r.proof_count ?? 1) / 5);
    // severity dominates the ordering; the rest breaks ties within a severity tier.
    return sev * 100 + conf * 10 + recency * 3 + proof;
  };
  const sorted = [...records].sort((a, b) => scoreOf(b) - scoreOf(a));
  const limited = limit !== undefined ? sorted.slice(0, limit) : sorted;
  // Annotate on a NEW object per record (never mutate the input's elements —
  // same purity guarantee decayClassOf/effectiveConfidenceOf document).
  return limited.map((r) => ({
    ...r,
    decay_class: decayClassOf(r),
    confidence: effectiveConfidenceOf(r),
  }));
}
