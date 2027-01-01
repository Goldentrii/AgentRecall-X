# Changelog

All notable changes to AgentRecall are documented here.
Detailed engineering rationale for each change lives in [UPDATE-LOG.md](./UPDATE-LOG.md).
Format: [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).

---

## [3.7.1] — 2027-01-01

Passwords no longer end up in note names or in the JSON stores, one project can be merged into another, the lesson index holds 2,000 lessons, and `session_end` accepts the save formats agents really send. All four packages 3.7.1 in lockstep.

**Before you merge one project into another, update every program that uses the store to 3.7.1 or newer and restart it:** the CLI, MCP servers and hooks. After a merge, the old project name forwards to the new one (an alias). Version 3.7.0 and older do not follow it: under the old name they see an empty project, without the merged project's rules, and save new memory into it.

### Added

- **A lesson can say how it relates to a stored one.** `session_end` insights accept `action` and `target` (the stored lesson's title). `new` saves a separate lesson even when the titles look alike, `confirm` strengthens the stored lesson under its own title, `update` rewords it, and `replace` retires it and starts the new one at one confirmation. The text before the last change is kept in `previous`: title and keywords in the insights index, title and evidence while the lesson is still in the awareness files (the top 20 and an archive of 50). If the target is unknown or ambiguous, the lesson is saved as new and the result says why. `update` and `replace` work only on global lessons and on lessons the project saved first; the oldest stored entry decides who that was. Over MCP the save card lists what happened under `⚠ Lessons`; the result of `sessionEnd` in core and the SDK has four new fields for it: `insights_updated`, `insights_replaced`, `insights_target_not_found` and `insights_target_not_owned`. Without `action`, similar titles are still merged by guess.
- **Merge one project into another, and keep the old name working (`ar project merge`).**
  - **First update every program that uses the store to 3.7.1 and restart it.** Version 3.7.0 and older ignore aliases: under the old name they find an empty project, without its rules, and write into it. Before going back to an older version, run `ar project merge-undo`.
  - `ar project merge <from> <into>` prints what it would do and changes nothing. Add `--apply` to merge. Every operation is listed: move, append, merge, rewrite, rebuild, keep-aside, skip. So are collisions, renamed correction ids, anything that blocks the merge, and the size of the backup (bytes and file count; on a hosted server it counts toward the user's storage quota). File names are printed with control and invisible characters escaped.
  - `--apply` first copies both projects and every top-level file it will rewrite to `<root>/_merge-backups/<merge-id>/`, and checks the copy byte for byte (one retry; a second mismatch deletes that copy and stops with nothing changed). Then it writes the alias `<from>` → `<into>`, waits two alias-cache periods, and merges in phases (journal, palace, corrections, pending, state card, digest, other files, top-level files, index rebuilds). Each phase holds the locks the normal writers of those files take, so a write that arrives during the merge waits instead of being lost. Files whose writers take no lock (palace `graph.json`, `behavior-policies.json`, `cwd-allowlist.json`, the state card, room topic files, skills, pipeline) are re-checked right before they are replaced: if one changed since the merge read it, the merge recomputes it from the new content (3 tries, then the step fails and a re-run resumes it), so the write is kept; only a write in the instant between that check and the rename can be lost.
  - Writes that land in the target while the merge runs (an agent saving through the alias) are detected: at the end every file in `projects/<into>` the merge did not produce is listed as `concurrent_writes` (in the result, the warnings, the text output and `merge-log.json`). They stay where they are; they are not in the backup.
  - Nothing is overwritten. An item that collides and has no merge rule goes to `projects/<into>/_merged-from/<from>/<path>`.
  - Specific rules:
    - a journal file with the same name gets the other body appended, under a provenance line;
    - palace entries are appended only when not already present;
    - a correction with the same rule is folded into the existing one (counters summed, outcome ledger mapped, so the merge adds no ledger divergence);
    - a correction or staged row whose id is taken gets the lowest free `-N`;
    - with two state cards, the newer one wins (`--state-card newer|from|into`);
    - the top-level files are updated: insights index, awareness, recency index, habits (including correction cites through the id map).
  - A failed phase is logged in `merge-log.json` before the error is raised. Re-running the same command resumes the merge. Every write and move is recorded before and after it happens (`ops-done.jsonl` in the backup folder), so a step that completed is never applied again, even when the target was written to in between; a source file is removed only while it is unchanged, otherwise it stays and is listed. If `projects/<from>` comes back later, `ar doctor` reports `alias_source_reappeared` and a re-run sweeps it in.
  - `ar project merge-undo <merge-id>` restores both projects byte for byte only when both project folders still hold exactly the files recorded when the merge finished (names and SHA-256) and the rewritten top-level files are unchanged; otherwise it refuses and lists what changed. With `--force` it restores them anyway: the current files move into the backup folder and are never deleted, and top-level files are left as they are and listed. If the merge recorded `concurrent_writes`, a strict undo refuses and names them (it would drop them); `--force` keeps them in the backup folder and lists their new path. Undo goes in reverse order: while a later merge of either project is in place, or stopped after its backup and can still resume, it refuses, even with `--force`. A `merge-log.json` that was edited is refused before anything moves. `ar project aliases` lists aliases and merges.
  - Hosted operators run the same commands as `agent-recall-server project merge|merge-undo|alias|unalias|aliases <uid> ...` inside one user's memory.
- **Extra project names without a merge (`ar project alias <name> <target>`, `ar project unalias <name>`).** Points a name at an existing project (for example `robotmem` → `agentrecall`) without moving anything; `session_start` tells an agent that names it the real project once. Refused when the name is itself a project (merge it instead), the target is not a project, or the name already points elsewhere; adding it again is a no-op. Removing an alias left by a merge needs `--force`; only `merge_id: null` counts as manual, any other value (even a malformed one) as left by a merge. `ar project aliases` lists manual and merge-created aliases separately.
- **Project aliases (`<root>/project-aliases.json`).** Every reader follows them:
  - an explicitly named project, at the slug level;
  - project paths, at the directory level;
  - hosted routing by last project and by recency;
  - the hosted activity records (mapped on read, never rewritten).

  `session_start` adds one line when the caller named an old project. The file is read defensively: an entry with an invalid slug is ignored, and a cycle, or a chain longer than 8, resolves to the name as given.

### Changed

- **`session_end` over MCP accepts the formats agents really send.** One lesson in the wrong format used to refuse the whole save: 124 of 393 recorded saves, and about 62 of their 263 lessons were never sent again. Lessons may now be plain text, use other field names (`insight`, `lesson`, `text`, `description`, `detail`) or lack evidence, keywords or a known severity; the gaps are filled from the lesson's own text, scrubbed first. `state` may be plain text or JSON text, and its fields may have the wrong type. Fields the state card does not have were dropped without a word, also in accepted saves; they now go to the journal, under `## State`. The completeness gate still sends fragments to review.
- **`session_end` advertises `usage` as a plain object.** Spelled out in full it was more than half of the tool's format, and agents stopped receiving the format the day after it was added. The same strict check still runs on the server.
- **The insights index holds 2,000 lessons instead of 200** (`INSIGHTS_INDEX_CAP`). The 200 were shared by all projects, so a full index gave up a lesson, usually another project's, for every new one.
- **Lesson recall ranks by rare words over title and keywords.** `recallInsights` searched only `applies_when` and `skill_tags`, by substring, and a common word counted as much as a rare one. It now scores title, `applies_when` and `skill_tags` with BM25. Severity adjusts the score by at most 1.2x (was 3x), the asking project by 1.2x, and each doubling of confirmations by 10 %. The `relevance` numbers are on a new scale.
- **Memory archive (download and import).** The download leaves out `_merge-backups/`. The import accepts `project-aliases.json`, but keeps an alias only when its source is not a project in the resulting memory and its target is one; dropped aliases are listed on the result page. A kept-aside file is judged by its path inside the old project (digests and raw transcripts stay out, corrections count as always-follow rules); a path with a second `_merged-from` level is refused.
- **Memory import: path gates ignore letter case.** On a case-insensitive file system `Digest/` is the same folder as `digest/`, so the import now refuses or gates every case variant exactly like the lower-case name: digests, raw transcripts (`journal/archive/raw/`), kept-aside folders (`_merged-from/`), the always-follow rule paths (`corrections/`, `personal/`, `palace/behavior-policies.json`, which need the rules opt-in), and secret folders such as `gh/`. An archive folder whose name only differs in case from one of these (for example `projects/<p>/Digest/` or `projects/<p>/Corrections/`), imported as an ordinary folder until now, is now refused or put behind the opt-in. Paths are stored exactly as written; the allowlists (`projects/`, `user/`, the top-level files) still match exact names only. The download leaves out the merge-backup folder in any letter case.
- **The `session_start` Portfolio tells you how far each project's state card can be trusted, and no project drops out of it.**
  - Who sees what: with the default `project: "auto"` (and on hosted auto-routing, which is not an explicit choice) the Portfolio is the full multi-line section as before: one line per active project, the current one marked ▶, with goal, next step and blockers. Only an explicitly named project gets the new compact variant (below).
  - Each project line now says when its state card is old: ` · ⚠ state Nd old` from 7 days (the same threshold as the State section), ` · ⚠ state Nd behind activity` when the latest session was saved 24 hours or more after the card was written (N = whole days of that gap), ` · no state card` when the project has sessions but no card. `Nd` after the slug still means days since the last activity. Sessions dated in the future are ignored. When any line or tail name carries ⚠, one line follows: verify the state card before relying on it. `PortfolioEntry` gains `card_age_days`, `stale`, `behind` and `behind_days`.
  - Past the 6-project cap, one line names the rest with their activity age and ⚠ where it applies (oldest last, at most 12 names, then `+M`), and the header counts every active project. New optional result field `portfolio_more`.
  - An explicitly named `session_start` used to drop the section entirely; it now gets one compact line, `🗂  Other projects (N): [slug] Nd · [slug] Nd ⚠ · …`, listing the other active projects only (the named one's own state card is already shown), at most 400 bytes. It appears when at least one other project is active. New optional result field `portfolio_compact`.
  - When two active slugs look like one project under two names (`agentrecall` / `agentrecall-x`, `akada` / `akada-web`, `agent-recall` / `agentrecall`; not `site` / `sitemap` or `novada` / `novada-proxy`), a line says so and asks the agent to read both before trusting either state (at most 2 such lines; in the compact variant they are the first thing dropped to stay within 400 bytes). New optional result field `portfolio_split_slugs`; the rule is exported as `looksLikeOneProject`.
  - A project merged into another is never listed under its old name, even when that folder came back, and sessions recorded under the old name count for the project it was merged into.
  - `buildPortfolio` keeps its signature; `buildPortfolioView` returns the shown entries, the overflow and the split pairs. Equal activity times are ordered by plain code-unit order. `STATE_CARD_STALE_DAYS` is exported from core. `lite` and `resume` modes are unchanged, and `session_start` still leaves the store byte-identical.

### Fixed

- **`check` no longer blocks an action over words like "owner" and "said".** A correction matched when the action shared any two words with it or with the note saved beside it. It is no longer a match when the only shared words are fillers ("said", "via", "always", ...) or "owner", "user" and "human" from the note. In the rule itself those three still count. Of 121 recorded checks, 8 blocked an action, 4 of them only for such words.
- **A password in a saved text no longer ends up in the names built from it.** The text itself was redacted, but names, tags and keywords were built from the raw text first. Saving "password: …" could leave the password, in lower case, in the file name, title, room and journal index, operation log, lesson keywords, correction id and digest index, and the optional cloud sync uploaded that name. This affected `remember`, `session_end`, `check`, captures, digests and phases, and the keywords the prompt hooks keep on disk. With `AGENT_RECALL_CLOUD_EMBEDDINGS=1`, `remember` also sent the raw text to the embedding API. The text is now redacted before anything is built from it. A name the caller gives (`topic`, `room`, `category`) is still used as given. Notes saved earlier keep their names: if you ever saved a password, change it, then rename or delete the note. Found through #23 by @buer5.
- **The export scrub no longer redacts the fraction of a `0.…` decimal as a card number.** A fraction that looks like one (for example `0.34237195288961925`) became `0.[REDACTED:pan]`, which is not valid JSON. 13 or more unbroken digits right after a lone `0.` are now left alone, so a card number written exactly there is no longer redacted. Not fixed: numbers of magnitude 1 or more, exponent forms and long integers can still be redacted, which breaks the JSON.
- **The fixture bench is green again.** 3.7.0 added `scope` to every exported correction, which changes the corpus hash, but the lock was not renewed. `corpus-v1.lock.json` and the pinned fixture baseline are re-pinned with `--update-baselines`. The fixture files, metrics and per-item results are unchanged, so the corpus stays `corpus-v1`.
- **A password after a tab or a line break is now redacted in the JSON stores too.** Lessons, corrections, the pending log and the alignment log were redacted only after they had been turned into JSON, where a tab is written as `\t`. The rules did not recognise that, so `password:<tab>…` in a lesson's evidence was saved in full in `awareness-state.json`. The same happened with a line break before the key and with a backslash inside a quoted value. The text is now redacted before it becomes JSON. Text saved earlier may still hold it, so if you ever saved a password, change it. Redacting takes longer this way: about 0.2 s instead of 0.05 s for each write of a full index of 2,000 lessons.
- **The outcomes ledger is redacted, and lesson evidence is redacted before it is cut.** `corrections/_outcomes.jsonl` stored its evidence as given. That text can quote the action described to `check` or a sentence from a transcript, so a password in it was saved. Lesson evidence was cut to 1,500 characters in `awareness-state.json` and to 600 in `awareness.md` before it was redacted, so the first half of a password at the cut could stay. Ledger lines saved earlier stay as they are.
- **A new lesson no longer merges into an unrelated one because of a few shared words.** In the insights index, "Hosted data must stay private" merged into a lesson about usage metrics, and "Docker" merged into any title that contains the word. Unless two titles have the same words, they now match only when they share at least 2 words that cover at least 60 % of the shorter title and 40 % of the longer one. Titles that differ in one word, such as "Use pnpm workspaces" and "Use yarn workspaces", still merge: save the second one with `action: "new"`.

---

## [3.7.0] — 2026-12-30

Native support for durable **Design Principles** (`kind: "principle"` + `tradeoff`), **Project Goals** (`StateCard.success_metrics`), **Agent Craft synergy** (user-scope export, `ingest-craft` outbox consumer, `hook-end` auto-ingest, weak-evidence trust gate), and the Phase 2 **overridden-principle** closed loop. All four packages 3.7.0 in lockstep.

### Added
- `CorrectionRecord.kind` now accepts `"principle"` with optional scrubbed `tradeoff`; principles are forced to `p1`, never block hard rules, reject hard-ban phrasing, and render under `📐 Design principles` with an independent 10-item / 1,200-char budget (`principles_more`).
- `StateCard.success_metrics` (`/project-goals`): durable per-project metrics (cap 6×160, carried forward across `session_end`, trimmed last under `STATE_CARD_FILE_CAP`, rendered immediately below `Goal`).
- Integrated `feat/v3.6.1-craft-synergy` (wave-3 + wave-4): `exportCorrections` all-projects export includes user-scope rules with `scope: "user" | "project"` and scrubbed `tradeoff`; `ingestCraftOutbox`, `ar corrections ingest-craft`, and Windows/POSIX `hook-end` safe-mode auto-ingest.
- Phase 2 closed loop: `CorrectionOutcome.kind = "overridden"` + `overridden_count` (never pollutes `recurrence_count`/`heed_rate`); `ingest-craft` supports `principle_override` and routes violated principles into `"overridden"`; `diagnosePhantomRules` flags `overridden_principle` only on ≥2 adjudicated overrides across distinct `(day, target)` pairs and surfaces them on hosted `/review`.

### Fixed
- **Owner approval gate integrity**: `proposalDigest` now binds `rule_kind` and `tradeoff` (legacy 2-tuple preserved for ordinary corrections); `cleanProposalText` + 400-char cap sanitize `tradeoff` on the agent path; hosted `/review` and operator CLI display `[Design Principle]` and `Trade-off:`.
- **`checkAction` blocking separation**: evaluates authoritative P0 matches across ALL hits before display capping and includes user-scope rules, so high-overlap non-authoritative principles can never displace a blocking P0 correction.
- **`habit-induction` collision**: skips `kind: "principle"` so principles are never flattened into project-wide habits without their trade-off.

---

## [3.6.4] — 2026-12-14

Agents on hosts without hooks load memory in every session; one project's saves no longer push out other projects' lessons. All four packages 3.6.4 in lockstep.

### Changed

- **Agents on hosts without hooks now load memory in every session, not only when they think they are resuming work.**
  - The MCP server's instructions for these hosts (Tier B: Codex, Cursor, claude.ai and other MCP clients) said to call `session_start` "when a session resumes prior work". Agents read a one-off question as not resuming anything and skipped memory, so approved rules were never shown to them.
  - The instructions now open with: before your first answer in every session, including one-off questions, call `session_start` and follow the HARD RULES and advisory rules it returns. The rest of the old text follows, shorter. `AGENTS.md` says the same, and the drift test rejects the old wording.
  - Measured with a new cross-vendor test (`scripts/eval/xvendor/`: a local 3.6.0 server, 3 approved rules, Claude Code and Codex, memory attached but not mentioned in the prompt, 12 runs per text):
    - old text: `session_start` called 0 of 12 times, rules followed 0 of 12;
    - the new sentence in the middle of the old paragraph: called 8 of 12, followed 7 of 12 (Codex called it 2 of 6);
    - the new sentence first (the shipped text): called 12 of 12, followed 12 of 12.
  - Small sample, two hosts: not a published rate. The order matters, and a test keeps the entry sentence first.
  - Cost: one `session_start` per session (about 90 tokens with no cards, about 1,070 with both cards at their cap).

### Fixed

- **One project saving many lessons no longer pushes out other projects' lessons.**
  - All projects of one memory share three capped lesson stores: the insights index (200), the awareness top list (20) and the awareness archive (50). When a store was full, it gave up the oldest lesson of whatever project, so a busy project emptied the others. In the 3.5.3 memory test project A kept 19 of 60 lessons after project B saved 240. The 3.5.4 save report named each evicted lesson but did not change which one went.
  - Now, among the lessons that may go (the index: lessons confirmed once; the top list: the lowest confirmation count; the archive: any), the project that owns the most lessons in that store gives one up, the saving project on a tie, then the oldest. A project that saves a lot now gives up its own lessons first. Project A now keeps all 60.
  - The top list also gave up the newest of its lowest-ranked lessons. In a list full of once-confirmed lessons, each new lesson of a save demoted the one saved just before it: a save of 3 lessons kept 1. A save now keeps all of them. A lesson brought back from the archive is no longer sent straight back.
  - Confirmed lessons still outrank fair share: the index never evicts a lesson confirmed twice or more to admit a new one.

## [3.6.3] — 2026-12-07

Lesson promotion fixes. All four packages 3.6.3 in lockstep.

### Fixed

- **Insight promotion no longer inflates confirmation counts.**
  - `promoteConfirmedInsights` runs at every `session_end`, including the hook-end save, and on every dream night.
  - It checked "already in awareness?" with a different rule than the one `addInsight` uses to merge, and when the two disagreed it merged anyway: +1 confirmation and a fresh `lastConfirmed` with no new observation.
  - Promotion is now add-only, and it decides inside the awareness lock. A lesson that already has a twin in the top list or the archive is skipped, even when two passes run at once. It is never merged, refreshed or resurrected.
  - A second run with no new data changes nothing.
- **One "same lesson?" rule on every path:** real observations, resurrection from the archive, demotion into the archive, and promotion.
  - **Exact match first.** Titles match on a normalized key in any script. Case, spacing, emoji, curly quotes, dash variants and surrounding punctuation are ignored. Operators and signs are kept: `C++` and `C#` differ, so do `==` and `===`, and `-1` and `1`.
  - **Titles mostly in Latin script** keep the 3.6.2 keyword rule. A title with fewer than 2 keywords matches only on the key, so one shared word no longer merges two lessons ("Check the docs first" / "Update the docs").
  - **Titles mostly in another script** (Chinese, Japanese, Korean, …) match only on the key, or when one title's words are fully contained in the other's. Lessons that share one English word or a sentence frame are no longer merged ("MCP 工具描述必须写清楚参数含义" / "MCP 服务器重启后客户端需要重新连接").
  - **A lesson and its negation are never merged** ("部署前运行测试" / "部署前不运行测试"; Korean 안, 못, 금지; Japanese ない). A real observation of a correction is stored as its own lesson, not folded into the lesson it corrects.
  - **Demotion into the archive** uses the same rule, so an unrelated archived lesson no longer absorbs a demoted one.
- **Promotion is bounded.**
  - **Full top list:** a lesson gets in only if its insights-index count is strictly greater than the weakest top lesson's confirmations.
  - **Order:** candidates go in descending count. Ties go to the most recently confirmed, then by title.
  - **Settles in one call,** even with a full archive (cap 50), so promotion no longer churns lessons through the archive.
  - **Reporting:** lessons left out are listed in `PromotionResult.held_back`. Archived lessons a promotion pushes off the archive are reported in `session_end`'s `insights_archive_dropped` and in its card.
- **Dream admission:**
  - A lesson that exists only in the archive is no longer reported as "present in awareness".
  - A lesson held back by a full top list is reported as "waiting for room". It is no longer rejected, and the night is no longer classed "filtered".
- **Shared evidence:** the text promotion writes into a lesson's evidence no longer counts as evidence two promoted lessons share.

### Changed

- **Promotion never brings an archived lesson back into the top list.** A new real observation of that lesson still does.
- **A promoted lesson starts at its insights-index confirmation count**, not 1. Each real observation still adds 1.
- **A weak archive match no longer resurrects the archived lesson on a real observation.** A weak match has a keyword ratio of 0.5–0.6 and no overlapping evidence. The observation is stored as a new lesson, as a weak top-list match already was. Strong matches still resurrect.
- **Chinese, Japanese and Korean restatements that substitute a word** are stored as separate lessons on a real observation, as in 3.6.2.
  - Promotion still skips them while the other lesson is in the top list, using 3.6.2's word-overlap check, which is kept for those scripts only.
  - That check also keeps skipping some unrelated same-frame lessons in promotion, as in 3.6.2. A real observation adds them.
- **Titles made only of emoji or symbols** are refused by the awareness quality gate, with reason `title_no_words`.
- **One-time upgrade burst.**
  - Index lessons that 3.6.2 had merged into an unrelated awareness lesson are no longer represented under the stricter rule.
  - On the first `session_end` or dream night after upgrading, each is promoted once at its index count.
- **Fresh lessons can still be displaced,** as in 3.6.2. A lesson saved at `session_end` enters the top list at 1 confirmation, and a waiting promotion candidate can move it to the archive in the same call.

### Added (`agent-recall-core`)

- `findAwarenessTwin(title, evidence, topInsights, archive)`: the one "same lesson?" decision, returning `{ where: "top" | "archive", idx } | null`.
- `isRepresentedInAwareness(...)`: a boolean wrapper around it.
- `buildAutoPromotionEvidence(indexedInsight)`: the evidence text promotion writes.
- `addInsight(newInsight, opts?)`: a new optional parameter of type `AddInsightOptions`, with fields `ifAbsent`, `ifRoom` and `initialConfirmations`. The defaults keep the previous behaviour.
- `PromotionResult.held_back` and `PromotionResult.archive_dropped`, each present only when non-empty.

---

## [3.6.2] — 2026-12-02

### Added

- **Agent resume (macOS / Linux): an interrupted task can be finished by another agent without redoing or skipping steps.** Requires the new hook registration printed by `ar hook-settings` (see Changed); with the old registration nothing below runs.
  - **Action log and end reasons.** Every side-effecting tool call records its intent before it runs and its result, failure or denial after it, in a local, secret-scrubbed, locked `0600` log per session (`~/.agent-recall/action-log/`, deleted 30 days after the session is finalized). The end reason (normal, interrupted, rate limit, killed mid-tool …) is inferred from it; the archive and session card are written by a detached finalizer once the session has really ended (SessionEnd, or the next `hook-start` after a kill), no longer on every Stop. Per-tool hooks use the light `ar-hook` entry.
  - **Redo guard.** PreToolUse blocks repeating an external effect a predecessor session already caused (e.g. the same deploy `POST`); a retry is allowed only after a verify against the same target. Commands outside the classifier's accepted Bash grammar fail closed.
  - **Resume briefing and task lease.** `session_start({mode:"resume"})` returns the handoff protocol, the VERIFY list and the task's last state; `claim:true` takes the task under a lease bound to the hook's session id (`release:true` drops it, `force` needs a reason). `/clear` hands the task over and `--resume` re-acquires it. Hosted refuses mode `"resume"`.
  - `session_start` without `mode:"resume"` returns output byte-identical to 3.6.1.

### Changed

- **Hooks: the README block is the `ar hook-settings` output.** On macOS and Linux, users of the 3.6.1 hook block should replace the whole AgentRecall block with it (renaming only the PreToolUse command to `ar-hook hook-pretool` without the PostToolUse entries leaves recorded actions open). The legacy `ar hook-pretool` stays an advisory that records nothing; on macOS and Linux its warning now triggers on the narrowed danger table (e.g. `rm -rf node_modules` no longer warns). A renamed MCP server needs `AGENT_RECALL_MCP_SERVERS` in the hooks' environment.
- **Windows keeps the 3.6.1 behaviour (decision #80: resume is macOS/Linux only).** Windows = 3.6.1 + stronger secret scrubbing (argv credential rows: `mysql -p…`, `--password=…`, `PGPASSWORD=…`, `curl -u user:pass`, `sshpass -p`, …) + the bounded stdin reader of `ar hook-pretool`. There, `ar hook-settings` prints the 3.6.1 hook block (keep it) and `session_start({mode:"resume"})` is refused with an `agent_instruction`.

### Fixed

- resume: a rate-limited agent's task can be handed over (`yielded`) without force; one claim decision shared by the pre-check, claim table and labels
- **Resume classifier (RB-1).** Interpreter scripts (python, node, ruby, perl, php, bun, deno, or `./FILE` with an interpreter shebang) written and run in the same command line are classified by their literal content, and keep the opaque-exec verdict when the content cannot be attributed. `NAME=literal` assignments (and `${NAME:-literal}` defaults) resolve variable-held script paths; a dynamic write plus a dynamic script path in one line is refused. `cp .env.example .env && source .env` (and other template names) is no longer refused. A `cd` before the first write keeps attribution; a file written under two spellings is never attributed.

---

## [3.6.1] — 2026-11-29

### Added

- **`session_usage_report` (MCP, `--full`, local stdio only) and `ar usage-report <transcript-dir> <session-id> [--json]`.** Token, cache and observed per-minute rate report for one Claude Code session and all its sub-agents, computed from the local transcript files (duplicate API responses counted once, `<synthetic>` rows dropped). Read-only; the transcript directory must be inside `~/.claude/projects` (or `AGENT_RECALL_TRANSCRIPT_ROOT`); never registered on the hosted server. The `--full` surface is now 7 tools (14 with `AR_EXTRAS=1`). Two intentional differences from the reference `usage_report.py`: a response with no `message.id`, `requestId` or `uuid` is counted individually (the script merges them all into one), and there is no since/until filter. Timestamps must be strict ISO-8601; a sub-agent walk cut by the file (5000) or depth (8) cap is flagged as `skipped.truncated` and in the table; lines over 32 MiB are skipped and counted in `skipped.oversized_lines`. The transcript directory is checked against the root before any file is touched (`transcript_dir_not_allowed`, `transcript_root_not_found`, `transcript_root_too_broad` for a filesystem-root `AGENT_RECALL_TRANSCRIPT_ROOT`, `transcript_dir_not_found`); UNC, `//`, `\/` and device paths and (on Windows) trailing-dot/space or `:` path segments are refused. Averages divide by the exact (unrounded) window like the script; only `window_minutes` is rounded. Walk caps: 5000 files, 2000 directories, depth 8, 2,000,000 responses (any cut sets `skipped.truncated`); more than 50 distinct models are reported as the top 49 plus one `other` row (`skipped.models_folded`), totals unchanged. Model names keep only letters, digits and `. _ - [ ]`, so `claude-sonnet-4-5[1m]` is unchanged while Bedrock-style `us.anthropic.claude-3-5-sonnet-v2:0` becomes `us.anthropic.claude-3-5-sonnet-v20`. All sums are clamped to the safe-integer range.
- **`session_end` takes an optional `usage` object**, to be passed only as obtained, unchanged, from `session_usage_report` or `ar usage-report <dir> <session-id> --json` (its `usage` field); never estimated, edited or invented. It appends a `## Usage` section to that day's journal entry. Omitted, nothing changes. An object whose `by_model` rows do not add up to its totals is refused at the MCP boundary (`usage_inconsistent`) and dropped with a non-fatal `usage_warning` for SDK/CLI callers. Accepted on every surface including the hosted server (via the CLI output). Not wired into the end-of-turn hook (follow-up).
- **`session_start` format `"hook"` for Claude Code `mcp_tool` hooks.** New optional inputs `format` (`"text"` default | `"hook"`), `hookEvent` and `hookSession`. Format `"hook"` returns the same briefing as `{"hookSpecificOutput":{"hookEventName","additionalContext"}}`, the only shape Claude Code injects from an `mcp_tool` hook (plain text is dropped). Claude Code runs a `settings.json` hook on every prompt (`once: true` is ignored there), so pass `"hookSession": "${session_id}"`: the first call of a session gets the briefing, later calls get `{}`. A `SessionStart` entry with `"matcher": "compact"` reloads the briefing after compaction. Hook output is capped at 9,500 characters (Claude Code saves anything over 10,000 to a file and shows only a preview): sections are cut in the usual order and, when the P0 hard rules alone do not fit, the lowest-ranked ones go last, their number is printed after the memory fence and the agent is told to call `session_start` (text) to load them all. Default text output is unchanged. Setup in `docs/hosted-server.md`.
- **Rules flagged for review (hosted `/review`).** Rule diagnostics gain three flag-only classes: `agent_speech` (an agent's own sentence captured as a rule, e.g. "Let me set up …"), `version_pinned` (a one-release decision such as "Keep it a patch: 3.4.36") and `fragment` (a context-free judgment such as "A small version is enough."). `/review` lists flagged rules read-only with a suggested rewrite, and `/connect` shows their count (flagged rules are no longer also counted as holding, failing or not yet surfaced). Flagged rules are still delivered exactly as before; a rule the owner approved at `/review` is never flagged.

### Changed

- **One project-slug grammar for local and hosted.** Project directories follow `[a-z0-9][a-z0-9_-]{0,63}` everywhere (core, hosted tenant paths, trial, import, `project: "auto"` routing), defined once in core; local input may use upper case and `.`, which are folded on write. **Breaking for callers:** an explicitly passed project name with spaces, a list, or more than 64 bytes (previously accepted and normalized) is now rejected with an error, before any folder or cwd-allowlist write, with a hint naming the existing slug to use when it already exists; an auto-detected name that only differs in shape (`My App` → `my-app`, a folder name over 64 bytes) is normalized. Existing `foo.md`, mixed-case and over-64-character project folders stay readable; nothing is renamed on disk. Hosted import imports a non-conforming project name under its normalized slug (`AgentRecall/` → `agentrecall/`) and lists each mapping on the result page, labelled when it merges into another project of the archive.

### Security

- **Raw transcript archive is scrubbed for secrets at write time.** `archiveSession` runs the strict secret scrub before a raw dump touches disk and records `secretsRedacted` in its frontmatter (owner decision 2026-11-27: the "byte-identical on disk" rule no longer holds for secrets; prompt-injection tags, PII and high-entropy ids are still left for the read-boundary scrub). If the scrubber fails, the dump is rescanned line by line and a line that cannot be scanned is replaced by a stub.
- **Hosted import scans every file for secrets.** An always-follow rule file (including `user/**`) holding a secret is refused; any other file is imported with the secret replaced by a placeholder and charged at its new size; a file that cannot be scanned is refused. Large files are scanned in a worker thread. The raw transcript tier (`projects/<name>/journal/archive/raw/**`) and secret-named folders and files are never imported, and the `/connect` pack commands leave them out too. The result page shows counts only, never a secret or the name of a refused file.
- **`ar hygiene --scrub-raw` cleans raw transcripts saved before this release.** Dry-run by default (counts only, never prints a value); `--apply` redacts secrets in place, which cannot be undone for the secret values.
- **Secret scrubbers keep JSON valid and stay bounded.** No scrub row breaks a serialised JSON string (`.json` that does not parse is scrubbed as JSONL); every secret-scrub row is bounded, so a long base64 run (an image data-URI in a transcript) no longer overflows the regex stack and gets a legitimate file refused; JWTs up to 16 KB are caught; prompt-injection tag openers are neutralised after null/bidi characters are stripped, including `< /name`.

### Fixed

- **Hosted: one project, one spelling.** On the hosted server an explicit `project` such as `"AgentRecall-X"` kept its case, so it became a second project directory next to `agentrecall-x` (the server's file system is case-sensitive). The mixed-case directory was invisible to hosted routing and `/review`, and an eviction of the project's own lesson was reported as "another project's". Hosted project names are now trimmed and lowercased before any use; a name that is still not a hosted slug (`a-z`, `0-9`, `-`, `_`, 1–64 characters) is refused (with a suggested slug where one can be derived, never for a list of projects or a name that would have to be cut) instead of creating a directory. `"AUTO"` or a blank name routes like `"auto"`. Local resolution keeps the case it is given. **Existing mixed-case hosted directories are not moved by this change;** until they are migrated, their content is not reachable under the lowercase name.
- **Lessons are filed under the resolved project.** `remember` passed its raw `project` argument to the lesson store, so a lesson could be filed under the literal name `auto`, or under a second spelling of the project. It now uses the resolved slug, as `session_end` and `check` already did; a staged (unclaimed) resolution files the lesson as global. The lesson index now compares project names without regard to case (eviction reports, contributor lists, the same-project recall boost, the handoff's top insights).
- **Every tool's `project` argument is bounded at the schema:** at most 100 characters, no `/`, `\`, `..` or control characters. Core's own checks still run after it. The character check runs on the server and is not published as a JSON Schema `pattern`, so strict clients that reject unsupported patterns still see every tool.
- **The Windows (PowerShell) pack command works when Git's GNU tar is first on PATH.** It now prefers Windows' own `tar.exe`, passes `--force-local` to GNU tar (which otherwise reads `C:\…` as a remote host), and exits with tar's error instead of reporting success when nothing was packed.
- **`/connect` pack commands work for large user ids.** They write owner/group 0, so packing no longer fails for users whose uid is above 2,097,151, the most a ustar header can hold (GCP OS Login, LDAP).
- **Import (add mode) charges only files it will write.** Files of the archive that already exist in your memory are skipped as they arrive (add never overwrites) and cost no storage quota, so re-importing the same memory near your quota no longer fails with "Not enough space"; it reports every file as already present ("Everything in this archive is already in your memory"). A genuinely new file that does not fit is still refused while streaming.
- **Import explains a rules-only archive.** When every memory file in an archive was an always-follow rule skipped because "Also import always-follow rules" was not ticked, the 422 page now says so (with the count only) and tells you to tick the box, instead of "not part of an AgentRecall memory". Other files left out of the same archive (too large, unsafe path, link, duplicate or secret) are counted in that message, which then no longer calls the rules the only memory files.
- **Hosted cards-mode `session_start` no longer calls an existing memory new.** A project that has journals (live or archived), capture logs or palace notes but no rules and no state card now gets "No rules or state card yet … use recall to search it", with how to add rules (`check`) and the state card (`session_end`). "No memory yet … this is a new AgentRecall memory" is shown only when the project has no memory files at all.
- **A/B experiment: P0 hard rules are never suppressed.** The OFF arm (`AR_AB_ENABLED=1`) used to hide every correction, P0 included. P0 hard rules now render in both arms (and their `retrieved` outcome is recorded, since they were shown); the OFF arm still drops the P1 advisory block, `rules_more`, habits, the pending count and the correction-derived KPI surfaces (watch_for, predicted_risks, blind_spots, mirror, alignment, recognition tendencies). The ledger's `injected_count` now counts the P0s shown in the OFF arm.

## [3.6.0] — 2026-11-28

### Upgrade notes — read before upgrading

All four packages (`agent-recall-core`, `agent-recall-mcp`, `agent-recall-sdk`, `agent-recall-cli`) move to `3.6.0` in lockstep. No MCP tool, CLI command, flag, export or environment variable was removed or renamed, and existing local (`~/.agent-recall`) and hosted (`<dataDir>/tenants/<uid>`) stores work without manual migration. A downgrade to `3.5.4` still reads project memories, owner cards and project-scoped corrections unchanged (`user/` global rules and `user/habits.json` are simply ignored by older versions).

### User-first cross-project memory (`scope: "user"`)

- **Cross-project global rules (`user/corrections/`).** `check(correction, scope: "user")` records rules that apply across every project in your memory (`<root>/user/corrections/`, staged at `<root>/user/corrections/_pending/` on hosted servers until approved). At `session_start`, active user-scoped rules merge ahead of project rules (`[global]` tag; identical normalized rule text deduplicated with global winning).
- **Full P0 + P1 advisory rendering.** `session_start` renders all active P0 hard rules without a 10-rule cap and adds an `ADVISORY RULES (P1 — situational)` section (up to 15 rules, capped at 2,400 chars) annotated with trigger hints so situational guidance reaches hookless MCP clients (Claude Code HTTP, Codex, Cursor, claude.ai) without requiring local hooks.
- **Hosted `/review` and operator CLI support for global rules.** `/review` displays a prominent `GLOBAL · ALL PROJECTS` badge on user-scoped proposals; `agent-recall-server corrections list|approve|reject` accepts `--scope user`. Tar export (`POST /connect/download`) and tar import (`POST /connect/import`) round-trip `user/**` alongside `projects/**`, gated by the existing "Also import always-follow rules" opt-in.

### Portfolio panorama, smart routing & `/connect` Owner card editor

- **Portfolio radar at `session_start`.** When a memory holds multiple active projects, `session_start` includes a compact `Portfolio (other active projects — 1 line each)` block (up to 6 recently active projects, <= 600 bytes, fenced via `fenceMemory`) so an agent knows what else you are building without cross-contaminating project state.
- **Context & credential-aware hosted routing.** When a hosted MCP call omits `project` or passes `"auto"`, the server resolves the target project deterministically (`explicit` -> `context` keyword overlap against existing project slugs -> `credential` `last_project` -> `recency` within 7 days -> `none` / `_unclaimed`) and echoes `routed_by` in the response instead of blindly dumping unrelated work into `main`.
- **Online Owner card editor (`/connect/identity`).** Signed-in owners can write and update their cross-project `identity-card.md` directly from `/connect` (CSRF + same-origin + session-gated, Bearer tokens refused with 403, secrets and >1,600-char bodies rejected without touching disk). Connected agents receive the updated `Owner (identity card vN)` immediately on their next `session_start`.

### Habit induction (`user/habits.json`)

- **Cross-project working habits.** `induceCandidateHabits()` scans cross-project evidence (`proof_count`, insights, session cards) and stages candidate imperative habits (`do <= 120 chars`) only when supported by at least 2 independent `(day, project)` citations, preventing single-turn preferences from polluting global memory.
- **Owner-gated habit approval.** Hosted `/review` renders a dedicated **Proposed habits** section (`/review/habit/approve`, `/review/habit/reject`); active habits (`<= 7`, capped at 600 bytes) render under `Habits (working defaults across projects)` at `session_start`.

### Measurable learning curve & phantom rule diagnostics

- **Human-grounded re-correction signal (E3).** When an active rule is restated or re-corrected via `check()`, it records an adjudicated recurrence (`owner-recorrection:<id>`, `recurred_verified`) rather than treating hookless silence as proof of compliance.
- **Re-correction Learning Curve & 95% Wilson intervals.** `computeLearningCurve()` groups surfaced sessions into buckets of 5 and computes both the adjudicated re-correction rate `R(n)` (with two-sided 95% Wilson score confidence intervals) and new-rule arrival rate `N(n)`, Honest-gating below 5 surfaced sessions (`sufficient: false`) instead of fabricating points.
- **Phantom rule diagnostics & `/connect` SVG panel.** `diagnosePhantomRules()` classifies `failing`, `undelivered`, `truncated_legacy`, `silent` and `stale` rules (emitting deterministic `rewrite_hint` guidance without auto-demoting owner-approved rules), and `/connect` renders a zero-JS, strict-CSP 3-column **Rule health & learning curve** SVG panel (`Holding` / `Still recurring` / `Not yet surfaced`).
- **Hosted hygiene & idempotency.** `session_end` idempotency keys are tenant-scoped with bounded LRU eviction (`MAX_LIVE_IDEMPOTENCY_ENTRIES = 4,096`); hosted MCP derives stable per-credential `session_ref` keys (`mcp-<16 hex>`) with a 2-hour idle window; first-run onboarding text now teaches `check(correction=...)` accurately instead of `remember`.

## [3.5.4] — 2026-11-21

### Upgrade notes — read before upgrading

All four packages move in lockstep. No tool, command, flag, export or environment variable was removed or renamed. Nothing needs a manual migration, but three kinds of file are rewritten automatically, so a store kept under git will show diffs: an unedited `MANIFEST.md` v1 becomes v2, correction and lesson files saved with a BOM or as UTF-16 are saved back as UTF-8, and `insights-index.json` becomes mode `0o600`. The rule items below have more detail under "Fixed"; the manifest and lesson items are described in full here.

- **Rules are stored and shown whole.** `check()` no longer cuts a rule to its first sentence and 100 characters, and HARD RULES no longer cut at 120. A rule over `RULE_STORE_MAX` (300 characters) is refused with an instruction to split it, and nothing is written; a hosted server keeps its 200-character proposal cap. Records written by older versions are shown whole from their stored `context` at read time (nothing is rewritten). Only hand-edited, imported or harvested rules over `RULE_RENDER_MAX` (400) are cut, with a visible `…`. HARD RULES get longer for projects with long rules; the published 87-token median is unchanged.
- **`SessionStartResult.corrections[].rule`, `check(action)` `matching_corrections[].rule` and `ar cold-start` carry the whole rule** (SDK and JSON). `corrections[].context` no longer repeats the rule. `ar cold-start` returns up to 50 P0 rules (it was 5), each `context` cut at 300 characters.
- **Correction ids:** a new rule whose id is taken gets `-2`, `-3`, ...; a rule with no Latin letters gets `YYYY-MM-DD-r<8 hex>` instead of `YYYY-MM-DD--`. Existing ids do not change. An identical rule restated on the same day merges (`proof_count` +1), and a whole restatement of a rule stored cut merges into it.
- **A rule is one line:** line breaks and control characters in a rule become spaces.
- **Files saved by Windows PowerShell are read again.** A correction or lesson file with a UTF-8 BOM or in UTF-16 (LE/BE, with a BOM) is read; **a rule you had disabled by breaking its file this way becomes active again**. A correction or lesson file that is rewritten is saved as UTF-8 without a BOM; for P0 rules that happens at the first session start of the day, for lesson files at the next lesson save.
- **`MANIFEST.md` v2: the lesson files are primary data.** Up to 3.5.3 the store's `MANIFEST.md` listed `insights-index.json`, `awareness-state.json`, `awareness-archive.json` and `feedback-log.json` as "regenerable; safe to delete". Nothing rebuilds them: they are the only copy of your lessons and recall feedback, and an agent or restore that followed the manifest lost every lesson. New stores get `manifest_version: 2`, which lists the four files in the `sync` row and says never to delete them. An existing manifest is upgraded in place only when its generated v1 lines are unedited, and only at the next raw-session dump (the Claude Code Stop hook or an explicit save) or when you run `ar repair --apply`. Only those lines change; the rest of the file, its line endings, any BOM and `generated_by` are kept. `session_start` never writes it. A manifest you edited, one that mixes CRLF and LF line endings, or one re-saved as UTF-16 is left alone, and `ar doctor` warns about it: move the four files from the `regenerable` row to the `sync` row yourself.
- **New `ar doctor` check `manifest_lesson_files`.** It warns while `MANIFEST.md` still lists a lesson file as regenerable, or cannot be read as UTF-8 text. Because the doctor runs on every `session_start`, a store with a v1 manifest shows `⚠ store-doctor: WARN — manifest_lesson_files[warn]` on every session start until the manifest is upgraded (and, for a manifest you edited, until you fix it by hand); on hookless hosts (Codex, Cursor) run `ar repair --apply` once. `ar repair` reports the step as `manifest` (`would_upgrade`, `upgraded`, `edited`, `current`, `absent`, `unreadable` or `failed`), and `runStoreDoctor()` now returns 6 checks.
- **`session_end` and `remember` report what happened to each lesson.** Before, `session_end` counted "added" and "confirmed" from a pre-pass over the insights index and replied `1 added` even when the lesson was merged into another one, replaced by an archived lesson, or refused by a full index. The counts now come from what awareness and the index actually did, so **`insights_added` can be lower than before for the same input**. New optional `SessionEndResult` fields, each present only when non-empty: `insights_merged`, `insights_resurrected`, `insights_demoted`, `insights_archive_dropped`, `insights_evicted` (with the evicted lesson's `projects` and `other_project`), `insights_not_indexed` and `insights_rejected`. The card adds a `⚠ Lessons` block when any of these happen; it quotes stored lesson titles, so it is fenced like other retrieved memory. `remember()` on the lesson route returns the same report as `lessons` and `lesson_warnings`, its `entry_indicator` says `insight merged` / `confirmed` / `resurrected` / `not indexed` / `rejected` when nothing was added, and the MCP `remember` reply prints the fenced notes. `awarenessUpdate()` returns `lessons` plus per-lesson `indexed`, `merged_into`, `resurrected`, `demoted`, `archive_dropped` and `evicted`; `addInsight()` gains optional `resurrected`, `demoted` and `archive_dropped`; `addIndexedInsight()` takes an optional `{ onEvict }`. When a lesson write fails part-way through a batch, `session_end` still reports the lessons stored before the failure, next to `awareness_error`. Nothing is renamed or removed. An eviction is reported only to the agent whose save caused it; nothing is recorded for the project that lost the lesson.
- **`insights-index.json` is written atomically and owner-only.** It is now written to a unique tmp file and renamed into place, so a crash can no longer leave a torn index (which the next save read as empty and overwrote, dropping up to 200 lessons). A writer killed between the two steps leaves an `insights-index.json.tmp.*` file; the next index write removes such files once they are a minute old. On POSIX the file is now mode `0o600` (owner read/write only), like the session cards; a tool that reads it as another user needs that user's access.

### Hosted website

- The home page at `/` is now the blueprint page: the distance between you and your agents drawn as a figure, two ways in, how it works, one measured example, a clients table and a link to the film. It has no script, and its content security policy now says `script-src 'none'`.
- Three parts of the home page now respond to you without any script: pick a situation and step through a correction, flip a switch to see a session with and without AgentRecall, and open the three drawers of what every agent starts from (rules, you, project). They are plain radio buttons, a checkbox and `<details>`, so every panel's text is in the page and its content security policy still says `script-src 'none'`.
- The scroll film moved to `/film` (still with its five plates). The home page links to it.
- If the home page assets are missing or fail the load checks, the server logs one line and serves the classic home page; if the film assets are missing, `/film` returns 404.

### Fixed

- **Hosted sign-in from Claude Code, Cursor, claude.ai and ChatGPT works again for returning accounts.** When GitHub or Google skipped its consent screen (an account that had already approved the app), the browser blocked the last redirect back to the client because the sign-in page's content security policy (`form-action`) did not list the client's callback. The sign-in code never reached the client, and a second click on "Continue with GitHub" showed "This sign-in request is no longer valid". The sign-in page and its retry page now allow the client's registered callback in `form-action`: its origin (for example `http://localhost:44453`, `https://claude.ai` or `https://chatgpt.com`), or its scheme for a custom-scheme callback (`cursor:`). A callback on an IPv6 literal (`http://[::1]:…`) cannot be named in a content security policy, so for those clients the two pages send no `form-action` (they still have no script and one form, posting to this server). Other OAuth pages have no form and send `form-action 'self'`.
- **A second rule recorded on the same day can no longer erase the first.** A correction's id was the date plus the first 30 letters and digits of the rule, so two different rules with the same opening shared one id, and the next update by id (the session-start bookkeeping, `ar corrections retier --write`, a retract) wrote one rule over the other while every reply said `recorded: true`. A rule with no Latin letters (pure Chinese, for example) had an empty slug, so every one recorded on a day got the id `YYYY-MM-DD--`. New ids are now unique in the project: a taken id gets `-2`, `-3`, ... (retracted records count as taken), and a rule with no Latin letters gets `YYYY-MM-DD-r<8 hex>`. Existing ids are unchanged.
- **An identical rule restated on the same day merges** into the existing record (`proof_count` +1) instead of becoming a second record with the same id.
- **Rules are stored whole.** `check()` used to store a rule as its first sentence cut to 100 characters, so a second sentence or a clause after character 100 was never shown, and agents never followed it. The whole rule is now stored. A rule longer than `RULE_STORE_MAX` (300 characters, exported) is refused with an `agent_instruction` to split it into separate rules, and nothing is written. On a hosted server the existing 200-character proposal cap still applies, and the staged proposal now carries the whole rule.
- **Rule and lesson files saved by Windows PowerShell are read again.** Stock Windows PowerShell 5.1 saves `Set-Content -Encoding UTF8` with a byte-order mark and `Out-File` as UTF-16; such a correction file failed to parse and was skipped without a word (gone from HARD RULES, `check(action)`, the pre-tool hook and `ar corrections export`), and such a lesson file (`insights-index.json`, `awareness-state.json`, `awareness-archive.json`) was read as empty. Files in UTF-8 with or without a BOM and UTF-16 LE/BE with a BOM are now read. A rule you had disabled by breaking its file this way becomes active again. A rewritten correction file is saved as UTF-8 without a BOM; for P0 rules this happens at the first session start of the day (the retrieval bookkeeping rewrites the file), so a store kept under git shows that change.
- **Every rule is shown whole.** HARD RULES lines were cut again at 120 characters when rendered, so no rule over 120 characters was ever shown whole. That cut is gone in session start (cards and full), `check(action)` (`matching_corrections[].rule` and the warning), the pre-tool hook's warning (it cut at 100), `ar cold-start`, the handoff, the per-prompt instinct warning, recognition, blind spots, `ar sync-memory` and the `ar corrections retier` candidate listings. A rule longer than `RULE_RENDER_MAX` (400 characters, exported; only hand-edited, imported or harvested records can be that long) is cut at a word with a visible `…`.
- **Rules that 3.5.3 stored cut at 100 characters are shown whole too.** Their whole text was kept in the record's `context` (rule, then `Why:` and the evidence), so `fullRuleOf()` (exported) derives the whole rule at read time when the stored rule is the start of that text. Nothing on disk is rewritten, and a downgrade shows the old cut text again. `SessionStartResult.corrections[].rule` (SDK and JSON) carries the derived text. Recording the whole text of such a rule again now merges into the old record (`proof_count` +1) instead of adding a second rule.
- **`ar cold-start` returns every active P0 rule** (up to 50), ranked, instead of the first five; each rule's `context` is cut at 300 characters.
- **A rule is one line.** Line breaks and control characters in a rule become spaces when it is stored and when it is shown, so a rule cannot add lines of its own to the HARD RULES block.
- **A restated rule merges only into the record it matches.** In a store that already held two records with one id (written before this release), restating the second wrote the merged record into the first one's file. The merge now writes only to the file that holds exactly that record, and adds a new record when it cannot tell which one it is.
- **Session cards are written once, without a false hook failure.** When two writers saved the card for the same session at once (the Stop hook and the end-of-session rescue), the second could rename its file over the first while a reader held it, and Windows answered `EPERM`: the card survived, but the save recorded a `session-card-write` hook failure and left a `.tmp.<pid>` file next to the card. Cards (and staged cards for unclaimed sessions) are now created with an atomic create-if-absent; the second writer is a no-op that reports 0 bytes, and its temporary file is always removed.
- **Hook health no longer warns about old failures.** The session-start line `⚠️ AgentRecall: N hook failures (24h)` and `ar health` used the count saved when the last failure was written, so one failure kept warning on every session start for days. `readHookHealth()` now counts the failures in `hook-health.jsonl` against the current time; when that log cannot be read or has no valid rows, it uses the saved count only while the last failure is less than 24h old. With nothing in the last 24h, session start prints no warning and `ar health` prints `✓ hook health: no failures in the last 24h.` followed by the last failure.

## [3.5.3] — 2026-11-14

All four packages 3.5.3 in lockstep. This is a large release under a patch number: read "Upgrade notes" first.

### Upgrade notes — read before upgrading

- **`session_start` returns less by default.** The default is now `mode: "cards"`: the owner card, HARD RULES (P0 corrections and behaviour policies), the project state card and a one-line pending-review count. Insights, rooms, recent activity, `watch_for` and continuity are no longer loaded unless you ask for them. To get the previous output: pass `mode: "full"` on each MCP call (or `verbose: true` for full JSON), `{ mode: "full" }` in the SDK, or set `AGENT_RECALL_SESSION_START_MODE=full` for `ar hook-start`. That variable does not affect the MCP tool: there is no setting that restores the old MCP default, the mode is chosen per call.
- **SDK callers: `sessionStart()` changed shape by default.** `insights`, `active_rooms`, `cross_project`, `recent_captures` and `watch_for` are `[]`, and `resume`, `pipeline` and `alignment` are `null`, unless `{ mode: "full" }` is passed. Nothing throws: code that reads those fields silently gets nothing. `fencedText` is now the rendered text, not a fenced JSON dump.
- **`ar hook-start` prints a different format** (see Changed). Anything that matched the old `Project:` / `🚨 P0 rules` / `💡 Awareness insights` / `🏛️ Palace rooms` markers must be updated.
- **Rendered `session_start` text is capped at 16,384 bytes** in cards and full mode (lite is already at most 500 tokens) (`AGENT_RECALL_SESSION_START_MAX_BYTES`); HARD RULES always survive the cap.
- No tool, command, flag, export or environment variable was removed or renamed. The on-disk store needs no migration, and a downgrade to 3.5.2 reads everything it read before.
- `agent-recall-mcp` is larger: it now also contains the hosted server (`agent-recall-server` bin, the `express` dependency, and about 470 KB of website images). The stdio entry point does not load any of it.

### Hosted server (new)

One hosted AgentRecall that any MCP agent connects to with one URL: `https://agentrecallx.com/mcp`. On agentrecallx.com it is free and sign-up is open to any GitHub account; a self-hosted server is invite-only unless its operator sets `AR_OAUTH_SIGNUP=open`. Self-hosting: `docs/hosted-server.md`.

- **`agent-recall-server`**: Streamable HTTP MCP server with one isolated memory per user, static tokens and OAuth 2.1 sign-in with GitHub or Google (dynamic client registration, PKCE), per-user storage quota and rate limit (#49, #50).
- **Website**: home page, `/connect` dashboard with your ID and copyable connect commands, `/local`, and plain-text instructions for agents at `/connect.md`, `/local.md` and `/llms.txt`. Strict CSP, no third-party requests (#57). The home page is a scroll-driven film about Intelligent Distance (#64).
- **"Your agents"**: the dashboard lists every agent connected to your account and when it was last active (#59).
- **Memory import**: upload a local memory archive to your hosted account from `/connect`, with add or replace, a 7-day trash for replaced data, and rule files imported only when you opt in (#60).
- **Deploy kit** (`deploy/hosted/`): one-command install on Ubuntu, a restricted deploy key that can only deploy a reviewed commit of main, alias domains and `domain-switch.sh` (#55, #63).
- Privacy policy (`PRIVACY.md`) and `AR_PRIVACY_URL` (#52).
- `/privacy` renders `PRIVACY.md` on the site itself (the build ships a copy; the page answers 503 if it is missing), `/support` lists the contact address the policy names, GitHub issues and the Telegram group, and every site page links both in its footer. The OAuth redirect allowlist adds ChatGPT's two connector callbacks from OpenAI's Apps SDK docs (#76).
- **Daily usage counts and error alerts** (#81). The server keeps one file of totals per UTC day under `_server/stats/` (MCP requests, tool calls per tool, distinct active users counted in memory, sign-ups, newly connected agents, errors by type and route class, latency p50/p95, views of the site's own pages, and referring sites from a fixed list, anything else counted as `(other)`), kept 400 days. No user id, token, query string, IP address, user agent or memory content is written. `agent-recall-server stats [--days N] [--json]` prints them; the deploy key gains a `stats` request. Error alerts go to the operator's Telegram chat only when `AR_ALERT_TELEGRAM_BOT_TOKEN` and `AR_ALERT_TELEGRAM_CHAT_ID` are set: error kind, count, route class, code location, version and time, rate-limited, never user data. `PRIVACY.md` describes both ("no third-party analytics"). Details: `docs/hosted-server.md`.

### Security

- **Hosted server: agents can propose corrections but not activate them (owner gate).** `check`'s structured `human_correction` used to write straight to the active ledger, so anyone holding a tenant's token, or steering an agent that does, could plant a P0 that every other agent of that tenant loads at `session_start` under "HARD RULES (always follow, no exceptions)". Every hosted MCP request now runs with `TenantContext.stageAgentCorrections`: the structured form (and `pending_id` promotion) is staged as `check_structured_unconfirmed` and answers `status: "staged"`; staged text is loaded nowhere and `session_start` shows only a count. Activation is operator-only: `agent-recall-server corrections list | approve <id> --uid <uid> | reject <id> --uid <uid>` (new core export `confirmPendingCorrection`, which refuses to run inside an agent channel, also when a tenant scope is nested in one). A proposal row is immutable, its id ends in a 128-bit digest of its content and a staged row is never overwritten, so an id always activates exactly the text `corrections list` printed, at the listed severity; a re-submission that differs in any way is a separate row. `corrections list` prints counts per user, and full proposals only with `--uid` (capped by `--limit`, default 20). Proposal text is reduced to visible characters and capped (rule 200, why 600) before staging. In an agent channel `check` no longer records `delta` (it fed `watch_for` and auto-promoted insights) and cannot discard or replace a proposal that awaits the owner. Local stdio installs are unchanged. Not covered: the agent-written state card. Docs: `docs/hosted-server.md` "Corrections need the owner".

### Added

- **Tool annotations on every MCP tool.** Each tool now declares `readOnlyHint` / `destructiveHint` / `openWorldHint`, classified by what its handler really writes: `session_end`, `remember` and `digest` can replace earlier data; the others write but never replace what you saved. `session_start` and `recall` are read-only (see Changed); every other tool writes. Clients no longer have to assume the worst case (#62).
- `server.json` declares the hosted remote endpoint alongside the npm package, and a test pins it to `package.json` so the MCP Registry entry cannot go stale again (#61).
- First-run guidance: a new hosted memory tells the agent what to ask the user and save first; hosted tools name the page where the owner reviews staged corrections (#58).
- **Hosted server: owners approve their own corrections at `/review`.** With OAuth on, a user signs in with GitHub/Google in a browser (same apps and callback URL as the MCP sign-in) and sees only their own `ready` proposals in full, with Approve / Reject. Activation goes through `confirmPendingCorrection` / `resolvePendingCorrection` as the owner, only for rows `readStagedProposal` accepts, so the digest-bound id activates exactly the text shown. MCP tokens (`ar_`/`aro_`) cannot use it: the page trusts only its own 30-minute `HttpOnly; SameSite=Lax; Path=/review` session and refuses any request with an `Authorization` header. CSRF token per session, `Sec-Fetch-Site`/`Origin` checks, strict CSP / `no-store`, full escaping, single-use browser-bound sign-in state. Off without OAuth; the operator CLI is unchanged. `corrections list` now prints `applies_when` as JSON. The owner gate also caps `applies_when` (at most 8 entries of at most 60 characters; refused, not truncated), and `readStagedProposal` refuses a row over any cap: a row staged before this change with a longer `applies_when` turns from `ready` into `incomplete` (reject it, or have the agent re-submit it within the caps). `listPendingCorrections(project, { strict: true })` throws on a read failure instead of returning `[]`. Docs: `docs/hosted-server.md` "The review page".
- Identity card `<root>/identity-card.md` (≤1,600 chars, versioned, personal tier, never synced). Created and replaced only via `ar identity init` / `ar identity set <file>`; `ar identity show` prints the stored file (frontmatter + body, fenced) and that output feeds straight back into `set`, which drops the fence lines. Over-cap, secret or NUL-laden (UTF-16) bodies are rejected, and `version:` must be a plain integer (anything else reads as a malformed card). `session_start` returns it as `owner` and renders it first, inside the fence.
- State card `projects/<slug>/state-card.md` (Goal, Open decisions, Blockers, Next, Pointers, Last session; ≤2,400 chars). Every non-hook `session_end` except `ar saveall` rewrites it atomically from the optional `state` input, carrying omitted fields forward and listing cut fields in `state_card.truncated`; `hook-end` saves and `ar saveall` leave it alone. An unreadable card is moved to `.bak-<timestamp>` before the rewrite (a valid card written concurrently is never moved). It renders after HARD RULES (a card without fields renders nothing), is marked `stale: N d` at ≥7 days, counts as project memory for the empty-store banner, and is printed by `ar state show`.
- New core exports for both cards (`serializeIdentityCard`, `stateCardHasContent`, `backupUnreadableStateCard`), the shared `parseFrontmatter` / `normalizeCardText` card reader, `unfenceMemory`, and the hook session-id resolver. Root `npm test` also runs `scripts/eval/cards-at-cap-fixture.test.mjs`. Bench: `reports/2026-10-31-cards-v1-bench.md` (golden-v1 payload unchanged at 231 median tokens; both cards at cap add 3,933 terse / 4,034 JSON chars, limit 4,200). Injection baseline regenerated: `scripts/eval/baselines/injection-2026-10-31.json`.
- Typical card cost: every non-hook `session_end` except `ar saveall` writes a state card even when `state` is omitted (the save summary becomes `Last session`), so a lived-in store adds roughly 500–600 chars (~140 tokens) per `session_start`. An estimate: `reports/2026-10-31-cards-v1-bench.md` measures only the extremes (no cards: +0 chars; both cards at cap: +3,933 terse chars).
- `session_start` with `mode: "lite"` does not load either card in v1, so lite keeps its ≤500-token contract.
- **Cards v2 (G6) — slim default `session_start`.** New `mode: "cards"` loads Owner → HARD RULES (P0 corrections and behaviour policies) → State, plus the one-line pending-review count, and nothing else; it is the default of the MCP tool, of `ar hook-start` (`AGENT_RECALL_SESSION_START_MODE=cards|full`) and of the SDK's `sessionStart()`. `mode: "full"` is the previous payload (continuity, insights, rooms, captures, watch_for, …) and stays the default of core's `sessionStart()` for library callers. Side effects are identical in both modes (orphan working-memory rescue, `_unclaimed` TTL, pending sweep, P0 "retrieved" outcomes, policy-load count, Supabase backfill, telemetry). The MCP tool treats `verbose: true` without a `mode` as `full` (it promises the full JSON context). Spec: `docs/superpowers/specs/2026-10-31-cards-v2-slim-session-start-design.md`.
- One shared renderer, `renderSessionStart` (core), now produces the MCP terse text (`formatTerse` is an alias), the `hook-start` output and the SDK `fencedText`. Full-mode text is byte-identical to the previous MCP terse output (fixture-pinned) except that the header's `Trajectory:` line is omitted when the state card carries `Next` (they were the same text twice). The rendered text is capped at 16,384 UTF-8 bytes (`AGENT_RECALL_SESSION_START_MAX_BYTES`, ≥ 1,024): whole sections drop lowest priority first, then state and owner lines; diagnostics and HARD RULES are never touched; a cut marker closes the fence.
- Bench (`reports/2026-10-31-cards-v2-bench.md`): golden-v1 median 231 → **88 tokens** (cards default; 924 → 351 chars), cards-at-cap 1,215 → **1,071 tokens**; `--mode full` reproduces the v1 numbers. `scripts/eval/session-start-size.mjs` takes `--mode cards|full` (bench v2), checks P0 survival in the rendered text, and names artifacts `injection-<date>-<mode>.json`; the cards-default baseline `scripts/eval/baselines/injection-2026-11-01-cards.json` sits next to the v1 full-mode one.

### Changed

- **`session_start` and `recall` are read-only** (`readOnlyHint: true`), so clients such as Claude can run them without a confirmation prompt. A call leaves the store byte-identical. What they used to write while answering (correction "retrieved" outcomes, rule hit counts, room access counts and salience, recall `feedback` ratings, lifecycle telemetry, the cwd allowlist, palace scaffolding, the lexical index cache) is queued per store and applied before the next write tool (which waits at most 1.5 s), by a 30 s background flush, when a stdio server's stdin closes or it gets SIGTERM/SIGINT (on every host, including Claude Code with hooks), and within the hosted server's 8 s drain. A crash (kill -9, power loss) before the next flush loses those queued counters and ratings, never memory. Exceptions, disclosed in `src/tools/annotations.ts`: the hosted per-credential activity record, and `AR_AB_ENABLED=1`, which makes `session_start` a write tool again. The stdio ambient working-memory note is no longer taken for read tools. CLI and SDK calls apply bookkeeping immediately, as before.
- `ar hook-start` prints the shared session_start format: `AgentRecall — <slug>` header, `⛔ HARD RULES (always follow, no exceptions):`, `State (updated …)`; the hand-rolled block (`Project:`, `🚨 P0 rules`, `💡 Awareness insights:`, `🏛️ Palace rooms:`, …) is gone. The hook-health banner is still the literal first line, outside the fence; the semantic-prefetch block renders inside the fence in full mode only.
- **BREAKING for library callers** — SDK `sessionStart()` defaults to `mode: "cards"`: `insights`, `active_rooms`, `cross_project`, `recent_captures`, `watch_for` are `[]` and `resume`, `pipeline`, `alignment` are `null` unless `{ mode: "full" }` is passed; `fencedText` is the rendered session_start text, no longer a fenced JSON dump; `mode` is set on the result.

### Fixed

- The `session_start` tail no longer tells hook-less hosts to call `brief()`, a tool that was removed; it says to call `session_end` before stopping (#58).
- Hooks resolve the session id as stdin `session_id` → `CLAUDE_CODE_SESSION_ID` → `CLAUDE_SESSION_ID` → `SESSION_ID`, and `hook-start` reads stdin. Before this, `hook-start` read only `CLAUDE_SESSION_ID` / `SESSION_ID`; with neither set (the usual case) its lock key was the UTC hour, so a second session started in the same hour loaded no context.

### Deprecated

- `handoff.md` is still written, but no AgentRecall code reads it and it is no longer the intended resume surface; the state card is.

## [3.5.2] — 2026-10-16

Security + retrieval hardening from the 2026-10-15 rigorous eval (`reports/2026-10-15-rigorous-eval.md`) and two independent reviews (`reports/2026-10-16-review-security.md`, `reports/2026-10-16-review-correctness.md`). All four packages 3.5.2 in lockstep. 3.5.0 and 3.5.1 were tagged on GitHub but not published to npm; 3.5.2 is the first npm release since 3.4.51 and includes them.

### Security

- **No ambient cloud egress.** An `OPENAI_API_KEY` in the environment no longer selects the OpenAI embedding backend or sends recall/remember text to `api.openai.com` (behaviour present since v3.4.15). Cloud embeddings now require explicit `AGENT_RECALL_CLOUD_EMBEDDINGS=1` **and** a key; the gate lives inside `embed()` so no import path bypasses it. Regression test `packages/core/test/egress-cloud-embeddings-gate.test.mjs` intercepts `fetch`.
- **Memory fence nonce.** `fenceMemory()` delimiters carry a per-render 64-bit CSPRNG nonce (`⟦agentrecall:memory:<16 hex>⟧`); forged close delimiters in stored content cannot match. CSPRNG failure throws (fail closed) instead of returning unfenced text.
- **Secret scrubbing.** `scrubForCloud` now redacts secret *values*: `key=value` / JSON pairs with secret-like key names, AWS secret access keys, URL-embedded credentials (`scheme://user:pass@host`, any scheme, IP hosts), `Authorization`/`Bearer` tokens, Slack webhook URLs, `glpat-` / `xoxa-` / `xoxs-` prefixes.
- **Egress-only PII + entropy scrub.** `scrubForExport` additionally redacts email, IBAN (mod-97), card PAN (IIN + Luhn) and high-entropy tokens — on export/sync only, so local journals keep the owner's own data. The Supabase sync and backfill paths now run `scrubForExport` fail-closed: a scrub error uploads nothing.
- Fixed a quadratic-backtracking regex in the key/value secret rule (~600 ms per 100 KB → linear); ReDoS guard test asserts 8×-input scaling.
- `logSyncError` can no longer turn a failed sync into an unhandled rejection.

### Fixed

- **Stale fact outranked its replacement in hybrid recall** (e.g. old "100 requests per minute" above newer "500"). Marker-less `N <unit> per <unit>` rate facts now participate in contradiction detection, and a superseded item's fused score is capped just below its superseder when date order is unambiguous. Generic units (`time`, `occurrence`) are excluded to avoid cross-topic supersession. Golden-set scores unchanged.

### Performance

- **Persistent incremental lexical index** for the journal tier (keyed by file size + mtime, crash-safe writes, rebuild-on-corrupt, brute-force fallback via `AGENT_RECALL_LEXICAL_INDEX=0`). Rankings are identical to brute force (equivalence-tested). In-process caches are LRU-bounded (`AGENT_RECALL_LEXICAL_MAX_PROJECTS`, default 4; `AGENT_RECALL_LEXICAL_MAX_CONTENT_MB`, default 256). Measured on Windows: 10k entries recall p50 1266 → ~220–280 ms, 1k entries 123 → ~56 ms; `bench:latency` recall p95 347 → 118 ms.

### Fixed (eval tooling)

- **Wilson 95% CI in `scripts/eval/rmr-report.mjs` and `scripts/eval/ab-report.mjs`** — the term under the root was `z²/(4n)` instead of the standard `z²/(4n²)`, inflating every interval (0/4 gave [0, 0.73] instead of [0, 0.49]). Now matches `bench-artifact.mjs`'s `wilson95`; regression test `packages/core/test/wilson-report-scripts.test.mjs`. Frozen baselines under `scripts/eval/baselines/` are not regenerated.

### Docs

- README rewritten: session loop, MCP tools + hooks, memory layers, a labelled **The math** section (from `packages/core/src/MATH.md`), measurement table, community. War Room section removed. Previous versions archived in `docs/archive/`. Chinese README re-translated to match.

## [3.5.1] — 2026-10-12

Hardening found by the first real `windows-latest` + 2-vCPU CI runs after 3.5.0 (tag `v3.5.0` does not contain these). All four packages 3.5.1 in lockstep.

### Fixed

- **Heeded-guard regression suite** — the async `writeCorrection`/`recordOutcome` calls are now awaited in the suite; the CI regression step is green again.
- **Windows portability** — `fileURLToPath` sweep, path jails, cross-platform npm scripts; ports community PRs #24 (@buer5), #19 (@lonelyhty), #22 (@buer5) with Co-authored-by trailers.
- **SDK per-instance root isolation** via `AsyncLocalStorage` — concurrent SDK instances no longer share a process-global root (closes TOW2-324).
- **filelock** — progress-aware contention deadline + win32 `EPERM` handling.
- **Embeddings config cache key** and **updateIndex equal-mtime re-read**.
- **Linux `npm test`** green as non-root.

### Added

- **Golden retrieval harness** + hash-locked fixture golden-v1 — `npm run bench:golden`; hit@5 73.1% keyword (committed artifact); 80.8% with local embeddings measured locally 2026-10-11 (opt-in model, no committed artifact).
- **session_start injection-size and latency benches** with committed baselines — `npm run bench:injection`, `npm run bench:latency`.
- **`windows-latest` CI lane** + `build-and-test` fan-in job.

### Docs

- README numbers relabelled: regenerates-from-this-repo vs self-measured on the owner's private store.

## [3.4.51] — 2026-09-17

- Evolution program P0–P4 final wave (corrections retier, ranking leg, ledgers); shipped as a patch without a changelog entry at the time — see `UPDATE-LOG.md` for the detail.

## [3.4.50] — 2026-09-12

Dreaming admission math + heed-rate measurement (both independently reviewed with adversarial fix rounds).

### Added

- **`ar dream admit|health|sop`** — nightly dream admission codified as admit-then-vote: ≥3 distinct (day, project) incidents in 7 days promotes through the SAME `promoteConfirmedInsights(3)` bar as the online path (no parallel harsher threshold — the class of bug that produced 22 silent zero-output nights); 1–2 observations accrue in the insights index. Every candidate gets a logged outcome+reason; "already-promoted" is only claimed after verifying the insight actually exists in awareness.
- **Yield-measuring dream health** — nights classify as productive / empty-corpus / filtered / already-known / errored; zero-yield streaks with filtered/errored/no-data causes banner loudly. A silent zero-output streak is structurally impossible.
- **Heed-rate eval infrastructure** (`scripts/eval/heed-rate/`) — retrospective ledger audit with symmetric evidence tiers (adjudicated vs loose, both directions), 10-probe forward harness with IFEval-style verifiable predicates and with/without-memory arms, metric definitions README.

### Fixed

- **Self-consuming crystallization clusters** — already-crystallized insights count as cluster evidence (≥1 fresh member required), so recurring themes no longer block their own clusters.

## [3.4.49] — 2026-09-12

Plan-v2 retrieval/value-chain rollout (fixes #2–#7 from the 2026-09-11 evaluation, each independently reviewed): golden-eval hit-rate 30% → 75% lexical / 90% with opt-in embeddings, real file locking everywhere, capture noise gated at write time.

### Breaking

- **`AgentRecall.digestInvalidate()` (sdk) is now `async` and returns `Promise<void>`** — the last public sync method pinning a sync lock variant alive.
- **`markStale()` (core digest store) is now `async` and returns `Promise<boolean>`**; the `markStaleAsync` twin is removed (use `markStale`).
- **`withLockSync`/`acquireLockSync` removed from core** — the event-loop-blocking sync lock path (Atomics.wait) is fully retired; use the async `withLock`/`acquireLock`.

### Added

- **Corrections tier on the default `smart_recall` path** (fix4) — corrections-first authority ordering; 9/10 previously-unreachable correction-homed facts now retrievable.
- **Opt-in local embeddings** (fix7) — `AGENT_RECALL_EMBEDDINGS=1` adds a semantic candidate leg (local ONNX MiniLM-L12-v2 via transformers.js; `ar embeddings setup|rebuild|status`; nothing ships in the npm package; flag-off behavior byte-identical). Recovers paraphrase-class queries (90% vs 75% hit-rate); trust/scope/fence apply to semantic candidates identically (adversarially tested).
- **Dual-channel capture gate with `_pending/` staging** (fix2) — session-end insights no longer bypass the correction noise gate.
- **CJK insight promotion** (fix3) — `normalizeTitle` no longer strips non-ASCII; Chinese insights can pass confirmation counting; 200-entry backfill script included.
- **`_unclaimed/` resolution staging** (fix5) — failed/zero-confidence project resolution stages instead of dumping into `auto`; `ar claim` CLI.
- **`freshnessBias` opt-in on `queryMemory`** (fix4b) — explicit freshness for surfaces that want it (CLI ambient hook uses it).

### Changed

- **Retrieval ranking overhaul** (fix4): journal score-then-truncate (no more recency pre-truncation), BM25-lite IDF across tiers, palace relevance-over-salience (0.90/0.10), one-doc-one-vote fusion, graph-stub rows → `alsoLinked` metadata, authority tie-break.
- **Hot-window recency boost neutralized on the default path** (fix4b) — multiplicative ×3.0/×2.0/×1.3 on fused RRF scores let any <72h item vault relevant results (measured +20pts hit-rate from removal); freshness is now explicit opt-in.

### Fixed

- **Liveness-aware file locking** (fix6, merged in 3.4.48→49 window): async lock waiting, dead-holder-only reclaim (never steal from a live process), whole-span RMW locking for feedback-log/alignment-log/awareness-state — measured lost-update repros (46/120, 31/40, 15/18) all → 0; atomic writes end torn-file reads.

## [3.4.48] — 2026-09-08

Belief-semantics wave (v4 W1–W5, resuming the 2026-07-02 schema proposal shelved to fix the retrieval pipeline first): corrections now carry assertion-time confidence/provenance and a computed decay class, corrections are queryable as a first-class `queryMemory` tier with retracted records provably excluded at the fetch stage, the Supabase recall path gets the same CJK-aware FTS segmentation the local pipeline already had, and a human-confirmed CLI surface exposes the existing (previously zero-caller) supersession conflict-detector — suggest-only, never auto-retracts. Gated pre-ship by three adversarial/QA passes; their four should-fix findings are folded in below.

### Added

- **`confidence`/`provenance`/computed `decay_class` on `CorrectionRecord`** (W1) — additive/optional; reuses the existing discrete `Confidence` scale (no new float). Legacy records without these fields derive safe defaults at read time (`weight`-based confidence, `"told"` provenance); `decayClassOf()` is a pure read-time computation, never persisted.
- **`decay_class`/effective-`confidence` annotations on `rankCorrections`/`getCorrectionKPIs`** (W2) — annotation only; ranking order and existing KPI fields are byte-identical. Out-of-union values from hand-edited disk JSON fall back to computed defaults rather than minting stray keys.
- **Corrections as a first-class `queryMemory` tier** (W3) — `tiers: ["corrections"]` reaches active corrections through the same fetch → trust-filter → score → fence pipeline as journal/palace/insight; retracted/superseded records are excluded at the FETCH stage (destination-proof). Default surfaces (`smart_recall`, `journal_search`) are byte-identical — the tier is opt-in, with a fail-loud guard against silent opt-in.
- **`ar corrections conflicts` / `ar corrections retract`** (W5) — human-confirmed CLI surface for the supersession conflict-detector. `conflicts` is read-only and fenced; `retract` requires an explicit, human-typed `<id>` and `--superseded-by <newer-id>` — no bulk/auto/`--all` path exists.

### Fixed

- **CJK-aware FTS query segmentation on the Supabase recall path** (W4b) — the remote recall backend now segments unspaced CJK queries into multiple lexemes via the shared tokenizer (previously an unspaced Chinese query collapsed into one unmatchable token on exactly the branch real Supabase-configured traffic uses); pure-punctuation queries safely skip the FTS leg instead of emitting garbage tokens (gate fix).
- **Corrections conflict detection restricted to high-precision version tokens** (gate fix) — the previously-dormant detector still carried the loose status/kv grammar whose false-positive classes ("status: blocked" vs "status: stuck"; cross-topic generic-key collisions) were already diagnosed and removed from the retrieval contradiction stage in 3.4.47; wiring the detector to a human-facing CLI made porting that restriction mandatory, and the red-team's exact false-positive pairs are now regression tests.
- **Honest trust posture for the corrections store** — the corrections tier's `untrusted:false` justification now states the read-path residual (the store directory-scans and trusts any parseable `.json`; provenance stamping is tracked as a follow-up), and a characterization test machine-records the current planted-file behavior instead of leaving the claim prose-only.
- **`VERSION` constant now matches `package.json`** — 3.4.47's release commit bumped the manifest but not the constant; the consistency test that catches this now runs post-bump in the release flow.

## [3.4.47] — 2026-09-01

Retrieval-pipeline refactor: the read path is now a single shared, staged pipeline (`queryMemory`) that data is *forced* through, replacing the ~9 independent per-surface readers that had let every cross-cutting property (trust-filtering, injection-fencing, CJK tokenization, scope) recur one surface at a time. This closes the rescue-injection class *by construction* rather than per-instance, and was hardened by two independent adversarial red-team passes before release (both found and fixed real gaps — see Security). External contracts are preserved; changes are additive.

### Security

- **Rescue-tagged content can no longer surface unlabeled through the default `recall` tool (CRITICAL).** A new legacy-root journal reader introduced during the refactor hardcoded `untrusted: false`, letting a planted `working-memory-rescue` card in `~/.claude/projects/*/memory/journal/` surface via `recall`/`smart_recall` byte-indistinguishable from genuine memory. It now derives trust via the shared choke. Caught by the pre-release security red-team; closure verified at destination.
- **Exposed-reader class closed across 13 surfaces.** `journalRead`, `fetchVerbatim` (journal + palace branches), `readRoomContent`/`palace-walk`, `journalSearch` `include_palace`, `autoBackfill`→Supabase, and others now route rescue-trust through the shared FETCH stage (`readTierCandidates`) instead of each remembering to call a helper. `palaceSearch`, `check`, `journalColdStart` likewise — the completeness harness now reports zero known-gap palace-room content readers.
- **Completeness harness cured of its own class-blindness.** The identity-trust harness was whole-file text-matching (a file whose *other* function called the choke was falsely certified safe) and blind to wrapper-based readers. Rebuilt to function-scope AST analysis + cross-package auto-discovery, and extended to flag any reader that hardcodes `untrusted: false` while reading file content without a choke.

### Added

- **`queryMemory` pipeline** — `fetch → trust-filter → score → scope → rank/fuse → fence`, with `readTierCandidates` as the single trust-safe fetch stage (class-not-instance-safe tier dispatch table). `smart_recall`, `journalSearch`, `recallInsight` migrated onto it; scoring stays pluggable per tier.
- **Per-candidate `scope` stage** (`project` / `global` / `all`, fail-open) — infrastructure for project-scoped retrieval; applied to the insight tier, no-op on the inherently per-project journal/palace tiers.
- **Content-contradiction annotation** — version supersessions (high-precision: explicit version marker required; IP addresses / dates / step-numbers excluded) surface a resolvable `supersededBy`/`conflictsWith` annotation on `smart_recall`/`journal_search` results. Annotate-only (never re-ranks or drops) — a false match is a harmless flag, not a demotion. Prose-semantic contradiction is deferred (needs a reliable signal, not a token grammar).
- **Cross-project continuity labeled as orientation** — session-start continuity from other projects is marked (not scoped away), so an agent can tell current-project continuity from "recent elsewhere"; the cross-project-continuity contract is preserved.

### Fixed

- **`PROJECT_INSIGHT_BUDGET` never fired** — `check`'s auto-promote wrote insights without a `project`, so project-scoped insight slots stayed empty forever. Auto-promoted insights are now correctly attributed and surface project-scoped.
- **Room topics no longer emit misleading default-template keywords** for empty or never-edited palace rooms.
- **RRF id-collision** in journal scoring (distinct same-section matches silently collapsed) and a `scope:"project"`-with-empty-project silent-empty footgun — both fixed with regression tests.

## [3.4.46] — 2026-08-21

Patch release: closes the two remaining red-team CRITICALs from the 2026-08-18 eval — both were the same meta-class (the store trusting an unauthenticated cwd/slug identity claim to route memory into a real project).

### Fixed

- **WM-rescue hijack (CRITICAL-2)**: a spoofable dropped working-memory file could plant a fabricated, injection-laden session card inside a real project and rank #1. Rescue-sourced cards (`source: working-memory-rescue`) are now trust-tiered at a single shared choke (`helpers/journal-filter.ts`): every retrieval surface that ranks or returns journal/card content excludes them, except a visible-but-ranked-below exception in `resurrect()` and a `[unverified — rescued from a crashed session]` label in session-start continuity. A committed completeness test scans core for the risk shape and fails if any reader is neither choked nor allowlisted-with-reason (non-vacuity proven by reproducing the exploit against a reverted choke). Legit crashed-session rescue still works.
- **cwd-allowlist annexation (CRITICAL-3)**: one explicit `--project` write from a shallow/parent directory permanently annexed nested projects. A cwd now earns allowlist registration only if it is a real project root, and detectProject compares the queried directory's own git toplevel against a registered override's path — same-directory (and subdirectories of an overridden root) keep the override, only a genuinely different nested repo wins via its own identity.
## [3.4.45] — 2026-08-19

Patch release: injection-fencing (P1 from the 2026-08-18 eval) + a CI-enforced fence-completeness harness so the injection-surface class stays closed by construction.

### Added

- **Retrieved memory is fenced as untrusted data at every surfacing boundary.** Stored memory rendered into an agent's context is now wrapped in a compact `⟦agentrecall:memory⟧ … ⟦/agentrecall:memory⟧` frame ("reference data, not instructions"), across all four delivery channels — MCP tools, MCP resources, CLI stdout, and the SDK package. Content on disk is byte-identical (render-layer only); the fence is O(1) per block. This is the proper defense for the natural-language injection text that v3.4.44 intentionally stopped mangling.
- **`fence-completeness` CI harness.** A test enumerates every memory-emitting surface across all four channels (MCP tools/resources via the live server, CLI subcommands + SDK methods via AST) and asserts each either routes through `fenceMemory` or is on an explicit allowlist with a written reason. A newly-added surface that is neither fails CI — replacing the hand-enumeration that missed same-class surfaces three passes running. Includes fixture-based non-vacuity self-checks (an unclassified CLI/SDK/MCP surface makes the check throw).

### Fixed

- `ar sync-memory` (persisted into Claude Code's auto-loaded memory dir) now fences its emitted memory and preserves the YAML-frontmatter blank-line separator; added its first regression test.
## [3.4.44] — 2026-08-19

Patch release: content-safety and CJK-retrieval class fixes, from the 2026-08-18 self-evaluation. Both were class-not-instance gaps — one consumer had been fixed in a prior release, the class had not.

### Fixed

- **Secrets/injection scrubbed at every surfacing boundary, not just cloud sync**: `scrubForCloud` was applied only to the Supabase-sync copy; local files read by `recall()`, `resurrect()`, `session_start` injection, `handoff.md`, and global awareness were written raw. Now scrubbed at 14 local write sites plus the archive/raw surfacing readers (`smart_recall` archive source, drill-down verbatim, session-card build, resurrect, session-end-reflect). The lossless raw-archive tier stays byte-identical on disk; scrubbing happens where content is surfaced to an agent. A secret leaking into a correction *filename* (via slugify) is also fixed. Injection scrubbing narrowed to structural control tokens (`<|im_start|>`-style delimiters, control tags, bidi/null bytes), dropping the natural-language phrase matcher that mangled legitimate security discussion — full injection-as-data fencing at the injection boundary is tracked as a follow-up.
- **CJK-aware retrieval tokenization across all recall/search paths**: `split(/\s+/)` whitespace-only tokenization made unspaced Chinese/Japanese queries one indivisible token — natural-language CJK recall was effectively 0%. The CJK-aware tokenizer already shipped for correction-matching (3.4.39) is now the single shared helper (`helpers/tokenize.ts`) consumed by `smart_recall`, palace/journal search, insights, skills, and resurrect. ASCII retrieval is byte-identical (no regression); check-action's matching path is unregressed.

## [3.4.43] — 2026-08-13

Patch release: zero-action memory on non-hook hosts (Train C), plus two enumeration-driven hardening classes.

### Added

- **Zero-action lifecycle on non-hook MCP hosts (Train C)**: the MCP server now carries the memory loop itself where no hooks exist (Codex, Cursor, raw MCP clients) — every tool call appends a scrubbed working-memory gist (single `registerTool` wrap; future tools inherit capture by construction), orphaned sessions are rescued into cards by ANY host's `session_start`, and graceful exit (stdin close / SIGTERM) distills the session immediately. kill -9 falls through to rescue by design.
- **Dual-stack ownership gate**: on hosts where lifecycle hooks are active (detected via the observed `CLAUDECODE`/`CLAUDE_CODE_*` environment of spawned servers), server-side capture and exit-distill stand down — hooks own the lifecycle; no duplicate cards or recency entries.

### Fixed

- **Root-resolution bypass class in the CLI** (full enumeration, 12 sites): `--root` was silently ignored by `ar stats` and `ar setup supabase --backfill` (both hit the real store), plus 10 further internal sites — all now resolve through the canonical store root.
- **Deep hook-failure visibility**: 19 previously-silent catch sites across the hook-end/hook-start call graph now record to hook health (error-path semantics unchanged); 10 remaining silent catches are individually justified. Also fixed an unguarded directory read that could crash `sessionEnd()` entirely.
- **MCP ambient capture records `cwd`** so sessions on hookless hosts file under the real project instead of `auto`; recency index deduplicates by session at read time (closes a cross-process double-append race); orphan rescue now runs before continuity assembly so the same `session_start` that rescues a session also shows it.

## [3.4.42] — 2026-08-04

Patch release: the working-memory tier — minutes-level, crash-proof memory. Like a brain: long-term can decay, but "what happened 5 minutes ago" must survive anything.

### Added

- **Working memory (`working-memory/<sid>.jsonl`)**: every user prompt appends one scrubbed, byte-capped line (piggybacked on the existing per-prompt hook — no new process, ~µs hot path, per-session files so concurrent windows can never race each other). Prompts are injection- and secret-scrubbed at the single capture choke point before touching disk.
- **Crash rescue**: at session start, working-memory files older than an hour whose session never produced a card are distilled into a rescue card + continuity entry, then consolidated away — a killed/crashed session now becomes searchable memory at the next session start instead of vanishing.
- **Cross-window live line**: session start surfaces what another live session was just doing (`🔴 live · … `), newest only, omitted when none.
- **Sleep consolidation**: a normal hook-end absorbs the session into its card and deletes the working-memory file — the verbatim minutes-level tier is never archived, by design.
- **`resurrect` freshest tier**: live working-memory joins raw archives and cards as a resurrect source.

### Fixed

- Session-id fallback unified between capture and cleanup: when no session id is resolvable, working memory is skipped entirely rather than written to a shared file.
- Working-memory slug guessing prefers an existing on-disk project (parity with the v3.4.41 namer, pinned by a cross-package drift-guard test).

## [3.4.41] — 2026-07-31

Patch release: the continuity wave — born from a same-day incident where a fully-captured session was unretrievable the next session. Capture was never the problem; surfacing was.

### Fixed

- **Split-brain hook-end filing**: the raw archive used the transcript-derived project guess while the journal-summary path ignored it — one session's data landed in two project directories. Both paths now share a single `resolveSessionProject()` resolution (explicit `--project` still wins).
- **Blind project guessing**: the old namer frequency-counted a path regex over raw transcript bytes — including hook-injected startup boilerplate, which routinely misfiled sessions (and misleads grep-based forensics the same way). The namer now prefers the transcript's own `cwd` signal, excludes attachment/boilerplate records, claims an existing store slug when one matches, and only mints a new slug above an evidence threshold (else `auto`, with confidence + candidates recorded in the card for later re-filing).
- **Raw archive truncation direction**: the 80K cap kept the head and cut the tail — exactly where decisions and next-steps live. Now head ~20K + tail ~60K, byte-accurate: the old bytes-vs-UTF16 comparison also duplicated small CJK sessions wholesale, and hard byte cuts could split multi-byte characters (shared UTF-8-safe truncation helper).
- **Test-suite pollution of the real sync-error log**: `logSyncError` hardcoded `os.homedir()` and bypassed `getRoot()`, so store-scoped test suites wrote their failures into the real user log (50 of 51 recent entries were fixtures). It now respects the same root resolution as the rest of the store.
- **Accidental raw indexing + verbatim collision**: `journalDirs(includeArchive)` no longer descends into `archive/raw/` (rollup archives unchanged), and drill-down verbatim keys gained an explicit `archive` kind so raw dumps stop colliding with `${date}--` journal filenames.
- **Recency-ledger roll race**: the rolling truncate no longer rewrites the file on every append past the cap (slack window + best-effort lock), closing a rename race that could silently drop a concurrent session's entry.

### Added

- **⏪ Continuity Card**: session_start (full, lite, and CLI hook-start) opens with the most recent sessions across ALL projects — recency-first, cwd-independent — sourced from a new rolling `recent-sessions.jsonl` ledger appended at hook-end.
- **Unconditional session cards**: hook-end always distills a mechanical card (`<date>--card--<sid>.md`: title, artifacts from Write/Edit tool calls, Linear refs, decisions, next steps) into the normal journal layer — no longer gated on same-day `ar capture`. Cards ride the existing retrieval + consolidation pipelines; extraction is record-aware and excludes `tool_result` echoes (single-sourced in `storage/extraction.ts`).
- **Explicit archive fallback in recall**: when palace/journal/insight confidence sits below the medium floor, an explicit raw-archive source surfaces `[raw-archive · low-confidence]` excerpts with provenance paths — bounded by the caller's `limit`.
- **Fail-loud hook health**: hook failures persist to `hook-health.jsonl` + a derived state file; `ar health` prints it, and session start leads with a ⚠️ line when there were failures in the last 24h.
- **`ar resurrect [query] [--days N] [--json]`**: incident-recovery forensics as one read-only command — finds "dead" sessions across every project slug (cards, raw archives, recency ledger), ranks by recency × keyword, and renders a continuity brief (goal, artifacts, Linear refs, next steps, provenance).

## [3.4.40] — 2026-07-27

Patch release: the naming-at-scale wave — slug/theme quality, hot-path performance, store self-description, and the hygiene "trash scan".

### Fixed

- **Theme/sig classifier over-matching**: `autoClassifyTheme`/`autoClassifySig` matched vocabulary, not conditions — `\bmcp\b` treated the hyphen in "novada-mcp" as a word boundary, so any summary mentioning that project name classified as `mcp-unavailable` (measured: 29/32 = 90.6% of one project's journal filenames). Classifiers now require co-occurring condition signals in the same clause; misclassification drops to 1/31 with the survivor genuine. Two shadow epidemics (`version-bump`, `agent-fix`) that would have surfaced behind the first fix are fixed in the same pass. Enums unchanged — old filenames parse forever.
- **`alignment` KPI staleness**: the session_start scan-dedup initially threaded a pre-write snapshot into `getCorrectionKPIs`, making `alignment` null exactly when a never-retrieved P0 was first surfaced. The KPI call site reads fresh after this call's own retrieved-outcome writes (caught by independent integration review, pinned as a regression test).

### Added

- **`ar hygiene` — the trash scan**: 8 detection-only store checks (junk/test project dirs, ambient-counter accumulation, theme epidemics, case-fold fork dirs, stale derived caches, root-level credential patterns, missing `corrections/_index.md`, reserved-word slugs) with a baseline so repeat runs report only NEW findings. Detection-only by contract: it never deletes, renames, or quarantines; every finding carries an `agent_instruction`; secret findings report pattern name + line number, never the matched text. Fresh RED findings → exit 1 (cron-friendly). Not part of the MCP tool surface.
- **Store-root `MANIFEST.md`** (write-once, generated beside the per-project `MEMORY-PROTOCOL.md`): makes a bare store directory self-describing for any agent with filesystem access — cold-agent read order, sync / never-sync / regenerable file classification (`config.json` explicitly marked never-sync, do-not-read), and a condensed naming-grammar cheat-sheet. All paths store-root-relative; the `MEMORY-PROTOCOL.md` template's hardcoded `~` path is now root-relative too.

### Performance

- **session_start corrections scans: 4 → 2.** One shared snapshot feeds P0 surfacing, prediction, and recognition; the KPI computation deliberately re-reads after this call's own outcome writes (see Fixed). At the measured 50k-file extreme this cuts ~2s from every session_start.
- **Legacy journal index (`index.md`/`index.jsonl`) is incremental**: only files with mtime newer than the index are re-read; unchanged rows merge from the previous `index.jsonl` by filename. It previously re-read every journal body TWICE per `journal_write`/rollup/merge/archive (2.8s at 50k files; now pays only for what changed). Kept rather than removed because a live MCP resource (`agent-recall://{project}/index`) reads it verbatim.

## [3.4.39] — 2026-07-27

Patch release: the 2026-07-25 Codex audit fixes (Release Trains A–D, all 8 findings reproduced-then-fixed) plus ambient-recall groundwork.

### Fixed

- **Silent correction loss on slug collision** (found by a performance round-table during this release, reproduced before fixing): two distinct same-day corrections whose rules sanitize to the same slug were written to the same file — the second silently overwrote the first while both callers saw `written: true`. Pure-CJK rules made this the common case (every Chinese-only rule collapsed to the bare `unnamed` fallback). Two-layer fix: `sanitizeName`'s degenerate fallback is now `unnamed-<hash8>` (content-hashed, deterministic), and brand-new correction writes disambiguate an occupied filename with an id-hash suffix inside the slug field (the `--` delimiter grammar is preserved). Same-rule merging is unchanged. This also stops distinct pure-CJK **project names** from collapsing into one shared `unnamed` store directory. **Migration note:** a store that already has a bare `unnamed/` project directory (only possible if a pre-3.4.39 session ran with a fully-degenerate project name) will see new sessions write to the correctly-hashed directory instead — the old commingled directory stays readable on disk but no longer accumulates writes. That directory was already a defect (every degenerate project name shared it); resuming writes into it would preserve the bug.
- **Concurrency**: `recordOutcome` / `retractCorrection` / merge-consolidation read-modify-write cycles now run inside the per-project file lock — concurrent sessions can no longer drop outcome-ledger rows or regenerate a stale index (TOW2-321).
- **Retrieval fusion**: `smart_recall` cross-source fusion accumulates RRF scores on a canonical excerpt identity instead of object identity — the same fact found by 2–3 searchers now ranks above single-source hits, with `alsoFoundIn` provenance and true pre-fusion `total_searched` counts. Insight items carry a real fusion identity (title + excerpt), not severity + tags (TOW2-330, TOW2-331).
- **CJK matching**: the check-action tokenizer is CJK-aware — Han runs segment via `Intl.Segmenter` with bigram fallback, and the token length floor is script-scoped — so Chinese P0 rules now match Chinese action descriptions (TOW2-325). Chinese absolute-prohibition markers (禁止 / 不得 / 不能 / 不要, with idiom guards for 不得不 / 不能不 and benign 不要-completions) join the durable-rule behavioral gate (TOW2-326).

### Added

- **Outcomes ledger rebuild**: `ar outcomes rebuild --project <slug> [--apply] [--json]` + a store-doctor divergence check — counters are recomputable from the append-only ledger; malformed rows are quarantined, dry-run is the default, apply runs inside the same lock as normal writes (TOW2-322).
- **SDK modern composite API**: `sessionStart` / `remember` / `recall` / `sessionEnd` / `check` on the `AgentRecall` class — 1:1 with the MCP tools of the same names, additive alongside the existing low-level API (TOW2-323).
- **3-tier host profiles**: hooks (Tier A, Claude Code) / mcp-instructions (Tier B, Codex, Cursor, raw MCP) / manual (Tier C, SDK + CLI), with `AR_HOST` override; `lifecycleInstructions(tier)` is the one canonical source both MCP server instructions and skill docs render from (TOW2-327).
- **Idempotent lifecycle + local telemetry**: `session_start` claims are once-per-session-per-project, `session_end` dedupes by content fingerprint, and an append-only JSONL telemetry ledger (`lifecycleStats()`) records event counts by host tier — local-only, never leaves the machine (TOW2-328).
- **Pre-action P0 blocking in `check`**: pass `action_description` and the default `check` tool consults active P0 corrections before the action runs — no extra tool call on the 5-tool surface (TOW2-329).
- **Ambient topic profile (CLI)**: a rolling 8-turn topic state with distance decay powers ambient-recall precision tiers, so background conversation informs what gets recalled (TOW2-340).

### CI

- Full test suite + typecheck wired into `ci.yml` (SHA-pinned actions, failure-log artifact). The 2 tracked known gaps (SDK root isolation TOW2-324; standalone-prohibition capture design TOW2-326) are `todo`-marked, so a red CI now means new breakage only (TOW2-318).

### Security

- 10/12 `npm audit` findings resolved via transitive bumps (TOW2-320). The remaining 2 are the documented Hono / MCP-SDK pair whose fix requires a transport-removing SDK downgrade — tracked, not silently accepted.

## [3.4.38] — 2026-07-20

### Added

- **Naming System v2** (spec: `docs/proposals/2026-07-20-naming-v2-spec.md`, designed by a 5-seat round table). Two-audience ruling: the filename is the human/triage index (immutable-at-birth fields only); a materialized per-store `_index.md` is the machine fast-path (mutable state lives there, never in the path).
- **Shared sanitizer** `sanitizeName()`: lowercase + Unicode NFC + byte-capped (not UTF-16 chars) + structurally cannot emit `--` — one function behind project slugs, journal/correction/skill slugs.
- **Materialized indexes**, regenerated atomically on write (regen failure never fails the write): `corrections/_index.md` (severity-first: severity/failure_class/status/date/rule), `journal/_index.md` (last 10, filename-derived), `palace/rooms/_index.md` (per-room overview).
- **v2 journal grammar**: `none` sig/theme segments are omitted, never printed; 4th parser generation (SaveType-anchored, enum-membership classification) alongside the 3 legacy generations.
- **v2 corrections grammar**: `{date}--{rule-slug}.json` — slug derives from the rule (leading interjections stripped, EN + CJK incl. full-width punctuation), no longer from the trigger utterance.
- **Source-level guard test**: raw `projects` path construction outside `storage/paths.ts` now fails the suite — the bypass class is unrecreatable.

### Fixed

- **Case-fold corpus split**: `agentrecall` vs `AgentRecall` resolve to one directory via `resolveProjectDirName()` (existing-dir case-insensitive reuse; deterministic pick + stderr warning when a fork already exists). ~21 call sites that built project paths independently now route through `paths.ts`.
- **Byte-vs-char filename budgets**: component caps are byte-aware (CJK/emoji slugs can no longer exceed the 255-byte filesystem limit while passing a char cap).
- **Rewrite forks**: `retractCorrection`/`recordOutcome`/merge-consolidation and skill rewrites reuse the record's on-disk filename instead of recomputing it — a grammar change can no longer orphan-duplicate existing records.
- **Vanishing-project hazard**: `isJournalFile` excludes underscore-prefixed files; an `_index.md` can no longer knock a project off the status board.
- **Same-day journal TOCTOU**: decide-filename + write now run under a per-project file lock (lock keys case-normalized).
- **FSRS reinforce lookup**: case-insensitive — legacy skills with uppercase slugs no longer silently starve of reinforcement.

### Migration

- Zero-rename, new-writes-only. Existing files keep their names permanently; all legacy generations keep parsing. Room/topic-level case-folding is explicitly deferred (spec §7).

## [3.4.37] — 2026-07-14

- RD-1: `failure_class` at capture (9-value enum) + cross-project recurrence join at session-end; Phase-0 eval PASS (first cross-project detection, 0/53 stride FPs). Experimental `experimental/harness-kit/`. Full notes: `warroom/changelog.html` and the [v3.4.37 GitHub Release](https://github.com/Goldentrii/AgentRecall-X/releases/tag/v3.4.37). *(Entry backfilled 2026-07-20 — this release shipped without a CHANGELOG.md entry.)*

## [3.4.36] — 2026-07-05

### BREAKING

- **C3 heed-instrumentation semantic break (boundary: 2026-07-03).** The default `session_end` outcome for a retrieved correction with no positive trigger evidence has changed from `"heeded"` to `"unknown"`. A `"heeded"` verdict now requires at least one `"triggered"` outcome written by `check_action` during the same day. Pre-C3 `heeded` events where `evidence` contains `"default-heeded"` are instrument-generated artifacts, not evidence-grounded verdicts. The boundary date separates the two regimes in `rmr-report.mjs` output (`c3_semantic_boundary: "2026-07-03"`).

- **11 `--full` MCP tools deleted** (`skill_write`, `skill_recall`, `skill_list`, `dashboard_export`, `session_end_reflect`, `project_board`, `project_status`, `bootstrap_scan`, `bootstrap_import`, `memory_query`, `brief`). All had zero organic use across 2,649 transcripts (60-day corpus). CLI equivalents remain functional: `ar status`, `ar consolidate`, `ar bootstrap`, `ar recognition`. If any tool is required, use the CLI command or set `AR_EXTRAS=1` for the extras tier (13 tools).

- **`knowledge_write` routing redirect.** The `remember` MCP tool's `knowledgeWrite` routing path now redirects to the journal store. New content is no longer written to the `knowledge/` directory. Existing `knowledge/` files on disk are untouched.

### Added

- **C3: verdict taxonomy extended.** `CorrectionOutcome.kind` gains three new kinds: `"triggered"` (correction consulted via `check_action`), `"not_triggered"` (confirmed not relevant, dream-audit path only), `"unknown"` (no positive evidence — new default). Old readers that filter by `"retrieved" | "heeded" | "recurred"` are unaffected; new kinds are silently skipped.

- **C3: `check_action` records `"triggered"` outcomes.** Every correction matched by `checkAction()` gets a `"triggered"` event appended to `_outcomes.jsonl` (1/day dedup per correction). This is the authoritative trigger signal for session-end's `"heeded"` classification.

- **C3: verdict coverage metrics.** `getCorrectionKPIs()` and `rmr-report.mjs` now compute `verdict_coverage = (heeded + recurred + not_triggered) / injected` (canonical definition, consistent across both consumers). Also added: `triggered_count`, `unknown_count`, `not_triggered_count` to `CorrectionKPI`.

- **C3b: dream-audit verdict surface.** `ar outcomes audit-candidates` lists corrections whose verdict is still `"unknown"` for a given date. `ar outcomes record` writes a dream-audit verdict (`not_triggered | recurred | heeded`) with backdated `at` semantics. `"not_triggered"` is single-producer enforced at core level — `evidence` must start with `"dream-audit:"`.

- **C3b: `recorded_at` forensic anchor.** `recordOutcome()` now stamps `recorded_at: new Date().toISOString()` on every event unconditionally, diverging from the semantic `at` field when the dream backdates events. Pre-C3b jsonl lines lack `recorded_at`; old readers ignore unknown fields.

- **C2: injection diet.** Session-start correction payload reduced from ~2010 to 1489 median tokens. `SlimCorrection` shape strips KPI counter fields. Per-section char budgets enforced (`corrections_total` 1200 chars). P0 corrections unconditionally survive the cap (controlled overflow, not silent truncation). Context omitted when identical to rule or shorter by ≤20 chars.

- **L1: `MemoryBackend` write seam.** `MemoryBackend` interface (`retain()`, `available()`, `name()`) with `DisabledMemoryBackend` default (zero cloud egress until `AR_MEMORY_BACKEND` is set). `LocalArchiveMemoryBackend` reference implementation writes to `<root>/exports/local-archive/YYYY-MM-DD.json`. `ar corrections export --to-backend` opt-in flag. `SAFE_MODULE_RE` + `BUILTIN_DENYLIST` import-injection guards on `AR_MEMORY_BACKEND`.

- **L2: `ar scrub` CLI.** Reads stdin, writes scrubbed content to stdout. Exit codes: 0 clean/redacted, 1 (`--check` only) secrets found and scrubbable, 2 scrub-resistant residue (stdout empty on exit 2). Covers: AWS AKIA keys, GitHub `ghp_`/`ghs_`, OpenAI/Anthropic `sk-` keys, bidi override chars, prompt-injection tags. `Authorization: Bearer` headers are documented fail-open (tested with executable regression guard).

- **L2: corrections sync store.** `corrections` added to `syncToSupabase` store union behind double opt-in: `sync_personal === true` AND `sync_corrections === true` (via `AR_SYNC_CORRECTIONS=1`). Raw `CorrectionRecord` never reaches `doSync` directly — scrub upstream enforced via `exportCorrections()`.

- **P3a: `AR_EXTRAS=1` quarantine tier.** Third MCP surface tier for tools that are structurally sound but not default-path. 7 tools moved from `--full` to extras: `pipeline_open/close/list/current/show`, `register_rule`, `digest`. `tool-surface-purity.test.mjs` snapshot guard locks all 3 tiers: default 5 / `--full` 6 / `AR_EXTRAS` 13.

- **P2: harness-artifact early-exit.** `hook-ambient`, `hook-correction`, `hook-save` all exit 0 (silent) when stdin matches harness XML wrappers (`<task-notification>`, `<agent-message>`, `<system-reminder>`, `<parameter name="command">`, `<result>`, `<search_results>`, and 7 others). Fixed 18 of 23 noise cases found by census. `hook-correction` had no early-exit before this wave.

- **P2: `MAX_INJECT=2` cap and `BLIND_SPOT_DOMAIN_NOISE` 24-token filter.** Ambient hook injects at most 2 items per turn. Two noisy global blind-spot entries now require ≥24 distinctive domain tokens before firing (correction injection path unaffected).

- **Phase 0 artifacts.** `docs/research/agent-memory-landscape-2026-07.md` (market/literature scan) and `docs/proposals/2026-07-02-rmr-orchestration-plan.md` (RMR orchestration plan) committed as program of record.

- **M1 baseline artifacts.** `scripts/eval/rmr-report.mjs` (rerunnable) + `scripts/eval/baselines/rmr-baseline-2026-07-02.json` (frozen). Capture recall baseline: **35.3%** [17.3–58.7 bootstrap 95% CI], root cause: hook-no-fire (coverage bug, not classification bug). Pre-C3 heed rate: 96.9% — instrument-optimistic artifact.

- **D1-apply: measured-truth README.** Unfalsifiable marketing claims replaced with artifact-cited metrics table: capture recall 35.3% [CI], heed-rate N/A pending C3 data accumulation, verdict coverage 0/3 evidence-grounded, B2 bench gates green, 891 tests. `README.zh-CN.md` carries sync-pending note.

### Changed

- **C3: session-end heed loop redesigned.** The verdict determination order is now: (1) recurrence marker + trigger/topical evidence → `"recurred"`, (2) trigger evidence (check-action) + no recurrence → `"heeded"`, (3) topical overlap only or no evidence → `"unknown"`. The meta-content guard (`hasGenuineRecurrenceMarker`) applies sentence-level eval-vocabulary filtering to prevent AR's own measurement prose from producing false `"recurred"` verdicts.

- **`recordOutcome` early-return for ledger-only kinds.** `"triggered"`, `"not_triggered"`, `"unknown"` do not rewrite the denormalized `heeded_count`/`recurrence_count`/`precision` fields on the correction record. They are ledger events only, avoiding the lost-update race flagged in M1.

- **MCP surface reduced from 25 to 6 tools (default 5, `--full` 6).** After P3a quarantine and P3b deletions: default mode exposes `session_start`, `remember`, `recall`, `session_end`, `check`, `check_action` (in `--full`). `AR_EXTRAS=1` adds 7 more.

- **`knowledge_write` routing → journal.** `remember` MCP tool and `smart-remember.ts` no longer write to the `knowledge/` directory for new content. The routing path redirects to journal, closing the write-only graveyard identified by census. Existing `knowledge/` files on disk are preserved.

- **C0: npx +x hotfix.** `packages/mcp-server/package.json` build script changed to `tsc && chmod +x dist/server.js`. `tsc` does not preserve the execute bit; `npx agent-recall-mcp` silently failed since v3.4.21. Pack-test verified correct mode (0755 in tarball).

### Removed

- **11 `--full` MCP tool wrappers** (see BREAKING above): `skill_write`, `skill_recall`, `skill_list`, `dashboard_export`, `session_end_reflect`, `project_board`, `project_status`, `bootstrap_scan`, `bootstrap_import`, `memory_query`, `brief`.

- **4 orphaned tools-logic modules**: `packages/core/src/tools-logic/brief.ts`, `dashboard-export.ts`, `memory-query.ts`, `project-status.ts` — no CLI or SDK consumers remained after MCP wrapper deletion.

- **`arsave-quick` skill** (`~/.claude/commands/arsave-quick`): superseded by `arsave`; owner-approved.

- **Competitor comparison table, precision-KPI quote, stale benchmark link, 2 unanchored badges** from `README.md` (D1-apply). Unfalsifiable without measured data; owner-approved.

### Fixed

- **`outcomes-audit.test.mjs` TZ-naive date assertion.** Test was asserting `recorded_at` local-date against UTC `new Date().toISOString().slice(0,10)`. Replaced with `todayStr()` (local-timezone). Pinned-date regression guard added.

- **`heeded-guard.mjs` updated for C3 semantics.** The benchmark previously asserted `heeded_count=1` after two same-day `sessionEnd` calls with an unrelated summary — pre-C3 default-heeded behavior now deliberately eliminated. T1 now exercises (a) the evidence-grounded path via `checkAction` → `sessionEnd` → `heeded=1`, and (b) the dead-code guard: `sessionEnd` with no trigger → `heeded=0`, outcome `"unknown"` (old default-heeded stays dead). 1/day dedup guard still exercised (T1c).

- **`hook-end-p3-backstop.test.mjs` flaky test isolation.** Root cause: the hook-end lockFile at `os.homedir()/.agent-recall/.hook-end-lock` is a global path shared across test files and persists between runs. Two races: (1) `hook-end-archive.test.mjs` and this file run concurrently under `node --test` (separate worker threads), writing to the same lockFile; (2) `nextSid()` produces a deterministic UUID sequence — a stale lock from a prior run matching the current test's sid causes run1 to silently exit 0 before any archive is written. Fix: `runHookEnd()` now passes `HOME=ISOLATED_HOME` (a per-file `mkdtempSync` dir) to each child process, so `os.homedir()` resolves to the isolated dir inside the hook. The `(c)` test's explicit lockFile deletion updated to target `ISOLATED_HOME/.agent-recall/.hook-end-lock`. `before()` and `after()` hooks clean up `ISOLATED_HOME`.

---

*Detailed engineering log with rationale, reviewer findings, and verifier results: [UPDATE-LOG.md](./UPDATE-LOG.md)*
