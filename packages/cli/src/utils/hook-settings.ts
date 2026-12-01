/**
 * hook-settings.ts — the proposed Claude Code hook registration for AgentRecall (agent-resume fix round 2).
 * PRINT ONLY: `ar hook-settings` never writes settings (a settings change is an owner-gated meta change).
 *  - every command uses the ABSOLUTE node binary (`process.execPath`) — a `#!/usr/bin/env node` version-manager
 *    shim costs 50–300 ms per call;
 *  - PreToolUse + synchronous PostToolUse/PostToolUseFailure only for side-effect tools (read-only MCP tools
 *    excluded); every other PostToolUse/PostToolUseFailure is async (G2's verify check needs side-effect results
 *    written before the next PreToolUse; reads may land late);
 *  - result-bearing events for side-effect tools stay synchronous: Claude Code kills async hooks when `-p` ends
 *    (lane E); PostToolBatch is async (see below).
 */
import * as core from "agent-recall-core";

export interface HookCommand { type: "command"; command: string; async?: true }
export interface HookGroup { matcher?: string; hooks: HookCommand[] }
export interface HookSettings { hooks: Record<string, HookGroup[]> }

const shq = (p: string): string => (/^[\w@%+=:,./-]+$/.test(p) ? p : JSON.stringify(p));

/**
 * Decision #80: resume is macOS/Linux only, so on Windows `ar hook-settings` prints the 3.6.1 hook block (the README's
 * block at 3.6.1, unchanged) with this note on stderr; the resume hooks would only cost a node start per tool call there.
 */
export const WINDOWS_HOOK_NOTE = "Windows: keep the 3.6.1 hook block (resume is macOS/Linux only). This is that block.";
export const HOOK_SETTINGS_361: HookSettings = {
  hooks: {
    SessionStart: [{ hooks: [{ type: "command", command: "ar hook-start" }] }],
    UserPromptSubmit: [{ hooks: [{ type: "command", command: "ar hook-correction" }, { type: "command", command: "ar hook-save" }] }],
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "ar hook-pretool" }] }],
    Stop: [{ hooks: [{ type: "command", command: "ar hook-end" }] }],
  },
};

export function proposedHookSettings(paths: { node: string; cli: string; fast: string }): HookSettings {
  const full = (sub: string): HookCommand => ({ type: "command", command: `${shq(paths.node)} ${shq(paths.cli)} ${sub}` });
  const fast = (sub: string, async = false): HookCommand => ({ type: "command", command: `${shq(paths.node)} ${shq(paths.fast)} ${sub}`, ...(async ? { async: true as const } : {}) });
  const SE = core.sideEffectToolMatcher();
  // agent-resume P2 (MED-6, SPEC §1.3 N3): AgentRecall's session tools bind claim nonces in their PostToolUse, which
  // must be SYNCHRONOUS whatever class the tool table gives them. Each tool hits exactly one PostToolUse group:
  // SESSION (sync) only when SE does not already cover the tool; REST (async) never covers a session tool.
  const SESSION_ALT = core.lifecycleSessionToolSource(); // lane A's allowlist (seam review 1 LOW 8), + AGENT_RECALL_MCP_SERVERS
  const SESSION = `^(?!${SE.slice(1)})${SESSION_ALT}$`;
  const REST = `^(?!${SESSION_ALT}$)${core.nonSideEffectToolMatcher().slice(1)}`;
  return {
    hooks: {
      SessionStart: [{ hooks: [full("hook-start")] }],
      UserPromptSubmit: [{ hooks: [full("hook-ambient")] }],
      PreToolUse: [{ matcher: SE, hooks: [fast("hook-pretool")] }],
      PostToolUse: [{ matcher: SE, hooks: [fast("hook-action")] }, { matcher: REST, hooks: [fast("hook-action", true)] }, { matcher: SESSION, hooks: [fast("hook-action")] }],
      PostToolUseFailure: [{ matcher: SE, hooks: [fast("hook-action")] }, { matcher: REST, hooks: [fast("hook-action", true)] }],
      // async: once per tool batch on top of PostToolUse (~0.1 s each, measured +5.8 s on a 50-call task). Its only
      // unique job is closing the intent of a denied/validation-blocked call; if it is lost at `-p` end that intent
      // reads as "result unknown" → verify on resume (the safe side).
      PostToolBatch: [{ hooks: [fast("hook-action", true)] }],
      StopFailure: [{ hooks: [fast("hook-action")] }],
      PreCompact: [{ hooks: [fast("hook-action", true)] }],
      SubagentStop: [{ hooks: [fast("hook-action", true)] }],
      Stop: [{ hooks: [full("hook-end")] }],
      SessionEnd: [{ hooks: [fast("hook-session-end")] }],
    },
  };
}
