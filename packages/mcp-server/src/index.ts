#!/usr/bin/env node

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { VERSION, getRoot, getLegacyRoot, resolveHostProfile } from "agent-recall-core";
import { buildServer } from "./build-server.js";
import { installLifecycleExitHandlers } from "./lib/lifecycle-exit.js";

// ── v3.4 primary tools (5-tool surface) ──────────────────────────────────

// ── Pre-action proactive matcher (--full) ────────────────────────────────
// ── session_usage_report (--full, local stdio only; never hosted) ────────

// ── AR_EXTRAS quarantine zone — purity-census-2026-07-05 ─────────────────
// These tools are ZOMBIE/low-use (pipeline: 1 organic use in 60d; register_rule: 2;
// digest: 0 MCP calls). Core logic files stay untouched for reversibility.
// Activate with: AR_EXTRAS=1 npx agent-recall-mcp --full

// ── Legacy tools (still importable for SDK/CLI, not registered by default) ──
// DEPRECATED v3.4: use session_start instead
// import { register as registerJournalColdStart } from "./tools/journal-cold-start.js";
// import { register as registerPalaceWalk } from "./tools/palace-walk.js";
// import { register as registerRecallInsight } from "./tools/recall-insight.js";
// DEPRECATED v3.4: use remember instead
// import { register as registerSmartRemember } from "./tools/smart-remember.js";
// import { register as registerJournalCapture } from "./tools/journal-capture.js";
// import { register as registerJournalWrite } from "./tools/journal-write.js";
// import { register as registerKnowledgeWrite } from "./tools/knowledge-write.js";
// import { register as registerPalaceWrite } from "./tools/palace-write.js";
// DEPRECATED v3.4: use recall instead
// import { register as registerSmartRecall } from "./tools/smart-recall.js";
// import { register as registerPalaceSearch } from "./tools/palace-search.js";
// import { register as registerJournalSearch } from "./tools/journal-search.js";
// DEPRECATED v3.4: use session_end instead
// import { register as registerAwarenessUpdate } from "./tools/awareness-update.js";
// import { register as registerContextSynthesize } from "./tools/context-synthesize.js";
// DEPRECATED v3.4: use check instead
// import { register as registerAlignmentCheck } from "./tools/alignment-check.js";
// DEPRECATED v3.4: low utilization, available via SDK
// import { register as registerJournalRead } from "./tools/journal-read.js";
// import { register as registerJournalList } from "./tools/journal-list.js";
// import { register as registerJournalProjects } from "./tools/journal-projects.js";
// import { register as registerJournalState } from "./tools/journal-state.js";
// import { register as registerJournalArchive } from "./tools/journal-archive.js";
// import { register as registerJournalRollup } from "./tools/journal-rollup.js";
// import { register as registerNudge } from "./tools/nudge.js";
// import { register as registerKnowledgeRead } from "./tools/knowledge-read.js";
// import { register as registerPalaceRead } from "./tools/palace-read.js";
// import { register as registerPalaceLint } from "./tools/palace-lint.js";
// DELETED 2026-07-05 (P3b purity — owner checkmarks, all zero organic MCP use):
// import { register as registerProjectBoard } from "./tools/project-board.js";
// import { register as registerProjectStatus } from "./tools/project-status.js";
// import { register as registerBootstrap } from "./tools/bootstrap.js";
// import { register as registerMemoryQuery } from "./tools/memory-query.js";
// import { register as registerSkillWrite } from "./tools/skill-write.js";
// import { register as registerSkillRecall } from "./tools/skill-recall.js";
// import { register as registerSkillList } from "./tools/skill-list.js";
// import { register as registerDashboardExport } from "./tools/dashboard-export.js";
// import { register as registerSessionEndReflect } from "./tools/session-end-reflect.js";
// import { register as registerBrief } from "./tools/brief.js";
// NOTE: bootstrap CLI command STAYS (ar bootstrap); skill logic stays (palace/skills.ts);
//       session_end_reflect logic stays (ar consolidate); project_board logic stays (ar status).


const args = process.argv.slice(2);

if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write(
    `agent-recall-mcp v${VERSION}

AI agent memory — memory that arrives unasked, behavior that compounds over time.

Two-verb model: inhale (session_start) and exhale (session_end).
Everything else fires automatically via hooks or is available on demand with --full.

Usage:
  npx agent-recall-mcp              Start with 5 default tools (session_start, session_end, remember, recall, check)
  npx agent-recall-mcp --full       Start with all active tools (adds check_action, session_usage_report)
  AR_EXTRAS=1 npx agent-recall-mcp --full  Add quarantined extras (pipeline_*, register_rule, digest)
  npx agent-recall-mcp --help       Show this help
  npx agent-recall-mcp --list-tools List available MCP tools (add --full to see full list)

Default tools (5):
  session_start          [ENTRY — call FIRST, before acting] Load project context at session start — owner card, hard rules, state card (mode=cards); mode=full adds insights, warnings
  session_end            [ON SAVE/EXIT — YOU must call this; nothing auto-saves] Save journal, insights, trajectory — compounds memory over time
  remember               [MID-SESSION WRITE — single fact/decision; saying it is not saving it] Write a memory — auto-routes to the right store
  recall                 [RETRIEVE — use freely, any time] Search all memory — keyword/RRF fusion + optional vector (OpenAI key)
  check                  [MID-SESSION — safe any time; for alignment, before risky decisions] Record understanding; anticipates the likely correction before you make it

Full-mode additions (--full):
  check_action           Pre-action safety check (publish/push/deploy warnings)
  session_usage_report   [END OF SESSION — read-only, local only] Token, cache and per-minute rate report for a Claude Code session and its sub-agents, from local transcripts

Quarantined extras (AR_EXTRAS=1 --full only):
  pipeline_open          Open a project narrative phase
  pipeline_close         Close active phase with reflection
  pipeline_list          List all narrative phases
  pipeline_current       Show currently active phase
  pipeline_show          Render full project narrative spine
  register_rule          Save an IF-THEN behavior policy
  digest                 Context cache — store/recall/invalidate pre-computed analysis

Storage: ${getRoot()}
Legacy:  ${getLegacyRoot()}

All data stays local. No cloud, no telemetry.
Community: https://t.me/+ywZwoHrg3AM0NDVi
`
  );
  process.exit(0);
}

// --full: register active tools beyond the 5-tool default surface
// AR_EXTRAS=1: also register quarantined extras (pipeline_*, register_rule, digest)
// Default: 5 core tools only (minimal token overhead per session — Automaticity Law)
const fullMode = args.includes("--full");
const extrasMode = fullMode && process.env.AR_EXTRAS === "1";

if (args.includes("--list-tools")) {
  const coreTools = [
    { name: "session_start", description: "[ENTRY — call FIRST, before acting] Load project context at session start — owner card, hard rules, state card (mode=cards); mode=full adds insights, watch_for warnings" },
    { name: "session_end", description: "[ON SAVE/EXIT — YOU must call this; nothing auto-saves] Save journal, insights, and trajectory — compounds memory over time" },
    { name: "remember", description: "[MID-SESSION WRITE — single fact/decision; saying it is not saving it] Save a memory — auto-routes to the right store" },
    { name: "recall", description: "[RETRIEVE — use freely, any time] Search all memory stores, return ranked results with feedback" },
    { name: "check", description: "[MID-SESSION — safe any time; for alignment, before risky decisions] Record understanding; anticipates the likely correction before you make it" },
  ];
  // P3b purity-census-2026-07-05: only check_action remains in --full (owner-approved deletion of 11 tools).
  // Default 5 / full 7 (core 5 + check_action + session_usage_report) / extras 7+7=14.
  const fullOnlyTools = [
    { name: "check_action", description: "Pre-action safety matcher — warns on publish/push/deploy (--full)" },
    { name: "session_usage_report", description: "[END OF SESSION — read-only, local only] Token, cache and per-minute rate report for a Claude Code session and its sub-agents, from local transcripts (--full)" },
  ];
  // Quarantined extras: registered only when AR_EXTRAS=1 (purity-census-2026-07-05)
  const extrasTools = [
    { name: "pipeline_open", description: "Open a new project narrative phase (AR_EXTRAS=1 --full)" },
    { name: "pipeline_close", description: "Close active phase with reflection fields (AR_EXTRAS=1 --full)" },
    { name: "pipeline_list", description: "List all narrative phases as JSON summaries (AR_EXTRAS=1 --full)" },
    { name: "pipeline_current", description: "Return content of the currently active phase (AR_EXTRAS=1 --full)" },
    { name: "pipeline_show", description: "Render project narrative spine — all phases (AR_EXTRAS=1 --full)" },
    { name: "register_rule", description: "Save an IF-THEN behavior policy (AR_EXTRAS=1 --full)" },
    { name: "digest", description: "Context cache — store/recall/read/invalidate pre-computed analysis (AR_EXTRAS=1 --full)" },
  ];
  let tools = coreTools;
  if (fullMode) tools = [...tools, ...fullOnlyTools];
  if (extrasMode) tools = [...tools, ...extrasTools];
  process.stdout.write(JSON.stringify(tools, null, 2) + "\n");
  process.exit(0);
}

// One builder for both entry points (see build-server.ts). Stdio = one local
// user per process: tier from the host env, ambient capture on.
const server = buildServer({
  tier: resolveHostProfile().tier,
  full: fullMode,
  extras: extrasMode,
  ambientCapture: true,
  localFilesystem: true, // local stdio only: --full also offers session_usage_report (reads the user's own transcripts)
});

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);

  // C-3 (Train C, 2026-08-12 wave) — best-effort freshness on graceful exit.
  // Installed once the transport is connected (nothing to distill before
  // then — no tool calls could have happened yet). See lib/lifecycle-exit.ts.
  installLifecycleExitHandlers();
}

main().catch((err) => {
  process.stderr.write(`Fatal: ${err}\n`);
  process.exit(1);
});
