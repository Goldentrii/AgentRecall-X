/**
 * action-hooks.ts — host hook payload → ActionRecord(s) (agent-resume SPEC §1.3).
 *
 * One table keyed by hook_event_name; adding a host event = adding a row. Pure except for the file hash taken
 * for file_write intents/results (pre_sha/post_sha) — that is the whole point of recording at PreToolUse time.
 */
import * as path from "node:path";
import * as os from "node:os";
import { classifyAction, fileSha, inputSha, isLifecycleSessionTool, isSecretPath, privatizeCommandPaths, privatizePath, type ActionClass } from "./action-class.js";
import type { ActionHost, ActionRecordInput } from "./action-log.js";
import { effectKey } from "./effect-key.js";
import { truncateUtf8Bytes } from "./fs-utils.js";

export const READ_RESULT_MAX_BYTES = 120;
/**
 * The session tools whose PostToolUse binds a claim nonce (agent-resume P2, §2.5 H2/N3): lane A's lifecycle allowlist
 * (seam review 1 LOW 8 — a foreign server's session_start never binds AgentRecall's claims). Kept as a `.test()` object.
 */
export const SESSION_TOOL_RE: { test(toolName: string): boolean } = { test: (t: string): boolean => isLifecycleSessionTool(t) };
export const PROMPT_MAX_BYTES = 300;

export interface HookRecordContext {
  host?: ActionHost;
  /** Repository root for path privacy (relative paths inside the repo). */
  repoRoot?: string | null;
  home?: string;
  /** The sid's first cwd — `cwd` is only written when it differs (SPEC §1.1). */
  cwd0?: string | null;
  /** Per-install HMAC key for in_sha (fix round 1 M5). null = key unusable → "no-key"; undefined = pure/test use (plain sha256). */
  hashKey?: Buffer | null;
}

/** in_sha: "skipped-secret-path" for a file tool on a secret path, else HMAC(key, canonical input). */
function shaOf(tool: string | undefined, input: unknown, ctx: HookRecordContext, cwd?: string): string {
  const fp = filePathOf(input, cwd);
  if (fp && isSecretPath(fp, ctx.home)) return "skipped-secret-path";
  if (ctx.hashKey === null) return "no-key"; // the per-install key is unusable: never fall back to a bare hash (N4)
  return inputSha(input, tool, ctx.hashKey ?? undefined);
}

type Payload = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function toolLabel(p: Payload): string {
  const tool = str(p["tool_name"]) ?? "?";
  const srv = str(p["mcp_server"]);
  return srv && !tool.startsWith("mcp__") ? `mcp__${srv}__${tool}` : tool;
}

/** Input summary by class: Bash → command; file tools → path + bytes; never file bodies (SPEC §1.1 `in`). */
export function summarizeToolInput(tool: string, input: unknown, ctx: HookRecordContext = {}): string {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const popts = { repoRoot: ctx.repoRoot ?? null, home: ctx.home ?? os.homedir() };
  if (typeof i["command"] === "string") return privatizeCommandPaths(i["command"] as string, popts);
  const fp = str(i["file_path"]) ?? str(i["notebook_path"]) ?? str(i["path"]);
  if (fp) {
    const body = str(i["content"]) ?? str(i["new_string"]) ?? str(i["new_source"]);
    const edits = Array.isArray(i["edits"]) ? ` edits=${(i["edits"] as unknown[]).length}` : "";
    return `${privatizePath(fp, popts)}${body !== undefined ? ` bytes=${Buffer.byteLength(body, "utf-8")}` : ""}${edits}`;
  }
  if (typeof i["url"] === "string") return `${str(i["method"]) ?? "GET"} ${i["url"]}`;
  if (typeof i["prompt"] === "string" || typeof i["description"] === "string") return `${str(i["subagent_type"]) ?? ""} ${str(i["description"]) ?? ""}`.trim();
  try {
    // MCP / unknown tools: keys + short scalar values only (no long bodies).
    return JSON.stringify(Object.fromEntries(Object.entries(i).slice(0, 12).map(([k, v]) => [k, typeof v === "string" ? v.slice(0, 60) : typeof v === "object" ? "…" : v])));
  } catch { return ""; }
}

function filePathOf(input: unknown, cwd?: string): string | undefined {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const fp = str(i["file_path"]) ?? str(i["notebook_path"]);
  if (!fp) return undefined;
  return path.isAbsolute(fp) ? fp : path.resolve(cwd ?? process.cwd(), fp);
}

/** Result summary: is_error, exit code, stdout/stderr tail. */
export function summarizeToolResponse(resp: unknown, maxChars = 400): string {
  if (resp == null) return "";
  if (typeof resp === "string") return resp.slice(-maxChars);
  if (typeof resp !== "object") return String(resp).slice(0, maxChars);
  const r = resp as Record<string, unknown>;
  const parts: string[] = [];
  if (r["is_error"] === true || r["isError"] === true) parts.push("is_error");
  const code = num(r["exit_code"]) ?? num(r["exitCode"]) ?? num(r["returnCode"]);
  if (code !== undefined) parts.push(`exit=${code}`);
  if (r["interrupted"] === true) parts.push("interrupted");
  // a non-success status (denied, cancelled …) must survive the summary: the redo guard never counts it as a prior
  if (typeof r["status"] === "string" && !/^(completed|complete|ok|success|succeeded|done)$/i.test(r["status"] as string)) parts.push(`status=${(r["status"] as string).slice(0, 24)}`);
  const out = str(r["stdout"]) ?? str(r["output"]) ?? str(r["content"]) ?? str(r["result"]);
  const err = str(r["stderr"]);
  if (out) parts.push(`out:${out.slice(-Math.floor(maxChars * 0.6))}`);
  if (err) parts.push(`err:${err.slice(-Math.floor(maxChars * 0.3))}`);
  if (parts.length === 0) {
    try { return JSON.stringify(r).slice(0, maxChars); } catch { return ""; }
  }
  return parts.join(" ").slice(0, maxChars);
}

/** Background job id from a Bash(run_in_background) response or a BashOutput/KillShell input (UNVERIFIED shapes, P1-17). */
export function backgroundIdOf(v: unknown): string | undefined {
  if (!v || typeof v !== "object") return undefined;
  const r = v as Record<string, unknown>;
  for (const k of ["backgroundTaskId", "background_task_id", "bash_id", "shell_id", "task_id", "bashId", "shellId"]) {
    const s = str(r[k]);
    if (s) return s.slice(0, 80);
  }
  return undefined;
}

const BG_DONE_RE = /\b(completed|killed|failed|exited|finished|terminated)\b/i;

function common(p: Payload, ctx: HookRecordContext): Partial<ActionRecordInput> {
  const rec: Partial<ActionRecordInput> = { host: ctx.host ?? "claude-code" };
  const pid = str(p["prompt_id"]); if (pid) rec.prompt_id = pid;
  const aid = str(p["agent_id"]); if (aid) rec.agent_id = aid;
  const cwd = str(p["cwd"]);
  if (cwd && ctx.cwd0 !== undefined && cwd !== ctx.cwd0) rec.cwd = privatizePath(cwd, { repoRoot: ctx.repoRoot ?? null, home: ctx.home });
  return rec;
}

type Mapper = (p: Payload, ctx: HookRecordContext) => ActionRecordInput[];

/** Stamp the effect key (修订 #26) and, for external_read rows, the verification target. */
function stampEffect(rec: ActionRecordInput, p: Payload, ctx: HookRecordContext): ActionRecordInput {
  const k = effectKey(str(p["tool_name"]) ?? "", p["tool_input"], { cwd: str(p["cwd"]) ?? ctx.cwd0 ?? undefined, key: ctx.hashKey });
  rec.ek = k.ek;
  if (k.g2 === "read" && k.target) rec.tgt = k.target;
  return rec;
}

/** Read-class results (read-only MCP tools have no intent): stamp ek + tgt only when the row is an external_read
 * with a target, so the redo guard can count it as a verification. AgentRecall's lifecycle tools never get one. */
function stampReadTarget(rec: ActionRecordInput, p: Payload, ctx: HookRecordContext): ActionRecordInput {
  const k = effectKey(str(p["tool_name"]) ?? "", p["tool_input"], { cwd: str(p["cwd"]) ?? ctx.cwd0 ?? undefined, key: ctx.hashKey });
  if (k.g2 === "read" && k.target) { rec.ek = k.ek; rec.tgt = k.target; }
  return rec;
}

function toolBase(p: Payload, ctx: HookRecordContext): { rec: Partial<ActionRecordInput>; cls: ActionClass; tool: string; bg?: { cmd_prefix: string }; unsure?: string } {
  const tool = toolLabel(p);
  const c = classifyAction(str(p["tool_name"]) ?? "", p["tool_input"]);
  const rec: Partial<ActionRecordInput> = { ...common(p, ctx), tool, cls: c.cls };
  const id = str(p["tool_use_id"]); if (id) rec.tool_use_id = id;
  return { rec, cls: c.cls, tool, bg: c.bg, unsure: c.unsure };
}

const MAPPERS: Record<string, Mapper> = {
  PreToolUse: (p, ctx) => {
    const b = toolBase(p, ctx);
    if (b.cls === "read" || b.cls === "plan" || b.cls === "lifecycle") return []; // read/lifecycle: result only (decision #8, 修订 #26); plan: mirrored at result
    const rec: ActionRecordInput = { ...b.rec, ev: "intent", in: summarizeToolInput(b.tool, p["tool_input"], ctx), in_sha: shaOf(str(p["tool_name"]), p["tool_input"], ctx, str(p["cwd"])) } as ActionRecordInput;
    if (b.cls === "file_write") { const fp = filePathOf(p["tool_input"], str(p["cwd"])); if (fp) rec.pre_sha = fileSha(fp, ctx.home); }
    if (b.bg) rec.bg = b.bg;
    // round 3d: outside G0 → external, reason recorded. `x.unsure` is an AUDIT field (seam review 1 INFO 12): no code
    // decides on it (the class and the `unsure` effect row already carry the behaviour); it tells a human auditing the
    // action log WHY a line was refused, and it is the first field cut from an oversize line.
    if (b.unsure) rec.x = { ...(rec.x ?? {}), unsure: b.unsure };
    return [stampEffect(rec, p, ctx)];
  },
  PostToolUse: (p, ctx) => {
    const b = toolBase(p, ctx);
    const resp = p["tool_response"];
    if (b.bg) {
      const bgId = backgroundIdOf(resp);
      return [stampEffect({ ...b.rec, ev: "bg_open", bg: { ...b.bg, ...(bgId ? { bg_id: bgId } : {}) }, in_sha: shaOf(str(p["tool_name"]), p["tool_input"], ctx, str(p["cwd"])) } as ActionRecordInput, p, ctx)];
    }
    const tn = str(p["tool_name"]) ?? "";
    // Background closers (lane E, CC 2.1.332): TaskStop (KillShell/KillBash are its aliases) with tool_input.task_id;
    // the removed BashOutput/TaskOutput are kept tolerant for older hosts.
    if (/^(TaskStop|KillShell|KillBash|BashOutput|TaskOutput)$/.test(tn)) {
      const bgId = backgroundIdOf(p["tool_input"]) ?? backgroundIdOf(resp);
      const summary = summarizeToolResponse(resp, READ_RESULT_MAX_BYTES);
      const done = /^(TaskStop|Kill)/.test(tn) || BG_DONE_RE.test(JSON.stringify(resp ?? "").slice(0, 2000));
      return [{ ...b.rec, ev: "result", out: summary, ...(bgId && done ? { x: { closes_bg: bgId } } : {}) } as ActionRecordInput];
    }
    if (b.cls === "read" || b.cls === "lifecycle") return [stampReadTarget({ ...b.rec, ev: "result", out: summarizeToolResponse(resp, READ_RESULT_MAX_BYTES) } as ActionRecordInput, p, ctx)];
    const rec: ActionRecordInput = { ...b.rec, ev: "result", in_sha: shaOf(str(p["tool_name"]), p["tool_input"], ctx, str(p["cwd"])), out: summarizeToolResponse(resp) } as ActionRecordInput;
    if (b.cls === "file_write") { const fp = filePathOf(p["tool_input"], str(p["cwd"])); if (fp) rec.post_sha = fileSha(fp, ctx.home); }
    const d = num(p["duration_ms"]); if (d !== undefined) rec.dur_ms = d;
    return [stampEffect(rec, p, ctx)];
  },
  PostToolUseFailure: (p, ctx) => {
    const b = toolBase(p, ctx);
    const rec: ActionRecordInput = { ...b.rec, ev: "fail", in_sha: shaOf(str(p["tool_name"]), p["tool_input"], ctx, str(p["cwd"])), err: str(p["error"]) ?? "" } as ActionRecordInput;
    if (typeof p["is_interrupt"] === "boolean") rec.is_interrupt = p["is_interrupt"] as boolean;
    const d = num(p["duration_ms"]); if (d !== undefined) rec.dur_ms = d;
    return [stampEffect(rec, p, ctx)];
  },
  PostToolBatch: (p, ctx) => {
    const calls = Array.isArray(p["tool_calls"]) ? (p["tool_calls"] as Payload[]) : [];
    return calls.slice(0, 50).map((c) => {
      const cl = classifyAction(str(c["tool_name"]) ?? "", c["tool_input"]);
      const resp = summarizeToolResponse(c["tool_response"], READ_RESULT_MAX_BYTES);
      const rec: ActionRecordInput = { ...common(p, ctx), ev: "batch", tool: str(c["tool_name"]) ?? "?", cls: cl.cls, in_sha: shaOf(str(c["tool_name"]), c["tool_input"], ctx, str(p["cwd"])) } as ActionRecordInput;
      const id = str(c["tool_use_id"]); if (id) rec.tool_use_id = id;
      if (resp) rec.out = resp;
      return rec;
    });
  },
  UserPromptSubmit: (p, ctx) => {
    const prompt = str(p["prompt"]) ?? "";
    // A background completion arrives as a harness "prompt" (lane E): it closes the bg job, it is NOT a user prompt
    // (must not open a new end-reason window, M1).
    if (prompt.trimStart().startsWith("<task-notification>")) {
      const tag = (t: string): string | undefined => new RegExp(`<${t}>([^<]{1,200})</${t}>`).exec(prompt)?.[1]?.trim();
      const taskId = tag("task-id");
      const rec: ActionRecordInput = { ...common(p, ctx), ev: "result", tool: "task-notification", out: `${tag("status") ?? ""} ${tag("summary") ?? ""}`.trim() } as ActionRecordInput;
      const tuid = tag("tool-use-id"); if (tuid) rec.tool_use_id = tuid;
      if (taskId) rec.x = { closes_bg: taskId.slice(0, 80) };
      return [rec];
    }
    if (/^<(agent-message|local-command-caveat|command-name|system-reminder)/i.test(prompt.trimStart())) return [];
    return [{ ...common(p, ctx), ev: "prompt", in: truncateUtf8Bytes(prompt, PROMPT_MAX_BYTES) } as ActionRecordInput];
  },
  Stop: (p, ctx) => {
    // Stop.background_tasks (lane E) = the still-running background work; a bg job absent from it is closed.
    const bgList = Array.isArray(p["background_tasks"]) ? (p["background_tasks"] as unknown[]) : null;
    const rec: ActionRecordInput = { ...common(p, ctx), ev: "turn_end", out: (str(p["last_assistant_message"]) ?? "").slice(0, 400) } as ActionRecordInput;
    if (bgList) {
      const running = bgList.filter((t) => t && typeof t === "object" && (t as Record<string, unknown>)["status"] !== "completed")
        .map((t) => str((t as Record<string, unknown>)["id"])).filter((s): s is string => Boolean(s)).slice(0, 20);
      rec.x = { bg_tasks: bgList.length, bg_running: running };
    }
    return [rec];
  },
  StopFailure: (p, ctx) => {
    const error = str(p["error"]) ?? "unknown";
    const details = p["error_details"];
    const detailText = typeof details === "string" ? details : details ? JSON.stringify(details) : "";
    const last = str(p["last_assistant_message"]) ?? "";
    return [{ ...common(p, ctx), ev: "api_fail", reason: error.slice(0, 40), err: `${last.slice(0, 200)} ${detailText.slice(0, 180)}`.trim() } as ActionRecordInput];
  },
  PreCompact: (p, ctx) => [{ ...common(p, ctx), ev: "compact", reason: str(p["trigger"]) ?? "" } as ActionRecordInput],
  SubagentStop: (p, ctx) => [{ ...common(p, ctx), ev: "subagent_end", x: { agent_type: str(p["agent_type"]) ?? "" } } as ActionRecordInput],
  SessionEnd: (p, ctx) => [{ ...common(p, ctx), ev: "session_end", reason: str(p["reason"]) ?? "other" } as ActionRecordInput],
  SessionStart: (p, ctx) => [{ ...common(p, ctx), ev: "session_start", reason: str(p["source"]) ?? "startup" } as ActionRecordInput],
};

/** Records for one hook payload (by `hook_event_name`, or `eventOverride`). Unknown events → []. */
export function recordsForHookEvent(payload: Record<string, unknown>, ctx: HookRecordContext = {}, eventOverride?: string): ActionRecordInput[] {
  const ev = eventOverride ?? str(payload["hook_event_name"]) ?? "";
  const m = MAPPERS[ev];
  if (!m) return [];
  try { return m(payload, ctx); } catch { return []; }
}

export const SUPPORTED_HOOK_EVENTS: readonly string[] = Object.keys(MAPPERS);
