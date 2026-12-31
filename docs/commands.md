# AgentRecall — Command Reference

Four slash commands for Claude Code. Install once, use every session.

```bash
mkdir -p ~/.claude/commands
curl -o ~/.claude/commands/arstatus.md  https://raw.githubusercontent.com/Goldentrii/AgentRecall/main/commands/arstatus.md
curl -o ~/.claude/commands/arstart.md   https://raw.githubusercontent.com/Goldentrii/AgentRecall/main/commands/arstart.md
curl -o ~/.claude/commands/arsave.md    https://raw.githubusercontent.com/Goldentrii/AgentRecall/main/commands/arsave.md
curl -o ~/.claude/commands/arsaveall.md https://raw.githubusercontent.com/Goldentrii/AgentRecall/main/commands/arsaveall.md
```

---

## The Session Flow

```
New session          Work              End of session
─────────────        ──────            ──────────────
/arstatus            (work normally)   /arsave
  → pick number                           or
  → /arstart                          /arsaveall  ← if running multiple tabs
```

---

## `/arstatus` — Status Board

**Run this first, every session.** Scans all your projects, shows pending work, blockers, and lets you pick what to work on by number.

```
──────────────────────────────────────────────────────────────
  AgentRecall  Status Board        2026-04-22    5 projects
──────────────────────────────────────────────────────────────

  1  ⚠ novada-site        2026-04-22   BLOCKED
       Why: Replicate novada.com pixel-perfect as Next.js 16  |  Blocked: .env.local missing

  2  ● AgentRecall        2026-04-21
       Why: Persistent memory system for AI agents, npm MCP   |  Next: Publish v3.3.22 to npm

  3  ● prismma-scraper    2026-04-17
       Why: Overseas SaaS brand for Novada scraper API        |  Next: ~85% complete, 65 platforms

  4  ✓ novada-mcp         2026-04-16   complete
       Novada MCP server shipped and published

  5  - claude             2026-04-12   stale
       Last: Session ended (auto-saved via hook)

──────────────────────────────────────────────────────────────
  Enter a number, or:
    N  New project (with memory — agent knows your full history)
    X  New project (clean slate — no prior context, pure objectivity)
    d<N>  Delete project at that number (e.g. d5)
──────────────────────────────────────────────────────────────
```

**Status indicators:**
| Symbol | Meaning | Condition |
|--------|---------|-----------|
| `⚠` | Blocked | Next section contains "blocked on" or "waiting for" |
| `●` | Active | Journal within 7 days, has a Next item |
| `✓` | Complete | Next section contains "complete", "shipped", "done" |
| `-` | Stale | Latest journal older than 14 days |

**Responses:**
- **`3`** — load project 3 (runs `/arstart` automatically)
- **`N`** — new project with full memory context
- **`X`** — new project, clean slate (no prior bias — for reviews, audits)
- **`d3`** — delete project 3 (asks for confirmation, then removes all journals + palace)

---

## `/arstart` — Load Project Context

Load full context for a specific project in two MCP calls.

```
──────────────────────────────────────────────────────────────
  AgentRecall  ✓ Loaded    AgentRecall   2026-04-22   #15
──────────────────────────────────────────────────────────────
  Intention     palace/identity.md
                └─ "Persistent memory system for AI agents, npm MCP package"

  Palace        ~/.agent-recall/projects/AgentRecall/palace/rooms/
                ├─ goals/active.md                       [loaded]
                └─ architecture/decisions.md             [loaded]

  Awareness     ~/.agent-recall/awareness.md
                └─ 10 insights · 3 cross-project matches

  Last session  2026-04-21 — project status board feature shipped in v3.3.22
  Next          Publish v3.3.22 to npm; collect 10 real sessions

  ⚠ watch_for  "No dark backgrounds for new products"   corrected 3×
                "Use bb-browser, not Playwright"         corrected 2×
──────────────────────────────────────────────────────────────

Relevant from memory:
  • Server-rendered cards beat agent templates (2× confirmed)
  • API returns null on session expiry — always null-check auth responses
```

**Token-efficient cold start** — if you already know the project and want to skip MCP calls:
```bash
cat ~/.claude/projects/-Users-*/memory/MEMORY.md          # who the user is
cat ~/.agent-recall/projects/<slug>/palace/identity.md    # project intention + goals
```
These two files give enough context to begin without `/arstart` or `/arstatus`.

**Find past sessions by topic** (no MCP needed):
```bash
ls ~/.agent-recall/projects/<slug>/journal/ | grep "auth"
ls ~/.agent-recall/projects/*/journal/      | grep "pricing"
```
Journal filenames follow `YYYY-MM-DD--arsave--<lines>L--<keywords>.md` — the keywords are searchable.

---

## `/arsave` — Save Session

Save journal + palace + awareness at end of session (or as a checkpoint mid-session).

```
──────────────────────────────────────────────────────────────
  AgentRecall  ✓ Saved    AgentRecall   2026-04-22   #16
──────────────────────────────────────────────────────────────
  Intention     palace/identity.md
                └─ "Persistent memory system for AI agents"  [captured]  ← first save only

  Journal       ~/.agent-recall/projects/AgentRecall/journal/
                └─ 2026-04-22--arsave--8L--commands-intention-architecture.md  [written]

  Awareness     ~/.agent-recall/awareness.md
                └─ 2 insights added  (12 total)

  Palace        ~/.agent-recall/projects/AgentRecall/palace/
                ├─ rooms/goals/active.md                     [updated]
                └─ rooms/architecture/decisions.md           [updated]

  Insights      ~/.agent-recall/insights-index.json
                └─ cross-project index updated
──────────────────────────────────────────────────────────────

⚠  Correction saved  [P0]
   ~/.agent-recall/projects/AgentRecall/palace/corrections.json
   Rule: "Palace stores goal hierarchy only — not full meeting notes"
```

**Two modes:**
- **Checkpoint** (mid-session): `"Checkpoint: just completed X, next is Y"` — lighter save, merges into same-day file
- **End-of-session** (default): full flow — gather + corrections + session_end + verify

**Palace rules — what gets stored:**
- ✓ Decisions that are hard to re-derive
- ✓ Goals and sub-goals: `Intention → Goal → Milestone`
- ✓ Patterns that repeat across sessions
- ✗ Full meeting transcripts (reduce to goal hierarchy only)
- ✗ One-off or temporary work
- ✗ Things already in the codebase or docs

**Intention capture:** On the **first save** for a new project, the agent automatically extracts the original WHY from the earliest conversation messages and writes it to `palace/identity.md`. You don't need to provide it — it's inferred from what you said when you started.

---

## `/arsaveall` — Batch Save All Sessions

End-of-day command. Saves the current session AND auto-rescues all other open Claude Code tabs that haven't been journaled yet.

```
──────────────────────────────────────────────────────────────
  AgentRecall  ✓ Saved    AgentRecall   2026-04-22   #16
──────────────────────────────────────────────────────────────
  Journal       2026-04-22--arsave--8L--commands-doc-update.md  [written]
  Awareness     2 insights added  (12 total)
  Palace        rooms/ + palace-index.json                       [updated]
──────────────────────────────────────────────────────────────

──────────────────────────────────────────────────────────────
  AgentRecall  ✓ Save All                       2026-04-22
──────────────────────────────────────────────────────────────
  ✓  novada-site      ~/.agent-recall/projects/novada-site/
                      journal/2026-04-22.md                [rescued]

  ✓  prismma-scraper  ~/.agent-recall/projects/prismma-scraper/
                      journal/2026-04-22.md                [rescued]

  ~  novada-mcp       already journaled                    [skipped]

──────────────────────────────────────────────────────────────
  2 rescued   1 skipped   0 failed
  ~/.agent-recall/insights-index.json                      [updated]
  ~/.agent-recall/awareness.md                             [updated]
──────────────────────────────────────────────────────────────
```

**Use this instead of `/arsave` when:**
- You had multiple Claude Code tabs open today
- You ran parallel agents across projects
- You want to close VS Code and sync everything at once

---

## `/arrecall`

Quick recall across all memory. Searches journals, palace rooms, and awareness without starting a full session.

**Usage:** `/arrecall <query>`

Calls `recall({ query, project })` and displays results ranked by relevance.

---

## `/arbootstrap`

Import existing projects from your machine into AgentRecall. Discovers git repos, Claude memory files, and CLAUDE.md files.

**Usage:** `/arbootstrap`

Calls `ar bootstrap` then `ar bootstrap --import` after confirmation. Safe — read-only scan before any writes.

---

## `ar project` — merge projects and aliases

Fold one project into another, for example a project saved under two names. The old name stays an **alias**, so agents that still pass it reach the merged project. `session_start` tells them the new name once.

```bash
ar project merge <from> <into> [--apply] [--state-card newer|from|into] [--json]
ar project merge-undo <merge-id> [--force] [--json]
ar project alias <name> <target> [--json]
ar project unalias <name> [--force] [--json]
ar project aliases [--json]
```

- **First update every program that uses the store to 3.8.0 or newer and restart it:** the CLI, MCP servers and hooks. Older versions ignore aliases: under the old name they find an empty project, without its rules, and write into it. Before going back to an older version, run `merge-undo`.
- **Dry-run by default.** Without `--apply` it prints every operation, the collisions, renamed correction ids, any blockers and the size of the backup it will take (bytes and file count), ends with `(dry-run — pass --apply to merge; nothing was changed)`, and writes nothing. File names in the plan are printed with control and invisible characters escaped.
- **`--apply`:**
  1. Copies both projects, and each top-level file it will rewrite, to `<root>/_merge-backups/<merge-id>/` and checks the copy byte for byte. If the copy does not match (something wrote during the copy), it copies once more; if that fails too, it deletes this unverified copy and stops with `backup_mismatch`, having changed nothing.
  2. Writes the alias.
  3. Merges.
  4. Removes `projects/<from>` once it is empty.
  5. Checks the palace index and the outcome ledger of `<into>`, and reports what it finds without repairing anything.
  6. Records a manifest (the SHA-256 of every file in both project folders) for the undo, and the files written into `<into>` by something else while it ran (`concurrent_writes`).
- **Avoid agent saves on this account while the merge runs** (seconds to a minute). The merge detects and reports writes that land during it, see `concurrent_writes`.
- **Writes that arrive during the merge.**
  - Merged under the writers' own locks (a write waits and is kept): journal day files, corrections and their ledgers, staged corrections, digests, the palace index.
  - Files whose writers take no lock: the palace `graph.json`, `behavior-policies.json` and `cwd-allowlist.json`, the state card, room topic and README files, skills and pipeline files. The merge re-reads such a file right before it replaces it. If it changed since the merge read it, the merge recomputes it from the new content (at most 3 times, then that step fails and a re-run resumes it), so the write is not overwritten. A write in the instant between that last check and the rename can still be lost.
  - At the end the merge lists every file in `projects/<into>` it did not produce itself (`concurrent_writes`, also in the warnings): new files, files changed after the merge wrote them, and files that had changed before the merge combined them with `<from>`. They stay where they are. They are not in the backup.
- **Never overwrites.** An item that collides and has no merge rule goes to `projects/<into>/_merged-from/<from>/<path>`.
  - Same journal file name: the other body is appended.
  - Palace entries: appended only if not already there.
  - Same correction rule: folded into one record.
  - Correction id already taken: renamed to the lowest free `-N`.
  - Two state cards: `--state-card` picks (default: the newer card; a card dated in the future does not count as newer).
- **Resumable.** If a run fails, run the same command again. It continues the same merge. Every write and move is recorded in the backup folder before and after it happens, so a step that completed is never applied again, even if `<into>` was written to in between. A source file is removed only while it is unchanged; one that changed after it was merged stays in `projects/<from>` and is listed. If `projects/<from>` comes back later (an old agent wrote to it before it saw the alias), `ar doctor` reports `alias_source_reappeared` and the same command sweeps it in.
- **Undo.** `merge-undo` restores the store exactly only when both project folders still hold exactly the files and bytes recorded when the merge finished, and every rewritten top-level file is unchanged. Otherwise it refuses and lists what changed. `--force` restores both projects anyway: the current files move into the backup folder and are never deleted, and top-level files stay as they are and are listed.
  - If the merge recorded `concurrent_writes`, a strict undo refuses (`concurrent_writes`) and names them, because it would drop them. `--force` keeps them: they move into the backup folder with the rest of the live folder and are listed under `not_restored` with their new path.
  - Undo merges in reverse order. While a later merge that names either project is in place, or did not finish after its backup (it can still resume), `merge-undo` refuses (`later_merge`), even with `--force`, and says to undo that merge first, or to resume it and then undo it.
  - Undo takes the same writer locks as the merge. If it stops part-way, `merge-log.json` records what it did and how to finish (`merge-undo <merge-id> --force`).
- **Exit codes.** 0 = done (or dry-run). 2 = refused: invalid slug, missing project, blocked, undo refused, writes during the merge (`concurrent_writes`, strict undo only), a later merge in place, a merge log that was edited (`corrupt_log`), the backup did not verify. With `--json` the error is `{ ok: false, error: { code, message, agent_instruction } }`. 1 = unexpected error. Re-run it; nothing was deleted.
- Backups are never deleted automatically. Remove `<root>/_merge-backups/<merge-id>/` yourself once you no longer need the undo. On a hosted server the backup counts toward the user's storage quota.
- **Extra names without a merge.** `ar project alias robotmem agentrecall` makes `robotmem` another name for the existing project `agentrecall`; nothing is moved. Agents that name `robotmem` read and write `agentrecall`, and `session_start` tells them the real name once.
  - Refused when `<name>` is itself a project (merge it instead), when `<target>` is not a project, when `<name>` already points somewhere else, and for invalid or reserved names. Adding the same alias again changes nothing. An alias of an alias is stored as its final project.
  - `ar project unalias <name>` removes an alias. An alias left by a merge needs `--force`: without it the old name would become a separate project again; to reverse a merge use `merge-undo`. Only an alias whose `merge_id` is `null` (or missing) in `project-aliases.json` counts as manual; any other value, even one that is not a valid merge id, counts as left by a merge.
  - `ar project aliases` lists manual aliases and the ones left by merges separately (`--json`: `kind: "manual" | "merge"`).

---

## Memory Architecture

Three layers — each adds depth, loaded on demand:

```
Layer 1  Claude AutoMemory    ~/.claude/projects/memory/     ← user profile, preferences
Layer 2  AgentRecall Palace   ~/.agent-recall/               ← project goals, decisions, corrections
Layer 3  Semantic (future)    vector store                   ← cross-project semantic search
```

The palace is selective — like a brain palace, it only holds what's worth remembering long-term. Items not accessed over time become dormant (not deleted) and resurface when triggered by context.

Full architecture doc: [`ARCHITECTURE.md`](../ARCHITECTURE.md) *(if present in your local install)*

---

## Troubleshooting

**Commands not showing up in Claude Code?**
Check `~/.claude/commands/` exists and the `.md` files are there. Restart Claude Code after installing.

**`session_start` / `session_end` tools not found?**
The MCP server needs to be running. Install: `npm install -g agent-recall-mcp` then add to Claude Code settings.

**Status board shows no projects?**
`~/.agent-recall/projects/` is empty — run `/arsave` in a session first to create your first project.

**Intention not captured after first save?**
It's extracted from your earliest conversation messages. If the session was pure Q&A with no project context, it won't fabricate one. Start a new session with a clear project brief and it'll capture it on the first `/arsave`.
