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
import { scrubForCloud } from "../storage/content-guard.js";
import { withLock } from "../storage/filelock.js";
import { pickFairShareVictim, GLOBAL_OWNER } from "./fair-share.js";
import { lessonKey, type StoredLessonAction } from "./awareness.js";
import { tokenizeWords, NON_ASCII_RE } from "../helpers/tokenize.js";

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
 * insight was stuck at confirmed_count 1 — evicted first by the 200-cap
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
  const serialized = scrubForCloud(JSON.stringify(index, null, 2));
  // 3.5.4 P0-5a: tmp + rename. A plain writeFileSync could leave a torn file,
  // which readInsightsIndex reads as EMPTY — and the next save then wrote that
  // empty index back, dropping up to 200 lessons. The Private variant uses a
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
  insight: Omit<IndexedInsight, "id" | "confirmed_count" | "last_confirmed">,
  opts: AddIndexedInsightOptions = {},
): Promise<IndexedInsight | null> {
  return withLock("insights-index", () => {
  const index = readInsightsIndex();
  const now = new Date().toISOString();

  const byTitle = (t: string) => {
    const key = lessonKey(t);
    return key === "" ? undefined : index.insights.find((i) => lessonKey(i.title) === key);
  };
  if ((opts.action === "update" || opts.action === "replace") && opts.target) {
    const old = byTitle(opts.target);
    if (old) opts.onTarget?.();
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
  if (index.insights.length >= 200) {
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
  };

  index.insights.push(newInsight);
  writeInsightsIndex(index);
  return newInsight;
  }); // end withLock
}

/**
 * Recall insights relevant to a given context.
 *
 * Matching layers (v2):
 *   1. applies_when keywords (existing)
 *   2. skill_tags (new — matches skill patterns like "caching", "api-design")
 *   3. project correlation (new — insights from similar projects score higher)
 *
 * Relevance = (keyword_matches + skill_matches × 1.5) × severity × log2(confirmations + 1)
 * Skill matches weighted 1.5x because they indicate transferable knowledge.
 */
export function recallInsights(
  context: string,
  limit: number = 5,
  currentProject?: string
): Array<IndexedInsight & { relevance: number }> {
  const index = readInsightsIndex();
  if (index.insights.length === 0) return [];

  // CJK-aware (P0-b, 2026-08-18): shared tokenizer — an unspaced Chinese/
  // Japanese context used to collapse into one giant token (2026-08-18 L1
  // eval: CJK hit@5 = 0/6). Default minLength=3 preserves the original
  // `length > 2` floor for ASCII.
  const contextWords = tokenizeWords(context);
  const severityWeight: Record<string, number> = { critical: 3, important: 2, minor: 1 };

  const scored = index.insights.map((insight) => {
    // Layer 1: applies_when keyword matching
    let keywordMatches = 0;
    for (const keyword of insight.applies_when) {
      // CJK-aware (P0-b): same tokenizer as contextWords above. minLength:0
      // reproduces the original no-length-filter behavior exactly for ASCII
      // (this site never filtered short words) while still segmenting Han
      // runs into real words instead of one giant token.
      const kwWords = tokenizeWords(keyword, { minLength: 0 });
      for (const kw of kwWords) {
        if (contextWords.some((cw) => cw.includes(kw) || kw.includes(cw))) {
          keywordMatches++;
        }
      }
    }

    // Layer 2: skill_tags matching (weighted 1.5x — transferable knowledge is more valuable)
    let skillMatches = 0;
    if (insight.skill_tags) {
      for (const tag of insight.skill_tags) {
        const tagWords = tag.toLowerCase().split(/[\s\-_]+/);
        for (const tw of tagWords) {
          if (tw.length > 2 && contextWords.some((cw) => cw.includes(tw) || tw.includes(cw))) {
            skillMatches++;
          }
        }
      }
    }

    // Layer 3: project correlation boost (insights from projects the user works on get a small boost)
    let projectBoost = 1.0;
    if (currentProject && insight.projects?.length) {
      const current = currentProject.toLowerCase();
      if (insight.projects.some((p) => p.toLowerCase() === current)) {
        projectBoost = 1.2; // 20% boost for same-project insights
      } else if (insight.projects.length > 1) {
        projectBoost = 1.1; // 10% boost for multi-project insights (proven transferable)
      }
    }

    const totalMatches = keywordMatches + (skillMatches * 1.5);
    const relevance =
      totalMatches *
      (severityWeight[insight.severity] || 1) *
      Math.log2(insight.confirmed_count + 1) *
      projectBoost;

    return { ...insight, relevance };
  });

  return scored
    .filter((s) => s.relevance > 0)
    .sort((a, b) => b.relevance - a.relevance)
    .slice(0, limit);
}
