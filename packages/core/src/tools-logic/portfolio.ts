/**
 * portfolio.ts — the Portfolio panorama for session_start (v3.6 Wave 3).
 *
 * A deliberately thin, cross-project view of what the owner has in flight: up to PORTFOLIO_MAX active
 * projects, each reduced to `slug, goal, next, blockers, age_days, current` plus how far its state card can
 * be trusted (`card_age_days, stale, behind`); every further active project is named in one tail line, so
 * nothing vanishes. Read-only, built from two sources that already exist in the store's OWN root (getRoot():
 * the tenant root inside withTenant, the local store otherwise — never anything else):
 *   - `projects/<slug>/state-card.md` (goal / next / blockers / updated), read through readStateCard, which
 *     resolves the path via projectSubPath (assertInsideRoot) and never throws;
 *   - the recency index (`recent-sessions.jsonl`), for "touched lately" even without a state card.
 * A project counts as active when it has a state card with content or a recency entry. Ordered by last
 * activity (newest first); the current project, when active, is always kept inside the cap.
 * A project merged into another (storage/project-aliases.ts) is never listed under its old name, even when that
 * folder came back; sessions recorded under the old name count for the project it was merged into.
 * Two renderings: the full section (unnamed session_start) and a compact one-line "Other projects" list
 * (a named session_start, whose own state card is already shown above it).
 * Never throws: a broken source yields fewer entries, never a failed session_start.
 */
import * as fs from "node:fs";
import { projectsRootDir } from "../storage/paths.js";
import { isValidProjectSlug } from "../storage/project.js";
import { resolveProjectAlias } from "../storage/project-aliases.js";
import { readStateCard, stateCardHasContent, STATE_CARD_STALE_DAYS, type StateCard } from "../storage/state-card.js";
import { readRecentSessions } from "../storage/recency-index.js";
import { truncateUtf8Bytes } from "../storage/fs-utils.js";

export const PORTFOLIO_MAX = 6;
/** The overflow tail names at most this many projects, then `+M`. */
export const PORTFOLIO_TAIL_NAMES_MAX = 12;
/** Hard UTF-8 byte budget of the whole compact variant (all its lines, joined with "\n"). */
export const PORTFOLIO_COMPACT_MAX_BYTES = 400;
/** At most this many "possibly one project under two slugs" lines per rendering. */
export const PORTFOLIO_SPLIT_PAIRS_MAX = 2;
/** Directories considered per call (a real store has dozens at most). */
const PORTFOLIO_SCAN_MAX = 200;
const FIELD_BYTES = { goal: 120, next: 120, blocker: 80 } as const;
const BLOCKERS_MAX = 2;
const DAY_MS = 86_400_000;
const WARN = "⚠";
const LEGEND = `  ${WARN} state card may not match reality: verify before relying on it.`;

export interface PortfolioEntry {
  slug: string;
  goal: string;
  next: string;
  blockers: string[];
  /** Whole days since the project's last activity (state card update or recency entry, whichever is newer; future-dated recency entries are ignored). */
  age_days: number;
  /** True for the project this session_start resolved to. */
  current: boolean;
  /** Whole days since the state card's `updated`; null when the project has no state card with content. */
  card_age_days: number | null;
  /** The state card is STATE_CARD_STALE_DAYS or more days old (the threshold formatStateSection uses). */
  stale: boolean;
  /** The latest (non-future) session was recorded 24 h or more after the state card was last written. */
  behind: boolean;
  /** Whole days between the card's `updated` and that latest session (≥ 1 when behind, else 0). */
  behind_days: number;
}

/** An active project beyond the cap: named in the tail line with its activity age (and ⚠ when stale or behind). */
export interface PortfolioOverflowEntry {
  slug: string;
  age_days: number;
  stale: boolean;
  behind: boolean;
}

export interface PortfolioView {
  /** Shown projects (≤ max), newest activity first. */
  entries: PortfolioEntry[];
  /** Every further active project, newest first (oldest last). */
  more: PortfolioOverflowEntry[];
  /** Up to PORTFOLIO_SPLIT_PAIRS_MAX pairs of active slugs that look like one project (see looksLikeOneProject). */
  split: Array<[string, string]>;
}

/** Project directory names that could be projects (`_`/dot namespaces and invalid slugs out). Never throws. */
function projectDirs(): string[] {
  try {
    const dir = projectsRootDir();
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && isValidProjectSlug(e.name))
      .map((e) => e.name)
      // Same rule as hosted routing: an alias source is not a project, even when its directory reappeared.
      .filter((slug) => resolveProjectAlias(slug).slug === slug)
      .sort()
      .slice(0, PORTFOLIO_SCAN_MAX);
  } catch {
    return [];
  }
}

const wholeDaysSince = (now: number, ms: number): number => Math.max(0, Math.floor((now - ms) / DAY_MS));
/** Plain UTF-16 code-unit order: identical on every machine and locale (localeCompare is not). */
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * True when two project slugs look like one project filed under two names. n(x) = x without `-` and `_`.
 * A pair matches when n(a) === n(b); or when n(longer) starts with n(shorter), n(shorter) has at least 4
 * characters, the remainder at most 3, AND the longer slug's original text ends with `-` or `_` + that
 * remainder (a suffix, not a longer word). Match: (agentrecall, agentrecall-x), (akada, akada-web),
 * (agent-recall, agentrecall), (agent-recall, agentrecall-x). No match: (site, sitemap), (tool, toolkit),
 * (novada, novada-proxy), (general, manosenergy), (a, ab), (general, general2).
 */
export function looksLikeOneProject(a: string, b: string): boolean {
  if (a === b) return false;
  const n = (x: string) => x.replace(/[-_]/g, "");
  const na = n(a), nb = n(b);
  if (na === nb) return true;
  const [short, long, longRaw] = na.length <= nb.length ? [na, nb, b] : [nb, na, a];
  if (short.length < 4 || !long.startsWith(short)) return false;
  const rest = long.slice(short.length);
  return rest.length <= 3 && (longRaw.endsWith(`-${rest}`) || longRaw.endsWith(`_${rest}`));
}

/** The first `max` pairs of `slugs` (in the given order) that looksLikeOneProject. Pure. */
export function findSplitSlugPairs(slugs: string[], max: number = PORTFOLIO_SPLIT_PAIRS_MAX): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (let i = 0; i < slugs.length && out.length < max; i++) {
    for (let j = i + 1; j < slugs.length && out.length < max; j++) {
      if (looksLikeOneProject(slugs[i], slugs[j])) out.push([slugs[i], slugs[j]]);
    }
  }
  return out;
}

/**
 * The Portfolio view: every active project of this store, newest activity first, split into the shown
 * `entries` (≤ max; the current project always included when it is active, unless `othersOnly`, which leaves
 * it out entirely) and the `more` overflow, plus the split-slug pairs among ALL active projects (the current
 * one included). Empty when nothing is active. Never throws.
 */
export function buildPortfolioView(
  currentSlug: string,
  now: Date = new Date(),
  max: number = PORTFOLIO_MAX,
  opts: {
    othersOnly?: boolean;
    /** The current project's state card as the caller already read it (null: none or unreadable), so it is not read — and warned about — twice. */
    currentCard?: StateCard | null;
  } = {},
): PortfolioView {
  try {
    const nowMs = now.getTime();
    const cap = Number.isFinite(max) ? Math.max(1, Math.floor(max)) : PORTFOLIO_MAX;
    const dirs = projectDirs();
    const known = new Set(dirs);
    // Latest session per project. A future-dated entry (ts > now) is ignored entirely: it sets no activity
    // time, no age and no "behind" (it proves nothing about the project or its card).
    const recentAt = new Map<string, number>();
    for (const e of readRecentSessions(100)) {
      const t = Date.parse(e.ts);
      const slug = typeof e.slug === "string" ? resolveProjectAlias(e.slug).slug : e.slug;
      if (!known.has(slug) || Number.isNaN(t) || t > nowMs) continue;
      if (t > (recentAt.get(slug) ?? -Infinity)) recentAt.set(slug, t);
    }
    const rows: Array<PortfolioEntry & { at: number }> = [];
    for (const slug of dirs) {
      const card = slug === currentSlug && opts.currentCard !== undefined ? opts.currentCard : readStateCard(slug, now);
      const hasCard = card !== null && stateCardHasContent(card);
      const cardAt = hasCard ? Date.parse(card.updated) : NaN;
      const recAt = recentAt.get(slug);
      if (!hasCard && recAt === undefined) continue; // not active
      const at = Math.max(Number.isNaN(cardAt) ? 0 : cardAt, recAt ?? 0);
      const cardAge = hasCard && !Number.isNaN(cardAt) ? wholeDaysSince(nowMs, cardAt) : null;
      // Behind = an elapsed gap of 24 h or more from the card's `updated` to the latest session (not a calendar-day compare).
      const gap = cardAge !== null && recAt !== undefined ? recAt - cardAt : -1;
      const behind = gap >= DAY_MS;
      rows.push({
        slug,
        goal: hasCard ? truncateUtf8Bytes(card.goal, FIELD_BYTES.goal) : "",
        next: hasCard ? truncateUtf8Bytes(card.next, FIELD_BYTES.next) : "",
        blockers: hasCard ? card.blockers.slice(0, BLOCKERS_MAX).map((b) => truncateUtf8Bytes(b, FIELD_BYTES.blocker)) : [],
        age_days: wholeDaysSince(nowMs, at),
        current: slug === currentSlug,
        card_age_days: cardAge,
        stale: cardAge !== null && cardAge >= STATE_CARD_STALE_DAYS,
        behind,
        behind_days: behind ? Math.max(1, Math.floor(gap / DAY_MS)) : 0,
        at,
      });
    }
    rows.sort((a, b) => b.at - a.at || byCodeUnit(a.slug, b.slug));
    const split = findSplitSlugPairs(rows.map((r) => r.slug));
    const pool = opts.othersOnly ? rows.filter((r) => !r.current) : rows;
    let shown = pool.slice(0, cap);
    const cur = pool.find((r) => r.current);
    if (cur && !shown.includes(cur)) shown = [...shown.slice(0, cap - 1), cur];
    const more = pool.filter((r) => !shown.includes(r)).map(overflowOf);
    return { entries: shown.map(({ at: _at, ...entry }) => entry), more, split };
  } catch {
    return { entries: [], more: [], split: [] };
  }
}

/**
 * The Portfolio panorama entries only (the shape v3.6 shipped): up to `max` active projects, newest activity
 * first, the current project always included when it is active. `[]` when nothing is active.
 */
export function buildPortfolio(currentSlug: string, now: Date = new Date(), max: number = PORTFOLIO_MAX): PortfolioEntry[] {
  return buildPortfolioView(currentSlug, now, max).entries;
}

/** An entry reduced to its tail form (slug, activity age, the two trust flags). */
function overflowOf(e: PortfolioEntry): PortfolioOverflowEntry {
  return { slug: e.slug, age_days: e.age_days, stale: e.stale, behind: e.behind };
}

/** ` · ⚠ state Nd behind activity` / ` · ⚠ state Nd old` / ` · no state card` / "" (behind is checked before stale). */
function cardMarker(e: PortfolioEntry): string {
  if (e.card_age_days === null) return " · no state card";
  if (e.behind) return ` · ${WARN} state ${Math.max(1, e.behind_days)}d behind activity`;
  if (e.stale) return ` · ${WARN} state ${e.card_age_days}d old`;
  return "";
}

const flagged = (e: { stale: boolean; behind: boolean }): boolean => e.stale || e.behind;

/** `+K more: [a] Nd, [b] Nd ⚠, …` naming at most `names` projects, then `, +M`; `+K more` when `names` is 0. */
function tail(more: PortfolioOverflowEntry[], names: number = PORTFOLIO_TAIL_NAMES_MAX): { text: string; warned: boolean } {
  const listed = more.slice(0, Math.max(0, names));
  const rest = more.length - listed.length;
  if (listed.length === 0) return { text: `+${more.length} more`, warned: false };
  const parts = listed.map((m) => `[${m.slug}] ${m.age_days}d${flagged(m) ? ` ${WARN}` : ""}`);
  return { text: `+${more.length} more: ${parts.join(", ")}${rest > 0 ? `, +${rest}` : ""}`, warned: listed.some(flagged) };
}

const splitLine = ([a, b]: [string, string]): string =>
  `  ${WARN} possibly one project under two slugs: [${a}] / [${b}] — read both before trusting either state.`;

/**
 * Text lines of the full Portfolio section ([] for an empty portfolio). Pure formatting. `more` and `split`
 * default to none, so a v3.6 caller passing only entries gets the same lines it always did for fresh cards.
 * The legend follows when any shown line or tail name carries ⚠.
 */
export function formatPortfolioSection(
  entries: PortfolioEntry[],
  routedBy?: string,
  more: PortfolioOverflowEntry[] = [],
  split: Array<[string, string]> = [],
): string[] {
  if (entries.length === 0) return [];
  const total = entries.length + more.length;
  const out = [`🗂  Portfolio (${total} active project${total === 1 ? "" : "s"}${routedBy ? `; routed_by: ${routedBy}` : ""}):`];
  for (const e of entries) {
    const parts = [`  - ${e.current ? "▶ " : ""}[${e.slug}] ${e.age_days}d${cardMarker(e)}`];
    if (e.goal) parts.push(`goal: ${e.goal}`);
    if (e.next) parts.push(`next: ${e.next}`);
    if (e.blockers.length) parts.push(`blockers: ${e.blockers.join("; ")}`);
    out.push(parts.join(" · "));
  }
  const t = more.length > 0 ? tail(more) : null;
  if (t) out.push(`  ${t.text}`);
  if (entries.some(flagged) || t?.warned) out.push(LEGEND);
  for (const p of split.slice(0, PORTFOLIO_SPLIT_PAIRS_MAX)) out.push(splitLine(p));
  return out;
}

/**
 * The compact variant for an explicitly named session_start: ONE line listing the other active projects
 * (`🗂  Other projects (N): [slug] Nd · [slug] Nd ⚠ · …`), then the legend and split-slug lines under the same
 * rules as the full section. `entries`/`more` must already exclude the current project ([] → no section).
 * The whole variant stays within `maxBytes` (PORTFOLIO_COMPACT_MAX_BYTES): split-slug lines are dropped first,
 * then tail names, then shown names (which move into the tail count); a line with a count and no names never
 * keeps a split line. N always counts every other active project. Pure formatting; the output is valid UTF-8.
 */
export function formatPortfolioCompact(
  entries: PortfolioEntry[],
  more: PortfolioOverflowEntry[] = [],
  split: Array<[string, string]> = [],
  maxBytes: number = PORTFOLIO_COMPACT_MAX_BYTES,
): string[] {
  const all = entries.length + more.length;
  if (all === 0) return [];
  const render = (k: number, names: number, pairs: number): string[] => {
    const shown = entries.slice(0, k);
    const rest: PortfolioOverflowEntry[] = [...entries.slice(k).map(overflowOf), ...more];
    const items = shown.map((e) => `[${e.slug}] ${e.age_days}d${flagged(e) ? ` ${WARN}` : ""}`);
    const t = rest.length > 0 ? tail(rest, names) : null;
    if (t) items.push(t.text);
    const lines = [`🗂  Other projects (${all}): ${items.join(" · ")}`];
    if (shown.some(flagged) || t?.warned) lines.push(LEGEND);
    for (const p of split.slice(0, pairs)) lines.push(splitLine(p));
    return lines;
  };
  const fits = (lines: string[]) => Buffer.byteLength(lines.join("\n"), "utf8") <= maxBytes;
  const pairsMax = Math.min(split.length, PORTFOLIO_SPLIT_PAIRS_MAX);
  let last: string[] = [];
  for (let k = entries.length; k >= 0; k--) {
    const restLen = entries.length - k + more.length;
    for (let names = Math.min(restLen, PORTFOLIO_TAIL_NAMES_MAX); names >= 0; names--) {
      // Split lines go first; a nameless line (k = 0, no tail names) never keeps one.
      for (let pairs = k === 0 && names === 0 ? 0 : pairsMax; pairs >= 0; pairs--) {
        last = render(k, names, pairs);
        if (fits(last)) return last;
      }
    }
  }
  // Even `🗂  Other projects (N): +N more` is over budget (a tiny maxBytes): that line, cut on a UTF-8 boundary.
  return [truncateUtf8Bytes(last[0] ?? "", Math.max(0, maxBytes))];
}
