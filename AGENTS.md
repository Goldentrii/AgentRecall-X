# AgentRecall — Codex Agent Instructions

AgentRecall gives you persistent memory across sessions. The only thing the human ever does is describe intent — loading and saving memory is invisible runtime machinery that YOU, the agent, must drive without being asked.

**This host (Codex, Cursor, or any raw MCP client) has no lifecycle hooks.** Claude Code auto-fires memory at session start/stop via hooks; here there is no such hook. That means: if you don't call these tools yourself, nothing loads and nothing saves — silently. This is non-negotiable, not a nice-to-have:

1. **ENTRY — ALWAYS, every session, not just on trigger phrases.** Before your first answer in every session — including one-off questions, not only sessions that resume prior work — call `session_start` FIRST and follow the HARD RULES and advisory rules it returns. Do not wait for the user to say "load my context" — that phrase (see trigger table below) is an *additional* signal, not the only permitted trigger.
2. **EXIT — ALWAYS, before you stop.** Before ending a turn/session where you did meaningful work, call `session_end` with a real summary. Do not wait for the user to say "save this" — that phrase is an *additional* durable-intent trigger, not a gate you wait behind. Saying it is not saving it: only the tool call saves it.
3. **DURABLE INTENT — call immediately, don't defer.** The moment you or the user says save / remember / checkpoint / 记住 / 保存, call `session_end` (or `remember` for a single fact) right then, not at some later "natural" stopping point.
4. `recall` and `check` are safe to call freely, any time, with no gating at all.

---

## Tool surface (verified against `packages/mcp-server/src/index.ts` + `tool-surface-purity.test.mjs`)

AgentRecall's real MCP surface is **5 tools by default**, **7 with `--full`** (local stdio server; the hosted server stays at 5 or 6), **14 with `AR_EXTRAS=1 --full`** — not the 10-tool list this file used to describe. That old list mixed in four project-board/status and bootstrap-scan/import tools that were deleted from the MCP surface on 2026-07-05 (zero organic MCP use); their logic lives on in the CLI only, see the CLI-equivalents table below.

### Default (5) — always registered, every session

| Tool | Purpose |
|------|---------|
| `session_start` | Load project context. Default `mode: "cards"` = owner identity card → HARD RULES (P0 corrections and behaviour policies) → project state card, plus a one-line pending-review count and the Portfolio (with the default `project: "auto"`, and on hosted auto-routing, a multi-line section with one line per active project, the current one marked ▶; only an explicitly named project gets one compact line listing the other projects, ≤ 400 bytes; ⚠ marks a stale or behind state card, and two slugs that look like one project are flagged), nothing else (88 median tokens on the card-less fixture, ~1,070 with both cards at cap; these figures do not count the Portfolio, which adds to them whenever other projects are active); `mode: "full"` adds insights, continuity, rooms, captures and watch_for warnings; `mode: "lite"` is a ≤500-token sketch. The rendered text is capped at 16,384 UTF-8 bytes (`AGENT_RECALL_SESSION_START_MAX_BYTES`); HARD RULES always survive. `format: "hook"` wraps that text (capped at 9,500 characters for Claude Code's 10,000-character hook limit; when anything is cut the agent is told to call `session_start`, and P0s that do not fit are counted; `verbose` refused) as Claude Code hook JSON (`hookSpecificOutput.additionalContext`) for a `type: "mcp_tool"` hook; pass `hookEvent: "${hook_event_name}"` and `hookSession: "${session_id}"` so the briefing is sent once per session (`{}` after), plus a `SessionStart` `"matcher": "compact"` entry without `hookSession` to reload it after compaction; see docs/hosted-server.md. Call at ENTRY, always. |
| `session_end` | Save journal, insights, trajectory and the project state card (`state`: goal, open_decisions, blockers, next, pointers; omitted fields carry forward). Call at EXIT, always, and on any durable-intent trigger. |
| `remember` | Write a single fact/decision — auto-routes to the right store. Durable-intent trigger. |
| `recall` | Search all memory — keyword/RRF fusion + optional vector. Safe to call any time. |
| `check` | Record understanding; anticipates the likely correction before you make it. Pass `action_description` before a risky action (publish/deploy/delete/credential/external-send) for a matching + `blocked`/`advisory` verdict. Safe to call any time. |

**`session_end` `insights[].action` + `target` (optional) — say how a lesson relates to a stored one.** Without `action`, similar titles are merged by guess. `new`: a separate lesson although the titles look alike. `confirm`: `target` held again (its title is kept, yours is ignored). `update`: `target` is the same lesson, now worded or corrected as given. `replace`: `target` is no longer true and is retired. `target` is the stored lesson's title as `recall` shows it. If it matches no lesson, or `update`/`replace` names a lesson another project saved, yours is saved as new and the result says so. Send lessons as `{title, evidence, applies_when, severity}`; a plain-text lesson is accepted too, with its title and keywords taken from the text.

**`session_end` `state` (optional) — the project state card.** Every `session_end` rewrites `projects/<slug>/state-card.md`, and the next `session_start` loads it after the HARD RULES. Fields: `goal` (≤300 chars), `open_decisions` (≤5 × 160), `blockers` (≤5 × 160), `next` (≤300; defaults to `trajectory`), `pointers` (≤8 × 200 — paths/URLs). Omit a field to carry it forward from the last card; pass `[]` to clear a list. The caps are soft: overflow is cut with `…` (never rejected) and the cut fields are listed in the result's `state_card.truncated` (`state_card.written` says whether a card was written). Only inputs past the schema's hard limits (`goal`/`next` 1,200 chars, list items 640, pointers 800, 20 entries per list) are rejected, and a rejection drops the whole save — so keep to the caps. The owner identity card (`<root>/identity-card.md`) is loaded first by `session_start` as `owner`; it is not writable through MCP — the owner edits it with `ar identity`. The hook-driven end-of-turn save (`hook-end`) and `ar saveall` leave the state card alone.

### `--full` adds (2 more, 7 total)

| Tool | Purpose |
|------|---------|
| `check_action` | Pre-action safety matcher — warns on publish/push/deploy before you run them. |
| `session_usage_report` | End of session, read-only, local stdio only (never hosted): token / cache / observed per-minute rate report for a Claude Code session and its sub-agents, from `~/.claude/projects/<encoded-cwd>/<session-uuid>.jsonl`. Pass its `usage` result, unchanged and never edited or invented, to `session_end.usage` to add a `## Usage` section to the journal. CLI: `ar usage-report <transcript-dir> <session-id> [--json]`. |

### `AR_EXTRAS=1 --full` adds (7 more, 14 total) — quarantined, low-use

| Tool | Purpose |
|------|---------|
| `pipeline_open` | Open a new project narrative phase. |
| `pipeline_close` | Close active phase with reflection fields. |
| `pipeline_list` | List all narrative phases as JSON summaries. |
| `pipeline_current` | Return content of the currently active phase. |
| `pipeline_show` | Render project narrative spine — all phases. |
| `register_rule` | Save an IF-THEN behavior policy. |
| `digest` | Context cache — store/recall/read/invalidate pre-computed analysis. |

---

## Trigger Phrases → Actions

Trigger phrases below are **additional** signals for durable intent — they are not the only conditions under which you call these tools. `session_start` fires at session begin regardless of phrasing; `session_end` fires before you stop regardless of phrasing. The phrases below just make the *save/recall content* explicit when the user names it directly.

**Session begin (always, no trigger phrase required):**
> First action of every session, before your first answer (one-off questions included)
→ Call `session_start(project="[slug or auto]")`
→ Show: project intention, last session summary, top insights, watch_for corrections

**Explicit load phrasing (reinforces the same call):**
> "load my context" / "what was I working on" / "load AgentRecall for [project]"
→ Call `session_start(project="[slug or auto]")`

**Session end / durable intent (always before stopping, no trigger phrase required):**
> Before ending any turn/session with meaningful work done
→ Call `session_end(summary="...", insights=[...], trajectory="...")`
→ Confirm: "Saved to ~/.agent-recall/projects/[slug]/journal/[date].md"

**Explicit save phrasing (reinforces the same call, call it NOW, don't defer):**
> "save this session" / "save to memory" / "wrap up" / "记住" / "保存"
→ Call `session_end(...)` immediately

**Recall specific knowledge (any time, no gating):**
> "recall [topic]" / "what do I know about [X]" / "any past notes on [X]"
→ Call `recall(query="[topic]")`
→ Show results inline

**Save a single fact (durable-intent trigger, call it NOW):**
> "remember this" / "save this decision" / "note: [X]"
→ Call `remember(content="[X]")`

**Checkpoint (mid-session, durable-intent trigger):**
> "checkpoint" / "quick save"
→ Call `session_end` with a lightweight summary: "Checkpoint: just completed X, next is Y"

---

## Token Cost Guide

| Action | Approx tokens | When |
|--------|--------------|------|
| `session_start` | ~90 (cards default, no cards yet) · ~1,070 (both cards at cap) · ~800–1200 (`mode: "full"`) | Once per session — ENTRY, always |
| `recall` | ~200–400 | On demand |
| `remember` | ~100 | On demand |
| `session_end` | ~400–600 | Once at end — EXIT, always |
| `check` | ~150 | Before risky actions |

Never skip `session_start`, not even for a one-off question: it is where the owner's approved rules come from (agents that skipped it on one-off tasks followed 0 of 12 rules in `scripts/eval/xvendor/ACTIVATION-RESULTS.md`). `session_end` costs ~400-600 tokens against silently losing the work, so default to calling it too.

---

## MCP Tool → CLI Equivalent

If you don't have MCP available, use the `ar` CLI instead:

| MCP Tool | CLI Command | Notes |
|----------|-------------|-------|
| `session_start` | `ar cold-start` | Loads context for current project |
| `remember` | `ar write "<content>"` | Freeform journal entry. `ar capture "<question>" "<answer>"` for Q&A format |
| `recall` | `ar recall "<query>"` | Search palace + journal. Alias: `ar insight "<query>"` |
| `session_end` | `ar saveall` | Batch-saves all today's sessions; or `ar write "<summary>"` for manual entry |
| `check` | *(no CLI equivalent)* | MCP only — correction tracking via hook-correction hook |
| *(identity card)* | `ar identity init\|show\|set <file>` | Owner card loaded first by every session_start; CLI is the only write path |
| *(state card)* | `ar state show [--project <slug>]` | Current project state card, rewritten by every session_end |

> Note: `ar remember` does not exist. Use `ar write` for freeform notes or `ar capture` for Q&A pairs.
>
> A handful of tools that existed on the MCP surface before 2026-07-05 (project/board-status and bootstrap-import helpers) were removed from MCP as part of a purity cleanup — zero organic MCP use — but their logic lives on behind `ar status` and `ar bootstrap` on the CLI. If you don't have MCP available at all, `ar status` and `ar bootstrap` are your board/status and note-import commands.

---

## Project Slugs

Projects live at `~/.agent-recall/projects/<slug>/`. Common slugs:
- Run `session_start(project="auto")` to let AgentRecall detect from context
- Or use the explicit slug: `session_start(project="novada-site")`

---

## Notes for the Agent

- Call `session_start` before your first answer in every session (one-off questions included), and call `session_end` before you stop — unprompted. Waiting for the user to say "load"/"save" defeats the point of persistent memory; those phrases are reinforcement, not the gate.
- For `session_end`, extract 1–3 non-obvious insights from the conversation — not "fixed a bug" but "API returns null on session expiry — always null-check"
- Palace is selective — only store decisions, patterns, goal hierarchy. Not full transcripts.
- This file's lifecycle doctrine must match `packages/mcp-server/src/server.ts`'s live MCP `instructions` (both derive conceptually from `packages/core/src/host-profile.ts`'s `lifecycleInstructions("B")`). See `packages/mcp-server/test/lifecycle-canonical-drift.test.mjs` — it fails the build if this file regresses toward gating session_start/session_end on the user asking first, or restates the stale 10-tool surface.
