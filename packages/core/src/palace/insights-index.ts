/**
 * Cross-project insights index.
 *
 * A single JSON file mapping insights to situations.
 * When an agent starts a task, it can query: "what insights apply here?"
 * The system matches the current context against `applies_when` keywords.
 *
 * Global scope: ~/.agent-recall/insights-index.json
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getRoot } from "../types.js";
import { ensureDir, readTextFileTolerant, writeTextAtomicPrivate } from "../storage/fs-utils.js";
import { syncToSupabase } from "../supabase/sync.js";
import { stringifyScrubbed } from "../storage/content-guard.js";
import { withLock } from "../storage/filelock.js";
import { pickFairShareVictim, GLOBAL_OWNER } from "./fair-share.js";
import { lessonKey, type StoredLessonAction } from "./awareness.js";
import { tokenizeWords, NON_ASCII_RE } from "../helpers/tokenize.js";
import { stem } from "../helpers/normalize.js";

/**
 * Most lessons the index holds, over all projects. Was 200 until 2026-12-30:
 * about 40 projects filled it, and at least 245 lessons were evicted in five
 * weeks. The whole file is read and written per save, so the limit is what
 * keeps a save fast (about 0.1 s per lesson at 2,000).
 */
export const INSIGHTS_INDEX_CAP = 2000;

// ── Stopwords for title normalization ────────────────────────────────────────
const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "but", "in", "on", "at", "to", "for",
  "of", "with", "by", "from", "is", "are", "was", "were", "be", "been",
  "being", "have", "has", "had", "do", "does", "did", "will", "would",
  "could", "should", "may", "might", "shall", "can", "this", "that",
  "these", "those", "it", "its", "not", "no", "nor", "so", "yet", "both",
  "either", "neither", "each", "any", "all", "more", "most", "other",
  "than", "then", "when", "where", "which", "who", "how", "why", "what",
  "as", "if", "up", "out", "about", "into", "through", "during", "before",
  "after", "above", "below", "between", "just", "also", "only", "even",
]);

// Punctuation/symbol strip for title identity: everything that is not a
// letter, number, or whitespace becomes a space. Applied AFTER NFKC (so
// full-width punctuation like ！？ is caught, and decomposed accents are
// re-composed first) and BEFORE tokenizeWords (whose own internal NFKC is
// then a no-op). Deliberately NOT tokenizeWords' `asciiStripRegex` option:
// that path re-normalizes to NFKD, which splits kana at their dakuten
// (ビ → ヒ + U+3099) and decomposes hangul syllables into jamo — stripping
// composed CJK characters into fragments is exactly the identity-mangling
// this fix removes. `\p{L}\p{N}` (not `[a-z0-9]`) is the fix #2 review
// precedent (corrections.ts distillRuleIdentity, code-review HIGH-2):
// hangul/kana/etc. must survive as tokens instead of collapsing to the
// empty — and therefore match-anything — identity.
const TITLE_STRIP_RE = /[^\p{L}\p{N}\s]+/gu;

/**
 * Normalize a title for similarity comparison, CJK-aware (fix #3, 2026-09-11):
 *   - NFKC-normalize, strip punctuation/symbols (script-agnostic: `\p{L}\p{N}`)
 *   - segment Han runs with the shared tokenizer (Intl.Segmenter word path);
 *     non-Han scripts (Latin, hangul, kana, …) split on whitespace
 *   - lowercase the non-Han stream, drop English stopwords from it
 *   - drop ASCII tokens shorter than 3 characters; non-ASCII tokens are NEVER
 *     length-filtered (the floor is English-tuned — see NON_ASCII_RE)
 *
 * Pre-fix, the strip class was `[^a-z0-9\s]`: every CJK title normalized to
 * the EMPTY set, findSimilarInsight could never match it, and every CJK
 * insight was stuck at confirmed_count 1 — evicted first by the cap's
 * count-1 policy and never promotion-eligible. ASCII-only titles normalize
 * byte-identically to the pre-fix algorithm.
 *
 * SCRIPT-AWARE identity: Han is segmented, hangul/kana pass through as
 * whitespace-delimited composed tokens — the three scripts can never collapse
 * into each other, and a punctuation-only title yields the empty set, which
 * both findSimilarInsight and tokenOverlap treat as match-NOTHING.
 *
 * Returns a Set of normalized tokens.
 */
export function normalizeTitle(title: string): Set<string> {
  const cleaned = title.normalize("NFKC").replace(TITLE_STRIP_RE, " ");
  const tokens = tokenizeWords(cleaned, { minLength: 0, stopwords: STOPWORDS });
  return new Set(tokens.filter((w) => w.length >= 3 || NON_ASCII_RE.test(w)));
}

/**
 * Containment-based overlap between two token sets:
 *   overlap = |intersection| / |smaller set|
 *
 * This is robust to length differences — a short title that is a
 * semantic subset of a longer one still scores high.
 */
export function tokenOverlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersect = 0;
  for (const token of a) {
    if (b.has(token)) intersect++;
  }
  return intersect / Math.min(a.size, b.size);
}

/**
 * Index merge rule (false-merge fix, 2026-12-30). Two titles are the same
 * lesson when their normalized token sets are equal, or when they share at
 * least MIN_SHARED_TOKENS tokens that make up at least MIN_CONTAINMENT of the
 * SHORTER set (tokenOverlap, the old rule) AND at least MIN_COVERAGE of the
 * LONGER set.
 *
 * Containment alone let a few generic words decide: "Hosted data must stay
 * private" (5 tokens) merged into "Hosted token/usage metrics must stay
 * aggregate unless PRIVACY.md changes" (10 tokens) on "hosted / must / stay"
 * (3/5 = 0.6), and a 1-token title merged into any title holding that token
 * (1/1 = 1.0). The coverage floor keeps those apart (3/10 = 0.3) while every
 * paraphrase pinned in lesson-false-merge.test.mjs and
 * cjk-insights-promotion.test.mjs still merges (lowest coverage 0.67). A
 * short generalisation of a long lesson ("Run migrations before deploy",
 * 3 of 8 tokens) is now kept apart: a duplicate loses nothing, a false merge
 * discards the new title.
 */
const MIN_SHARED_TOKENS = 2;
const MIN_CONTAINMENT = 0.6;
const MIN_COVERAGE = 0.4;

/**
 * The merge score of two normalized title sets: 0 when they fail the index
 * merge rule above, else containment + coverage (up to 2, equal sets score
 * 2). The sum ranks candidates, so of two titles that both contain a short
 * query the closer-sized one wins instead of the first in the list. Every
 * "same title?" decision on index titles goes through this (findSimilarInsight
 * and dream-admission's ledger and promotion checks). Pure.
 */
export function titleMatchScore(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) {
    if (b.has(token)) shared++;
  }
  if (shared === a.size && shared === b.size) return 2;
  if (shared < MIN_SHARED_TOKENS) return 0;
  const containment = shared / Math.min(a.size, b.size);
  const coverage = shared / Math.max(a.size, b.size);
  return containment >= MIN_CONTAINMENT && coverage >= MIN_COVERAGE ? containment + coverage : 0;
}

/**
 * Find the most similar existing insight by title: the highest
 * titleMatchScore above 0 (see the index merge rule above), else null.
 */
export function findSimilarInsight(
  title: string,
  insights: IndexedInsight[]
): IndexedInsight | null {
  const incoming = normalizeTitle(title);
  if (incoming.size === 0) return null;

  let bestInsight: IndexedInsight | null = null;
  let bestScore = 0;

  for (const insight of insights) {
    const existing = normalizeTitle(insight.title);
    const score = titleMatchScore(incoming, existing);
    if (score > 0 && score > bestScore) {
      bestScore = score;
      bestInsight = insight;
    }
  }

  return bestInsight;
}

export interface IndexedInsight {
  id: string;
  title: string;
  source: string;           // where it came from (project, date)
  applies_when: string[];   // keywords for matching
  skill_tags?: string[];    // skill patterns: "caching", "rate-limiting", "monorepo", "api-design"
  projects?: string[];      // which projects contributed to this insight
  file?: string;            // optional path to full feedback file
  severity: "critical" | "important" | "minor";
  confirmed_count: number;
  last_confirmed: string;
  /** What this entry said before an explicit update, or the entry it replaced (last one only). Not searched. */
  previous?: { title: string; applies_when: string[] };
}

export interface InsightsIndex {
  version: string;
  updated: string;
  insights: IndexedInsight[];
}

function indexPath(): string {
  return path.join(getRoot(), "insights-index.json");
}

export function readInsightsIndex(): InsightsIndex {
  const p = indexPath();
  if (!fs.existsSync(p)) {
    return { version: "1.0.0", updated: new Date().toISOString(), insights: [] };
  }
  try {
    return JSON.parse(readTextFileTolerant(p));
  } catch {
    return { version: "1.0.0", updated: new Date().toISOString(), insights: [] };
  }
}

/** A tmp file older than this cannot belong to a live writer (the index lock is force-broken at 30 s). */
export const INDEX_TMP_STALE_MS = 60_000;

/**
 * Remove `insights-index.json.tmp.*` files left by a writer that was killed
 * between writing its tmp and the rename (a thrown error already removes its
 * own tmp). Only files older than INDEX_TMP_STALE_MS go. Best effort.
 */
function sweepStaleIndexTmp(indexFile: string): void {
  try {
    const dir = path.dirname(indexFile);
    const prefix = `${path.basename(indexFile)}.tmp.`;
    const cutoff = Date.now() - INDEX_TMP_STALE_MS;
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(prefix)) continue;
      const f = path.join(dir, name);
      try {
        if (fs.statSync(f).mtimeMs < cutoff) fs.rmSync(f, { force: true });
      } catch { /* raced with its writer or another sweep */ }
    }
  } catch { /* never fail a save over housekeeping */ }
}

export function writeInsightsIndex(index: InsightsIndex): void {
  const p = indexPath();
  ensureDir(path.dirname(p));
  index.updated = new Date().toISOString();
  // Scrub BEFORE the local write — this file is read directly by handoff.ts
  // ("Top insights" section, no scrub of its own) and by recallInsights()/
  // session_start, so an unscrubbed insight.title carried only the cloud-sync
  // copy was clean while the on-disk (and therefore every downstream reader's)
  // copy stayed raw.
  const serialized = stringifyScrubbed(index, 2);
  // 3.5.4 P0-5a: tmp + rename. A plain writeFileSync could leave a torn file,
  // which readInsightsIndex reads as EMPTY — and the next save then wrote that
  // empty index back, dropping every lesson. The Private variant uses a
  // pid+random tmp removed on a failed rename (writeTextAtomic's pid-only tmp
  // leaks on win32 EPERM) and writes mode 0o600, so the index is owner-only on
  // POSIX like the session cards.
  writeTextAtomicPrivate(p, serialized);
  sweepStaleIndexTmp(p);
  // "global" is the Supabase row key for cross-project data; source_project uses "_global" sentinel — these are intentionally different namespaces
  syncToSupabase(p, serialized, "global", "awareness");
}

/**
 * Add or update an insight in the index.
 *
 * Confirm-first: if a similar insight already exists (findSimilarInsight's merge rule),
 * strengthen it instead of creating a new entry. This is the primary mechanism
 * that drives the confirmation rate above 1%.
 *
 * Returns the insight that was confirmed or added.
 * Returns null only when the cap is full of count>=2 entries (no room for count-1).
 *
 * `opts.onEvict` (3.5.4 P0-4a) is called, inside the lock, with the entry
 * evicted to make room — of whatever project — so the caller can report it.
 */
export interface AddIndexedInsightOptions {
  onEvict?: (evicted: IndexedInsight) => void;
  /** As in AddInsightOptions: only an equal title matches; "update" / "replace" act on `target`. */
  action?: StoredLessonAction;
  target?: string;
  /** Called inside the lock when `target` was here and was updated or removed. */
  onTarget?: () => void;
}

export async function addIndexedInsight(
  insight: Omit<IndexedInsight, "id" | "confirmed_count" | "last_confirmed" | "previous">,
  opts: AddIndexedInsightOptions = {},
): Promise<IndexedInsight | null> {
  return withLock("insights-index", () => {
  const index = readInsightsIndex();
  const now = new Date().toISOString();

  const byTitle = (t: string) => {
    const key = lessonKey(t);
    return key === "" ? undefined : index.insights.find((i) => lessonKey(i.title) === key);
  };
  let previous: IndexedInsight["previous"];
  if ((opts.action === "update" || opts.action === "replace") && opts.target) {
    const old = byTitle(opts.target);
    if (old) {
      opts.onTarget?.();
      // Kept here too: most lessons are no longer in awareness, whose own `previous` then has nothing to keep.
      previous = { title: old.title, applies_when: old.applies_when };
    }
    if (old && opts.action === "update" && [undefined, old].includes(byTitle(insight.title))) {
      // The same entry reworded: the confirm branch below bumps its count.
      old.title = insight.title;
      old.source = insight.source;
      old.severity = insight.severity;
      old.applies_when = [];
    } else if (old) {
      index.insights.splice(index.insights.indexOf(old), 1);
    }
  }

  // Confirm-first: the index merge rule (titleMatchScore), or an equal title when the saver stated the relation
  const existing = opts.action ? byTitle(insight.title) : findSimilarInsight(insight.title, index.insights);

  if (existing) {
    if (previous) existing.previous = previous;
    existing.confirmed_count++;
    existing.last_confirmed = now;
    // Merge applies_when (union, cap at 10 keywords)
    for (const aw of insight.applies_when) {
      if (!existing.applies_when.includes(aw) && existing.applies_when.length < 10) {
        existing.applies_when.push(aw);
      }
    }
    // Merge projects
    // Case-insensitive, so a second spelling of the same project is not appended as another contributor.
    if (insight.projects) {
      const known = new Set((existing.projects ?? []).map((p) => p.toLowerCase()));
      const added: string[] = [];
      for (const p of insight.projects) {
        const k = p.toLowerCase();
        if (!known.has(k)) { known.add(k); added.push(p); }
      }
      existing.projects = [...(existing.projects ?? []), ...added];
    }
    writeInsightsIndex(index);
    return existing;
  }

  // New insight — check cap before admitting
  if (index.insights.length >= INSIGHTS_INDEX_CAP) {
    // Eviction: only an entry with confirmed_count == 1 may go — NEVER one with
    // confirmed_count >= 2 to admit a count-1 entry. Among those, fair share:
    // the project owning the most entries gives one up, the saving project on a
    // tie, then the oldest (see fair-share.ts) — not simply the oldest of any project.
    const victimIdx = pickFairShareVictim(index.insights, {
      isCandidate: (e) => e.confirmed_count === 1,
      ownersOf: (e) => e.projects,
      ageOf: (e) => new Date(e.last_confirmed).getTime(),
      // A lesson saved without a project is global, as in the awareness top list.
      saving: insight.projects && insight.projects.length > 0 ? insight.projects : [GLOBAL_OWNER],
    });

    if (victimIdx === -1) {
      // All entries are count >= 2 — refuse to admit a new count-1 entry.
      // This prevents degradation of a fully-compounded index.
      return null;
    }

    // Evict the oldest count-1 entry
    const [evicted] = index.insights.splice(victimIdx, 1);
    if (evicted && opts.onEvict) {
      try { opts.onEvict(evicted); } catch { /* reporting must never break the save */ }
    }
  }

  const newInsight: IndexedInsight = {
    id: `idx-${Date.now()}`,
    ...insight,
    confirmed_count: 1,
    last_confirmed: now,
    ...(previous ? { previous } : {}),
  };

  index.insights.push(newInsight);
  writeInsightsIndex(index);
  return newInsight;
  }); // end withLock
}

/**
 * Words of a lesson or a query for recall. As normalizeTitle, but two-letter
 * words stay ("CI", "UI", "DB" are queries), and a Latin word written against
 * kana or hangul ("APIのキー") is a word of its own. A lone hiragana letter is
 * a particle and is dropped, like an English stopword.
 */
function recallWords(text: string): Set<string> {
  const cleaned = text.normalize("NFKC").replace(TITLE_STRIP_RE, " ").replace(/[\p{Script=Latin}\p{N}]+/gu, " $& ");
  const words = tokenizeWords(cleaned, { minLength: 0, stopwords: STOPWORDS });
  return new Set(words.filter((w) => w.length >= 2 || (NON_ASCII_RE.test(w) && !/\p{Script=Hiragana}/u.test(w))));
}

/**
 * How far two words count as the same: 1 when equal but for a plural s, 0.5
 * when one begins with the other (4+ letters, or 2+ characters outside ASCII:
 * "배포" in "배포할"), else 0. Half, because "server" also begins like "service".
 */
function wordMatch(a: string, b: string): number {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short === long || `${short}s` === long) return 1;
  return short.length >= (NON_ASCII_RE.test(short) ? 2 : 4) && long.startsWith(short) ? 0.5 : 0;
}

/** Most distinct query words used: each is compared with every word of the store. */
const MAX_QUERY_WORDS = 100;

const SEVERITY_BOOST: Record<string, number> = { critical: 1.2, important: 1.1, minor: 1 };

/**
 * Recall insights relevant to a given context, best first.
 *
 * BM25 over each lesson's title, applies_when and skill_tags: a query word
 * counts more the fewer lessons hold it, and a long lesson does not win by
 * length alone. Severity (up to 1.2x), the asking project (1.2x) and
 * confirmations (+10 % per doubling) then order lessons that match about
 * equally well.
 *
 * Before 2026-12-30 the title was not searched, words matched by substring, a
 * common word counted as much as a rare one, and severity multiplied the score
 * by up to 3.
 */
export function recallInsights(
  context: string,
  limit: number = 5,
  currentProject?: string
): Array<IndexedInsight & { relevance: number }> {
  const query = [...recallWords(context)].slice(0, MAX_QUERY_WORDS).map((word) => ({ word, stem: stem(word) }));
  if (query.length === 0) return [];
  const { insights } = readInsightsIndex();

  // Every distinct word of the store, with the lessons that hold it.
  const holders = new Map<string, number[]>();
  const sizes = insights.map((i, n) => {
    const words = recallWords([i.title, ...(i.applies_when ?? []), ...(i.skill_tags ?? [])].join(" "));
    for (const w of words) {
      const list = holders.get(w);
      if (list) list.push(n);
      else holders.set(w, [n]);
    }
    return words.size;
  });
  const averageSize = sizes.reduce((a, b) => a + b, 0) / Math.max(sizes.length, 1) || 1;

  // The lessons each query word is in, with how well it matches there ("rules" / "rule" 1, "caching" / "cache" 0.5).
  const found = query.map(() => new Map<number, number>());
  for (const [w, list] of holders) {
    const s = stem(w);
    query.forEach((q, k) => {
      const match = Math.max(wordMatch(q.word, w), wordMatch(q.stem, s));
      if (match > 0) for (const n of list) found[k].set(n, Math.max(match, found[k].get(n) ?? 0));
    });
  }
  const current = currentProject?.toLowerCase();

  const scored = insights.map((insight, n) => {
    let score = 0;
    for (const lessons of found) {
      const match = lessons.get(n);
      if (match) score += match * Math.log(1 + (insights.length - lessons.size + 0.5) / (lessons.size + 0.5));
    }
    // BM25 with k1 = 1.2, b = 0.75 and each word counted once per lesson.
    score *= 2.2 / (1 + 1.2 * (0.25 + (0.75 * sizes[n]) / averageSize));

    const projects = insight.projects ?? [];
    const projectBoost = current && projects.some((p) => p.toLowerCase() === current)
      ? 1.2 // this project's own lesson
      : current && projects.length > 1 ? 1.1 : 1; // held in several projects: proven transferable
    const confirmationBoost = 1 + 0.1 * Math.log2(Math.max(insight.confirmed_count || 1, 1));
    return { ...insight, relevance: score * (SEVERITY_BOOST[insight.severity] ?? 1) * confirmationBoost * projectBoost };
  });

  return scored
    .filter((s) => s.relevance > 0)
    .sort((a, b) => b.relevance - a.relevance)
    .slice(0, limit);
}
