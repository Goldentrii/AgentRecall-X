/**
 * habits.ts — user-scope Habits (v3.6 Wave 4): `<root>/user/habits.json`.
 *
 * A habit is ONE imperative sentence (≤ HABIT_DO_MAX characters) that an agent follows in every project once the
 * owner activated it. Lifecycle:
 *   candidate → proposed → active → retired
 *   - `candidate`: the deterministic inducer (tools-logic/habit-induction.ts) saw a weak signal. NEVER rendered to
 *     an agent and never shown for approval.
 *   - `proposed`: strong enough to ask the owner. Listed on /review; still never rendered to an agent.
 *   - `active`: the owner approved it (activateHabit, owner gate). Rendered in session_start's Habits section.
 *   - `retired`: the owner rejected or retired it. Kept so the inducer never proposes the same key again.
 *
 * Invariants, enforced on every read AND write (normalizeHabit):
 *   - `do` is a single non-empty line of at most HABIT_DO_MAX characters;
 *   - `cites` holds ≥ HABIT_MIN_CITES distinct ids of real records (the inducer only cites records it read);
 *   - `observed_days` is DERIVED: the number of distinct (day, project) pairs in `observations`, so a single
 *     session repeating itself in one project on one day counts once (same unit as dream-admission).
 *
 * Paths: only through `userSubPath` (assertInsideRoot into `<root>/user`), so inside a tenant scope the file is the
 * tenant's own and nothing else. Writes: atomic (tmp + rename, through writeRecordAtomic's scrub) under one lock.
 * Reads never create a file or directory.
 */
import * as fs from "node:fs";
import * as crypto from "node:crypto";
import { userSubPath, userScopeEnabled } from "./paths.js";
import { ensureDir } from "./fs-utils.js";
import { withLock } from "./filelock.js";
import { writeRecordAtomic } from "./corrections.js";
import { agentCorrectionsStaged } from "../types.js";
import * as path from "node:path";

export const HABITS_FILE = "habits.json";
export const HABIT_DO_MAX = 120;
export const HABIT_MIN_CITES = 2;
/** At most this many active habits are rendered at session_start (proposal §2.5: ≤8 × 120 characters). */
export const HABITS_RENDER_MAX = 8;
/** Stored records cap; the oldest retired/candidate records go first. */
export const HABITS_STORE_MAX = 200;
const CITES_MAX = 20;
const OBSERVATIONS_MAX = 60;
const LOCK_NAME = "user-habits";

export type HabitStatus = "candidate" | "proposed" | "active" | "retired";
export type HabitSource = "review_decision" | "correction_cluster" | "state_pattern" | "agent_proposal";
export type HabitScope = "user" | { project: string };

export interface HabitObservation { day: string; project: string }

export interface Habit {
  id: string;
  /** One imperative sentence, ≤ HABIT_DO_MAX characters. */
  do: string;
  scope: HabitScope;
  /** ≥ HABIT_MIN_CITES ids of real records (`correction:<ledger>:<id>`, `state:<slug>:<session>`, `rejection:<ledger>:<id>`). */
  cites: string[];
  /** Distinct (day, project) pairs in `observations` — derived, never trusted from disk. */
  observed_days: number;
  sources: HabitSource[];
  status: HabitStatus;
  /** Induction identity (`<signal>:<distilled identity>`): one record per key, ever. */
  key: string;
  observations: HabitObservation[];
  created: string;
  updated: string;
  activated_at?: string;
  retired_at?: string;
}

interface HabitsFileShape { version: 1; habits: Habit[] }

const STATUSES: ReadonlySet<string> = new Set(["candidate", "proposed", "active", "retired"]);
const SOURCES: ReadonlySet<string> = new Set(["review_decision", "correction_cluster", "state_pattern", "agent_proposal"]);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** `<root>/user/habits.json`, jailed inside `<root>/user`. */
export function habitsPath(): string {
  return userSubPath(HABITS_FILE);
}

/** Stable id for an induction key. */
export function habitIdFor(key: string): string {
  return `h-${crypto.createHash("sha256").update(key, "utf8").digest("hex").slice(0, 12)}`;
}

/**
 * One line, at most HABIT_DO_MAX characters, first letter capitalised, cut at a word boundary with a visible "…".
 * Returns "" for text with no content.
 */
export function boundImperative(text: string): string {
  let s = String(text ?? "").replace(/\s+/g, " ").trim().replace(/^[-*•>#\s]+/, "");
  if (!s) return "";
  s = s.charAt(0).toUpperCase() + s.slice(1);
  if (s.length <= HABIT_DO_MAX) return s;
  const cut = s.slice(0, HABIT_DO_MAX - 1);
  const sp = cut.lastIndexOf(" ");
  return (sp > (HABIT_DO_MAX - 1) * 0.6 ? cut.slice(0, sp) : cut).trimEnd() + "…";
}

/** Distinct (day, project) pairs. */
export function countObservedDays(obs: readonly HabitObservation[]): number {
  return new Set(obs.map((o) => `${o.day}|${o.project}`)).size;
}

function uniq<T>(xs: readonly T[], key: (x: T) => string = String): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const x of xs) {
    const k = key(x);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(x);
  }
  return out;
}

/** Merge observation lists: distinct, newest kept when over the cap. */
export function mergeObservations(a: readonly HabitObservation[], b: readonly HabitObservation[]): HabitObservation[] {
  const all = uniq([...a, ...b], (o) => `${o.day}|${o.project}`).sort((x, y) => x.day.localeCompare(y.day) || x.project.localeCompare(y.project));
  return all.slice(-OBSERVATIONS_MAX);
}

export function mergeCites(a: readonly string[], b: readonly string[]): string[] {
  return uniq([...a, ...b]).slice(0, CITES_MAX);
}

/** A record as stored, or null when it breaks an invariant. `observed_days` is recomputed. */
export function normalizeHabit(raw: unknown): Habit | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !/^h-[a-f0-9]{6,64}$/.test(r.id)) return null;
  if (typeof r.key !== "string" || !r.key) return null;
  if (typeof r.status !== "string" || !STATUSES.has(r.status)) return null;
  const doText = typeof r.do === "string" ? r.do : "";
  if (!doText || doText.length > HABIT_DO_MAX || /[\r\n]/.test(doText)) return null;
  const cites = Array.isArray(r.cites) ? uniq(r.cites.filter((c): c is string => typeof c === "string" && c.length > 0 && c.length <= 300)) : [];
  if (cites.length < HABIT_MIN_CITES) return null;
  let scope: HabitScope;
  if (r.scope === "user") scope = "user";
  else if (r.scope && typeof r.scope === "object" && typeof (r.scope as { project?: unknown }).project === "string") scope = { project: (r.scope as { project: string }).project };
  else return null;
  const observations = Array.isArray(r.observations)
    ? r.observations.filter((o): o is HabitObservation => !!o && typeof o === "object"
        && typeof (o as HabitObservation).day === "string" && DAY_RE.test((o as HabitObservation).day)
        && typeof (o as HabitObservation).project === "string" && (o as HabitObservation).project.length > 0)
        .map((o) => ({ day: o.day, project: o.project }))
    : [];
  const sources = Array.isArray(r.sources) ? uniq(r.sources.filter((s): s is HabitSource => typeof s === "string" && SOURCES.has(s))) : [];
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    id: r.id,
    do: doText,
    scope,
    cites: cites.slice(0, CITES_MAX),
    observed_days: countObservedDays(observations),
    sources,
    status: r.status as HabitStatus,
    key: r.key,
    observations: mergeObservations([], observations),
    created: str(r.created),
    updated: str(r.updated),
    ...(typeof r.activated_at === "string" ? { activated_at: r.activated_at } : {}),
    ...(typeof r.retired_at === "string" ? { retired_at: r.retired_at } : {}),
  };
}

/** Every valid habit of this store (tenant inside withTenant). Never creates anything, never throws. */
export function readHabits(): Habit[] {
  try {
    const p = habitsPath();
    if (!fs.existsSync(p)) return [];
    const parsed = JSON.parse(fs.readFileSync(p, "utf-8")) as Partial<HabitsFileShape> | unknown[];
    const list = Array.isArray(parsed) ? parsed : Array.isArray((parsed as HabitsFileShape)?.habits) ? (parsed as HabitsFileShape).habits : [];
    const out: Habit[] = [];
    const ids = new Set<string>();
    for (const raw of list) {
      const h = normalizeHabit(raw);
      if (h && !ids.has(h.id)) { ids.add(h.id); out.push(h); }
    }
    return out;
  } catch {
    return [];
  }
}

function capStore(habits: Habit[]): Habit[] {
  if (habits.length <= HABITS_STORE_MAX) return habits;
  const keepFirst = (h: Habit) => (h.status === "active" || h.status === "proposed" ? 0 : 1);
  const ordered = [...habits].sort((a, b) => keepFirst(a) - keepFirst(b) || b.updated.localeCompare(a.updated));
  const kept = new Set(ordered.slice(0, HABITS_STORE_MAX).map((h) => h.id));
  return habits.filter((h) => kept.has(h.id));
}

/** Atomic write of the whole list (invalid records are dropped, never written). Callers hold the lock. */
function writeHabitsUnlocked(habits: Habit[]): void {
  const valid = habits.map(normalizeHabit).filter((h): h is Habit => h !== null);
  const p = habitsPath();
  ensureDir(path.dirname(p));
  const file: HabitsFileShape = { version: 1, habits: capStore(valid) };
  writeRecordAtomic(p, file);
}

/**
 * Read-modify-write under the store's habits lock. `fn` returns the new list, or null to write nothing.
 * Returns what is on disk afterwards.
 */
export async function updateHabits(fn: (current: Habit[]) => Habit[] | null): Promise<Habit[]> {
  return withLock(LOCK_NAME, () => {
    const current = readHabits();
    const next = fn(current.map((h) => ({ ...h, cites: [...h.cites], observations: [...h.observations], sources: [...h.sources] })));
    if (next === null) return current;
    writeHabitsUnlocked(next);
    return readHabits();
  });
}

/** Does a habit apply to `project`? User-scope habits apply everywhere. */
export function habitAppliesTo(h: Habit, project: string): boolean {
  return h.scope === "user" || h.scope.project === project;
}

/** Active habits for session_start: owner-activated only, oldest activation first, at most HABITS_RENDER_MAX. */
export function activeHabitsFor(project: string, habits: Habit[] = readHabits()): Habit[] {
  return habits
    .filter((h) => h.status === "active" && habitAppliesTo(h, project))
    .sort((a, b) => (a.activated_at ?? a.updated).localeCompare(b.activated_at ?? b.updated) || a.id.localeCompare(b.id))
    .slice(0, HABITS_RENDER_MAX);
}

/** Habits awaiting the owner (status "proposed"), oldest first. */
export function proposedHabits(habits: Habit[] = readHabits()): Habit[] {
  return habits.filter((h) => h.status === "proposed").sort((a, b) => a.created.localeCompare(b.created) || a.id.localeCompare(b.id));
}

export interface HabitDecisionResult {
  ok: boolean;
  /** "gone" = no proposed habit with that id (already decided, or never existed). */
  reason?: "agent_channel" | "disabled" | "gone" | "failed";
  habit?: Habit;
}

/**
 * Owner gate: activate (approve) or retire (reject) one PROPOSED habit. Refuses inside an agent channel
 * (TenantContext.stageAgentCorrections) exactly like confirmPendingCorrection, so no MCP tool call can activate a
 * habit; the hosted owner reaches it only through /review (asOwner) or the operator CLI.
 */
export async function decideHabit(id: string, action: "activate" | "retire", now: Date = new Date()): Promise<HabitDecisionResult> {
  if (agentCorrectionsStaged()) return { ok: false, reason: "agent_channel" };
  if (!userScopeEnabled()) return { ok: false, reason: "disabled" };
  if (typeof id !== "string" || !/^h-[a-f0-9]{6,64}$/.test(id)) return { ok: false, reason: "gone" };
  let decided: Habit | undefined;
  try {
    await updateHabits((list) => {
      const h = list.find((x) => x.id === id && x.status === "proposed");
      if (!h) return null;
      const ts = now.toISOString();
      h.status = action === "activate" ? "active" : "retired";
      h.updated = ts;
      if (action === "activate") h.activated_at = ts;
      else h.retired_at = ts;
      decided = h;
      return list;
    });
  } catch {
    return { ok: false, reason: "failed" };
  }
  return decided ? { ok: true, habit: decided } : { ok: false, reason: "gone" };
}
