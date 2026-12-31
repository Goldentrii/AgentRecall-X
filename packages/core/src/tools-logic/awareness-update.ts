import * as path from "node:path";
import {
  readAwarenessState,
  readAwarenessArchive,
  lessonKey,
  plainTitle,
  mutateAwarenessState,
  createInitialState,
  initAwareness,
  addInsight,
  detectCompoundInsights,
  type LessonRef,
  type StoredLessonAction,
} from "../palace/awareness.js";
import { addIndexedInsight, readInsightsIndex, INSIGHTS_INDEX_CAP, type IndexedInsight } from "../palace/insights-index.js";
import { getRoot } from "../types.js";

/** How a saved lesson relates to a stored one: StoredLessonAction, or "confirm" (the target held again). */
export type LessonAction = StoredLessonAction | "confirm";

export interface AwarenessUpdateInput {
  insights: Array<{
    title: string;
    evidence: string;
    applies_when: string[];
    source: string;
    source_project?: string;
    severity?: "critical" | "important" | "minor";
    /** Omitted: decided by title similarity. */
    action?: LessonAction;
    /** Title of the stored lesson the action is about (not used by "new"). */
    target?: string;
  }>;
  project?: string;
  trajectory?: string;
  blind_spots?: string[];
  identity?: string;
}

/** A lesson evicted from the insights index to make room (3.5.4 P0-4a). */
export interface EvictedLesson {
  title: string;
  /** Projects the evicted lesson belonged to ([] = global / unknown). */
  projects: string[];
  /** True when none of those projects is the project that saved. */
  other_project: boolean;
}

/**
 * Per-lesson outcome (3.5.4 P0-4a). `action` keeps its pre-3.5.4 values
 * (awareness: added / merged / replaced / rejected:<reason>); the other fields
 * are additive and present only when they apply.
 */
export interface ProcessedInsight {
  title: string;
  action: string;
  /** What the insights index did: a new entry, a confirmation, or refused (full of confirmed lessons). */
  indexed?: "added" | "confirmed" | "not_indexed";
  /** Awareness merged the lesson into this existing lesson. */
  merged_into?: string;
  /** An archived lesson came back instead of the new title. */
  resurrected?: string;
  demoted?: LessonRef & { archived_into?: string };
  archive_dropped?: LessonRef[];
  evicted?: EvictedLesson[];
  /** action "update": the title the stored lesson had before. */
  updated_from?: string;
  /** action "replace": the stored lesson this one retired. */
  replaced?: string;
  /** The action named a lesson that is not stored (or names several): saved as new. */
  target_not_found?: string;
  /** update / replace named a lesson another project saved: left alone, this one saved as new. */
  target_not_owned?: { title: string; project: string };
}

/**
 * What one save did to the lesson store, in one vocabulary shared by
 * session_end and remember. `added` counts only lessons stored as new under
 * their own title in both awareness and the index; `confirmed` counts index
 * confirmations. The lists say everything else that happened and may overlap
 * each other and `confirmed` (a lesson can be merged in awareness AND refused
 * by a full index). `rejected` lessons reach neither store. demoted,
 * archive_dropped and evicted are side effects on OTHER lessons.
 */
export interface LessonSaveReport {
  /** Stored as a new lesson under its own title (index added, awareness not merged or resurrected). */
  added: number;
  /** Strengthened an existing indexed lesson. */
  confirmed: number;
  merged: Array<{ title: string; into: string }>;
  resurrected: Array<{ title: string; resurrected: string }>;
  /** Titles the full index refused (every entry already confirmed 2+ times). */
  not_indexed: string[];
  rejected: Array<{ title: string; reason: string }>;
  demoted: LessonRef[];
  archive_dropped: LessonRef[];
  evicted: EvictedLesson[];
  /** Explicit actions; each list is present only when non-empty. */
  updated?: Array<{ title: string; from: string }>;
  replaced?: Array<{ title: string; replaced: string }>;
  target_not_found?: Array<{ title: string; target: string }>;
  target_not_owned?: Array<{ title: string; target: string; project: string }>;
}

export interface AwarenessUpdateResult {
  success: boolean;
  insights_processed: ProcessedInsight[];
  compound_insights_detected: number;
  total_insights: number;
  /** Exact path of the awareness file written */
  file_path: string;
  /** 3.5.4 P0-4a — what happened to the lessons (see LessonSaveReport). */
  lessons: LessonSaveReport;
}

function emptyReport(): LessonSaveReport {
  return { added: 0, confirmed: 0, merged: [], resurrected: [], not_indexed: [], rejected: [], demoted: [], archive_dropped: [], evicted: [] };
}

/** Fold per-lesson outcomes into one report. Pure. */
export function buildLessonSaveReport(processed: ProcessedInsight[]): LessonSaveReport {
  const r = emptyReport();
  for (const p of processed) {
    if (p.action.startsWith("rejected:")) {
      r.rejected.push({ title: p.title, reason: p.action.slice("rejected:".length) });
      continue;
    }
    if (p.updated_from !== undefined) (r.updated ??= []).push({ title: p.title, from: p.updated_from });
    if (p.replaced !== undefined) (r.replaced ??= []).push({ title: p.title, replaced: p.replaced });
    if (p.target_not_found !== undefined) (r.target_not_found ??= []).push({ title: p.title, target: p.target_not_found });
    if (p.target_not_owned) (r.target_not_owned ??= []).push({ title: p.title, target: p.target_not_owned.title, project: p.target_not_owned.project });
    if (p.resurrected !== undefined) r.resurrected.push({ title: p.title, resurrected: p.resurrected });
    if (p.merged_into !== undefined) r.merged.push({ title: p.title, into: p.merged_into });
    if (p.indexed === "not_indexed") r.not_indexed.push(p.title);
    if (p.indexed === "confirmed") r.confirmed++;
    else if (p.indexed === "added" && p.resurrected === undefined && p.merged_into === undefined && p.updated_from === undefined) r.added++;
    if (p.demoted) r.demoted.push({ title: p.demoted.title, project: p.demoted.project });
    if (p.archive_dropped) r.archive_dropped.push(...p.archive_dropped);
    if (p.evicted) r.evicted.push(...p.evicted);
  }
  return r;
}

/**
 * One line per thing the saving agent would otherwise not know; empty for a
 * plain add or confirm. The lines quote STORED lesson titles (other projects'
 * evicted lessons, merge targets, archived lessons), so every renderer must
 * fence them (fenceMemory) before an agent reads them.
 */
export function formatLessonWarnings(r: LessonSaveReport): string[] {
  const q = (t: string) => `'${t}'`;
  const lines: string[] = [];
  const apart = `if they differ, save it again with session_end, action:"new"`;
  for (const m of r.merged) lines.push(`Lesson ${q(m.title)} merged into existing lesson ${q(m.into)} (not added as new; ${apart})`);
  for (const x of r.resurrected) lines.push(`Lesson ${q(x.title)} not stored under its own title: archived lesson ${q(x.resurrected)} resurrected instead (${apart})`);
  for (const u of r.updated ?? []) lines.push(`Lesson ${q(u.from)} updated to ${q(u.title)}`);
  for (const x of r.replaced ?? []) lines.push(`Lesson ${q(x.replaced)} retired, replaced by ${q(x.title)}`);
  for (const x of r.target_not_found ?? []) lines.push(`Lesson ${q(x.title)} saved as new: no stored lesson matches target ${q(x.target)} (use its exact title, as recall shows it)`);
  for (const x of r.target_not_owned ?? []) lines.push(`Lesson ${q(x.title)} saved as new: target ${q(x.target)} belongs to project ${x.project}, so only that project can update or replace it`);
  for (const t of r.not_indexed) lines.push(`Lesson store full: ${q(t)} not indexed (all ${INSIGHTS_INDEX_CAP} indexed lessons are confirmed 2+ times)`);
  for (const x of r.rejected) lines.push(`Lesson ${q(x.title)} rejected by the awareness quality gate (${x.reason})`);
  for (const e of r.evicted) {
    const owner = e.projects.length > 0 ? `of project ${e.projects.join(", ")}` : "with no project";
    lines.push(`Lesson store full: evicted ${q(e.title)} ${owner}${e.other_project ? " (another project)" : ""}`);
  }
  for (const d of r.demoted) lines.push(`Lesson ${q(d.title)} (project ${d.project}) moved from the top 20 to the awareness archive`);
  for (const d of r.archive_dropped) lines.push(`Lesson ${q(d.title)} (project ${d.project}) dropped from the awareness archive (cap 50)`);
  return lines;
}

function evictedOf(e: IndexedInsight, project: string | undefined): EvictedLesson {
  const projects = Array.isArray(e.projects) ? [...e.projects] : [];
  // A global lesson (no projects) is never "another project's". Case-insensitive: one project can be indexed under
  // two spellings ("AgentRecall-X" from an explicit argument, "agentrecall-x" from hosted routing, or a git remote vs
  // a directory name locally), and its own lesson must not be reported as another project's.
  const own = project?.toLowerCase();
  return { title: e.title, projects, other_project: projects.length > 0 && (!own || !projects.some((p) => p.toLowerCase() === own)) };
}

/** Shortest cut title ("…") trusted to name one lesson; recall cuts far later than this. */
const MIN_CUT_TITLE = 24;

/**
 * Full title of the stored lesson `target` names, over every lesson store:
 * equal normalized title, else — for a title cut with "…", as recall prints
 * long ones — the only stored title that starts with it. Null when there is
 * none or more than one, or the cut title is too short to name one lesson: a
 * wrong target would retire a good lesson. `owners` are the projects that may
 * change it ([] = global, anyone may), see firstSavers.
 */
function resolveLessonTarget(target: string | undefined): { title: string; owners: string[] } | null {
  const wanted = String(target ?? "").trim();
  const key = lessonKey(wanted);
  if (key === "") return null;
  const titles = new Map<string, { title: string; entries: LessonEntry[] }>();
  const note = (i: { id: string; title: string }, project: string | undefined) => {
    const k = lessonKey(i.title);
    if (k === "") return;
    const lesson = titles.get(k) ?? { title: plainTitle(i.title), entries: [] };
    lesson.entries.push({ project, savedAt: Number(/-(\d{13})$/.exec(String(i.id))?.[1] ?? NaN) });
    titles.set(k, lesson);
  };
  for (const i of [...(readAwarenessState()?.topInsights ?? []), ...readAwarenessArchive()]) note(i, i.source_project);
  for (const i of readInsightsIndex().insights) note(i, i.projects?.[0]);
  const starts = [...titles].filter(([k]) => k.startsWith(key));
  const cut = /(…|\.\.\.)$/.test(wanted) && key.length >= MIN_CUT_TITLE && starts.length === 1;
  const hit = titles.get(key) ?? (cut ? starts[0][1] : undefined);
  return hit === undefined ? null : { title: hit.title, owners: firstSavers(hit.entries) };
}

/** One stored entry of a lesson: its first project, and when it was made (from its id, NaN when that does not say). */
interface LessonEntry { project: string | undefined; savedAt: number }

/**
 * The project that saved a lesson first. The stores can name different ones: a
 * save by another project re-creates the lesson in the store that had dropped
 * it, under that project's name. The oldest entry was there first, so it
 * decides (at the same millisecond awareness, which is written first). An
 * entry without a project says nothing. One without an age could be the oldest,
 * so its project counts too, and when they differ nobody may change the lesson.
 */
function firstSavers(entries: LessonEntry[]): string[] {
  const known = entries.filter((e) => e.project);
  const [oldest] = known.filter((e) => !Number.isNaN(e.savedAt)).sort((a, b) => a.savedAt - b.savedAt);
  const projects = known.filter((e) => e === oldest || Number.isNaN(e.savedAt)).map((e) => e.project as string);
  return projects.filter((p) => p !== "_global");
}

/**
 * Thrown by awarenessUpdate when a lesson write fails part-way through a
 * batch: the lessons before it are already stored, and `lessons` says what
 * happened to them so the caller can still report it.
 */
export class LessonSaveError extends Error {
  readonly lessons: LessonSaveReport;
  constructor(cause: unknown, lessons: LessonSaveReport) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "LessonSaveError";
    this.lessons = lessons;
  }
}

export async function awarenessUpdate(input: AwarenessUpdateInput): Promise<AwarenessUpdateResult> {
  let state = readAwarenessState();
  if (!state) {
    state = await initAwareness(input.identity || "(unknown user)");
  }

  if (input.identity) {
    // NOTE (pre-existing, preserved verbatim): this in-memory identity update
    // is discarded by the re-read below — identity only persists via the
    // initAwareness path. Flagged in the fix6-locks report; fixing it is out
    // of scope for the locking change.
    state.identity = input.identity;
  }

  const results: ProcessedInsight[] = [];
  try {
  for (const insight of input.insights) {
    const found = insight.action && insight.action !== "new" ? resolveLessonTarget(insight.target) : null;
    // Confirming another project's lesson is fine; rewording or retiring it is that project's call.
    const own = (insight.source_project ?? input.project)?.toLowerCase();
    const otherOwner = insight.action === "confirm" ? undefined : found?.owners.find((o) => o.toLowerCase() !== own);
    const target = found === null || otherOwner !== undefined ? null : found.title;
    const targetMissing = insight.action !== undefined && insight.action !== "new" && target === null;
    // "confirm" is a save under the target's own title, which matches it exactly in both stores.
    const confirmed = insight.action === "confirm" ? target : null;
    const title = confirmed ?? insight.title;
    const action: StoredLessonAction | undefined =
      insight.action === undefined ? undefined : targetMissing || insight.action === "confirm" ? "new" : insight.action;
    // Reworded into a title another lesson already has, in whichever store: the target is retired there. Kept
    // under its own older id, it would make this project that lesson's first saver (firstSavers).
    const joins = action === "update" && lessonKey(title) !== lessonKey(target ?? "") &&
      lessonKey(resolveLessonTarget(title)?.title ?? "") === lessonKey(title);
    const how = action ? { action: joins ? "replace" as const : action, ...(target !== null ? { target } : {}) } : {};
    const result = await addInsight({
      title,
      evidence: insight.evidence,
      appliesWhen: insight.applies_when,
      source: insight.source,
      source_project: insight.source_project ?? input.project ?? "_global",
    }, how);
    // Rejected by quality gate — record reason, skip indexing
    if ("accepted" in result) {
      results.push({ title: insight.title, action: `rejected:${result.reason}` });
      continue;
    }
    const processed: ProcessedInsight = { title: insight.title, action: result.action };
    if (found !== null && otherOwner !== undefined) processed.target_not_owned = { title: found.title, project: otherOwner };
    else if (targetMissing) processed.target_not_found = insight.target ?? "";
    if (result.resurrected && confirmed === null) processed.resurrected = result.insight.title;
    // Merging into a lesson with the very same title is a plain confirmation.
    else if (result.action === "merged" && (action ? plainTitle(result.insight.title) : result.insight.title) !== title) processed.merged_into = result.insight.title;
    if (result.demoted) processed.demoted = result.demoted;
    if (result.archive_dropped) processed.archive_dropped = result.archive_dropped;

    const evicted: EvictedLesson[] = [];
    let targetHit = result.target_hit === true;
    const indexed = await addIndexedInsight(
      {
        title,
        source: insight.source,
        applies_when: insight.applies_when,
        projects: input.project ? [input.project] : undefined,
        file: undefined,
        severity: insight.severity ?? "important",
      },
      { ...how, onEvict: (e) => evicted.push(evictedOf(e, input.project)), onTarget: () => { targetHit = true; } },
    );
    // Said from what the stores did: another session may have retired the target since it was looked up.
    if (target !== null && (action === "update" || action === "replace")) {
      if (!targetHit) processed.target_not_found = target;
      else if (action === "update") processed.updated_from = target;
      else processed.replaced = target;
    }
    // A new index entry starts at confirmed_count 1; a confirmation is >= 2.
    processed.indexed = indexed === null ? "not_indexed" : indexed.confirmed_count === 1 ? "added" : "confirmed";
    if (evicted.length > 0) processed.evicted = evicted;
    results.push(processed);
  }
  } catch (err) {
    // Lessons before the failing one are already stored: keep their report.
    // (An eviction is reported only after its index write succeeded, because
    // addIndexedInsight throws before returning when the write fails.)
    throw new LessonSaveError(err, buildLessonSaveReport(results));
  }

  // Re-read + mutate + write as ONE locked span (fix6-locks: the old unlocked
  // read-here/write-below shape could overwrite a concurrent session's
  // addInsight between the re-read and the write).
  await mutateAwarenessState((current) => {
    // initAwareness/addInsight above make existence overwhelmingly likely, but
    // never throw inside the lock on a torn/vanished state file — rebuild.
    const s = current ?? createInitialState(input.identity || "(unknown user)");
    if (input.trajectory) {
      s.trajectory = input.trajectory;
    }
    if (input.blind_spots && input.blind_spots.length > 0) {
      s.blindSpots = input.blind_spots.slice(0, 10);
    }
    s.lastUpdated = new Date().toISOString();
    return { state: s, result: undefined };
  });

  const compounds = await detectCompoundInsights();

  return {
    success: true,
    insights_processed: results,
    compound_insights_detected: compounds.length,
    total_insights: readAwarenessState()?.topInsights.length ?? 0,
    file_path: path.join(getRoot(), "awareness.md"),
    lessons: buildLessonSaveReport(results),
  };
}
