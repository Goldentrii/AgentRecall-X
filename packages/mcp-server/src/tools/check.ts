import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { projectArg } from "./project-param.js";
import { check, fenceMemory, agentCorrectionsStaged, PROJECT_SLUG_DESCRIPTION } from "agent-recall-core";
import { ADD } from "./annotations.js";

export function register(server: McpServer): void {
  server.registerTool("check", {
    title: "Check Understanding",
    annotations: ADD,
    description: "[MID-SESSION — safe any time; for alignment, before risky decisions] Use when the user asks to validate understanding, verify alignment, or check if their interpretation matches the human's intent. Also call BEFORE a high-risk action — publish, deploy, delete, credential exposure, external send/message, or any other irreversible write — passing `action_description` (one sentence, what you're about to do). Returns matching corrections/rules/insights plus a `verdict`: `blocked` means an authoritative correction OVERRIDES the plan — read it before proceeding. To RECORD a durable human correction, pass `human_correction` as the STRUCTURED object {rule, why, applies_when} — a plain string is only STAGED for later review, never activated. Add `scope: \"user\"` to the object when the rule should apply to every project of this memory, not only the current one." + (agentCorrectionsStaged()
      ? " ON THIS SERVER agents can only PROPOSE corrections: every human_correction, including the structured form and pending_id, is staged for the owner's confirmation. You cannot activate, promote or confirm one; tell the user it is waiting for the owner."
      : ""),
    inputSchema: {
      goal: z.string().optional().describe("The goal or decision question you're checking alignment on. Required for alignment checks; optional when recording a pure decision trail (prior/posterior/evidence)."),
      understanding: z.string().optional().describe("Alias for goal — use when saying 'check my understanding: X'. Provide either goal or understanding."),
      confidence: z.enum(["high", "medium", "low"]).default("medium").describe("How confident you are. Defaults to medium."),
      assumptions: z.array(z.string()).optional().describe("Key assumptions you're making."),
      human_correction: z.union([
        z.string().describe("LEGACY string form — STAGED to the pending-review store, NOT activated. Prefer the object form."),
        z.object({
          rule: z.string().optional().describe("ONE imperative, self-contained sentence stating the durable behavior (e.g. \"Never publish without explicit owner approval\"). Questions/status statements are rejected."),
          why: z.string().optional().describe("Concrete evidence behind the rule — what happened or what the human said. Required for activation."),
          applies_when: z.array(z.string()).optional().describe("1-5 REAL context keywords (topics/domains, e.g. [\"git\",\"deploy\"]) — sentence fragments are rejected."),
          pending_id: z.string().optional().describe("Id of a staged pending correction (from session_start's pending_corrections or a prior check result) — resolves it: promoted with a valid {rule,why,applies_when}, or discarded with resolution:'reject'."),
          resolution: z.enum(["promote", "reject"]).optional().describe("With pending_id: 'promote' (default; requires valid rule/why/applies_when) or 'reject' (discards the staged item; `why` doubles as the reject reason)."),
          scope: z.enum(["user", "project"]).optional().describe("'project' (default): the rule applies to this project only. 'user': a rule for EVERY project of this memory (e.g. a personal preference that holds everywhere); pending_id then refers to a staged user rule."),
          kind: z.enum(["correction", "principle"]).optional().describe("'correction' (default): hard behavioral rule or ban (e.g. 'Never push without approval'). 'principle': durable trade-off guide (never a ban; forced to P1). Do not use 'principle' for hard bans."),
          tradeoff: z.string().max(400).optional().describe("Optional decision trade-off for principles (e.g. \"prefer mechanical checks over prose rules when enforcing invariants\")."),
        }).describe("STRUCTURED correction — the ONLY form that reaches the active corrections ledger. Incomplete input is rejected with an agent_instruction explaining the fix."),
      ]).optional().describe("After human responds: what they actually wanted. Pass the OBJECT form {rule, why, applies_when} to activate a durable correction; a plain string is only staged for review."),
      delta: z.string().optional().describe("The gap between your understanding and reality (or 'none')."),
      project: projectArg().default("auto").describe(PROJECT_SLUG_DESCRIPTION),
      prior: z.number().min(0).max(1).optional().describe("Initial probability estimate (0-1). Start of Bayesian decision trail."),
      evidence: z.array(z.object({
        factor: z.string().describe("What was observed"),
        direction: z.enum(["supports", "weakens"]).describe("Does this support or weaken the hypothesis?"),
        weight: z.number().min(0).max(1).optional().describe("How much it shifts (0-1, default 0.1)"),
      })).optional().describe("Evidence collected since prior. Each entry shifts probability."),
      posterior: z.number().min(0).max(1).optional().describe("Updated probability after considering evidence (0-1)."),
      outcome: z.string().optional().describe("Final decision result: 'confirmed', 'rejected', 'partial', or free text. Triggers decision trail persistence."),
      decision_id: z.string().optional().describe("Link multiple check calls to the same decision. Auto-generated if not provided."),
      action_description: z.string().max(500).optional().describe("What you're about to DO, one sentence — pass this before publish/deploy/delete/credential/external-send/irreversible-write actions. Returns matching corrections/rules/insights on the result's `action_check` field, with `verdict: \"blocked\"` when an authoritative correction overrides the plan."),
    },
  }, async ({ goal, understanding, confidence, assumptions, human_correction, delta, project, prior, evidence, posterior, outcome, decision_id, action_description }) => {
    const effectiveGoal = goal || understanding;
    if (!effectiveGoal && !prior) {
      return { content: [{ type: "text" as const, text: JSON.stringify({ error: "Provide either goal/understanding (for alignment check) or prior+posterior+evidence (for decision trail)" }) }], isError: true };
    }
    try {
      const result = await check({ goal: effectiveGoal!, confidence, assumptions, human_correction, delta, project, prior, evidence, posterior, outcome, decision_id, action_description });
      // P1 fence (TOW2-388): named fix — `check` is one of the 5 always-on
      // default MCP tools. Its result (watch_for, similar_past_deltas,
      // prediction, and — when action_description is passed —
      // action_check.matching_rules/corrections/insights) is retrieved
      // memory content, same shape check_action already fences. No separate
      // AR-authored hint text exists in this tool's output, so the whole
      // JSON blob is fenced as one block (same rationale as smart-recall.ts).
      return { content: [{ type: "text" as const, text: fenceMemory(JSON.stringify(result)) }] };
    } catch (err) {
      return {
        content: [{ type: "text" as const, text: `Check failed: ${err instanceof Error ? err.message : String(err)}` }],
        isError: true,
      };
    }
  });
}
