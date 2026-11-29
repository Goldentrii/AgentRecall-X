import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { sessionUsageReport, compactUsage, isTenantScoped, SessionUsageError, SESSION_ID_PATTERN } from "agent-recall-core";
import { READ } from "./annotations.js";

type TextResult = { content: Array<{ type: "text"; text: string }>; isError?: true };

function failure(code: string, message: string, agentInstruction: string): TextResult {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ success: false, error: code, message, agent_instruction: agentInstruction }) }],
    isError: true,
  };
}

export const SESSION_USAGE_REPORT_DESCRIPTION =
  "[END OF SESSION — read-only, local only] Report how many tokens a Claude Code session used: requests, input, cache write, cache read and output tokens per model and per role " +
  "(the main session plus every sub-agent it spawned), the cache hit share, and peak and average requests / tokens per minute. " +
  "Reads only local transcript files; stores nothing and calls no network. " +
  "INPUTS for Claude Code: transcript_dir = the project's transcript folder, ~/.claude/projects/<encoded-cwd>/ (the working directory with path separators and punctuation replaced by '-'), as an absolute path: /home/me/.claude/projects/-home-me-app on Linux/macOS, C:\\Users\\me\\.claude\\projects\\C--Users-me-app on Windows; it must be inside ~/.claude/projects (or AGENT_RECALL_TRANSCRIPT_ROOT); " +
  "session_id = the session UUID, which is the transcript file name without '.jsonl' (e.g. 123e4567-e89b-12d3-a456-426614174000.jsonl in that folder; the newest file is the current session). " +
  "Sub-agent transcripts under <session_id>/subagents/ are counted automatically, and duplicate API responses are counted once. " +
  "Rates are OBSERVED from transcript timestamps (per-minute buckets, window = first to last response), not provider rate-limit counters. " +
  "RETURNS JSON {success, session_id, totals, by_model, by_role_model, cache, rates, files_read, responses_counted, skipped, table, usage}; `format` picks what is included. If skipped.truncated is true the report is PARTIAL (file or depth cap hit): say so. " +
  "To record it in the journal, pass the result's `usage` field unchanged as `usage` to session_end; never edit or invent it. " +
  "On failure returns {success:false, error, message, agent_instruction}: follow agent_instruction. Not available on the hosted server.";

export function register(server: McpServer): void {
  server.registerTool("session_usage_report", {
    title: "Session Usage Report",
    annotations: READ,
    description: SESSION_USAGE_REPORT_DESCRIPTION,
    inputSchema: {
      transcript_dir: z.string().min(1).max(1024).describe("Absolute path of the Claude Code project transcript folder, e.g. /home/me/.claude/projects/-home-me-app (Linux/macOS) or C:\\Users\\me\\.claude\\projects\\C--Users-me-app (Windows). Must be inside ~/.claude/projects."),
      session_id: z.string().regex(SESSION_ID_PATTERN).describe("Session UUID = the transcript file name without .jsonl, e.g. \"123e4567-e89b-12d3-a456-426614174000\"."),
      format: z.enum(["json", "table", "both"]).default("both").describe("\"both\" (default): figures plus a readable text table; \"json\": figures only; \"table\": only the text table and `usage`."),
    },
  }, async ({ transcript_dir, session_id, format }): Promise<TextResult> => {
    // Defence in depth: this tool reads the local disk and is never registered on the hosted server; refuse inside a tenant scope anyway.
    if (isTenantScoped()) {
      return failure("local_only", "session_usage_report reads local transcript files and is not available on the hosted server.", "Run it from the local stdio server (npx agent-recall-mcp --full) or with the CLI: ar usage-report <transcript-dir> <session-id>.");
    }
    try {
      const report = await sessionUsageReport({ transcriptDir: transcript_dir, sessionId: session_id });
      const usage = compactUsage(report);
      let body: Record<string, unknown>;
      if (format === "table") {
        body = { success: true, table: report.table, usage };
      } else if (format === "json") {
        const { table: _table, ...figures } = report;
        body = { ...figures, usage };
      } else {
        body = { ...report, usage };
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(body) }] };
    } catch (err) {
      if (err instanceof SessionUsageError) return failure(err.code, err.message, err.agent_instruction);
      // Diagnosis goes to stderr only: stdout is the MCP protocol channel and the tool result must not carry internals.
      process.stderr.write(`[agent-recall] session_usage_report internal error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
      return failure("internal_error", "Unexpected failure while building the usage report.", "Retry once. If it fails again, run `ar usage-report <transcript-dir> <session-id>` from a terminal and report the error to the user.");
    }
  });
}
