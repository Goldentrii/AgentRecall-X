/**
 * Fair-share eviction for the shared lesson stores (insights index, awareness
 * top list, awareness archive).
 *
 * All projects of one memory share these capped stores. Before this, a full
 * store gave up its oldest (or, in the top list, its newest) lowest-tier
 * lesson whatever project owned it, so one project saving a lot pushed every
 * other project's lessons out (measured in 3.5.3: project A kept 19 of 60
 * lessons after project B saved 240).
 *
 * The rule, within the lowest tier the caller allows (`isCandidate`):
 *   1. give up a lesson of the project that owns the MOST lessons in the store
 *      (the incoming lesson counts for its own project);
 *   2. on a tie, the saving project gives up its own lesson;
 *   3. then the oldest.
 * So a project that saves a lot gives up its own lessons first. Within the
 * candidates the saving project has, it never takes another project's lesson
 * unless that project owns more lessons than it does (the incoming one counted).
 *
 * A lesson with several owners counts for each of them and weighs as its
 * largest owner. A lesson with no owner belongs to "_global". Project names
 * compare case-insensitively (one project can be stored under two spellings).
 */

export const GLOBAL_OWNER = "_global";

function ownerKeys(owners: readonly string[] | undefined): string[] {
  const keys = (owners ?? []).map((o) => String(o).toLowerCase()).filter((o) => o !== "");
  return keys.length > 0 ? keys : [GLOBAL_OWNER];
}

export interface FairShareOptions<T> {
  /** Lessons that may be given up (the lowest tier). Others still count toward their project's share. */
  isCandidate: (entry: T, index: number) => boolean;
  /** Projects that own the entry ([] or undefined = global). */
  ownersOf: (entry: T) => readonly string[] | undefined;
  /** Smaller = older. NaN counts as oldest. */
  ageOf: (entry: T, index: number) => number;
  /** Owners of the lesson being saved: counted toward their share, and they give up their own lesson on a tie. */
  saving?: readonly string[];
}

/** Index of the entry to give up, or -1 when there is no candidate. Pure. */
export function pickFairShareVictim<T>(entries: readonly T[], opts: FairShareOptions<T>): number {
  const share = new Map<string, number>();
  const bump = (k: string) => share.set(k, (share.get(k) ?? 0) + 1);
  for (const e of entries) for (const k of ownerKeys(opts.ownersOf(e))) bump(k);
  const saving = opts.saving && opts.saving.length > 0 ? new Set(ownerKeys(opts.saving)) : null;
  if (saving) for (const k of saving) bump(k);

  let best = -1;
  let bestWeight = -1;
  let bestOwn = false;
  let bestAge = Infinity;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!opts.isCandidate(e, i)) continue;
    const keys = ownerKeys(opts.ownersOf(e));
    const weight = Math.max(...keys.map((k) => share.get(k) ?? 0));
    const own = saving !== null && keys.some((k) => saving.has(k));
    const rawAge = opts.ageOf(e, i);
    const age = Number.isNaN(rawAge) ? -Infinity : rawAge;
    const better =
      best === -1 ||
      weight > bestWeight ||
      (weight === bestWeight && own && !bestOwn) ||
      (weight === bestWeight && own === bestOwn && age < bestAge);
    if (better) {
      best = i;
      bestWeight = weight;
      bestOwn = own;
      bestAge = age;
    }
  }
  return best;
}
