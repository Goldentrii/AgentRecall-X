/**
 * action-entry.ts — light import surface for the per-tool-call hooks (agent-resume SPEC §1.3 latency budget:
 * sync PreToolUse p95 ≤ 120 ms). Pulls in only the action-log modules + their small deps, never the full core.
 * Exposed as the package subpath `agent-recall-core/action`.
 */
export { setRoot, getRoot } from "./types.js";
export { ingestHookEvent } from "./storage/action-ingest.js";
export { readHookStdin } from "./storage/hook-session.js";
export { isDangerousCommand, pretoolTriggers } from "./storage/action-class.js";
export { recordHookFailure } from "./storage/hook-health.js";
export { appendActionRecord, readActionMeta, resumeSupported } from "./storage/action-log.js";
export { SESSION_TOOL_RE } from "./storage/action-hooks.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { getRoot } from "./types.js";
/** agent-resume P2: any pending claim nonce? (cheap; decides whether ar-hook loads the lease module) */
export function hasPendingClaims(): boolean {
  try { return fs.readdirSync(path.join(getRoot(), "claims")).some((f) => f.endsWith(".json")); } catch { return false; }
}
export { runRedoGuard, renderPreToolUseStdout } from "./storage/redo-guard.js";
