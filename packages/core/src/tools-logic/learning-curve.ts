/**
 * learning-curve.ts — v3.6 Wave 5: measurable re-correction Learning Curve.
 *
 * Without local hooks (hosted MCP), "silence = heeded" is not valid evidence (C3).
 * What IS human-grounded and falsifiable is the re-correction rate R(n): how often
 * a surfaced session (at least one active rule retrieved) incurs an adjudicated
 * re-correction event (E3 `owner-recorrection:`, `dream-audit:`, or v3.6.1
 * `craft-independent-verifier:` `recurred`), alongside N(n), the new-rule
 * arrival rate per session bucket. agent-craft weak evidence (`craft-dispatch:`
 * / `craft-self-report:`) is excluded entirely (see the event loop).
 *
 * Convergence requires BOTH R(n) decreasing AND N(n) non-increasing (if N drops
 * while R stays high, the owner stopped teaching rules rather than agents learning).
 * Every bucket carries a 95% Wilson score interval; below MIN_SURFACED_SESSIONS
 * no curve points are fabricated (`sufficient: false`).
 *
 * Pure read over `getRoot()` (works identically locally and inside `withTenant`).
 * Never creates directories or mutates on-disk state; never throws.
 */
import * as fs from "node:fs";
import { getRoot } from "../types.js";
import { projectsRootDir, USER_SCOPE_PROJECT } from "../storage/paths.js";
import { isValidProjectSlug } from "../storage/project.js";
import {
  readCorrections,
  readOutcomeEventsByCorrection,
  type CorrectionOutcome,
} from "../storage/corrections.js";
import { isAdjudicatedEvidence, isCraftWeakEvidence } from "../storage/heed-tiers.js";

export const LEARNING_CURVE_BUCKET_SIZE = 5;
export const MIN_SURFACED_SESSIONS = 5;
/** z for a two-sided 95% confidence interval. */
const Z_95 = 1.959963984540054;

export interface LearningCurveBucket {
  /** 1-based bucket index. */
  index: number;
  /** Inclusive 1-based session range, e.g. [1, 5]. */
  session_start: number;
  session_end: number;
  /** Sessions in this bucket where >= 1 rule was surfaced (`retrieved`). */
  surfaced_sessions: number;
  /** Sessions in this bucket that recorded >= 1 adjudicated recurrence (p in [0,1] for binomial Wilson CI). */
  recorrected_sessions: number;
  /** Total adjudicated E3/dream `recurred` events in this bucket. */
  recorrection_events: number;
  /** R(n) = recorrected_sessions / surfaced_sessions in [0, 1]. */
  recorrection_rate: number;
  /** 95% Wilson score interval [low, high] for recorrection_rate. */
  wilson_low: number;
  wilson_high: number;
  /** Newly created rules whose date falls within this bucket's time span, divided by surfaced_sessions. */
  new_rules: number;
  new_rule_rate: number;
}

export interface LearningCurveResult {
  /** True iff total_surfaced_sessions >= MIN_SURFACED_SESSIONS. */
  sufficient: boolean;
  total_surfaced_sessions: number;
  /** Additional surfaced sessions needed before plotting (`0` when sufficient). */
  sessions_needed: number;
  bucket_size: number;
  buckets: LearningCurveBucket[];
  /** True when >= 2 buckets exist, last R(n) < first R(n), and last N(n) <= first N(n). */
  converging: boolean | null;
}

export interface ComputeLearningCurveOptions {
  bucketSize?: number;
  minSessions?: number;
}

/**
 * Two-sided 95% Wilson score interval for k successes in n Bernoulli trials.
 * Clamped to [0, 1]; returns [0, 0] when n <= 0.
 */
export function wilsonInterval(k: number, n: number, z: number = Z_95): [number, number] {
  if (n <= 0) return [0, 0];
  const kc = Math.max(0, Math.min(n, k));
  const p = kc / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const centre = (p + z2 / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom;
  return [
    Math.max(0, Math.min(1, Number((centre - half).toFixed(4)))),
    Math.max(0, Math.min(1, Number((centre + half).toFixed(4)))),
  ];
}

function storeTargets(): string[] {
  const out: string[] = [];
  try {
    const root = getRoot();
    if (!fs.existsSync(root)) return [];
    const userCorr = `${root}/user/corrections`;
    if (fs.existsSync(userCorr)) out.push(USER_SCOPE_PROJECT);
    const pDir = projectsRootDir();
    if (fs.existsSync(pDir)) {
      for (const e of fs.readdirSync(pDir, { withFileTypes: true })) {
        if (e.isDirectory() && isValidProjectSlug(e.name)) out.push(e.name);
      }
    }
  } catch {
    return [];
  }
  return out;
}

interface SessionAggregate {
  key: string;
  firstAtMs: number;
  lastAtMs: number;
  dayMin: string;
  dayMax: string;
  retrieved: number;
  adjudicatedRecurred: number;
}

/**
 * Group outcome events into logical surfaced sessions. Uses `session_id` when
 * stamped on the outcome row; falls back to `<target>::<YYYY-MM-DD>` for legacy
 * rows without `session_id`.
 */
export function computeLearningCurve(opts: ComputeLearningCurveOptions = {}): LearningCurveResult {
  const bucketSize = Math.max(1, Math.floor(opts.bucketSize ?? LEARNING_CURVE_BUCKET_SIZE));
  const minSessions = Math.max(1, Math.floor(opts.minSessions ?? MIN_SURFACED_SESSIONS));

  try {
    const targets = storeTargets();
    const sessions = new Map<string, SessionAggregate>();
    const ruleDates: number[] = [];

    for (const target of targets) {
      for (const c of readCorrections(target)) {
        const dMs = Date.parse(c.date);
        if (!Number.isNaN(dMs)) ruleDates.push(dMs);
      }
      const byCorr: Map<string, CorrectionOutcome[]> = readOutcomeEventsByCorrection(target);
      for (const events of byCorr.values()) {
        for (const ev of events) {
          // v3.6.1 craft synergy — anti-pollution: agent-craft WEAK evidence
          // ("craft-dispatch:" deliveries, "craft-self-report:" violations) is
          // skipped WHOLESALE, before any session aggregate is created or
          // extended. This loop counts every session holding a `retrieved`
          // event in the denominator, so default-path SOP delivery records
          // would otherwise mint "surfaced sessions" with no human-grounded
          // signal and dilute R(n). A craft self-report is not adjudicated
          // and never counted here anyway; skipping it also keeps it from
          // stretching a session's day span. "craft-independent-verifier:"
          // recurred events are NOT skipped: isAdjudicatedEvidence() accepts
          // them, so they count via the adjudicated-recurrence branch below.
          if (isCraftWeakEvidence(ev.evidence)) continue;
          const ts = ev.recorded_at ?? ev.at;
          const ms = Date.parse(ts);
          if (Number.isNaN(ms)) continue;
          const day = (ev.at || ts).slice(0, 10);
          const key = ev.session_id && ev.session_id.trim()
            ? ev.session_id.trim()
            : `${target}::${day}`;
          let agg = sessions.get(key);
          if (!agg) {
            agg = { key, firstAtMs: ms, lastAtMs: ms, dayMin: day, dayMax: day, retrieved: 0, adjudicatedRecurred: 0 };
            sessions.set(key, agg);
          } else {
            if (ms < agg.firstAtMs) agg.firstAtMs = ms;
            if (ms > agg.lastAtMs) agg.lastAtMs = ms;
            if (day < agg.dayMin) agg.dayMin = day;
            if (day > agg.dayMax) agg.dayMax = day;
          }
          if (ev.kind === "retrieved") {
            agg.retrieved += 1;
          } else if (ev.kind === "recurred" && isAdjudicatedEvidence(ev.evidence)) {
            agg.adjudicatedRecurred += 1;
          }
        }
      }
    }

    // Only sessions where at least one active rule was surfaced (or an E3 fired in the session) enter the denominator.
    const ordered = [...sessions.values()]
      .filter((s) => s.retrieved > 0 || s.adjudicatedRecurred > 0)
      .sort((a, b) => a.firstAtMs - b.firstAtMs || a.key.localeCompare(b.key));

    const total = ordered.length;
    if (total < minSessions) {
      return {
        sufficient: false,
        total_surfaced_sessions: total,
        sessions_needed: minSessions - total,
        bucket_size: bucketSize,
        buckets: [],
        converging: null,
      };
    }

    ruleDates.sort((a, b) => a - b);
    const buckets: LearningCurveBucket[] = [];
    for (let start = 0; start < total; start += bucketSize) {
      const slice = ordered.slice(start, start + bucketSize);
      const n = slice.length;
      const recorrectedSessions = slice.filter((s) => s.adjudicatedRecurred > 0).length;
      const recorrectionEvents = slice.reduce((acc, s) => acc + s.adjudicatedRecurred, 0);
      const rate = Number((recorrectedSessions / n).toFixed(4));
      const [wLow, wHigh] = wilsonInterval(recorrectedSessions, n);

      const minDayMs = Date.parse(slice[0].dayMin);
      const maxDayMs = Date.parse(slice[slice.length - 1].dayMax) + 86_399_999;
      const prevMaxMs = buckets.length > 0
        ? Date.parse(ordered[start - 1].dayMax) + 86_399_999
        : -Infinity;
      const windowLo = Math.max(minDayMs, prevMaxMs === -Infinity ? minDayMs : prevMaxMs + 1);
      const newRules = ruleDates.filter((d) => d >= windowLo && d <= maxDayMs).length;

      buckets.push({
        index: buckets.length + 1,
        session_start: start + 1,
        session_end: start + n,
        surfaced_sessions: n,
        recorrected_sessions: recorrectedSessions,
        recorrection_events: recorrectionEvents,
        recorrection_rate: rate,
        wilson_low: wLow,
        wilson_high: wHigh,
        new_rules: newRules,
        new_rule_rate: Number((newRules / n).toFixed(4)),
      });
    }

    let converging: boolean | null = null;
    if (buckets.length >= 2) {
      const first = buckets[0];
      const last = buckets[buckets.length - 1];
      converging = last.recorrection_rate < first.recorrection_rate && last.new_rule_rate <= first.new_rule_rate;
    }

    return {
      sufficient: true,
      total_surfaced_sessions: total,
      sessions_needed: 0,
      bucket_size: bucketSize,
      buckets,
      converging,
    };
  } catch {
    return {
      sufficient: false,
      total_surfaced_sessions: 0,
      sessions_needed: minSessions,
      bucket_size: bucketSize,
      buckets: [],
      converging: null,
    };
  }
}
