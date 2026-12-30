/**
 * ingest-craft.ts — v3.6.1 craft synergy: consume an agent-craft outbox
 * (`craft-outbox/v1` JSONL) into the AgentRecall corrections ledgers.
 * CLI surface: `ar corrections ingest-craft <outbox-path> [--json] [--trust-independent-verifier]`.
 * Automatic surface (Wave 4): `autoIngestCraftOutbox()`, called by `ar hook-end`.
 *
 * One outbox line = one JSON object:
 *   { schema: "craft-outbox/v1", event_id, ts, type, sop_id, rule_id, scope,
 *     project, independent, goal, lesson }
 *
 * Semantics per `type`:
 *   delivered      rule_id must be an ACTIVE rule of the target ledger (scope
 *                  "user" → user-scope ledger; "project" → `project`). Records
 *                  one `retrieved` outcome, evidence "craft-dispatch:<sop_id>".
 *   violated       same target check; records one `recurred` outcome. The
 *                  EFFECTIVE tier is adjudicated ("craft-independent-verifier:")
 *                  ONLY when BOTH (a) the line's `independent` is strictly the
 *                  boolean `true` AND (b) THIS call was explicitly trusted
 *                  (`trustIndependentVerifier: true`, which only the CLI flag
 *                  `--trust-independent-verifier` sets). Otherwise the line is a
 *                  self-report ("craft-self-report:<sop_id>", `violated_weak`); a
 *                  line that CLAIMED independence but was not trusted is
 *                  additionally counted in `independent_downgraded`.
 *   premise_error  `lesson` is staged into `project`'s PENDING pool
 *                  (stagePendingCorrection, channel "craft_premise"). It is never
 *                  written to the active ledger — Owner Gate.
 *
 * TRUST GATE (Wave 4). The outbox is written by the very agent whose behaviour
 * it reports, so `independent: true` is a CLAIM, not evidence. There is exactly
 * ONE way to honour it: the explicit CLI flag. No env var, config key, MCP tool
 * parameter or outbox field can enable trust, and `autoIngestCraftOutbox`'s
 * signature has no trust parameter at all (it always passes `false`).
 *
 * INVARIANTS
 *  - The outbox is UNTRUSTED input: every field is type/charset checked; a bad
 *    line is counted (`invalid`) and skipped, never thrown. Only a structural
 *    problem with the FILE itself (missing, not a regular file, > 5 MB without a
 *    tail bound) throws.
 *  - The outbox is opened READ-ONLY (one read) — never truncated/rewritten/deleted.
 *  - Ingest never creates, activates, retracts or rewrites a correction record's
 *    rule text: it only appends outcome events (whose counters recordOutcome
 *    re-derives) and pending rows. It never creates a project directory.
 *  - Idempotent: `<root>/craft-ingest/consumed.jsonl` holds consumed SEMANTIC
 *    keys — violated: violated|sop_id|rule_id|<EFFECTIVE tier: independent|self>
 *    (a downgraded line shares the key of a genuine self-report);
 *    delivered: delivered|sop_id|rule_id|<claimed tier> (unchanged — trust has
 *    no effect on a delivery record, so it never re-keys one);
 *    premise_error: premise_error|sop_id|sha256(lesson). A key is appended only
 *    AFTER its ledger / pending write succeeded, so a crash mid-run re-processes
 *    (never loses) the remainder. Re-running the same outbox, or semantically
 *    repeated lines inside one outbox, count as `duplicates`. An untrusted run
 *    also treats a claimed-independent violated line as a duplicate when its
 *    adjudicated key is already consumed (the stronger record exists).
 *    Sequence: untrusted run → weak events; trusted re-run → ONE adjudicated
 *    event per claimed-independent line; any further run → all duplicates.
 *    Consumed rows of claimed-independent lines carry `claimed_independent` and
 *    `trusted` for after-the-fact audit.
 *  - Lines whose rule is missing or retracted count as `unknown_rule` and are NOT
 *    marked consumed (a later run, after the rule exists, can still record them).
 *  - Optional bounds (automatic mode only — the manual path passes none and is
 *    unchanged): maxTailBytes / maxLines / maxNewWrites / deadlineMs /
 *    lockMaxWaitMs. Lines left over by a budget stop are NOT marked consumed and
 *    are picked up by the next run (`deferred_budget`).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { ensureDir, decodeTextFile } from "../storage/fs-utils.js";
import { withLock, LockContentionError } from "../storage/filelock.js";
import {
  USER_SCOPE_PROJECT,
  craftIngestConsumedPath,
  projectSubPath,
} from "../storage/paths.js";
import { isValidProjectSlug } from "../storage/project.js";
import { readCorrections, recordOutcome } from "../storage/corrections.js";
import { stagePendingCorrection } from "../storage/pending.js";
import {
  CRAFT_DISPATCH_PREFIX,
  CRAFT_SELF_REPORT_PREFIX,
  CRAFT_INDEPENDENT_VERIFIER_PREFIX,
} from "../storage/heed-tiers.js";

export const CRAFT_OUTBOX_SCHEMA = "craft-outbox/v1";
export const CRAFT_INGEST_SUMMARY_SCHEMA = "craft-ingest-summary/v1";
/** Hard cap on the outbox file size (bytes). */
export const CRAFT_OUTBOX_MAX_BYTES = 5 * 1024 * 1024;
/** Hard cap on a premise_error lesson (characters). Longer → invalid (never silently truncated). */
export const CRAFT_LESSON_MAX_CHARS = 2000;
const GOAL_MAX_CHARS = 2000;
const MAX_ERROR_SAMPLES = 20;

export type CraftOutboxType = "delivered" | "violated" | "principle_override" | "premise_error";

export interface IngestCraftSummary {
  schema: typeof CRAFT_INGEST_SUMMARY_SCHEMA;
  outbox: string;
  consumed_path: string;
  /** Non-blank lines seen. */
  lines_total: number;
  /** delivered lines recorded as `retrieved` (craft-dispatch:). */
  delivered: number;
  /** violated lines recorded as weak `recurred` (craft-self-report:). */
  violated_weak: number;
  /** violated lines recorded as adjudicated `recurred` (craft-independent-verifier:). */
  violated_adjudicated: number;
  /** premise_error lessons staged into a pending pool (new row or merged repeat). */
  pending_proposals: number;
  /** Lines whose semantic key was already consumed (earlier run or earlier line). */
  duplicates: number;
  /** Lines that failed parsing / validation. */
  invalid: number;
  /** delivered/violated lines whose rule_id is not an active rule of the target ledger. */
  unknown_rule: number;
  /** premise_error lessons the pending gate dropped as hard noise (audited in _rejected.jsonl). */
  rejected_noise: number;
  /** Lines whose ledger/pending write failed (NOT marked consumed — retried next run). */
  failed: number;
  /** Wave 4: violated lines that CLAIMED `independent: true` but were recorded as
   *  self-reports because this call was not trusted (subset of violated_weak). */
  independent_downgraded: number;
  /** Wave 4: whether this call honoured `independent: true` (CLI --trust-independent-verifier). */
  trust_independent_verifier: boolean;
  /** Wave 4 (bounded mode): only the tail of a larger file was read; the cut first line was dropped. */
  truncated_tail: boolean;
  /** Wave 4 (bounded mode): lines left unprocessed (NOT consumed) after the write budget / deadline stop. */
  deferred_budget: number;
  invalid_reasons: Record<string, number>;
  errors: string[];
}

export interface IngestCraftOptions {
  /** Test seam: override the consumed-keys file path. */
  consumedPath?: string;
  /**
   * Wave 4 trust gate (default false). Only when true does a violated line with
   * `independent === true` land as adjudicated "craft-independent-verifier:".
   * Set ONLY by the CLI flag `--trust-independent-verifier`.
   */
  trustIndependentVerifier?: boolean;
  /** Bounded mode: when the file is larger, read only its last N bytes (the cut first line is dropped, not counted invalid). */
  maxTailBytes?: number;
  /** Bounded mode: process only the last N non-blank lines. */
  maxLines?: number;
  /** Bounded mode: stop after N successful ledger/pending writes; the rest stays unconsumed. */
  maxNewWrites?: number;
  /** Bounded mode: wall-clock budget (ms, measured from the call); past it the rest stays unconsumed. */
  deadlineMs?: number;
  /** Bounded mode: hard cap on the craft-ingest lock wait (withLock maxTotalWaitMs). */
  lockMaxWaitMs?: number;
}

/** Wave 4 automatic-mode bounds (autoIngestCraftOutbox). */
export const CRAFT_AUTO_INGEST_MAX_TAIL_BYTES = 1024 * 1024;
export const CRAFT_AUTO_INGEST_MAX_LINES = 4000;
export const CRAFT_AUTO_INGEST_MAX_NEW_WRITES = 200;
export const CRAFT_AUTO_INGEST_DEADLINE_MS = 3000;
export const CRAFT_AUTO_INGEST_LOCK_MAX_WAIT_MS = 1500;
/** File name of the agent-craft → AgentRecall outbox inside the agent-craft home. */
export const CRAFT_AR_OUTBOX_FILENAME = "ar-outbox.jsonl";

interface ValidLine {
  type: CraftOutboxType;
  event_id: string;
  at: string;
  sop_id: string;
  rule_id?: string;
  scope?: "user" | "project";
  project?: string;
  independent: boolean;
  lesson?: string;
  verdict?: "TENSION" | "VIOLATION";
  reason?: string;
}

const EVENT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SOP_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RULE_ID_RE = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,199}$/u;
const PROJECT_RE = /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,99}$/u;
// C0 controls except TAB/LF/CR, plus DEL — never legitimate in a lesson/goal.
const BAD_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

type Validation = { ok: true; line: ValidLine } | { ok: false; reason: string };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Validate one parsed outbox object. Pure; never throws. */
export function validateCraftOutboxLine(obj: unknown): Validation {
  if (!isPlainObject(obj)) return { ok: false, reason: "not-an-object" };
  if (obj.schema !== CRAFT_OUTBOX_SCHEMA) return { ok: false, reason: "bad-schema" };
  if (typeof obj.event_id !== "string" || !EVENT_ID_RE.test(obj.event_id)) return { ok: false, reason: "bad-event_id" };
  if (typeof obj.ts !== "string" || obj.ts.length > 64) return { ok: false, reason: "bad-ts" };
  const ms = Date.parse(obj.ts);
  if (Number.isNaN(ms)) return { ok: false, reason: "bad-ts" };
  const type = obj.type;
  if (type !== "delivered" && type !== "violated" && type !== "principle_override" && type !== "premise_error") {
    return { ok: false, reason: "bad-type" };
  }
  if (typeof obj.sop_id !== "string" || !SOP_ID_RE.test(obj.sop_id)) return { ok: false, reason: "bad-sop_id" };
  if (obj.goal !== undefined && obj.goal !== null) {
    if (typeof obj.goal !== "string" || obj.goal.length > GOAL_MAX_CHARS || BAD_CONTROL_RE.test(obj.goal)) {
      return { ok: false, reason: "bad-goal" };
    }
  }
  // `scope` / `project` are type-checked whenever present.
  let scope: "user" | "project" | undefined;
  if (obj.scope !== undefined && obj.scope !== null) {
    if (obj.scope !== "user" && obj.scope !== "project") return { ok: false, reason: "bad-scope" };
    scope = obj.scope;
  }
  let project: string | undefined;
  if (obj.project !== undefined && obj.project !== null && obj.project !== "") {
    if (typeof obj.project !== "string" || !PROJECT_RE.test(obj.project) || !isValidProjectSlug(obj.project)) {
      return { ok: false, reason: "bad-project" };
    }
    project = obj.project;
  }
  // ONLY the boolean true is independent — strings, 1, missing… are self-reports.
  const independent = obj.independent === true;
  const base = { type, event_id: obj.event_id, at: new Date(ms).toISOString(), sop_id: obj.sop_id, independent } as const;

  if (type === "premise_error") {
    if (!project) return { ok: false, reason: "premise-missing-project" };
    if (typeof obj.lesson !== "string" || obj.lesson.trim() === "") return { ok: false, reason: "premise-missing-lesson" };
    if (obj.lesson.length > CRAFT_LESSON_MAX_CHARS) return { ok: false, reason: "premise-lesson-too-long" };
    if (BAD_CONTROL_RE.test(obj.lesson)) return { ok: false, reason: "bad-lesson" };
    return { ok: true, line: { ...base, project, ...(scope ? { scope } : {}), lesson: obj.lesson } };
  }

  // delivered / violated / principle_override
  if (typeof obj.rule_id !== "string" || !RULE_ID_RE.test(obj.rule_id)) return { ok: false, reason: "bad-rule_id" };
  if (!scope) return { ok: false, reason: "bad-scope" };
  if (scope === "project" && !project) return { ok: false, reason: "missing-project" };
  if (obj.lesson !== undefined && obj.lesson !== null) {
    if (typeof obj.lesson !== "string" || obj.lesson.length > CRAFT_LESSON_MAX_CHARS || BAD_CONTROL_RE.test(obj.lesson)) {
      return { ok: false, reason: "bad-lesson" };
    }
  }
  if (type === "principle_override") {
    if (obj.verdict !== "TENSION" && obj.verdict !== "VIOLATION") {
      return { ok: false, reason: "bad-verdict" };
    }
    let reason: string | undefined;
    if (obj.reason !== undefined && obj.reason !== null) {
      if (typeof obj.reason !== "string" || obj.reason.length > CRAFT_LESSON_MAX_CHARS || BAD_CONTROL_RE.test(obj.reason)) {
        return { ok: false, reason: "bad-reason" };
      }
      reason = obj.reason.trim() || undefined;
    }
    return {
      ok: true,
      line: { ...base, rule_id: obj.rule_id, scope, ...(scope === "project" ? { project } : {}), verdict: obj.verdict, ...(reason ? { reason } : {}) },
    };
  }
  return {
    ok: true,
    line: { ...base, rule_id: obj.rule_id, scope, ...(scope === "project" ? { project } : {}) },
  };
}

/** Semantic idempotency key of a validated line. */
export function craftSemanticKey(line: ValidLine): string {
  if (line.type === "premise_error") {
    const h = crypto.createHash("sha256").update(line.lesson ?? "", "utf8").digest("hex");
    return `premise_error|${line.sop_id}|${h}`;
  }
  return `${line.type}|${line.sop_id}|${line.rule_id}|${line.independent ? "independent" : "self"}`;
}

function readConsumedKeys(p: string): Set<string> {
  const keys = new Set<string>();
  let raw: string;
  try {
    raw = fs.readFileSync(p, "utf-8");
  } catch {
    return keys; // first run — no file yet
  }
  for (const l of raw.split(/\r?\n/)) {
    if (!l.trim()) continue;
    try {
      const row = JSON.parse(l) as { key?: unknown };
      if (row && typeof row.key === "string") keys.add(row.key);
    } catch {
      // a torn/garbled line is skipped; the rest of the ledger still counts
    }
  }
  return keys;
}

function appendConsumed(p: string, row: Record<string, unknown>): void {
  ensureDir(path.dirname(p));
  // One whole line per append (O_APPEND): concurrent runs are additionally
  // serialised by the craft-ingest lock below.
  fs.appendFileSync(p, JSON.stringify(row) + "\n", "utf-8");
}

/** Target ledger of a delivered/violated line. */
function targetOf(line: ValidLine): string {
  return line.scope === "user" ? USER_SCOPE_PROJECT : (line.project as string);
}

function findActiveRule(target: string, ruleId: string) {
  try {
    return readCorrections(target).find((r) => r.id === ruleId && r.active !== false) ?? null;
  } catch {
    return null;
  }
}

function projectExists(project: string): boolean {
  try {
    // projectSubPath applies the case-insensitive existing-dir reuse rule; it never mkdirs.
    return fs.statSync(projectSubPath(project)).isDirectory();
  } catch {
    return false;
  }
}

/** Normalise an optional numeric bound: undefined / non-finite → undefined; else floor, clamped to >= min. */
function bound(v: number | undefined, min: number): number | undefined {
  if (typeof v !== "number" || !Number.isFinite(v)) return undefined;
  return Math.max(min, Math.floor(v));
}

/**
 * READ-ONLY tail read: the last `maxBytes` bytes of a file of `size` bytes.
 * The first (cut) line is dropped at BYTE level before decoding — unless the
 * byte right before the window is a newline, in which case the window starts
 * on a line boundary and nothing is dropped. (A UTF-16 outbox is not supported
 * in tail mode: agent-craft writes UTF-8; such a tail decodes to invalid lines,
 * which are counted, never thrown.)
 */
function readTail(file: string, size: number, maxBytes: number): Buffer {
  const start = size - maxBytes; // > 0 by the caller's check
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(maxBytes + 1);
    const n = fs.readSync(fd, buf, 0, maxBytes + 1, start - 1);
    const got = buf.subarray(0, n);
    if (got.length > 0 && got[0] === 0x0a) return got.subarray(1); // window already starts on a line
    const nl = got.indexOf(0x0a);
    return nl < 0 ? Buffer.alloc(0) : got.subarray(nl + 1);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Ingest one agent-craft outbox. Throws only for a file-level problem (path
 * missing / not a regular file / larger than CRAFT_OUTBOX_MAX_BYTES when no
 * `maxTailBytes` bound is given) or a lock acquisition failure.
 */
export async function ingestCraftOutbox(outboxPath: string, opts: IngestCraftOptions = {}): Promise<IngestCraftSummary> {
  const startedAt = Date.now();
  const trust = opts.trustIndependentVerifier === true;
  const maxTailBytes = (() => {
    const b = bound(opts.maxTailBytes, 1);
    return b === undefined ? undefined : Math.min(b, CRAFT_OUTBOX_MAX_BYTES);
  })();
  const maxLines = bound(opts.maxLines, 1);
  const maxNewWrites = bound(opts.maxNewWrites, 0);
  const deadlineMs = bound(opts.deadlineMs, 0);
  const lockMaxWaitMs = bound(opts.lockMaxWaitMs, 0);

  const resolved = path.resolve(outboxPath);
  let st: fs.Stats;
  try {
    st = fs.statSync(resolved);
  } catch {
    throw new Error(`outbox not found: ${resolved}`);
  }
  if (!st.isFile()) throw new Error(`outbox is not a regular file: ${resolved}`);

  let text: string;
  let truncatedTail = false;
  if (maxTailBytes !== undefined && st.size > maxTailBytes) {
    // Bounded (automatic) mode: read only the tail — READ-ONLY, never written.
    truncatedTail = true;
    text = readTail(resolved, st.size, maxTailBytes).toString("utf-8").replace(/^\uFEFF/, "");
  } else {
    if (st.size > CRAFT_OUTBOX_MAX_BYTES) {
      throw new Error(`outbox too large: ${st.size} bytes > ${CRAFT_OUTBOX_MAX_BYTES} byte limit (${resolved})`);
    }
    // READ-ONLY: the outbox is read exactly once and never written.
    const buf = fs.readFileSync(resolved);
    if (buf.length > CRAFT_OUTBOX_MAX_BYTES) {
      throw new Error(`outbox too large: ${buf.length} bytes > ${CRAFT_OUTBOX_MAX_BYTES} byte limit (${resolved})`);
    }
    text = decodeTextFile(buf).replace(/^\uFEFF/, "");
  }

  const consumedPath = opts.consumedPath ?? craftIngestConsumedPath();
  const summary: IngestCraftSummary = {
    schema: CRAFT_INGEST_SUMMARY_SCHEMA,
    outbox: resolved,
    consumed_path: consumedPath,
    lines_total: 0,
    delivered: 0,
    violated_weak: 0,
    violated_adjudicated: 0,
    pending_proposals: 0,
    duplicates: 0,
    invalid: 0,
    unknown_rule: 0,
    rejected_noise: 0,
    failed: 0,
    independent_downgraded: 0,
    trust_independent_verifier: trust,
    truncated_tail: truncatedTail,
    deferred_budget: 0,
    invalid_reasons: {},
    errors: [],
  };
  const invalid = (reason: string): void => {
    summary.invalid += 1;
    summary.invalid_reasons[reason] = (summary.invalid_reasons[reason] ?? 0) + 1;
  };
  const fail = (lineNo: number, msg: string): void => {
    summary.failed += 1;
    if (summary.errors.length < MAX_ERROR_SAMPLES) summary.errors.push(`line ${lineNo}: ${msg}`);
  };

  // Non-blank lines with their 1-based line numbers; maxLines keeps only the newest.
  let entries: Array<{ lineNo: number; raw: string }> = [];
  {
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].trim()) entries.push({ lineNo: i + 1, raw: lines[i] });
    }
  }
  if (maxLines !== undefined && entries.length > maxLines) entries = entries.slice(entries.length - maxLines);

  let newWrites = 0;
  const lockOpts = lockMaxWaitMs !== undefined ? { maxTotalWaitMs: lockMaxWaitMs } : {};

  await withLock("craft-ingest", async () => {
    const consumed = readConsumedKeys(consumedPath);
    for (let idx = 0; idx < entries.length; idx++) {
      // Budget stop (bounded mode only): the rest stays UNCONSUMED for the next run.
      if (
        (maxNewWrites !== undefined && newWrites >= maxNewWrites) ||
        (deadlineMs !== undefined && Date.now() - startedAt >= deadlineMs)
      ) {
        summary.deferred_budget = entries.length - idx;
        break;
      }
      const { lineNo, raw: rawLine } = entries[idx];
      summary.lines_total += 1;

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawLine);
      } catch {
        invalid("bad-json");
        continue;
      }
      const v = validateCraftOutboxLine(parsed);
      if (!v.ok) {
        invalid(v.reason);
        continue;
      }
      const line = v.line;
      // Trust gate: a violated line is adjudicated only when it claims
      // independence AND this call was explicitly trusted. Delivered /
      // premise lines keep their legacy key (trust never changes their effect).
      const claimedIndependent = line.independent === true;
      const isViolationType = line.type === "violated" || line.type === "principle_override";
      const effectiveIndependent = isViolationType ? claimedIndependent && trust : line.independent;
      const key = craftSemanticKey({ ...line, independent: effectiveIndependent });
      const strongerAlreadyConsumed =
        isViolationType && claimedIndependent && !trust &&
        consumed.has(craftSemanticKey({ ...line, independent: true }));
      if (consumed.has(key) || strongerAlreadyConsumed) {
        summary.duplicates += 1;
        continue;
      }

      try {
        if (line.type === "premise_error") {
          const project = line.project as string;
          // Never mint a project directory from untrusted input.
          if (!projectExists(project)) {
            invalid("premise-unknown-project");
            continue;
          }
          const res = await stagePendingCorrection(project, {
            kind: "correction",
            channel: "craft_premise",
            text: line.lesson as string,
            reason: `agent-craft premise_error (SOP ${line.sop_id}) — staged for owner review, never auto-activated`,
            source: `craft:${line.sop_id}`,
          });
          if (res.staged) {
            summary.pending_proposals += 1;
            newWrites += 1;
          } else if (res.rejected) {
            // Durably audited in _pending/_rejected.jsonl — consumed, not retried.
            summary.rejected_noise += 1;
          } else {
            fail(lineNo, res.reason ?? "staging failed");
            continue;
          }
        } else {
          const target = targetOf(line);
          const ruleId = line.rule_id as string;
          const activeRec = findActiveRule(target, ruleId);
          if (!activeRec) {
            summary.unknown_rule += 1;
            continue; // not consumed: nothing was written
          }
          if (line.type === "delivered") {
            await recordOutcome({
              correction_id: ruleId,
              project: target,
              kind: "retrieved",
              at: line.at,
              evidence: `${CRAFT_DISPATCH_PREFIX}${line.sop_id}`,
              session_id: `craft:${line.sop_id}`,
            });
            summary.delivered += 1;
            newWrites += 1;
          } else {
            const prefix = effectiveIndependent ? CRAFT_INDEPENDENT_VERIFIER_PREFIX : CRAFT_SELF_REPORT_PREFIX;
            const isPrincipleOverride = line.type === "principle_override" || activeRec.kind === "principle";
            const detail = line.type === "principle_override"
              ? ` ${line.verdict}${line.reason ? `: ${line.reason}` : ""}`
              : "";
            await recordOutcome({
              correction_id: ruleId,
              project: target,
              kind: isPrincipleOverride ? "overridden" : "recurred",
              at: line.at,
              evidence: `${prefix}${line.sop_id}${detail}`,
              session_id: `craft:${line.sop_id}`,
            });
            newWrites += 1;
            if (effectiveIndependent) {
              summary.violated_adjudicated += 1;
            } else {
              summary.violated_weak += 1;
              if (claimedIndependent) summary.independent_downgraded += 1;
            }
          }
        }
      } catch (e) {
        fail(lineNo, e instanceof Error ? e.message : String(e));
        continue;
      }

      // Ledger write succeeded → only now mark the semantic key consumed.
      consumed.add(key);
      try {
        appendConsumed(consumedPath, {
          key,
          type: line.type,
          sop_id: line.sop_id,
          ...(line.rule_id ? { rule_id: line.rule_id } : {}),
          event_id: line.event_id,
          ...(claimedIndependent ? { claimed_independent: true, trusted: trust } : {}),
          ingested_at: new Date().toISOString(),
        });
      } catch (e) {
        // The write landed but the key could not be persisted: surface it loudly
        // (a re-run could double count this one line).
        if (summary.errors.length < MAX_ERROR_SAMPLES) {
          summary.errors.push(`line ${lineNo}: consumed-key append failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
  }, lockOpts);

  return summary;
}

// ---------------------------------------------------------------------------
// Wave 4 — automatic consumption (ar hook-end)
// ---------------------------------------------------------------------------

/** Read-only view of an environment (process.env or a test-supplied object). */
export type CraftEnv = Readonly<Record<string, string | undefined>>;

export type CraftAutoIngestStatus =
  | "disabled"
  | "no-outbox"
  | "skipped"
  | "empty"
  | "ingested"
  | "busy"
  | "error";

export interface CraftAutoIngestResult {
  status: CraftAutoIngestStatus;
  /** Resolved outbox path (absent only when resolution itself failed or auto-ingest is disabled). */
  outbox?: string;
  summary?: IngestCraftSummary;
  error?: string;
}

function nonEmpty(v: string | undefined): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

/**
 * Where agent-craft writes its AgentRecall outbox. Priority:
 *   1. AGENT_CRAFT_AR_OUTBOX_PATH (non-empty)
 *   2. $AGENT_CRAFT_HOME/ar-outbox.jsonl (non-empty AGENT_CRAFT_HOME)
 *   3. <HOME or os.homedir()>/.agent-craft/ar-outbox.jsonl
 * Pure path computation — never touches the filesystem.
 */
export function resolveCraftOutboxPath(env: CraftEnv = process.env): string {
  const explicit = nonEmpty(env.AGENT_CRAFT_AR_OUTBOX_PATH);
  if (explicit) return path.resolve(explicit);
  const craftHome = nonEmpty(env.AGENT_CRAFT_HOME);
  if (craftHome) return path.resolve(craftHome, CRAFT_AR_OUTBOX_FILENAME);
  const home = nonEmpty(env.HOME) ?? os.homedir();
  return path.resolve(home, ".agent-craft", CRAFT_AR_OUTBOX_FILENAME);
}

function isAutoIngestDisabled(env: CraftEnv): boolean {
  const v = (env.AGENT_RECALL_CRAFT_AUTO_INGEST ?? "").trim().toLowerCase();
  return v === "0" || v === "false" || v === "off" || v === "no";
}

function isLockContention(e: unknown): boolean {
  return e instanceof LockContentionError || (e instanceof Error && e.name === "LockContentionError");
}

/**
 * Safe-mode automatic consumption of the agent-craft outbox (called by
 * `ar hook-end`). NEVER throws. NEVER trusts `independent: true` — there is
 * deliberately no parameter that could enable trust; every violated line lands
 * as weak "craft-self-report:" evidence. Bounded by the CRAFT_AUTO_INGEST_*
 * constants (tail bytes, lines, new writes, wall clock, lock wait).
 *
 *   disabled   AGENT_RECALL_CRAFT_AUTO_INGEST=0 (also false/off/no)
 *   no-outbox  the resolved path does not exist (nothing is created)
 *   skipped    not a regular file (directory, symlink, device, …) — lstat, no follow
 *   empty      zero-byte file
 *   ingested   ingest ran (see `summary`)
 *   busy       another process holds the craft-ingest lock past the wait cap
 *   error      anything else (`error` carries the message)
 */
export async function autoIngestCraftOutbox(env: CraftEnv = process.env): Promise<CraftAutoIngestResult> {
  let outbox: string | undefined;
  try {
    if (isAutoIngestDisabled(env)) return { status: "disabled" };
    outbox = resolveCraftOutboxPath(env);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(outbox);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return { status: "no-outbox", outbox };
      return { status: "error", outbox, error: e instanceof Error ? e.message : String(e) };
    }
    if (!st.isFile()) return { status: "skipped", outbox };
    if (st.size === 0) return { status: "empty", outbox };
    const summary = await ingestCraftOutbox(outbox, {
      trustIndependentVerifier: false,
      maxTailBytes: CRAFT_AUTO_INGEST_MAX_TAIL_BYTES,
      maxLines: CRAFT_AUTO_INGEST_MAX_LINES,
      maxNewWrites: CRAFT_AUTO_INGEST_MAX_NEW_WRITES,
      deadlineMs: CRAFT_AUTO_INGEST_DEADLINE_MS,
      lockMaxWaitMs: CRAFT_AUTO_INGEST_LOCK_MAX_WAIT_MS,
    });
    return { status: "ingested", outbox, summary };
  } catch (e) {
    if (isLockContention(e)) return { status: "busy", ...(outbox ? { outbox } : {}) };
    return { status: "error", ...(outbox ? { outbox } : {}), error: e instanceof Error ? e.message : String(e) };
  }
}
