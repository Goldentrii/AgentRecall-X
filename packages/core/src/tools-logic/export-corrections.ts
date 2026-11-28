/**
 * export-corrections.ts — the vendor-neutral, fail-closed-scrubbed export of
 * corrections (backlog #1, revealed by the Hindsight integration).
 *
 * WHY: before this, the only way to get active corrections out of AgentRecall was
 * to glob the on-disk JSON directly (schema-coupled, re-implements the scrub that
 * WILL drift) or `ar recall` (drops severity/weight/recurrence). Every external
 * memory backend (Hindsight, Mem0, Zep) had to re-port the egress scrub. This is
 * the ONE supported export contract: a stable versioned schema, scrubbed through
 * the FAIL-CLOSED scrubForExport (a surviving secret aborts the export, never
 * leaks), active-only by default (never teach an external store a retracted
 * belief).
 *
 * DELIBERATELY VENDOR-NEUTRAL: this emits the generic CorrectionExport shape, NOT
 * a Hindsight/Mem0-specific payload — the vendor mapping belongs in the adapter,
 * not in AgentRecall core.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { projectsRootDir, USER_SCOPE_PROJECT, isUserScopeProject } from "../storage/paths.js";
import { getRoot } from "../types.js";
import { readCorrections } from "../storage/corrections.js";
import type { CorrectionRecord } from "../storage/corrections.js";
import { scrubForExport, SecretScanError } from "../storage/content-guard.js";

/**
 * Bump when the export shape changes — consumers pin/diff against this.
 * v3.6.1 added the `scope` field PURELY ADDITIVELY (no field removed, renamed or
 * retyped), so the version string deliberately stays at v1.
 */
export const CORRECTION_EXPORT_SCHEMA_VERSION = "corrections-export/v1";

/**
 * One exported correction. A stable, vendor-neutral projection of CorrectionRecord
 * with every free-text field already scrubbed. `confidence_basis` is explicit so a
 * downstream store never mistakes `weight` for retrieval relevance or a truth
 * probability — it is correction AUTHORITY (pre-empts the three-way `confidence`
 * ambiguity, backlog #2).
 */
export interface CorrectionExport {
  schema_version: string;
  id: string;
  date: string;
  project: string;
  severity: "p0" | "p1";
  kind: string;
  rule: string;       // scrubbed
  context: string;    // scrubbed
  tradeoff?: string;  // scrubbed, present only when set (e.g. design principles)
  tags: string[];     // scrubbed
  weight: number | null;
  confidence_basis: "authority-weight";
  active: boolean;
  authoritative: boolean | null;
  retrieved_count: number;
  heeded_count: number;
  recurrence_count: number;
  last_outcome: string | null;
  /**
   * v3.6.1 — which ledger the rule lives in: "user" for the user-scope store
   * (`<root>/user/corrections/`, applies in every project; `project` then reads
   * "_user"), "project" for `<root>/projects/<slug>/corrections/`. Additive field.
   */
  scope: "user" | "project";
}

export interface ExportCorrectionsOptions {
  /**
   * A specific project slug. Omit to export across ALL projects AND the
   * user-scope ledger (v3.6.1). USER_SCOPE_PROJECT ("_user") selects the
   * user-scope ledger alone.
   */
  project?: string;
  /** Include retracted (active:false) records. Default false — active-only. */
  includeRetracted?: boolean;
  /** Inclusive lower bound on the correction date (YYYY-MM-DD). */
  since?: string;
}

function toExport(rec: CorrectionRecord, scope: "user" | "project"): CorrectionExport {
  // scrubForExport throws SecretScanError if a secret survives — let it propagate
  // so the whole export aborts loudly rather than emitting a partial/leaky set.
  // EVERY free-text string field is scrubbed — not just rule/context/tags. A
  // corrupt or hand-edited record could carry a secret in project, kind, or
  // last_outcome too; defense-in-depth scrubs them all. (id/date are structurally
  // constrained auto-generated values and carry no free text.)
  return {
    schema_version: CORRECTION_EXPORT_SCHEMA_VERSION,
    id: rec.id,
    date: rec.date,
    project: scrubForExport(rec.project ?? ""),
    severity: rec.severity,
    kind: scrubForExport(String(rec.kind ?? "correction")),
    rule: scrubForExport(rec.rule ?? ""),
    context: scrubForExport(rec.context ?? ""),
    ...(rec.tradeoff ? { tradeoff: scrubForExport(rec.tradeoff) } : {}),
    tags: (rec.tags ?? []).map((t) => scrubForExport(String(t))),
    weight: typeof rec.weight === "number" ? rec.weight : null,
    confidence_basis: "authority-weight",
    active: rec.active !== false,
    authoritative: typeof rec.authoritative === "boolean" ? rec.authoritative : null,
    retrieved_count: rec.retrieved_count ?? 0,
    heeded_count: rec.heeded_count ?? 0,
    recurrence_count: rec.recurrence_count ?? 0,
    last_outcome: rec.last_outcome != null ? scrubForExport(rec.last_outcome) : null,
    // Structural enum derived from WHICH ledger was read (never from free text).
    scope,
  };
}

/**
 * v3.6.1 — true when the user-scope ledger (`<root>/user/corrections/`) holds
 * ≥1 record file. Enumeration mirrors phantom-rules.ts listScopes() (user scope
 * first, then projects). Never throws.
 */
function userScopeHasCorrections(): boolean {
  try {
    const dir = path.join(getRoot(), "user", "corrections");
    return fs.readdirSync(dir).some((f) => f.endsWith(".json") && !f.startsWith("_"));
  } catch {
    return false; // no user scope (or unreadable) — nothing to export
  }
}

/**
 * Project slugs that actually have a corrections directory with ≥1 record.
 * Deliberately NOT listAllProjects() (which enumerates by journal presence) — a
 * project can have corrections without a journal, and a security export must not
 * silently skip it.
 */
function projectsWithCorrections(): string[] {
  const dir = projectsRootDir();
  const out: string[] = [];
  let slugs: string[] = [];
  try {
    slugs = fs.readdirSync(dir);
  } catch {
    return []; // no projects dir (or unreadable) — nothing to export
  }
  for (const slug of slugs) {
    const cdir = path.join(dir, slug, "corrections");
    try {
      // readdirSync throws ENOENT for a missing corrections dir — the catch makes
      // existsSync redundant and closes the existsSync→readdirSync TOCTOU window.
      if (fs.readdirSync(cdir).some((f) => f.endsWith(".json"))) {
        out.push(slug);
      }
    } catch {
      // no corrections dir, or unreadable — skip, never throw
    }
  }
  return out;
}

/**
 * Export corrections as a stable, scrubbed, vendor-neutral array.
 *
 * Active-only by default (never teach an external store a retracted belief).
 * Fail-closed: if any record holds a secret that cannot be redacted, the entire
 * export throws SecretScanError naming the offending correction id — it never
 * emits a partial set that silently omits the leaky record.
 */
export function exportCorrections(opts: ExportCorrectionsOptions = {}): CorrectionExport[] {
  // v3.6.1: the all-projects export also covers the user-scope ledger (listed
  // first, like phantom-rules.ts listScopes) — a rule that applies in every
  // project must not be invisible to the one supported egress contract.
  const slugs = opts.project
    ? [opts.project]
    : [...(userScopeHasCorrections() ? [USER_SCOPE_PROJECT] : []), ...projectsWithCorrections()];

  const out: CorrectionExport[] = [];
  for (const slug of slugs) {
    const scope: "user" | "project" = isUserScopeProject(slug) ? "user" : "project";
    let records: CorrectionRecord[];
    try {
      records = readCorrections(slug);
    } catch {
      // A project dir that became unreadable between enumeration and read — skip,
      // consistent with projectsWithCorrections()'s never-throw posture.
      continue;
    }
    for (const rec of records) {
      if (!opts.includeRetracted && rec.active === false) continue;
      if (opts.since && rec.date < opts.since) continue;
      try {
        out.push(toExport(rec, scope));
      } catch (e) {
        if (e instanceof SecretScanError) {
          // Re-throw with the offending id so the operator knows exactly which
          // correction to redact or retract before re-running.
          throw new SecretScanError(`${e.label} (in correction ${rec.id})`);
        }
        throw e;
      }
    }
  }
  return out;
}
