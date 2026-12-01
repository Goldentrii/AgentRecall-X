/**
 * end-reason.ts — how did a session end? (agent-resume SPEC §1.8, class table, M1 window).
 *
 * Inputs: the sid's action log + the transcript tail (≤ 64 KB). Signals are read only AFTER the last `prompt`
 * record / last real user message (M1), so an Esc earlier in the session cannot mislabel a later SIGKILL.
 * Evaluation order: 1 → 2/2a/2b → 3 → 9 → 4 → 5 → 6 → 7 → 8 → 10 → 11 (row 9 only when there is no session_end).
 */
import { isRotatedCopy, type ActionRecord } from "./action-log.js";

export type EndReason =
  | `declared:${"done" | "handoff" | "blocked" | "paused"}`
  | `api_error:${string}`
  | "context_overflow" | "rate_limit" | "user_interrupt" | "signal" | "user_exit" | "cleared"
  | "killed_mid_tool" | "crashed_mid_request" | "possibly_live" | "normal" | "unknown";

export interface OpenAction {
  tool: string;
  cls: string;
  in: string;
  in_sha: string;
  pre_sha?: string;
  started: string;
  tool_use_id?: string;
  orphan_possible: boolean;
  bg?: { bg_id?: string; cmd_prefix?: string };
}

export interface EndReasonResult {
  end_reason: EndReason;
  confidence: "high" | "medium" | "low";
  /**
   * Intents left unclosed in an EARLIER turn (before the last turn_end): the turn ended, so they were not
   * in flight at the end — their result was lost (e.g. a dropped PostToolUse). Outcome unknown → verify,
   * but they never drive row 7 (fix round 1 M4).
   */
  unknown_actions: OpenAction[];
  /** Table row that matched (1, 2, 2a, 2b, 3 … 11). */
  row: string;
  signals: string[];
  open_actions: OpenAction[];
}

export interface EndReasonInput {
  records: ActionRecord[];
  /** Parsed transcript records (tail), oldest first. May be empty. */
  transcript?: Array<Record<string, unknown>>;
  /** holderAlive() for row 9: true / false / undefined (= unknown → treated as not-dead). */
  alive?: boolean;
}

export const TRANSCRIPT_TAIL_BYTES = 64 * 1024;
const INTERRUPT_MARK = "[Request interrupted by user";
const DECLARED = new Set(["done", "handoff", "blocked", "paused"]);

/** Parse JSONL text leniently (a tail read may start mid-line). */
export function parseTranscriptText(text: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const l of text.split("\n")) {
    const t = l.trim();
    if (!t || t[0] !== "{") continue;
    try { const v = JSON.parse(t); if (v && typeof v === "object" && !Array.isArray(v)) out.push(v as Record<string, unknown>); } catch { /* partial line */ }
  }
  return out;
}

function contentOf(r: Record<string, unknown>): unknown {
  const m = r["message"];
  return m && typeof m === "object" ? (m as Record<string, unknown>)["content"] : undefined;
}

function textOf(r: Record<string, unknown>): string {
  const c = contentOf(r);
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c.map((b) => {
    if (!b || typeof b !== "object") return "";
    const o = b as Record<string, unknown>;
    if (typeof o["text"] === "string") return o["text"] as string;
    if (o["type"] === "tool_result") {
      const inner = o["content"];
      if (typeof inner === "string") return inner;
      if (Array.isArray(inner)) return inner.map((x) => (x && typeof x === "object" && typeof (x as Record<string, unknown>)["text"] === "string" ? (x as Record<string, unknown>)["text"] : "")).join(" ");
    }
    return "";
  }).join(" ");
}

function blocks(r: Record<string, unknown>): Array<Record<string, unknown>> {
  const c = contentOf(r);
  return Array.isArray(c) ? (c.filter((b) => b && typeof b === "object") as Array<Record<string, unknown>>) : [];
}

/** A real user message = typed prompt text (not a tool_result, not an interrupt marker, not meta/system). */
function isRealUserMessage(r: Record<string, unknown>): boolean {
  if (r["type"] !== "user" || r["isMeta"] === true) return false;
  const c = contentOf(r);
  if (Array.isArray(c) && c.some((b) => b && typeof b === "object" && (b as Record<string, unknown>)["type"] === "tool_result")) return false;
  const t = textOf(r).trimStart();
  if (!t || t.startsWith(INTERRUPT_MARK) || t.startsWith("<")) return false;
  return true;
}

function lastIndex<T>(arr: T[], pred: (x: T) => boolean): number {
  for (let i = arr.length - 1; i >= 0; i--) if (pred(arr[i])) return i;
  return -1;
}

/**
 * ONE "acted" rule (seam review 1 MED-3): an intent ACTED unless a guard deny or a `denied` record closed it — then the
 * call never ran — or the guard ASKED and no result / failure followed. An open intent the guard did not stop (still
 * running) counts as acting. Used by lane C
 * (tentative confirmation, deciding members, tentative-only finalize) and lane G.
 */
export function actedIntents(records: ActionRecord[]): ActionRecord[] {
  const neverRan = new Set<string>();
  const asked = new Set<string>();
  const ran = new Set<string>();
  const closedOther = new Set<string>();
  for (const r of records) {
    if (!r.tool_use_id) continue;
    if (r.ev === "denied" || (r.ev === "guard" && r.x?.["decision"] === "deny")) neverRan.add(r.tool_use_id);
    if (r.ev === "guard" && r.x?.["decision"] === "ask") asked.add(r.tool_use_id);
    if (r.ev === "result" || r.ev === "fail") ran.add(r.tool_use_id);
    if (r.ev === "interrupt" || r.ev === "batch") closedOther.add(r.tool_use_id);
  }
  // seam review 2 LOW-4 / review 3 LOW-2: a guard-ASK intent did NOT act only when an interrupt / batch record closed it
  // with no result (declined); an asked intent that stays open may have been approved and killed mid-run → acted
  const declined = (id: string): boolean => asked.has(id) && closedOther.has(id) && !ran.has(id);
  return records.filter((r) => r.ev === "intent" && !(r.tool_use_id && (neverRan.has(r.tool_use_id) || declined(r.tool_use_id))));
}
export function hasActed(records: ActionRecord[]): boolean { return actedIntents(records).length > 0; }

/** Intents / bg jobs not closed by result / fail / batch / interrupt (by tool_use_id) or a closing bg read. */
export function computeOpenActions(records: ActionRecord[]): ActionRecord[] {
  const closed = new Set<string>();
  const bgClosed = new Set<string>();
  for (const r of records) {
    // bg_open closes its own launching intent (same tool_use_id); the job itself stays open below.
    if ((r.ev === "result" || r.ev === "fail" || r.ev === "batch" || r.ev === "interrupt" || r.ev === "bg_open" || r.ev === "denied") && r.tool_use_id) closed.add(r.tool_use_id);
    // Our own PreToolUse guard denied it (ADV-G2 row 13): the call never ran and the host sends no PostToolUse;
    // its PostToolBatch is async and may be killed at `-p` end — so the deny record itself closes the call.
    // `ask` may be approved and stays open. (The danger advisory never denies; it only warns.)
    if (r.ev === "guard" && r.tool_use_id && r.x?.["decision"] === "deny") closed.add(r.tool_use_id);
    const cb = r.x && typeof r.x["closes_bg"] === "string" ? (r.x["closes_bg"] as string) : undefined;
    if (cb) bgClosed.add(cb);
  }
  const open: ActionRecord[] = [];
  records.forEach((r, i) => {
    if (r.ev === "intent" && r.tool_use_id && !closed.has(r.tool_use_id)) open.push(r);
    if (r.ev === "bg_open") {
      const id = r.bg?.bg_id;
      // closed by: TaskStop result / task-notification (closes_bg), or a LATER Stop whose background_tasks omits it
      const goneFromStop = id !== undefined && records.slice(i + 1).some((t) => t.ev === "turn_end" && Array.isArray(t.x?.["bg_running"]) && !(t.x!["bg_running"] as unknown[]).includes(id));
      if (!(id && (bgClosed.has(id) || goneFromStop))) open.push(r);
    }
  });
  return open;
}

export function inferEndReason(input: EndReasonInput): EndReasonResult {
  const recs = (input.records ?? []).filter((r) => !isRotatedCopy(r)); // M1: the rotation copy is bookkeeping
  const tr = input.transcript ?? [];
  const signals: string[] = [];

  const lastPrompt = lastIndex(recs, (r) => r.ev === "prompt");
  const win = lastPrompt >= 0 ? recs.slice(lastPrompt + 1) : recs;
  const lastUser = lastIndex(tr, isRealUserMessage);
  const trWin = lastUser >= 0 ? tr.slice(lastUser + 1) : tr;

  const sessionEnd = [...win].reverse().find((r) => r.ev === "session_end");
  const hasTurnEnd = win.some((r) => r.ev === "turn_end");
  const hasCostState = trWin.some((r) => r["type"] === "cost-state");
  if (sessionEnd) signals.push(`session_end:${sessionEnd.reason ?? "?"}`);
  if (hasTurnEnd) signals.push("turn_end");
  if (hasCostState) signals.push("cost-state");

  // M4: only intents after the last turn_end were in flight at the end; earlier unclosed ones are "result unknown".
  // Background jobs (bg_open) outlive turns and stay open until closed.
  const allOpen = computeOpenActions(recs);
  const lastTurnEnd = lastIndex(recs, (r) => r.ev === "turn_end");
  const posOf = new Map(recs.map((r, i) => [r, i] as const));
  const openRecs = allOpen.filter((r) => r.ev === "bg_open" || Boolean(r.bg) || (posOf.get(r) ?? -1) > lastTurnEnd); // L3: background work outlives turns
  const unknownRecs = allOpen.filter((r) => !openRecs.includes(r));
  const finish = (end_reason: EndReason, confidence: EndReasonResult["confidence"], row: string): EndReasonResult => {
    const killed = end_reason === "killed_mid_tool";
    const toOA = (r: ActionRecord, orphan: boolean): OpenAction => ({
      tool: r.tool ?? "?", cls: r.cls ?? "unknown", in: r.in ?? "", in_sha: r.in_sha ?? "", started: r.ts,
      ...(r.pre_sha ? { pre_sha: r.pre_sha } : {}), ...(r.tool_use_id ? { tool_use_id: r.tool_use_id } : {}), ...(r.bg ? { bg: r.bg } : {}),
      orphan_possible: orphan,
    });
    const unknown_actions = unknownRecs.map((r) => toOA(r, false));
    const open_actions: OpenAction[] = openRecs.map((r) =>
      toOA(r, Boolean(r.bg) || killed || (end_reason === "signal" && r.cls === "exec") || end_reason === "crashed_mid_request"));
    return { end_reason, confidence, row, signals, open_actions, unknown_actions };
  };

  // 1 declared (whole sid; voided by a later prompt)
  // Row 1 is INERT in P2 (seam review 1 MED-4): nothing writes `x.end_state` until P3 ships session_end({end_state}).
  const declIdx = lastIndex(recs, (r) => typeof r.x?.["end_state"] === "string" && DECLARED.has(r.x["end_state"] as string));
  if (declIdx >= 0 && declIdx > lastPrompt) {
    signals.push("declared");
    return finish(`declared:${recs[declIdx].x!["end_state"] as "done"}`, "high", "1");
  }

  // 2 / 2a / 2b API failure (StopFailure record, or transcript assistant isApiErrorMessage)
  const apiRec = [...win].reverse().find((r) => r.ev === "api_fail");
  const apiTr = [...trWin].reverse().find((r) => r["type"] === "assistant" && r["isApiErrorMessage"] === true);
  if (apiRec || apiTr) {
    const error = (apiRec?.reason ?? (typeof apiTr?.["error"] === "string" ? (apiTr["error"] as string) : "unknown")) || "unknown";
    const text = `${apiTr ? textOf(apiTr) : ""} ${apiRec?.err ?? ""}`.trim();
    signals.push(`api_error:${error}`);
    if (error === "invalid_request" && /(^|\s)Prompt is too long/.test(text)) return finish("context_overflow", "high", "2a");
    if (error === "rate_limit") return finish("rate_limit", "high", "2b");
    return finish(`api_error:${error}`, "high", "2");
  }

  // 3 user interrupt
  const interruptTr = trWin.some((r) => r["type"] === "user" && textOf(r).includes(INTERRUPT_MARK));
  if (interruptTr || win.some((r) => r.ev === "interrupt")) {
    signals.push("interrupt");
    return finish("user_interrupt", "high", "3");
  }

  // 9 possibly live (only without session_end)
  if (!sessionEnd && input.alive !== false) {
    signals.push(input.alive === true ? "holder-alive" : "liveness-unknown");
    return finish("possibly_live", "low", "9");
  }

  // 4 signal: session_end, no turn_end after the last prompt, transcript shows the TERM/HUP exit
  if (sessionEnd && lastPrompt >= 0 && !hasTurnEnd) {
    const exit137 = trWin.some((r) => r["type"] === "user" && /Exit code 137/.test(textOf(r)));
    if (exit137) { signals.push("exit-137"); return finish("signal", "medium", "4"); }
  }

  // 5 / 6
  if (sessionEnd?.reason === "prompt_input_exit" || sessionEnd?.reason === "logout") return finish("user_exit", "high", "5");
  if (sessionEnd?.reason === "clear") return finish("cleared", "high", "6");

  if (!sessionEnd && !hasCostState) {
    // 7 killed mid tool: last assistant ends with tool_use without its tool_result, or an open intent
    const lastAsst = lastIndex(trWin, (r) => r["type"] === "assistant");
    let dangling = false;
    if (lastAsst >= 0) {
      const b = blocks(trWin[lastAsst]);
      const lastBlock = b[b.length - 1];
      if (lastBlock?.["type"] === "tool_use") {
        const id = lastBlock["id"];
        dangling = !trWin.slice(lastAsst + 1).some((r) => blocks(r).some((x) => x["type"] === "tool_result" && x["tool_use_id"] === id));
      }
    }
    const openIntent = openRecs.some((r) => r.ev === "intent");
    if (dangling || openIntent) {
      signals.push(dangling ? "dangling-tool_use" : "open-intent");
      return finish("killed_mid_tool", "high", "7");
    }
    // 8 crashed mid request: last conversational record is the user side, no assistant reply
    const lastConv = lastIndex(trWin, (r) => r["type"] === "user" || r["type"] === "assistant");
    const anyAsstAfterUser = lastUser >= 0 && trWin.some((r) => r["type"] === "assistant");
    if ((lastConv >= 0 && trWin[lastConv]["type"] === "user") || (lastUser >= 0 && !anyAsstAfterUser)) {
      signals.push("no-assistant-reply");
      return finish("crashed_mid_request", "medium", "8");
    }
  }

  // 10 normal
  if (hasTurnEnd) {
    const endTurn = trWin.some((r) => r["type"] === "assistant" && (r["message"] as Record<string, unknown> | undefined)?.["stop_reason"] === "end_turn");
    if (tr.length === 0) return finish("normal", "medium", "10");
    if (endTurn) return finish("normal", "high", "10");
  }
  return finish("unknown", "low", "11");
}
