/**
 * pretool-advisory.ts — the PreToolUse pre-action check (rules / corrections / insights matching a dangerous
 * Bash command), shared by `ar hook-pretool` and the light `ar-hook` entry (fix round 2: no full-CLI handoff).
 * Output: ≤ 6 lines, fenced (P1 fence TOW2-388), or null when nothing matches. Never throws.
 */
import { checkAction } from "./check-action.js";
import { fenceMemory } from "../storage/content-guard.js";

export async function pretoolAdvisory(commandStr: string, project: string = "auto"): Promise<string | null> {
  try {
    const result = await checkAction({ action_description: commandStr.slice(0, 300), project });
    if (!result.warning) return null;
    let lines: string[] = [];
    // Wave 5: an authoritative P0 override (`blocked`) leads with the CONFLICT banner.
    if (result.verdict === "blocked") lines.push(`[AgentRecall] ⛔ CONFLICT — a human correction OVERRIDES this plan. Reconcile first.`);
    lines.push(`[AgentRecall] ⚠️  Pre-action check: ${commandStr.slice(0, 80)}`);
    const topCorrections = [...result.matching_corrections].sort((a, b) => (a.severity === "p0" ? -1 : b.severity === "p0" ? 1 : 0)).slice(0, 2);
    for (const c of topCorrections) lines.push(`  [${c.severity.toUpperCase()}] ${c.rule}`); // whole rule (3.5.4)
    const topRule = result.matching_rules[0];
    if (topRule) lines.push(`  [rule] ${topRule.name}: ${topRule.do.slice(0, 80)}`);
    const topInsight = result.matching_insights[0];
    if (topInsight) lines.push(`  [insight×${topInsight.confirmations}] ${topInsight.title.slice(0, 80)}`);
    lines = lines.slice(0, 6);
    // Stored correction/rule/insight text injected mid-conversation → fenced (the CONFLICT banner rides inside, by design).
    return fenceMemory(lines.join("\n"));
  } catch {
    return null; // best-effort, never blocking
  }
}
