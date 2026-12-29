/**
 * habit-induction.ts — deterministic Habit induction (proposal ch. 3, "Mode C": no LLM, counting and thresholds).
 *
 * Three signals, each read from the store's OWN root (getRoot(): the tenant root inside withTenant):
 *   1. correction_cluster — the same rule identity (distillRuleIdentity of the whole rule) is ACTIVE in ≥ 2 projects
 *      (hosted: each one approved by the owner) and is not already a user-scope rule → a `proposed` habit
 *      ("follow this in every project").
 *   2. state_pattern — the same blocker identity appears on the state cards of ≥ 2 projects → a `candidate`.
 *   3. review_decision — the owner rejected proposals of the same rule identity ≥ 2 times with no approval of that
 *      identity since (pending `_rejected.jsonl` rows with an owner reason) → a negative `candidate`
 *      ("do not propose this again").
 * A candidate becomes `proposed` once it was observed on ≥ HABIT_PROPOSE_MIN_DAYS distinct (day, project) pairs.
 *
 * Anti-spam (the observation unit of dream-admission): every observation is a (day, project) pair, deduplicated, so
 * one session repeating the same write in one project on one day counts ONCE — and every signal needs ≥ 2 distinct
 * pairs before anything is created. Every cite names a record the inducer actually read.
 *
 * Output is never active: activation is the owner's (storage/habits.ts decideHabit). The inducer holds no owner
 * privilege and runs fine inside an agent channel. Never throws to its caller's caller: session_end wraps it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { projectsRootDir, USER_SCOPE_PROJECT, userScopeEnabled, userSubPath } from "../storage/paths.js";
import { isValidProjectSlug } from "../storage/project.js";
import { readCorrections, readActiveCorrections, distillRuleIdentity, fullRuleOf } from "../storage/corrections.js";
import { readStateCard } from "../storage/state-card.js";
import { pendingDir } from "../storage/pending.js";
import {
  boundImperative, countObservedDays, habitIdFor, mergeCites, mergeObservations, proposedHabits, readHabits, updateHabits,
  HABIT_MIN_CITES, type Habit, type HabitObservation, type HabitSource,
} from "../storage/habits.js";

/** A candidate needs this many distinct (day, project) observations before the owner is asked. */
export const HABIT_PROPOSE_MIN_DAYS = 3;
/** Owner rejections of one identity (since its last approval) that make a negative candidate. */
export const HABIT_REJECT_MIN = 2;
/** A blocker identity needs at least this many distilled words to count (avoids "tests", "ci"). */
const BLOCKER_MIN_WORDS = 2;
const SCAN_MAX = 200;
const OWNER_REJECT_RE = /^rejected by the owner\b/;

export interface HabitSignal {
  key: string;
  source: HabitSource;
  do: string;
  cites: string[];
  observations: HabitObservation[];
  /** Strong signal: created/raised straight to `proposed`. */
  direct: boolean;
}

export interface HabitInductionResult {
  /** Habits awaiting the owner after this run. */
  proposed: number;
  candidates: number;
  created: string[];
  promoted: string[];
}

function projectDirs(): string[] {
  try {
    const dir = projectsRootDir();
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && isValidProjectSlug(e.name))
      .map((e) => e.name)
      .sort()
      .slice(0, SCAN_MAX);
  } catch {
    return [];
  }
}

const dayOf = (s: string | undefined): string | null => {
  const d = (s ?? "").slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null;
};

/** Signal 1: one rule identity active in ≥ 2 projects. */
export function collectCorrectionClusterSignals(): HabitSignal[] {
  const userIdentities = new Set<string>();
  if (userScopeEnabled()) {
    for (const r of readActiveCorrections(USER_SCOPE_PROJECT, readCorrections(USER_SCOPE_PROJECT))) {
      const k = distillRuleIdentity(fullRuleOf(r));
      if (k) userIdentities.add(k);
    }
  }
  const groups = new Map<string, Array<{ slug: string; id: string; date: string; rule: string }>>();
  for (const slug of projectDirs()) {
    for (const r of readActiveCorrections(slug, readCorrections(slug))) {
      // Principles carry trade-offs and must never be flattened into project-wide habits.
      if (r.kind === "principle") continue;
      const rule = fullRuleOf(r);
      const k = distillRuleIdentity(rule);
      if (!k || userIdentities.has(k)) continue;
      const day = dayOf(r.date);
      if (!day) continue;
      const g = groups.get(k) ?? [];
      g.push({ slug, id: r.id, date: day, rule });
      groups.set(k, g);
    }
  }
  const out: HabitSignal[] = [];
  for (const [k, g] of groups) {
    if (new Set(g.map((x) => x.slug)).size < 2) continue;
    g.sort((a, b) => a.date.localeCompare(b.date) || a.slug.localeCompare(b.slug));
    const text = boundImperative(g[0].rule);
    if (!text) continue;
    out.push({
      key: `promote:${k}`,
      source: "correction_cluster",
      do: text,
      cites: g.map((x) => `correction:${x.slug}:${x.id}`),
      observations: g.map((x) => ({ day: x.date, project: x.slug })),
      direct: true,
    });
  }
  return out;
}

/** Signal 2: one blocker identity on the state cards of ≥ 2 projects. */
export function collectStatePatternSignals(now: Date = new Date()): HabitSignal[] {
  const groups = new Map<string, Array<{ slug: string; session: string; day: string; text: string }>>();
  for (const slug of projectDirs()) {
    const card = readStateCard(slug, now);
    const day = card ? dayOf(card.updated) : null;
    if (!card || !day) continue;
    const seen = new Set<string>();
    for (const b of card.blockers) {
      const k = distillRuleIdentity(b);
      if (!k || k.split(" ").length < BLOCKER_MIN_WORDS || seen.has(k)) continue;
      seen.add(k);
      const g = groups.get(k) ?? [];
      g.push({ slug, session: card.session || card.updated, day, text: b });
      groups.set(k, g);
    }
  }
  const out: HabitSignal[] = [];
  for (const [k, g] of groups) {
    if (g.length < 2) continue; // one entry per project per card, so this is ≥ 2 projects
    const text = boundImperative(`Check early for this recurring blocker: ${g[0].text}`);
    if (!text) continue;
    out.push({
      key: `blocker:${k}`,
      source: "state_pattern",
      do: text,
      cites: g.map((x) => `state:${x.slug}:${x.session}`),
      observations: g.map((x) => ({ day: x.day, project: x.slug })),
      direct: false,
    });
  }
  return out;
}

interface AuditRow { ts?: string; id?: string; rule?: string; reason?: string; action?: string }

function readJsonl(file: string): AuditRow[] {
  try {
    if (!fs.existsSync(file)) return [];
    const out: AuditRow[] = [];
    for (const line of fs.readFileSync(file, "utf-8").split("\n")) {
      if (!line.trim()) continue;
      try { const r = JSON.parse(line) as AuditRow; if (r && typeof r === "object") out.push(r); } catch { /* skip */ }
    }
    return out;
  } catch {
    return [];
  }
}

/** Signal 3: the owner keeps rejecting proposals of one rule identity. */
export function collectReviewRejectionSignals(): HabitSignal[] {
  const ledgers: Array<{ ledger: string; label: string }> = projectDirs().map((s) => ({ ledger: s, label: s }));
  if (userScopeEnabled()) {
    try { if (fs.existsSync(userSubPath("corrections"))) ledgers.push({ ledger: USER_SCOPE_PROJECT, label: "user" }); } catch { /* no user scope */ }
  }
  type Ev = { at: string; kind: "reject" | "approve"; label: string; id: string; rule: string };
  const byIdentity = new Map<string, Ev[]>();
  for (const { ledger, label } of ledgers) {
    let dir: string;
    try { dir = pendingDir(ledger); } catch { continue; }
    const push = (k: string, ev: Ev) => { const a = byIdentity.get(k) ?? []; a.push(ev); byIdentity.set(k, a); };
    for (const r of readJsonl(path.join(dir, "_rejected.jsonl"))) {
      if (typeof r.reason !== "string" || !OWNER_REJECT_RE.test(r.reason) || typeof r.rule !== "string" || typeof r.id !== "string" || !dayOf(r.ts)) continue;
      const k = distillRuleIdentity(r.rule);
      if (k) push(k, { at: r.ts as string, kind: "reject", label, id: r.id, rule: r.rule });
    }
    for (const r of readJsonl(path.join(dir, "_resolved.jsonl"))) {
      if (r.action !== "promoted" || typeof r.rule !== "string" || !dayOf(r.ts)) continue;
      const k = distillRuleIdentity(r.rule);
      if (k) push(k, { at: r.ts as string, kind: "approve", label, id: String(r.id ?? ""), rule: r.rule });
    }
  }
  const out: HabitSignal[] = [];
  for (const [k, evs] of byIdentity) {
    evs.sort((a, b) => a.at.localeCompare(b.at));
    // Consecutive: only the rejections after the identity's latest approval count.
    let lastApprove = -1;
    evs.forEach((e, i) => { if (e.kind === "approve") lastApprove = i; });
    const rejects = evs.slice(lastApprove + 1).filter((e) => e.kind === "reject");
    if (rejects.length < HABIT_REJECT_MIN) continue;
    const observations = rejects.map((e) => ({ day: dayOf(e.at) as string, project: e.label }));
    if (countObservedDays(observations) < 2) continue; // one review sitting on one ledger counts once
    const text = boundImperative(`Do not propose this rule again; the owner rejected it: ${rejects[rejects.length - 1].rule}`);
    if (!text) continue;
    out.push({
      key: `reject:${k}`,
      source: "review_decision",
      do: text,
      cites: rejects.map((e) => `rejection:${e.label}:${e.id}`),
      observations,
      direct: false,
    });
  }
  return out;
}

/**
 * Pure merge of signals into the stored list. Returns the new list and what changed (null list = nothing changed).
 * A retired key is never revived; an active habit only gathers evidence; `do` is frozen once proposed, so the owner
 * activates exactly the text they saw.
 */
export function mergeHabitSignals(current: Habit[], signals: HabitSignal[], now: Date = new Date()): { list: Habit[] | null; created: string[]; promoted: string[] } {
  const ts = now.toISOString();
  const list = [...current];
  const created: string[] = [];
  const promoted: string[] = [];
  let changed = false;
  for (const s of signals) {
    const cites = mergeCites([], s.cites);
    const observations = mergeObservations([], s.observations);
    const existing = list.find((h) => h.key === s.key);
    if (!existing) {
      if (cites.length < HABIT_MIN_CITES || countObservedDays(observations) < 2) continue;
      const days = countObservedDays(observations);
      const status = s.direct || days >= HABIT_PROPOSE_MIN_DAYS ? "proposed" : "candidate";
      list.push({
        id: habitIdFor(s.key), do: s.do, scope: "user", cites, observed_days: days, sources: [s.source],
        status, key: s.key, observations, created: ts, updated: ts,
      });
      created.push(habitIdFor(s.key));
      changed = true;
      continue;
    }
    if (existing.status === "retired") continue;
    const mergedObs = mergeObservations(existing.observations, observations);
    const mergedCites = mergeCites(existing.cites, cites);
    const sources = existing.sources.includes(s.source) ? existing.sources : [...existing.sources, s.source];
    const before = JSON.stringify([existing.observations, existing.cites, existing.sources, existing.status, existing.do]);
    existing.observations = mergedObs;
    existing.cites = mergedCites;
    existing.sources = sources;
    existing.observed_days = countObservedDays(mergedObs);
    if (existing.status === "candidate") {
      existing.do = s.do;
      if (s.direct || existing.observed_days >= HABIT_PROPOSE_MIN_DAYS) {
        existing.status = "proposed";
        promoted.push(existing.id);
      }
    }
    if (JSON.stringify([existing.observations, existing.cites, existing.sources, existing.status, existing.do]) !== before) {
      existing.updated = ts;
      changed = true;
    }
  }
  return { list: changed ? list : null, created, promoted };
}

/** Every signal of this store, deterministic order. */
export function collectHabitSignals(now: Date = new Date()): HabitSignal[] {
  return [
    ...collectCorrectionClusterSignals(),
    ...collectStatePatternSignals(now),
    ...collectReviewRejectionSignals(),
  ].sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * One induction pass over this store. Writes `user/habits.json` only when something changed (and only when the user
 * scope is enabled: always in a tenant scope, locally AGENT_RECALL_USER_RULES=1).
 */
export async function runHabitInduction(opts: { now?: Date } = {}): Promise<HabitInductionResult> {
  const now = opts.now ?? new Date();
  if (!userScopeEnabled()) return { proposed: 0, candidates: 0, created: [], promoted: [] };
  const signals = collectHabitSignals(now);
  let created: string[] = [];
  let promoted: string[] = [];
  const after = signals.length === 0
    ? readHabits()
    : await updateHabits((current) => {
        const m = mergeHabitSignals(current, signals, now);
        created = m.created;
        promoted = m.promoted;
        return m.list;
      });
  return {
    proposed: proposedHabits(after).length,
    candidates: after.filter((h) => h.status === "candidate").length,
    created,
    promoted,
  };
}

/** Number of habits awaiting the owner, without inducing. Never throws. */
export function countPendingHabits(): number {
  try { return userScopeEnabled() ? proposedHabits(readHabits()).length : 0; } catch { return 0; }
}
