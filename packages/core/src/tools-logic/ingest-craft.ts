/**
 * ingest-craft.ts — v3.6.1 craft synergy: consume an agent-craft outbox
 * (`craft-outbox/v1` JSONL) into the AgentRecall corrections ledgers.
 * CLI surface: `ar corrections ingest-craft <outbox-path> [--json]`.
 *
 * One outbox line = one JSON object:
 *   { schema: "craft-outbox/v1", event_id, ts, type, sop_id, rule_id, scope,
 *     project, independent, goal, lesson }
 *
 * Semantics per `type`:
 *   delivered      rule_id must be an ACTIVE rule of the target ledger (scope
 *                  "user" → user-scope ledger; "project" → `project`). Records
 *                  one `retrieved` outcome, evidence "craft-dispatch:<sop_id>".
 *   violated       same target check; records one `recurred` outcome, evidence
 *                  "craft-independent-verifier:<sop_id>" ONLY when the line's
 *                  `independent` is strictly the boolean `true`, otherwise
 *                  "craft-self-report:<sop_id>" (missing / "true" / 1 / … are all
 *                  self-reports — the default path produces WEAK evidence only).
 *   premise_error  `lesson` is staged into `project`'s PENDING pool
 *                  (stagePendingCorrection, channel "craft_premise"). It is never
 *                  written to the active ledger — Owner Gate.
 *
 * INVARIANTS
 *  - The outbox is UNTRUSTED input: every field is type/charset checked; a bad
 *    line is counted (`invalid`) and skipped, never thrown. Only a structural
 *    problem with the FILE itself (missing, not a regular file, > 5 MB) throws.
 *  - The outbox is opened READ-ONLY (one readFileSync) — never truncated/rewritten.
 *  - Ingest never creates, activates, retracts or rewrites a correction record's
 *    rule text: it only appends outcome events (whose counters recordOutcome
 *    re-derives) and pending rows.
 *  - Idempotent: `<root>/craft-ingest/consumed.jsonl` holds consumed SEMANTIC
 *    keys — delivered/violated: type|sop_id|rule_id|independent;
 *    premise_error: premise_error|sop_id|sha256(lesson). A key is appended only
 *    AFTER its ledger / pending write succeeded, so a crash mid-run re-processes
 *    (never loses) the remainder. Re-running the same outbox, or semantically
 *    repeated lines inside one outbox, count as `duplicates`.
 *  - Lines whose rule is missing or retracted count as `unknown_rule` and are NOT
 *    marked consumed (a later run, after the rule exists, can still record them).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { ensureDir, decodeTextFile } from "../storage/fs-utils.js";
import { withLock } from "../storage/filelock.js";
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

export type CraftOutboxType = "delivered" | "violated" | "premise_error";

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
  invalid_reasons: Record<string, number>;
  errors: string[];
}

export interface IngestCraftOptions {
  /** Test seam: override the consumed-keys file path. */
  consumedPath?: string;
}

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
  if (type !== "delivered" && type !== "violated" && type !== "premise_error") return { ok: false, reason: "bad-type" };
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

  // delivered / violated
  if (typeof obj.rule_id !== "string" || !RULE_ID_RE.test(obj.rule_id)) return { ok: false, reason: "bad-rule_id" };
  if (!scope) return { ok: false, reason: "bad-scope" };
  if (scope === "project" && !project) return { ok: false, reason: "missing-project" };
  if (obj.lesson !== undefined && obj.lesson !== null) {
    if (typeof obj.lesson !== "string" || obj.lesson.length > CRAFT_LESSON_MAX_CHARS || BAD_CONTROL_RE.test(obj.lesson)) {
      return { ok: false, reason: "bad-lesson" };
    }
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

function isActiveRule(target: string, ruleId: string): boolean {
  try {
    return readCorrections(target).some((r) => r.id === ruleId && r.active !== false);
  } catch {
    return false;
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

/**
 * Ingest one agent-craft outbox. Throws only for a file-level problem (path
 * missing / not a regular file / larger than CRAFT_OUTBOX_MAX_BYTES).
 */
export async function ingestCraftOutbox(outboxPath: string, opts: IngestCraftOptions = {}): Promise<IngestCraftSummary> {
  const resolved = path.resolve(outboxPath);
  let st: fs.Stats;
  try {
    st = fs.statSync(resolved);
  } catch {
    throw new Error(`outbox not found: ${resolved}`);
  }
  if (!st.isFile()) throw new Error(`outbox is not a regular file: ${resolved}`);
  if (st.size > CRAFT_OUTBOX_MAX_BYTES) {
    throw new Error(`outbox too large: ${st.size} bytes > ${CRAFT_OUTBOX_MAX_BYTES} byte limit (${resolved})`);
  }
  // READ-ONLY: the outbox is read exactly once and never written.
  const buf = fs.readFileSync(resolved);
  if (buf.length > CRAFT_OUTBOX_MAX_BYTES) {
    throw new Error(`outbox too large: ${buf.length} bytes > ${CRAFT_OUTBOX_MAX_BYTES} byte limit (${resolved})`);
  }
  const text = decodeTextFile(buf).replace(/^\uFEFF/, "");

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

  await withLock("craft-ingest", async () => {
    const consumed = readConsumedKeys(consumedPath);
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const rawLine = lines[i];
      if (!rawLine.trim()) continue;
      summary.lines_total += 1;
      const lineNo = i + 1;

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
      const key = craftSemanticKey(line);
      if (consumed.has(key)) {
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
          if (!isActiveRule(target, ruleId)) {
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
          } else {
            const prefix = line.independent ? CRAFT_INDEPENDENT_VERIFIER_PREFIX : CRAFT_SELF_REPORT_PREFIX;
            await recordOutcome({
              correction_id: ruleId,
              project: target,
              kind: "recurred",
              at: line.at,
              evidence: `${prefix}${line.sop_id}`,
              session_id: `craft:${line.sop_id}`,
            });
            if (line.independent) summary.violated_adjudicated += 1;
            else summary.violated_weak += 1;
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
  });

  return summary;
}
