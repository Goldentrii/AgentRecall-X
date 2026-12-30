// packages/mcp-server/test/fence-manifest.mjs
//
// P1 fence-completeness harness (TOW2-388) — the CANONICAL classification
// of every surface across all four channels this ticket must cover:
//   mcp_tool, mcp_resource, cli_subcommand (+ cli_subaction), sdk_export.
//
// This is the ONE place a human declares "fenced" or "allowlisted: reason"
// for a surface. fence-completeness.test.mjs enforces, mechanically, that:
//   (a) every LIVE-DISCOVERED surface in each channel has an entry here
//       (a NEW surface with no entry fails the build — this is the whole
//       point: completeness is asserted, not hoped for);
//   (b) every entry marked "fenced" is BACKED by an actual fenceMemory()
//       call (or a self-verified trusted wrapper) somewhere in its source;
//   (c) every entry marked "allowlisted" carries a non-empty, substantive
//       reason (no silent "N" with no explanation).
//
// Adding a new tool/resource/CLI-command/SDK-method with no entry here is
// a RED build, by design — see fence-completeness.test.mjs's fixture tests
// for proof this actually fires.

const MIN_REASON_LENGTH = 20; // "no reason" / "TODO" / etc. must not pass as a real reason

export const REPO_ROOT_MARKERS = { MIN_REASON_LENGTH };

/** @typedef {{channel: string, id: string, status: "fenced"|"allowlisted", reason?: string, file?: string, delegateFile?: string, wrapper?: string}} ManifestEntry */

/** @type {ManifestEntry[]} */
export const MANIFEST = [
  // ── MCP tools ──────────────────────────────────────────────────────────
  // Discovered surface = live `listTools()` union across default / --full /
  // --full+AR_EXTRAS=1 (see fence-discovery.mjs's discoverMcpSurface).
  { channel: "mcp_tool", id: "session_start", status: "fenced", file: "packages/mcp-server/src/tools/session-start.ts" },
  { channel: "mcp_tool", id: "session_end", status: "allowlisted", reason: "card/quality-warnings echo THIS session's own just-submitted summary/insights (same-turn trust); merge-suggestions are single-token keyword matches with no coherent injection payload possible. writeHandoff() it may trigger is independently fenced in core/helpers/handoff.ts. 3.5.4 P0-4a: the card's lesson notes quote STORED lesson titles (merge targets, resurrected archive entries, lessons evicted from other projects) and are wrapped in fenceMemory() in core/tools-logic/session-end.ts; the JSON payload carries no titles." },
  { channel: "mcp_tool", id: "remember", status: "allowlisted", reason: "write confirmation only — destination file path and a retrieval hint derived from THIS call's own submitted content, no retrieved stored content is returned. 3.5.4 P0-4a: lesson-route notes quote STORED lesson titles (merge targets, resurrected archive entries, lessons evicted from other projects) and are wrapped in fenceMemory() in this tool's source." },
  { channel: "mcp_tool", id: "recall", status: "fenced", file: "packages/mcp-server/src/tools/recall.ts" },
  { channel: "mcp_tool", id: "check", status: "fenced", file: "packages/mcp-server/src/tools/check.ts" },
  { channel: "mcp_tool", id: "check_action", status: "fenced", file: "packages/mcp-server/src/tools/check-action.ts" },
  { channel: "mcp_tool", id: "session_usage_report", status: "allowlisted", reason: "output is token counts, rates and sanitized model names (charset-restricted, 80-char cap) computed from the caller's own local Claude Code transcripts; no stored memory content is read back or returned. Local-only: never registered on the hosted server." },
  { channel: "mcp_tool", id: "pipeline_open", status: "fenced", file: "packages/mcp-server/src/tools/pipeline-open.ts" },
  { channel: "mcp_tool", id: "pipeline_close", status: "allowlisted", reason: "echoes back THIS call's own just-submitted what_was_hard/how_solved/synthesis fields (same-turn trust) — no readback of a prior phase's stored text, unlike pipeline_open's closed_previous." },
  { channel: "mcp_tool", id: "pipeline_list", status: "fenced", file: "packages/mcp-server/src/tools/pipeline-list.ts" },
  { channel: "mcp_tool", id: "pipeline_current", status: "fenced", file: "packages/mcp-server/src/tools/pipeline-current.ts" },
  { channel: "mcp_tool", id: "pipeline_show", status: "fenced", file: "packages/mcp-server/src/tools/pipeline-show.ts" },
  { channel: "mcp_tool", id: "register_rule", status: "allowlisted", reason: "echoes back THIS call's own just-submitted name/when/do policy fields (same-turn trust) — no stored content is read back." },
  { channel: "mcp_tool", id: "digest", status: "fenced", file: "packages/mcp-server/src/tools/digest.ts" },

  // ── MCP resources ──────────────────────────────────────────────────────
  // Discovered surface = live `listResources()` (concrete, isolated empty
  // root) UNION `listResourceTemplates()` (template kinds) — see
  // fence-discovery.mjs's discoverMcpSurface. Granularity is per HANDLER
  // (a resource template kind), not per-instance URI: every concrete
  // instance of "agent-recall://{project}/index" is served by the SAME
  // handler function, so classifying the template once covers all
  // instances by construction (class-not-instance).
  { channel: "mcp_resource", id: "agent-recall://awareness", status: "fenced", file: "packages/mcp-server/src/resources/awareness-resource.ts" },
  { channel: "mcp_resource", id: "agent-recall://awareness/state", status: "allowlisted", reason: "established --json/structured-resource precedent: raw machine-parseable AwarenessState contract, same class as CLI `ar awareness read --json` and `ar mirror --json`." },
  { channel: "mcp_resource", id: "agent-recall://{project}/index", status: "fenced", file: "packages/mcp-server/src/resources/journal-resources.ts" },
  { channel: "mcp_resource", id: "agent-recall://{project}/{date}", status: "fenced", file: "packages/mcp-server/src/resources/journal-resources.ts" },

  // ── CLI top-level subcommands ────────────────────────────────────────
  // Discovered surface = every string case label in `switch (command)` in
  // packages/cli/src/index.ts (AST-extracted, see fence-discovery.mjs's
  // discoverCliSurface). This is the PRIMARY enforced unit named literally
  // by this ticket's brief ("every ... CLI subcommand").
  { channel: "cli_subcommand", id: "read", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "write", status: "allowlisted", reason: "write confirmation only (file path, routing hint) — no retrieved stored content is returned." },
  { channel: "cli_subcommand", id: "capture", status: "allowlisted", reason: "write confirmation only (entry number, file path, auto-tags derived from THIS call's own question/answer) — no retrieved stored content is returned." },
  { channel: "cli_subcommand", id: "list", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "search", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "state", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "identity", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "cold-start", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "archive", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "rollup", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "project", status: "allowlisted", reason: "project merge/merge-undo/aliases print an operation plan (store-relative file paths, op kinds, slugs, correction/pending ids, counts, warnings naming those paths and ids) and the alias table. No file BODY is printed, but file names and ids ARE content-derived (a journal file name carries a theme word, a correction id is derived from its rule text), so they are stored text read back: every text line is printed through printableLine() in packages/cli/src/index.ts (terminal-control, invisible and non-printing characters escaped, length capped) — the same rule as the operator CLI's printable(). Not fenced: these are paths for the owner to act on, not memory an agent loads as context." },
  { channel: "cli_subcommand", id: "projects", status: "allowlisted", reason: "slugs + last-entry dates + counts — structural metadata, no prose fields anywhere in JournalProjectsResult." },
  { channel: "cli_subcommand", id: "status", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "palace", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "awareness", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "insight", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "recall", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "synthesize", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "consolidate", status: "fenced", file: "packages/cli/src/index.ts" },
  // fix10: `ar dream admit` reports carry candidate titles + promoted insight
  // titles (memory-derived) → outputFenced; `dream health` is numeric/status
  // counters and `dream sop` is static versioned text, both riding under the
  // same fenced top-level entry.
  { channel: "cli_subcommand", id: "dream", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "blind-spots", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "corrections", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "doctor", status: "allowlisted", reason: "structural diagnostic findings (check names, file paths, template-generated detail strings) — not retrieved human-authored prose." },
  { channel: "cli_subcommand", id: "embeddings", status: "allowlisted", reason: "fix7 (2026-09-12) administrative surface only: setup/rebuild/status print paths, model ids, chunk/vector counts, byte sizes, and template-generated progress/next-step strings — never retrieved store content (chunk TEXT never leaves core; the index itself stores hash→vector only). Semantic RESULTS egress rides the already-fenced recall/smart_recall tools (destination proof: fix7-semantic-fence.test.mjs)." },
  { channel: "cli_subcommand", id: "repair", status: "allowlisted", reason: "same diagnostic-finding class as `doctor` — template-generated strings, not retrieved prose." },
  { channel: "cli_subcommand", id: "hygiene", status: "allowlisted", reason: "same diagnostic-finding class as `doctor` — template-generated strings, not retrieved prose." },
  { channel: "cli_subcommand", id: "mirror", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "health", status: "allowlisted", reason: "hook failure `.message` is a caught exception string (system/library error), not stored human-authored content." },
  { channel: "cli_subcommand", id: "resurrect", status: "fenced", delegateFile: "packages/core/src/tools-logic/resurrect.ts", reason: "fenced via delegate: the non-JSON branch calls core.renderResurrectMarkdown(), whose own implementation calls fenceMemory() directly (verified independently by packages/core/test/p1-fence-boundary.test.mjs)." },
  { channel: "cli_subcommand", id: "knowledge", status: "fenced", file: "packages/cli/src/index.ts" },
  // Cards v2 (G6): hook-start prints agent-recall-core's renderSessionStart, which fences every section with fenceMemory (the
  // hook-health banner is the renderer's unfenced preamble by design); pinned by packages/core/test/session-start-render.test.mjs.
  { channel: "cli_subcommand", id: "hook-start", status: "fenced", file: "packages/cli/src/index.ts", wrapper: "renderSessionStart" },
  { channel: "cli_subcommand", id: "hook-end", status: "allowlisted", reason: "silent on the content path — every output call in this case body is process.stderr.write() (diagnostic logging), never process.stdout — no agent-context-injection channel exists here to fence." },
  { channel: "cli_subcommand", id: "consolidate-async", status: "allowlisted", reason: "output is `${processed} processed, ${failed} failed` — pure counts, no prose." },
  { channel: "cli_subcommand", id: "hook-correction", status: "allowlisted", reason: "silent on the content path (no stdout output tied to retrieved content)." },
  { channel: "cli_subcommand", id: "hook-ambient", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "hook-pretool", status: "fenced", delegateFile: "packages/core/src/tools-logic/pretool-advisory.ts", reason: "fenced via delegate (agent-resume fix round 2): the case body prints core.pretoolAdvisory(), whose implementation wraps the quoted correction/rule/insight lines in fenceMemory() (also used by the light ar-hook entry; verified by packages/cli/test/p1-fence-boundary.test.mjs and agent-resume-fix2.test.mjs)." },
  { channel: "cli_subcommand", id: "hook-action", status: "allowlisted", reason: "agent-resume action-log writer: reads hook stdin, appends scrubbed records, and writes nothing to stdout (always exit 0) — no agent-context-injection channel exists here to fence." },
  { channel: "cli_subcommand", id: "hook-session-end", status: "allowlisted", reason: "agent-resume SessionEnd hook: appends a session_end record and spawns a detached finalizer with stdio ignored; never writes to stdout, so nothing reaches the agent context." },
  { channel: "cli_subcommand", id: "hook-settings", status: "allowlisted", reason: "prints a computed hook-registration proposal (absolute node/CLI paths, tool-name matchers); reads no stored memory and writes no settings." },
  { channel: "cli_subcommand", id: "finalize", status: "allowlisted", reason: "operator CLI (`ar finalize <sid>|--all`): prints only a status object {sid, status, end_reason enum, artifact paths, slug} — no stored memory text is read back or printed." },
  { channel: "cli_subcommand", id: "hook-save", status: "allowlisted", reason: "silent on the content path (no stdout output tied to retrieved content)." },
  { channel: "cli_subcommand", id: "correct", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "digest", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "sessions", status: "allowlisted", reason: "reads Claude Code's own session transcript files — a different tool's storage, outside fenceMemory's documented scope (AgentRecall's own memory corpus), same reasoning as `saveall`." },
  { channel: "cli_subcommand", id: "saveall", status: "allowlisted", reason: "summaries are synthesized from THIS host's own live Claude Code transcript files (same-turn/live-session scope), not AgentRecall's stored memory corpus — same reasoning as `sessions`." },
  // fix5 (2026-09-11): `ar claim --list` renders staged _unclaimed card
  // titles — retrieved (possibly crashed/spoofed-session) content — inside
  // fenceMemory; claim/undo actions themselves emit only counts + paths.
  { channel: "cli_subcommand", id: "claim", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "merge", status: "allowlisted", reason: "mergeResult.card is an administrative merge-confirmation (counts, paths), not retrieved content." },
  { channel: "cli_subcommand", id: "stats", status: "allowlisted", reason: "pure counts (corrections/journal entries/graph edges), no prose fields." },
  { channel: "cli_subcommand", id: "sync-memory", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "rooms", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "bootstrap", status: "allowlisted", reason: "scan metadata (paths, counts, languages) about discoverable, NOT-YET-imported content — not memory content itself." },
  { channel: "cli_subcommand", id: "setup", status: "allowlisted", reason: "one-time operator backfill progress messages (file counts) — not memory content rendered for agent consumption." },
  { channel: "cli_subcommand", id: "outcomes", status: "fenced", file: "packages/cli/src/index.ts" },
  // Evolution p2 (2026-09-17): the "stats" sub-action's human-table branch
  // calls outputFenced() (top edges embed a truncated correction rule
  // string — retrieved prose) — that call backs this whole top-level entry.
  // "rebuild" carries no prose (see assoc.rebuild below).
  { channel: "cli_subcommand", id: "assoc", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subcommand", id: "usage-report", status: "allowlisted", reason: "prints token counts, rates and sanitized model names computed from the caller's own local Claude Code transcripts; it never opens AgentRecall memory, so there is no stored content to fence." },
  { channel: "cli_subcommand", id: "scrub", status: "allowlisted", reason: "not a memory-surfacing command — a fail-CLOSED secret-scrub CLI primitive (scrubForExport), a different mechanism/threat model entirely (secret exfil, not agent-context injection)." },

  // ── CLI sub-actions (best-effort second level, text-window heuristic —
  // see fence-ast.mjs's extractSubActions header comment for the documented
  // approximation this represents) ────────────────────────────────────────
  { channel: "cli_subaction", id: "project.merge", status: "allowlisted", reason: "operation plan / merge result: store-relative paths, op kinds, slugs, correction and pending ids, counts, merge id, backup path, paths written during the merge (concurrent_writes). No file body is printed; file names and ids are content-derived and are printed through printableLine() (see cli_subcommand project)." },
  { channel: "cli_subaction", id: "project.merge-undo", status: "allowlisted", reason: "undo report: merge id, mode, restored/not-restored paths (content-derived file names, printed through printableLine()), backup path; no file body." },
  { channel: "cli_subaction", id: "project.alias", status: "allowlisted", reason: "confirmation of a manual alias: the two slugs the caller passed (validated against the slug grammar before use) and a status word — no stored text." },
  { channel: "cli_subaction", id: "project.unalias", status: "allowlisted", reason: "confirmation of a removed alias: the slug passed, its target slug and the merge id that created it, if any — validated slugs and ids, no stored prose." },
  { channel: "cli_subaction", id: "project.aliases", status: "allowlisted", reason: "alias table (slugs, merge ids (a malformed one is shown as 'unknown', never echoed), ISO dates, manual/merge kind) and merge list — structural metadata only; slugs are validated on read." },
  { channel: "cli_subaction", id: "embeddings.setup", status: "allowlisted", reason: "fix7: runtime-install + model-download progress, paths, dims, and template next-step strings only — the verification probe embeds a hardcoded literal, never store content." },
  { channel: "cli_subaction", id: "embeddings.rebuild", status: "allowlisted", reason: "fix7: build report only (model id, chunk/vector counts, prune/reuse counts, durations, index path) — chunk TEXT never leaves core and is not printed." },
  { channel: "cli_subaction", id: "embeddings.status", status: "allowlisted", reason: "fix7: flag state, model id/dim, runtime/model presence booleans, index path/count/bytes/built-at — structural metadata, no prose fields." },
  { channel: "cli_subaction", id: "state.show", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subaction", id: "identity.init", status: "allowlisted", reason: "write confirmation only (path, version, char count); the template is a fixed literal, nothing stored is read back." },
  { channel: "cli_subaction", id: "identity.show", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subaction", id: "identity.set", status: "allowlisted", reason: "write confirmation of THIS call's own file (path, version, chars); errors name the cap or secret rule, never echo the body." },
  { channel: "cli_subaction", id: "palace.read", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subaction", id: "palace.write", status: "allowlisted", reason: "write confirmation only. Parity: SDK palaceWrite / MCP (unregistered) palace_write." },
  { channel: "cli_subaction", id: "palace.walk", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subaction", id: "palace.search", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subaction", id: "palace.lint", status: "allowlisted", reason: "template-generated diagnostic strings (\"Room 'X' has no connections\") + room slugs, not retrieved prose." },
  { channel: "cli_subaction", id: "awareness.read", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subaction", id: "awareness.update", status: "allowlisted", reason: "insights_processed echoes back THIS call's own just-submitted insights argument (same-turn trust) — not memory read back from an earlier session. 3.5.4 P0-4a: `lessons` / insights_processed[].evicted|merged_into|resurrected also name STORED lesson titles as structured JSON fields (raw machine-parseable precedent, same class as `ar awareness read --json`)." },
  { channel: "cli_subaction", id: "awareness.rollup", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subaction", id: "corrections.rejected", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subaction", id: "corrections.export", status: "allowlisted", reason: "a separate, deliberate egress path already covered by scrubForExport's fail-CLOSED secret scan — different mechanism, different threat model (secret exfil, not agent-context injection)." },
  { channel: "cli_subaction", id: "corrections.conflicts", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subaction", id: "corrections.retract", status: "allowlisted", reason: "write confirmation only — structural fields (id/active/superseded_by/retracted_at), no rule/context prose readback. Same class as outcomes.record/digest.store." },
  { channel: "cli_subaction", id: "knowledge.write", status: "allowlisted", reason: "write confirmation only. Parity: SDK knowledgeWrite / MCP (unregistered) knowledge_write." },
  { channel: "cli_subaction", id: "knowledge.read", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subaction", id: "digest.store", status: "allowlisted", reason: "echoes this-turn's own submission / success flag only. Parity: MCP `digest` store action." },
  { channel: "cli_subaction", id: "digest.recall", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subaction", id: "digest.list", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subaction", id: "digest.invalidate", status: "allowlisted", reason: "echoes this-turn's own submission / success flag only. Parity: MCP `digest` invalidate action." },
  // fix10: dream sub-actions
  { channel: "cli_subaction", id: "dream.admit", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subaction", id: "dream.health", status: "allowlisted", reason: "numeric uptime/yield counters, dates, and a banner composed of counts + fixed phrasing — no stored memory prose is read back." },
  { channel: "cli_subaction", id: "dream.sop", status: "allowlisted", reason: "static, versioned SOP constant (DREAM_STEP3_SOP) — authored text, not retrieved memory content." },
  { channel: "cli_subaction", id: "outcomes.--help", status: "allowlisted", reason: "static, hardcoded help text — not retrieved content." },
  { channel: "cli_subaction", id: "outcomes.-h", status: "allowlisted", reason: "alias of outcomes --help — same static help text." },
  { channel: "cli_subaction", id: "outcomes.rebuild", status: "allowlisted", reason: "before/after counter objects (numeric), not prose." },
  { channel: "cli_subaction", id: "outcomes.audit-candidates", status: "fenced", file: "packages/cli/src/index.ts" },
  { channel: "cli_subaction", id: "outcomes.record", status: "allowlisted", reason: "echoes only this call's own just-submitted verdict fields (same-turn trust)." },
  // Evolution p1a (2026-09-17): the human-table branch calls outputFenced()
  // (fenceMemory), same as outcomes.audit-candidates above. The --json branch
  // stays unfenced by the SAME established --json/structured-contract
  // precedent as awareness.read / mirror --json (see the "P1 fence" comment
  // at outputFenced()'s own definition) — a documented machine-consumption
  // contract this file's own tests JSON.parse(), never fenced by design.
  { channel: "cli_subaction", id: "outcomes.audit", status: "fenced", file: "packages/cli/src/index.ts" },
  // Evolution p1b (2026-09-17): the numeric summary table (dates/counts) is
  // unfenced — same class as outcomes.audit's own count columns, no raw
  // memory-derived prose in it. The dry-run candidate list (rule/context text
  // mined straight from the transcript, unvetted — same injection-vector
  // class as `corrections rejected`'s raw listing) calls outputFenced()
  // separately, which is what backs this entry. --json stays unfenced by the
  // same established --json/structured-contract precedent as outcomes.audit
  // / awareness.read / mirror --json.
  { channel: "cli_subaction", id: "corrections.harvest-implicit", status: "fenced", file: "packages/cli/src/index.ts" },
  // Evolution p4 (2026-09-17): `ar corrections retier`. The main tier table
  // is structural-only (project/id/tier-enum/trigger-labels — unfenced,
  // same class as assoc.rebuild below) but the promote-to-gate/archive
  // proposal listings quote each candidate's `rule` (human-authored
  // correction prose an owner needs to read to act on the proposal) via a
  // separate outputFenced() call each — same class as
  // corrections.harvest-implicit's dry-run candidate listing above, which
  // is what backs this "fenced" classification.
  { channel: "cli_subaction", id: "corrections.retier", status: "fenced", file: "packages/cli/src/index.ts" },
  // v3.6.1 craft synergy: ingest summary = integer counts, fixed enum reason labels
  // (bad-json/bad-schema/...), the outbox + consumed-file paths and write-error
  // messages. No rule/context/lesson prose is ever read back — same class as
  // corrections.retract's structural write confirmation.
  { channel: "cli_subaction", id: "corrections.ingest-craft", status: "allowlisted", reason: "write summary only — integer counts, fixed enum invalid-reason labels and file paths; never reads back rule/context/lesson prose. Same class as corrections.retract." },
  // Evolution p2 (2026-09-17): `ar assoc rebuild` / `ar assoc stats`.
  { channel: "cli_subaction", id: "assoc.--help", status: "allowlisted", reason: "static, hardcoded help text — not retrieved content." },
  { channel: "cli_subaction", id: "assoc.-h", status: "allowlisted", reason: "alias of assoc --help — same static help text." },
  { channel: "cli_subaction", id: "assoc.rebuild", status: "allowlisted", reason: "counts, paths, node ids (structural slugs, same class as AgentRecall.graph.readGraph), and JSON.parse/validation error strings — no correction rule/evidence prose is ever printed by rebuild, in either the human table or --json." },
  // The human-table branch's top_edges labels embed a truncated correction
  // `rule` string (labelForAssocNode reads it straight off the correction
  // record) — genuine retrieved prose, same injection-vector class as
  // mirror's citations — so this branch calls outputFenced(). --json stays
  // unfenced by the same established --json/structured-contract precedent
  // as outcomes.audit / awareness.read / mirror --json.
  { channel: "cli_subaction", id: "assoc.stats", status: "fenced", file: "packages/cli/src/index.ts" },

  // ── SDK exports ─────────────────────────────────────────────────────────
  // Discovered surface = every public method of `class AgentRecall` plus
  // the object-literal methods exposed by its `get palace()`/`get graph()`
  // accessors (AST-extracted, see fence-discovery.mjs's discoverSdkSurface).
  // "fenced" here means: the method returns its ORIGINAL typed result
  // UNCHANGED plus an ADDITIVE `fencedText` field (or, for direct-string
  // returns, the string itself is wrapped) — see agent-recall.ts's
  // `withFenced`/`fenceString`/`fenceRoomMeta` header comment for why a
  // whole-object JSON.stringify+fence (the MCP-tool pattern) would be a
  // breaking API-shape change here and was deliberately not used.
  { channel: "sdk_export", id: "AgentRecall.capture", status: "allowlisted", reason: "write confirmation only (entry number, file path, auto-tags from THIS call's own question/answer). Parity: CLI `ar capture`." },
  { channel: "sdk_export", id: "AgentRecall.journalRead", status: "fenced", wrapper: "withFenced" },
  { channel: "sdk_export", id: "AgentRecall.journalWrite", status: "allowlisted", reason: "write confirmation only (file path, routing hint). Parity: CLI `ar write`." },
  { channel: "sdk_export", id: "AgentRecall.journalList", status: "fenced", wrapper: "withFenced" },
  { channel: "sdk_export", id: "AgentRecall.journalSearch", status: "fenced", wrapper: "withFenced" },
  { channel: "sdk_export", id: "AgentRecall.state", status: "fenced", wrapper: "withFenced" },
  { channel: "sdk_export", id: "AgentRecall.coldStart", status: "fenced", wrapper: "withFenced" },
  { channel: "sdk_export", id: "AgentRecall.archive", status: "fenced", wrapper: "withFenced" },
  { channel: "sdk_export", id: "AgentRecall.rollup", status: "fenced", wrapper: "withFenced" },
  { channel: "sdk_export", id: "AgentRecall.projects", status: "allowlisted", reason: "slugs + last-entry dates + counts — structural metadata, no prose." },
  { channel: "sdk_export", id: "AgentRecall.palaceWrite", status: "allowlisted", reason: "write confirmation only. Parity: CLI `ar palace write`." },
  { channel: "sdk_export", id: "AgentRecall.palaceRead", status: "fenced", wrapper: "withFenced" },
  { channel: "sdk_export", id: "AgentRecall.walk", status: "fenced", wrapper: "withFenced" },
  { channel: "sdk_export", id: "AgentRecall.lint", status: "allowlisted", reason: "template-generated diagnostic strings, not retrieved prose. Parity: CLI `ar palace lint`." },
  { channel: "sdk_export", id: "AgentRecall.palaceSearch", status: "fenced", wrapper: "withFenced" },
  { channel: "sdk_export", id: "AgentRecall.awarenessUpdate", status: "allowlisted", reason: "insights_processed echoes THIS call's own just-submitted insights argument (same-turn trust). 3.5.4 P0-4a: `lessons` also names STORED lesson titles as structured fields (raw machine-parseable precedent, same class as readAwarenessState)." },
  { channel: "sdk_export", id: "AgentRecall.readAwareness", status: "fenced", wrapper: "fenceString" },
  { channel: "sdk_export", id: "AgentRecall.readAwarenessState", status: "allowlisted", reason: "established --json/structured precedent: raw machine-parseable AwarenessState, same class as `ar awareness read --json` / agent-recall://awareness/state resource." },
  { channel: "sdk_export", id: "AgentRecall.recallInsight", status: "fenced", wrapper: "withFenced" },
  { channel: "sdk_export", id: "AgentRecall.alignmentCheck", status: "allowlisted", reason: "confidence/delta echo THIS call's own submitted input verbatim (see alignment-check.ts) — no stored content is read back." },
  { channel: "sdk_export", id: "AgentRecall.nudge", status: "allowlisted", reason: "category echoes THIS call's own input; write-only, no readback of stored content (see nudge.ts)." },
  { channel: "sdk_export", id: "AgentRecall.synthesize", status: "fenced", wrapper: "withFenced" },
  { channel: "sdk_export", id: "AgentRecall.knowledgeWrite", status: "allowlisted", reason: "write confirmation only. Parity: CLI `ar knowledge write`." },
  { channel: "sdk_export", id: "AgentRecall.knowledgeRead", status: "fenced", wrapper: "fenceString" },
  // Cards v2 (G6): fencedText is agent-recall-core's renderSessionStart (the shared session_start renderer), which fences its
  // whole body with fenceMemory — pinned by packages/core/test/session-start-render.test.mjs (fence first and last, exactly one).
  { channel: "sdk_export", id: "AgentRecall.sessionStart", status: "fenced", wrapper: "renderSessionStart" },
  { channel: "sdk_export", id: "AgentRecall.remember", status: "allowlisted", reason: "write confirmation only (dest path, retrieval hint). Parity: MCP `remember`. 3.5.4 P0-4a: `lessons` / `lesson_warnings` name STORED lesson titles as structured fields (raw machine-parseable precedent); MCP `remember` fences them when rendering." },
  { channel: "sdk_export", id: "AgentRecall.recall", status: "fenced", wrapper: "withFenced" },
  { channel: "sdk_export", id: "AgentRecall.sessionEnd", status: "allowlisted", reason: "same-turn trust (card/quality-warnings echo THIS session's own submission); writeHandoff() it may trigger is independently fenced in core/helpers/handoff.ts. Parity: MCP `session_end`. 3.5.4 P0-4a: the card's lesson notes are fenced in core; the insights_merged/resurrected/demoted/archive_dropped/evicted fields name STORED lesson titles as structured fields (raw machine-parseable precedent)." },
  { channel: "sdk_export", id: "AgentRecall.check", status: "fenced", wrapper: "withFenced" },
  { channel: "sdk_export", id: "AgentRecall.digestStore", status: "allowlisted", reason: "echoes this-turn's own submission / success flag only. Parity: MCP `digest` store action." },
  { channel: "sdk_export", id: "AgentRecall.digestRecall", status: "fenced", wrapper: "withFenced" },
  { channel: "sdk_export", id: "AgentRecall.digestRead", status: "fenced", wrapper: "withFenced" },
  { channel: "sdk_export", id: "AgentRecall.digestInvalidate", status: "allowlisted", reason: "Promise<void> — resolves with no content (fix9: was sync void), nothing to fence." },
  { channel: "sdk_export", id: "AgentRecall.palace.ensureInitialized", status: "allowlisted", reason: "void return — nothing to fence." },
  { channel: "sdk_export", id: "AgentRecall.palace.createRoom", status: "allowlisted", reason: "echoes back THIS call's own just-submitted name/description/tags (same-turn trust) — the RoomMeta returned is the room just created from this call's own arguments." },
  { channel: "sdk_export", id: "AgentRecall.palace.getRoom", status: "fenced", wrapper: "fenceRoomMeta" },
  { channel: "sdk_export", id: "AgentRecall.palace.listRooms", status: "fenced", wrapper: "fenceRoomMeta" },
  { channel: "sdk_export", id: "AgentRecall.palace.roomExists", status: "allowlisted", reason: "boolean return, no content." },
  { channel: "sdk_export", id: "AgentRecall.graph.readGraph", status: "allowlisted", reason: "edges carry room slugs + a fixed edge-type token + numeric weight/timestamp — structural identifiers, no free-form prose." },
  { channel: "sdk_export", id: "AgentRecall.graph.addEdge", status: "allowlisted", reason: "void return — nothing to fence." },
  { channel: "sdk_export", id: "AgentRecall.graph.getConnectedRooms", status: "allowlisted", reason: "returns room slugs only — identifiers, not prose." },
];

export function findEntry(channel, id) {
  return MANIFEST.find((e) => e.channel === channel && e.id === id);
}

export function entriesForChannel(channel) {
  return MANIFEST.filter((e) => e.channel === channel);
}
