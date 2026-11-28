import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { projectArg } from "./project-param.js";
import { smartRemember, fenceMemory, PROJECT_SLUG_DESCRIPTION } from "agent-recall-core";
import { OVERWRITE } from "./annotations.js";

export function register(server: McpServer): void {
  server.registerTool("remember", {
    title: "Remember",
    annotations: OVERWRITE,
    description: "[MID-SESSION WRITE — single fact/decision; saying it is not saving it] Use when the user asks to remember, store, note, or save a specific decision, fact, or insight.",
    inputSchema: {
      content: z.string().describe("What to remember."),
      context: z.string().optional().describe(
        "Routing hint. Values: 'architecture' or 'decision' → palace/architecture room. " +
        "'blocker' or 'blocked' → palace/blockers room. " +
        "'goal' → palace/goals room. " +
        "'lesson' or 'insight' → awareness. " +
        "'qa' or 'capture' → Q&A log. " +
        "Omit for auto-classification. " +
        "Note: bug/fix/error content previously routed to standalone knowledge/ dir now routes to journal (purity-census-2026-07-05: knowledge/ is write-only, not surfaced by recall or session_start)."
      ),
      project: projectArg().default("auto").describe(PROJECT_SLUG_DESCRIPTION),
    },
  }, async ({ content, context, project }) => {
    const result = await smartRemember({ content, context, project });

    if (!result.success) {
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }], isError: true };
    }

    // Show exactly where the memory was written
    const indicator = result.entry_indicator ? ` [${result.entry_indicator}]` : "";
    const dest = result.file_path ?? result.auto_name;
    const lines: string[] = [];
    if (result.conflict_warning) lines.push(result.conflict_warning);
    lines.push(`Saved → ${dest}${indicator}`);
    if (result.retrieval_hint) lines.push(`Find again: ${result.retrieval_hint}`);
    if (result.consistency_warnings && result.consistency_warnings.length > 0) {
      lines.push(`⚠ Consistency: ${result.consistency_warnings.map(w => w.detail).join("; ")}`);
    }
    // 3.5.4 P0-4a: what the lesson save really did (merged, resurrected,
    // evicted from another project, not indexed, ...). The lines quote STORED
    // lesson titles, so they are fenced like any retrieved memory.
    if (result.lesson_warnings && result.lesson_warnings.length > 0) {
      lines.push(`⚠ Lessons: ${result.lesson_warnings.length} note(s) on this save:`);
      lines.push(fenceMemory(result.lesson_warnings.map((w) => `- ${w}`).join("\n")));
    }

    return { content: [{ type: "text" as const, text: lines.join("\n") }] };
  });
}
