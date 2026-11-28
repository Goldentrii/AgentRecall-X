import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { projectArg } from "./project-param.js";
import { smartRecall, fenceMemory, PROJECT_SLUG_DESCRIPTION, type SmartRecallResultItem } from "agent-recall-core";
import { READ } from "./annotations.js";

/** Truncate to n chars with ellipsis */
function trunc(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + "…";
}

function formatResults(items: SmartRecallResultItem[]): string {
  const lines: string[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const conf = (item.confidence ?? "low").toUpperCase().slice(0, 3);
    const date = item.date ? `  (${item.date})` : "";
    const room = item.room ? `/${item.room}` : "";
    lines.push(`[${i + 1}][${item.source}${room}][${conf}] ${trunc(item.title, 60)} — ${trunc(item.excerpt, 80)}${date}`);
    // fix4 S2 (2026-09-11): the 1-hop graph signal is metadata on its parent
    // result now (formerly synthetic "↳ linked:" result ROWS burning slots) —
    // rendered as a sub-line so the signal stays agent-visible on this
    // text surface too.
    if (item.alsoLinked && item.alsoLinked.length > 0) {
      lines.push(`    ↳ linked rooms: ${item.alsoLinked.join(", ")}`);
    }
  }
  return lines.join("\n");
}

export function register(server: McpServer): void {
  server.registerTool("recall", {
    title: "Recall",
    annotations: READ,
    description: "[RETRIEVE — use freely, any time] Use when the user asks to recall, search, find, or look up previous memory, context, or decisions. Read-only: the call leaves the memory store byte-identical (disclosed exceptions: the hosted server's per-credential activity record). Usage counters and any feedback ratings are queued and recorded after the call: before the next write tool (waits at most ~1.5 s), by a 30 s background flush, or when the stdio server's stdin closes or it receives SIGTERM/SIGINT. A crash (kill -9, power loss) before then loses them.",
    inputSchema: {
      query: z.string().describe("What to search for."),
      project: projectArg().default("auto").describe(PROJECT_SLUG_DESCRIPTION),
      limit: z.number().int().default(10).describe("Max results after RRF merge."),
      feedback: z.array(z.object({
        id: z.string().optional().describe("Result ID from previous recall (preferred)."),
        title: z.string().optional().describe("Result title (fallback if no ID)."),
        useful: z.boolean().describe("Was this result useful? true=boost, false=penalize in future recalls."),
      })).optional().describe(
        "Rate previous recall results to improve future ranking. " +
        "Applied AFTER this call (queued; flushed before the next write tool, by the 30 s background flush, or on stdin close or SIGTERM/SIGINT): it never changes this call's results, and a crash (kill -9, power loss) before the next flush loses it. " +
        "Pass {id, useful:true} for each result you actually used; {id, useful:false} for noise."
      ),
      since: z.string().optional().describe('ISO date ("2026-05-01") or relative duration ("7d"). Filters journal results.'),
    },
  }, async ({ query, project, limit, feedback, since }) => {
    try {
      const result = await smartRecall({ query, project, limit, feedback, since });

      if (result.results.length === 0) {
        return { content: [{ type: "text" as const, text: `No results for "${query}". Sources searched: ${result.sources_queried.join(", ")}` }] };
      }

      // P1 fence (TOW2-388): the retrieved results + verbatim drill-down are
      // stored/retrieved memory content — fence as ONE block. The trailing
      // feedback-rating footer below is AgentRecall's own tool-usage
      // guidance (not retrieved data) and stays outside the fence.
      const memoryLines: string[] = [formatResults(result.results)];

      // Bridge (Wave 4): low-confidence top hits drilled into the lossless archive.
      if (result.bridged && result.bridged.length > 0) {
        memoryLines.push("");
        memoryLines.push("— Verbatim source (low-confidence drill-down):");
        for (const b of result.bridged) {
          memoryLines.push(`  [${b.source}] ${trunc(b.verbatim.replace(/\n/g, " "), 300)}`);
        }
      }

      // Feedback IDs — INSIDE the fence (fix4 review M1, 2026-09-11):
      // correction ids embed up to 30 chars of rule-derived text
      // (`${date}-${slugified-rule}`, check.ts), so since the corrections
      // tier joined this surface the id list is memory-DERIVED bytes and
      // must ride inside fenceMemory() like every other memory-derived
      // field (TOW2-388 invariant). Pre-fix4 every id here was a
      // content-free base36 stableId() hash, so outside-the-fence was safe
      // by accident, not by design.
      memoryLines.push("");
      const idList = result.results.map((r, i) => `${i + 1}=${r.id}`).join("  ");
      memoryLines.push(`IDs: ${idList}`);

      const lines: string[] = [fenceMemory(memoryLines.join("\n"))];

      // Feedback nudge — AgentRecall-authored guidance only (no memory-derived
      // bytes): stays outside the fence; the id placeholder points at the
      // fenced ID list above instead of echoing a real id out here.
      lines.push("");
      lines.push("— Rate these results on next recall() to improve future ranking:");
      lines.push("  Use the IDs listed above (inside the memory block).");
      lines.push("  Example: recall(query='...', feedback=[{id:'<id-from-list-above>', useful:true}])");

      return { content: [{ type: "text" as const, text: lines.join("\n") }] };
    } catch (err) {
      return {
        content: [{ type: "text" as const, text: `Recall failed: ${err instanceof Error ? err.message : String(err)}` }],
        isError: true,
      };
    }
  });
}
