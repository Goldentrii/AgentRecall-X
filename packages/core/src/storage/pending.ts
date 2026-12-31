/**
 * Pending-corrections staging store — Fix #2 (dual-channel capture gate,
 * 2026-09-11).
 *
 * Storage: ~/.agent-recall/projects/{project}/corrections/_pending/
 *   {id}.json          — staged captures awaiting review
 *   _rejected.jsonl    — hard-noise drops, cap evictions, TTL expiries, and
 *                        explicit review rejections (append-only, capped)
 *   _resolved.jsonl    — promotion audit trail (append-only, capped)
 * User scope (v3.6): ~/.agent-recall/user/corrections/_pending/, same layout — the
 * USER_SCOPE_PROJECT sentinel routes there through projectSubPath, so nothing below changes.
 *
 * WHY THIS EXISTS: every low-trust capture channel — check()'s legacy STRING
 * human_correction, the CLI hook channel (correction-detector /
 * hook-correction), and session_end insights that fail completeness
 * validation — stages HERE instead of the active corrections ledger. The
 * active ledger is reachable ONLY through check()'s validated STRUCTURED
 * form {rule, why, applies_when} (or an explicit promote of a staged item).
 * Behind the owner gate (hosted server) that form is staged here too, as
 * `check_structured_unconfirmed`, and only confirmPendingCorrection activates.
 *
 * INVARIANTS
 *  - Nothing is silently dropped: a capture either becomes a *.json row here
 *    or an audit line in _rejected.jsonl, always with provenance.
 *  - Pending content NEVER enters the recall corpus, watch_for, session_start
 *    corrections, or any retrieval surface until promoted. Structurally
 *    guaranteed: readCorrections() readdirs the corrections dir non-recursively
 *    and `_pending` is a subdirectory (not a *.json file), so every existing
 *    reader skips it without modification.
 *  - Capped (PENDING_CAP) + TTL'd (PENDING_TTL_DAYS): the staging area can
 *    never grow unbounded; evictions/expiries are logged, not vanished.
 *  - Scrub-on-write: rows are written through corrections.ts's exported
 *    writeRecordAtomic — the SAME scrubForCloud choke point the active
 *    ledger uses (rider R2a) — and filenames derive from the already-scrubbed
 *    rule, mirroring writeCorrection's filename-leak fix.
 *  - Dedupe by DISTILLED rule identity (distillRuleIdentity — CJK-aware):
 *    a verbatim/reworded repeat bumps seen_count on the existing row instead
 *    of fanning out (the ×34 repeat exemplar dedupes to one row). seen_count
 *    is a pending-side visibility counter ONLY — it is never copied into
 *    proof_count on promote (proof accrual restarts from the active ledger's
 *    own consolidation rules).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { ensureDir } from "./fs-utils.js";
import { byteCap, sanitizeName } from "./sanitize.js";
import { projectSubPath, isUserScopeProject } from "./paths.js";
import { toCredentialRef, credentialKeyOf, type CredentialRef } from "../types.js";
import { withLock } from "./filelock.js";
import { scrubForCloud, stringifyScrubbed } from "./content-guard.js";
import {
  detectSeverity,
  distillRuleIdentity,
  dropHardNoise,
  isLikelyRealCorrection,
  readActiveCorrections,
  readOutcomeEventsByCorrection,
  recordOutcome,
  splitSentences,
  stripInterjections,
  writeRecordAtomic,
  type CorrectionRecord,
} from "./corrections.js";
import { OWNER_RECORRECTION_PREFIX } from "./heed-tiers.js";
import { HAN_CHAR_RE, tokenizeWords } from "../helpers/tokenize.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Hard cap on staged rows per project — oldest are evicted (logged) beyond it. */
export const PENDING_CAP = 200;

/** Days a staged row may await review before it expires (logged, pruned). */
export const PENDING_TTL_DAYS = 14;

/** Cap for the append-only audit logs — mirrors corrections.ts's REJECTED_LOG_CAP. */
const AUDIT_LOG_CAP = 2000;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PendingKind = "correction" | "insight";

export type PendingChannel =
  | "check_string"               // check() legacy string human_correction
  | "check_structured_incomplete" // structured form that failed completeness
  | "check_structured_unconfirmed" // COMPLETE structured form from an agent channel, awaiting the owner (owner gate)
  | "hook"                        // CLI hook-correction channel
  | "session_end_insight"         // session_end insight that failed completeness
  // v3.6.1: an agent-craft outbox `premise_error` lesson (ar corrections ingest-craft).
  // A PARTIAL capture like "hook": approved only through the normal owner review
  // (check() structured form + pending_id) — never the by-id approval semantics
  // of `check_structured_unconfirmed`.
  | "craft_premise";

export interface PendingRecord {
  id: string;
  ts: string;          // ISO — first seen
  last_seen: string;   // ISO — most recent repeat
  seen_count: number;  // visibility counter; NEVER proof_count
  project: string;
  kind: PendingKind;
  /** Optional rule subtype carried onto CorrectionRecord.kind on activation (defaults to "correction"). */
  rule_kind?: "correction" | "principle";
  /** Optional decision trade-off carried onto CorrectionRecord.tradeoff on activation. */
  tradeoff?: string;
  channel: PendingChannel;
  rule: string;        // title/rule slice (scrubbed)
  context: string;     // full captured text / evidence (scrubbed)
  severity: "p0" | "p1"; // stamped with the same classifier a direct capture gets
  applies_when?: string[];
  reason: string;      // why this is pending, not active
  /** Owner gate rows only: proposalDigest(context, applies_when), fixed for the life of the row. */
  digest?: string;
  /**
   * Hosted server: the credential (an opaque id, never a token) of the agent that first
   * proposed this row. Carried onto the active correction when the owner approves it. Absent on
   * rows from before the field existed and on rows not written by a hosted agent request.
   */
  authored_by?: CredentialRef;
  provenance: { source: string; mode: "told" | "observed" };
  /**
   * v3.6 Wave 2 — "user" on a row staged in the user scope (`<root>/user/corrections/_pending/`): approving it
   * activates a rule for every project. Stamped by stagePendingCorrection when staging to the user-scope
   * sentinel. Absent = project scope (every row before v3.6).
   */
  scope?: "user";
}

export interface StagePendingInput {
  kind: PendingKind;
  /** Optional rule subtype carried onto CorrectionRecord.kind on activation (defaults to "correction"). */
  rule_kind?: "correction" | "principle";
  /** Optional decision trade-off carried onto CorrectionRecord.tradeoff on activation. */
  tradeoff?: string;
  channel: PendingChannel;
  /** Full captured text (becomes `context`; `rule` derives from it unless given). */
  text: string;
  /** Explicit title/rule (insights pass their title). */
  rule?: string;
  /** Keep `rule` whole instead of cutting it to 100 characters (owner-gate proposals, already length-capped). */
  keepWholeRule?: boolean;
  applies_when?: string[];
  /** Why this capture is pending (validation failures, "string form", ...). */
  reason: string;
  /** Provenance source — session id / hook name. Defaults to the channel. */
  source?: string;
  /** Severity decided by the caller; default classifies rule + text. */
  severity?: "p0" | "p1";
  /** Credential id ("token:<id>") of the proposing agent (see PendingRecord.authored_by). A malformed value is dropped. */
  authoredBy?: string;
}

export interface StagePendingResult {
  staged: boolean;
  id?: string;
  /** True when the capture folded into an existing staged row (seen_count++). */
  merged?: boolean;
  /** True when the capture was hard-noise and went straight to _rejected.jsonl. */
  rejected?: boolean;
  reason?: string;
}

export interface ResolvePendingResult {
  success: boolean;
  error?: string;
  record?: PendingRecord;
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

export function pendingDir(project: string): string {
  return path.join(projectSubPath(project, "corrections"), "_pending");
}

function rejectedLogPath(project: string): string {
  return path.join(pendingDir(project), "_rejected.jsonl");
}

function resolvedLogPath(project: string): string {
  return path.join(pendingDir(project), "_resolved.jsonl");
}

// ---------------------------------------------------------------------------
// Audit logs — append-only, capped, never throw
// ---------------------------------------------------------------------------

function appendAuditLine(logPath: string, row: Record<string, unknown>): void {
  try {
    ensureDir(path.dirname(logPath));
    fs.appendFileSync(logPath, stringifyScrubbed(row) + "\n", "utf-8");
    // Best-effort rotation, mirroring corrections.ts's _rejected.jsonl cap.
    const raw = fs.readFileSync(logPath, "utf-8");
    const lines = raw.split("\n").filter(Boolean);
    if (lines.length > AUDIT_LOG_CAP) {
      fs.writeFileSync(logPath, lines.slice(-AUDIT_LOG_CAP).join("\n") + "\n", "utf-8");
    }
  } catch {
    // An audit write can NEVER throw into a capture/read path.
  }
}

function logPendingRejection(
  project: string,
  detail: { rule: string; context?: string; reason: string; channel: string; id?: string },
): void {
  appendAuditLine(rejectedLogPath(project), {
    ts: new Date().toISOString(),
    project,
    id: detail.id,
    rule: detail.rule,
    ...(detail.context && detail.context !== detail.rule ? { context: detail.context } : {}),
    reason: detail.reason,
    channel: detail.channel,
  });
}

// ---------------------------------------------------------------------------
// Read / prune
// ---------------------------------------------------------------------------

function readPendingRaw(project: string, strict = false): Array<{ file: string; record: PendingRecord }> {
  const dir = pendingDir(project);
  if (!fs.existsSync(dir)) return [];
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch (err) {
    if (strict) throw err;
    return [];
  }
  const out: Array<{ file: string; record: PendingRecord }> = [];
  for (const file of files) {
    if (!file.endsWith(".json") || file.startsWith("_")) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, file), "utf-8")) as PendingRecord;
      if (parsed && typeof parsed.id === "string") out.push({ file, record: parsed });
    } catch {
      // skip malformed — never throw from a read helper
    }
  }
  return out;
}

function isExpired(record: PendingRecord, nowMs: number): boolean {
  const t = new Date(record.last_seen ?? record.ts).getTime();
  if (Number.isNaN(t)) return false;
  return nowMs - t > PENDING_TTL_DAYS * 24 * 60 * 60 * 1000;
}

/**
 * TTL + cap sweep. Expired rows and cap overflow (oldest-first by last_seen)
 * are removed from disk and logged to _rejected.jsonl — pruned, never vanished.
 * Best-effort: any error leaves the store as-is.
 */
function prunePending(project: string, nowMs: number = Date.now()): void {
  try {
    const dir = pendingDir(project);
    const all = readPendingRaw(project);

    const keep: Array<{ file: string; record: PendingRecord }> = [];
    for (const entry of all) {
      if (isExpired(entry.record, nowMs)) {
        logPendingRejection(project, {
          id: entry.record.id,
          rule: entry.record.rule,
          reason: `pending TTL expired (>${PENDING_TTL_DAYS}d without review)`,
          channel: entry.record.channel,
        });
        try { fs.unlinkSync(path.join(dir, entry.file)); } catch { /* best effort */ }
      } else {
        keep.push(entry);
      }
    }

    if (keep.length > PENDING_CAP) {
      keep.sort((a, b) =>
        new Date(a.record.last_seen ?? a.record.ts).getTime() -
        new Date(b.record.last_seen ?? b.record.ts).getTime());
      const evict = keep.slice(0, keep.length - PENDING_CAP);
      for (const entry of evict) {
        logPendingRejection(project, {
          id: entry.record.id,
          rule: entry.record.rule,
          reason: `pending cap evicted (store held >${PENDING_CAP} rows)`,
          channel: entry.record.channel,
        });
        try { fs.unlinkSync(path.join(dir, entry.file)); } catch { /* best effort */ }
      }
    }
  } catch {
    // pruning must never break a capture or a session_start read
  }
}

/**
 * List staged rows, newest (last_seen) first. Runs the TTL/cap sweep first so
 * a reader never sees an expired row. Never throws, unless `strict`: then a lock
 * or directory read failure is thrown instead of looking like an empty queue
 * (the owner's review page must not say "nothing waiting" when it could not look).
 */
export async function listPendingCorrections(project: string, opts: { strict?: boolean } = {}): Promise<PendingRecord[]> {
  const run = () => withLock(`pending-${project}`, () => {
    prunePending(project);
    return readPendingRaw(project, opts.strict === true)
      .map((e) => e.record)
      .sort((a, b) =>
        new Date(b.last_seen ?? b.ts).getTime() - new Date(a.last_seen ?? a.ts).getTime());
  });
  if (opts.strict === true) return run();
  try {
    return await run();
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Stage
// ---------------------------------------------------------------------------

/** Hex length of proposalDigest: 128 bits, so finding other content for a GIVEN digest is not feasible. */
export const PROPOSAL_DIGEST_HEX = 32;

/**
 * Owner gate — digest of exactly what approving a staged proposal activates:
 * the stored context (rule + why) and applies_when. It is stored on the row
 * AND is the tail of the row's id (proposalIdMatchesDigest), so the id the
 * owner approves names that content and nothing else.
 */
export function proposalDigest(
  context: string,
  appliesWhen: string[] | undefined,
  ruleKind?: "correction" | "principle",
  tradeoff?: string,
): string {
  const rk = ruleKind === "principle" ? "principle" : undefined;
  const tr = typeof tradeoff === "string" && tradeoff.length > 0 ? tradeoff : undefined;
  // Backward compatible: ordinary corrections with no tradeoff hash the exact legacy 2-tuple.
  const payload = rk || tr
    ? [context, appliesWhen ?? [], rk ?? "correction", tr ?? ""]
    : [context, appliesWhen ?? []];
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, PROPOSAL_DIGEST_HEX);
}

/** True when `id` is an owner-gate proposal id carrying exactly `digest`. */
export function proposalIdMatchesDigest(id: string, digest: string): boolean {
  return digest.length === PROPOSAL_DIGEST_HEX && id.endsWith(`-${digest}`);
}

function pendingSlug(scrubbedRule: string): string {
  return byteCap(sanitizeName(stripInterjections(scrubbedRule) || scrubbedRule || "pending", 32), 32)
    .replace(/-+$/g, "") || "pending";
}

function pendingId(date: string, scrubbedRule: string, identity: string): string {
  const hash = crypto.createHash("sha256").update(identity || scrubbedRule).digest("hex").slice(0, 6);
  return `${date}--${pendingSlug(scrubbedRule)}-${hash}`;
}

/**
 * Owner gate — id of a complete proposal: it ends in the FULL content digest.
 * (pendingId's 6-hex tail is only 24 bits: with the rule text fixed, a why
 * that collides with a row the owner already saw takes seconds to find, and
 * the write would have replaced that row under the id the owner approves.)
 */
function proposalId(date: string, scrubbedRule: string, digest: string): string {
  return `${date}--${pendingSlug(scrubbedRule)}-${digest}`;
}

/**
 * Stage a capture into _pending/. Hard-noise input (corrections.ts's
 * dropHardNoise floor, checked on rule AND context) goes straight to
 * _rejected.jsonl with provenance — it is not worth a review row, but it is
 * never silently dropped. Repeats (same distilled rule identity, same kind)
 * fold into the existing row (seen_count++).
 */
export async function stagePendingCorrection(project: string, input: StagePendingInput): Promise<StagePendingResult> {
  const contextRaw = (input.text ?? "").trim();
  const wholeRule = input.keepWholeRule && input.rule !== undefined;
  const cut = (s: string): string => (wholeRule ? s : s.slice(0, 100)).trim();
  const source = input.rule ?? splitSentences(contextRaw)[0] ?? contextRaw;

  // The noise gate below judges the original text; the stored rule is scrubbed
  // BEFORE the cut, because half a secret is no longer recognised as one.
  const ruleRaw = cut(source);
  const rule = cut(scrubForCloud(source));
  const context = scrubForCloud(contextRaw);

  if (!dropHardNoise(ruleRaw) && !dropHardNoise(contextRaw)) {
    const reason = `hard-noise capture (${input.reason})`;
    logPendingRejection(project, { rule: context.length > rule.length ? context : rule, reason, channel: input.channel });
    return { staged: false, rejected: true, reason };
  }

  try {
    return await withLock(`pending-${project}`, (): StagePendingResult => {
      const dir = pendingDir(project);
      ensureDir(dir);

      const now = new Date();
      const nowISO = now.toISOString();
      const date = nowISO.slice(0, 10);
      const identity = distillRuleIdentity(rule);

      // Dedupe by distilled identity (same kind) — repeats gain visibility, not
      // rows. Review fix (2026-09-11, HIGH-2 guard): an EMPTY identity (rule
      // made entirely of stripped symbols) must never match anything — without
      // this, distinct symbol-only captures would fold into one row.
      //
      // Owner gate: a `check_structured_unconfirmed` row is a proposal the
      // owner approves BY ID, so its content must never change under that id.
      // Such a row is keyed by a digest of exactly what would be activated
      // (context + applies_when): an identical re-submission bumps seen_count,
      // anything else — even one flipped symbol that distills to the same
      // identity ("coverage < 80%" vs "> 80%") — becomes its OWN row with its
      // own id. A complete proposal retires earlier PARTIAL captures of the same
      // rule (string form, hook) instead of rewriting them in place.
      const complete = input.channel === "check_structured_unconfirmed";
      const appliesWhen = input.applies_when && input.applies_when.length > 0
        ? input.applies_when.map((t) => scrubForCloud(t))
        : undefined;
      const tradeoff = typeof input.tradeoff === "string" && input.tradeoff.trim()
        ? scrubForCloud(input.tradeoff.trim())
        : undefined;
      const ruleKind = input.rule_kind === "principle" ? "principle" : undefined;
      const digest = complete ? proposalDigest(context, appliesWhen, ruleKind, tradeoff) : undefined;
      const retire: Array<{ file: string; record: PendingRecord }> = [];
      for (const entry of identity ? readPendingRaw(project) : []) {
        if (entry.record.kind !== input.kind) continue;
        if (distillRuleIdentity(entry.record.rule) !== identity) continue;
        const entryComplete = entry.record.channel === "check_structured_unconfirmed";
        if (complete && entryComplete && entry.record.digest !== digest) continue; // different content: separate row
        if (complete && !entryComplete) { retire.push(entry); continue; }
        // Two credentials proposing the same rule: neither is its single author any more.
        const { authored_by: first, ...rest } = entry.record;
        const sameAuthor = credentialKeyOf(first) === credentialKeyOf(toCredentialRef(input.authoredBy));
        const merged: PendingRecord = {
          ...rest,
          ...(first && sameAuthor ? { authored_by: first } : {}),
          seen_count: (entry.record.seen_count ?? 1) + 1,
          last_seen: nowISO,
        };
        writeRecordAtomic(path.join(dir, entry.file), merged);
        return { staged: true, merged: true, id: merged.id };
      }

      // NEVER overwrite a staged row. Reaching an occupied id here means the
      // dedupe loop above did not claim it, i.e. the file holds DIFFERENT
      // content under the id this capture maps to.
      //  - complete proposal: the id carries the full digest, so this is a
      //    digest collision or a file planted/edited on disk. Refuse; the row
      //    the owner may already have read stays exactly as it is.
      //  - partial capture: a 24-bit hash clash between unrelated captures.
      //    Take the next free suffix; both rows are kept.
      let id = complete ? proposalId(date, rule, digest!) : pendingId(date, rule, identity);
      if (fs.existsSync(path.join(dir, `${id}.json`))) {
        if (complete) {
          const reason = `staging refused: id ${id} is already taken by different content`;
          logPendingRejection(project, { id, rule, reason, channel: input.channel });
          return { staged: false, reason };
        }
        let n = 2;
        while (fs.existsSync(path.join(dir, `${id}-${n}.json`))) n++;
        id = `${id}-${n}`;
      }

      const record: PendingRecord = {
        id,
        ts: nowISO,
        last_seen: nowISO,
        seen_count: 1,
        project,
        kind: input.kind,
        ...(ruleKind ? { rule_kind: ruleKind } : {}),
        ...(tradeoff ? { tradeoff } : {}),
        channel: input.channel,
        rule,
        context,
        // Same severity classifier a direct capture would get (S-M1 twin:
        // the classifier sees ONLY what the caller scoped into `text`). A
        // caller that knows better (the owner gate classifies the full rule,
        // never the why) passes `severity`.
        severity: input.severity ?? detectSeverity(`${ruleRaw} ${contextRaw}`),
        ...(appliesWhen ? { applies_when: appliesWhen } : {}),
        ...(digest ? { digest } : {}),
        ...(toCredentialRef(input.authoredBy) ? { authored_by: toCredentialRef(input.authoredBy) } : {}),
        reason: input.reason,
        provenance: { source: input.source ?? input.channel, mode: "told" },
        ...(isUserScopeProject(project) ? { scope: "user" as const } : {}),
      };

      writeRecordAtomic(path.join(dir, `${record.id}.json`), record);
      for (const old of retire) {
        if (old.record.id === record.id) continue;
        try {
          fs.unlinkSync(path.join(dir, old.file));
          logPendingRejection(project, {
            id: old.record.id,
            rule: old.record.rule,
            reason: `superseded by complete proposal ${record.id}`,
            channel: old.record.channel,
          });
        } catch { /* best effort: a leftover partial row is harmless */ }
      }
      prunePending(project);
      return { staged: true, merged: false, id: record.id };
    }).then((res) => {
      // Funnel: a NEW complete proposal awaiting the owner (a re-submission merges, not counted twice).
      if (input.channel === "check_structured_unconfirmed" && res.staged && res.merged === false) emitReviewFunnel("proposed");
      return res;
    });
  } catch (err) {
    // Staging must never throw into check()/session_end/hook paths — but the
    // failure is still not silent: log it to the audit trail if possible.
    const reason = `staging failed: ${err instanceof Error ? err.message : String(err)}`;
    logPendingRejection(project, { rule, reason, channel: input.channel });
    return { staged: false, reason };
  }
}

// ---------------------------------------------------------------------------
// Resolve (promote / reject)
// ---------------------------------------------------------------------------

/**
 * Resolve a staged row by id. "promote" removes the row and writes a
 * promotion audit line (the ACTIVE write itself is the caller's job — check()
 * runs the validated structured write first, then resolves). "reject" removes
 * the row and appends it to _rejected.jsonl with the reviewer's reason.
 *
 * `detail.refuse` runs under the lock on the row about to be resolved; a
 * returned string leaves the row untouched and becomes the error. The owner
 * gate uses it so an agent channel can only discard partial captures, never a
 * proposal that is waiting for the owner.
 */
export async function resolvePendingCorrection(
  project: string,
  id: string,
  action: "promote" | "reject",
  detail?: { reason?: string; correction_id?: string; refuse?: (row: PendingRecord) => string | undefined },
): Promise<ResolvePendingResult> {
  try {
    return await withLock(`pending-${project}`, (): ResolvePendingResult => {
      const dir = pendingDir(project);
      const entry = readPendingRaw(project).find((e) => e.record.id === id);
      if (!entry) {
        return { success: false, error: `pending correction not found: ${id}` };
      }
      const refused = detail?.refuse?.(entry.record);
      if (refused) return { success: false, error: refused };
      try {
        fs.unlinkSync(path.join(dir, entry.file));
      } catch (err) {
        return { success: false, error: `could not remove pending row: ${err instanceof Error ? err.message : String(err)}` };
      }
      if (action === "promote") {
        appendAuditLine(resolvedLogPath(project), {
          ts: new Date().toISOString(),
          project,
          id,
          action: "promoted",
          correction_id: detail?.correction_id,
          rule: entry.record.rule,
        });
      } else {
        logPendingRejection(project, {
          id,
          rule: entry.record.rule,
          reason: detail?.reason ?? "rejected at review",
          channel: entry.record.channel,
        });
      }
      return { success: true, record: entry.record };
    }).then((res) => {
      // Funnel: only a proposal that was awaiting the owner is an approval / rejection.
      if (res.success && res.record?.channel === "check_structured_unconfirmed") {
        emitReviewFunnel(action === "promote" ? "approved" : "rejected");
      }
      return res;
    });
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------------------
// v3.6 Wave 5 — review funnel (counts only) and E3 owner re-correction
// ---------------------------------------------------------------------------

/**
 * Stages of the owner-approval funnel. COUNTS ONLY: a listener receives the
 * stage name and nothing else — never a rule, an id, a project or a tenant —
 * so a server-wide usage counter can subscribe without any content crossing a
 * tenant boundary. "viewed" is reported by the review surface itself (the
 * hosted /review page); the other three are emitted here.
 */
export type ReviewFunnelStage = "proposed" | "viewed" | "approved" | "rejected";
export const REVIEW_FUNNEL_STAGES: readonly ReviewFunnelStage[] = ["proposed", "viewed", "approved", "rejected"];

const funnelListeners = new Set<(stage: ReviewFunnelStage) => void>();

/** Subscribe to funnel counts. Returns the unsubscribe function. A listener must not throw (it is isolated anyway). */
export function onReviewFunnel(listener: (stage: ReviewFunnelStage) => void): () => void {
  funnelListeners.add(listener);
  return () => { funnelListeners.delete(listener); };
}

/** Emit one funnel count. Never throws into a capture / review path. */
export function emitReviewFunnel(stage: ReviewFunnelStage): void {
  for (const l of funnelListeners) {
    try { l(stage); } catch { /* counting never breaks the caller */ }
  }
}

/**
 * E3 — active rules a newly proposed rule RE-STATES: same distilled identity
 * (the exact key pending dedupe and on-write consolidation use), still active,
 * and already surfaced at least once (`retrieved_count > 0`). A rule that was
 * never shown to the agent cannot have been violated "again" — that is a
 * delivery problem (see phantom-rules.ts), not a recurrence. An empty identity
 * never matches (same guard as the dedupe loops).
 */
export function findRecorrectionTargets(project: string, rule: string, preloaded?: CorrectionRecord[]): CorrectionRecord[] {
  const identity = distillRuleIdentity(rule ?? "");
  if (!identity) return [];
  try {
    return readActiveCorrections(project, preloaded).filter((c) =>
      (c.retrieved_count ?? 0) > 0 && distillRuleIdentity(c.rule) === identity);
  } catch {
    return [];
  }
}

/**
 * E3 — record the human-source strong signal: the owner had to correct a rule
 * the agent had already been shown. One `recurred` outcome per target, evidence
 * prefixed OWNER_RECORRECTION_PREFIX (ADJUDICATED tier in heed-tiers.ts).
 * Deduped to one owner re-correction per rule per local day, so an agent
 * re-submitting the same proposal cannot inflate the violation count.
 * Best-effort: a failure is reported in the return value, never thrown into
 * check().
 */
export async function recordOwnerRecorrection(
  project: string,
  targets: CorrectionRecord[],
  detail: { source: string; session_id?: string; at?: string },
): Promise<{ recorded: string[]; skipped: string[] }> {
  const recorded: string[] = [];
  const skipped: string[] = [];
  if (targets.length === 0) return { recorded, skipped };
  const at = detail.at ?? new Date().toISOString();
  const today = new Date(at).toLocaleDateString("sv");
  let ledger: Map<string, Array<{ kind?: string; evidence?: string; at?: string }>>;
  try {
    ledger = readOutcomeEventsByCorrection(project);
  } catch {
    ledger = new Map();
  }
  for (const t of targets) {
    const already = (ledger.get(t.id) ?? []).some((e) =>
      e.kind === "recurred" &&
      (e.evidence ?? "").toLowerCase().startsWith(OWNER_RECORRECTION_PREFIX) &&
      new Date(e.at ?? "").toLocaleDateString("sv") === today);
    if (already) { skipped.push(t.id); continue; }
    try {
      await recordOutcome({
        correction_id: t.id,
        project,
        kind: "recurred",
        at,
        evidence: `${OWNER_RECORRECTION_PREFIX} owner restated this surfaced rule (${detail.source})`,
        ...(detail.session_id ? { session_id: detail.session_id } : {}),
      });
      recorded.push(t.id);
    } catch {
      skipped.push(t.id);
    }
  }
  return { recorded, skipped };
}

// ---------------------------------------------------------------------------
// Completeness validation — shared by L1 (check structured form) and L2
// (session_end insights)
// ---------------------------------------------------------------------------

export interface CompletenessFailure {
  field: "rule" | "title" | "why" | "evidence" | "applies_when";
  reason: string;
}

export interface CompletenessResult {
  ok: boolean;
  failures: CompletenessFailure[];
  /** Present when !ok — tells the caller exactly how to restructure. */
  agent_instruction?: string;
}

/**
 * Connective/filler words that can never stand alone as an applies_when
 * context token. English-only by design (CJK tokens carry content by
 * construction); lowercase-compared.
 */
const FRAGMENT_WORDS = new Set([
  "then", "don't", "dont", "good", "bad", "and", "or", "but", "the", "a", "an",
  "so", "if", "it", "its", "this", "that", "these", "those", "also", "just",
  "ok", "okay", "yes", "no", "not", "do", "don", "does", "did", "t", "of",
  "to", "in", "on", "at", "is", "are", "was", "were", "be", "been", "being",
  "with", "for", "as", "by", "very", "when", "how", "why", "what",
]);

/** Leading/trailing punctuation or symbol — "good," / "@thing" are fragments. */
const EDGE_PUNCT_RE = /^[\p{P}\p{S}]|[\p{P}\p{S}]$/u;

/**
 * True when `token` is a REAL context keyword: non-empty, no stray edge
 * punctuation, not a bare connective/filler, not a single ASCII character.
 * Multi-word phrases ("rate limiting") qualify when at least one word is
 * real; CJK entries qualify on Han content.
 */
export function isRealAppliesWhenToken(token: string): boolean {
  const t = (token ?? "").trim();
  if (!t) return false;
  // Han check FIRST (review fix 2026-09-11, code-review LOW): a CJK entry
  // qualifies on Han content even with trailing full-width punctuation
  // ("版本决定。") — the edge-punctuation fragment signal is an ASCII heuristic.
  if (HAN_CHAR_RE.test(t)) return true;
  if (EDGE_PUNCT_RE.test(t)) return false;
  const words = t.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return false;
  const realWords = words.filter((w) => w.length > 1 && !FRAGMENT_WORDS.has(w));
  return realWords.length > 0;
}

function appliesWhenFailures(applies_when: string[] | undefined): CompletenessFailure[] {
  if (!applies_when || applies_when.length === 0) {
    return [{ field: "applies_when", reason: "applies_when is required — provide 1-5 REAL context keywords (topics/domains where this applies)" }];
  }
  const fragments = applies_when.filter((t) => !isRealAppliesWhenToken(t));
  if (fragments.length > 0) {
    return [{
      field: "applies_when",
      reason: `applies_when contains sentence fragments, not context keywords: ${JSON.stringify(fragments)} — use real topic words like ["git","deploy"] or ["版本决定"]`,
    }];
  }
  return [];
}

function buildInstruction(kind: "correction" | "insight", failures: CompletenessFailure[]): string {
  const what = failures.map((f) => `${f.field}: ${f.reason}`).join(" | ");
  if (kind === "correction") {
    return (
      `NOT activated — fix and re-call check() with human_correction as an OBJECT ` +
      `{rule, why, applies_when}. rule = ONE imperative, self-contained sentence stating the durable behavior ` +
      `(e.g. "Never publish without explicit owner approval" / "发布前必须获得用户确认"); ` +
      `why = the concrete evidence (what happened that makes this a rule); ` +
      `applies_when = 1-5 real context keywords (e.g. ["git","deploy"]). ` +
      `To confirm a staged item, include its pending_id; to discard one, pass {pending_id, resolution:"reject"}. ` +
      `Problems found → ${what}`
    );
  }
  return (
    `Insight staged to _pending/, not added to awareness — restate it as ` +
    `{title, evidence, applies_when}: title = one full sentence stating the reusable pattern; ` +
    `evidence = what concretely happened; applies_when = 1-5 real context keywords. ` +
    `Problems found → ${what}`
  );
}

/**
 * L1 — check()'s structured human_correction {rule, why, applies_when}.
 * rule must be an actionable IMPERATIVE rule sentence (the same
 * isLikelyRealCorrection classifier the capture gate runs — a question or
 * business/status sentence fails); why must be non-empty; applies_when must
 * be real tokens.
 */
export function validateStructuredCorrection(candidate: {
  rule?: string;
  why?: string;
  applies_when?: string[];
}): CompletenessResult {
  const failures: CompletenessFailure[] = [];

  const rule = (candidate.rule ?? "").trim();
  if (!rule) {
    failures.push({ field: "rule", reason: "rule is required — one imperative sentence stating the durable behavior" });
  } else if (!dropHardNoise(rule)) {
    failures.push({ field: "rule", reason: "rule looks like noise (too short / system fragment / pasted header) — state the behavior in one full sentence" });
  } else {
    const gate = isLikelyRealCorrection(rule);
    if (!gate.ok) {
      failures.push({
        field: "rule",
        reason: `rule is not an imperative rule sentence (${gate.reason ?? "no actionable signal"}) — a question or status statement cannot become a correction`,
      });
    }
  }

  if (!(candidate.why ?? "").trim()) {
    failures.push({ field: "why", reason: "why is required — the concrete evidence behind this rule (what happened / what the human said)" });
  }

  failures.push(...appliesWhenFailures(candidate.applies_when));

  if (failures.length === 0) return { ok: true, failures: [] };
  return { ok: false, failures, agent_instruction: buildInstruction("correction", failures) };
}

/**
 * L2 — session_end insights. Same completeness bar, calibrated for insight
 * titles: a FULL-SENTENCE title (≥20 chars, ≥3 content tokens — declarative
 * pattern statements qualify; fragments like "fixed bug" do not), non-empty
 * evidence, and real applies_when tokens.
 */
export function validateInsightCompleteness(insight: {
  title: string;
  evidence: string;
  applies_when: string[];
}): CompletenessResult {
  const failures: CompletenessFailure[] = [];

  const title = (insight.title ?? "").trim();
  const titleTokens = tokenizeWords(title, { minLength: 1 });
  if (title.length < 20 || titleTokens.length < 3) {
    failures.push({ field: "title", reason: "title must be one full sentence stating the reusable pattern (≥20 chars, ≥3 words) — not an event fragment" });
  } else if (!dropHardNoise(title)) {
    failures.push({ field: "title", reason: "title looks like noise (system fragment / pasted header)" });
  }

  if (!(insight.evidence ?? "").trim()) {
    failures.push({ field: "evidence", reason: "evidence is required — what concretely happened that confirmed this insight" });
  }

  failures.push(...appliesWhenFailures(insight.applies_when));

  if (failures.length === 0) return { ok: true, failures: [] };
  return { ok: false, failures, agent_instruction: buildInstruction("insight", failures) };
}
