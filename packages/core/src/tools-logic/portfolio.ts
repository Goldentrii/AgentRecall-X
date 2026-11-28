/**
 * portfolio.ts — the Portfolio panorama for session_start (v3.6 Wave 3).
 *
 * A deliberately thin, cross-project view of what the owner has in flight: at most PORTFOLIO_MAX active
 * projects, each reduced to `slug, goal, next, blockers, age_days, current`. Read-only, built from two
 * sources that already exist in the store's OWN root (getRoot(): the tenant root inside withTenant, the
 * local store otherwise — never anything else):
 *   - `projects/<slug>/state-card.md` (goal / next / blockers / updated), read through readStateCard, which
 *     resolves the path via projectSubPath (assertInsideRoot) and never throws;
 *   - the recency index (`recent-sessions.jsonl`), for "touched lately" even without a state card.
 * A project counts as active when it has a state card with content or a recency entry. Ordered by last
 * activity (newest first); the current project, when active, is always kept inside the cap.
 * Never throws: a broken source yields fewer entries, never a failed session_start.
 */
import * as fs from "node:fs";
import { projectsRootDir } from "../storage/paths.js";
import { isValidProjectSlug } from "../storage/project.js";
import { readStateCard, stateCardHasContent } from "../storage/state-card.js";
import { readRecentSessions } from "../storage/recency-index.js";
import { truncateUtf8Bytes } from "../storage/fs-utils.js";

export const PORTFOLIO_MAX = 6;
/** Directories considered per call (a real store has dozens at most). */
const PORTFOLIO_SCAN_MAX = 200;
const FIELD_BYTES = { goal: 120, next: 120, blocker: 80 } as const;
const BLOCKERS_MAX = 2;
const DAY_MS = 86_400_000;

export interface PortfolioEntry {
  slug: string;
  goal: string;
  next: string;
  blockers: string[];
  /** Whole days since the project's last activity (state card update or recency entry, whichever is newer). */
  age_days: number;
  /** True for the project this session_start resolved to. */
  current: boolean;
}

/** Project directory names that could be projects (`_`/dot namespaces and invalid slugs out). Never throws. */
function projectDirs(): string[] {
  try {
    const dir = projectsRootDir();
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && isValidProjectSlug(e.name))
      .map((e) => e.name)
      .sort()
      .slice(0, PORTFOLIO_SCAN_MAX);
  } catch {
    return [];
  }
}

/**
 * The Portfolio panorama: up to `max` active projects of this store, newest activity first, the current
 * project always included when it is active. `[]` when nothing is active.
 */
export function buildPortfolio(currentSlug: string, now: Date = new Date(), max: number = PORTFOLIO_MAX): PortfolioEntry[] {
  try {
    const dirs = projectDirs();
    const known = new Set(dirs);
    const recentAt = new Map<string, number>();
    for (const e of readRecentSessions(100)) {
      const t = Date.parse(e.ts);
      if (!known.has(e.slug) || Number.isNaN(t)) continue;
      if (!recentAt.has(e.slug) || t > (recentAt.get(e.slug) ?? 0)) recentAt.set(e.slug, t);
    }
    const rows: Array<PortfolioEntry & { at: number }> = [];
    for (const slug of dirs) {
      const card = readStateCard(slug, now);
      const hasCard = card !== null && stateCardHasContent(card);
      const cardAt = hasCard ? Date.parse(card.updated) : NaN;
      const recAt = recentAt.get(slug);
      if (!hasCard && recAt === undefined) continue; // not active
      const at = Math.max(Number.isNaN(cardAt) ? 0 : cardAt, recAt ?? 0);
      rows.push({
        slug,
        goal: hasCard ? truncateUtf8Bytes(card.goal, FIELD_BYTES.goal) : "",
        next: hasCard ? truncateUtf8Bytes(card.next, FIELD_BYTES.next) : "",
        blockers: hasCard ? card.blockers.slice(0, BLOCKERS_MAX).map((b) => truncateUtf8Bytes(b, FIELD_BYTES.blocker)) : [],
        age_days: Math.max(0, Math.floor((now.getTime() - at) / DAY_MS)),
        current: slug === currentSlug,
        at,
      });
    }
    rows.sort((a, b) => b.at - a.at || a.slug.localeCompare(b.slug));
    let shown = rows.slice(0, max);
    const cur = rows.find((r) => r.current);
    if (cur && !shown.includes(cur)) shown = [...shown.slice(0, max - 1), cur];
    return shown.map(({ at: _at, ...entry }) => entry);
  } catch {
    return [];
  }
}

/** Text lines for the renderer ([] for an empty portfolio). Pure formatting. */
export function formatPortfolioSection(entries: PortfolioEntry[], routedBy?: string): string[] {
  if (entries.length === 0) return [];
  const out = [`🗂  Portfolio (${entries.length} active project${entries.length === 1 ? "" : "s"}${routedBy ? `; routed_by: ${routedBy}` : ""}):`];
  for (const e of entries) {
    const parts = [`  - ${e.current ? "▶ " : ""}[${e.slug}] ${e.age_days}d`];
    if (e.goal) parts.push(`goal: ${e.goal}`);
    if (e.next) parts.push(`next: ${e.next}`);
    if (e.blockers.length) parts.push(`blockers: ${e.blockers.join("; ")}`);
    out.push(parts.join(" · "));
  }
  return out;
}
