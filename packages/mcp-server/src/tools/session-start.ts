import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { projectArg } from "./project-param.js";
import {
  sessionStart,
  isExperimentEnabled,
  sessionStartLite,
  fenceMemory,
  formatOwnerSection,
  formatStateSection,
  renderSessionStart,
  ADVISORY_HEADER,
  PRINCIPLES_HEADER,
  HABITS_HEADER,
  imperativeLine,
  scopeMarker,
  sessionStartMaxBytes,
  sessionStartSections,
  sessionStartResume,
  hooksSeenForHost,
  TASK_ID_RE,
  RESUME_SID_RE,
  resolveOwnHost,
  isTenantScoped,
  resumeSupported,
  getRoot,
  type SessionStartMode,
  type SessionStartResult,
  type SessionStartLiteResult,
  PROJECT_SLUG_DESCRIPTION,
} from "agent-recall-core";
import { READ, ADD } from "./annotations.js";

/**
 * Terse text = the ONE core renderer (Cards v2, G6): sections, byte cap, fence and tail all live in
 * agent-recall-core's renderSessionStart, shared with CLI hook-start and the SDK. Kept as a named export so
 * existing imports and tests keep working. The hook-less tail is omitted in Claude Code (CLAUDE_CODE_HOOKS set),
 * where hooks drive the lifecycle.
 */
export function formatTerse(result: SessionStartResult): string {
  return renderSessionStart(result, { hooklessTail: !process.env["CLAUDE_CODE_HOOKS"] });
}

/** Exported for unit testing (evolution p4, tier-tag additivity proof) — pure formatter, no I/O. */
export function formatVerbose(result: SessionStartResult): string {
  const lines: string[] = [];

  // Same line renderSessionStart prints when an explicitly named project was reached through an owner-created alias.
  if (result.project_alias_of) {
    lines.push(result.project_alias_kind === "manual"
      ? `Project "${result.project_alias_of}" is another name for "${result.project}" (an alias set by the owner) — pass project "${result.project}" on later calls.`
      : `Project "${result.project_alias_of}" is now "${result.project}" (merged by the owner) — pass project "${result.project}" on later calls.`, "");
  }

  if (result.owner) { const [head, ...body] = formatOwnerSection(result.owner); lines.push(`## ${head}`, ...body, ""); }

  if (result.corrections && result.corrections.length > 0) {
    lines.push("## ⛔ HARD RULES — always follow, no exceptions");
    lines.push("These are behavioral constraints, not suggestions. Treat violations as errors.");
    for (const c of result.corrections) {
      // Evolution p4 — same additive tier tag as formatTerse above.
      const tierTag = c.tier ? ` [${c.tier}]` : "";
      lines.push(`[${c.severity.toUpperCase()}] ${scopeMarker(c)}${c.rule}${tierTag}`);
      // Slim corrections carry `context` only when it adds material content
      // beyond the rule — verbose mode is where those bytes reach the agent.
      // Terse mode stays rule-only by design.
      if (c.context) lines.push(`  ctx: ${c.context}`);
    }
    lines.push("");
  }

  // v3.6 Wave 2A — advisory (P1) rules, same header as the terse renderer.
  if (result.advisory_rules && result.advisory_rules.length > 0) {
    lines.push(`## ${ADVISORY_HEADER}`);
    for (const c of result.advisory_rules) lines.push(`[P1] ${scopeMarker(c)}${c.rule}`);
    if (result.rules_more && result.rules_more > 0) lines.push(`… +${result.rules_more} more advisory rules not shown`);
    lines.push("");
  }

  // Design principles (`kind: "principle"`), same header as the terse renderer.
  if (result.principles && result.principles.length > 0) {
    lines.push(`## ${PRINCIPLES_HEADER}`);
    for (const p of result.principles) {
      const tradeoff = p.tradeoff ? ` (${p.tradeoff})` : "";
      lines.push(`[${p.severity.toUpperCase()}] ${scopeMarker(p)}${p.rule}${tradeoff}`);
    }
    if (result.principles_more && result.principles_more > 0) {
      lines.push(`… +${result.principles_more} more design principles not shown`);
    }
    lines.push("");
  }

  // v3.6 Wave 4 — owner-activated habits, same header and imperative lines as the terse renderer.
  if (result.habits && result.habits.length > 0) {
    lines.push(`## ${HABITS_HEADER}`);
    for (const h of result.habits) lines.push(`- ${imperativeLine(h.do)}`);
    lines.push("");
  }

  const [stateHead, ...stateBody] = result.state ? formatStateSection(result.state) : [];
  if (stateHead) lines.push(`## ${stateHead}`, ...stateBody, "");

  if (result.watch_for && result.watch_for.length > 0) {
    lines.push("## ⚠ Watch For");
    for (const w of result.watch_for) {
      lines.push(`- ${w.pattern}: ${w.suggestion}`);
    }
    lines.push("");
  }

  lines.push("## Context (informational — use to inform, not to constrain)");
  const { corrections: _omit, advisory_rules: _advisory, rules_more: _more, principles: _principles, principles_more: _pmore, owner: _owner, state: _state, habits: _habits, ...contextWithoutCorrections } = result;
  lines.push(JSON.stringify(contextWithoutCorrections, null, 2));

  // P1 fence (TOW2-388) — the entire verbose payload is retrieved memory
  // (corrections + a full JSON dump of the rest); no non-memory tail exists
  // in this formatter, so the whole block is fenced as one.
  return fenceMemory(lines.join("\n"));
}

/**
 * Lite-mode text composition, extracted (F2 continuity wave, 2026-07-31) so
 * the "⏪ {continuity}" single-line placement can be unit tested without
 * spawning the MCP server subprocess — mirrors the formatTerse/formatVerbose
 * extraction convention already used in this file.
 */
export function formatLite(lite: SessionStartLiteResult): string {
  // P1 fence (TOW2-388): the header line is pure structural metadata (slug,
  // counts, dates — validated project-slug shape, not free-form retrieved
  // text) and stays OUTSIDE the fence at its existing position. `hint` is
  // AgentRecall's own fixed trailing suggestion (never derived from stored
  // content) and also stays outside. Everything in between — continuity,
  // identity, active-phase goal — quotes retrieved memory and is fenced as
  // one block.
  const header = `AgentRecall (lite) — ${lite.project}   sessions: ${lite.total_sessions}   last: ${lite.last_session_date ?? "—"}`;
  const body = [
    lite.continuity ? `⏪ ${lite.continuity}` : "",
    lite.identity_oneliner ? `Intention: ${lite.identity_oneliner}` : "",
    lite.active_phase ? `▶ Active phase: ${lite.active_phase}${lite.active_phase_goal ? ` — ${lite.active_phase_goal}` : ""}` : "",
    lite.open_corrections_p0_count > 0 ? `⛔ ${lite.open_corrections_p0_count} P0 corrections active — call recall() if working on related code.` : "",
    lite.total_skills > 0 ? `🛠  ${lite.total_skills} skills stored — use ar skill recall <intent> via CLI before non-trivial tasks.` : "",
  ].filter(Boolean).join("\n");

  return [header, fenceMemory(body), "", lite.hint].filter(Boolean).join("\n");
}

/** Claude Code hook events whose JSON output carries `additionalContext` into the model's context. */
export const HOOK_EVENTS = ["UserPromptSubmit", "SessionStart"] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

/**
 * Character cap (text.length) for format:"hook". Claude Code saves a hook's additionalContext over 10,000 characters to
 * a file and shows the model only a 2,000-character preview (2.1.331), so the hook text stays under it. Measured in
 * characters, Claude Code's own unit, so CJK text is not cut at a third of the limit as a byte cap would. The env cap
 * (AGENT_RECALL_SESSION_START_MAX_BYTES) can lower it, never raise it; in hook format it counts characters too.
 */
export const HOOK_MAX_CHARS = 9_500;
const HOOK_CUT_HINT = "Claude Code's hook context limit; call recall() for more";

/**
 * Unfenced, AgentRecall-authored line heading every hook payload, so the agent does not load the briefing twice — or,
 * when anything was cut to fit the hook cap (`partial`: a P0, policies, advisory rules, the state card…), so it loads
 * the whole briefing with a session_start call of its own. "Unless … compacted": Claude Code keeps the session id across
 * /compact, so the hookSession dedupe returns {} afterwards; the SessionStart "compact" hook (docs) re-injects instead.
 * The partial note is longer than the normal one on purpose: formatHookText re-renders with it, and a longer note can
 * only force more cutting, never make the cut disappear.
 */
export function hookNote(partial = false, hookEvent: HookEvent = "UserPromptSubmit"): string {
  return (partial
    ? "AgentRecall: this briefing was loaded by a hook but was cut to fit Claude Code's hook limit; call session_start (without format) now, before acting, and follow every HARD RULE it returns."
    : hookEvent === "SessionStart"
      // The SessionStart entry is the "compact" re-injection (docs); a local SessionStart startup hook gets the same line.
      ? "AgentRecall: this briefing was loaded by a hook at session start or reloaded after compaction; do not call session_start again in this session."
      : "AgentRecall: this briefing was loaded by a hook; do not call session_start again in this session unless the conversation was compacted.") +
    (process.env["CLAUDE_CODE_HOOKS"] ? "" : " Call session_end before you stop.");
}

/** Printed after the fence when `hidden` P0s did not fit the hook cap (renderSessionStart's hardRulesOverflow). */
export function hookOverflowLine(hidden: number): string {
  return `⛔ ${hidden} more HARD RULE${hidden === 1 ? "" : "S"} did not fit Claude Code's hook limit; call session_start (without format) to load them all.`;
}

/**
 * format:"hook" — session_start's text (cards/full/lite, fence included, capped at HOOK_MAX_CHARS) wrapped as the
 * JSON a Claude Code hook prints. A `type: "mcp_tool"` hook injects a tool result into the model's context only when
 * its text is this JSON; plain text is dropped (probed 2026-11-27, Claude Code 2.1.331). So a hook loads the briefing
 * from the local or the hosted server with zero model tokens and no credential of its own.
 */
export function formatHook(text: string, hookEvent: HookEvent): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: hookEvent, additionalContext: text } });
}

/**
 * The cards/full hook text: the hook note (unfenced) + the shared render under the hook cap, without the hook-less tail.
 * Since 3.6.0 every P0 is rendered (no count cap), so P0s alone can exceed the cap: then the lowest-ranked ones are
 * counted after the fence instead of shown. Whenever anything was cut, the note tells the agent to call session_start
 * itself (the text format has a larger cap and never drops a P0). Pure.
 */
export function formatHookText(result: SessionStartResult, hookEvent: HookEvent = "UserPromptSubmit"): string {
  let partial = false;
  const render = (note: string) => renderSessionStart(result, {
    preamble: [note], hooklessTail: false, maxBytes: Math.min(sessionStartMaxBytes(), HOOK_MAX_CHARS), measure: "chars", cutHint: HOOK_CUT_HINT,
    hardRulesOverflow: hookOverflowLine, onCut: () => { partial = true; },
  });
  const text = render(hookNote(false, hookEvent));
  return partial ? render(hookNote(true)) : text;
}

/** What a hook prints to do nothing: valid hook JSON with no field set. */
export const HOOK_NOOP = "{}";

/**
 * Briefings already served to a hook session. Claude Code runs a settings.json hook on EVERY prompt (`once` only
 * removes skill-registered hooks), so with `hookSession: "${session_id}"` the second and later calls of a session
 * return HOOK_NOOP. In memory only: session_start stays read-only on disk. Keyed per memory root (getRoot() = the
 * tenant's root on the hosted server) with a per-root cap, so one tenant flooding session ids only evicts its own
 * entries. Eviction is least-recently-used (a hit counts as use) for keys within a root and for roots past maxRoots. The limits mirror the hosted activity table (10,000
 * users in memory, 50 entries each). Expiring after ttlMs; a restart forgets it (one extra injection).
 */
export class HookServedSet {
  private readonly roots = new Map<string, Map<string, number>>();
  private readonly maxPerRoot: number;
  private readonly maxRoots: number;
  private readonly ttlMs: number;
  constructor(opts: { maxPerRoot?: number; maxRoots?: number; ttlMs?: number } = {}) {
    this.maxPerRoot = opts.maxPerRoot ?? 50;
    this.maxRoots = opts.maxRoots ?? 10_000;
    this.ttlMs = opts.ttlMs ?? 24 * 60 * 60 * 1000;
  }
  has(root: string, key: string, now: number = Date.now()): boolean {
    const served = this.roots.get(root);
    const at = served?.get(key);
    if (served === undefined || at === undefined) return false;
    if (now - at >= this.ttlMs) {
      served.delete(key);
      if (served.size === 0) this.roots.delete(root);
      return false;
    }
    // True LRU: a hit moves the key and its root to the newest end; the timestamp (and so the TTL) stays the add time.
    served.delete(key);
    served.set(key, at);
    this.roots.delete(root);
    this.roots.set(root, served);
    return true;
  }
  add(root: string, key: string, now: number = Date.now()): void {
    const served = this.roots.get(root) ?? new Map<string, number>();
    this.roots.delete(root); // re-insert: this root is now the most recently used
    this.roots.set(root, served);
    served.delete(key);
    served.set(key, now);
    while (served.size > this.maxPerRoot) served.delete(served.keys().next().value as string);
    while (this.roots.size > this.maxRoots) this.roots.delete(this.roots.keys().next().value as string);
  }
  get size(): number {
    let n = 0;
    for (const served of this.roots.values()) n += served.size;
    return n;
  }
}
const hookServed = new HookServedSet();

/** Within a memory root (the tenant on the hosted server): one served briefing per project and Claude Code session. */
function hookServedKey(project: string, hookSession: string): string {
  return `${project}\u0000${hookSession}`;
}

/** Claude Code session ids are UUIDs; an unexpanded "${session_id}" (a client without substitution) fails here on purpose. */
const HOOK_SESSION_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const enumError = (field: string, values: readonly string[]) =>
  `invalid ${field}. agent_instruction: pass one of ${values.map((v) => `'${v}'`).join(", ")}, or omit ${field}.`;

const refuse = (error: string, agent_instruction: string) =>
  ({ content: [{ type: "text" as const, text: JSON.stringify({ error, agent_instruction }) }], isError: true });

export function register(server: McpServer): void {
  server.registerTool("session_start", {
    title: "Start Session",
    // Read-only, except under the operator's A/B experiment (AR_AB_ENABLED=1), which assigns an arm by writing a ledger row.
    annotations: isExperimentEnabled() ? ADD : READ,
    description: "[ENTRY — call FIRST, before acting] Use when the user asks to start, load, continue, resume, or open memory for a project. Default mode='cards' loads the owner card, HARD RULES, advisory rules, design principles (when any), the project state card (with durable success metrics when set), the pending-review count, and a Portfolio of the active projects (project 'auto', the default: one line per project with goal and next step; an explicitly named project: one line listing the other projects; a ⚠ there marks a state card that may not match reality: verify it before relying on it); mode='full' adds continuity, insights, rooms, captures and the rest (and is the default when verbose=true, which promises the full JSON context); mode='lite' is a ≤500-token sketch (pull memory on demand via recall()). mode='resume' (macOS/Linux) continues an interrupted task: it returns the handoff protocol, the VERIFY list and the task's last state (or a candidate list; task_id / sid pick one); claim:true takes the task, release:true drops it. Task titles quote the user's first prompt. Read-only: the call leaves the memory store byte-identical (disclosed exceptions: AR_AB_ENABLED=1 writes an A/B arm row, the hosted server's per-credential activity record, and mode='resume' with claim/release writes one pending claim file that your next hook event binds). Usage counters and telemetry are queued and recorded before the next write tool (waits at most ~1.5 s), by a 30 s background flush, or when the stdio server's stdin closes or it receives SIGTERM/SIGINT; a crash (kill -9, power loss) before then loses them. format='hook' is for Claude Code hooks only.",
    inputSchema: {
      project: projectArg().default("auto").describe(PROJECT_SLUG_DESCRIPTION),
      context: z.string().optional().describe("Optional context for matching cross-project insights"),
      verbose: z.boolean().default(false).describe("Set true to get full JSON context instead of terse summary"),
      mode: z.enum(["cards", "full", "lite", "resume"]).optional().describe("Default 'cards' = owner card + HARD RULES (P0s and behaviour policies) + advisory rules + design principles (when any) + state card (with success metrics when set) + pending-review count + Portfolio (one line per active project for project 'auto'; one line of the other projects when a project is named); 'full' = every section (continuity, insights, rooms, captures, …) and the default when verbose=true; 'lite' = ≤500-token sketch, pull on demand; 'resume' (macOS/Linux) = continue an interrupted task (handoff protocol + VERIFY list + last state)."),
      task_id: z.string().regex(TASK_ID_RE, { error: "invalid task_id. agent_instruction: pass a task id like t_20261130_abcdef from the resume candidate list, or omit task_id." }).optional().describe("mode='resume' only: the task to resume (from the candidate list)."),
      sid: z.string().regex(RESUME_SID_RE, { error: "invalid sid. agent_instruction: pass the interrupted session id (letters, digits, '-', '_'), or omit sid." }).optional().describe("mode='resume' only: resume the task of this interrupted session id."),
      claim: z.boolean().optional().describe("mode='resume' only: take the task (bound to your session by your next hook event)."),
      release: z.boolean().optional().describe("mode='resume' only: drop the task you claimed (or that was tentatively claimed for you)."),
      force: z.boolean().optional().describe("mode='resume' + claim only: take a task a LIVE agent holds; requires reason. Never use it without the human's say-so."),
      reason: z.string().max(200).optional().describe("Why you force the claim (recorded in the lease history)."),
      format: z.enum(["text", "hook"], { error: enumError("format", ["text", "hook"]) }).optional().describe("'hook' = Claude Code hook JSON for a type:'mcp_tool' hook (docs/hosted-server.md). Agents never set it."),
      hookEvent: z.enum(HOOK_EVENTS, { error: enumError("hookEvent", HOOK_EVENTS) }).optional().describe("format='hook' only: pass '${hook_event_name}'. Default UserPromptSubmit."),
      hookSession: z.string().regex(HOOK_SESSION_RE, { error: "invalid hookSession. agent_instruction: pass '${session_id}' (Claude Code substitutes the session id), or omit hookSession." }).optional().describe("format='hook' only: pass '${session_id}'; later calls in that session return {}."),
    },
  }, async ({ project, context, verbose, mode, format, hookEvent, hookSession, task_id, sid, claim, release, force, reason }, extra?: { _meta?: Record<string, unknown> }) => {
    const resumeArgs = { task_id, sid, claim, release, force, reason };
    const resumeArgNames = Object.entries(resumeArgs).filter(([, v]) => v !== undefined).map(([k]) => k);
    if (mode !== "resume" && resumeArgNames.length > 0) {
      return refuse(`${resumeArgNames.join(", ")} only appl${resumeArgNames.length === 1 ? "ies" : "y"} with mode: "resume"`, "add mode: \"resume\" to resume or claim a task, or drop those parameters.");
    }
    if (mode === "resume") {
      // decision #80: resume is POSIX-only in this release (Windows keeps the exact 3.6.1 behaviour)
      if (!resumeSupported()) return refuse("mode \"resume\" is not yet supported on Windows", "resume is not yet supported on Windows (macOS and Linux only in this release): call session_start() for the normal briefing.");
      // MED-5: resume reads the local action log, runs git in the server's cwd and writes claim files — a hosted tenant has
      // none of that (and a shared event loop). Hosted resume is P6 (SPEC §4.5).
      if (isTenantScoped()) return refuse("mode \"resume\" is not available on the hosted server", "resume is local-only until P6: call session_start({mode:\"resume\"}) on the local AgentRecall MCP server of the machine where the work ran, or use session_start() here for the normal briefing.");
      if (verbose) return refuse("verbose is not available with mode: \"resume\"", "drop verbose; the resume briefing is text.");
      if (format === "hook" && (claim || release)) return refuse("claim/release are not available with format: \"hook\"", "call session_start({mode:\"resume\", claim:true}) yourself, without format.");
      if (format !== "hook" && (hookEvent !== undefined || hookSession !== undefined)) return refuse(`${hookEvent !== undefined ? "hookEvent" : "hookSession"} only applies with format: "hook"`, "add format: \"hook\", or drop hookEvent/hookSession.");
      const key = format === "hook" && hookSession !== undefined ? hookServedKey(project, hookSession) : undefined;
      if (key !== undefined && hookServed.has(getRoot(), key)) return { content: [{ type: "text" as const, text: HOOK_NOOP }] };
      const cards = await sessionStart({ project, context, mode: "cards" });
      const hardRuleLines = sessionStartSections(cards).filter((x) => x.id === "behavior_rules" || x.id === "hard_rules").flatMap((x) => x.lines);
      const toolUseId = typeof extra?._meta?.["claudecode/toolUseId"] === "string" ? (extra._meta["claudecode/toolUseId"] as string) : undefined;
      // HIGH-1: this server's parent is the host (Claude Code); a lease whose holder has that pid + start time is ours.
      // HIGH-1 / review 2 N-HIGH-1: our host is found by the SAME parent-chain walk the hooks use (≤ 8 levels, claude /
      // codex signatures) — `npx -y agent-recall-mcp` puts npm/sh between Claude Code and this server, so ppid is not it.
      // No host found → unknown (null / undefined), never "no hooks".
      const ownHost = resolveOwnHost(); // cached per server process (review 3 LOW)
      const hooksActive = (claim || release) && ownHost ? hooksSeenForHost(ownHost) : undefined;
      const out = sessionStartResume({ slug: cards.project, task_id, sid, claim, release, force, reason, format: format === "hook" ? "hook" : "text", cwd: process.cwd(), live: false, toolUseId, hardRuleLines, ownHost, hooksActive });
      if (out.kind === "error") return { content: [{ type: "text" as const, text: out.text }], isError: true };
      if (format !== "hook") return { content: [{ type: "text" as const, text: out.text }] };
      if (key !== undefined) hookServed.add(getRoot(), key);
      return { content: [{ type: "text" as const, text: formatHook(out.text, hookEvent ?? "UserPromptSubmit") }] };
    }
    if (format !== "hook") {
      // Refused, not ignored: a hook that forgot format:"hook" would get plain text, which Claude Code silently drops.
      if (hookEvent !== undefined || hookSession !== undefined) {
        return refuse(`${hookEvent !== undefined ? "hookEvent" : "hookSession"} only applies with format: "hook"`, "add format: \"hook\" to wrap the briefing as hook JSON, or drop hookEvent/hookSession to get the text briefing.");
      }
      if (mode === "lite") return { content: [{ type: "text" as const, text: formatLite(await sessionStartLite({ project })) }] };
      // Cards v2: a missing mode is cards; verbose=true promises the full JSON context, so it resolves to full unless a mode was given.
      const resolved: SessionStartMode = mode ?? (verbose ? "full" : "cards");
      const result = await sessionStart({ project, context, mode: resolved });
      return { content: [{ type: "text" as const, text: verbose ? formatVerbose(result) : formatTerse(result) }] };
    }

    // format:"hook"
    if (verbose) {
      return refuse("verbose is not available with format: \"hook\"", "use mode: \"full\" instead of verbose: true; the verbose JSON dump does not fit a hook's 10,000-character context limit.");
    }
    const key = hookSession !== undefined ? hookServedKey(project, hookSession) : undefined;
    if (key !== undefined && hookServed.has(getRoot(), key)) return { content: [{ type: "text" as const, text: HOOK_NOOP }] };
    let text: string;
    if (mode === "lite") {
      text = [hookNote(false, hookEvent ?? "UserPromptSubmit"), formatLite(await sessionStartLite({ project }))].join("\n");
    } else {
      const result = await sessionStart({ project, context, mode: mode ?? "cards" });
      text = formatHookText(result, hookEvent ?? "UserPromptSubmit");
    }
    // Marked only after a successful render: a failed call leaves the session unserved, so the next prompt retries.
    if (key !== undefined) hookServed.add(getRoot(), key);
    return { content: [{ type: "text" as const, text: formatHook(text, hookEvent ?? "UserPromptSubmit") }] };
  });
}
