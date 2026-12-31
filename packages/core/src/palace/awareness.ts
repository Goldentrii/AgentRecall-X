/**
 * Awareness system — a living 200-line document that compounds insights.
 *
 * Unlike the palace (room-based storage) or journal (temporal log),
 * awareness.md is a SELF-REWRITING document. Every update forces the
 * system to merge, compress, or demote — creating compounding knowledge.
 *
 * Structure:
 *   ## Identity (5 lines)         — who is the user, what matters
 *   ## Top Insights (20 items)    — ranked by relevance + confirmation count
 *   ## Compound Insights (5 max)  — patterns spanning 3+ individual insights
 *   ## Trajectory (3 lines)       — where is the work heading
 *   ## Blind Spots (3 lines)      — what the system suspects matters but hasn't confirmed
 *
 * Max 200 lines enforced. Overflow triggers merge/demote.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getRoot } from "../types.js";
import { ensureDir, writeTextAtomic, readTextFileTolerant } from "../storage/fs-utils.js";
import { extractKeywords } from "../helpers/auto-name.js";
import { tokenizeWords, NON_ASCII_RE } from "../helpers/tokenize.js";
import { withLock } from "../storage/filelock.js";
import { pickFairShareVictim, GLOBAL_OWNER } from "./fair-share.js";
import { syncToSupabase } from "../supabase/sync.js";
import { scrubForCloud, stringifyScrubbed } from "../storage/content-guard.js";
import { readSupabaseConfig } from "../supabase/config.js";

const MAX_LINES = 200;

/**
 * Fetch titles of insights archived via the dashboard (Supabase).
 * Used by session_start to exclude dashboard-archived insights from output.
 * Never blocks — returns empty array on any failure.
 */
export async function fetchDashboardArchivedTitles(): Promise<string[]> {
  const config = readSupabaseConfig();
  if (!config) return [];

  const url = config.supabase_url.replace(/\/+$/, "");
  const key = config.supabase_anon_key;
  try {
    const resp = await fetch(
      `${url}/rest/v1/ar_awareness?select=title&is_active=eq.false`,
      { headers: { apikey: key, Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(3000) }
    );
    if (!resp.ok) return [];
    const rows = await resp.json() as Array<{ title: string }>;
    return rows.map(r => r.title);
  } catch {
    return [];
  }
}

function awarenessPath(): string {
  return path.join(getRoot(), "awareness.md");
}

export function readAwareness(): string {
  const p = awarenessPath();
  if (!fs.existsSync(p)) return "";
  return fs.readFileSync(p, "utf-8");
}

/**
 * Lock discipline (fix6-locks):
 *   AWARENESS_STATE_LOCK ("awareness-state") guards BOTH awareness-state.json
 *   and awareness-archive.json — they are mutated together (demote/resurrect
 *   move insights between the two files), so a single lock keeps the pair
 *   consistent.
 *   AWARENESS_MD_LOCK ("awareness") guards awareness.md.
 * ORDERING: "awareness-state" → "awareness" (render runs inside the state
 * lock so a stale render can never overwrite a newer one). NEVER acquire
 * "awareness-state" while holding "awareness". Same-name nesting is a
 * deadlock — the *Unlocked internals below exist precisely so locked spans
 * never re-enter their own lock.
 */
const AWARENESS_STATE_LOCK = "awareness-state";
const AWARENESS_MD_LOCK = "awareness";

export async function writeAwareness(content: string): Promise<void> {
  await withLock(AWARENESS_MD_LOCK, () => {
    const p = awarenessPath();
    ensureDir(path.dirname(p));

    // Scrub BEFORE the local write — this is the GLOBAL, cross-project, always
    // surfaced-at-session_start document (highest exposure of any store in the
    // codebase). scrubForCloud was historically applied only on the re-read used
    // for the Supabase sync call below, leaving the on-disk awareness.md itself
    // carrying raw secrets/injection payloads regardless of cloud opt-in.
    const scrubbedContent = scrubForCloud(content);

    // Enforce 200-line max — truncate at section boundary, not mid-line
    const lines = scrubbedContent.split("\n");
    if (lines.length > MAX_LINES) {
      // Walk backwards from MAX_LINES to find the last clean section boundary
      let cutAt = MAX_LINES;
      for (let i = MAX_LINES - 1; i >= MAX_LINES - 20 && i >= 0; i--) {
        const line = lines[i];
        // Stop before a heading line (##) or blank line preceding one
        if (line.startsWith("## ") || (line === "" && i + 1 < lines.length && lines[i + 1].startsWith("## "))) {
          cutAt = i;
          break;
        }
      }
      const truncated = lines.slice(0, cutAt).join("\n") + "\n";
      fs.writeFileSync(p, truncated, "utf-8");
      // Async sync to Supabase (non-blocking) — already scrubbed, no re-scrub needed.
      syncToSupabase(p, truncated, "global", "awareness");
    } else {
      fs.writeFileSync(p, scrubbedContent, "utf-8");
      // Async sync to Supabase (non-blocking) — already scrubbed, no re-scrub needed.
      syncToSupabase(p, scrubbedContent, "global", "awareness");
    }
  });
}

export type InsightTrend = "stable" | "growing" | "weakening" | "stale";

/**
 * Compute trend from confirmation history and recency.
 * - growing:   3+ confirmations AND confirmed within last 7 days
 * - stale:     not confirmed in 30+ days
 * - weakening: confirmed but not seen in 14–30 days (fading)
 * - stable:    everything else
 */
export function computeTrend(insight: { confirmations: number; lastConfirmed: string }): InsightTrend {
  const daysSince = (Date.now() - new Date(insight.lastConfirmed).getTime()) / (1000 * 60 * 60 * 24);
  if (daysSince > 30) return "stale";
  if (insight.confirmations >= 3 && daysSince <= 7) return "growing";
  if (daysSince > 14) return "weakening";
  return "stable";
}

export interface Insight {
  id: string;
  title: string;
  evidence: string;
  confirmations: number;
  lastConfirmed: string;
  appliesWhen: string[];
  source: string;
  source_project?: string;
  severity?: "critical" | "important" | "minor";
  trend?: InsightTrend;
  /** What this lesson said before an explicit update, or the lesson it replaced (last one only). */
  previous?: { title: string; evidence: string };
}

/**
 * How a saved lesson relates to a stored one, stated by the saver instead of
 * guessed from the titles. "new": its own lesson, whatever it resembles.
 * "update": the target reworded or corrected; it keeps its id and count.
 * "replace": the target no longer holds; the new lesson starts at 1.
 */
export type StoredLessonAction = "new" | "update" | "replace";

export interface CompoundInsight {
  id: string;
  title: string;
  sourceInsights: string[];
  pattern: string;
  confidence: number;
}

export interface AwarenessState {
  identity: string;
  topInsights: Insight[];
  compoundInsights: CompoundInsight[];
  trajectory: string;
  blindSpots: string[];
  lastUpdated: string;
}

const AWARENESS_JSON_PATH = () => path.join(getRoot(), "awareness-state.json");
const AWARENESS_ARCHIVE_PATH = () => path.join(getRoot(), "awareness-archive.json");
const MAX_ARCHIVE = 50;

/**
 * Awareness top-insights cap (fix12 hygiene, 2026-09-12: was three bare `20`
 * literals in addInsight; exported so the saturation churn guard in
 * insight-promotion.ts reasons about the SAME cap instead of a fork).
 */
export const AWARENESS_TOP_INSIGHTS_CAP = 20;

export function readAwarenessState(): AwarenessState | null {
  const p = AWARENESS_JSON_PATH();
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(readTextFileTolerant(p));
  } catch {
    return null;
  }
}

/** Bare state write — caller MUST hold AWARENESS_STATE_LOCK. */
function writeAwarenessStateUnlocked(state: AwarenessState): void {
  const p = AWARENESS_JSON_PATH();
  ensureDir(path.dirname(p));
  state.lastUpdated = new Date().toISOString();
  // Scrub the state before it touches disk. session-start.ts reads
  // this file DIRECTLY (readAwarenessState()) to build its briefing — not just
  // via the rendered awareness.md — so an unscrubbed insight.evidence/title,
  // compound-insight pattern, trajectory, or blind-spot string here reaches
  // session_start injection even if the markdown render path is clean.
  // Atomic (tmp+rename): readers are lock-free, so a truncate-then-write here
  // could tear under a concurrent read — and a torn readAwarenessState()
  // returning null makes awareness-update's init path WIPE the whole state.
  writeTextAtomic(p, stringifyScrubbed(state, 2));
}

export async function writeAwarenessState(state: AwarenessState): Promise<void> {
  await withLock(AWARENESS_STATE_LOCK, () => writeAwarenessStateUnlocked(state));
}

/**
 * The ONE locked read-modify-write combinator for awareness state (fix6-locks).
 *
 * Every writer that reads awareness-state.json, mutates it, and writes it back
 * MUST go through this function — the whole span runs under
 * AWARENESS_STATE_LOCK (the old shape, where writeAwarenessState locked only
 * the final write, lost concurrent writers' insights wholesale: two processes
 * read the same state, each merged one insight, and the last write discarded
 * the other's — reproduced by awareness-state-concurrency.test.mjs).
 *
 * `fn` runs INSIDE the lock: it receives the freshly-read state (null if the
 * store has none) and returns `{ state?, result }`. When `state` is returned
 * it is written AND rendered (render happens inside the state lock, acquiring
 * the "awareness" md lock — the documented "awareness-state" → "awareness"
 * ordering) so renders can never land out of order. fn itself must be
 * synchronous and must NOT call any locked awareness API (addInsight,
 * writeAwarenessState, resurrectFromArchive, ... — the lock is not reentrant);
 * the *Unlocked internals are available to it via closure inside this module.
 */
export async function mutateAwarenessState<R>(
  fn: (current: AwarenessState | null) => { state?: AwarenessState; result: R },
): Promise<R> {
  return withLock(AWARENESS_STATE_LOCK, async () => {
    const out = fn(readAwarenessState());
    if (out.state) {
      writeAwarenessStateUnlocked(out.state);
      await renderAwareness(out.state);
    }
    return out.result;
  });
}

// ── Archive: demoted insights are preserved, not deleted ──────────────────

export function readAwarenessArchive(): Insight[] {
  const p = AWARENESS_ARCHIVE_PATH();
  if (!fs.existsSync(p)) return [];
  try {
    return JSON.parse(readTextFileTolerant(p));
  } catch {
    return [];
  }
}

/** Bare archive write — caller MUST hold AWARENESS_STATE_LOCK (the archive
 * shares the state lock: demote/resurrect mutate both files together). */
function writeAwarenessArchiveUnlocked(archive: Insight[]): void {
  const p = AWARENESS_ARCHIVE_PATH();
  ensureDir(path.dirname(p));
  // Keep newest first, cap at MAX_ARCHIVE. Scrubbed for the same reason as
  // writeAwarenessState — resurrectFromArchive() can bring an archived insight's
  // evidence/title back into the live topInsights list (and therefore back into
  // session_start injection) without ever passing through writeAwareness's render.
  // Atomic for the same torn-lock-free-reader reason as writeAwarenessStateUnlocked.
  writeTextAtomic(p, stringifyScrubbed(archive.slice(0, MAX_ARCHIVE), 2));
}

export async function writeAwarenessArchive(archive: Insight[]): Promise<void> {
  await withLock(AWARENESS_STATE_LOCK, () => writeAwarenessArchiveUnlocked(archive));
}

/**
 * Locked read-modify-write of awareness-archive.json (project-merge rewrites `source_project`). `fn` returns the new
 * archive, or null to write nothing. Returns whether it wrote. Same lock as the state file (never nest it).
 */
export async function mutateAwarenessArchive(fn: (archive: Insight[]) => Insight[] | null): Promise<boolean> {
  return withLock(AWARENESS_STATE_LOCK, () => {
    const next = fn(readAwarenessArchive());
    if (next === null) return false;
    writeAwarenessArchiveUnlocked(next);
    return true;
  });
}

/** A lesson named in a save report: its title and owning project. */
export interface LessonRef {
  title: string;
  project: string;
}

function lessonRef(i: Insight): LessonRef {
  return { title: i.title, project: i.source_project ?? "_global" };
}

/**
 * Remove and return the top lesson a full list gives up: one of the lowest
 * confirmation count, chosen by fair share (fair-share.ts) — the project with
 * the most top lessons, the saving project on a tie, then the oldest. Before,
 * a sort + pop took the NEWEST of the lowest tier whatever its project, so in a
 * list full of once-confirmed lessons each new lesson of a save demoted the one
 * saved just before it.
 */
function takeDemoted(top: Insight[], saving: string | undefined): Insight {
  // A missing or non-numeric count (hand-edited or old state) counts as 0, so min is never NaN.
  const conf = (i: Insight) => (Number.isFinite(i.confirmations) ? i.confirmations : 0);
  const min = Math.min(...top.map(conf));
  const found = pickFairShareVictim(top, {
    isCandidate: (i) => conf(i) === min,
    ownersOf: (i) => [i.source_project ?? GLOBAL_OWNER],
    ageOf: (i) => Date.parse(i.lastConfirmed),
    saving: saving ? [saving] : undefined,
  });
  // Never -1 (the lowest count always has a member); guard anyway so splice(-1) cannot pick at random.
  const idx = found === -1 ? top.length - 1 : found;
  return top.splice(idx, 1)[0];
}

/** What archiving a demoted lesson did (3.5.4 P0-4a). */
interface ArchiveOutcome {
  /** Title of the archived lesson the demoted one was merged into, if any. */
  merged_into?: string;
  /** Lessons that fell off the end of the archive (cap MAX_ARCHIVE). */
  dropped: LessonRef[];
}

/**
 * Archive a demoted insight. If a matching insight already exists in the
 * archive (the SAME lesson), strengthen it instead of writing a duplicate
 * row. Caller MUST hold AWARENESS_STATE_LOCK.
 *
 * fix-promotion-idempotence round 3 (2026-10-19) — independent re-review of
 * round 2 found this function still ran its OWN inline
 * duplicate-check (3-keyword extraction, overlap >= 2, no evidence, no
 * strength tiers) — a second, un-unified "same lesson" matcher that
 * findAwarenessTwin's unification never reached, because it runs at
 * ARCHIVE-WRITE time (the moment a top insight is demoted on cap-overflow),
 * not at the read-time "already represented?" decision round 2 unified.
 * Reproduced with the reviewer's own GPU/solar pair — two titles whose
 * keyword ratio is EXACTLY 0.5 over 6 keywords (round 2's own
 * findAwarenessTwin already treats this as correctly NOT a twin, since
 * isTwinStrength requires ratio > 0.5, not >= 0.5) — yet this function's
 * looser 3-keyword/overlap>=2 floor matched them anyway, discarding the
 * demoted insight's own title/evidence identity and silently inflating an
 * unrelated archived entry's confirmations with zero new real data (R7).
 *
 * Fixed: use bestArchiveTwin — the archive-only half of findAwarenessTwin's
 * rule, evidence-aware, same two tiers — instead of a separate inline
 * check. There is now exactly ONE decision point for "is this the same
 * lesson?" against the archive, on both the read side (represented?) and
 * this write side (should this demotion merge into an existing archive
 * row?). A genuinely identical demoted insight (exact title, ratio 1.0)
 * still merges exactly as before (R8, mirror) — this is strictly a
 * narrowing of a false-positive floor, not a new false negative.
 */
function archiveInsight(demoted: Insight): ArchiveOutcome {
  const archive = readAwarenessArchive();
  const existingIdx = bestArchiveTwin(demoted.title, demoted.evidence, archive);

  let merged_into: string | undefined;
  if (existingIdx !== null) {
    // Strengthen archived version
    archive[existingIdx].confirmations += demoted.confirmations;
    archive[existingIdx].lastConfirmed = demoted.lastConfirmed;
    merged_into = archive[existingIdx].title;
  } else {
    // Add to archive (newest first)
    archive.unshift(demoted);
  }

  // Over the cap: fair share (fair-share.ts) — the project with the most
  // archived lessons gives up its oldest (the archive is newest first), instead
  // of the archive's oldest lesson of whatever project. Name each one dropped.
  const dropped: LessonRef[] = [];
  while (archive.length > MAX_ARCHIVE) {
    const idx = pickFairShareVictim(archive, {
      isCandidate: () => true,
      ownersOf: (i) => [i.source_project ?? GLOBAL_OWNER],
      ageOf: (_i, pos) => -pos,
    });
    dropped.push(lessonRef(archive.splice(idx, 1)[0]));
  }
  writeAwarenessArchiveUnlocked(archive);
  return merged_into !== undefined ? { merged_into, dropped } : { dropped };
}

/**
 * Keyword-overlap ratio between two already-extracted `extractKeywords`
 * lists. Pure, symmetric-in-spirit comparison (direction doesn't matter for
 * the >ratio tests callers run). fix-promotion-idempotence round 2
 * (2026-10-19): this replaces the OLD archiveKeywordsOverlap/topBestMatch
 * pair, which used two DIFFERENT keyword-extraction depths on the archive
 * side (3 keywords for the archived title, 6 for top insights) — an
 * inconsistency independent-review called out. Both sides now extract 6
 * keywords, for archive AND top insights alike, via findAwarenessTwin.
 */
function keywordRatio(a: string[], b: string[]): number {
  const overlap = a.filter((k) => b.some((bk) => bk.includes(k) || k.includes(bk)));
  return overlap.length / Math.max(a.length, b.length, 1);
}

/**
 * addInsight's two-tier merge-strength rule, as ONE predicate:
 *   twin  IF ratio > 0.6
 *         OR (ratio > 0.5 AND evidenceOverlapAboveThreshold(newEvidence, candidateEvidence))
 * fix-promotion-idempotence round 2 (2026-10-19, orchestrator design):
 * previously only the ASCII top-insights path ran this full two-tier rule;
 * archive matches and the non-ASCII/CJK fallback used a WEAKER, evidence-
 * blind rule (any keyword/word overlap above a bare floor, no strength
 * tiering) — independent review found this let an archived or CJK insight
 * sharing only generic topic vocabulary silently and PERMANENTLY swallow a
 * genuinely new, correctly-confirmed insight forever. `candidateEvidence`
 * may be "" (an archived entry predating the evidence field, or absent
 * evidence) — evidenceOverlapAboveThreshold("", "") is always false, so an
 * evidence-less candidate can only ever match at the STRONG (>0.6) tier,
 * exactly as this round's design calls for ("If an archived entry has no
 * evidence field, only the strong tier can match it").
 */
function isTwinStrength(ratio: number, newEvidence: string, candidateEvidence: string): boolean {
  if (ratio > 0.6) return true;
  return ratio > 0.5 && evidenceOverlapAboveThreshold(newEvidence, candidateEvidence);
}

/**
 * The synthetic evidence promotion writes for every promoted insight
 * (insight-promotion.ts buildAutoPromotionEvidence: "Auto-promoted from
 * insights-index (confirmed N×, projects: …)"). It is the same text for
 * every promoted insight, so it is not evidence: left in, any two promoted
 * insights "shared evidence" and a moderate title match merged them.
 * Pinned by insight-twin-edge-cases.test.mjs (L).
 */
const AUTO_PROMOTION_EVIDENCE_RE = /Auto-promoted from insights-index \(confirmed \d+×, projects: [^)]*\)/g;

/**
 * addInsight's moderate-tier (0.5–0.6 ratio) tie-break: does the
 * candidate's evidence share > 0.3 keyword overlap with the matched existing
 * insight's evidence? Promotion's boilerplate is removed from both sides
 * first (AUTO_PROMOTION_EVIDENCE_RE), so evidence that is only that text
 * never overlaps and only the strong tier can match it. Pure.
 */
function evidenceOverlapAboveThreshold(newEvidence: string, existingEvidence: string): boolean {
  const existingEvKeywords = extractKeywords(existingEvidence.replace(AUTO_PROMOTION_EVIDENCE_RE, " "), 4);
  const newEvKeywords = extractKeywords(newEvidence.replace(AUTO_PROMOTION_EVIDENCE_RE, " "), 4);
  const evOverlap = newEvKeywords.filter((k) => existingEvKeywords.some((ek) => ek.includes(k) || k.includes(ek)));
  const evRatio = evOverlap.length / Math.max(newEvKeywords.length, existingEvKeywords.length, 1);
  return evRatio > 0.3;
}

/** Emoji, skin-tone modifiers, tag characters, variation selectors, ZWJ, keycap. */
const TITLE_KEY_DROP_RE = /[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u{E0020}-\u{E007F}\uFE0E\uFE0F\u200D\u20E3]/gu;
const LETTER_NUMBER_MARK_RE = /[\p{L}\p{N}\p{M}]/u;
const NUMBER_RE = /\p{N}/u;
const OPERATOR_CHARS = "<>=!";

/**
 * Normalized title key (3.6.3 twin matcher, rule A). Equal
 * non-empty keys are always the same lesson, on every path and in every
 * script, before any fuzzy comparison runs.
 *   NFKC → lower-case → drop emoji / variation selectors / ZWJ → fold curly
 *   quotes and dash variants → keep letters, numbers and marks, plus `+` and
 *   `#` (C++ ≠ C#), plus `'` `-` `.` only between two letters/numbers
 *   (don't, wi-fi, 3.6), plus operator runs of `< > = !` ("==" ≠ "===",
 *   "<" ≠ ">"; a run of only "!" is punctuation) and a `-` right before a
 *   digit ("-1" ≠ "1") → every other character becomes a space → collapse.
 * So "🔥 Always run…", "Don’t…" and "…en production." key the same as their
 * plain copies, while "C++" and "C#" stay different.
 */
export function titleKey(title: string): string {
  const t = String(title ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(TITLE_KEY_DROP_RE, "")
    .replace(/[\u2018\u2019\u201B\u02BC\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-");
  const ch = Array.from(t);
  let out = "";
  for (let i = 0; i < ch.length; i++) {
    const c = ch[i];
    if (OPERATOR_CHARS.includes(c)) {
      // A run of < > = ! is an operator ("==", "!==", "<=", "<") and part of
      // the key, set off by spaces ("a==b" keys like "a == b"); a run of only
      // "!" is punctuation.
      let j = i;
      while (j < ch.length && OPERATOR_CHARS.includes(ch[j])) j++;
      const run = ch.slice(i, j).join("");
      out += /[<>=]/.test(run) ? ` ${run} ` : " ";
      i = j - 1;
    } else if (LETTER_NUMBER_MARK_RE.test(c) || c === "+" || c === "#") {
      out += c;
    } else if (
      (c === "'" || c === "-" || c === ".") &&
      i > 0 && i < ch.length - 1 &&
      LETTER_NUMBER_MARK_RE.test(ch[i - 1]) && LETTER_NUMBER_MARK_RE.test(ch[i + 1])
    ) {
      out += c;
    } else if (c === "-" && i < ch.length - 1 && NUMBER_RE.test(ch[i + 1])) {
      out += c; // a sign: "-1" is not "1"
    } else {
      out += " ";
    }
  }
  return out.replace(/\s+/g, " ").trim();
}

/** Index of the first entry whose normalized key equals `key` (non-empty). */
function exactKeyIndex(key: string, list: ReadonlyArray<Pick<Insight, "title">>): number | null {
  if (key === "") return null;
  for (let i = 0; i < list.length; i++) {
    if (titleKey(list[i].title) === key) return i;
  }
  return null;
}

const LETTER_RE = /\p{L}/u;
const LATIN_LETTER_RE = /\p{Script=Latin}/u;

/**
 * Is the title mostly written in a script other than Latin (rule B)? Counts
 * letters only — digits, punctuation, symbols and emoji are ignored, and
 * accented Latin letters count as Latin — and routes by the majority, so an
 * em dash, a curly quote, "Café" or one Greek letter ("200 µs", which NFKC
 * turns into Greek μ) keeps an English title on the keyword rule, while
 * "MCP 工具描述必须写清楚参数含义" is routed by its Chinese letters.
 */
function hasNonLatinLetter(title: string): boolean {
  let latin = 0;
  let other = 0;
  for (const ch of String(title ?? "").normalize("NFKC")) {
    if (!LETTER_RE.test(ch)) continue;
    if (LATIN_LETTER_RE.test(ch)) latin++;
    else other++;
  }
  return other > latin;
}

interface TitleFeatures {
  nonLatin: boolean;
  /** Latin rule: extractKeywords(title, 6) on the original title (3.6.2). */
  keywords: string[];
  /** Other scripts: the distinct tokens of the normalized key. */
  tokens: string[];
}

/** The distinct tokens of a title's normalized key (Han runs segmented). */
function keyTokens(title: string): string[] {
  return [...new Set(tokenizeWords(titleKey(title), { minLength: 1 }))];
}

function titleFeatures(title: string): TitleFeatures {
  const t = String(title ?? "");
  const nonLatin = hasNonLatinLetter(t);
  return {
    nonLatin,
    keywords: nonLatin ? [] : extractKeywords(t, 6),
    tokens: nonLatin ? keyTokens(t) : [],
  };
}

/**
 * Rule D (titles with letters from another script): one title's token set is
 * fully contained in the other's, and the smaller set covers more than 0.6
 * of the larger. Inserted or reordered words merge; a substituted word never
 * does. There is no evidence tier: evidence keywords only see ASCII.
 */
function tokenContainment(a: string[], b: string[]): boolean {
  const [small, large] = a.length <= b.length ? [a, b] : [b, a];
  if (small.length === 0) return false;
  if (!small.every((t) => large.includes(t))) return false;
  if (small.length / Math.max(large.length, 1) <= 0.6) return false;
  // A merge that flips the meaning is never a merge.
  return !differsByNegation(small, large);
}

/**
 * Negation and prohibition markers, by script (a class table: extend it with
 * a row, not a branch). A title that differs from another only by one of
 * these says the opposite ("部署前运行测试" / "部署前不运行测试"), so the two
 * are never the same lesson. Matched as whole tokens of the normalized key
 * (the segmenter splits 不 / 不要 / 禁止 / 안 out as tokens); Korean 금지 also
 * as a prefix (금지합니다), Japanese negative endings as suffixes (しない).
 * A false hit only keeps two titles apart, the safe direction.
 */
const NEGATION_TOKENS: ReadonlySet<string> = new Set([
  // Chinese
  "不", "没", "没有", "别", "勿", "切勿", "禁止", "不要", "不能", "不可", "无需", "不必", "避免", "非", "未",
  // Korean
  "안", "못", "금지",
]);
const NEGATION_PREFIXES: readonly string[] = ["금지"];
const NEGATION_SUFFIXES: readonly string[] = ["ない", "ず"]; // Japanese

function isNegationToken(token: string): boolean {
  return (
    NEGATION_TOKENS.has(token) ||
    NEGATION_PREFIXES.some((p) => token.startsWith(p)) ||
    NEGATION_SUFFIXES.some((s) => token.endsWith(s))
  );
}

/** Does a token that only one of the two token lists has mark a negation? */
function differsByNegation(a: readonly string[], b: readonly string[]): boolean {
  const inA = new Set(a);
  const inB = new Set(b);
  return a.some((t) => !inB.has(t) && isNegationToken(t)) || b.some((t) => !inA.has(t) && isNegationToken(t));
}

/** Rule C applies: both titles all-Latin, each with >= 2 keywords. */
function keywordRuleApplies(a: TitleFeatures, b: TitleFeatures): boolean {
  return !a.nonLatin && !b.nonLatin && a.keywords.length >= 2 && b.keywords.length >= 2;
}

/**
 * Index of the archived entry (if any) that is the SAME lesson as
 * (title, evidence): an equal normalized key first, then the first entry
 * that passes the routed twin rule (Latin: keyword ratio + isTwinStrength;
 * other scripts: token containment). Pure — no file/lock access.
 */
function bestArchiveTwin(
  title: string,
  evidence: string,
  archive: ReadonlyArray<Pick<Insight, "title" | "evidence">>,
): number | null {
  return exactKeyIndex(titleKey(title), archive) ?? fuzzyArchiveTwin(title, evidence, archive);
}

/** The fuzzy half of bestArchiveTwin: first entry passing the twin rule. */
function fuzzyArchiveTwin(
  title: string,
  evidence: string,
  archive: ReadonlyArray<Pick<Insight, "title" | "evidence">>,
): number | null {
  const q = titleFeatures(title);
  for (let i = 0; i < archive.length; i++) {
    const a = archive[i];
    const c = titleFeatures(a.title);
    if (q.nonLatin || c.nonLatin) {
      if (tokenContainment(q.tokens, c.tokens)) return i;
    } else if (keywordRuleApplies(q, c)) {
      if (isTwinStrength(keywordRatio(q.keywords, c.keywords), evidence, a.evidence ?? "")) return i;
    }
    // A Latin side with fewer than 2 keywords: only the exact key can match.
  }
  return null;
}

/**
 * Index of the top insight (if any) that is the SAME lesson as
 * (title, evidence): an equal normalized key first; else, for Latin pairs,
 * the highest keyword-ratio candidate above 0.5, accepted only if it passes
 * the two-tier strength rule (3.6.2's highest-ratio-wins tie-break); else
 * the first token-containment match for pairs with another script. Pure.
 */
function bestTopTwin(
  title: string,
  evidence: string,
  topInsights: ReadonlyArray<Pick<Insight, "title" | "evidence">>,
): number | null {
  return exactKeyIndex(titleKey(title), topInsights) ?? fuzzyTopTwin(title, evidence, topInsights);
}

/** The fuzzy half of bestTopTwin (routed by script, see bestTopTwin). */
function fuzzyTopTwin(
  title: string,
  evidence: string,
  topInsights: ReadonlyArray<Pick<Insight, "title" | "evidence">>,
): number | null {
  const q = titleFeatures(title);
  let best: { idx: number; ratio: number } | null = null;
  let contained: number | null = null;
  for (let i = 0; i < topInsights.length; i++) {
    const c = titleFeatures(topInsights[i].title);
    if (q.nonLatin || c.nonLatin) {
      if (contained === null && tokenContainment(q.tokens, c.tokens)) contained = i;
    } else if (keywordRuleApplies(q, c)) {
      const ratio = keywordRatio(q.keywords, c.keywords);
      if (ratio > 0.5 && (!best || ratio > best.ratio)) best = { idx: i, ratio };
    }
  }
  if (best !== null && isTwinStrength(best.ratio, evidence, topInsights[best.idx].evidence ?? "")) {
    return best.idx;
  }
  return contained;
}

/**
 * THE one function that decides "is (title, evidence) the same lesson as
 * something already in awareness?" — used by BOTH addInsight (to decide
 * merge-into-top-twin / resurrect-archive-twin / add-new) and
 * promoteConfirmedInsights (represented = findAwarenessTwin(...) !== null).
 * No other function in this package re-implements this question; grep for
 * "twin" or "represented" finds only this decision point and its two thin
 * callers.
 *
 * fix-promotion-idempotence round 2 (2026-10-19, orchestrator design,
 * following independent review's HIGH finding): round 1 gave this strength
 * rule — ratio > 0.6 always matches; 0.5–0.6 only matches if evidence ALSO
 * overlaps > 0.3 — to the ASCII top-insights path alone (T6). The SAME rule
 * now applies uniformly to archive matches and the non-ASCII/CJK fallback,
 * which previously used a weaker, evidence-blind floor (archive: >=2 shared
 * keywords out of a 3-keyword archived-side extraction; CJK: >0.5 word
 * overlap, no evidence check at all). Both reproduced as "a genuinely new,
 * correctly-confirmed insight silently and permanently dropped, because an
 * UNRELATED archived or CJK entry shares only generic topic vocabulary" —
 * independent review's reproductions:
 *   (a) ASCII, archive: "Budget review process catches overspend before
 *       quarterly approval" (new, index confirmed_count 5) vs an archived
 *       "Code review process catches regressions before merge approval"
 *       (unrelated evidence) — old archive check said twin (shared
 *       "review process catches ... before ... approval" keywords); a real
 *       addInsight({title, plausible evidence}) call adds it as new.
 *   (b) CJK, top insights: "内存泄漏导致请求超时增加" (memory leak causes
 *       timeout increase) vs an unrelated top insight "连接池耗尽导致请求
 *       超时增加" (connection-pool exhaustion causes timeout increase) —
 *       old word-overlap check (ratio 0.556 on the generic "causes/
 *       request/timeout/increase" tail, no evidence check) said twin; a
 *       real addInsight call with real, unrelated evidence adds it as new.
 * Both are fixed by running isTwinStrength (the SAME rule, same two tiers)
 * for every path. Archive entries with no evidence field (evidence "")
 * can now only match at the strong (>0.6) tier — evidenceOverlapAboveThreshold
 * always returns false against an empty string, so this falls out of the
 * shared rule rather than needing a special case.
 *
 * This deliberately changes addInsight's real-observation behavior in one
 * way, stated in the 3.6.3 CHANGELOG entry: a WEAK archive match (0.5–0.6,
 * evidence doesn't overlap) no longer resurrects the wrong archived
 * insight — the observation is added as new, same as a weak top-insights
 * match always has been. Strong archive matches (>0.6) still resurrect
 * exactly as before.
 *
 * 3.6.3 twin matcher (rules A–E; insight-twin-edge-cases.test.mjs):
 *   A. An equal normalized key (titleKey) is checked first, top list then
 *      archive, for every title.
 *   B. Fuzzy matching is routed by the script of the letters.
 *   C. All-Latin pairs keep 3.6.2's keyword rule; with fewer than 2
 *      keywords on either side only the key can match.
 *   D. Pairs with letters from another script match only on full token
 *      containment with coverage > 0.6 (no evidence tier).
 * Before this, a stopword-only title never matched its own copy, two
 * unrelated titles sharing one keyword ("MCP 工具…" / "MCP 服务器…")
 * matched at 1.0, and unrelated same-frame CJK/JP/KR lessons merged.
 * When unsure the merge paths fail toward "apart": a false merge discards a
 * title and inflates an unrelated lesson; a duplicate loses nothing.
 *
 * Pure — no file/lock access, does not mutate its inputs. Archive is
 * checked before top insights, matching addInsight's pre-existing primacy
 * (resurrection was always attempted before the top-insights search).
 */
export function findAwarenessTwin(
  title: string,
  evidence: string,
  topInsights: ReadonlyArray<Pick<Insight, "title" | "evidence">>,
  archive: ReadonlyArray<Pick<Insight, "title" | "evidence">>,
): { where: "top" | "archive"; idx: number } | null {
  // 1. Exact normalized key: top list first, then the archive.
  const exact = findExactLesson(title, topInsights, archive);
  if (exact !== null) return exact;
  // 2. Fuzzy: archive before top (resurrection was always tried first).
  const archiveIdx = fuzzyArchiveTwin(title, evidence, archive);
  if (archiveIdx !== null) return { where: "archive", idx: archiveIdx };
  const topIdx = fuzzyTopTwin(title, evidence, topInsights);
  if (topIdx !== null) return { where: "top", idx: topIdx };
  return null;
}

/**
 * 3.6.2's promotion dedup check: exact lower-cased title, or word overlap
 * (words longer than 3 chars or non-ASCII) above 0.5 against any title.
 * Byte-identical to 3.6.2 (moved here from insight-promotion.ts, which
 * re-exports it). Not a twin rule: promotion's add-only mode uses it as an
 * extra "skip" check for titles with non-Latin letters only (rule E), where
 * it keeps 3.6.2's Chinese dedup; it is never used to merge.
 *
 * `existingTitlesLower` must be LOWERCASED awareness titles.
 */
export function titlePresentInAwareness(title: string, existingTitlesLower: Iterable<string>): boolean {
  const titleLower = title.toLowerCase();
  const words = tokenizeWords(title, { minLength: 0 });
  for (const existing of existingTitlesLower) {
    if (existing === titleLower) return true;
    const existingWords = tokenizeWords(existing, { minLength: 0 });
    if (words.length === 0 || existingWords.length === 0) continue;
    const overlap = words.filter((w) => existingWords.includes(w) && (w.length > 3 || NON_ASCII_RE.test(w))).length;
    if (overlap / Math.max(existingWords.length, words.length) > 0.5) return true;
  }
  return false;
}

/**
 * Thin boolean wrapper over findAwarenessTwin, kept for the existing public
 * API surface (dream-admission.ts's reporting pass, external consumers that
 * already import it by name). NOT a second matcher — it is a one-line
 * projection of findAwarenessTwin's result and can never disagree with it.
 */
export function isRepresentedInAwareness(
  title: string,
  topInsights: ReadonlyArray<Pick<Insight, "title" | "evidence">>,
  archive: ReadonlyArray<Pick<Insight, "title" | "evidence">>,
  evidence = "",
): boolean {
  return findAwarenessTwin(title, evidence, topInsights, archive) !== null;
}

/** The lesson with the same normalized title: top list first, then the archive. Pure. */
function findExactLesson(
  title: string,
  topInsights: ReadonlyArray<Pick<Insight, "title">>,
  archive: ReadonlyArray<Pick<Insight, "title">>,
): { where: "top" | "archive"; idx: number } | null {
  const key = titleKey(title);
  const top = exactKeyIndex(key, topInsights);
  if (top !== null) return { where: "top", idx: top };
  const archived = exactKeyIndex(key, archive);
  return archived !== null ? { where: "archive", idx: archived } : null;
}

/**
 * A lesson's title without the "CRYSTALLIZED: " mark safety consolidation puts
 * on it in awareness only (the index keeps the plain title).
 */
export function plainTitle(title: string): string {
  return String(title ?? "").replace(/^\s*CRYSTALLIZED:\s*/, "");
}

/** The key explicit lesson actions match on: the same lesson in every store, marked or not. */
export function lessonKey(title: string): string {
  return titleKey(plainTitle(title));
}

/** findExactLesson for explicit actions: also sees through the CRYSTALLIZED mark. */
function findStatedLesson(title: string, topInsights: Insight[], archive: Insight[]): { where: "top" | "archive"; idx: number } | null {
  const key = lessonKey(title);
  if (key === "") return null;
  const top = topInsights.findIndex((i) => lessonKey(i.title) === key);
  if (top !== -1) return { where: "top", idx: top };
  const archived = archive.findIndex((i) => lessonKey(i.title) === key);
  return archived !== -1 ? { where: "archive", idx: archived } : null;
}

/** Pop `archive[idx]`, bump its confirmations by 1 (rediscovery boost), and
 * write the archive back. Caller MUST hold AWARENESS_STATE_LOCK. Same side
 * effects as the old resurrectFromArchiveUnlocked, just driven by an
 * explicit index from findAwarenessTwin instead of its own internal
 * keyword search (fix-promotion-idempotence round 2, 2026-10-19). */
function resurrectArchiveEntryAt(archive: Insight[], idx: number): Insight {
  const [resurrected] = archive.splice(idx, 1);
  resurrected.confirmations += 1;
  writeAwarenessArchiveUnlocked(archive);
  return resurrected;
}

/**
 * Legacy, keyword-only archive lookup. NOT used by addInsight's or
 * promotion's "same lesson" decision anymore (that is findAwarenessTwin,
 * above) — this answers a DIFFERENT question (does ANY archived title share
 * >= 2 of these 3 caller-supplied keywords?) for any external caller that
 * already imports it by name. Kept byte-identical for API compatibility;
 * not wired into addInsight internally as of fix-promotion-idempotence
 * round 2 (2026-10-19). Caller MUST hold AWARENESS_STATE_LOCK.
 */
function resurrectFromArchiveUnlocked(keywords: string[]): Insight | null {
  const archive = readAwarenessArchive();

  for (let i = 0; i < archive.length; i++) {
    const aKeywords = extractKeywords(archive[i].title, 3);
    const overlap = keywords.filter((k) => aKeywords.some((ak) => ak.includes(k) || k.includes(ak)));
    if (overlap.length >= 2) {
      // Remove from archive and return for resurrection
      const [resurrected] = archive.splice(i, 1);
      resurrected.confirmations += 1; // boost for being rediscovered
      writeAwarenessArchiveUnlocked(archive);
      return resurrected;
    }
  }

  return null;
}

/** Locked wrapper for external callers. */
export async function resurrectFromArchive(keywords: string[]): Promise<Insight | null> {
  return withLock(AWARENESS_STATE_LOCK, () => resurrectFromArchiveUnlocked(keywords));
}

export function createInitialState(identity: string): AwarenessState {
  return {
    identity,
    topInsights: [],
    compoundInsights: [],
    trajectory: "",
    blindSpots: [],
    lastUpdated: new Date().toISOString(),
  };
}

/**
 * Initialize awareness from scratch.
 */
export async function initAwareness(identity: string): Promise<AwarenessState> {
  return mutateAwarenessState((_current) => {
    const state = createInitialState(identity);
    return { state, result: state };
  });
}

/**
 * Add or merge an insight into the awareness state.
 * If similar insight exists (by title keyword overlap), merge and strengthen.
 * If new, add and demote lowest if over 20.
 */
export interface AddInsightOutcome {
  action: "merged" | "added" | "replaced";
  insight: Insight;
  /**
   * 3.5.4 P0-4a. The new title was NOT stored: an archived lesson sharing its
   * keywords came back instead, and `insight` is that archived lesson
   * (`action` stays "added" for compatibility).
   */
  resurrected?: true;
  /** `opts.target` was here and was updated or retired. */
  target_hit?: true;
  /** A lesson moved from the top list to the archive to make room. */
  demoted?: LessonRef & { archived_into?: string };
  /** Lessons that fell off the end of the archive (cap 50) as a result. */
  archive_dropped?: LessonRef[];
}

function withDemotion(out: AddInsightOutcome, demoted: Insight, archived: ArchiveOutcome): AddInsightOutcome {
  return {
    ...out,
    demoted: archived.merged_into !== undefined
      ? { ...lessonRef(demoted), archived_into: archived.merged_into }
      : lessonRef(demoted),
    ...(archived.dropped.length > 0 ? { archive_dropped: archived.dropped } : {}),
  };
}

/** Options for addInsight. Both default to off (a real observation). */
export interface AddInsightOptions {
  /**
   * Add-only (insight promotion). If (title, evidence) already has a twin in
   * the top insights or the archive (findAwarenessTwin), return
   * `{ accepted: false, reason: "already_represented" }` instead of merging
   * or resurrecting. Decided inside AWARENESS_STATE_LOCK, so two concurrent
   * promotion passes cannot both add-then-merge the same lesson.
   */
  ifAbsent?: boolean;
  /**
   * With a full top list, refuse (`{ accepted: false, reason: "top_full" }`)
   * unless the new insight's confirmations (see initialConfirmations) are
   * strictly greater than the weakest top insight's. Otherwise it would
   * displace an equal-or-stronger lesson and could itself be the next one
   * demoted, churning real lessons through the archive (which drops its
   * oldest entry at 50). Applies to the add path; with `ifAbsent` set, that
   * is the only path that writes.
   */
  ifRoom?: boolean;
  /**
   * Promotion only: store a NEW insight with this many confirmations
   * instead of 1 — its insights-index confirmed_count, the evidence it was
   * promoted on (capacity rule b). It is not
   * represented anywhere yet, so nothing is double counted. Ignored unless
   * it is an integer >= 1; never applied to a merge or resurrection.
   */
  initialConfirmations?: number;
  /**
   * The saver says how this lesson relates to a stored one, so no title
   * similarity is used: only an equal normalized title still matches. For
   * "update" / "replace", `target` is the stored lesson's title; when this
   * store does not have it, the lesson is stored as "new".
   */
  action?: StoredLessonAction;
  target?: string;
}

export async function addInsight(
  newInsight: Omit<Insight, "id" | "confirmations" | "lastConfirmed"> & { source_project?: string },
  opts: AddInsightOptions = {},
): Promise<AddInsightOutcome | { accepted: false; reason: string }> {
  // ── Quality gate — reject obviously bad insights ──────────────────────────
  const title = newInsight.title?.trim() ?? "";
  // CJK-aware word count (fix #3, 2026-09-11): the pre-fix
  // `title.split(/\s+/)` counted an unspaced CJK title as ONE "word" and
  // rejected every such insight as title_too_short — the final dead gate in
  // the CJK promotion chain (insights-index confirm-first → promotion dedup
  // → THIS gate). tokenizeWords segments Han runs via Intl.Segmenter;
  // minLength 1 preserves the old ASCII semantics exactly (any
  // whitespace-delimited word counted, regardless of length).
  if (tokenizeWords(title, { minLength: 1 }).length < 3) return { accepted: false, reason: "title_too_short" };
  // A title made only of emoji or symbols ("🔥 🚀 ✅", "→ ← ↑") has an empty
  // normalized key and no keywords, so nothing could ever match it — not
  // even its own copy, and promotion would re-add it on every run.
  if (titleKey(title) === "") return { accepted: false, reason: "title_no_words" };
  if (/^test\s+insight/i.test(title)) return { accepted: false, reason: "test_fixture" };
  if (!newInsight.evidence || newInsight.evidence.trim().length < 5) return { accepted: false, reason: "no_evidence" };
  // Scrubbed here, not only on write: the merge below and renderAwareness cut the
  // evidence to a length, and half a secret is no longer recognised as one.
  newInsight = { ...newInsight, evidence: scrubForCloud(newInsight.evidence) };

  // fix6-locks: the ENTIRE read→merge→write span runs under the state lock
  // via mutateAwarenessState — the old shape (unlocked read, locked write)
  // lost concurrent sessions' insights wholesale.
  return mutateAwarenessState<AddInsightOutcome | { accepted: false; reason: string }>((current) => {
  let state = current;
  if (!state) {
    state = createInitialState("(unknown user)");
  }

  const now = new Date().toISOString();

  // fix-promotion-idempotence round 2 (2026-10-19): merge-vs-resurrect-vs-add
  // is now decided ENTIRELY by findAwarenessTwin — the same function
  // promotion uses to answer "already represented?" — instead of a
  // separate resurrect-by-keyword search followed by a separate
  // top-insights bestMatch loop with its own, weaker archive rule.
  const archive = readAwarenessArchive();
  // ONE decision (findAwarenessTwin), the same one promotion uses: exact
  // normalized key in the top list, then in the archive, then the fuzzy
  // archive twin, then the fuzzy top twin.
  let previous: Insight["previous"];
  if ((opts.action === "update" || opts.action === "replace") && opts.target) {
    const hit = findStatedLesson(opts.target, state.topInsights, archive);
    if (hit !== null) {
      // Taken out of its list either way: "update" puts the same lesson back
      // reworded, "replace" lets the new lesson take over. A retired lesson is
      // not archived, or a later save would resurrect it; its text stays in
      // `previous`.
      const [old] = (hit.where === "top" ? state.topInsights : archive).splice(hit.idx, 1);
      if (hit.where === "archive") writeAwarenessArchiveUnlocked(archive);
      previous = { title: plainTitle(old.title), evidence: old.evidence };
      // Reworded into a title another lesson already has: fall through and
      // join that lesson instead of keeping two rows with one title.
      if (opts.action === "update" && findStatedLesson(title, state.topInsights, archive) === null) {
        const updated: Insight = {
          ...old,
          title: newInsight.title,
          evidence: newInsight.evidence,
          confirmations: old.confirmations + 1,
          lastConfirmed: now,
          appliesWhen: newInsight.appliesWhen,
          source: newInsight.source,
          severity: newInsight.severity ?? old.severity,
          previous,
        };
        updated.trend = computeTrend(updated);
        const out: AddInsightOutcome = { action: "merged" as const, insight: updated, target_hit: true };
        if (state.topInsights.length < AWARENESS_TOP_INSIGHTS_CAP) {
          state.topInsights.push(updated);
          return { state, result: out };
        }
        const demoted = takeDemoted(state.topInsights, updated.source_project);
        state.topInsights.push(updated);
        return { state, result: withDemotion(out, demoted, archiveInsight(demoted)) };
      }
    }
  }
  const hitTarget = previous ? { target_hit: true as const } : {};
  const twin = opts.action
    ? findStatedLesson(title, state.topInsights, archive)
    : findAwarenessTwin(title, newInsight.evidence, state.topInsights, archive);

  // Add-only mode (promotion): any twin, top or archive, means "already
  // represented" — no merge, no resurrection, no write. For titles mostly in
  // a non-Latin script, 3.6.2's word-overlap check against the top list also
  // counts (rule E): it keeps 3.6.2's Chinese dedup in promotion, and it can
  // only cause a skip, never a merge. It deliberately takes NO negation
  // exception: a skip writes nothing (the lesson stays in the index), so
  // promotion fails toward "skip" exactly as 3.6.2 did, while the merge
  // paths keep the exception and a real observation of a correction is
  // stored as its own lesson.
  if (
    opts.ifAbsent &&
    (twin !== null ||
      (hasNonLatinLetter(title) &&
        titlePresentInAwareness(title, state.topInsights.map((i) => String(i.title ?? "").toLowerCase()))))
  ) {
    return { result: { accepted: false as const, reason: "already_represented" } };
  }

  if (twin?.where === "archive") {
    const resurrected = resurrectArchiveEntryAt(archive, twin.idx);
    // Skip if an insight with the same ID already exists in topInsights
    // (defensive dedup guard — the archive entry is already removed+written
    // above regardless, matching the pre-existing behavior this preserves).
    if (!state.topInsights.some((i) => i.id === resurrected.id)) {
      // resurrectArchiveEntryAt already bumps confirmations by 1 — don't double-bump
      resurrected.lastConfirmed = now;
      if (!resurrected.evidence.includes(newInsight.evidence.slice(0, 40))) {
        const merged = `${resurrected.evidence} | ${newInsight.evidence}`;
        resurrected.evidence = merged.length > 1500 ? merged.slice(0, 1500) : merged;
      }
      for (const aw of newInsight.appliesWhen) {
        if (!resurrected.appliesWhen.includes(aw)) {
          resurrected.appliesWhen.push(aw);
        }
      }
      // The target's text survives in the lesson that took its place.
      if (previous) resurrected.previous = previous;
      resurrected.trend = computeTrend(resurrected);
      const out: AddInsightOutcome = { action: "added" as const, insight: resurrected, resurrected: true, ...hitTarget };
      // Enforce the top-insights cap — demote one if full. Chosen BEFORE the
      // resurrected lesson joins the list, as for a new lesson below, so the
      // lesson just brought back is never sent straight back to the archive.
      if (state.topInsights.length >= AWARENESS_TOP_INSIGHTS_CAP) {
        state.topInsights.sort((a, b) => b.confirmations - a.confirmations);
        const demoted = takeDemoted(state.topInsights, resurrected.source_project);
        state.topInsights.push(resurrected);
        return { state, result: withDemotion(out, demoted, archiveInsight(demoted)) };
      }
      state.topInsights.push(resurrected);
      return { state, result: out };
    }
    // Dedup collision (pre-existing defensive edge case): fall through to a
    // top-only twin check below, exactly as the original code did after an
    // id-collision on resurrection.
  }

  const topIdx = twin === null ? null : twin.where === "top" ? twin.idx : bestTopTwin(title, newInsight.evidence, state.topInsights);

  if (topIdx !== null) {
    const existing = state.topInsights[topIdx];
    // isTwinStrength already applied BOTH strength tiers (>0.6 unconditional,
    // or >0.5 with evidence overlap > 0.3) inside bestTopTwin — no further
    // evidence check needed here; any topIdx match IS a merge.
    existing.confirmations++;
    existing.lastConfirmed = now;
    // Only append evidence if it's not already present (prevents "evidence | evidence")
    if (!existing.evidence.includes(newInsight.evidence.slice(0, 40))) {
      const merged = `${existing.evidence} | ${newInsight.evidence}`;
      existing.evidence = merged.length > 1500 ? merged.slice(0, 1500) : merged;
    }
    for (const aw of newInsight.appliesWhen) {
      if (!existing.appliesWhen.includes(aw)) {
        existing.appliesWhen.push(aw);
      }
    }
    if (previous) existing.previous = previous;
    existing.trend = computeTrend(existing);
    return { state, result: { action: "merged" as const, insight: existing, ...hitTarget } };
  }
  // No twin anywhere (top or archive) → fall through to the "new insight" path below


  // New insight
  const initial = opts.initialConfirmations;
  const insight: Insight = {
    id: `insight-${Date.now()}`,
    title: newInsight.title,
    evidence: newInsight.evidence,
    confirmations: Number.isInteger(initial) && (initial as number) >= 1 ? (initial as number) : 1,
    lastConfirmed: now,
    appliesWhen: newInsight.appliesWhen,
    source: newInsight.source,
    source_project: newInsight.source_project ?? "_global",
    severity: (newInsight as { severity?: "critical" | "important" | "minor" }).severity,
    trend: "stable",
    ...(previous ? { previous } : {}),
  };

  if (state.topInsights.length < AWARENESS_TOP_INSIGHTS_CAP) {
    state.topInsights.push(insight);
    return { state, result: { action: "added" as const, insight, ...hitTarget } };
  }

  if (opts.ifRoom) {
    const weakest = Math.min(...state.topInsights.map((i) => i.confirmations ?? 0));
    if (!(insight.confirmations > weakest)) {
      return { result: { accepted: false as const, reason: "top_full" } };
    }
  }

  // Over the cap: demote a lowest-confirmation insight to archive (not deleted), by fair share
  state.topInsights.sort((a, b) => b.confirmations - a.confirmations);
  const demoted = takeDemoted(state.topInsights, insight.source_project);
  const archived = archiveInsight(demoted);
  state.topInsights.push(insight);

  return { state, result: withDemotion({ action: "replaced" as const, insight, ...hitTarget }, demoted, archived) };
  }); // end mutateAwarenessState
}

/**
 * Detect compound insights — patterns spanning 3+ individual insights.
 * Looks for shared appliesWhen keywords across insights.
 */
export async function detectCompoundInsights(): Promise<CompoundInsight[]> {
  // fix6-locks: read→derive→write span under the state lock (same lost-update
  // class as addInsight).
  return mutateAwarenessState((state) => {
  if (!state || state.topInsights.length < 3) return { result: [] };

  // Group insights by shared appliesWhen keywords
  const keywordMap = new Map<string, Insight[]>();
  for (const insight of state.topInsights) {
    for (const aw of insight.appliesWhen) {
      const key = aw.toLowerCase();
      if (!keywordMap.has(key)) keywordMap.set(key, []);
      keywordMap.get(key)!.push(insight);
    }
  }

  const compounds: CompoundInsight[] = [];
  for (const [keyword, insights] of keywordMap) {
    if (insights.length >= 3) {
      const id = `compound-${keyword}`;
      // Don't duplicate
      if (state.compoundInsights.some((c) => c.id === id)) continue;

      compounds.push({
        id,
        title: `Pattern: "${keyword}" appears across ${insights.length} insights`,
        sourceInsights: insights.map((i) => i.id),
        pattern: insights.map((i) => i.title).join(" + "),
        confidence: Math.min(1.0, insights.length * 0.25),
      });
    }
  }

  if (compounds.length > 0) {
    state.compoundInsights = [...state.compoundInsights, ...compounds].slice(0, 10);
    return { state, result: compounds };
  }

  return { result: compounds };
  }); // end mutateAwarenessState
}

/**
 * Wave 3: a crystallization CANDIDATE — raw material for the reasoner, NOT a
 * synthesized principle. The LLM (dreaming loop) decides whether/how to
 * crystallize; this detector only surfaces clusters of related insights.
 */
export interface CrystallizationCandidate {
  /** The ≥2 shared appliesWhen keywords that bind this cluster. */
  shared_keywords: string[];
  /** Insight ids in the cluster (size ≥ minCluster). */
  insight_ids: string[];
  /** Titles, for human/LLM reading (no synthesis performed). */
  insight_titles: string[];
  /** Cluster size. */
  size: number;
  /** Sum of confirmations across the cluster (≥ minTotalConfirm). */
  total_confirmations: number;
  /** fix10: members already CRYSTALLIZED — they count as cluster EVIDENCE
   *  (their confirmations contribute) but must never be re-graduated.
   *  Always 0 unless `includeCrystallizedEvidence` was requested. */
  crystallized_members: number;
  /** size − crystallized_members. Guaranteed ≥ 1: a cluster made only of
   *  already-crystallized insights carries no NEW evidence and is dropped. */
  fresh_members: number;
}

/**
 * Detect crystallization CANDIDATES — clusters of ≥`minCluster` top-insights
 * that share ≥2 `appliesWhen` keywords and together have ≥`minTotalConfirm`
 * confirmations. Returns candidates ONLY — it writes no synthesized principle
 * (synthesis is the LLM's job, per Decision #3 / the Wave 3 review gate).
 *
 * Operates on the GLOBAL awareness singleton (no project arg — readAwarenessState
 * takes none). Excludes insights already prefixed CRYSTALLIZED / CRITICAL.
 *
 * fix10 (2026-09-12) — the self-consuming seed rule: excluding CRYSTALLIZED
 * insights entirely meant that once a cluster crystallized, its mass could
 * never help a NEW related insight reach minCluster again — clusters consumed
 * themselves and the gate went permanently quiet (09-10 dream report: largest
 * cluster = 2 insights / 18× confirmed, blocked by the 3-insight minimum
 * while a related CRYSTALLIZED insight sat excluded). With
 * `includeCrystallizedEvidence: true`, CRYSTALLIZED insights count as cluster
 * EVIDENCE (membership + confirmations) but a qualifying cluster must carry
 * ≥1 fresh (non-crystallized) member, and the deterministic graduation path
 * (safety-consolidation.ts) skips any cluster with crystallized members so
 * nothing is ever re-graduated. CRITICAL insights stay excluded in both modes
 * (they don't crystallize — they stay sharp). Default `false` preserves the
 * pre-fix behavior exactly.
 */
export function findCrystallizationCandidates(
  opts: { minCluster?: number; minTotalConfirm?: number; includeCrystallizedEvidence?: boolean } = {},
): CrystallizationCandidate[] {
  const minCluster = opts.minCluster ?? 3;
  const minTotalConfirm = opts.minTotalConfirm ?? 5;
  const includeCrystallized = opts.includeCrystallizedEvidence === true;

  const state = readAwarenessState();
  if (!state || state.topInsights.length < minCluster) return [];

  const isCrystallized = (i: Insight): boolean => /^\s*crystallized\b/i.test(i.title ?? "");

  // Exclude insights already crystallized or marked critical (case-insensitive
  // title prefix — tolerate "CRYSTALLIZED:", "CRITICAL ", etc.). When
  // includeCrystallizedEvidence is set, crystallized insights stay eligible
  // as evidence; CRITICAL is excluded unconditionally.
  const eligible = state.topInsights.filter((i) =>
    includeCrystallized
      ? !/^\s*critical\b/i.test(i.title ?? "")
      : !/^\s*(crystallized|critical)\b/i.test(i.title ?? ""),
  );
  if (eligible.length < minCluster) return [];

  // Normalize appliesWhen tokens once per insight.
  const tokensOf = (i: Insight): Set<string> =>
    new Set((i.appliesWhen ?? []).map((k) => k.toLowerCase().trim()).filter(Boolean));

  // Build candidate clusters keyed on every unordered pair of shared keywords.
  // An insight joins a pair's cluster only if it contains BOTH keywords — this
  // guarantees every member shares ≥2 keywords with the cluster's signature.
  const byPair = new Map<string, Insight[]>();
  for (const ins of eligible) {
    const toks = [...tokensOf(ins)].sort();
    for (let a = 0; a < toks.length; a++) {
      for (let b = a + 1; b < toks.length; b++) {
        const key = `${toks[a]}|${toks[b]}`;
        if (!byPair.has(key)) byPair.set(key, []);
        byPair.get(key)!.push(ins);
      }
    }
  }

  const candidates: CrystallizationCandidate[] = [];
  const seenMemberSets = new Set<string>();
  // Highest-confirmation clusters first so dedup keeps the strongest signature.
  const pairs = [...byPair.entries()].sort(
    (x, y) =>
      y[1].reduce((s, i) => s + i.confirmations, 0) - x[1].reduce((s, i) => s + i.confirmations, 0),
  );

  for (const [key, members] of pairs) {
    if (members.length < minCluster) continue;
    const totalConfirm = members.reduce((s, i) => s + i.confirmations, 0);
    if (totalConfirm < minTotalConfirm) continue;

    // fix10: crystallized members are evidence, never the whole cluster — a
    // cluster with zero fresh members has nothing new to say.
    const crystallizedMembers = members.filter(isCrystallized).length;
    const freshMembers = members.length - crystallizedMembers;
    if (freshMembers < 1) continue;

    const ids = members.map((m) => m.id).sort();
    const memberKey = ids.join(",");
    if (seenMemberSets.has(memberKey)) continue; // same cluster via a different pair
    seenMemberSets.add(memberKey);

    candidates.push({
      shared_keywords: key.split("|"),
      insight_ids: ids,
      insight_titles: members.map((m) => m.title),
      size: members.length,
      total_confirmations: totalConfirm,
      crystallized_members: crystallizedMembers,
      fresh_members: freshMembers,
    });
  }

  return candidates;
}

/**
 * Render awareness state into the 200-line markdown document.
 */
export async function renderAwareness(state: AwarenessState): Promise<void> {
  const lines: string[] = [];

  lines.push("# Awareness");
  lines.push(`> Last updated: ${state.lastUpdated}`);
  lines.push("");

  // Identity
  lines.push("## Identity");
  lines.push(state.identity || "_(not set)_");
  lines.push("");

  // Top insights (sorted by confirmations)
  lines.push("## Top Insights");
  lines.push("");
  const sorted = [...state.topInsights].sort((a, b) => b.confirmations - a.confirmations);
  for (const insight of sorted) {
    const trend = insight.trend ?? computeTrend(insight);
    lines.push(`### ${insight.title} (${insight.confirmations}x confirmed)`);
    lines.push(`- Evidence: ${insight.evidence.slice(0, 600)}`);
    lines.push(`- Applies when: ${insight.appliesWhen.join(", ")}`);
    const sourceLabel = insight.source_project
      ? `${insight.source} [${insight.source_project}]`
      : insight.source;
    lines.push(`- Source: ${sourceLabel} | Last: ${insight.lastConfirmed.slice(0, 10)} | Trend: ${trend}`);
    lines.push("");
  }

  // Compound insights
  if (state.compoundInsights.length > 0) {
    lines.push("## Compound Insights");
    lines.push("");
    for (const ci of state.compoundInsights) {
      lines.push(`### ${ci.title} (confidence: ${ci.confidence.toFixed(2)})`);
      lines.push(`- Pattern: ${ci.pattern.slice(0, 400)}`);
      lines.push(`- Sources: ${ci.sourceInsights.length} insights`);
      lines.push("");
    }
  }

  // Trajectory
  lines.push("## Trajectory");
  lines.push(state.trajectory || "_(not set — will emerge after 3+ sessions)_");
  lines.push("");

  // Blind spots
  lines.push("## Blind Spots");
  if (state.blindSpots.length > 0) {
    for (const bs of state.blindSpots) {
      lines.push(`- ${bs}`);
    }
  } else {
    lines.push("_(none detected yet)_");
  }

  await writeAwareness(lines.join("\n"));
}
