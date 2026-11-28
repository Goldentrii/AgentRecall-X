import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { projectArg } from "./project-param.js";
import { pipelineCurrent, fenceMemory } from "agent-recall-core";
import { ADD } from "./annotations.js";

export function register(server: McpServer): void {
  server.registerTool(
    "pipeline_current",
    {
      title: "Get Currently Active Pipeline Phase",
      annotations: ADD,
      description:
        "Return the full content of the currently active project phase, or null if none is open. " +
        "Use to ground an agent in 'where the project is right now' at the start of a session.",
      inputSchema: {
        project: projectArg().default("auto"),
      },
    },
    async ({ project }) => {
      const result = await pipelineCurrent({ project });
      // P1 fence (class-sweep, AR_EXTRAS quarantine zone): the active phase's
      // goal/what_was_hard/how_solved/synthesis fields are stored free text.
      return { content: [{ type: "text" as const, text: fenceMemory(JSON.stringify(result, null, 2)) }] };
    },
  );
}
