/**
 * memory-protocol.ts — the SINGLE self-describing protocol generator (Wave 2,
 * Decision #5). Writes a `MEMORY-PROTOCOL.md` into a project's folder so a cold
 * agent (Cursor / Codex / OpenCode, no MCP) can read and write the memory tree
 * by convention alone — substrate-independent, local-first.
 *
 * Non-goal lock (see plan §6): there is NO live/synchronous sidecar storage
 * agent. Retrieval is a function (smartRecall / check); consolidation is the
 * async dreaming agent. Do NOT reintroduce a spawned per-recall agent.
 *
 * This is the ONLY protocol-doc generator. Do not also build `protocol-doc.ts`.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { projectSubPath } from "./paths.js";
import { ensureDir } from "./fs-utils.js";

const PROTOCOL_FILENAME = "MEMORY-PROTOCOL.md";

// F2 fix (independent review, 2026-07-20): was sanitizeProject() only, with
// NO existing-dir reuse — a differently-cased `project` would write
// MEMORY-PROTOCOL.md into a NEW sibling directory instead of the project's
// existing one. Now routes through paths.ts's projectSubPath.
function projectRoot(project: string): string {
  return projectSubPath(project);
}

const PROTOCOL_BODY = `# AgentRecall — Memory Protocol

> Self-describing, substrate-independent memory layout. A cold agent (no MCP)
> can read and write this folder by convention alone. Local-first; an optional
> local git commit substrate may sit on top, but **no remote push** is wired
> until the privacy split is proven.

## Two-tier memory with a bridge

\`\`\`
journal/archive/raw/      ← MECHANICAL ARCHIVE (complete, never lost; secrets scrubbed)
                            appended on EVERY session end, zero judgment.
awareness / palace skills ← QUALITY COMPRESSION (lossy, reasoned)
                            distilled by the async dreaming loop, NOT in the Stop turn.
\`\`\`

When the compressed tier is **not confident**, retrieval drills DOWN into the
lossless archive instead of answering thinly (the bridge).

## Folder layout

- \`journal/\` — curated session stream (capped excerpts; the working narrative).
- \`journal/archive/raw/<date>--<sessionId>.md\` — session dumps: the transcript
  head+tail, verbatim EXCEPT secrets (API keys, tokens, passwords), which are
  replaced by \`[REDACTED…]\` placeholders before the file is written. Each file
  has small frontmatter (\`project, sessionId, savedAt, source, secretsRedacted\`).
  **Never** synced to any remote. Older dumps: \`ar hygiene --scrub-raw\`.
- \`journal/archive/raw/.consumed.json\` — \`{ lastConsumedOffset, lastConsumedAt }\`.
  The dreaming loop advances this marker as it distills raw segments upward.
- \`journal/archive/index.md\` — one append-only line per dump.
- \`palace/\` — rooms (project knowledge), skills (procedural memory), pipeline,
  awareness (behavioral layer — PERSONAL, sync-excluded by default).
- \`corrections/\` — human corrections (PERSONAL, never synced).

## Consume seam (async dreaming)

Raw dumps are queued for compression, never compressed inside the Stop turn:

\`\`\`
../../.consolidation-queue/<date>.jsonl   ← one JSON job per line, relative
                                            to this file (../.. = the store
                                            root, two levels up from
                                            projects/<slug>/)
\`\`\`

A job looks like \`{ "project", "sessionId", "reason", "at", "done"? }\`.
Drain the queue out-of-band (e.g. \`ar consolidate-async\`): run consolidation
per job, mark each line \`done:true\`. One bad job must never block the rest.

## Cold-agent read/write rules

1. To **read**: prefer the curated \`journal/\` + \`palace/\`. If a hit is
   low-confidence, open the matching \`journal/archive/raw/\` file verbatim.
2. To **write a session**: remove secrets first (e.g. pipe it through \`ar scrub\`),
   then append the file under \`journal/archive/raw/\` keyed on the session UUID
   (idempotent), then enqueue a consolidation job.
3. **Never** sync \`awareness\`, \`corrections\`, \`personal/\`, or \`_global\` palace
   to any remote without an explicit \`sync_personal=true\` opt-in.
`;

/**
 * Write the project's MEMORY-PROTOCOL.md if it is absent (write-once).
 * Best-effort: never throws — returns the path (written or pre-existing) or
 * an empty string on failure.
 */
export function writeMemoryProtocol(project: string): string {
  try {
    const dir = projectRoot(project);
    const dest = path.join(dir, PROTOCOL_FILENAME);
    if (fs.existsSync(dest)) return dest; // write-once
    ensureDir(dir);
    fs.writeFileSync(dest, PROTOCOL_BODY, "utf-8");
    return dest;
  } catch {
    return "";
  }
}
