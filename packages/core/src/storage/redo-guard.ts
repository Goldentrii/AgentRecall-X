/**
 * redo-guard.ts — PreToolUse redo guard (agent-resume SPEC §2.6 + 修订 #26, ADV-G2-redesign; P1-12).
 *
 * Runs right after the `intent` record is written, only for side-effect classes, and answers with the Claude Code
 * PreToolUse decision JSON (lane E §1: deny blocks in every mode, ask prompts interactively and blocks in -p,
 * additionalContext always reaches the model).
 *
 * WHAT is compared: the effect key `ek` (effect-key.ts) for G2/G3/G4 — wrappers, flag order and quoting do not
 * change it; G1 keeps `in_sha` (its key holds the absolute path). HOW STRONG: the row's strength column (block /
 * context / read / none) — block rows ask/deny, context rows only advise, read/none rows are never G2 subjects.
 *
 * AGAINST WHOM — the PREDECESSOR set (never the current session's own later repeats):
 *   (i)   this sid's own records before its latest resume boundary (`session_start` reason=resume);
 *   (ii)  the task lineage (deps.lineage — lane C's task.sids + lease-history holders), any liveness, 30 days;
 *   (iii) other sids of the same repo (git common dir; cwd for non-git) that are NOT provably alive, 7 days.
 * For the guard "liveness uncertain = predecessor": only holderAlive row 4 (pid alive + start time matches) is
 * alive. A provably-alive sibling and this sid's own pre-compaction successes only get additionalContext.
 *
 * G2 reads `meta.effects` (no log scan, no byte cap); G1/G3/G4 scan the predecessors' log TAILS (capped).
 * Rules are ROWS of GUARD_RULES (precedence = row order): G5 lease · G1 already applied · G2 repeated external
 * effect · G4 orphan still running · G3 outcome unknown. Idempotent tests are never stopped. Any internal error →
 * no decision (fails OPEN on its own bugs; the intent is already on disk) + recordHookFailure. Never throws.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { recordHookFailure } from "./hook-health.js";
import {
  actionHashKey, actionLogPath, appendActionRecord, listActionLogSids, readActionMeta, ACTION_MAX_SEGMENTS, readActionTailBuffer, parseActionLines,
  resumeSupported,
  type ActionHost, type ActionLogMeta, type ActionRecord, type ActionRecordInput, type EffectEntry,
} from "./action-log.js";
import { privatizeCommandPaths, privatizePath } from "./action-class.js";
import { verifyLines } from "./verify-lines.js";
import type { OpenAction } from "./end-reason.js";
import { scrubForCloud } from "./content-guard.js";
import { computeOpenActions } from "./end-reason.js";
import { isUnattendedRun, sidHasEnded } from "./action-ingest.js";
import { defaultLivenessDeps, findHostProcess, holderAlive, type LivenessDeps } from "./liveness.js";
import { effectKey, isNoKeyEk, type EffectKey } from "./effect-key.js";
import { gitRootsOf } from "./workspace-fingerprint.js";
import { shellWords } from "./shell-words.js";
// lane C's light lease half: the task dir of a bound meta, its lease, and the lineage read from that dir (no scan)
import { confirmTentativeClaim, holderProvablyDead, leaseDirForGuard, leaseDirOf, readLeaseAt, readLineageAt } from "./lease-core.js";

export type GuardRuleId = "G1" | "G2" | "G3" | "G4" | "G5";
export type GuardDecision = "deny" | "ask" | "context" | "allow";

export interface GuardHit {
  rule: GuardRuleId;
  decision: GuardDecision;
  reason: string;
  /** Extra fields for the guard record (override, verify_ts, pid …). */
  x?: Record<string, unknown>;
}

/** A process-table row for G4. `start` = epoch ms (1 s resolution) or null when unreadable. */
export interface ProcRow { pid: number; ppid: number; start: number | null; args: string }

/** The P2 lease, as far as the guard needs it (lane C provides the store; default: none). */
export interface LeaseView {
  task_id: string; holder_host: string; holder_sid: string;
  /** The holder's liveness fields (lane C's LeaseHolder + lease heartbeat); absent → never provably dead. */
  holder?: { hostname?: string; host_pid: number | null; host_pid_start: string | null; heartbeat?: string; clear_pending_since?: string };
}

export interface RedoGuardDeps {
  liveness?: LivenessDeps;
  /** Process table (G4). null = unreadable → G4 never fires. */
  procs?: () => ProcRow[] | null;
  /** Lease for this session's task (G5). */
  lease?: (sid: string) => LeaseView | null;
  /** Task lineage of this sid (predecessor set ii): lane C's task.sids + lease-history holders. Default: none. */
  lineage?: (sid: string) => string[];
  /** The current host CLI pid (G4 excludes its descendants). Default: walk this hook's parent chain. */
  hostPid?: () => number | null;
  /** Non-interactive run → block = deny (also records deny so the call is closed). Default: see nonInteractive(). */
  unattended?: boolean;
  now?: () => number;
}

export interface PreToolUseDecisionOutput {
  hookSpecificOutput: {
    hookEventName: "PreToolUse";
    permissionDecision?: "deny" | "ask";
    permissionDecisionReason?: string;
    additionalContext?: string;
  };
}

export interface RedoGuardResult {
  /** The blocking decision, or null (allowed, possibly with additionalContext). */
  decision: "deny" | "ask" | null;
  hits: GuardHit[];
  /** The JSON the hook prints on stdout, or null (print nothing). */
  output: PreToolUseDecisionOutput | null;
}

export const GUARD_LINEAGE_DAYS = 30;
export const GUARD_SIBLING_DAYS = 7;
/** Tail bytes scanned per predecessor for G1/G3/G4 (a killed session's open intents sit at its tail). */
export const GUARD_TAIL_BYTES = 256 * 1024;
export const GUARD_OWN_TAIL_BYTES = 1024 * 1024;
export const GUARD_SCAN_MAX_SIDS = 20;
/** Kept for compatibility (the old workspace window). */
export const GUARD_SCOPE_DAYS = GUARD_LINEAGE_DAYS;
const NONE: RedoGuardResult = { decision: null, hits: [], output: null };
const SHA_RE = /^[0-9a-f]{16}$/;
const DAY = 86400000;

// ── idempotent commands (never stopped) — extend = add a row ───────────────
const IDEMPOTENT_HEADS: ReadonlyArray<RegExp> = [
  /^(npm|pnpm|yarn|bun)\s+(run\s+)?test(\s|$|:)/,
  /^npx\s+(vitest|jest|mocha|playwright\s+test)\b/,
  /^(pytest|vitest|jest|mocha|tox|rspec)(\s|$)/,
  /^python3?\s+-m\s+(pytest|unittest)\b/,
  /^go\s+test(\s|$)/, /^cargo\s+test(\s|$)/, /^node\s+--test(\s|$)/, /^deno\s+test(\s|$)/,
  /^make\s+(test|check)(\s|$)/,
];
/** Trailing segments allowed after a test command (output filters only). */
const FILTER_SEGMENT = /^(tail|head|grep|rg|wc|cat|less|tee\s+\/tmp\/\S+)(\s|$)/;

export function isIdempotentCommand(cmd: string): boolean {
  if (typeof cmd !== "string") return false;
  const c = cmd.replace(/\s\d?>&\d\b/g, " ").replace(/\s\d?>\s*\/dev\/null\b/g, " ").trim();
  if (!c || /&&|\|\||;|`|\$\(|\n/.test(c)) return false;
  const [first, ...rest] = c.split("|").map((s) => s.trim());
  return IDEMPOTENT_HEADS.some((re) => re.test(first)) && rest.every((s) => FILTER_SEGMENT.test(s));
}

// ── hints (extend = add a row) ─────────────────────────────────────────────
const VERIFY_HINTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^git-push$/, "git ls-remote <remote> / git fetch --dry-run <remote>"],
  [/^(curl|http|wget|webfetch)-/, "a GET on the same origin (curl without -X/-d)"],
  [/^gh-/, "gh pr list / gh release view / gh api (GET)"],
  [/^publish$/, "npm view <pkg> version / cargo search <crate>"],
  [/^(kubectl|helm)-/, "kubectl get / describe"],
  [/^(cloud|iac)-/, "the matching list-* / describe / show / plan call"],
  [/^(sql|kv)-/, "a read-only SELECT / GET on the same host"],
  [/^mcp-/, "a read tool of the same MCP server (get/list/search)"],
];
const verifyHint = (row: string): string => VERIFY_HINTS.find(([re]) => re.test(row))?.[1] ?? "an external_read of the remote state";

/**
 * The VERIFY step for a G3 context — privatized and scrubbed (item 14; SPEC §1.4 收口点). Seam review 1 LOW 11: for an
 * interrupted predecessor intent it is lane C's VERIFY generator (§2.4: the recorded pre-hash check for a file write,
 * pgrep for exec, …) — the SAME line the resume briefing shows; external rows add the per-row hint. The fallback below
 * covers an outcome-unknown effect that has no open intent record.
 */
function g3Check(c: RuleCtx): string {
  const popts = { repoRoot: c.meta?.worktree ?? c.meta?.git_root ?? null, home: os.homedir() };
  const d = c.deadOpen()[0];
  if (d) {
    const r = d.rec;
    const oa: OpenAction = { tool: r.tool ?? c.tool, cls: r.cls ?? c.intent.cls ?? "unknown", in: r.in ?? "", in_sha: r.in_sha ?? "", started: r.ts, orphan_possible: false,
      ...(r.pre_sha ? { pre_sha: r.pre_sha } : {}), ...(r.bg ? { bg: r.bg } : {}) };
    let line = "";
    try { line = (verifyLines([oa], [], { cwd: c.cwd, live: true, repoRoot: popts.repoRoot })[1] ?? "").trim(); } catch { line = ""; }
    if (line) {
      const s = oa.cls === "external" && (c.eff.g2 === "block" || c.eff.g2 === "context") ? `${line} (e.g. ${verifyHint(c.eff.row)})` : line;
      try { return scrubForCloud(s); } catch { return "check the outcome before repeating"; }
    }
  }
  let s: string;
  if (c.intent.cls === "file_write") {
    const fp = typeof c.input["file_path"] === "string" ? privatizePath(c.input["file_path"] as string, popts) : "<file>";
    s = `git diff -- ${fp.slice(0, 120)} (is the change already there?)`;
  } else if (c.intent.cls === "vcs") s = "git log -3 --oneline; git status; git stash list";
  else if (c.eff.g2 === "block" || c.eff.g2 === "context") s = `check remote state (${verifyHint(c.eff.row)}); if impossible, ask`;
  else {
    let n: string;
    try { n = scrubForCloud(privatizeCommandPaths(c.eff.needle, popts)); } catch { n = ""; }
    s = `pgrep -af '${n.slice(0, 40).replace(/'/g, "")}' (orphan still running?), then check its outputs`; // scrub BEFORE cutting
  }
  try { return scrubForCloud(s); } catch { return "check the outcome before repeating"; }
}

// ── half-registered predecessors (seam review 1 HIGH b) ─────────────────────
/** Closing record kinds: a sid with intents but NONE of these never had PostToolUse hooks (the 3.6.1 registration). */
const CLOSING_EVS: ReadonlySet<string> = new Set(["result", "fail", "batch", "bg_open", "denied"]);
/**
 * The open intents of a log that can be trusted (seam review 2 MED-1). A session that recorded ANY closing record has
 * PostToolUse hooks, so all its open intents are real. A session with none closes nothing: its intents are trusted only
 * when they come after its last turn_end — in flight when it died (a fully-registered session killed in its first
 * call). Intents before a turn_end with nothing ever closed come from a registration without PostToolUse (the 3.6.1
 * hooks, or only PreToolUse renamed to `ar-hook`) and never close. Whether `ar-hook` ran (meta.ar_hook) is NOT the
 * question here; it only says that PreToolUse ran.
 */
function trustedOpenIntents(recs: ActionRecord[]): ActionRecord[] {
  const open = computeOpenActions(recs);
  if (open.length === 0) return open;
  // seam-3 LOW-1: the evidence is per TOOL — a PostToolUse matcher narrower than PreToolUse (e.g. Write only) closes
  // that tool's intents but never another's
  const closedTools = new Set<string>();
  for (const r of recs) if (CLOSING_EVS.has(r.ev) && typeof r.tool === "string") closedTools.add(r.tool);
  let lastTurnEnd = -1;
  for (let i = recs.length - 1; i >= 0; i--) if (recs[i].ev === "turn_end") { lastTurnEnd = i; break; }
  return open.filter((r) => (typeof r.tool === "string" && closedTools.has(r.tool)) || recs.indexOf(r) > lastTurnEnd);
}

// ── log tails ───────────────────────────────────────────────────────────────
/** The newest `cap` bytes of a sid's log (newest segment first), chronological. */
// one bounded tail reader, lane A's (action-log), shared with lane C's holder verdict (seam-3 LOW-3)
const readTail = readActionTailBuffer;
const parseLines = parseActionLines;

// ── candidates: lineage + same-repo siblings ───────────────────────────────
interface Cand { sid: string; meta: ActionLogMeta; lineage: boolean; mtime: number }

/** Repo identity: git common-dir root (resolved once for metas whose enrichment is deferred), else cwd. */
function repoIdOf(m: ActionLogMeta | null, cache: Map<string, string | null>): string | null {
  if (!m) return null;
  if (m.git_root) return `git:${m.git_root}`;
  const cwd = m.cwd0 ?? null;
  if (!cwd) return null;
  if (m.enriched === false) {
    if (!cache.has(cwd)) {
      const r = gitRootsOf(cwd);
      cache.set(cwd, r ? `git:${r.commonDir.endsWith("/.git") ? r.commonDir.slice(0, -5) : r.commonDir}` : null);
    }
    const g = cache.get(cwd);
    if (g) return g;
  }
  return `cwd:${cwd}`;
}

// ── process table (G4) ────────────────────────────────────────────────────
const MONTHS: Record<string, number> = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
/** `LC_ALL=C TZ=UTC ps -o lstart=` → epoch ms ("Sun Nov 30 10:00:00 2026", day space-padded on macOS). */
export function parseLstart(s: string): number | null {
  const m = /^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d\d):(\d\d):(\d\d)\s+(\d{4})$/.exec(s.trim());
  if (!m || MONTHS[m[1]] === undefined) return null;
  return Date.UTC(Number(m[6]), MONTHS[m[1]], Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
}
const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/;
export function readProcessTable(deps: LivenessDeps = defaultLivenessDeps): ProcRow[] | null {
  try {
    const out = deps.ps(["-A", "-o", "pid=,ppid=,lstart=,args="]);
    const rows: ProcRow[] = [];
    for (const l of out.split("\n")) {
      const m = PS_LINE.exec(l);
      if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), start: parseLstart(m[3]), args: m[4] });
    }
    return rows.length ? rows : null;
  } catch { return null; }
}
/**
 * Does a process's argv run this command (LOW c)? Whole words: the program matches by basename (`/usr/bin/make` ≈
 * `make`, `/bin/bash ./migrate.sh` ≈ `./migrate.sh`), then the following words in order; the needle's last word may
 * be cut (needle ≤ 80 chars) and matches as a prefix. `make` never matches `cmake`.
 */
export function commandMatches(args: string, needle: string): boolean {
  const a = args.trim().split(/\s+/).filter(Boolean);
  const n = shellWords(needle).words;
  if (n.length === 0 || !n[0]) return false;
  const base = (t: string): string => path.basename(t);
  for (let i = 0; i + n.length <= a.length; i++) {
    if (base(a[i]) !== base(n[0])) continue;
    let ok = true;
    for (let j = 1; j < n.length && ok; j++) ok = j === n.length - 1 ? a[i + j].startsWith(n[j]) : a[i + j] === n[j];
    if (ok) return true;
  }
  return false;
}

function descendantsOf(root: number | null, procs: ProcRow[]): Set<number> {
  const out = new Set<number>();
  if (root == null) return out;
  const kids = new Map<number, number[]>();
  for (const p of procs) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p.pid]);
  const stack = [root];
  while (stack.length) { const p = stack.pop()!; for (const k of kids.get(p) ?? []) if (!out.has(k)) { out.add(k); stack.push(k); } }
  return out;
}

// ── the rule context ────────────────────────────────────────────────────────
/**
 * NORMAL ends for the fallback-(iii) restriction (orchestrator decision after review 2): a sibling of another task
 * that ended normally and left no open / unknown actions is not a predecessor — only advice. Consistent with lane C's
 * resumable-end sets (drift test); `possibly_live` is never normal.
 */
export const NORMAL_END_REASONS: ReadonlySet<string> = new Set(["normal", "declared:done", "cleared", "user_exit"]);

interface Match { sid: string; e: EffectEntry; kind: "pred" | "alive" | "ended" | "compaction" }
/** An open intent of a predecessor; `dead` = its holder is PROVABLY dead (holderAlive rows 0-2), not just uncertain. */
interface DeadOpen { sid: string; rec: ActionRecord; dead: boolean }
interface Orphan { d: DeadOpen; pid: number }

interface RuleCtx {
  sid: string;
  meta: ActionLogMeta | null;
  intent: ActionRecordInput;
  eff: EffectKey;
  tool: string;
  input: Record<string, unknown>;
  /** The hook payload's cwd (G3's VERIFY lines resolve recorded paths against it). */
  cwd?: string;
  deps: Required<Omit<RedoGuardDeps, "now" | "unattended">> & { now: () => number; unattended: boolean };
  /** Effect entries with this ek, by predecessor kind (G2, P6). */
  matches: () => Match[];
  /** Open intents with this ek in predecessors that are not provably alive (G3, G4). */
  deadOpen: () => DeadOpen[];
  /** Running processes of this command attributable to those open intents (G4 / G3). */
  orphans: () => Orphan[];
  /** This sid's own log tail (verify / block / override bookkeeping). */
  ownTail: () => ActionRecord[];
  /** The resume boundary (meta, or the log when the meta update was lost). */
  resumedAt: () => string | null;
  /** Records with this in_sha in this sid + predecessors (G1). */
  shaRecords: () => Array<{ sid: string; r: ActionRecord }>;
  /** Is this lease's holder PROVABLY dead (holderAlive rows 0-2)? (G5, review-5 LOW-2) */
  holderDead: (lease: LeaseView) => boolean;
}

const sid8 = (s: string): string => s.slice(0, 8);
const isBlocking = (d: GuardDecision): boolean => d === "deny" || d === "ask";

function ruleG5(c: RuleCtx): GuardHit | null {
  const lease = c.deps.lease(c.sid);
  if (!lease || lease.holder_sid === c.sid) return null;
  // review-5 LOW-2: a provably dead holder (e.g. A killed, B took over, B killed, A resumed) is no reason to stop —
  // the task can be taken over; a live or uncertain holder still gets the deny below
  if (c.holderDead(lease)) {
    return { rule: "G5", decision: "context", reason: `holder ${sid8(lease.holder_sid)} is dead — claim it with session_start({mode:"resume", claim:true})`, x: { task_id: lease.task_id, holder_dead: 1 } };
  }
  const reason = `task ${lease.task_id} is now held by ${lease.holder_host} ${sid8(lease.holder_sid)}; stop working on it`;
  const externalWrite = c.eff.g2 === "block" || c.eff.g2 === "context";
  return { rule: "G5", decision: externalWrite ? "deny" : "context", reason, x: { task_id: lease.task_id } };
}

function ruleG1(c: RuleCtx): GuardHit | null {
  if (c.intent.cls !== "file_write") return null;
  const cur = c.intent.pre_sha;
  if (!cur || !SHA_RE.test(cur) || !c.intent.in_sha || !SHA_RE.test(c.intent.in_sha)) return null;
  for (const { sid, r } of c.shaRecords()) {
    if (r.ev === "result" && r.in_sha === c.intent.in_sha && r.tool_use_id !== c.intent.tool_use_id && r.post_sha === cur && !/^is_error\b/.test(r.out ?? "")) {
      return { rule: "G1", decision: "deny", reason: `already applied at ${r.ts} by ${sid8(sid)} (sha ${cur}); effect present — do not redo` };
    }
  }
  return null;
}

function ruleG2(c: RuleCtx): GuardHit | null {
  const s = c.eff.g2;
  if (s !== "block" && s !== "context") return null;
  const ms = c.matches().filter((m) => !m.e.u);
  if (ms.length === 0) return null;
  const latest = (kind: Match["kind"]): Match | null => ms.filter((m) => m.kind === kind).sort((a, b) => (a.e.ts < b.e.ts ? 1 : -1))[0] ?? null;
  const pred = latest("pred");
  if (pred && s === "context") {
    return { rule: "G2", decision: "context", reason: `the same effect already happened at ${pred.e.ts} (${sid8(pred.sid)}); the remote treats a repeat as a no-op — check its state (${verifyHint(c.eff.row)}) before repeating` };
  }
  if (pred) {
    const block: GuardDecision = c.deps.unattended ? "deny" : "ask";
    const tail = c.deps.unattended ? "if you cannot verify, stop and report blocked" : "if impossible, ask";
    const reason = `same external action succeeded at ${pred.e.ts} (${sid8(pred.sid)}); check remote state first (e.g. ${verifyHint(c.eff.row)}); ${tail}`;
    // N4 / P5: one target-matched, batch-closed verify after this ek's latest block (and after the resume boundary)
    // unlocks ONE retry; the first attempt is always blocked (decision #18 ★a).
    const own = c.ownTail();
    const floor = [pred.e.ts, c.resumedAt() ?? ""].sort().pop() as string;
    let blockIdx = -1;
    for (let i = own.length - 1; i >= 0; i--) {
      const r = own[i];
      if (r.ev === "guard" && r.ek === c.eff.ek && r.x?.["rule"] === "G2" && (r.x["decision"] === "ask" || r.x["decision"] === "deny")) {
        if (r.ts >= floor) blockIdx = i;
        break;
      }
    }
    if (blockIdx < 0) return { rule: "G2", decision: block, reason };
    const v = verifyAfter(own, blockIdx, c.eff.target);
    if (v) return { rule: "G2", decision: "allow", reason: `verified at ${v.ts} after the block`, x: { override: 1, verify_ts: v.ts, verify_id: v.id } };
    return { rule: "G2", decision: block, reason };
  }
  const alive = latest("alive");
  if (alive) return { rule: "G2", decision: "context", reason: `the same external effect succeeded at ${alive.e.ts} in live session ${sid8(alive.sid)} — coordinate with it and check remote state before repeating` };
  const ended = latest("ended");
  if (ended) return { rule: "G2", decision: "context", reason: `the same external effect succeeded at ${ended.e.ts} in session ${sid8(ended.sid)} of another task (ended normally) — check remote state (${verifyHint(c.eff.row)}) before repeating` };
  const comp = latest("compaction");
  if (comp) return { rule: "G2", decision: "context", reason: `this session already did the same external effect at ${comp.e.ts}, before the compaction — check remote state (${verifyHint(c.eff.row)}) before repeating` };
  return null;
}

/**
 * The first usable verification after index i of this sid's tail: an intent or result carrying a `tgt` (only
 * external_read rows carry one; AgentRecall's lifecycle tools never do) that matches the blocked action's target
 * (any target when none is derivable — deploy / unknown Bash, the documented weak case), whose tool batch has
 * closed (a `batch` record exists) and that no earlier override consumed.
 */
function verifyAfter(own: ActionRecord[], i: number, target: string | null): { ts: string; id: string } | null {
  const consumed = new Set(own.filter((r) => r.ev === "guard" && r.x?.["override"] && typeof r.x["verify_id"] === "string").map((r) => r.x!["verify_id"] as string));
  const after = own.slice(i + 1);
  const batched = new Set(after.filter((r) => r.ev === "batch" && r.tool_use_id).map((r) => r.tool_use_id as string));
  for (const r of after) {
    if ((r.ev !== "intent" && r.ev !== "result") || !r.tgt || !r.tool_use_id) continue;
    if (consumed.has(r.tool_use_id) || !batched.has(r.tool_use_id)) continue;
    if (target !== null && r.tgt !== target) continue;
    return { ts: r.ts, id: r.tool_use_id };
  }
  return null;
}

/**
 * G4 denies ONLY when the holder is provably dead (G-D24, review-2 MED): a false G4 deny would stop a parallel lane's
 * identical exec. With uncertain liveness the orphan's pid goes into the G3 context instead. (G2 keeps the polarity
 * rule "uncertain = predecessor".)
 */
function ruleG4(c: RuleCtx): GuardHit | null {
  const o = c.orphans().find((x) => x.d.dead);
  if (!o) return null;
  return { rule: "G4", decision: "deny", reason: `an orphan of this command from killed session ${sid8(o.d.sid)} is still running (pid ${o.pid}); wait or kill it first`, x: { pid: o.pid } };
}

function ruleG3(c: RuleCtx): GuardHit | null {
  const dead = c.deadOpen();
  const unknown = c.matches().filter((m) => m.e.u && m.kind !== "alive");
  if (dead.length === 0 && unknown.length === 0) return null;
  const why = dead.length ? `interrupted in session ${sid8(dead[0].sid)}` : `ended without a clear result at ${unknown[0].e.ts}`;
  const maybe = c.orphans().find((x) => !x.d.dead);
  const orphan = maybe ? ` — a process of this command may still be running (pid ${maybe.pid}); its session's liveness is uncertain` : "";
  return { rule: "G3", decision: "context", reason: `repeats an action with outcome unknown (${why})${orphan}. VERIFY first: ${g3Check(c)}` };
}

/** Rule table, precedence = row order. `decision` documents the strongest outcome of the row. */
export const GUARD_RULES: ReadonlyArray<{ rule: GuardRuleId; decision: "deny" | "block" | "context" | "lease"; run: (c: RuleCtx) => GuardHit | null }> = [
  { rule: "G5", decision: "lease", run: ruleG5 },
  { rule: "G1", decision: "deny", run: ruleG1 },
  { rule: "G2", decision: "block", run: ruleG2 },
  { rule: "G4", decision: "deny", run: ruleG4 },
  { rule: "G3", decision: "context", run: ruleG3 },
];

/**
 * Nobody can answer an `ask` → block = deny (and deny is what gets recorded, so the call is closed — R3-6):
 * `AGENT_RECALL_RESUME_UNATTENDED` (SPEC switch; `AGENT_RECALL_GUARD_UNATTENDED` is an alias), or a host started
 * non-interactively (`CLAUDE_CODE_ENTRYPOINT=sdk-*`, which is what `claude -p` sets — transcripts record
 * `entrypoint:"sdk-cli"` for -p and `"cli"` for an interactive session).
 */
// ONE "unattended" rule (seam review 1 LOW 10) lives in action-ingest (the hooks stamp it into the meta, seam-2 LOW-6).
export { isUnattendedRun };
const nonInteractive = (): boolean => isUnattendedRun();

/**
 * Evaluate the guard for one PreToolUse payload whose intent was just written (`ingest` = ingestHookEvent result),
 * write one `guard` record per hit, and return the decision JSON to print. Never throws. (`lease_lost` has ONE writer:
 * lane C's renewal step in the hook entry — seam review 1 LOW 5.)
 */
export function runRedoGuard(
  payload: Record<string, unknown>,
  ingest: { sid: string | null; meta?: ActionLogMeta | null; records?: ActionRecordInput[] } | null | undefined,
  deps: RedoGuardDeps = {},
): RedoGuardResult {
  if (!resumeSupported()) return NONE; // decision #80: POSIX only
  const res = decideRedoGuard(payload, ingest, deps);
  // seam review 1 MED-3: the call is ALLOWED (no deny / ask; also when the guard failed open) → it acts on the task, so a
  // tentative claim of this sid becomes held. A denied redo never confirms (lane A's acted rule: deny closes the call).
  try {
    const intent = ingest?.records?.find((r) => r.ev === "intent");
    if (ingest?.sid && intent && res.decision !== "deny" && res.decision !== "ask") confirmTentativeClaim(ingest.sid, readActionMeta(ingest.sid) ?? ingest.meta ?? null);
  } catch { /* never throws */ }
  return res;
}

function decideRedoGuard(
  payload: Record<string, unknown>,
  ingest: { sid: string | null; meta?: ActionLogMeta | null; records?: ActionRecordInput[] } | null | undefined,
  deps: RedoGuardDeps,
): RedoGuardResult {
  try {
    const sid = ingest?.sid;
    const intent = ingest?.records?.find((r) => r.ev === "intent");
    if (!sid || !intent) return NONE;
    if (intent.cls === "read" || intent.cls === "plan" || intent.cls === "lifecycle") return NONE;
    const input = (payload["tool_input"] && typeof payload["tool_input"] === "object" ? payload["tool_input"] : {}) as Record<string, unknown>;
    const cmd = typeof input["command"] === "string" ? (input["command"] as string) : "";
    const tool = typeof payload["tool_name"] === "string" ? (payload["tool_name"] as string) : (intent.tool ?? "");
    if (cmd && isIdempotentCommand(cmd)) return NONE;
    const cwd = typeof payload["cwd"] === "string" ? (payload["cwd"] as string) : undefined;
    const eff = effectKey(tool, input, { cwd, key: actionHashKey() }); // null key → `<row>:no-key`: no ek-based rule matches it
    if (intent.ek && intent.ek !== eff.ek) eff.ek = intent.ek; // the recorded key wins (same function, same key)
    if (eff.row === "test") return NONE;
    const liveness = deps.liveness ?? defaultLivenessDeps;
    const now = deps.now ?? Date.now;
    const meta = readActionMeta(sid) ?? ingest?.meta ?? null;
    const d: RuleCtx["deps"] = {
      liveness,
      procs: deps.procs ?? (() => readProcessTable(liveness)),
      // G5 from lane C's lease: the bound task's lease (or a refused claim's), held by another session and not free
      lease: deps.lease ?? (() => {
        const dir = leaseDirForGuard(meta);
        const l = dir ? readLeaseAt(dir) : null;
        return l?.holder && l.state !== "free" ? { task_id: l.task_id, holder_host: l.holder.host, holder_sid: l.holder.host_session_id,
          holder: { hostname: l.holder.hostname, host_pid: l.holder.host_pid, host_pid_start: l.holder.host_pid_start, heartbeat: l.heartbeat, clear_pending_since: l.clear_pending_since } } : null;
      }),
      // item 5(ii): the task lineage of a bound sid, read from meta.task_dir (lane C) — never a slug-less scan
      lineage: deps.lineage ?? (() => { const dir = leaseDirOf(meta); return dir ? (readLineageAt(dir, { now: now() })?.lineage ?? []) : []; }),
      hostPid: deps.hostPid ?? (() => findHostProcess(process.ppid, liveness)?.pid ?? null),
      unattended: deps.unattended ?? nonInteractive(),
      now,
    };

    // ── lazily built views ──
    const repoCache = new Map<string, string | null>();
    let cands: Cand[] | null = null;
    const candidates = (): Cand[] => {
      if (cands) return cands;
      const t = now();
      const lin = new Set(d.lineage(sid).filter((s) => s !== sid));
      const list: Cand[] = [];
      for (const s of listActionLogSids()) {
        if (s === sid) continue;
        let mtime: number;
        try { mtime = fs.statSync(actionLogPath(s)).mtimeMs; } catch { continue; }
        const isLin = lin.has(s);
        if (t - mtime > (isLin ? GUARD_LINEAGE_DAYS : GUARD_SIBLING_DAYS) * DAY) continue;
        const m = readActionMeta(s);
        if (m) list.push({ sid: s, meta: m, lineage: isLin, mtime });
      }
      list.sort((a, b) => Number(b.lineage) - Number(a.lineage) || b.mtime - a.mtime);
      return (cands = list);
    };
    const ownRepo = (): string | null => repoIdOf(meta, repoCache);
    /**
     * Same repo? Decided from metas: an enriched meta carries its git root. An UN-enriched candidate is matched without
     * spawning git (review-3 LOW): its cwd0 inside our git root, or the same cwd. Only this sid's own un-enriched meta
     * may cost one git call. Residual: an un-enriched sibling worktree OUTSIDE the main root is missed until enriched.
     */
    const sameRepo = (c: Cand): boolean => {
      if (c.lineage) return true;
      const own = ownRepo();
      if (!own) return false;
      const m = c.meta;
      if (m.git_root || m.enriched !== false) return repoIdOf(m, repoCache) === own;
      const cwd = m.cwd0 ?? "";
      if (own.startsWith("git:")) { const root = own.slice(4); return cwd === root || cwd.startsWith(root.endsWith("/") ? root : `${root}/`); }
      return `cwd:${cwd}` === own;
    };
    /** Candidates of THIS repo (or lineage), filtered from metas BEFORE the scan cap (review-2 MED). */
    let repoCandCache: Cand[] | null = null;
    const repoCands = (): Cand[] => (repoCandCache ??= candidates().filter(sameRepo));
    const verdictCache = new Map<string, { alive: boolean; row: number }>();
    const verdict = (c: Cand): { alive: boolean; row: number } => {
      const hit = verdictCache.get(c.sid);
      if (hit) return hit;
      const m = c.meta;
      const ended = sidHasEnded(m, parseLines(readTail(c.sid, 64 * 1024))); // lane A's one ended rule (seam LOW 9)
      const v = holderAlive({ host_session_id: c.sid, hostname: m.hostname, host_pid: m.host_pid, host_pid_start: m.host_pid_start, heartbeat: new Date(now()).toISOString() }, ended, liveness);
      const out = { alive: v.alive, row: v.row };
      verdictCache.set(c.sid, out);
      return out;
    };
    /**
     * Fallback (iii): did a sibling end ABNORMALLY? Not finalized (or reopened), an end reason outside
     * NORMAL_END_REASONS, or open / outcome-unknown actions left behind (tail scan, only on a key hit).
     */
    const endedAbnormally = (c: Cand): boolean => {
      const m = c.meta;
      const finalized = Boolean(m.finalized_at) && sidHasEnded(m, []); // finalized and not reopened (lane A's rule)
      if (!finalized || !m.end_reason || !NORMAL_END_REASONS.has(m.end_reason)) return true;
      if ((m.effects ?? []).some((e) => e.u === 1)) return true;
      return computeOpenActions(parseLines(readTail(c.sid, GUARD_TAIL_BYTES))).length > 0;
    };
    /** Provably alive = holderAlive row 4 (pid alive + same start time) AND its last lifecycle event is not session_end. */
    const provablyAlive = (c: Cand): boolean => { const v = verdict(c); return v.alive && v.row === 4; };
    /** Provably dead = holderAlive rows 0-2 (ended last, pid gone, pid reused) — G4's bar (G-D24). */
    const provablyDead = (c: Cand): boolean => { const v = verdict(c); return !v.alive && v.row <= 2; };
    let ownBuf: Buffer | null = null;
    const ownTailBuf = (): Buffer => (ownBuf ??= readTail(sid, GUARD_OWN_TAIL_BYTES));
    let ownTailCache: ActionRecord[] | null = null;
    const ownTail = (): ActionRecord[] => (ownTailCache ??= parseLines(ownTailBuf()));
    /**
     * Resume boundary: meta.resumed_at, or — when that meta update was lost (lock busy) — the last
     * session_start(resume) in this sid's own log tail (LOW f). The tail is parsed only if a resume record is in it.
     */
    let resumedCache: string | null | undefined;
    const resumedAt = (): string | null => {
      if (resumedCache !== undefined) return resumedCache;
      if (meta?.resumed_at) return (resumedCache = meta.resumed_at);
      if (!ownTailBuf().includes('"reason":"resume"')) return (resumedCache = null);
      const t = ownTail();
      for (let i = t.length - 1; i >= 0; i--) if (t[i].ev === "session_start" && t[i].reason === "resume") return (resumedCache = t[i].ts);
      return (resumedCache = null);
    };

    const noKey = isNoKeyEk(eff.ek);
    let matchCache: Match[] | null = null;
    const matches = (): Match[] => {
      if (matchCache) return matchCache;
      if (noKey) return (matchCache = []);
      const out: Match[] = [];
      const t = now();
      const resumed = resumedAt(), compacted = meta?.compacted_at ?? null;
      for (const e of meta?.effects ?? []) {
        if (e.ek !== eff.ek) continue;
        if (e.u) { out.push({ sid, e, kind: "pred" }); continue; } // P6: same-session unknown outcome → G3 context
        if (resumed && e.ts < resumed) out.push({ sid, e, kind: "pred" });
        else if (compacted && e.ts < compacted && (!resumed || e.ts >= resumed)) out.push({ sid, e, kind: "compaction" });
      }
      for (const c of candidates()) {
        const hits = (c.meta.effects ?? []).filter((e) => e.ek === eff.ek && t - Date.parse(e.ts) <= (c.lineage ? GUARD_LINEAGE_DAYS : GUARD_SIBLING_DAYS) * DAY);
        if (hits.length === 0 || !sameRepo(c)) continue;
        // lineage: always a predecessor; (iii) siblings: only when not provably alive AND they ended abnormally
        const kind: Match["kind"] = c.lineage ? "pred" : provablyAlive(c) ? "alive" : endedAbnormally(c) ? "pred" : "ended";
        for (const e of hits) out.push({ sid: c.sid, e, kind });
      }
      return (matchCache = out);
    };

    let deadCache: DeadOpen[] | null = null;
    const deadOpen = (): DeadOpen[] => {
      if (deadCache) return deadCache;
      if (noKey) return (deadCache = []);
      const out: DeadOpen[] = [];
      const needle = Buffer.from(`"ek":"${eff.ek}"`);
      const resumed = resumedAt();
      if (resumed) {
        // pre-resume open intents: dead iff the PREVIOUS host is provably dead (pid gone / reused; MED-2), else uncertain
        const prev = meta?.prev_host_pid ?? null;
        const prevDead = prev != null && (() => {
          const v = holderAlive({ host_session_id: sid, hostname: meta?.hostname ?? os.hostname(), host_pid: prev, host_pid_start: meta?.prev_host_pid_start ?? null, heartbeat: new Date(now()).toISOString() }, false, liveness);
          return !v.alive && (v.row === 1 || v.row === 2);
        })();
        for (const r of trustedOpenIntents(ownTail())) if (r.ek === eff.ek && r.ts < resumed && r.tool_use_id !== intent.tool_use_id) out.push({ sid, rec: r, dead: prevDead });
      }
      for (const c of repoCands().slice(0, GUARD_SCAN_MAX_SIDS)) {
        const buf = readTail(c.sid, GUARD_TAIL_BYTES);
        if (!buf.includes(needle) || provablyAlive(c)) continue; // a live holder's open intent is in flight
        for (const r of trustedOpenIntents(parseLines(buf))) if (r.ek === eff.ek) out.push({ sid: c.sid, rec: r, dead: provablyDead(c) }); // seam-2 MED-1
      }
      return (deadCache = out);
    };

    const shaRecords = (): Array<{ sid: string; r: ActionRecord }> => {
      const sha = intent.in_sha;
      if (!sha || !SHA_RE.test(sha)) return [];
      const needle = Buffer.from(`"in_sha":"${sha}"`);
      const out: Array<{ sid: string; r: ActionRecord }> = [];
      for (const r of ownTail()) if (r.in_sha === sha) out.push({ sid, r });
      for (const c of repoCands().slice(0, GUARD_SCAN_MAX_SIDS)) {
        const buf = readTail(c.sid, GUARD_TAIL_BYTES);
        if (!buf.includes(needle)) continue;
        for (const r of parseLines(buf)) if (r.in_sha === sha) out.push({ sid: c.sid, r });
      }
      return out;
    };

    let orphanCache: Orphan[] | null = null;
    const orphans = (): Orphan[] => {
      if (orphanCache) return orphanCache;
      orphanCache = [];
      if ((tool !== "Bash" && tool !== "PowerShell") || !eff.needle) return orphanCache;
      const dead = deadOpen();
      if (dead.length === 0) return orphanCache;
      const procs = d.procs();
      if (!procs) return orphanCache;
      const mine = descendantsOf(d.hostPid(), procs);
      for (const x of dead) {
        const intentS = Math.floor(Date.parse(x.rec.ts) / 1000) * 1000;
        const p = procs.find((q) => q.pid !== process.pid && !mine.has(q.pid) && commandMatches(q.args, eff.needle)
          && (q.start !== null ? q.start >= intentS : q.ppid === 1));
        if (p) orphanCache.push({ d: x, pid: p.pid });
      }
      return orphanCache;
    };

    /** G5: the holder can be taken over — lane C's ONE holder verdict (claims, renewal and G5; seam-3 LOW-3). */
    const holderDead = (l: LeaseView): boolean => {
      const h = l.holder;
      if (!h || !h.hostname) return false; // unknown → not provably dead → G5 still denies
      return holderProvablyDead({ holder: { host: l.holder_host as ActionHost, host_session_id: l.holder_sid, hostname: h.hostname, host_pid: h.host_pid, host_pid_start: h.host_pid_start },
        heartbeat: h.heartbeat ?? new Date(now()).toISOString(), clear_pending_since: h.clear_pending_since }, { now, deps: liveness });
    };
    const ctx: RuleCtx = { sid, meta, intent, eff, tool, input, cwd, deps: d, matches, deadOpen, orphans, ownTail, resumedAt, shaRecords, holderDead };
    const hits: GuardHit[] = [];
    for (const row of GUARD_RULES) {
      const h = row.run(ctx);
      if (!h) continue;
      hits.push(h);
      if (isBlocking(h.decision)) break; // first blocking row wins
    }
    if (hits.length === 0) return NONE;
    const mode = typeof payload["permission_mode"] === "string" ? (payload["permission_mode"] as string).slice(0, 24) : undefined;
    for (const h of hits) {
      appendActionRecord(sid, {
        ev: "guard", tool: intent.tool, cls: intent.cls, in_sha: intent.in_sha, ek: eff.ek, tool_use_id: intent.tool_use_id,
        reason: `${h.rule}:${h.decision}`, x: { rule: h.rule, decision: h.decision, ...(mode ? { mode } : {}), ...(h.x ?? {}) },
      });
    }
    const block = hits.find((h) => isBlocking(h.decision));
    const ctxHits = hits.filter((h) => h.decision === "context");
    if (!block && ctxHits.length === 0) return { decision: null, hits, output: null }; // e.g. G2 override
    const out: PreToolUseDecisionOutput = { hookSpecificOutput: { hookEventName: "PreToolUse" } };
    if (block) {
      out.hookSpecificOutput.permissionDecision = block.decision as "deny" | "ask";
      out.hookSpecificOutput.permissionDecisionReason = `[AgentRecall redo-guard ${block.rule}] ${block.reason}`;
    }
    if (ctxHits.length) out.hookSpecificOutput.additionalContext = ctxHits.map((h) => `[AgentRecall redo-guard ${h.rule}] ${h.reason}`).join("\n");
    return { decision: block ? (block.decision as "deny" | "ask") : null, hits, output: out };
  } catch (err) {
    recordHookFailure("redo-guard", err);
    return NONE;
  }
}

/** Fold a plain-text advisory (the danger-table pre-action check) into the decision JSON, or return it as is. */
export function renderPreToolUseStdout(result: RedoGuardResult, advisory = ""): string {
  const adv = advisory.trim();
  if (!result.output) return adv ? adv + "\n" : "";
  if (!adv) return JSON.stringify(result.output) + "\n";
  const o: PreToolUseDecisionOutput = { hookSpecificOutput: { ...result.output.hookSpecificOutput } };
  o.hookSpecificOutput.additionalContext = [o.hookSpecificOutput.additionalContext, adv].filter(Boolean).join("\n");
  return JSON.stringify(o) + "\n";
}
