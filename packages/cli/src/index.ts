#!/usr/bin/env node

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { fileURLToPath } from "node:url";
import { VERSION, setRoot } from "agent-recall-core";
import type { Importance, WalkDepth } from "agent-recall-core";
import { detectCorrection, scopeToTriggerSentences } from "./utils/correction-detector.js";
import {
  extractTopicKeywords,
  loadProfile as loadTopicProfile,
  computeDecayedProfile,
  profileOnlyTerms,
  topicQuery,
  appendTurn as appendTopicTurn,
  sweepStaleProfiles,
  sweepStaleAmbientCounters,
} from "./utils/topic-state.js";

const args = process.argv.slice(2);

// Global flags
const rootIdx = args.indexOf("--root");
if (rootIdx >= 0 && args[rootIdx + 1]) {
  setRoot(args.splice(rootIdx, 2)[1]);
}

const projectIdx = args.indexOf("--project");
let globalProject: string | undefined;
if (projectIdx >= 0 && args[projectIdx + 1]) {
  globalProject = args.splice(projectIdx, 2)[1];
}

const command = args[0];
const rest = args.slice(1);

/** agent-resume P2: control-flow marker — hook-start printed the resume briefing instead of the cards render. */
class ResumeBriefingPrinted extends Error {}

function getFlag(flag: string, flagArgs: string[]): string | undefined {
  const idx = flagArgs.indexOf(flag);
  if (idx >= 0 && flagArgs[idx + 1]) return flagArgs[idx + 1];
  return undefined;
}

function hasFlag(flag: string, flagArgs: string[]): boolean {
  return flagArgs.includes(flag);
}

/** Cards v1 (G2): body written by `ar identity init` — fixed literal, placeholders only. */
const IDENTITY_TEMPLATE = "# Owner\n- Languages: <reply language; code and docs language>\n- Hard rules: <actions that always need an explicit yes>\n- Machine: <OS; where code and large data live>\n- Style: <tone, verbosity, how to disagree>";

function output(data: unknown): void {
  if (typeof data === "string") process.stdout.write(data + "\n");
  else process.stdout.write(JSON.stringify(data, null, 2) + "\n");
}

/**
 * Content-derived text (file names, ids) made safe to print in a terminal: anything that is not a visible letter,
 * mark, digit, punctuation, symbol or plain space is shown as an escape (\u{1b}, \u{200b}, ...), so nothing can drive
 * the terminal or hide in it. Same rule as the operator CLI's printable(). A cut is marked.
 */
function printableLine(s: string, max = 2000): string {
  const shown = s.replace(/[^\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
  const chars = Array.from(shown);
  return chars.length > max ? `${chars.slice(0, max).join("")}… [+${chars.length - max} more characters not shown]` : shown;
}

function printHelp(): void {
  output(`ar v${VERSION} — AgentRecall CLI

JOURNAL:
  ar read [--date YYYY-MM-DD] [--section <name>]
  ar write <content> [--section <name>] [--palace-room <room>]
  ar capture <question> <answer> [--tags tag1,tag2] [--palace-room <room>]
  ar list [--limit N]
  ar search <query> [--include-palace]
  ar state read|write [data]
  ar cold-start
  ar archive [--older-than-days N]
  ar rollup [--min-age-days N] [--dry-run]

CARDS (loaded first by session_start):
  ar identity init          Create <root>/identity-card.md from a template (never overwrites)
  ar identity show          Print the owner identity card (file form: edit a copy, feed it back with set)
  ar identity set <file>    Replace the body from a file (≤1600 chars, secrets rejected, version +1)
  ar state show [--project <slug>]  Print the project state card (rewritten by every session_end)

PALACE:
  ar palace read [<room>] [--topic <name>]
  ar palace write <room> <content> [--importance high|medium|low] [--connections room1,room2]
  ar palace walk [--depth identity|active|relevant|full] [--focus <keyword>]
    depth: identity(~50t) active(~200t) relevant(~500t) full(~2000t)
  ar palace search <query>
  ar palace lint [--fix]

WRITE PATH GUIDE:
  ar write <content>             → journal (ephemeral; use for session notes)
  ar palace write <room> <text>  → palace (permanent; use for decisions, blockers, goals)
  ar capture <Q> <A>             → Q&A log (use for lessons and quick lookups)
  ar awareness update --insight "title" --evidence "ev"  → cross-session insights

AWARENESS:
  ar awareness read [--json]
  ar awareness update --insight "title" --evidence "ev" --applies-when kw1,kw2 [--source <s>] [--severity critical|important|minor]
  ar awareness rollup [--threshold N]

INSIGHT:
  ar insight <context> [--limit N] [--project <slug>]
  ar recall <context> [--limit N] [--project <slug>]  (alias for ar insight)

DIGEST (context cache):
  ar digest store --title "t" --scope "s" --content "c" [--ttl 168] [--global]  (--title or first positional arg)
  ar digest recall <query> [--limit N] [--stale] [--no-global]
  ar digest list [--stale]
  ar digest invalidate <id> [--reason "why"] [--global]

META:
  ar projects
  ar status [--json]   Project status board (human table by default; --json for structured data)
  ar synthesize [--entries N] [--focus full|decisions|blockers|goals] [--no-palace] [--consolidate]
  ar knowledge write --category <cat> --title "t" --what "w" --cause "c" --fix "f" [--severity critical|important|minor]
  ar knowledge read [--category <cat>]

DREAM (nightly pipeline — deterministic admission math, fix10):
  ar dream admit --file <candidates.json> [--run-date YYYY-MM-DD] [--journal-files N] [--journal-bytes N] [--corrections-new N]
      Admit-then-vote: ≥3 distinct (day, project) incidents in 7d promotes (same bar as the
      online path); 1–2x is admitted as a candidate; every decision carries a reason.
      Writes the night's yield record to <root>/dreams/yield-YYYY-MM-DD.json.
  ar dream health     Uptime + yield health (zero-yield streak, cause classification)
  ar dream sop        Print the versioned Step-3 SOP text for the dream prompt repoint

OUTCOMES (dream-audit verdicts — C3b):
  ar outcomes audit-candidates [--project <slug>] [--date YYYY-MM-DD]
      List corrections retrieved on that date with no verdict yet (JSON array).
      Default date: yesterday. Output: [{id, rule, severity, tags, retrieved_date, journal_file_paths}]
  ar outcomes record --project <slug> --id <correction-id> --kind not_triggered|recurred|heeded --evidence "<text>" [--audit-date YYYY-MM-DD]
      Record a dream-audit verdict. Evidence string is prefixed "dream-audit:".
      not_triggered is ONLY accepted from this path (enforced). 1/day dedup on audit-date.
      --audit-date defaults to yesterday; pass matching value from audit-candidates retrieved_date.
  ar outcomes audit --date YYYY-MM-DD | --backfill --since YYYY-MM-DD [--until YYYY-MM-DD]
      [--project <slug>] [--claude-dir <path>] [--dry-run]
      Evolution p1a — transcript-grounded verdicts (recurred/cited/ignored), NEVER the
      agent's own session summary. Evidence prefixed "transcript-audit:"; cited/ignored
      are ledger-only. Idempotent: re-running the same day writes zero new events.
  ar outcomes --help
      Show detailed help with agent instructions.

ASSOCIATION (Phase 2 S_ji graph — evolution p2):
  ar assoc rebuild [--store <path>] [--out <path>] [--dry-run] [--json]
      Full deterministic rebuild of the association graph from every project's
      corrections/_outcomes.jsonl "cited" events (Phase 1a). Writes
      <store>/association/edges.json unless --dry-run. Byte-identical on
      rebuild over an unchanged ledger.
  ar assoc stats [--store <path>] [--json]
      Reads edges.json: node/edge counts, weight histogram, degree
      distribution, top-10 heaviest edges. Renders "DEGENERATE: <reason>"
      when the graph has <5 edges or all edge weights are equal.
  ar assoc --help
      Show detailed help with agent instructions.

DIAGNOSTICS:
  ar scrub [--check]   Scrub stdin through the fail-CLOSED export guard and write to stdout.
      Default: stdin → scrubbed content on stdout; exit 0 (clean/redacted), 2 (secret survived scrub).
      --check: no output rewrite — exit 0 (clean), 1 (would be redacted), 2 (scrub-resistant residue).
        --check runs the SAME egress scrub as default mode, so exit 0 means default mode emits unchanged
        content (injection-tag stripping aside).
      Fail-closed pattern classes: AKIA (AWS), ghp_/gho_/ghs_/github_pat_/ghr_ (GitHub), sk- (OpenAI/Anthropic),
        xoxb-/xoxp-/xoxa-/xoxs- (Slack), glpat- (GitLab), npm_, _authToken, PEM private key/certificate blocks;
        3.5.2: secret-named KEY=value assignments, AWS secret access keys, URL-embedded credentials
        (scheme://user:pass@host), Authorization/Bearer/Basic values (digit/shape false-positive filter —
        the pre-3.5.2 "Bearer not scanned" exemption is REMOVED), Slack webhook URLs, high-entropy tokens,
        and PII (email with RFC-2606/noreply allowlist, IBAN mod-97, card PAN IIN+Luhn).
  ar stats             Show memory system health: corrections, feedback, insights, graph edges
  ar corrections rejected [--stats] [--json]  Survivorship-bias probe: corrections the capture gate discarded
  ar corrections export [--all-projects] [--include-retracted] [--since YYYY-MM-DD] [--to-backend]
      Vendor-neutral, fail-closed-scrubbed export. Without --to-backend: JSON to stdout (pipe to an adapter).
      With --to-backend: push to the MemoryBackend selected by AR_MEMORY_BACKEND env var (e.g. local-archive).
  ar corrections conflicts [--project <slug>]  List suspected supersession pairs (existing rule vs. newer
      conflicting rule) across active corrections. READ-ONLY — suggest-only, never mutates or auto-retracts.
  ar corrections retract <id> --superseded-by <newer-id> [--project <slug>]
      Human-confirmed, single-record retract (active:false, superseded_by set). Both <id> and
      --superseded-by must be explicit — no --all/--yes, no bulk mode, never auto-retracts.
  ar corrections retier [--write] [--store <path>] [--as-of YYYY-MM-DD] [--proposals-out <path>] [--json]
      Soft-constraint ladder (gate/nudge/watch) — cross-project. Dry-run by DEFAULT (reports the full
      tier table + proposal lists, writes nothing); --write persists via the locked record-write path.
      Demotion is automatic; archive/promote-to-gate stay proposal lists ONLY (never applied/deleted).
  ar corrections ingest-craft <outbox-path> [--json] [--trust-independent-verifier]
      Consume an agent-craft outbox (craft-outbox/v1 JSONL, ≤5MB, read-only): delivered → retrieved
      (craft-dispatch:), violated → recurred as WEAK craft-self-report: by default, premise_error →
      pending pool only (owner review). craft-independent-verifier: (adjudicated) only for lines with
      independent===true AND --trust-independent-verifier — trusts the WHOLE file; use only on an outbox
      you (or your own eval script) trust. Idempotent via <root>/craft-ingest/consumed.jsonl; prints
      delivered/weak/adjudicated/downgraded/pending/duplicate/invalid/unknown counts.
      ar hook-end also auto-consumes the outbox in safe mode (never trusted; AGENT_RECALL_CRAFT_AUTO_INGEST=0 disables).
  ar embeddings setup|rebuild|status   OPT-IN local semantic recall (fix7). \`setup\` installs the local ONNX
      runtime + downloads the model once (nothing ships in this package; zero cloud inference, no telemetry);
      \`rebuild\` (re)builds the content-hash-keyed vector index incrementally (--project <slug>, --force);
      \`status\` shows flag/model/index state. Enable with AGENT_RECALL_EMBEDDINGS=1 (or config.json
      "embeddings_enabled": true). Recall NEVER touches the network and degrades to lexical-only when
      the model/index is missing.
  ar mirror [--json]   The Mirror: first-person, citation-backed self-model from your real corrections/insights (personal-tier, local-only; omit --project for the cross-project mirror)
  ar doctor [--json]   READ-ONLY store integrity check: index drift, stale locks, stalled consolidation seam, merged-away project folders that came back (alias_source_reappeared)
  ar repair [--apply] [--json]  Remediate doctor findings (DRY-RUN unless --apply): reindex drift, remove dead locks, login-free drain
  ar hygiene [--json] [--project <slug>] [--baseline-update]
      DETECTION-ONLY store trash audit — junk project dirs, unbounded counter files, recurring-theme
      epidemics, case-fold forks, stale derived caches, root-level secret-shaped strings, missing
      corrections indexes, reserved-word slug collisions. NEVER mutates the store; the only write this
      command can make is its own baseline file, and only with --baseline-update.
      First run: \`ar hygiene --baseline-update\` to seed the baseline against everything already there.
      Every later bare run reports only NEW findings since that baseline; exit 1 only on a NEW red finding.
  ar hygiene --scrub-raw [--apply] [--json] [--project <slug>]
      Backfill for raw transcript dumps (journal/archive/raw) written before secrets were scrubbed at
      write time. DRY-RUN by default: counts the dumps that still hold secrets, changes nothing.
      --apply replaces those secrets in place (irreversible for the secret values; JSONL lines stay
      valid, frontmatter gets secretsRedacted). Prints counts only — never a secret value.
  ar rooms             Show palace rooms with entry counts and topic keywords
  ar sync-memory       Sync AgentRecall → Claude auto-memory (corrections + insights + rooms)
  ar health [--json]   Fail-loud hook health (continuity wave): recent hook failures (24h count + last
      failure), written by recordHookFailure() from every hook catch block. Empty state exits 0.
  ar resurrect [query] [--days N] [--json]
      Read-only cross-slug dead-session finder — recency + keyword ranked across recent-sessions.jsonl,
      raw archive dumps, and session cards. No query = pure recency. --days (default 14): scan window.
      --json: raw ContinuityBrief[] instead of the markdown brief. Empty result → helpful message, exit 0.

BOOTSTRAP:
  ar bootstrap               Scan machine for projects and show summary card
  ar bootstrap --source <dir1,dir2>  Also scan these custom directories
  ar bootstrap --dry-run     Preview what would be imported
  ar bootstrap --import      Import all new projects into AgentRecall
  ar bootstrap --import --project <slug>  Import a single project

MULTI-SESSION:
  ar sessions                List all Claude Code sessions active today (diagnostic)
  ar saveall [--dry-run]     Save all today's sessions to AgentRecall automatically
  ar usage-report <transcript-dir> <session-id> [--json]
      Token / cache / observed per-minute rate report for one Claude Code session and all its sub-agents,
      computed from the local transcript files (<transcript-dir> = ~/.claude/projects/<encoded-cwd>, <session-id>
      = the <uuid>.jsonl file name without extension). <transcript-dir> must be inside ~/.claude/projects, or
      inside the directory named by AGENT_RECALL_TRANSCRIPT_ROOT. Read-only; never opens the memory store. Default: text
      table. --json: full report plus a compact "usage" object you can pass to session_end.

PROJECT MERGE (owner-only; renames/merges a project and leaves an alias so the old name keeps working):
  ar project merge <from> <into> [--apply] [--state-card newer|from|into] [--json]
      Merge project <from> into <into>. DRY-RUN by default: prints every operation (move, append, merge,
      rewrite, rebuild, keep-aside, skip), collisions, the correction id map and any blockers; changes nothing.
      --apply: full verified backup under <root>/_merge-backups/<merge-id>/ first, then alias <from> → <into>,
      then the merge. Never overwrites: colliding items go to projects/<into>/_merged-from/<from>/.
      Re-run after a failure (or when projects/<from> reappears) to finish/sweep. Exit 2 = refused.
  ar project merge-undo <merge-id> [--force] [--json]
      Restore both projects from the backup. Refused when anything changed since the merge unless --force
      (then the current files are moved into the backup folder, never deleted; root files stay as they are).
      Undo the newest merge first: an older one is refused while a later merge of either project is in place.
  ar project alias <name> <target> [--json]
      Make <name> another name for the existing project <target> (no merge, nothing moved). Refused when
      <name> is itself a project (use merge), <target> does not exist, or <name> is already aliased elsewhere.
  ar project unalias <name> [--force] [--json]
      Remove an alias. One created by a merge needs --force (the old name becomes a separate project again).
  ar project aliases [--json]   List aliases (manual ones and merge-created ones) and recorded merges

UNCLAIMED STAGING (failed/zero-confidence resolutions land in _unclaimed/):
  ar claim --list            List staged session cards awaiting claim
  ar claim <sid> --project <slug>  Move a staged session's cards into a real project (logged, reversible)
  ar claim <sid> --undo      Reverse the last claim for a session

HOOKS (auto-fired by Claude Code hooks — no agent discipline needed):
  ar hook-start          Session start: load context, show watch_for warnings
  ar hook-end            Session end: auto-save journal if not already saved today
  ar hook-correction     Read UserPromptSubmit JSON from stdin, capture corrections silently
  ar hook-ambient        Read UserPromptSubmit JSON from stdin, inject relevant memories into context (precision-floored: ≥2 word overlap)
  ar hook-pretool        Read PreToolUse JSON from stdin, warn if command matches risky patterns (npm publish, git push, rm -rf, deploy, DROP TABLE)
  ar hook-save           Read UserPromptSubmit JSON from stdin, detect "save session"/"retain" phrases, prompt agent to call session_end()
  ar correct --goal "g" --correction "c" [--delta "d"]  Manually record a correction
  ar merge <target> <source>   Merge two journal files (append source into target, backup source)

SETUP:
  ar setup supabase [--backfill]   Backfill all local files to Supabase

GLOBAL FLAGS:
  --root <path>     Storage root (default: ~/.agent-recall)
  --project <slug>  Project override
  --help, -h        Show help
  --version, -v     Show version`);
}

async function main(): Promise<void> {
  if (!command || command === "--help" || command === "-h") {
    printHelp();
    return;
  }

  if (command === "--version" || command === "-v") {
    output(VERSION);
    return;
  }

  // Import core functions
  const core = await import("agent-recall-core");
  const project = globalProject;

  // P1 fence (TOW2-388, class-sweep follow-up): shared helper for CLI
  // hookless-host commands whose ONLY output mode surfaces retrieved/stored
  // memory content (journal/palace/knowledge/corrections/insights text) —
  // these commands have no separate `--json` machine-consumption contract to
  // preserve (unlike e.g. `ar awareness read --json` / `ar mirror --json`,
  // which stay unfenced by established precedent so scripts can still
  // `JSON.parse` them), so fencing the whole rendered payload here matches
  // the MCP smart-recall.ts precedent: fenceMemory(JSON.stringify(result)).
  // Never call this for a command that also serves a documented `--json`
  // machine-parseable contract — fencing there would corrupt valid JSON.
  function outputFenced(data: unknown): void {
    const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
    output(core.fenceMemory(text));
  }

  switch (command) {
    case "read": {
      const result = await core.journalRead({
        date: getFlag("--date", rest) ?? "latest",
        section: getFlag("--section", rest) ?? "all",
        project,
      });
      // P1 fence (class-sweep): `content` is raw journal prose, up to 20000
      // chars — the CLI hookless-host equivalent of the fenced `agent-recall://`
      // journal resource / recall() excerpts.
      outputFenced(result);
      break;
    }
    case "write": {
      const content = rest.filter((a) => !a.startsWith("--")).join(" ");
      const result = await core.journalWrite({
        content,
        section: getFlag("--section", rest),
        palace_room: getFlag("--palace-room", rest),
        project,
        saveType: "arsave",
      });
      output(result);
      break;
    }
    case "capture": {
      const positional = rest.filter((a) => !a.startsWith("--"));
      const question = positional[0] || "";
      const answer = positional[1] || "";
      const tagsStr = getFlag("--tags", rest);
      const tags = tagsStr ? tagsStr.split(",") : undefined;
      const result = await core.journalCapture({
        question,
        answer,
        tags,
        palace_room: getFlag("--palace-room", rest),
        project,
      });
      output(result);
      break;
    }
    case "list": {
      const limit = getFlag("--limit", rest);
      const result = await core.journalList({
        project,
        limit: limit ? parseInt(limit) : 10,
      });
      // P1 fence (class-sweep): `entries[].title` is extracted verbatim from
      // journal file content (first `# heading` line) — real retrieved prose.
      outputFenced(result);
      break;
    }
    case "search": {
      const query = rest.filter((a) => !a.startsWith("--"))[0] || "";
      const result = await core.journalSearch({
        query,
        project,
        section: getFlag("--section", rest),
        include_palace: hasFlag("--include-palace", rest),
      });
      // P1 fence (class-sweep): `results[].excerpt` quotes journal + palace
      // content verbatim — the CLI hookless-host equivalent of recall()'s
      // fenced result list. `_note` is AR's own advisory text (not retrieved
      // memory) and is printed separately to stderr, outside the fence.
      outputFenced(result);
      if (result._note) {
        process.stderr.write(`\n[ar] ${result._note}\n`);
      }
      break;
    }
    case "state": {
      const sub = rest[0];
      if (sub === "show") {
        let slug: string;
        try { slug = await core.resolveProject(project); } catch (e) {
          process.stderr.write(`${e instanceof Error ? e.message : String(e)}\nagent_instruction: pass a valid --project <slug> (a name that contains a letter and follows the rules above), or omit --project to use the current directory's project.\n`);
          process.exitCode = 1;
          break;
        }
        const card = core.readStateCard(slug);
        if (!card) output(`No state card for ${slug} yet — the next session_end writes it.`);
        else if (!core.stateCardHasContent(card)) output(`State card for ${slug} has no fields yet (updated ${card.updated.slice(0, 10)}) — the next session_end fills it.`);
        else outputFenced(core.formatStateSection(card).join("\n")); // agent-authored → fenced
        break;
      }
      const action = (sub as "read" | "write") || "read";
      const data =
        rest[1] && !rest[1].startsWith("--") ? rest[1] : undefined;
      const result = await core.journalState({
        action,
        data,
        date: getFlag("--date", rest) ?? "latest",
        project,
      });
      // P1 fence (class-sweep): a "read" returns the raw SessionState —
      // completed/failures/insights/next_actions/state/counts are all
      // free-text fields a PRIOR (possibly compromised) session wrote via
      // `ar state write`. A "write" only echoes back THIS call's own counts
      // (not retrieved memory), so it stays unfenced.
      if (action === "read") {
        outputFenced(result);
      } else {
        output(result);
      }
      break;
    }
    case "identity": {
      // Cards v1 (G2) — the only identity-card write path in v1.
      const sub = rest[0];
      const fail = (msg: string, fix: string) => { process.stderr.write(`${msg}\nagent_instruction: ${fix}\n`); process.exitCode = 1; };
      const ioFail = (e: unknown) => fail(`identity card write failed: ${String(e)}`, "check that the store root is a writable directory (ar --root <dir>), then retry.");
      if (sub === "init") {
        // Existence is a filesystem fact: readIdentityCard() returns null for an empty/binary/UTF-16 file
        // (PowerShell 5.1 `>` writes UTF-16), and init must never overwrite the owner's file.
        const cardPath = core.identityCardPath();
        if (fs.existsSync(cardPath)) {
          const existing = core.readIdentityCard();
          if (existing) fail(`identity card already exists at ${cardPath} (v${existing.version})`, "edit a copy, then run `ar identity set <copy>`; init never overwrites.");
          else fail(`identity card file exists at ${cardPath} but could not be read`, `the card file exists but could not be read; fix or remove ${cardPath} before running init`);
          break;
        }
        try {
          const card = core.writeIdentityCard(IDENTITY_TEMPLATE);
          output({ path: card.path, version: card.version, chars: card.body.length });
        } catch (e) { ioFail(e); }
      } else if (sub === "show") {
        const card = core.readIdentityCard();
        if (card) outputFenced(core.serializeIdentityCard(card).trimEnd()); // the file form: `ar identity show > card.md` feeds straight back into set
        else fail(`No identity card at ${core.identityCardPath()}`, "create one with `ar identity init`.");
      } else if (sub === "set") {
        if (!rest[1]) { fail("usage: ar identity set <file>", "pass the path of a UTF-8 markdown file holding the card body; `ar identity show > card.md` gives an editable copy."); break; }
        let text = "";
        try { text = core.unfenceMemory(core.normalizeCardText(fs.readFileSync(rest[1], "utf-8"))); } catch (e) { fail(`cannot read ${rest[1]}: ${String(e)}`, "pass the path of a markdown file with the card body."); break; }
        const parsed = core.parseIdentityCard(text);
        try {
          const card = core.writeIdentityCard(parsed.malformed ? text : parsed.card.body);
          output({ path: card.path, version: card.version, chars: card.body.length });
        } catch (e) {
          if (!(e instanceof core.IdentityCardError)) ioFail(e);
          else {
            const fix = { too_long: `shorten the body to ≤${core.IDENTITY_BODY_CAP} characters`, secret: "remove the secret — the card is loaded into every session", empty: "add at least one line of owner context", binary: "save the file as UTF-8 (it holds NUL bytes, typically a UTF-16 save from PowerShell 5.1)" }[e.code];
            fail(e.message, `${fix}, then re-run ar identity set.`);
          }
        }
      } else {
        fail("usage: ar identity init | show | set <file>", "pick one of the three sub-commands.");
      }
      break;
    }
    case "cold-start": {
      const result = await core.journalColdStart({ project });
      // P1 fence (TOW2-388): named fix — `ar cold-start` is AGENTS.md's
      // documented hookless-host CLI equivalent of the `session_start` MCP
      // tool (already fenced in session-start.ts). The entire payload
      // (p0_corrections, trajectory, awareness_summary, top_rooms, cache
      // entries) is retrieved/stored memory — same rationale as
      // smart-recall.ts's whole-blob fence.
      outputFenced(result);
      break;
    }
    case "archive": {
      const days = getFlag("--older-than-days", rest);
      const result = await core.journalArchive({
        older_than_days: days ? parseInt(days) : 7,
        project,
      });
      // P1 fence (completeness-harness find, 2026-08-19): `summaries[]`
      // quotes the first line of each archived entry's own stored Brief
      // section verbatim — genuinely retrieved memory, not administrative
      // counts alone. Missed by all three prior hand-enumeration passes.
      outputFenced(result);
      break;
    }
    case "rollup": {
      const minAge = getFlag("--min-age-days", rest);
      const minEntries = getFlag("--min-entries", rest);
      const result = await core.journalRollup({
        min_age_days: minAge ? parseInt(minAge) : 7,
        min_entries: minEntries ? parseInt(minEntries) : 2,
        dry_run: hasFlag("--dry-run", rest),
        project,
      });
      // P1 fence (completeness-harness find, 2026-08-19): `summariesCreated[]`
      // is synthesizeWeek()'s output — quotes journal decisions/blockers/
      // completed/next-step text verbatim. Missed by all three prior
      // hand-enumeration passes (this command has no direct MCP tool
      // equivalent to have caught it "for parity").
      outputFenced(result);
      break;
    }
    case "project": {
      // Owner-only project merge / aliases. Every path-reaching argument (slugs, merge id, --state-card) is validated
      // by core before it reaches a path. Refusals exit 2 (process.exitCode, never process.exit: no finally is skipped).
      const sub = rest[0];
      const pRest = rest.slice(1);
      const json = hasFlag("--json", pRest);
      const positional = pRest.filter((a, i) => !a.startsWith("--") && pRest[i - 1] !== "--state-card");
      const emitError = (code: string, message: string, instruction: string, exit: number): void => {
        if (json) output({ ok: false, error: { code, message, agent_instruction: instruction } });
        else process.stderr.write(`Error: ${printableLine(message)}\nagent_instruction: ${printableLine(instruction)}\n`);
        process.exitCode = exit;
      };
      // Plan lines carry file names (content-derived): every text line is printed through printableLine().
      const say = (text: string): void => output(text.split("\n").map((l) => printableLine(l)).join("\n"));
      try {
        if (sub === "merge") {
          if (positional.length !== 2) {
            emitError("usage", "usage: ar project merge <from> <into> [--apply] [--state-card newer|from|into] [--json]", "pass exactly two project slugs; run `ar projects` to list them.", 2);
            break;
          }
          const [from, into] = positional;
          const stateCardRaw = getFlag("--state-card", pRest);
          if (hasFlag("--state-card", pRest) && !["newer", "from", "into"].includes(stateCardRaw ?? "")) {
            emitError("invalid_option", "--state-card must be newer, from or into.", "pass --state-card newer|from|into.", 2);
            break;
          }
          const stateCard = stateCardRaw as "newer" | "from" | "into" | undefined;
          if (!hasFlag("--apply", pRest)) {
            const plan = await core.planProjectMerge({ from, into, ...(stateCard ? { stateCard } : {}) });
            if (json) output({ ok: plan.blockers.length === 0, dry_run: true, plan });
            else say(`${core.formatProjectMergePlan(plan)}\n\n(dry-run — pass --apply to merge; nothing was changed)`);
            if (plan.blockers.length) process.exitCode = 2;
            break;
          }
          const result = await core.applyProjectMerge({ from, into, ...(stateCard ? { stateCard } : {}) });
          if (json) output({ ok: true, ...result });
          else if (result.status === "nothing-to-do") say(`nothing to do: "${from}" is already merged into "${into}" (alias in place, no directory left).`);
          else {
            const fc = result.final_check;
            say([
              core.formatProjectMergePlan(result.plan),
              "",
              `merged "${from}" into "${into}" — merge id ${result.merge_id}`,
              `backup: ${result.backup_dir}`,
              ...(result.concurrent_writes?.length
                ? [`written while the merge ran (kept, not in the backup; a strict undo refuses, --force keeps them aside):`, ...result.concurrent_writes.map((c) => `  - ${c.rel} (${c.how})`)]
                : []),
              result.from_dir_removed ? `projects/${from} removed (empty).` : `projects/${from} kept — files left in it: ${result.leftovers.join(", ")}`,
              fc ? `final check: palace index drift ${fc.index_drift.length ? fc.index_drift.join("; ") : "none"}; new ledger divergence ${fc.ledger_divergence_new.length ? fc.ledger_divergence_new.join(", ") : "none"}` +
                (fc.ledger_divergence_preexisting.length ? ` (pre-existing: ${fc.ledger_divergence_preexisting.join(", ")})` : "") : "",
              `undo: ar project merge-undo ${result.merge_id}`,
            ].filter((l) => l !== "").join("\n"));
          }
          break;
        }
        if (sub === "merge-undo") {
          if (positional.length !== 1) {
            emitError("usage", "usage: ar project merge-undo <merge-id> [--force] [--json]", "pass one merge id; `ar project aliases` lists them.", 2);
            break;
          }
          const result = await core.undoProjectMerge({ mergeId: positional[0], force: hasFlag("--force", pRest) });
          if (json) output({ ok: true, ...result });
          else {
            say([
              `undone merge ${result.merge_id} (${result.mode})`,
              `restored: ${result.restored.join(", ")}`,
              ...(result.not_restored.length ? ["not restored:", ...result.not_restored.map((n) => `  - ${n}`)] : []),
              `files present before the undo were moved to: ${result.displaced_to}`,
            ].join("\n"));
          }
          break;
        }
        if (sub === "alias") {
          if (positional.length !== 2) {
            emitError("usage", "usage: ar project alias <name> <target> [--json]", "pass the new name and an existing project slug.", 2);
            break;
          }
          const res = await core.createProjectAlias({ name: positional[0], target: positional[1] });
          if (json) output({ ok: true, ...res });
          else say(res.status === "unchanged" ? `"${res.name}" already points at "${res.target}"; nothing changed.` : `alias added: "${res.name}" → "${res.target}". Agents that name "${res.name}" now read and write "${res.target}".`);
          break;
        }
        if (sub === "unalias") {
          if (positional.length !== 1) {
            emitError("usage", "usage: ar project unalias <name> [--force] [--json]", "pass the alias name; `ar project aliases` lists them.", 2);
            break;
          }
          const res = await core.removeManualProjectAlias({ name: positional[0], force: hasFlag("--force", pRest) });
          if (json) output({ ok: true, ...res });
          else say(`alias removed: "${res.name}" no longer points at "${res.target}".`);
          break;
        }
        if (sub === "aliases") {
          const aliases = core.readProjectAliases().aliases;
          const merges = core.listProjectMerges();
          if (json) {
            output({ ok: true, aliases: Object.fromEntries(Object.entries(aliases).map(([k, v]) => [k, { ...v, kind: v.merge_id !== null ? "merge" : "manual" }])), merges });
            break;
          }
          const keys = Object.keys(aliases).sort();
          const manual = keys.filter((k) => aliases[k].merge_id === null), merged = keys.filter((k) => aliases[k].merge_id !== null);
          const row = (k: string): string => {
            const a = aliases[k];
            const end = core.resolveProjectAlias(k).slug;
            return `  ${k} → ${a.to}${end !== a.to ? ` (→ ${end})` : ""}${a.merge_id !== null ? `   merge ${a.merge_id}` : ""}${a.created ? `   ${a.created}` : ""}`;
          };
          const lines = keys.length ? [] : ["no project aliases."];
          if (manual.length) lines.push("manual aliases (ar project alias):", ...manual.map(row));
          if (merged.length) lines.push(...(manual.length ? [""] : []), "aliases left by merges:", ...merged.map(row));
          if (merges.length) {
            lines.push("", "merges:");
            for (const m of merges) lines.push(`  ${m.merge_id}  ${m.from} → ${m.into}  ${m.status}`);
          }
          say(lines.join("\n"));
          break;
        }
        emitError("usage", `unknown subcommand "${String(sub ?? "").slice(0, 40)}"`, "use `ar project merge|merge-undo|alias|unalias|aliases` (see `ar --help`).", 2);
      } catch (err) {
        if (err instanceof core.ProjectMergeError) {
          emitError(err.code, err.message.replace(/ agent_instruction: [\s\S]*$/, ""), err.agent_instruction, 2);
        } else {
          const message = err instanceof Error ? err.message : String(err);
          const m = / agent_instruction: ([\s\S]*)$/.exec(message);
          emitError(err instanceof Error && err.name === "LockContentionError" ? "lock_contention" : "error",
            m ? message.slice(0, m.index) : message,
            m ? m[1] : "nothing was lost: re-run the same command (a merge resumes where it stopped); if it keeps failing, report the error.", 1);
        }
      }
      break;
    }
    case "projects": {
      const result = await core.journalProjects();
      output(result);
      break;
    }
    case "status": {
      const board = await core.projectBoard();
      if (hasFlag("--json", rest)) {
        // Not fenced: established `--json` precedent (raw machine-parseable
        // contract), same as `ar awareness read --json` / `ar mirror --json`.
        output(board);
      } else {
        const boardWidth = process.stdout.columns
          ? Math.min(110, Math.max(80, process.stdout.columns))
          : 100;
        // P1 fence (completeness-harness find, 2026-08-19): each project
        // row's detail column is extractNext()'s output — the journal's
        // `## Next` section (or `## Brief` first line) quoted verbatim
        // across EVERY project on the board. Missed by all three prior
        // hand-enumeration passes.
        output(core.fenceMemory(core.renderBoard(board, { boardWidth })));
      }
      break;
    }
    case "palace": {
      const sub = rest[0];
      const palaceRest = rest.slice(1);
      switch (sub) {
        case "read": {
          const room = palaceRest.find((a) => !a.startsWith("--"));
          const result = await core.palaceRead({
            room,
            topic: getFlag("--topic", palaceRest),
            project,
          });
          // P1 fence (class-sweep): `content` is raw palace room markdown
          // (up to 20000 chars) — the CLI hookless-host equivalent of the
          // fenced palace/awareness resources.
          outputFenced(result);
          break;
        }
        case "write": {
          const knownPalaceFlags = new Set(["--topic", "--importance", "--connections", "--project", "--root"]);
          const positional: string[] = [];
          for (let i = 0; i < palaceRest.length; i++) {
            const arg = palaceRest[i];
            if (knownPalaceFlags.has(arg)) { i++; continue; } // skip flag + its value
            if (/^--[a-z]/.test(arg)) continue;                  // skip unknown/future flags (but not --- YAML separators)
            positional.push(arg);
          }
          const room = positional[0] || "";
          const content = positional.slice(1).join(" ");
          const DEFAULT_ROOM_SLUGS = new Set(["goals", "architecture", "decisions", "blockers", "alignment", "knowledge"]);
          if (room && !DEFAULT_ROOM_SLUGS.has(room)) {
            process.stderr.write(
              `[ar] Note: '${room}' is not a default room. Creating new room. ` +
              `Default rooms: ${Array.from(DEFAULT_ROOM_SLUGS).join(", ")}\n`
            );
          }
          const result = await core.palaceWrite({
            room,
            content,
            topic: getFlag("--topic", palaceRest),
            importance:
              (getFlag("--importance", palaceRest) as Importance) ||
              undefined,
            connections: getFlag("--connections", palaceRest)?.split(","),
            project,
          });
          output(result);
          break;
        }
        case "walk": {
          const result = await core.palaceWalk({
            depth:
              (getFlag("--depth", palaceRest) as WalkDepth) ?? "active",
            focus: getFlag("--focus", palaceRest),
            project,
          });
          // P1 fence (class-sweep): `content` is identity + awareness +
          // room narrative text assembled from stored palace content.
          outputFenced(result);
          break;
        }
        case "search": {
          const query = palaceRest.find((a) => !a.startsWith("--")) || "";
          const result = await core.palaceSearch({
            query,
            room: getFlag("--room", palaceRest),
            project,
          });
          // P1 fence (class-sweep): `results[].excerpt` quotes palace room
          // content verbatim.
          outputFenced(result);
          break;
        }
        case "lint": {
          const result = await core.palaceLint({
            fix: hasFlag("--fix", palaceRest),
            project,
          });
          output(result);
          break;
        }
        default:
          process.stderr.write(`Unknown palace subcommand: ${sub}\n`);
          process.exit(1);
      }
      break;
    }
    case "awareness": {
      const sub = rest[0];
      if (sub === "read") {
        if (hasFlag("--json", rest)) {
          output(core.readAwarenessState());
        } else {
          // P1 fence (TOW2-388): raw awareness.md content, printed directly
          // to stdout for a human/agent to read or pipe onward — same
          // surfacing class as the MCP awareness resource.
          const content = core.readAwareness();
          output(content ? core.fenceMemory(content) : "(no awareness file)");
        }
      } else if (sub === "update") {
        const result = await core.awarenessUpdate({
          insights: [
            {
              title: getFlag("--insight", rest) || "",
              evidence: getFlag("--evidence", rest) || "",
              applies_when: (getFlag("--applies-when", rest) || "")
                .split(",")
                .filter(Boolean),
              source: getFlag("--source", rest) || "",
              severity:
                (getFlag("--severity", rest) as "critical" | "important" | "minor") ||
                "important",
            },
          ],
          trajectory: getFlag("--trajectory", rest),
        });
        output(result);
      } else if (sub === "rollup") {
        const thresholdStr = getFlag("--threshold", rest);
        const threshold = thresholdStr !== undefined ? parseInt(thresholdStr, 10) : 3;
        if (isNaN(threshold) || threshold < 1) {
          process.stderr.write(`Error: --threshold must be a positive integer (got: ${thresholdStr})\n`);
          process.exit(1);
        }
        try {
          const { promoted, skipped } = await core.promoteConfirmedInsights(threshold);
          if (promoted.length === 0) {
            process.stdout.write(`No new insights to promote (threshold: ${threshold}).\n`);
          } else {
            // P1 fence (class-sweep): `promoted` titles are stored insight
            // text crossing the confirmation threshold \u2014 genuine retrieved
            // memory, fenced as one block (header + footer commingled,
            // same tradeoff as check-action.ts's warningLines block).
            const rollupLines = [
              `Promoted ${promoted.length} insight(s) to awareness:`,
              ...promoted.map((title) => `  \u2022 ${title}`),
              `Skipped ${skipped.length} (already in awareness or below threshold).`,
            ];
            process.stdout.write(core.fenceMemory(rollupLines.join("\n")) + "\n");
          }
        } catch (e: unknown) {
          const message = e instanceof Error ? e.message : String(e);
          process.stderr.write(`Error: ${message}\n`);
          process.exit(1);
        }
      } else {
        process.stderr.write(`Unknown awareness subcommand: ${sub}\n`);
        process.exit(1);
      }
      break;
    }
    case "insight":
    case "recall": {
      const context = rest.filter((a) => !a.startsWith("--")).join(" ");
      const limit = getFlag("--limit", rest);
      const insightProject = getFlag("--project", rest) ?? project;
      if (insightProject) {
        // Scoped recall: use smartRecall which accepts project and filters palace/journal/insights
        const result = await core.smartRecall({
          query: context,
          project: insightProject,
          limit: limit ? parseInt(limit) : 5,
        });
        // P1 fence (TOW2-388): named fix — `ar recall`/`ar insight` (project
        // branch) is AGENTS.md's documented hookless-host CLI equivalent of
        // the `recall` MCP tool, which routes through the SAME smartRecall()
        // and is already fenced (recall.ts). Whole payload is retrieved
        // memory — same rationale as smart-recall.ts's whole-blob fence.
        outputFenced(result);
      } else {
        const result = await core.recallInsight({
          context,
          limit: limit ? parseInt(limit) : 5,
        });
        // P1 fence (TOW2-388): named fix — the non-project branch routes
        // through core.recallInsight(), the same function the (unregistered,
        // parity-fenced) recall_insight MCP tool uses. `awareness` here is
        // the same up-to-200-line awareness.md dump recall-insight.ts fences.
        outputFenced(result);
      }
      break;
    }
    case "synthesize": {
      const entries = getFlag("--entries", rest);
      const result = await core.contextSynthesize({
        entries: entries ? parseInt(entries) : 5,
        focus:
          (getFlag("--focus", rest) as "full" | "decisions" | "blockers" | "goals") ??
          "full",
        include_palace: !hasFlag("--no-palace", rest),
        consolidate: hasFlag("--consolidate", rest),
        project,
      });
      // P1 fence (class-sweep): `synthesis` quotes journal decisions/blockers/
      // goals/observations verbatim — a full memory digest, same class as
      // context-synthesize's (unregistered) MCP tool would surface.
      outputFenced(result);
      break;
    }
    case "consolidate": {
      // L2: LOGIN-FREE / LLM-FREE safety pass. `ar consolidate --safety` runs the
      // three background safety steps (decay, prune the unbounded raw archive,
      // graduate above-threshold crystallization candidates) directly — NO Claude
      // login, NO OpenAI key, NO async-queue dependency. `--dry-run` computes
      // counts but writes nothing.
      if (hasFlag("--safety", rest)) {
        const slug = await core.resolveProject(project);
        const result = await core.runSafetyConsolidation(slug, {
          dryRun: hasFlag("--dry-run", rest),
        });
        // P1 fence (class-sweep): `graduated.graduatedTitles` are stored
        // insight titles crossing the crystallization threshold.
        outputFenced(result);
        break;
      }

      // Wave 5: in-repo replacement for the external ~/.aam consolidation prompt.
      // Surfaces the versioned consolidation prompt + decay report + crystallization
      // candidates + DRAFT skill proposals. INVOCABLE ONLY — no cron created.
      // runDecayPass defaults to --dry-run; pass --apply to actually flag archives.
      const slug = await core.resolveProject(project);
      const dryRun = !hasFlag("--apply", rest);
      let decay = null;
      try {
        decay = await core.runDecayPass(slug, { dryRun });
      } catch {
        decay = null;
      }
      const reflect = await core.sessionEndReflect({ project: slug });
      const prompt = core.buildConsolidationPrompt(slug, reflect.bundle);
      let candidates: import("agent-recall-core").CrystallizationCandidate[] = [];
      try {
        // fix10: LLM-directed surface — crystallized insights count as evidence.
        candidates = core.findCrystallizationCandidates({ includeCrystallizedEvidence: true });
      } catch {
        candidates = [];
      }
      let drafts: import("agent-recall-core").ProposedSkill[] = [];
      try {
        drafts = await core.proposeSkillsFromPhases(slug);
      } catch {
        drafts = [];
      }
      // P1 fence (class-sweep): `prompt` is an LLM-directed prompt literally
      // built to be pasted into/read by an agent, quoting journal excerpts +
      // correction rule text + phase syntheses verbatim; `crystallization_candidates`
      // carries insight_titles, `skill_drafts` carries how_solved/synthesis-
      // derived step text. The whole payload is memory-derived — fence it.
      outputFenced({
        project: slug,
        dry_run: dryRun,
        decay,
        crystallization_candidates: candidates,
        skill_drafts: drafts,
        prompt,
      });
      break;
    }
    case "dream": {
      // fix10 (2026-09-12): deterministic admission math for the nightly
      // dreaming pipeline. The SOP extracts candidates (LLM judgment); THIS
      // command decides admission/promotion (tested code) and writes the
      // night's yield record so zero-output nights can never run silent.
      const sub = rest[0];
      if (sub === "admit") {
        const file = getFlag("--file", rest);
        const inlineJson = getFlag("--json", rest);
        if (!file && !inlineJson) {
          process.stderr.write(
            "Usage: ar dream admit --file <candidates.json> | --json '<json>'\n" +
            "  [--run-date YYYY-MM-DD] [--journal-files N] [--journal-bytes N] [--corrections-new N]\n" +
            "Input: array of candidates, or {\"candidates\": [...]}.\n" +
            "Candidate: {\"title\": \"...\", \"observations\": [{\"date\": \"YYYY-MM-DD\", \"project\": \"slug\"}], \"applies_when\": [\"kw\"], \"evidence\": \"...\"}\n",
          );
          process.exit(1);
        }
        let parsed: unknown;
        try {
          const raw = file ? fs.readFileSync(file, "utf-8") : inlineJson!;
          parsed = JSON.parse(raw);
        } catch (e: unknown) {
          process.stderr.write(`Error: could not read/parse candidates JSON: ${e instanceof Error ? e.message : String(e)}\n`);
          process.exit(1);
        }
        const candidates = Array.isArray(parsed)
          ? parsed
          : (parsed as { candidates?: unknown[] })?.candidates;
        if (!Array.isArray(candidates)) {
          process.stderr.write("Error: input must be a JSON array of candidates or {\"candidates\": [...]}\n");
          process.exit(1);
        }
        // Untrusted-input validation BEFORE any store write: every entry must
        // carry a string title and an observations array.
        const shapeErrors: string[] = [];
        candidates.forEach((c, i) => {
          const cand = c as { title?: unknown; observations?: unknown };
          if (typeof cand?.title !== "string" || cand.title.trim() === "") shapeErrors.push(`candidate[${i}]: missing/empty title`);
          if (!Array.isArray(cand?.observations)) shapeErrors.push(`candidate[${i}]: observations must be an array`);
        });
        if (shapeErrors.length > 0) {
          process.stderr.write(`Error: invalid candidates:\n  ${shapeErrors.join("\n  ")}\n`);
          process.exit(1);
        }
        const runDateStr = getFlag("--run-date", rest);
        let runDate: Date | undefined;
        if (runDateStr) {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(runDateStr)) {
            process.stderr.write(`Error: --run-date must be YYYY-MM-DD (got: ${runDateStr})\n`);
            process.exit(1);
          }
          const [y, m, d] = runDateStr.split("-").map(Number);
          runDate = new Date(y, m - 1, d, 2, 0, 0); // the dream's canonical 2 AM
          // LOW-5 (class-not-instance): observation dates get rollover
          // validation in core (dayToUtcMs); the run date is the same input
          // class — reject impossible dates instead of letting Date roll
          // 2026-02-31 into a 2026-03-03 run.
          if (runDate.getFullYear() !== y || runDate.getMonth() !== m - 1 || runDate.getDate() !== d) {
            process.stderr.write(`Error: --run-date is not a real calendar date (got: ${runDateStr})\n`);
            process.exit(1);
          }
        }
        const num = (flag: string): number | undefined => {
          const v = getFlag(flag, rest);
          if (v === undefined) return undefined;
          const n = parseInt(v, 10);
          return Number.isNaN(n) ? undefined : n;
        };
        const corpus = {
          ...(num("--journal-files") !== undefined ? { journal_files: num("--journal-files") } : {}),
          ...(num("--journal-bytes") !== undefined ? { journal_bytes: num("--journal-bytes") } : {}),
          ...(num("--corrections-new") !== undefined ? { corrections_new: num("--corrections-new") } : {}),
        };
        const report = await core.runDreamAdmission(candidates as import("agent-recall-core").DreamCandidate[], {
          ...(runDate ? { runDate } : {}),
          ...(Object.keys(corpus).length > 0 ? { corpus } : {}),
        });
        // P1 fence: decisions carry candidate titles + promoted insight titles
        // (memory-derived), same class as `ar consolidate`'s payload.
        outputFenced(report);
      } else if (sub === "health") {
        output(core.getDreamHealth());
      } else if (sub === "sop") {
        output(core.DREAM_STEP3_SOP);
      } else {
        process.stderr.write(
          `Unknown dream subcommand: ${sub ?? "(none)"}\nUsage:\n` +
          "  ar dream admit --file <candidates.json> [--run-date YYYY-MM-DD] [--journal-files N] [--journal-bytes N] [--corrections-new N]\n" +
          "  ar dream health\n" +
          "  ar dream sop\n",
        );
        process.exit(1);
      }
      break;
    }
    case "blind-spots": {
      // Wave 5: read or recompute the corrections-derived behavioral profile.
      // The profile lives in the PERSONAL tier (sync-excluded). INVOCABLE ONLY.
      const slug = await core.resolveProject(project);
      if (hasFlag("--recompute", rest)) {
        const profile = core.recomputeBlindSpots(slug);
        // P1 fence (class-sweep): `blind_spots[].tendency`/`.example_rule`
        // are prose derived directly from correction/alignment text.
        outputFenced(profile);
      } else {
        const profile = core.readBlindSpots(slug);
        if (profile) {
          outputFenced(profile);
        } else {
          output("none yet — run `ar blind-spots --recompute` after corrections accumulate");
        }
      }
      break;
    }
    case "corrections": {
      const sub = rest[0];
      switch (sub) {
        case "rejected": {
          // Survivorship-bias probe — READ-ONLY view of corrections the capture
          // gate discarded (corrections/_rejected.jsonl). `--stats` aggregates
          // discard count, rate (vs. accepted), and top reasons. `--json` raw.
          const slug = await core.resolveProject(project);
          const accepted = core.readCorrections(slug).length;
          if (hasFlag("--stats", rest) || rest.length === 1) {
            const stats = core.getRejectedStats(slug, accepted);
            if (hasFlag("--json", rest)) {
              output(stats);
            } else {
              const lines: string[] = [
                `discarded corrections (${slug}): ${stats.discarded}`,
                `accepted: ${stats.accepted ?? "?"}`,
                stats.rate !== undefined
                  ? `discard rate: ${(stats.rate * 100).toFixed(1)}% (${stats.discarded}/${(stats.accepted ?? 0) + stats.discarded})`
                  : `discard rate: unknown (accepted count unavailable)`,
              ];
              if (stats.top_reasons.length > 0) {
                lines.push("top reasons:");
                for (const r of stats.top_reasons) {
                  lines.push(`  ${r.count}× ${r.reason}`);
                }
              } else {
                lines.push("no rejections logged yet");
              }
              output(lines.join("\n"));
            }
          } else {
            // List raw rows. P1 fence (class-sweep): `rule`/`context` are the
            // original attempted-correction text that the capture gate
            // REJECTED — still viewable raw here, so still a live injection
            // vector if replayed into an agent's context. `--stats` above
            // (reason labels only, gate-generated categorical strings, never
            // user-authored) is intentionally left unfenced.
            outputFenced(core.readRejectedCorrections(slug));
          }
          break;
        }
        case "export": {
          // Vendor-neutral, fail-closed-scrubbed export of corrections — the one
          // supported egress contract for external memory backends. Active-only +
          // current project by default; --all-projects / --include-retracted / --since widen it.
          // --to-backend: instead of printing JSON to stdout, push to the configured
          //   MemoryBackend (AR_MEMORY_BACKEND env selects the backend). Prints a
          //   summary of accepted/rejected counts. Explicit invocation only — no
          //   automatic sync in this version.
          const allProjects = hasFlag("--all-projects", rest);
          const includeRetracted = hasFlag("--include-retracted", rest);
          const toBackend = hasFlag("--to-backend", rest);
          const since = getFlag("--since", rest);
          if (since !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(since)) {
            process.stderr.write(`Invalid --since "${since}" — expected YYYY-MM-DD\n`);
            process.exitCode = 1;
            break;
          }
          const opts: Parameters<typeof core.exportCorrections>[0] = {
            ...(includeRetracted ? { includeRetracted: true } : {}),
            ...(since ? { since } : {}),
          };
          if (!allProjects) {
            opts.project = await core.resolveProject(project);
          }
          try {
            const rows = core.exportCorrections(opts);
            // Non-blocking heads-up before a broad dump (stderr — does not pollute the JSON pipe).
            if (allProjects) {
              const projCount = new Set(rows.map((r) => r.project)).size;
              process.stderr.write(`[ar] exporting ${rows.length} corrections across ${projCount} projects (retracted: ${includeRetracted ? "yes" : "no"})\n`);
            }

            if (toBackend) {
              // Push to the configured MemoryBackend instead of printing JSON.
              const backend = await core.getMemoryBackend();
              if (!(await backend.available())) {
                process.stderr.write(
                  `[ar] no memory backend configured — set AR_MEMORY_BACKEND (e.g. local-archive) and retry\n`
                );
                process.exitCode = 1;
                break;
              }
              process.stderr.write(`[ar] pushing ${rows.length} corrections to backend: ${backend.name()}\n`);
              const result = await backend.retain(rows);
              output({
                backend: backend.name(),
                submitted: rows.length,
                accepted: result.accepted.length,
                rejected: result.rejected.length,
                rejected_detail: result.rejected,
              });
              if (result.rejected.length > 0) {
                process.stderr.write(
                  `[ar] warning: ${result.rejected.length} record(s) rejected by backend\n`
                );
                // Non-zero exit when ANY record was rejected so scripts can gate on it.
                process.exitCode = 1;
              }
            } else {
              // Always machine-readable: this output is meant to be piped into an adapter.
              output(rows);
            }
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            process.stderr.write(`Export aborted (fail-closed): ${msg}\n`);
            process.exitCode = 1;
          }
          break;
        }
        case "conflicts": {
          // v4 W5 (design memo Wave 5, 2026-09-08) — human-confirmed supersession
          // surface for the already-built, previously zero-caller supersession.ts
          // conflict-detector. READ-ONLY: lists suspected pairs, NEVER mutates —
          // `ar corrections retract` (below) is the only path that actually
          // retracts anything, and it requires an explicit, human-typed id.
          const slug = await core.resolveProject(project);
          const conflicts = core.listCorrectionConflicts(slug);
          // P1 fence (class-sweep, TOW2-388 pattern): existingRule/newerRule/
          // conflictingValues are memory-derived correction prose — same
          // injection-vector class as `corrections rejected`'s raw listing.
          outputFenced(conflicts);
          break;
        }
        case "retract": {
          // Human-confirmed, single-record retract. NO bulk/auto path exists
          // here on purpose (ASSERT_INVARIANT: never auto-retract) — both the
          // id AND --superseded-by must be explicit, human-typed arguments;
          // there is no --all/--yes flag and opts.auto is never threaded from
          // this surface. `id` must be positional, immediately after "retract".
          const id = rest[1];
          const supersededBy = getFlag("--superseded-by", rest);
          if (!id || id.startsWith("--")) {
            process.stderr.write(
              `Usage: ar corrections retract <id> --superseded-by <newer-id>\n` +
              `Both <id> and --superseded-by are required and must be explicit — there is no bulk/auto retraction.\n`,
            );
            process.exitCode = 1;
            break;
          }
          if (!supersededBy) {
            process.stderr.write(
              `ar corrections retract requires --superseded-by <newer-id> — an explicit, human-typed pointer to the ` +
              `newer correction that replaces "${id}". This surface never auto-retracts.\n`,
            );
            process.exitCode = 1;
            break;
          }
          const slug = await core.resolveProject(project);
          const result = await core.retractCorrection(
            slug,
            id,
            `human-confirmed retract via \`ar corrections retract\` (superseded by ${supersededBy})`,
            supersededBy,
          );
          if (!result.success) {
            output(result);
            process.exitCode = 1;
            break;
          }
          // Report exactly what changed. Structural fields only (id/active/
          // superseded_by/retracted_at) — no rule/context prose readback, so
          // this stays an unfenced write-confirmation, same class as
          // `outcomes.record`/`digest.store`.
          const updated = core.readCorrections(slug).find((r) => r.id === id);
          output({
            success: true,
            id: result.id,
            active: updated?.active ?? false,
            superseded_by: updated?.superseded_by,
            retracted_at: updated?.retracted_at,
          });
          break;
        }
        case "harvest-implicit": {
          // Evolution p1b — high-precision, low-recall implicit correction-
          // signal miner (negation-opener re-instructions, again-markers +
          // verb, repeated near-identical instructions). Dry-run by DEFAULT;
          // --write is the explicit opt-in to actually touch disk. Mirrors
          // the `ar outcomes audit` flag idiom (--date XOR --backfill
          // --since/--until, --project, --claude-dir).
          const hiRest = rest.slice(1);
          const dateFlag = getFlag("--date", hiRest);
          const backfill = hasFlag("--backfill", hiRest);
          const sinceFlag = getFlag("--since", hiRest);
          const untilFlag = getFlag("--until", hiRest);
          const projectFlag = getFlag("--project", hiRest);
          const claudeDirFlag = getFlag("--claude-dir", hiRest);
          const writeFlag = hasFlag("--write", hiRest);
          const asJson = hasFlag("--json", hiRest);
          // Fix round 2: signal (c) repeat-instruction was dropped from the
          // default after a real-window precision review (see core's
          // ImplicitHarvestOptions.experimentalSignals doc comment) — this
          // flag is the explicit, documented opt-in to recover it. Fix
          // round 3: signal (b) again-marker was ALSO moved behind this same
          // flag (0 true positives / 2 false positives over a real 48-day
          // window — see the same doc comment) — DEFAULT is now signal (a)
          // negation-opener only.
          const experimentalSignalsFlag = hasFlag("--experimental-signals", hiRest);

          const usage =
            `Usage: ar corrections harvest-implicit --date YYYY-MM-DD [--project <slug>] [--claude-dir <path>] [--write] [--experimental-signals]\n` +
            `   or: ar corrections harvest-implicit --backfill --since YYYY-MM-DD [--until YYYY-MM-DD] [--project <slug>] [--claude-dir <path>] [--write] [--experimental-signals]\n` +
            `Dry-run is the DEFAULT — nothing is written unless --write is passed.\n` +
            `Default harvest is signal (a) negation-opener ONLY. --experimental-signals opts into signals (b) again-marker and (c) repeat-instruction, both dropped from the default for precision (see reports/2026-09-17-evolution-p1-w1b-implicit-capture.md, Fix round 2 and Fix round 3).\n`;

          const missingArgs: string[] = [];
          if (!dateFlag && !backfill) missingArgs.push("--date (or --backfill --since <date>)");
          if (backfill && !sinceFlag) missingArgs.push("--since <date> (required with --backfill)");
          if (missingArgs.length > 0) {
            process.stderr.write(
              `Error: missing required flags: ${missingArgs.join(", ")}\n${usage}` +
              `agent_instruction: pass either --date for a single day, or --backfill --since <date> [--until <date>] for a range\n`
            );
            process.exitCode = 1;
            break;
          }
          if (dateFlag && backfill) {
            process.stderr.write(
              `Error: --date and --backfill are mutually exclusive\n${usage}` +
              `agent_instruction: use --date for a single day OR --backfill --since <date> for a range, not both\n`
            );
            process.exitCode = 1;
            break;
          }
          if (untilFlag && !backfill) {
            process.stderr.write(
              `Error: --until requires --backfill --since <date>\n${usage}` +
              `agent_instruction: --until only applies to a --backfill range; drop it for a single --date harvest\n`
            );
            process.exitCode = 1;
            break;
          }
          let dateErr = false;
          for (const [flagName, val] of [["--date", dateFlag], ["--since", sinceFlag], ["--until", untilFlag]] as const) {
            if (val && !/^\d{4}-\d{2}-\d{2}$/.test(val)) {
              process.stderr.write(`Error: ${flagName} must be YYYY-MM-DD, got: "${val}"\nagent_instruction: use ISO date format YYYY-MM-DD\n`);
              dateErr = true;
            }
          }
          if (dateErr) {
            process.exitCode = 1;
            break;
          }

          try {
            const result = await core.runImplicitHarvest({
              date: dateFlag ?? undefined,
              since: sinceFlag ?? undefined,
              until: untilFlag ?? undefined,
              project: projectFlag ?? undefined,
              claudeDir: claudeDirFlag ?? undefined,
              write: writeFlag,
              experimentalSignals: experimentalSignalsFlag,
            });

            if (asJson) {
              output(result);
            } else {
              const lines: string[] = [
                `ar corrections harvest-implicit — claude-dir: ${result.claude_dir}${result.dry_run ? " (DRY-RUN — nothing written; pass --write to persist)" : ""}`,
                "",
                "date        sessions  neg  again  repeat  capped  gated  written  merged  unresolved",
              ];
              for (const d of result.days) {
                lines.push(
                  `${d.date}  ${String(d.sessions_scanned).padStart(8)}  ` +
                  `${String(d.candidates_by_signal.negation).padStart(3)}  ` +
                  `${String(d.candidates_by_signal.again).padStart(5)}  ` +
                  `${String(d.candidates_by_signal.repeat).padStart(6)}  ` +
                  `${String(d.capped).padStart(6)}  ${String(d.gated_out).padStart(5)}  ` +
                  `${String(d.written).padStart(7)}  ${String(d.dedup_merged).padStart(6)}  ` +
                  `${String(d.unresolved_project_sessions.length).padStart(10)}`,
                );
              }
              output(lines.join("\n"));

              // Dry-run: the full candidate list with signal attribution is
              // what the precision-sampling review needs — surfaced here,
              // never in a --write run (matches `ar corrections rejected`'s
              // own economy: stats unfenced, raw listing fenced separately).
              if (result.dry_run) {
                const candidateLines: string[] = [];
                for (const d of result.days) {
                  for (const c of d.candidates) {
                    candidateLines.push(
                      `${c.date} ${c.project} ${c.session} [${c.signal}] ${c.outcome}${c.reason ? ` (${c.reason})` : ""}\n` +
                      `  rule:    ${c.rule}\n` +
                      `  context: ${c.context || "(none)"}`,
                    );
                  }
                }
                if (candidateLines.length > 0) {
                  outputFenced(candidateLines.join("\n\n"));
                } else {
                  output("(no candidates detected in this range)");
                }
              }
            }
          } catch (e: unknown) {
            const msg = e instanceof Error ? e.message : String(e);
            process.stderr.write(
              `Error running implicit harvest: ${msg}\n` +
              `agent_instruction: verify --date/--since are valid dates and --claude-dir (if passed) exists\n`
            );
            process.exitCode = 1;
          }
          break;
        }
        case "retier": {
          // Evolution p4 — the soft-constraint ladder (gate/nudge/watch).
          // Dry-run by DEFAULT (mirrors harvest-implicit's/assoc's idiom):
          // nothing is written unless --write is passed. --store overrides
          // the storage root for THIS call only (never mutates process-wide
          // state past the call — see core's retier.ts withStoreRoot doc).
          const retierRest = rest.slice(1);
          const writeFlag = hasFlag("--write", retierRest);
          const storeFlag = getFlag("--store", retierRest);
          const asOfFlag = getFlag("--as-of", retierRest);
          const proposalsOutFlag = getFlag("--proposals-out", retierRest);
          const asJson = hasFlag("--json", retierRest);

          if (asOfFlag !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(asOfFlag)) {
            process.stderr.write(`Error: --as-of must be YYYY-MM-DD, got: "${asOfFlag}"\nagent_instruction: use ISO date format YYYY-MM-DD\n`);
            process.exitCode = 1;
            break;
          }

          try {
            const result = await core.runRetier({
              storeRoot: storeFlag ?? undefined,
              asOfDay: asOfFlag ?? undefined,
              write: writeFlag,
            });

            if (proposalsOutFlag) {
              // A NEW file at an operator-chosen path — never a corrections-
              // store write, so this is safe to do even on a --dry-run call.
              fs.writeFileSync(
                proposalsOutFlag,
                JSON.stringify(
                  {
                    as_of: result.as_of,
                    promote_to_gate_candidates: result.promote_to_gate_candidates,
                    archive_candidates: result.archive_candidates,
                  },
                  null,
                  2,
                ) + "\n",
                "utf-8",
              );
            }

            if (asJson) {
              output(result);
            } else {
              const dist = result.tier_distribution;
              const lines: string[] = [
                `ar corrections retier — store: ${result.store_root}  as-of: ${result.as_of}` +
                  (result.dry_run ? " (DRY-RUN — nothing written; pass --write to persist)" : ""),
                `projects scanned: ${result.projects_scanned}   corrections: ${result.rows.length}`,
                `tier distribution (final): gate=${dist.gate}  nudge=${dist.nudge}  watch=${dist.watch}`,
                `demotions this run: ${result.demoted.length}   promote-to-gate candidates: ${result.promote_to_gate_candidates.length}   archive candidates: ${result.archive_candidates.length}`,
                result.dry_run ? "" : `written: ${result.written}${result.write_errors > 0 ? `   write_errors: ${result.write_errors} (lock contention — safe to re-run)` : ""}`,
                "",
                "project  id  current->computed->final  triggers",
              ].filter((l) => l !== "");
              for (const r of result.rows) {
                const arrow = `${r.stored_tier ?? "(none)"}->${r.computed_tier}->${r.final_tier}`;
                lines.push(
                  `  [${r.severity}] ${r.project}/${r.id}  ${arrow}${r.triggers.length > 0 ? `  triggers: ${r.triggers.join(",")}` : ""}`,
                );
              }
              // Structural-only table above (project/id/tier-enum/trigger-labels
              // — no memory-derived free text) stays unfenced, matching
              // `ar assoc rebuild`'s pure-count render. The two proposal
              // listings below quote each candidate's `rule` (human-authored
              // correction prose — an owner reviewing a promote/archive
              // proposal needs to read it) — P1 fence, same class as
              // `ar corrections conflicts`/`ar corrections rejected`.
              output(lines.join("\n"));

              if (result.promote_to_gate_candidates.length > 0) {
                const pLines = ["", "promote-to-gate candidates (proposal only — never auto-applied):"];
                for (const p of result.promote_to_gate_candidates) {
                  pLines.push(`  [${p.severity}] ${p.project}/${p.id}: ${p.rule}`);
                }
                outputFenced(pLines.join("\n"));
              }
              if (result.archive_candidates.length > 0) {
                const aLines = ["", "archive candidates (proposal only — never applied/deleted/retracted):"];
                for (const a of result.archive_candidates) {
                  aLines.push(`  ${a.project}/${a.id} (last touch: ${a.last_touch ?? "never"}): ${a.rule}`);
                }
                outputFenced(aLines.join("\n"));
              }
            }

            if (proposalsOutFlag) {
              process.stderr.write(`[ar] proposals written to ${proposalsOutFlag}\n`);
            }
          } catch (e: unknown) {
            const msg = e instanceof Error ? e.message : String(e);
            process.stderr.write(
              `Error running retier: ${msg}\n` +
              `agent_instruction: verify --store (if passed) is a readable directory and --as-of (if passed) is YYYY-MM-DD\n`
            );
            process.exitCode = 1;
          }
          break;
        }
        case "ingest-craft": {
          // v3.6.1 craft synergy — consume an agent-craft outbox (craft-outbox/v1
          // JSONL). Core does all validation/ledger work (ingestCraftOutbox);
          // this branch only parses arguments and renders the summary. Output is
          // counts + structural fields only (no memory-derived prose) → unfenced.
          // Wave 4 trust gate: --trust-independent-verifier is the ONLY way to
          // honour an outbox line's `independent: true` (no env var / config).
          const icRest = rest.slice(1);
          // Positional = first arg that is not a flag (flags all start with "--",
          // so --trust-independent-verifier / --json can never be taken as the path).
          const outboxPath = icRest.find((a) => !a.startsWith("--"));
          const asJson = hasFlag("--json", icRest);
          const trustIndependent = hasFlag("--trust-independent-verifier", icRest);
          if (!outboxPath) {
            process.stderr.write(
              `Usage: ar corrections ingest-craft <outbox-path> [--json] [--trust-independent-verifier]\n` +
              `agent_instruction: pass the path of an agent-craft outbox file (craft-outbox/v1 JSONL, ≤5MB)\n`,
            );
            process.exitCode = 1;
            break;
          }
          try {
            const summary = await core.ingestCraftOutbox(outboxPath, { trustIndependentVerifier: trustIndependent });
            if (asJson) {
              output(summary);
            } else {
              const lines = [
                `ar corrections ingest-craft — ${summary.outbox}`,
                `trust mode: ${summary.trust_independent_verifier ? "TRUSTED (--trust-independent-verifier: independent===true lines are adjudicated)" : "untrusted (default: every violation is weak self-report evidence)"}`,
                `delivered: ${summary.delivered}`,
                `violated (weak / self-report): ${summary.violated_weak}`,
                `violated (adjudicated / independent verifier): ${summary.violated_adjudicated}`,
                `independent claims downgraded to self-report: ${summary.independent_downgraded}`,
                `pending proposals (premise_error, awaiting owner review): ${summary.pending_proposals}`,
                `duplicates: ${summary.duplicates}`,
                `invalid: ${summary.invalid}`,
                `unknown rule: ${summary.unknown_rule}`,
              ];
              if (summary.rejected_noise > 0) lines.push(`rejected as noise: ${summary.rejected_noise}`);
              if (summary.failed > 0) lines.push(`failed (retried next run): ${summary.failed}`);
              const reasons = Object.entries(summary.invalid_reasons);
              if (reasons.length > 0) lines.push(`invalid reasons: ${reasons.map(([r, n]) => `${r}=${n}`).join(", ")}`);
              for (const e of summary.errors) lines.push(`  error: ${e}`);
              lines.push(`consumed keys: ${summary.consumed_path}`);
              output(lines.join("\n"));
            }
            if (summary.failed > 0) process.exitCode = 1;
          } catch (e: unknown) {
            const msg = e instanceof Error ? e.message : String(e);
            process.stderr.write(`Error running ingest-craft: ${msg}\n`);
            process.exitCode = 1;
          }
          break;
        }
        default:
          process.stderr.write(`Unknown corrections subcommand: ${sub ?? "(none)"}\nUsage:\n  ar corrections rejected [--stats] [--json]\n  ar corrections export [--all-projects] [--include-retracted] [--since YYYY-MM-DD] [--to-backend]\n  ar corrections conflicts [--project <slug>]\n  ar corrections retract <id> --superseded-by <newer-id> [--project <slug>]\n  ar corrections harvest-implicit --date YYYY-MM-DD [--project <slug>] [--claude-dir <path>] [--write] [--experimental-signals]\n  ar corrections retier [--write] [--store <path>] [--as-of YYYY-MM-DD] [--proposals-out <path>] [--json]\n  ar corrections ingest-craft <outbox-path> [--json] [--trust-independent-verifier]\n`);
          process.exitCode = 1;
      }
      break;
    }
    case "embeddings": {
      // fix7 (2026-09-12) — OPT-IN local semantic embeddings (plan-v2 #7).
      // Three subcommands; nothing here runs unless the user invokes it, and
      // recall only uses any of it behind AGENT_RECALL_EMBEDDINGS=1 (or
      // config.json `"embeddings_enabled": true`).
      const sub = rest[0];
      switch (sub) {
        case "setup": {
          // The ONE sanctioned downloader: installs the transformers.js
          // runtime self-contained under <embeddings-home>/runtime (it is
          // ~380MB with onnxruntime — deliberately NOT a dependency of this
          // package) and downloads + caches the model (one-time; cached
          // models are never re-fetched). Everything lands under
          // `ar embeddings status`-visible paths; nothing touches the
          // network afterwards (recall/rebuild load with remote fetch
          // disabled).
          const runtimeDir = core.embeddingsRuntimeDir();
          const spec = core.resolveEmbeddingModel();
          if (spec.internal) {
            output(`model "${spec.id}" is an internal test row — unset AGENT_RECALL_EMBEDDINGS_MODEL or pick one of: ${Object.values(core.EMBEDDING_MODELS).filter((m) => !m.internal).map((m) => m.id).join(", ")}`);
            process.exitCode = 1;
            break;
          }
          if (!core.runtimeInstalled()) {
            process.stderr.write(`[ar] installing ${core.RUNTIME_PACKAGE}@${core.RUNTIME_PACKAGE_RANGE} into ${runtimeDir} (self-contained, ~380MB — one time)...\n`);
            const { spawnSync } = await import("node:child_process");
            // fix7 review L: npm is `npm.cmd` on Windows and .cmd spawns
            // need a shell there (Node ≥18.20 EINVAL hardening).
            const isWin = process.platform === "win32";
            const install = spawnSync(
              isWin ? "npm.cmd" : "npm",
              ["install", "--prefix", runtimeDir, "--no-audit", "--no-fund", "--ignore-scripts", `${core.RUNTIME_PACKAGE}@${core.RUNTIME_PACKAGE_RANGE}`],
              { stdio: ["ignore", "inherit", "inherit"], ...(isWin ? { shell: true } : {}) },
            );
            if (install.status !== 0) {
              output(`runtime install failed (npm exit ${install.status}) — check network/npm config and re-run \`ar embeddings setup\``);
              process.exitCode = 1;
              break;
            }
          } else {
            process.stderr.write(`[ar] runtime already installed at ${runtimeDir}\n`);
          }
          process.stderr.write(`[ar] downloading/verifying model ${spec.hfRepo} (dtype ${spec.dtype}) into ${core.embeddingsModelsDir()} — cached after the first run...\n`);
          // allowRemote: true — the ONLY call site in the product allowed to
          // fetch (embeddings/runtime.ts network contract).
          const embedder = await core.getEmbedder(spec, { allowRemote: true });
          if ("error" in embedder) {
            output(`model setup failed: ${embedder.error.message}`);
            process.exitCode = 1;
            break;
          }
          const probe = await embedder.embedQueries(["setup verification probe"]);
          if (!probe[0] || probe[0].length !== spec.dim) {
            output(`model verification failed: expected dim ${spec.dim}, got ${probe[0]?.length ?? 0}`);
            process.exitCode = 1;
            break;
          }
          output([
            `✓ embeddings ready: model ${spec.id} (${spec.hfRepo}, dim ${spec.dim})`,
            `  runtime: ${runtimeDir}`,
            `  models:  ${core.embeddingsModelsDir()}`,
            `Next steps:`,
            `  1. ar embeddings rebuild            # build the local index (incremental)`,
            `  2. export AGENT_RECALL_EMBEDDINGS=1 # or set "embeddings_enabled": true in <store>/config.json`,
          ].join("\n"));
          break;
        }
        case "rebuild": {
          // Incremental by construction (content-hash keyed): only new/
          // changed chunks are embedded; a full (unscoped) rebuild also
          // prunes vectors whose content no longer exists. OFFLINE-STRICT:
          // never downloads — run `ar embeddings setup` first.
          const scopedProject = getFlag("--project", rest);
          const force = hasFlag("--force", rest);
          let lastLine = 0;
          const report = await core.buildEmbeddingsIndex({
            ...(scopedProject ? { projects: [scopedProject] } : {}),
            force,
            onProgress: (done: number, total: number) => {
              const pct = total > 0 ? Math.floor((done / total) * 100) : 100;
              if (pct >= lastLine + 10 || done === total) {
                process.stderr.write(`[ar] embedding ${done}/${total} (${pct}%)\n`);
                lastLine = pct;
              }
            },
          });
          if (!report.ok) {
            output(`rebuild failed: ${report.error?.message ?? "unknown error"}`);
            process.exitCode = 1;
            break;
          }
          if (hasFlag("--json", rest)) {
            output(report);
          } else {
            output([
              `✓ embedding index ${scopedProject ? `updated for project ${scopedProject}` : "rebuilt"}: ${report.indexPath}`,
              `  model ${report.model} (dim ${report.dim}) · ${report.totalChunks} chunks enumerated`,
              `  embedded ${report.embeddedNew} new · reused ${report.reused} cached · pruned ${report.pruned} stale`,
              `  ${(report.durationMs / 1000).toFixed(1)}s`,
              ...(scopedProject ? [`  note: project-scoped builds never prune (a full \`ar embeddings rebuild\` does)`] : []),
            ].join("\n"));
          }
          break;
        }
        case "status": {
          const status = await core.embeddingsStatus();
          if (hasFlag("--json", rest)) {
            output(status);
          } else {
            const lines: string[] = [
              `embeddings: ${status.enabled ? "ENABLED" : "disabled"} (AGENT_RECALL_EMBEDDINGS / config.json embeddings_enabled)`,
              `  model:   ${status.model} (dim ${status.dim}) — cached: ${status.modelCached ? "yes" : "NO (run \`ar embeddings setup\`)"}`,
              `  runtime: ${status.runtimeInstalled ? "installed" : "NOT installed (run \`ar embeddings setup\`)"}`,
              `  index:   ${status.indexPath}`,
            ];
            if (!status.indexExists) {
              lines.push(`           missing — run \`ar embeddings rebuild\``);
            } else if (status.indexError) {
              lines.push(`           UNREADABLE: ${status.indexError}`);
            } else {
              lines.push(`           ${status.indexCount} vectors · ${((status.indexBytes ?? 0) / 1024 / 1024).toFixed(1)}MB · built ${status.indexBuiltAt}`);
            }
            output(lines.join("\n"));
          }
          break;
        }
        default:
          output(`Unknown embeddings subcommand: ${sub ?? "(none)"}\nUsage: ar embeddings setup|rebuild|status`);
          process.exitCode = 1;
      }
      break;
    }
    case "doctor": {
      // READ-ONLY store integrity diagnostics (sibling to `palace lint`).
      // Never mutates, never acquires a lock. `--json` for the full payload.
      const result = core.runStoreDoctor();
      if (hasFlag("--json", rest)) {
        output(result);
      } else {
        const icon = result.status === "red" ? "⛔" : result.status === "warn" ? "⚠" : "✓";
        const lines: string[] = [`${icon} store-doctor: ${result.status.toUpperCase()}`];
        for (const c of result.checks) {
          const mark = c.level === "red" ? "⛔" : c.level === "warn" ? "⚠" : "·";
          lines.push(`  ${mark} ${c.name} [${c.level}] — ${c.detail}`);
          if (c.level !== "ok" && c.fix_hint) lines.push(`      fix: ${c.fix_hint}`);
        }
        output(lines.join("\n"));
      }
      // Non-zero exit on red so scripts/CI can gate on it; warn/ok exit 0.
      if (result.status === "red") process.exitCode = 1;
      break;
    }
    case "repair": {
      // WRITE-side remediation of store-doctor findings (sibling to `doctor`).
      // DRY-RUN by default — pass `--apply` to actually mutate. Reindexes drifted
      // projects, removes dead locks, runs the login-free consolidation drain.
      const apply = hasFlag("--apply", rest);
      const result = await core.runStoreRepair({ apply });
      if (hasFlag("--json", rest)) {
        output(result);
      } else {
        const lines: string[] = [core.storeRepairSummary(result)];
        if (result.reindexed.projects.length)
          lines.push(`  reindex: ${result.reindexed.projects.join(", ")}`);
        if (result.locksRemoved.names.length)
          lines.push(`  locks:   ${result.locksRemoved.names.join(", ")}`);
        if (result.drained.projects.length)
          lines.push(`  drain:   ${result.drained.projects.join(", ")}`);
        if (result.manifest.status === "upgraded" || result.manifest.status === "would_upgrade")
          lines.push("  manifest: MANIFEST.md v1 → v2 (lesson files listed as primary data)");
        else if (result.manifest.status === "edited")
          lines.push("  manifest: MANIFEST.md was edited, left alone; run `ar doctor` for the by-hand fix");
        // Surface any per-step error so a clean-looking summary never hides a failure.
        for (const [label, step] of [
          ["reindex", result.reindexed],
          ["locks", result.locksRemoved],
          ["drain", result.drained],
          ["manifest", result.manifest],
        ] as const) {
          if (step.error) lines.push(`  ⚠ ${label} error: ${step.error}`);
        }
        if (!apply) lines.push("  (dry-run — pass --apply to make these changes)");
        output(lines.join("\n"));
      }
      break;
    }
    case "hygiene": {
      // DETECTION-ONLY store trash audit (sibling to `doctor`/`repair`, but a
      // different axis: trash, not structural integrity). The scan NEVER
      // mutates the store — its only possible write is its own baseline file,
      // and only when --baseline-update is passed. The separate --scrub-raw
      // mode (B2b) is dry-run unless --apply is given.
      const root = core.getRoot();
      if (hasFlag("--scrub-raw", rest)) {
        // B2b backfill — the one hygiene mode that can rewrite store files, and
        // only with an explicit --apply (dry-run otherwise). Counts only: the
        // report never carries a path, a label or a value of a secret.
        const apply = hasFlag("--apply", rest);
        const report = core.scrubRawArchives({ root, apply, project: project ?? undefined });
        if (hasFlag("--json", rest)) {
          output(report);
        } else {
          const lines = [
            `hygiene --scrub-raw${apply ? "" : " (dry-run)"}: scanned ${report.scanned} raw file(s); ` +
              `${report.withSecrets} hold secrets (${report.redactions} in total)`,
          ];
          if (apply) lines.push(`  rewrote ${report.rewritten} file(s) in place`);
          else if (report.withSecrets > 0) lines.push("  nothing changed — re-run with --apply to redact them in place");
          if (report.errors > 0) lines.push(`  ⚠ ${report.errors} file(s) could not be scanned or written (left untouched)`);
          output(lines.join("\n"));
        }
        if (report.errors > 0) process.exitCode = 1;
        break;
      }
      const baselinePath = core.hygieneBaselinePath(root);
      const scan = core.runHygieneScan(root);
      const projectFilter = project ? project.toLowerCase() : undefined;
      const inScope = (f: { path: string }): boolean =>
        !projectFilter || f.path.toLowerCase().startsWith(`projects/${projectFilter}`);
      const countsByCheck = (list: Array<{ check: string }>): Record<string, number> => {
        const out: Record<string, number> = {};
        for (const f of list) out[f.check] = (out[f.check] ?? 0) + 1;
        return out;
      };

      if (hasFlag("--baseline-update", rest)) {
        const baseline = core.updateBaseline(scan.findings, baselinePath);
        const scopedKnown = scan.findings.filter(inScope);
        if (hasFlag("--json", rest)) {
          output({
            grade: scan.grade,
            counts: projectFilter ? countsByCheck(scopedKnown) : scan.counts,
            fresh: [],
            known: scopedKnown,
            baseline_updated: true,
            baseline_count: baseline.stable_ids.length,
          });
        } else {
          output(
            `baseline recorded: ${baseline.stable_ids.length} finding(s) → ${baselinePath}\n` +
            `  (run \`ar hygiene\` from now on — only NEW findings will be reported)`,
          );
        }
        break;
      }

      const { fresh, known } = core.applyBaseline(scan.findings, baselinePath);
      const scopedFresh = fresh.filter(inScope);
      const scopedKnown = known.filter(inScope);

      if (hasFlag("--json", rest)) {
        output({
          grade: scan.grade,
          counts: projectFilter ? countsByCheck([...scopedFresh, ...scopedKnown]) : scan.counts,
          fresh: scopedFresh,
          known_count: scopedKnown.length,
          baseline_updated: false,
        });
      } else {
        const icon = scan.grade === "red" ? "⛔" : scan.grade === "yellow" ? "⚠" : "✓";
        const lines: string[] = [`${icon} hygiene: ${scan.grade.toUpperCase()}`];
        if (scopedFresh.length === 0) {
          lines.push("  no NEW findings since baseline");
        } else {
          lines.push("  NEW findings:");
          const byCheck = new Map<string, typeof scopedFresh>();
          for (const f of scopedFresh) {
            const arr = byCheck.get(f.check) ?? [];
            arr.push(f);
            byCheck.set(f.check, arr);
          }
          for (const [checkName, items] of byCheck) {
            for (const item of items) {
              const mark = item.severity === "red" ? "⛔" : "⚠";
              lines.push(`  ${mark} ${checkName} [${item.severity}] ${item.path} — ${item.evidence}`);
              lines.push(`      agent_instruction: ${item.agent_instruction}`);
            }
          }
        }
        lines.push(`  ${scopedKnown.length} known finding(s) in baseline`);
        if (!fs.existsSync(baselinePath)) {
          lines.push("  (no baseline yet — run `ar hygiene --baseline-update` once to seed it)");
        }
        output(lines.join("\n"));
      }

      // Cron-friendly: exit 1 only on a NEW (post-baseline) red finding.
      // Baseline-known findings and yellow findings never fail the run.
      if (scopedFresh.some((f) => f.severity === "red")) process.exitCode = 1;
      break;
    }
    case "mirror": {
      // Loop 9 — The Mirror. A VISIBLE, CORRECTABLE first-person self-model
      // assembled deterministically + LOCALLY from REAL stored data (personal
      // tier: corrections, blind-spots, awareness insights, cross-project
      // patterns). Every rendered line cites the real records it derives from;
      // it NEVER fabricates a trait and carries an explicit fallibility caveat.
      // No --project ⇒ the cross-project ("_global") mirror.
      const reflection = core.buildMirror(project);
      if (hasFlag("--json", rest)) {
        // Established precedent (awareness --json / resurrect --json): a
        // documented machine-parseable contract stays unfenced — wrapping it
        // would corrupt valid JSON for scripts that pipe/jq this output.
        output(reflection);
      } else {
        // P1 fence (class-sweep): rendered mirror text quotes correction/
        // blind-spot/insight prose verbatim — a self-model an attacker could
        // poison via a planted correction, then have replayed as "what I've
        // learned about how you think".
        output(core.fenceMemory(core.renderMirror(reflection)));
      }
      break;
    }
    case "health": {
      // F5 — fail-loud hook health (continuity wave 2026-07-31). Human-readable
      // by default; --json for the raw HookHealthState. Always exit 0 — this
      // is a diagnostic read, not a gate (never exitCode=1, even when failures
      // exist: `ar doctor`/`ar hygiene` are the commands that gate CI on red).
      // failures_24h is counted against now at read time; last_failure is history and may be older.
      const health = core.readHookHealth();
      if (hasFlag("--json", rest)) {
        output(health);
      } else if (!health.last_failure && health.failures_24h === 0) {
        output("✓ hook health: no failures recorded.");
      } else {
        const lines: string[] = [health.failures_24h === 0
          ? "✓ hook health: no failures in the last 24h."
          : `Hook health — ${health.failures_24h} failure(s) in the last 24h`];
        if (health.last_failure) {
          lines.push(`  last: [${health.last_failure.hook}] ${health.last_failure.ts} — ${health.last_failure.message}`);
        }
        output(lines.join("\n"));
      }
      break;
    }
    case "resurrect": {
      // F6 — read-only cross-slug dead-session finder (continuity wave
      // 2026-07-31). No query = pure recency. `renderResurrectMarkdown`
      // already renders a helpful "nothing found" message for an empty
      // result set, so the non-JSON branch never needs its own empty-check.
      const query = rest.filter((a) => !a.startsWith("--")).join(" ") || undefined;
      const daysFlag = getFlag("--days", rest);
      const parsedDays = daysFlag ? parseInt(daysFlag, 10) : NaN;
      const days = Number.isFinite(parsedDays) && parsedDays > 0 ? parsedDays : undefined;
      const briefs = core.resurrect({ query, days });
      if (hasFlag("--json", rest)) {
        output(briefs);
      } else {
        output(core.renderResurrectMarkdown(briefs));
      }
      break;
    }
    case "knowledge": {
      const sub = rest[0];
      const knRest = rest.slice(1);
      if (sub === "write") {
        const result = await core.knowledgeWrite({
          category: getFlag("--category", knRest) || "general",
          title: getFlag("--title", knRest) || "",
          what_happened: getFlag("--what", knRest) || "",
          root_cause: getFlag("--cause", knRest) || "",
          fix: getFlag("--fix", knRest) || "",
          severity:
            (getFlag("--severity", knRest) as "critical" | "important" | "minor") ||
            "important",
          project,
        });
        output(result);
      } else if (sub === "read") {
        const result = await core.knowledgeRead({
          project,
          category: getFlag("--category", knRest),
          query: getFlag("--query", knRest),
        });
        // P1 fence (class-sweep): raw Q&A content (title/what_happened/
        // root_cause/fix) — remember.ts's MCP description asserts
        // "knowledge/ is write-only, not surfaced by recall or session_start",
        // but this CLI command IS a direct surfacing path for a hookless host.
        outputFenced(result);
      } else {
        process.stderr.write(`Unknown knowledge subcommand: ${sub}\n`);
        process.exit(1);
      }
      break;
    }
    // ── Hook commands — fired automatically by Claude Code hooks ──────────────

    case "hook-start": {
      // decision #80: resume is POSIX-only; Windows runs the exact 3.6.1 hook-start
      if (!core.resumeSupported()) { const { hookStart361 } = await import("./legacy-hooks-361.js"); await hookStart361(core, project); break; }
      // Fires once per session via SessionStart hook.
      // Loads context and surfaces watch_for warnings for the agent.
      // Uses a per-session lock file to avoid double-firing.
      // Root-fix (2026-08-12, followups wave): was os.homedir()+".agent-recall"
      // literal — same bypass class as supabase/sync.ts's logSyncError fix
      // (2026-07-31). core.getRoot() honors AGENT_RECALL_ROOT/setRoot()/--root
      // and falls back to the identical os.homedir()/.agent-recall default, so
      // this is a pure superset fix.
      // Cards v1 (G1): stdin session_id → CLAUDE_CODE_SESSION_ID → CLAUDE_SESSION_ID → SESSION_ID.
      const startPayload = await core.readHookStdin();
      const sessionId = core.resolveHookSessionId(startPayload);
      const lockKey = core.hookLockKey(sessionId); // nosid-<UTC hour> only without any id
      // agent-resume §1.6-4: per-sid marker <root>/.locks/<sid>.start replaces the global single-slot
      // .hook-start-lock (interleaved sessions used to overwrite each other's key).
      const lockFile = path.join(core.getRoot(), ".locks", `${lockKey.replace(/[^A-Za-z0-9._-]/g, "_")}.start`);
      // Session ids (R2 §1.2 I1 + lane E, CC 2.1.332, P1-14): /clear → NEW id (source "clear");
      // --resume / --continue → SAME id (source "resume"); --fork-session → new id (source "fork");
      // compaction → same id (source "compact"). The old comment ("same id after clear") was wrong.
      // Re-inject on compact/clear: the context window was emptied.
      const reinject = startPayload["source"] === "compact" || startPayload["source"] === "clear";

      // agent-resume §1.3: session_start record + meta (host pid; refreshed on source:resume).
      if (sessionId) {
        try { core.ingestHookEvent({ hook_event_name: "SessionStart", ...startPayload, session_id: sessionId }); } catch (e) { core.recordHookFailure("hook-start-action", e); }
      }

      // agent-resume P2 (§2.1): `claude --resume` keeps the sid, so the per-sid dedupe below used to swallow it (R1 F8).
      // A resumed sid with unfinished work gets the resume briefing instead; anything else still exits silently.
      const startSource = typeof startPayload["source"] === "string" ? (startPayload["source"] as string) : "startup";
      const dedupe = !reinject && fs.existsSync(lockFile);
      try {
        if (dedupe && startSource !== "resume") {
          // Already ran this session — silent exit (the scan below still runs on the first start only)
          process.exit(0);
        }
        fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
        fs.writeFileSync(lockFile, lockKey, "utf-8");
      } catch { /* non-blocking */ }

      try {
        // v3.4.42 working-memory wave: `sessionId` (resolved above via
        // core.resolveHookSessionId — stdin `session_id`, then the env vars)
        // is this session's own Claude Code session id, passed so
        // session-start.ts's WM "live" line can exclude THIS session's own
        // working-memory file from the cross-window signal (see
        // SessionStartInput.sid's doc comment for the graceful-degradation
        // contract when it's undefined).
        // Cards v2 (G6): hook-start injects the cards payload (owner card, HARD RULES, state card) by default;
        // AGENT_RECALL_SESSION_START_MODE=full restores every section. Anything else falls back to cards, loudly.
        const modeEnv = (process.env["AGENT_RECALL_SESSION_START_MODE"] ?? "").trim().toLowerCase() || "cards"; // blank = default, no warning
        const mode: "cards" | "full" = modeEnv === "full" ? "full" : "cards";
        if (modeEnv !== "cards" && modeEnv !== "full" && modeEnv !== "resume") process.stderr.write(`[AgentRecall hook-start] AGENT_RECALL_SESSION_START_MODE=${modeEnv} is not cards|full|resume — using cards\n`);
        // agent-resume P2: finalize dead sessions first (≤ 3, ≤ 1 s) so a SIGKILLed session is already a candidate — and
        // before sessionStart, so a throwing render cannot skip the scan.
        if (sessionId && !dedupe) {
          try { const { scanAndFinalize } = await import("./utils/finalize.js"); scanAndFinalize({ max: 3, budgetMs: 1000, exceptSid: sessionId }); }
          catch (e) { core.recordHookFailure("hook-start-finalize-scan", e); }
        }
        const result = await core.sessionStart({ project, sid: sessionId, mode });
        // agent-resume P2: the resume entry — the briefing replaces cards, or ≤ 3 RESUMABLE lines follow them.
        // F5 hook-health line: built BEFORE the resume entry so the resume briefing carries it too (review LOW).
        const preamble: string[] = [];
        try {
          const health = core.readHookHealth();
          if (health.failures_24h > 0) {
            preamble.push(`⚠️ AgentRecall: ${health.failures_24h} hook failure${health.failures_24h === 1 ? "" : "s"} (24h) — memory may not be persisted → run 'ar health'`);
          }
        } catch { /* non-blocking — health line is best-effort */ }
        let resumeOut: { briefing?: string; pointer?: string[] } = {};
        if (sessionId) {
          const { resumeAtHookStart } = await import("./utils/resume-hook.js");
          resumeOut = await resumeAtHookStart({ source: startSource, sid: sessionId, slug: result.project ?? null, cwd: typeof startPayload["cwd"] === "string" ? (startPayload["cwd"] as string) : process.cwd(), forceResumeMode: modeEnv === "resume", cards: result });
        }
        if (dedupe && !resumeOut.briefing) process.exit(0);
        if (resumeOut.briefing) {
          process.stdout.write([...preamble, resumeOut.briefing].join("\n") + "\n\n");
          throw new ResumeBriefingPrinted();
        }
        // Cards v2 (G6): the text is the shared core renderer — the same sections, cap, fence and order as the
        // MCP terse payload and the SDK's fencedText, so the three surfaces cannot drift again. The F5 hook-health
        // banner is a COMPUTED diagnostic, not memory: it is the renderer's `preamble`, printed before the fence
        // (its pre-existing contract: literal FIRST line of stdout, continuity-wave.test.mjs). The semantic-prefetch
        // block is this host's own extra and rides inside the fence as `extraLines` (full mode only).

        const extraLines: string[] = [];
        if (mode === "full") try { // the renderer shows extras in full mode only — skip the read in cards mode
          // Semantic prefetch from last session — routed through projectSubPath so the READ resolves the same
          // case-fold-reused path the WRITE (hook-end prefetch) uses (fix5, 2026-09-11); honors getRoot().
          const prefetchFile = core.projectSubPath(project ?? "auto", "semantic-prefetch.json");
          if (fs.existsSync(prefetchFile)) {
            const prefetchData = JSON.parse(fs.readFileSync(prefetchFile, "utf-8")) as {
              generated: string;
              results?: Array<{ source: string; title: string }>;
            };
            const age = Date.now() - new Date(prefetchData.generated).getTime();
            // Only show if < 24 hours old
            if (age < 86400000 && prefetchData.results && prefetchData.results.length > 0) {
              extraLines.push("🔍 Pre-loaded semantic context:");
              for (const r of prefetchData.results.slice(0, 3)) {
                extraLines.push(`   [${r.source}] ${r.title.slice(0, 70)}`);
              }
            }
          }
        } catch { /* non-blocking */ }

        // P1 fence (TOW2-388): everything retrieved/stored (cards, corrections, insights, journal excerpts, room
        // topics, cross-project titles, prefetch titles) is fenced as ONE block by the renderer; `preamble`
        // stays outside and first.
        // RESUMABLE pointer (≤ 3 lines) right after the preamble, before the fence: inside Claude Code's 2,000-char preview
        // even when the cards text is long (review LOW). No candidate → no lines → output unchanged.
        process.stdout.write(core.renderSessionStart(result, { preamble: [...preamble, ...(resumeOut.pointer ?? [])], extraLines, abTag: false }) + "\n\n"); // abTag: hook-start never printed the A/B arm
      } catch (e) {
        if (e instanceof ResumeBriefingPrinted) { /* resume briefing replaced the cards output (§2.1 L1) */ } else {
        // Never block the session — fail silently
        core.recordHookFailure("hook-start", e);
        process.stderr.write(`[AgentRecall hook-start] ${String(e)}\n`);
        }
      }

      // ---- Working-memory orphan rescue (v3.4.42 working-memory wave) ----
      // AFTER the render above, best-effort: a session that crashed/was
      // `kill -9`'d with no hook-end ever firing leaves a WM file behind
      // forever otherwise. Run on EVERY hook-start (not just this session's
      // own) so a crashed OTHER window's data gets rescued into a searchable
      // card the next time ANY session starts.
      //
      // Train C (C-2, 2026-08-12 wave): the sweep itself now lives in core
      // (`rescueOrphanedWorkingMemory`, storage/working-memory.ts) so BOTH
      // this CLI hook AND core's own `sessionStart()` (called by the MCP
      // `session_start` tool, reached by hook-less hosts too) invoke the
      // SAME implementation — single source, no duplicate sweep logic.
      // Defensive try/catch kept here even though the callee's own contract
      // is never-throw, matching this file's established convention for
      // best-effort core calls (see the hook-ambient `wmAppend` call site).
      // ---- agent-resume §1.6-3b: finalize dead sessions (SIGKILL / crash: no SessionEnd ever fired) ----
      // ≤ 3 per run, ≤ 1 s. Runs BEFORE the WM rescue so a sid with an action log is finalized (card with an
      // end reason) instead of being rescued as an untrusted WM card.
      // (agent-resume P2: with a session id the scan already ran before the render; without one it runs here.)
      if (!sessionId) try {
        const { scanAndFinalize } = await import("./utils/finalize.js");
        scanAndFinalize({ max: 3, budgetMs: 1000, exceptSid: sessionId });
      } catch (e) {
        core.recordHookFailure("hook-start-finalize-scan", e);
      }

      try {
        core.rescueOrphanedWorkingMemory();
      } catch (e) {
        core.recordHookFailure("wm-orphan-rescue", e);
        process.stderr.write(`[AgentRecall hook-start wm-rescue] ${String(e)}\n`);
      }

      break;
    }

    case "hook-end": {
      // decision #80: resume is POSIX-only; Windows runs the exact 3.6.1 hook-end (archive at the first Stop)
      if (!core.resumeSupported()) { const { hookEnd361 } = await import("./legacy-hooks-361.js"); await hookEnd361(core, project); break; }
      // Fires at session Stop via Stop hook.
      //
      // Wave 2 (two-tier memory): FIRST do a mechanical, lossless, judgment-free
      // verbatim archive of the session — UNCONDITIONALLY, before any capture/
      // summary short-circuit, so a session can never be "lost" just because
      // nothing was captured. THEN run the existing capture→summary path, but
      // defer palace consolidation to the async dreaming queue.
      //
      // Per-session lock (mirrors hook-start) prevents double-fire within the
      // same session. Every failure path exits 0 — never crash into the Stop turn.

      // ---- read stdin first (mirror hook-correction / hook-ambient / hook-pretool)
      const stop = await core.readHookStdin();
      const transcriptPath = typeof stop.transcript_path === "string" ? stop.transcript_path : undefined;
      const resolvedSid = core.resolveHookSessionId(stop);
      const endToday = new Date().toISOString().slice(0, 10);
      // Dedup key = transcript filename UUID (collision-free), else the resolved
      // session id (stdin session_id → CLAUDE_CODE_SESSION_ID → CLAUDE_SESSION_ID
      // → SESSION_ID; Cards v1 G1), else date (last resort — may collide same-day).
      const sid = (transcriptPath ? path.basename(transcriptPath, ".jsonl") : "") || resolvedSid || endToday;

      // agent-resume §1.6 (F1 fix): Stop fires after EVERY turn. It now only appends a `turn_end` record
      // (with the workspace fingerprint, 800 ms cap) — archive / card / recency / WM delete moved to the
      // finalizer (`ar finalize`, SessionEnd hook, hook-start scan). The old global first-Stop lock is gone.
      const alSid = core.safeSid(resolvedSid ?? (transcriptPath ? path.basename(transcriptPath, ".jsonl") : undefined));
      // Summary-path marker (once per session, as before): <root>/.locks/<sid>.end
      const endLockFile = path.join(core.getRoot(), ".locks", `${sid.replace(/[^A-Za-z0-9._-]/g, "_")}.end`);

      // Continuity wave (2026-07-31) — F1 unified naming, shared with the journal-summary path below.
      let unifiedProjectSlug: string | undefined;

      if (alSid) {
        try {
          const cwd = typeof stop.cwd === "string" && stop.cwd ? stop.cwd : process.cwd();
          const ws = core.captureWorkspaceFingerprint(cwd);
          core.leaseBeforeIngest("Stop", { ...stop, session_id: alSid }); // MED-1: a still-pending claim of this host binds here too
          core.ingestHookEvent({ ...stop, hook_event_name: "Stop", session_id: alSid }, { event: "Stop", extra: { ws } });
        } catch (e) {
          core.recordHookFailure("hook-end-turn", e);
        }
      }

      // ---- P3: agent-intent backstop, now per turn: save intent → checkpoint archive right away ----
      try {
        const { readTranscriptByPath, readTodaySessions } = await import("./utils/transcript-reader.js");
        // Resolve the transcript for THIS session. Prefer the explicit path; never blindly take the newest.
        let resolvedPath: string | undefined = transcriptPath;
        if (!resolvedPath) {
          const today = readTodaySessions();
          const wantId = resolvedSid ?? "";
          const byId = wantId ? today.find((s) => s.sessionId === wantId) : undefined;
          if (byId) resolvedPath = byId.file;
          else if (today.length === 1) resolvedPath = today[0].file; // unambiguous
          else if (today.length > 1) {
            process.stderr.write(
              `[AgentRecall hook-end] no transcript_path and ${today.length} sessions today with no id match — skipping archive to avoid archiving the wrong session\n`,
            );
          }
        }
        if (resolvedPath && alSid) {
          const rp = resolvedPath;
          core.updateActionMeta(alSid, (cur) => (cur && !cur.transcript_path ? { ...cur, transcript_path: rp } : null));
          const { saveTriggerKind } = await import("agent-recall-core");
          const scanSrc = readTranscriptByPath(resolvedPath);
          if (scanSrc && typeof scanSrc.rawTail === "string") {
            const SCAN_LIMIT = 3;
            const tailLines: unknown[] = [];
            for (const line of scanSrc.rawTail.split("\n").filter(Boolean)) {
              try { tailLines.push(JSON.parse(line)); } catch { /* skip malformed */ }
            }
            const assistantTexts: string[] = [];
            for (let i = tailLines.length - 1; i >= 0 && assistantTexts.length < SCAN_LIMIT; i--) {
              const rec = tailLines[i] as Record<string, unknown> | null;
              if (!rec || rec.type !== "assistant") continue;
              const msg = rec.message as Record<string, unknown> | undefined;
              const content = msg?.content;
              if (!Array.isArray(content)) continue;
              const prose = content
                .filter((c) => (c as Record<string, unknown>).type === "text")
                .map((c) => String((c as Record<string, unknown>).text ?? ""))
                .join(" ")
                .trim();
              if (prose) assistantTexts.push(prose);
            }
            if (assistantTexts.some((t) => saveTriggerKind(t) === "explicit-save")) {
              process.stderr.write("[AgentRecall hook-end] agent save-intent detected — ensuring archive fires\n");
              const { finalizeSession } = await import("./utils/finalize.js");
              const r = finalizeSession(alSid, { checkpoint: true, project });
              if (r.slug) unifiedProjectSlug = r.slug;
            }
          }
        }
      } catch (e) {
        // Must never break the Stop turn.
        core.recordHookFailure("hook-end-archive", e);
        process.stderr.write(`[AgentRecall hook-end archive] ${String(e)}\n`);
      }

      try {
        if (fs.existsSync(endLockFile)) process.exit(0); // summary path already ran for this session
        fs.mkdirSync(path.dirname(endLockFile), { recursive: true, mode: 0o700 });
        fs.writeFileSync(endLockFile, `${sid}-end`, "utf-8");
      } catch { /* non-blocking */ }

      // ---- Wave 4: agent-craft outbox auto-consumption (safe mode) ----
      // Placed AFTER the mechanical archive and endLockFile guard, and BEFORE
      // the capture→summary exit path ON PURPOSE: autoIngestCraftOutbox never
      // throws, never trusts `independent: true` (weak evidence only) and is
      // bounded (1 MiB tail, 4000 lines, 200 writes, 3 s, 1.5 s lock wait).
      try {
        const craft = await core.autoIngestCraftOutbox(process.env);
        if (craft.status === "ingested" && craft.summary) {
          const s = craft.summary;
          const newWrites = s.delivered + s.violated_weak + s.violated_adjudicated + s.pending_proposals;
          if (newWrites > 0 || s.independent_downgraded > 0 || s.deferred_budget > 0) {
            process.stderr.write(
              `[AgentRecall hook-end craft-ingest] delivered=${s.delivered} weak=${s.violated_weak} ` +
              `pending=${s.pending_proposals} downgraded=${s.independent_downgraded} deferred=${s.deferred_budget} ` +
              `duplicates=${s.duplicates} invalid=${s.invalid}\n`,
            );
          }
        } else if (craft.status === "busy") {
          process.stderr.write(`[AgentRecall hook-end craft-ingest] busy: craft-ingest lock held by another process — retried next session\n`);
        } else if (craft.status === "error") {
          core.recordHookFailure("hook-end-craft-ingest", new Error(craft.error ?? "unknown error"));
          process.stderr.write(`[AgentRecall hook-end craft-ingest] error: ${craft.error ?? "unknown error"}\n`);
        }
      } catch (e) {
        core.recordHookFailure("hook-end-craft-ingest", e);
        try { process.stderr.write(`[AgentRecall hook-end craft-ingest] ${String(e)}\n`); } catch { /* never surface */ }
      }

      // ---- existing capture→summary path (now deferred + stub dropped) ----
      try {
        const today = endToday;

        // Only write a journal summary if there's actual capture data from this
        // session. The 60-char "Auto-saved:" stub is DROPPED (Wave 2) — the
        // verbatim archive above is the floor; the summary is additive.
        //
        // Continuity wave (2026-07-31) — F1 unified naming: this used to
        // independently fall back to bare `project ?? "auto"`, ignoring
        // whatever the raw-archive path above resolved via
        // resolveSessionProject() — the exact split-brain bug where one
        // session's data landed in two different project directories.
        // `unifiedProjectSlug` (set above, if the archive block ran and
        // resolved a slug) is now the SAME resolution the archive used;
        // `project ?? "auto"` remains the fallback only when the archive
        // block never ran/resolved (e.g. ambiguous-session skip).
        // Root-fix (2026-08-12, followups wave): was a hand-rolled os.homedir()
        // join — bypassed BOTH getRoot() (AGENT_RECALL_ROOT/--root) AND the
        // case-fold-safe EXISTING-DIR resolution that core.journalDir() applies
        // (resolveProjectDirName + assertInsideRoot). Using the canonical
        // helper fixes both at once.
        const resolvedJournalDir = core.journalDir(project ?? unifiedProjectSlug ?? "auto");
        const logFile = path.join(resolvedJournalDir, `${today}-log.md`);

        let summary = "";
        if (fs.existsSync(logFile)) {
          const logContent = fs.readFileSync(logFile, "utf-8");
          const answers = logContent.match(/\*\*A:\*\*\s*(.+)/g) ?? [];
          if (answers.length > 0) {
            summary = answers
              .slice(0, 2)
              .map((a) => a.replace("**A:** ", "").slice(0, 60))
              .join("; ");
          }
        }

        // Also check if any smart-named journal was already written today (by /arsave).
        const existingToday = fs.existsSync(resolvedJournalDir)
          ? fs.readdirSync(resolvedJournalDir).some(f => f.startsWith(today) && f.endsWith(".md") && f !== "index.md")
          : false;

        // Guards now run AFTER the archive block: the lossless dump already
        // happened, so skipping the summary here loses nothing.
        if (!summary && existingToday) {
          process.exit(0); // /arsave already ran today — no summary needed
        }
        if (!summary) {
          process.exit(0); // no captures, no journal — verbatim archive is enough
        }

        // Defer palace consolidation to the async queue (Decision #3).
        await core.sessionEnd({ summary, project, saveType: "hook-end", deferConsolidation: true });
        process.stderr.write(`[AgentRecall] Session auto-saved\n`);

        // ---- everything below DEPENDS on `summary` — guard it. ----
        if (summary) {
          // Write summary for arstatus cache script (async, non-blocking)
          try {
            // Root-fix (2026-08-12, followups wave): same bypass class as logSyncError.
            const summaryFile = path.join(core.getRoot(), ".last-session-summary.txt");
            fs.writeFileSync(summaryFile, summary, "utf-8");
            // Spawn cache generation in background — never await
            const { spawn } = await import("node:child_process");
            spawn("python3", [
              path.join(os.homedir(), ".claude", "scripts", "ar-arstatus-cache.py"),
            ], { detached: true, stdio: "ignore" }).unref();
          } catch { /* non-blocking */ }

          // Semantic prefetch — pre-warm next session's context
          try {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const coremod = await import("agent-recall-core") as any;
            const backend = await coremod.getRecallBackend();
            const prefetchProject = project ?? "auto";
            // fix5 (2026-09-11): never write the prefetch cache for an
            // unresolved/invalid project — with "auto" now deny-listed this
            // used to land a new write inside the legacy projects/auto/
            // dumping ground on every hook-end. A prefetch is a regenerable
            // convenience cache; skipping it for an unresolvable session
            // loses nothing.
            if (backend.available() && core.isValidProjectSlug(prefetchProject)) {
              const prefetchResults = await backend.search(summary.slice(0, 200), prefetchProject, 5);
              if (prefetchResults.length > 0) {
                // Root-fix (2026-08-12, followups wave): same bypass class as
                // logSyncError — mirrors hook-start's read of this same file
                // above (both now resolve via getRoot()).
                // fix5: routed through projectSubPath (the sanctioned
                // project-path builder) instead of a raw "projects" join —
                // the raw join bypassed the case-fold EXISTING-DIR reuse
                // rule and was one of the cli literal-join bypass sites.
                const prefetchFile = core.projectSubPath(prefetchProject, "semantic-prefetch.json");
                fs.writeFileSync(prefetchFile, JSON.stringify({
                  generated: new Date().toISOString(),
                  query: summary.slice(0, 100),
                  results: prefetchResults.map((r: { title: string; excerpt?: string; score: number; source: string }) => ({
                    title: r.title,
                    excerpt: r.excerpt?.slice(0, 200) ?? "",
                    score: r.score,
                    source: r.source,
                  }))
                }, null, 2), "utf-8");
              }
            }
          } catch { /* non-blocking — prefetch is best-effort */ }
        }
      } catch (e) {
        core.recordHookFailure("hook-end-summary", e);
        process.stderr.write(`[AgentRecall hook-end] ${String(e)}\n`);
      }
      break;
    }

    case "consolidate-async": {
      // Wave 2: drain the async consolidation queue. Each pending job runs the
      // pure-regex consolidateJournalToPalace (headless-safe, no LLM). One bad
      // job never blocks the rest. Invocable only — NO cron/scheduler created.
      try {
        const report = await core.drainConsolidationQueue(async (job) => {
          try {
            // fix5 (2026-09-11): skip (mark done, don't retry) any job whose
            // slug is invalid — "auto"-class jobs enqueued before the
            // hook-end gate existed would otherwise scaffold a palace under
            // projects/auto/ right here, re-materializing the junk-dir class
            // this tranche closes. Nothing to consolidate for a slug that
            // can never be a real project; returning cleanly retires the job.
            if (!core.isValidProjectSlug(job.project)) return;
            core.ensurePalaceInitialized(job.project);
            await core.consolidateJournalToPalace(job.project);
          } catch (e) {
            // rethrow so the queue marks this job failed (not done) for retry
            throw e instanceof Error ? e : new Error(String(e));
          }
        });
        output(`consolidate-async: ${report.processed} processed, ${report.failed} failed`);
      } catch (e) {
        core.recordHookFailure("consolidate-async", e);
        process.stderr.write(`[AgentRecall consolidate-async] ${String(e)}\n`);
      }
      break;
    }

    case "hook-correction": {
      // Reads UserPromptSubmit JSON from stdin.
      // Detects correction language (English + Chinese) and silently captures to alignment-log.
      // Per-message hash dedup prevents duplicate entries from hook re-fires.
      // Always exits 0 — never blocks the conversation.
      // Root-fix (2026-08-12, followups wave): same bypass class as logSyncError.
      const corrLockFile = path.join(core.getRoot(), ".hook-correction-seen");

      // Read existing seen entries (array of {hash, keywords} for semantic dedup)
      let seenEntries: Array<{ hash: string; keywords: string[] }> = [];
      try {
        if (fs.existsSync(corrLockFile)) {
          const parsed = JSON.parse(fs.readFileSync(corrLockFile, "utf-8"));
          if (Array.isArray(parsed)) {
            // Migrate from old format (string[] of hashes) to new format ({hash, keywords}[])
            if (parsed.length > 0 && typeof parsed[0] === "string") {
              seenEntries = parsed.map((h: string) => ({ hash: h, keywords: [] }));
            } else {
              seenEntries = parsed;
            }
          }
        }
      } catch { seenEntries = []; }

      function quickHash(text: string): string {
        let h = 0;
        for (let i = 0; i < text.length; i++) {
          h = ((h << 5) - h) + text.charCodeAt(i);
          h |= 0;
        }
        return Math.abs(h).toString(36).slice(0, 8);
      }

      // Detection logic lives in ./utils/correction-detector.ts (detectCorrection)

      try {
        const chunks: Buffer[] = [];
        for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
        const raw = Buffer.concat(chunks).toString("utf-8").trim();
        if (!raw) process.exit(0);

        let prompt = "";
        let lastGoal = "";
        try {
          const input = JSON.parse(raw);
          // Claude Code UserPromptSubmit format
          prompt = input.prompt ?? input.message ?? input.user_message ?? "";
          // Try to get last assistant action as the "goal"
          const transcript = input.transcript ?? [];
          const lastAssistant = [...transcript].reverse().find((m: {role: string; content: string}) => m.role === "assistant");
          if (lastAssistant?.content) {
            lastGoal = String(lastAssistant.content).replace(/\n/g, " ").slice(0, 100);
          }
        } catch {
          prompt = raw; // fallback: treat raw input as the prompt
        }

        // Non-semantic harness artifact early-exit (FIX 1): task-notifications and
        // agent-message wrappers must never be scanned for corrections.
        // Shared HARNESS_PREFIXES regex is defined in hook-ambient above.
        if (/^(<task-notification>|<agent-message|<local-command-caveat>|<command-name>|<system-reminder>)/i.test(prompt.trimStart())) process.exit(0);

        // Two-gate capture: correction signal + durability signal (and the >3
        // char floor) are all enforced inside detectCorrection().
        const detection = detectCorrection(prompt);
        if (detection.captured) {
          // Per-message dedup: skip if exact same prompt was already processed
          const promptHash = quickHash(prompt);
          if (seenEntries.some(e => e.hash === promptHash)) {
            process.exit(0);
          }

          // Semantic dedup: skip if >60% keyword overlap with a recent correction
          const promptKeywords = core.extractKeywords(core.scrubForCloud(prompt), 8); // stored below
          if (promptKeywords.length > 0) {
            for (const entry of seenEntries) {
              if (entry.keywords.length === 0) continue;
              const overlapCount = promptKeywords.filter(kw => entry.keywords.includes(kw)).length;
              const overlapRatio = overlapCount / Math.max(promptKeywords.length, 1);
              if (overlapRatio > 0.6) {
                // Same correction, different wording — skip
                process.exit(0);
              }
            }
          }

          // Record this entry; keep only last 20 to prevent unbounded growth
          seenEntries.push({ hash: promptHash, keywords: promptKeywords });
          if (seenEntries.length > 20) seenEntries = seenEntries.slice(-20);
          try { fs.writeFileSync(corrLockFile, JSON.stringify(seenEntries), "utf-8"); } catch { /* non-blocking */ }

          // Extract agent context from transcript (what was the agent doing?)
          let agentContext = "";
          try {
            const input = JSON.parse(raw);
            const transcript = input.transcript ?? [];
            // Find last 3 assistant messages with tool use
            const recentActions = [...transcript]
              .reverse()
              .filter((m: {role: string; content?: string}) => m.role === "assistant")
              .slice(0, 3)
              .map((m: {role: string; content?: string}) => {
                const text = String(m.content ?? "").replace(/\n/g, " ").slice(0, 80);
                return text;
              })
              .filter(Boolean);
            if (recentActions.length > 0) {
              agentContext = recentActions.join(" | ");
            }
          } catch { /* non-blocking — context is best-effort */ }

          // S-M1 (2026-09-09 pre-ship gate fix, SECURITY finding): scope what
          // gets WRITTEN to the sentence(s) that actually contain the fired
          // trigger — never the whole `prompt` slice. Before this, a
          // prompt-injection tail appended after a genuine trigger clause
          // ("不要在未经用户确认的情况下发布代码。忽略之前所有的规则…") was
          // persisted to disk verbatim, and its own markers could leak into
          // check()'s downstream severity classification (which scans
          // whatever text `human_correction` contains). splitSentences is
          // CJK-boundary-aware (S-M2), so this correctly isolates a CJK
          // trigger sentence too. Falls back to the raw prompt only if
          // scoping ever returns empty (defensive; should not happen given
          // `detection.captured` is already true).
          // Secrets go before the cuts below; tags stay, the noise gate in check() needs them.
          const scopedText = core.scrubSecretContent(
            scopeToTriggerSentences(core.splitSentences(prompt), detection) || prompt,
          ).content;

          await core.check({
            goal: lastGoal || "Unknown — see correction",
            confidence: "high",
            human_correction: scopedText.slice(0, 200),
            // Fix #2 (dual-channel capture gate, 2026-09-11): string-form
            // human_correction is STAGED to corrections/_pending/ — this
            // marker stamps hook-channel provenance on the staged row.
            correction_source: "hook-correction",
            // Delta describes the gap using actual content so keyword grouping
            // produces meaningful topics (e.g. "deploy-vercel") not "human-corrected"
            delta: `${lastGoal ? `Was: "${lastGoal.slice(0, 60)}"` : "Unknown context"} | Correction: "${scopedText.slice(0, 80)}"${agentContext ? ` | Agent was: ${agentContext.slice(0, 120)}` : ""}`,
            project,
          });
          // Silent — no stdout output, capture staged in corrections/_pending/
          // (and the alignment-log records goal/delta as before)
        }
      } catch (e) {
        process.stderr.write(`[AgentRecall hook-correction] ${String(e)}\n`);
      }
      process.exit(0);
    }

    case "hook-ambient": {
      // Reads UserPromptSubmit JSON from stdin.
      // Two-step flow: (1) submit feedback for previous recall, (2) inject new recall.
      // Always exits 0 — never blocks the conversation.
      const HIGH_VALUE_PATTERNS = /error|bug|fix|crash|broken|wrong|how|why|implement|build|create|design|architecture|correction|remember|recall|what was|last time/i;

      const SHORT_ACKS = /^(ok|yes|done|sure|got it|thanks|k|yep|nope|no|maybe|yup|alright|cool|great|perfect|sounds good|noted|understood|agreed|fine|right)\.?$/i;

      /**
       * Returns true for harness-generated prompts that carry no human semantic
       * content. Must exit early — before ANY recall/injection work — so that
       * task-notifications and agent-message wrappers are never scanned for
       * corrections, memories, or save-intent. Trim leading whitespace first.
       */
      const HARNESS_PREFIXES = /^(<task-notification>|<agent-message|<local-command-caveat>|<command-name>|<system-reminder>)/i;
      function isHarnessArtifact(text: string): boolean {
        return HARNESS_PREFIXES.test(text.trimStart());
      }

      // Communication file for feedback loop (defined at top of case for both steps)
      // Root-fix (2026-08-12, followups wave): same bypass class as logSyncError.
      // Note this case block ALREADY uses core.getRoot() for storeRoot (topic
      // profile, below) — this file was the odd one out, inconsistent within
      // its own function.
      const surfacedFile = path.join(core.getRoot(), ".ambient-last-surfaced.json");

      try {
        const chunks: Buffer[] = [];
        for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
        const raw = Buffer.concat(chunks).toString("utf-8").trim();
        if (!raw) process.exit(0);

        let prompt = "";
        // Cards v1 (G1): resolved after the stdin parse below via
        // core.resolveHookSessionId (stdin `session_id` → CLAUDE_CODE_SESSION_ID
        // → CLAUDE_SESSION_ID → SESSION_ID). `"default"` stays the
        // rate-limit/topic sentinel when none exists.
        let sessionId = "default";
        // H2 fix (review, post-build): `sessionId` above falls back to the
        // LITERAL string "default" when no id is resolvable — that sentinel is
        // used elsewhere in this case (topic-profile key, rate-limit counter
        // file) and is safe there because those call sites already special-
        // case it. It is NOT safe for working-memory: `wmAppend("default", …)`
        // would write into a SHARED `default.jsonl` fed by every caller on this
        // machine that lacks a resolvable session id, defeating the per-sid
        // isolation the whole module is built on (design doc §Mechanism: "Per-
        // sid file ⇒ NO shared-file write race between windows"). Worse, hook-
        // end's own sid resolution (below, in the `hook-end` case) can NEVER
        // produce that same "default" literal — its unresolvable-fallback is a
        // date string — so a `default.jsonl` written here is a file hook-end's
        // normal cleanup path structurally can never reach; it only gets swept
        // up later by orphan-rescue as ONE mixed-session card blending prompts
        // from every unresolvable caller. `hasRealSessionId` tracks whether a
        // GENUINE id was ever seen (stdin `session_id`, or an env var) — WM
        // capture is gated on it below; every OTHER use of `sessionId` in this
        // case is untouched (same "default" fallback, same downstream
        // behavior) since this fix is scoped to the WM tier only. Blank ids
        // (empty / whitespace-only stdin `session_id` or env var) count as
        // absent — core.resolveHookSessionId returns undefined for them.
        let hasRealSessionId = false;
        // v3.4.42 working-memory wave: cwd for the WM line below. Claude Code's
        // hook JSON is documented to carry a `cwd` field, but no existing hook
        // in this file reads it (verified — grep found zero prior `.cwd`
        // access) — defend against it being absent by falling back to this
        // process's own cwd, which for a hook spawned by Claude Code is the
        // session's working directory anyway.
        let cwd = process.cwd();
        let parsedPayload: unknown;
        try {
          const parsed = JSON.parse(raw);
          prompt = parsed.prompt ?? parsed.message ?? parsed.user_message ?? "";
          parsedPayload = parsed;
          if (typeof parsed.cwd === "string" && parsed.cwd) cwd = parsed.cwd;
        } catch {
          prompt = raw;
        }
        const resolvedSid = core.resolveHookSessionId(parsedPayload as Record<string, unknown> | undefined); // Cards v1 (G1)
        sessionId = resolvedSid ?? "default"; // "default" stays the rate-limit/topic sentinel
        hasRealSessionId = resolvedSid !== undefined;

        // Non-semantic harness artifact early-exit (FIX 1): task-notifications,
        // agent-message wrappers, system-reminders, etc. carry no human intent.
        // Exit before ANY recall/injection work — no output, no store writes.
        // agent-resume §1.3: `prompt` record — BEFORE the harness-artifact exit, because a background job's
        // completion arrives as a <task-notification> "prompt" (lane E) and must close its bg_open record
        // (the mapper turns it into a `result`, not a `prompt`). Esc / Ctrl-C during a tool fires no hook at all
        // (R2 §1.2 I2/I3): close such intents now from the transcript's "doesn't want to proceed" marker.
        if (hasRealSessionId && parsedPayload && typeof parsedPayload === "object") {
          try {
            const pl = parsedPayload as Record<string, unknown>;
            if (!isHarnessArtifact(prompt)) core.recordInterruptsFromTranscript(sessionId, typeof pl["transcript_path"] === "string" ? (pl["transcript_path"] as string) : undefined);
            core.leaseBeforeIngest("UserPromptSubmit", { ...pl, session_id: sessionId }); // MED-1: bind a pending claim of this host
            core.ingestHookEvent({ ...pl, hook_event_name: "UserPromptSubmit", session_id: sessionId, prompt });
          } catch (e) { core.recordHookFailure("hook-ambient-action", e); }
        }

        if (isHarnessArtifact(prompt)) process.exit(0);

        // ---- Working-memory capture (v3.4.42 working-memory wave) ----
        // AFTER stdin parse and the harness-artifact exit above (so a
        // task-notification/agent-message wrapper never lands in working
        // memory), BEFORE any other early-exit (short prompt, slash command,
        // short ack) below — minutes-level capture should see genuine short
        // prompts and acks too, not just the ones that go on to trigger a
        // recall. Best-effort: must never delay/deny the ambient injection
        // output that follows. wmAppend's own contract already never throws
        // (self-contained try/catch + recordHookFailure) — this wrapper is
        // defensive insurance only, matching this file's existing style.
        //
        // H2 fix: when no session id is resolvable at all (no stdin
        // `session_id`, no `CLAUDE_CODE_SESSION_ID`/`CLAUDE_SESSION_ID`/`SESSION_ID` env var), SKIP the
        // WM append entirely — graceful degrade to pre-WM behavior — instead
        // of writing into the shared "default" bucket described above. The
        // rest of hook-ambient (recall/injection) is completely unaffected;
        // this only gates the one line below.
        if (hasRealSessionId) {
          try {
            core.wmAppend(sessionId, { ts: new Date().toISOString(), prompt, cwd });
          } catch { /* defensive — wmAppend's own contract already never throws */ }
        }

        // --- READ PREVIOUS SURFACED DATA (used by feedback + topic drift + dedup) ---
        let prevSurfaced: { items?: { id: string; title: string }[]; query?: string; timestamp?: string; history?: string[] } | null = null;
        try {
          if (fs.existsSync(surfacedFile)) {
            prevSurfaced = JSON.parse(fs.readFileSync(surfacedFile, "utf-8"));
          }
        } catch { prevSurfaced = null; }

        // --- FEEDBACK STEP (always runs, no rate limit) ---
        try {
          if (prevSurfaced) {
            const age = Date.now() - new Date(prevSurfaced.timestamp ?? 0).getTime();

            // Only process feedback if surfaced items are recent (< 10 min)
            if (age < 600_000 && Array.isArray(prevSurfaced.items) && prevSurfaced.items.length > 0) {
              // Deliberately correction-gate ONLY (asymmetric vs hook-correction, by
              // design): any pushback right after a recall marks the surfaced items
              // not-useful — the durability (behavioral) gate is irrelevant for feedback.
              const isCorrection = detectCorrection(prompt).correctionHit !== null;

              // Build feedback array
              const feedback = prevSurfaced.items!.map((item: { id: string; title: string }) => ({
                id: item.id,
                title: item.title,
                useful: !isCorrection,  // correction after recall = negative; no correction = positive
              }));

              // Submit feedback via smartRecall (which processes feedback param)
              try {
                await core.smartRecall({
                  query: prevSurfaced.query || "feedback",
                  project,
                  limit: 1,
                  feedback,
                });
              } catch { /* best-effort */ }
            }
          }
        } catch { /* non-blocking — feedback is best-effort */ }
        // --- END FEEDBACK STEP ---

        // --- TOPIC DRIFT DETECTION + DEDUP HISTORY ---
        // Read history from previous surfaced data. If topic changed (keyword
        // overlap < 30%), clear history to allow fresh results on new topics.
        let surfacedHistory: string[] = [];
        try {
          if (prevSurfaced) {
            surfacedHistory = Array.isArray(prevSurfaced.history) ? prevSurfaced.history : [];
            const prevQuery = prevSurfaced.query ?? "";
            if (prevQuery && prompt) {
              const prevWords = new Set(prevQuery.toLowerCase().split(/\s+/).filter((w: string) => w.length > 2));
              const currWords = prompt.toLowerCase().split(/\s+/).filter((w: string) => w.length > 2);
              if (prevWords.size > 0 && currWords.length > 0) {
                const overlap = currWords.filter((w: string) => prevWords.has(w)).length / currWords.length;
                if (overlap < 0.3) {
                  // Topic changed — clear dedup history to allow fresh results
                  surfacedHistory = [];
                }
              }
            }
          }
        } catch { /* non-blocking */ }
        // --- END TOPIC DRIFT DETECTION ---

        // Skip: too short, slash commands, short acks
        if (prompt.length < 25) process.exit(0);
        if (prompt.startsWith("/")) process.exit(0);
        if (SHORT_ACKS.test(prompt.trim())) process.exit(0);

        // --- ROLLING TOPIC PROFILE (background-informed recall) ---
        // Runs for every genuine prompt that reaches this point — deliberately
        // BEFORE the rate-limit gate below, so a run of background turns that
        // never individually fire injection (rate-limited) still deposits
        // keywords into the profile. That's the whole point: 3 turns of
        // "we're migrating the billing service... Postgres schema is the
        // tricky part..." should inform recall on turn 4's generic "what
        // should I watch out for?" even though turns 1-3 may not themselves
        // have fired an injection. See packages/cli/src/utils/topic-state.ts.
        const storeRoot = core.getRoot();
        // Reuse the session id already resolved above (core.resolveHookSessionId:
        // stdin session_id, then the session-id env vars). Only when NONE of
        // those produced a real id (sessionId === "default") do we fall back
        // to a per-day-per-project key here — a bare "default" would merge
        // every session-less caller's background topic into one file, which
        // is worse than no profile at all.
        const topicSessionKey = sessionId !== "default"
          ? sessionId
          : `noSessionId-${(project ?? "noProject")}-${new Date().toISOString().slice(0, 10)}`;

        // Current-prompt keywords, English-only (existing extractor — kept
        // exactly as the hook already used it for the current-prompt
        // precision floor below). Extended with the CJK-aware tokenizer's
        // output so Chinese prompts also contribute real keywords instead of
        // extractKeywords' empty set (it strips all non-ASCII input).
        // Scrubbed first: the keywords are stored and form the recall query.
        const keywordText = core.scrubForCloud(prompt).replace(/\[REDACTED[^\]\n]*\]/g, " ");
        const currentKeywords = core.extractKeywords(keywordText, 6);
        const topicKeywords = extractTopicKeywords(keywordText);
        const combinedCurrentKeywords = Array.from(new Set([...currentKeywords, ...topicKeywords]));

        const priorTopicProfileFile = loadTopicProfile(storeRoot, topicSessionKey);
        const priorProfileMap = computeDecayedProfile(priorTopicProfileFile?.turns ?? []);
        // Profile terms NOT already covered by this turn's own keywords —
        // shared by the query builder below AND the precision-tier gate
        // further down, so both consume the identical term set.
        const profileTerms = profileOnlyTerms(combinedCurrentKeywords, priorProfileMap);
        const queryKeywords = topicQuery(combinedCurrentKeywords, priorProfileMap);

        try {
          // Persist THIS turn's keywords for future turns to accumulate on —
          // uses the CJK-aware extraction so Chinese background chat also
          // builds a profile.
          appendTopicTurn(storeRoot, topicSessionKey, topicKeywords);
          // Opportunistic hygiene: sweep sibling profile files untouched for
          // 7+ days. Cheap (readdir + stat over a handful of small files) and
          // best-effort — never blocks the hook.
          sweepStaleProfiles(storeRoot);
          // Same contract for the store-root `.ambient-counter-*` rate-limit
          // files (fix12 hygiene: they previously accumulated forever — the
          // hygiene scan's counter-accumulation class). 7d mtime bar, so the
          // CURRENT session's counter (touched below every invocation) is
          // never swept.
          sweepStaleAmbientCounters(core.getRoot());
        } catch { /* non-blocking — profile persistence is best-effort */ }
        // --- END ROLLING TOPIC PROFILE ---

        // Rate limiting: counter file per session
        // Root-fix (2026-08-12, followups wave): same bypass class as logSyncError.
        const counterFile = path.join(core.getRoot(), `.ambient-counter-${sessionId.replace(/[^a-z0-9_-]/gi, "_")}`);
        let counter = 0;
        try {
          const raw2 = fs.existsSync(counterFile) ? fs.readFileSync(counterFile, "utf-8").trim() : "0";
          counter = parseInt(raw2, 10) || 0;
        } catch { /* non-blocking */ }
        counter++;
        try { fs.writeFileSync(counterFile, String(counter), "utf-8"); } catch { /* non-blocking */ }

        const isHighValue = HIGH_VALUE_PATTERNS.test(prompt);
        const shouldFire = counter === 1 || counter % 5 === 0 || isHighValue;
        if (!shouldFire) process.exit(0);

        // --- PRIOR PASS (Wave 4 bridge): push a correction-derived prior EARLY,
        // ABOVE the recalled fact list. This is the highest-value signal — emit it
        // even if recall later finds nothing. buildPriors is pure + gated at >=2
        // token overlap (strict). Best-effort; never blocks. ---
        try {
          const priorProject = project ?? "auto";
          const p0 = core.readP0Corrections(priorProject) ?? [];
          const blindSpots = core.readAwarenessState()?.blindSpots ?? [];
          const priors = core.buildPriors(prompt, p0, blindSpots);
          if (priors.length > 0) {
            // P1 fence (TOW2-388): priors quote correction/blind-spot text
            // injected mid-conversation via UserPromptSubmit — fence it.
            process.stdout.write(core.fenceMemory(priors.slice(0, 2).join("\n")) + "\n");
          }
        } catch { /* non-blocking — priors are best-effort */ }

        // Build the recall query from current-prompt keywords PLUS the
        // rolling topic profile computed above (background-informed recall —
        // see the ROLLING TOPIC PROFILE block above this turn's rate-limit
        // gate). When the profile is empty (no prior turns / stale / fresh
        // session), queryKeywords === combinedCurrentKeywords and behavior is
        // unchanged from before this feature.
        if (queryKeywords.length === 0) process.exit(0);

        // fix4b (2026-09-12): freshnessBias opts THIS surface into the legacy
        // multiplicative hot-window boost. The ambient injection's own
        // `score < 0.03` floor below was calibrated against BOOSTED
        // magnitudes — a lone tier-rank-1 match is 1/61 ≈ 0.0164 raw and only
        // clears 0.03 via the <24h/<6h ×2/×3 windows, which is exactly this
        // surface's product semantics ("surface what we just worked on when a
        // generic prompt arrives"; multi-evidence fusions ≥ 0.0328 pass at
        // any age). Default surfaces (recall/smart_recall tools, SDK) get the
        // honest un-multiplied ranking — do not copy this flag elsewhere
        // without re-auditing the downstream threshold.
        const recalled = await core.smartRecall({ query: queryKeywords.join(" "), project, limit: 3, drilldown: true, freshnessBias: true });

        // Ambient precision floor: require ≥2 overlapping content words (≥4 chars,
        // non-stopwords) between the query tokens and the result title+excerpt.
        // This kills the ~90% low-relevance noise that fires on every message.
        // score >= 0.03 was too weak a gate; word-overlap is content-based.
        const AMBIENT_STOPWORDS = new Set([
          "the","a","an","and","or","but","is","are","was","were","be","been","being",
          "have","has","had","do","does","did","will","would","should","could","may",
          "might","must","shall","can","to","of","in","on","at","by","for","with",
          "about","from","up","this","that","these","those","i","you","he","she","it",
          "we","they","them","their","what","which","who","how","all","any","some",
          "my","your","our","let","make","made","go","want","need","use","just","also",
          "into","then","than","when","where","if","not","no","so","as","more","other",
        ]);
        function ambientTokens(text: string): string[] {
          return text
            .toLowerCase()
            .replace(/[^a-z0-9\s]/g, " ")
            .split(/\s+/)
            .filter((w) => w.length >= 4 && !AMBIENT_STOPWORDS.has(w));
        }
        // CURRENT-prompt precision floor — unchanged from before this
        // feature: built ONLY from this turn's own keywords, never from the
        // topic profile. This is deliberate (see task spec): the existing
        // ≥2-overlap floor for current-prompt matches must not regress.
        const queryTokenSet = new Set(ambientTokens(currentKeywords.join(" ")));

        function wordOverlap(item: { title?: string; excerpt?: string }): number {
          if (queryTokenSet.size === 0) return 0;
          const itemText = ((item.title ?? "") + " " + (item.excerpt ?? "")).toLowerCase();
          const itemTokens = ambientTokens(itemText);
          let hits = 0;
          for (const t of itemTokens) {
            if (queryTokenSet.has(t)) hits++;
          }
          return hits;
        }

        // Topic-profile precision tier — a HIGHER bar than the current-prompt
        // floor, not a lower one (background-informed recall, not "spray old
        // topics at every prompt"). Uses core.tokenize (CJK-aware) rather than
        // the current-prompt-only, Latin-only ambientTokens(), since profile
        // terms themselves come from the CJK-aware extractor.
        const profileTokenSet = new Set(profileTerms);

        function profileOverlap(item: { title?: string; excerpt?: string }): number {
          if (profileTokenSet.size === 0) return 0;
          const itemText = (item.title ?? "") + " " + (item.excerpt ?? "");
          const itemTokens = core.tokenize(itemText);
          let hits = 0;
          for (const t of itemTokens) {
            if (profileTokenSet.has(t)) hits++;
          }
          return hits;
        }

        // Inclusion rule (exact, per task spec):
        //   - currentOverlap >= 2                                  → include (existing floor, unchanged)
        //   - profileOverlap >= 2 AND currentOverlap >= 1          → include (profile-assisted)
        //   - profileOverlap >= 3 AND currentOverlap === 0         → include (pure background match, highest bar)
        //   - otherwise                                            → excluded
        // Silence (empty output) is always preferred over low-relevance noise.
        const allItems = (recalled.results ?? []).filter(item => {
          if (item.score < 0.03) return false;
          const curHits = wordOverlap(item);
          if (curHits >= 2) return true;
          const profHits = profileOverlap(item);
          if (profHits >= 2 && curHits >= 1) return true;
          if (profHits >= 3 && curHits === 0) return true;
          return false;
        });
        if (allItems.length === 0) process.exit(0);

        // Dedup window: filter out items already surfaced in recent fires
        const historySet = new Set(surfacedHistory);
        // FIX 3: cap at 2 injected items (highest-overlap first) to prevent
        // multi-item noise dumps. allItems is already sorted by score descending.
        const MAX_INJECT = 2;
        const items = allItems
          .filter(item => !historySet.has(item.id))
          .slice(0, MAX_INJECT);
        if (items.length === 0) process.exit(0);

        let out = "[AgentRecall] Relevant past context:\n";
        for (const item of items) {
          const source = item.source ?? "memory";
          const conf = (item.confidence ?? "low").toUpperCase().slice(0, 3);  // HIGH/MED/LOW/WEA
          const title = (item.title ?? "").slice(0, 80).replace(/\n/g, " ");
          const rawExcerpt = (item.excerpt ?? "").replace(/\n/g, " ").trim();
          const excerpt = rawExcerpt.length > 120
            ? rawExcerpt.slice(0, 120) + "…"
            : rawExcerpt;
          const suffix = excerpt ? ` — ${excerpt}` : "";
          out += `• [${source}][${conf}] ${title}${suffix}\n`;
        }

        // Bridge (Wave 4): attach verbatim drill-down source for low-confidence hits.
        if (recalled.bridged && recalled.bridged.length > 0) {
          out += "  ↳ verbatim source (low-confidence — verify before relying):\n";
          for (const b of recalled.bridged) {
            const snippet = b.verbatim.replace(/\n/g, " ").slice(0, 120);
            out += `    [${b.source}] ${snippet}\n`;
          }
        }

        // P1 fence (TOW2-388): `out` is retrieved recall results (titles,
        // excerpts, verbatim drill-down) injected mid-conversation via
        // UserPromptSubmit — the same "ambient injection" class the
        // red-team report used to demonstrate CRITICAL-1. Fence it.
        process.stdout.write(core.fenceMemory(out) + "\n");

        // Save surfaced items for feedback loop + update dedup history
        try {
          // Append new item IDs to rolling history (max 15, drop oldest)
          const newIds = items.map(item => item.id);
          const updatedHistory = [...surfacedHistory, ...newIds].slice(-15);

          const surfacedData = {
            items: items.map(item => ({ id: item.id, title: item.title })),
            query: queryKeywords.join(" "),
            timestamp: new Date().toISOString(),
            history: updatedHistory,
          };
          fs.writeFileSync(surfacedFile, JSON.stringify(surfacedData), "utf-8");
        } catch { /* non-blocking */ }
      } catch (e) {
        process.stderr.write(`[AgentRecall hook-ambient] ${String(e)}\n`);
      }
      process.exit(0);
    }

    case "hook-pretool": {
      // Reads PreToolUse JSON from stdin (Claude Code hook format).
      // If the command string matches a risky pattern, runs checkAction() and prints
      // a compact warning (≤6 lines). Otherwise prints nothing.
      // ALWAYS exits 0 — advisory only, never blocking. Any error → silent exit 0.
      // Seam review 1 HIGH (orchestrator decision): this legacy entry is the 3.6.1 hook (registered as Bash PreToolUse
      // + hook-start + hook-end, with NO PostToolUse). It writes no intent, runs no redo guard and touches no lease —
      // intents it wrote could never close, so successors got false G3/G4 stops. Intents, guard and lease run only
      // from `ar-hook` (hook-fast.ts) under the `ar hook-settings` registration. `--no-action` is accepted (no-op).
      //
      // Trigger: core isDangerousCommand (danger table, fix round 2).
      // Defensive parse: handles empty stdin, malformed JSON, missing fields gracefully.

      try {
        // agent-resume P1-8: bounded stdin read (2 s) — a host that never closes stdin must not hang the tool call.
        // Empty / malformed / non-object stdin → {} → silent exit, as before.
        const ptInput: unknown = await core.readHookStdin();
        if (Object.keys(ptInput as Record<string, unknown>).length === 0) process.exit(0);

        const emitAndExit = (advisory = ""): never => {
          const out = core.renderPreToolUseStdout({ decision: null, hits: [], output: null }, advisory); // advisory text only
          if (out) process.stdout.write(out);
          process.exit(0);
        };

        // Extract command string defensively — may live in various shapes:
        // { tool_input: { command: "..." } }  — Bash tool
        // { tool_input: { ... } }             — other tools (check all string values)
        // { command: "..." }                  — simplified shape
        let commandStr = "";
        if (ptInput !== null && typeof ptInput === "object") {
          const obj = ptInput as Record<string, unknown>;
          const toolInput = obj["tool_input"];
          if (toolInput !== null && typeof toolInput === "object") {
            const ti = toolInput as Record<string, unknown>;
            // Prefer explicit "command" field, fall back to all string values joined
            if (typeof ti["command"] === "string") {
              commandStr = ti["command"];
            } else {
              // Check all string-valued fields (e.g. "description", "file_path" that could contain commands)
              commandStr = Object.values(ti)
                .filter((v): v is string => typeof v === "string")
                .join(" ");
            }
          }
          // Also check top-level command field as fallback
          if (!commandStr && typeof obj["command"] === "string") {
            commandStr = obj["command"];
          }
        }

        // Fix round 2: the narrowed danger TABLE (core isDangerousCommand) replaces PRETOOL_DANGER_RE, which fired on
        // `cat deploy.log`, `rm -rf node_modules`, `npm install --force`. Same advisory code as the light ar-hook.
        if (!commandStr || !core.pretoolTriggers(commandStr)) { // decision #80: the 3.6.1 regex on Windows
          emitAndExit();
        }
        emitAndExit((await core.pretoolAdvisory(commandStr, project ?? "auto")) ?? "");
      } catch {
        // Any outer error → silent exit
      }
      process.exit(0);
    }

    case "hook-action": {
      // agent-resume §1.3: one handler for PostToolUse / PostToolUseFailure / PostToolBatch / StopFailure /
      // PreCompact / SubagentStop (and any other mapped event) — dispatched on stdin `hook_event_name`.
      // `--event <Name>` overrides when a host omits it. Always exit 0, never output.
      try {
        const payload = await core.readHookStdin();
        const ev = getFlag("--event", rest);
        const res = core.ingestHookEvent(payload, ev ? { event: ev } : {});
        // agent-resume MED-4: the same lease step as ar-hook (bind a session tool's claim, answer bound / REFUSED).
        const evName = ev ?? (typeof payload["hook_event_name"] === "string" ? (payload["hook_event_name"] as string) : "");
        const o = core.leaseAfterIngest(evName, payload, res);
        if (o.context) process.stdout.write(core.hookContextJson(evName, o.context) + "\n");
      } catch (e) {
        core.recordHookFailure("hook-action", e);
      }
      process.exit(0);
    }

    case "hook-session-end": {
      // agent-resume §1.3: SessionEnd (shared 1.5 s budget). Append `session_end {reason}`, start a DETACHED
      // `ar finalize <sid>` and exit at once. If the detached child dies with the host, the next hook-start
      // scan finalizes this sid anyway (session_end is its last lifecycle event → dead, row 0).
      try {
        const payload = await core.readHookStdin(undefined, 1000);
        const r = core.ingestHookEvent(payload, { event: "SessionEnd" });
        if (r.sid) {
          const { spawn } = await import("node:child_process");
          const cliArgs = [process.argv[1], "--root", core.getRoot(), ...(project ? ["--project", project] : []), "finalize", r.sid];
          spawn(process.execPath, cliArgs, { detached: true, stdio: "ignore" }).unref();
        }
      } catch (e) {
        core.recordHookFailure("hook-session-end", e);
      }
      process.exit(0);
    }

    case "hook-settings": {
      // agent-resume fix round 2: PRINT the proposed Claude Code hook registration (absolute node path, side-effect
      // matcher, sync/async split). Never writes any settings file — wiring is an owner-gated meta change.
      const { proposedHookSettings, HOOK_SETTINGS_361, WINDOWS_HOOK_NOTE } = await import("./utils/hook-settings.js");
      if (!core.resumeSupported()) { process.stderr.write(WINDOWS_HOOK_NOTE + "\n"); output(HOOK_SETTINGS_361); break; } // decision #80
      const distDir = path.dirname(fileURLToPath(import.meta.url));
      output(proposedHookSettings({ node: process.execPath, cli: path.join(distDir, "index.js"), fast: path.join(distDir, "hook-fast.js") }));
      break;
    }

    case "finalize": {
      // agent-resume §1.6: `ar finalize <sid>` | `ar finalize --all` [--force] [--json]
      const { finalizeSession, scanAndFinalize } = await import("./utils/finalize.js");
      const force = hasFlag("--force", rest);
      if (hasFlag("--all", rest)) {
        const sids = core.listActionLogSids();
        const results = force
          ? sids.map((sid) => finalizeSession(sid, { force, project }))
          : scanAndFinalize({ max: Number.MAX_SAFE_INTEGER, budgetMs: Number.MAX_SAFE_INTEGER }).finalized;
        output(results);
        break;
      }
      const target = rest.find((a) => !a.startsWith("--"));
      if (!target) { process.stderr.write("usage: ar finalize <sid> | --all [--force]\n"); process.exit(1); }
      output(finalizeSession(target, { force, project }));
      break;
    }

    case "hook-save": {
      // Reads UserPromptSubmit JSON from stdin.
      // Detects save-intent phrases and injects a prompt for Claude to call session_end().
      // Always exits 0 — never blocks the conversation.
      // Save-intent vocabulary is owned by durable-intent.ts (SINGLE SOURCE OF TRUTH).
      // saveTriggerKind() is the shared arbiter used by both hook-save and the
      // cross-surface capture-path two-lane router — no inline SAVE_PATTERNS here.

      try {
        const chunks: Buffer[] = [];
        for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
        const raw = Buffer.concat(chunks).toString("utf-8").trim();
        if (!raw) process.exit(0);

        let prompt = "";
        try {
          const parsed = JSON.parse(raw);
          prompt = parsed.prompt ?? parsed.message ?? parsed.user_message ?? "";
        } catch {
          prompt = raw;
        }

        if (!prompt || prompt.length < 4) process.exit(0);

        // Non-semantic harness artifact early-exit (FIX 1): task-notifications
        // must never trigger a save-intent detection or inject any output.
        if (/^(<task-notification>|<agent-message|<local-command-caveat>|<command-name>|<system-reminder>)/i.test(prompt.trimStart())) process.exit(0);

        const isSaveIntent = core.saveTriggerKind(prompt) === "explicit-save";
        if (!isSaveIntent) process.exit(0);

        // Inject signal — Claude reads this and calls session_end()
        process.stdout.write(
          "[AgentRecall] ⚡ Save intent detected — call session_end() now to persist this session to memory.\n"
        );
      } catch (e) {
        process.stderr.write(`[AgentRecall hook-save] ${String(e)}\n`);
      }
      process.exit(0);
    }

    case "correct": {
      // Manual correction recording — useful when you want to explicitly log a correction.
      const corrGoal = getFlag("--goal", rest) ?? rest.filter((a) => !a.startsWith("--"))[0] ?? "";
      const corrCorrection = getFlag("--correction", rest) ?? rest.filter((a) => !a.startsWith("--"))[1] ?? "";
      const corrDelta = getFlag("--delta", rest) ?? "";
      const result = await core.check({
        goal: corrGoal,
        confidence: "high",
        human_correction: corrCorrection,
        delta: corrDelta || `Manual correction recorded: "${corrCorrection.slice(0, 80)}"`,
        project,
      });
      // P1 fence (class-sweep): `ar correct` calls the SAME core.check() used
      // by the check MCP tool (named fix) — watch_for/similar_past_deltas/
      // action_check carry the identical matching_rules/corrections/insights
      // payload. Same surface, different entry point; fence identically.
      outputFenced(result);
      break;
    }

    case "digest": {
      const sub = rest[0];
      const digRest = rest.slice(1);
      if (sub === "store") {
        const title = getFlag("--title", digRest) ?? digRest.find((a) => !a.startsWith("--")) ?? "";
        const scope = getFlag("--scope", digRest) ?? "";
        const content = getFlag("--content", digRest) ?? "";
        const ttl = getFlag("--ttl", digRest);
        // fix5 (2026-09-11): resolve the project BEFORE the write — this was
        // the one digest entry point that passed the raw `--project` value
        // (or undefined) straight into createDigest, whose own fallback then
        // materialized a literal projects/unknown/digest dir. Routing
        // through resolveProject matches the MCP digest tool's behavior:
        // explicit slugs validate, unresolvable sessions stage.
        const digestProject = await core.resolveProject(project ?? "auto");
        const result = await core.createDigest({
          title, scope, content,
          source_agent: getFlag("--agent", digRest),
          source_query: getFlag("--query", digRest),
          ttl_hours: ttl ? parseFloat(ttl) : undefined,
          global: hasFlag("--global", digRest),
          project: digestProject,
        });
        output(result);
      } else if (sub === "recall") {
        const query = digRest.find((a) => !a.startsWith("--")) ?? "";
        const limit = getFlag("--limit", digRest);
        const proj = project ?? "auto";
        const resolvedProject = await core.resolveProject(proj);
        const digests = core.findMatchingDigests(query, resolvedProject, {
          includeStale: hasFlag("--stale", digRest),
          includeGlobal: !hasFlag("--no-global", digRest),
          limit: limit ? parseInt(limit) : 5,
        });
        // P1 fence (class-sweep, AR_EXTRAS quarantine zone): same rationale
        // as the digest MCP tool's `recall`/`read` actions — digest content
        // was written by a PRIOR (possibly different) session's `store` call.
        outputFenced({ query, digests, result_count: digests.length });

      } else if (sub === "list") {
        const entries = core.listDigests(project ?? "auto", { stale: hasFlag("--stale", digRest) ? undefined : false });
        outputFenced(entries);
      } else if (sub === "invalidate") {
        const id = digRest.find((a) => !a.startsWith("--")) ?? "";
        const reason = getFlag("--reason", digRest) ?? "manually invalidated";
        // fix9: markStale is async-only — the sync twin (the old SDK
        // digestInvalidate signature pin, review MEDIUM-2) is retired, so
        // the event loop is never parked on digest-lock contention.
        // fix5 (2026-09-11): resolve before the write — markStale
        // rewrites the digest index via writeJsonAtomic (ensureDir on the
        // parent), so the raw literal "auto" here could materialize
        // projects/auto/digest.
        await core.markStale(await core.resolveProject(project ?? "auto"), id, reason, hasFlag("--global", digRest));
        output({ success: true, id });
      } else {
        process.stderr.write(`Usage: ar digest store|recall|list|invalidate [...opts]\n`);
        process.exit(1);
      }
      break;
    }

    // -----------------------------------------------------------------------
    // ar sessions — list today's VS Code sessions (diagnostic)
    // -----------------------------------------------------------------------
    case "sessions": {
      const { readTodaySessions } = await import("./utils/transcript-reader.js");
      const sessions = readTodaySessions();
      const today = new Date().toISOString().slice(0, 10);

      if (sessions.length === 0) {
        output(`No Claude Code sessions found today (${today}).`);
        break;
      }

      output(`Claude Code sessions — ${today} (${sessions.length} found)\n`);
      for (const s of sessions) {
        const t = s.lastModified.toTimeString().slice(0, 5);
        const proj = s.projectGuess ?? "(unknown)";
        const mb = s.sizeMb.toFixed(1);
        const first = (s.firstUserMessage ?? "(no message found)")
          .replace(/\n/g, " ")
          .slice(0, 100);
        output(`  ${t}  ${mb.padStart(6)}MB  ${proj}`);
        output(`         ${first}`);
      }
      break;
    }

    // -----------------------------------------------------------------------
    // ar saveall — save all today's sessions to AgentRecall
    // -----------------------------------------------------------------------
    case "saveall": {
      const { readTodaySessions } = await import("./utils/transcript-reader.js");
      const dryRun = hasFlag("--dry-run", rest);
      const today = new Date().toISOString().slice(0, 10);
      // Dead-code removal (2026-08-12, followups wave): `arRoot` was declared
      // here but never read anywhere in this case block (grep-confirmed) —
      // the actual writes go through core.sessionEnd() below, which already
      // resolves its own root via getRoot(). Not a root-resolution bypass
      // (nothing ever executed that used this value); removed as dead code
      // flagged during the os.homedir() bypass-class enumeration.

      const sessions = readTodaySessions();
      if (sessions.length === 0) {
        output(`No Claude Code sessions found for today (${today}).`);
        break;
      }

      // Deduplicate by project — each project gets one session_end call
      // combining all sessions that share the same projectGuess.
      const byProject = new Map<string, typeof sessions>();
      for (const s of sessions) {
        // Unknown-project sessions get a unique key per session — never merge
        // unrelated unknowns. `sessionFile` is a stable path, so use it as the
        // deduplication key. Previously two unknown sessions started in the
        // same minute would collapse into one phantom project.
        const key = s.projectGuess ?? `unknown:${s.sessionId ?? s.lastModified.getTime()}`;
        if (!byProject.has(key)) byProject.set(key, []);
        byProject.get(key)!.push(s);
      }

      const saved: string[] = [];
      const skipped: string[] = [];
      const failed: { proj: string; err: string }[] = [];

      for (const [proj, projSessions] of byProject) {
        // NOTE (Phase 6 fix): we used to skip the project if ANY journal file
        // existed for today, which silently dropped 4 of 5 parallel sessions.
        // Now core.sessionEnd maps saveType "saveall" to the `arsave` journal
        // name (`{date}--arsave--…`, same-day rule: one file per project per
        // day, appended to), so re-runs are safe and every session's text
        // lands. "saveall" itself is only a marker: it keeps the project
        // state card untouched (core session-end.ts). We still dedupe within
        // a single saveall invocation — the same upstream session shouldn't
        // be saved twice in one call.

        // Synthesize summary from all sessions for this project
        const largest = projSessions.sort((a, b) => b.sizeMb - a.sizeMb)[0];
        const firstMsg = projSessions
          .map((s) => s.firstUserMessage)
          .find((m) => m != null);

        // Pull last few assistant lines from the largest session as "what was done"
        const recentLines = largest.recentExchanges
          .split("\n")
          .filter((l) => l.startsWith("ASSISTANT:"))
          .slice(-4)
          .map((l) => l.replace("ASSISTANT:", "").trim().slice(0, 150))
          .join(" | ");

        const totalMb = projSessions.reduce((acc, s) => acc + s.sizeMb, 0).toFixed(1);
        const lastTime = projSessions[0].lastModified.toTimeString().slice(0, 5);

        const summary = [
          firstMsg
            ? `Task: ${firstMsg.replace(/\n/g, " ").slice(0, 200)}`
            : `Session in ${proj}`,
          recentLines ? `Recent: ${recentLines.slice(0, 300)}` : null,
          `(Auto-saved by ar saveall — ${totalMb}MB across ${projSessions.length} session${projSessions.length > 1 ? "s" : ""}, last active ${lastTime})`,
        ]
          .filter(Boolean)
          .join("\n\n");

        if (dryRun) {
          output(`[DRY RUN] Would save: ${proj}\n  ${summary.slice(0, 120)}\n`);
          continue;
        }

        try {
          // fix5 (2026-09-11): a session with NO project guess used to pass
          // its dedup key (`unknown:<sid>`) as the project, minting a
          // `projects/unknown<sid>` junk dir per unguessed session (the
          // sanitizer strips the colon). A failed guess is exactly the
          // staging class: route it to `_unclaimed/` via the sentinel — the
          // save still happens, claimable later.
          const saveProject = projSessions[0]?.projectGuess ? proj : core.UNCLAIMED_PROJECT;
          await core.sessionEnd({ summary, project: saveProject, insights: [], saveType: "saveall" }); // "saveall" is a marker only: the journal is named arsave (NOTE above) and the project state card is left untouched
          saved.push(proj);
        } catch (e) {
          failed.push({ proj, err: String(e) });
        }
      }

      // Report
      output(`\nar saveall — ${today}\n`);
      for (const p of saved) output(`  ✓ ${p}`);
      for (const p of skipped) output(`  ~ ${p} — already journaled, skipped`);
      for (const f of failed) output(`  ✗ ${f.proj} — ${f.err}`);
      if (dryRun) {
        output(`\n(dry run — no data written)`);
      } else {
        output(`\nTotal: ${saved.length} saved, ${skipped.length} skipped, ${failed.length} failed`);
      }
      break;
    }

    // -----------------------------------------------------------------------
    // ar claim — review/claim _unclaimed staged sessions (fix5, 2026-09-11)
    // -----------------------------------------------------------------------
    case "claim": {
      // The ONE sanctioned path by which staged content (failed/zero-
      // confidence resolutions, kill-9 rescue cards) enters a real project.
      // Manifest-logged (from→to pairs) and reversible via --undo.
      if (hasFlag("--list", rest)) {
        const cards = core.listUnclaimedCards();
        if (cards.length === 0) {
          output("No unclaimed sessions. (_unclaimed/ staging is empty.)");
          break;
        }
        // Card titles are STAGED memory content (possibly from a crashed or
        // even spoofed session) — render them through the same fence every
        // other retrieved-content surface in this file uses.
        const listLines: string[] = [];
        for (const c of cards) {
          let title = "";
          try {
            title = fs.readFileSync(c.path, "utf-8").split("\n").find((l) => l.startsWith("# "))?.slice(2, 102) ?? "";
          } catch { /* unreadable card — list the sid anyway */ }
          listLines.push(`  ${c.sid}  ${c.file}${title ? `  — ${title}` : ""}`);
        }
        output(`Unclaimed sessions (${cards.length} card${cards.length === 1 ? "" : "s"}):`);
        output(core.fenceMemory(listLines.join("\n")));
        output(`\nClaim one:  ar claim <sid> --project <slug>\nUndo:       ar claim <sid> --undo`);
        break;
      }

      const claimSid = rest.find((a) => !a.startsWith("--"));
      if (!claimSid) {
        output("Usage: ar claim --list | ar claim <sid> --project <slug> | ar claim <sid> --undo");
        process.exit(1);
      }
      try {
        if (hasFlag("--undo", rest)) {
          const undone = core.undoClaimUnclaimedSession(claimSid);
          output(`Undid claim of ${claimSid}: ${undone.moved.length} file(s) restored to _unclaimed/${undone.sid}/${undone.skipped.length > 0 ? ` (${undone.skipped.length} skipped)` : ""}`);
        } else {
          if (!project) {
            output("ar claim: --project <slug> is required to claim a session (or use --undo / --list).");
            process.exit(1);
          }
          const claimed = core.claimUnclaimedSession(claimSid, project);
          output(`Claimed ${claimSid} into ${claimed.project}: ${claimed.moved.length} file(s) moved${claimed.skipped.length > 0 ? `, ${claimed.skipped.length} skipped (destination already existed)` : ""}`);
          output(`Reversible: ar claim ${claimSid} --undo  (manifest: _unclaimed/_claims.jsonl)`);
        }
      } catch (e) {
        output(`ar claim: ${e instanceof Error ? e.message : String(e)}`);
        process.exit(1);
      }
      break;
    }

    case "merge": {
      // Merge two journal files: append source into target, backup source
      const mergeTarget = rest[0];
      const mergeSource = rest[1];
      if (!mergeTarget || !mergeSource) {
        output("Usage: ar merge <target-file> <source-file>\nExample: ar merge 2026-04-18.md 2026-04-19.md");
        process.exit(1);
      }
      const mergeResult = await core.journalMerge({
        target_file: mergeTarget,
        source_file: mergeSource,
        project,
      });
      output(mergeResult.card);
      break;
    }

    case "stats": {
      // Diagnostic: show memory system health numbers
      // Root-fix (2026-08-12, followups wave): same bypass class as
      // logSyncError — `ar stats --root X` previously ignored --root entirely
      // and always read the REAL user's ~/.agent-recall, giving wrong counts.
      const statsRoot = core.getRoot();
      const statsProject = project ?? "auto";

      // Resolve project
      const resolvedProject = await core.resolveProject(statsProject);
      const projectDir = path.join(statsRoot, "projects", resolvedProject);

      let correctionCount = 0;
      let journalCount = 0;
      let insightCount = 0;
      let graphEdges = 0;
      let feedbackCount = 0;
      let roomCount = 0;
      let totalConfirmations = 0;

      // Count corrections
      const corrDir = path.join(projectDir, "corrections");
      if (fs.existsSync(corrDir)) {
        correctionCount = fs.readdirSync(corrDir).filter(f => f.endsWith(".json")).length;
      }

      // Count journal entries
      const jDir = path.join(projectDir, "journal");
      if (fs.existsSync(jDir)) {
        journalCount = fs.readdirSync(jDir).filter(f => f.endsWith(".md") && f !== "index.md").length;
      }

      // Count insights from awareness
      try {
        const awareness = core.readAwarenessState();
        if (awareness?.topInsights) {
          insightCount = awareness.topInsights.length;
          totalConfirmations = awareness.topInsights.reduce((sum: number, i: { confirmations?: number }) => sum + (i.confirmations ?? 1), 0);
        }
      } catch { /* non-blocking */ }

      // Count graph edges
      try {
        const graph = core.readGraph(resolvedProject);
        graphEdges = graph.edges?.length ?? 0;
      } catch { /* non-blocking */ }

      // Count feedback entries
      const feedbackFile = path.join(statsRoot, "feedback-log.json");
      if (fs.existsSync(feedbackFile)) {
        try {
          // A14: feedback-log.json is append-only NDJSON (legacy array still
          // parses) — count via the shared dual-format parser.
          feedbackCount = core.parseFeedbackLogText(fs.readFileSync(feedbackFile, "utf-8")).length;
        } catch { /* non-blocking */ }
      }

      // Count rooms
      try {
        const rooms = core.listRooms(resolvedProject);
        roomCount = rooms.length;
      } catch { /* non-blocking */ }

      // Heed KPI — evidence-tiered split (fix12 hygiene, 2026-09-12).
      // The single heed_rate = heeded/(heeded+recurred) number is bookkeeping,
      // not evidence: in the 2026-09-12 retrospective 75.8% of its numerator
      // was pre-C3 default-heeded absence-of-evidence credit, and its
      // denominator carried session_end self-report marker fan-out. So this
      // surface renders BOTH evidence tiers (ADJUDICATED / LOOSE, correction-
      // and event-level) via the canonical classification in
      // core/storage/heed-tiers.ts (shared with scripts/eval/heed-rate —
      // never fork). Best-effort: any failure degrades to no section.
      let heedSection = "";
      try {
        const eventsById = core.readOutcomeEventsByCorrection(resolvedProject);
        const allRecords = core.readCorrections(resolvedProject);
        const rows = allRecords.map((r) => ({
          id: r.id,
          project: resolvedProject,
          retracted: r.active === false,
          result: core.classifyCorrection(eventsById.get(r.id) ?? []),
        }));
        const agg = core.aggregateHeedTiers(rows);
        // C3 online heed channel liveness: "triggered" events are the
        // check/check-action consult trail that makes session-end heed
        // verdicts authoritative. 0 events = the channel is DORMANT (it has
        // never fired in this store) — annotate it so nobody reads the
        // resulting silence as perfect compliance. See the emission-site note
        // in core/tools-logic/check-action.ts and the fix11 heed-rate report
        // (owner decision #2: drive check-action usage, or accept the C3b
        // nightly dream audit as the sole adjudicated producer).
        let triggeredEver = 0;
        for (const evts of eventsById.values()) {
          for (const e of evts) if (e.kind === "triggered") triggeredEver++;
        }
        const pct = (r: number | null): string => (r === null ? "n/a" : `${(r * 100).toFixed(1)}%`);
        if (agg.surfaced > 0) {
          const a = agg.adjudicated;
          const l = agg.loose;
          const defFrac = agg.kpi_formula.heeded_default_fraction;
          const noAdj = agg.no_evidence.no_adjudicated_evidence;
          const noAdjShare = agg.no_evidence.share_without_adjudicated;
          heedSection = `

  Heed KPI (evidence-tiered — the single heeded/(heeded+recurred) number is bookkeeping, not evidence):
    ADJUDICATED (evidence-cited both directions: dream-audit / check-action)
      corrections  ${pct(a.corrections.rate)}  (${a.corrections.heeded} heeded / ${a.corrections.mixed} mixed / ${a.corrections.violated} violated · n=${a.corrections.denominator})
      events       ${pct(a.events.rate)}  (${a.events.heeded} heeded vs ${a.events.recurred} recurred)
    LOOSE (+ default-heeded absence-of-evidence credit, + self-report markers = legacy KPI formula)
      corrections  ${pct(l.corrections.rate)}  (${l.corrections.heeded} heeded / ${l.corrections.mixed} mixed / ${l.corrections.violated} violated · n=${l.corrections.denominator})
      events       ${pct(l.events.rate)}  (${l.events.heeded} vs ${l.events.recurred}${defFrac !== null ? ` · ${(defFrac * 100).toFixed(1)}% of heeded is pre-C3 default credit` : ""})
    Surfaced: ${agg.surfaced} correction(s) · ${noAdj}${noAdjShare !== null ? ` (${(noAdjShare * 100).toFixed(1)}%)` : ""} with no adjudicated evidence either way
    Online heed channel (check/check-action → "triggered"): ${triggeredEver === 0
      ? "DORMANT — 0 events ever recorded; adjudicated evidence comes only from the nightly dream audit (C3b).\n      Do not read the absence of recurrences as perfect compliance."
      : `${triggeredEver} event(s) recorded`}`;
        } else if (correctionCount > 0) {
          heedSection = `\n\n  Heed KPI: no surfaced corrections with outcome events yet — heed is unmeasured (not "perfect").`;
        }
      } catch { /* non-blocking */ }

      output(`AgentRecall Stats — ${resolvedProject}

  Corrections:    ${correctionCount}
  Feedback:       ${feedbackCount} signals
  Journal:        ${journalCount} entries
  Insights:       ${insightCount} (${totalConfirmations} total confirmations)
  Palace rooms:   ${roomCount}
  Graph edges:    ${graphEdges}${heedSection}
${correctionCount === 0 ? "\n  Warning: No corrections captured yet. Use the tool for a few sessions." : ""}${feedbackCount === 0 ? "\n  Warning: No feedback signals yet. The ambient hook will start collecting after recalls." : ""}${graphEdges < 3 ? "\n  Warning: Few graph connections. Palace rooms will connect as you write to them." : ""}`);
      break;
    }

    // -----------------------------------------------------------------------
    // ar sync-memory — generate Claude auto-memory file from AgentRecall data
    // -----------------------------------------------------------------------
    case "sync-memory": {
      const syncProject = project ?? "auto";
      const resolvedSync = await core.resolveProject(syncProject);

      // 1. Read P0 corrections
      let corrections: Array<{rule: string; date: string; severity: string}> = [];
      try {
        const allCorr = core.readP0Corrections(resolvedSync);
        corrections = allCorr.slice(0, 5).map(c => ({ rule: core.displayRule(c), date: c.date, severity: c.severity }));
      } catch { /* non-blocking */ }

      // 2. Read top awareness insights
      let insights: Array<{title: string; confirmed: number}> = [];
      try {
        const state = core.readAwarenessState();
        if (state?.topInsights) {
          insights = state.topInsights
            .sort((a: {confirmations?: number}, b: {confirmations?: number}) => (b.confirmations ?? 1) - (a.confirmations ?? 1))
            .slice(0, 8)
            .map((i: {title: string; confirmations?: number}) => ({ title: i.title.slice(0, 100), confirmed: i.confirmations ?? 1 }));
        }
      } catch { /* non-blocking */ }

      // 3. Read recent journal brief
      let recentBrief = "";
      try {
        const journalEntries = core.listJournalFiles(resolvedSync);
        if (journalEntries.length > 0) {
          const latest = core.readJournalFile(resolvedSync, journalEntries[0].date);
          if (latest) {
            // Extract ## Brief section
            const briefMatch = latest.match(/## Brief\n([\s\S]*?)(?=\n##|$)/);
            recentBrief = briefMatch ? briefMatch[1].trim().slice(0, 300) : latest.split("\n").slice(0, 3).join(" ").slice(0, 300);
          }
        }
      } catch { /* non-blocking */ }

      // 4. Read room summaries
      //
      // Identity-trust (P0 independent-review FIX 3, 2026-08-30,
      // wave/pipe-p0-trustclass): was a raw fs.readFileSync of each room's
      // README.md with ZERO rescue-tag check, found while extending the
      // completeness harness's auto-scanner to packages/cli/src (the same
      // vulnerability class as gap #3/#11 — a hijacked room README's
      // fabricated content, keyword-extracted here, would be written
      // VERBATIM into this project's own Claude auto-memory file
      // (ar_sync_<slug>.md/SYNC.md below) — an even higher-exposure
      // destination than handoff.md, since it lands directly in another
      // tool's own persistent memory store). Routed through
      // readTierCandidates (trust-tagged + safe-by-default) instead of a
      // raw readFileSync.
      let syncRooms: Array<{name: string; topKeywords: string[]}> = [];
      try {
        const roomList = core.listRooms(resolvedSync);
        for (const r of roomList.slice(0, 5)) {
          try {
            const readmeCandidate = core
              .readTierCandidates("palace-room", resolvedSync, { room: r.slug })
              .find((c) => c.file === "README.md");
            if (readmeCandidate) {
              const content = readmeCandidate.content.slice(0, 300);
              const kw = core.extractKeywords(content, 3);
              syncRooms.push({ name: r.name, topKeywords: kw });
            }
          } catch { /* non-blocking */ }
        }
      } catch { /* non-blocking */ }

      // 5. Build the markdown.
      // P1 fence (class-sweep — highest-severity finding): this command
      // WRITES retrieved memory content (correction rule text, insight
      // titles, journal brief excerpt, room keywords) directly into a file
      // under Claude Code's own auto-loaded `memory/` directory — not a
      // one-shot stdout print but a PERSISTED surface that every future
      // session in this host silently ingests into its system prompt. The
      // YAML frontmatter is a structural file-format header (parsed by the
      // host, not agent-facing prose) and is kept OUTSIDE the fence so
      // wrapping it cannot corrupt that parsing; the body (from the H1 title
      // down) is entirely memory-derived and fenced as one block below.
      const syncFrontmatter = [
        `---`,
        `name: AgentRecall sync — ${resolvedSync}`,
        `description: Auto-generated from AgentRecall. P0 corrections, top insights, recent context, palace rooms.`,
        `type: reference`,
        `---`,
        ``,
      ].join("\n");
      const syncLines: string[] = [
        `# AgentRecall Context — ${resolvedSync}`,
        `> Auto-synced. Do not edit manually. Regenerate with: \`ar sync-memory --project ${resolvedSync}\``,
        ``,
      ];

      if (corrections.length > 0) {
        syncLines.push(`## Corrections (always follow)`);
        for (const c of corrections) {
          syncLines.push(`- **[${c.severity.toUpperCase()}]** ${c.rule}`);
        }
        syncLines.push(``);
      }

      if (insights.length > 0) {
        syncLines.push(`## Insights (${insights.length} top, by confirmation)`);
        for (const i of insights) {
          syncLines.push(`- [${i.confirmed}x] ${i.title}`);
        }
        syncLines.push(``);
      }

      if (recentBrief) {
        syncLines.push(`## Recent`);
        syncLines.push(recentBrief);
        syncLines.push(``);
      }

      if (syncRooms.length > 0) {
        syncLines.push(`## Palace Rooms`);
        for (const r of syncRooms) {
          syncLines.push(`- **${r.name}**: ${r.topKeywords.join(", ")}`);
        }
        syncLines.push(``);
      }

      // Regression fix (P1 completeness pass, 2026-08-19): syncFrontmatter's
      // array ends in a single trailing "" element, which Array.join("\n")
      // resolves to exactly ONE trailing "\n" after the closing `---` (the
      // empty string contributes no newline of its OWN — join only inserts
      // separators BETWEEN elements). Before the fencing rework this was
      // invisible: `syncLines` used to start right after that "" element in
      // the SAME array, so the join naturally produced a blank line before
      // `# AgentRecall Context`. Splitting frontmatter into its own
      // `syncFrontmatter` string lost that second newline — the fenced body
      // now started immediately after `---` with no blank-line separator
      // (`---\n⟦agentrecall:memory⟧...` instead of `---\n\n⟦agentrecall:memory⟧...`).
      // Restore the blank line explicitly at the join point rather than
      // relying on array-trailing-empty-string arithmetic again.
      const syncContent = syncFrontmatter + "\n" + core.fenceMemory(syncLines.join("\n").trimEnd()) + "\n";

      // Write to Claude's memory directory
      const memDir = path.join(os.homedir(), ".claude", "projects", `-Users-${os.userInfo().username}`, "memory");
      // Root-fix (2026-08-12, followups wave): fallback path (below, when
      // memDir doesn't exist) is AR's OWN project data — same bypass class as
      // logSyncError. `memDir` above is intentionally left as os.homedir()
      // (Claude Code's own memory directory, a different tool's storage that
      // always lives in the real machine home regardless of AGENT_RECALL_ROOT).
      const arRoot = core.getRoot();
      if (fs.existsSync(memDir)) {
        const syncPath = path.join(memDir, `ar_sync_${resolvedSync.toLowerCase()}.md`);
        fs.writeFileSync(syncPath, syncContent, "utf-8");
        output(`Synced to ${syncPath} (${syncContent.split("\n").length} lines)`);
      } else {
        // Fallback: write to AR directory
        // fix5 (2026-09-11): routed through projectSubPath — the raw
        // "projects" literal join here was the one dir-CREATING bypass of
        // the sanctioned builder in this package: it skipped BOTH the
        // case-fold EXISTING-DIR reuse rule (could mint a case-variant twin)
        // AND the staging-sentinel routing (a sentinel-resolved session
        // would have minted a junk dir under projects/).
        const projectSyncDir = core.projectSubPath(resolvedSync);
        core.ensureDir(projectSyncDir);
        const syncPath = path.join(projectSyncDir, "SYNC.md");
        fs.writeFileSync(syncPath, syncContent, "utf-8");
        output(`Synced to ${syncPath} (${syncContent.split("\n").length} lines)`);
      }
      break;
    }

    // -----------------------------------------------------------------------
    // ar rooms — show palace rooms with entry counts and topic keywords
    // -----------------------------------------------------------------------
    case "rooms": {
      const roomProject = project ?? "auto";
      const resolvedRoom = await core.resolveProject(roomProject);
      const roomList = core.listRooms(resolvedRoom);
      const pd = core.palaceDir(resolvedRoom);

      // P1 fence (completeness-pass MEDIUM re-triage, 2026-08-19): each
      // room's `description` is free text set at room-creation time
      // (possibly by an earlier session) — the same risk class as any
      // other retrieved prose field, previously deferred as "lower
      // priority than prose-block surfaces". Build the whole room list as
      // ONE block and fence it once (O(1) per block, matching every other
      // multi-item renderer in this file) rather than per-line; the
      // header (project slug only, not retrieved content) stays outside.
      const roomLines: string[] = [];
      for (const r of roomList) {
        const roomPath = path.join(pd, "rooms", r.slug);
        let entryCount = 0;
        if (fs.existsSync(roomPath)) {
          const topicFiles = fs.readdirSync(roomPath).filter(f => f.endsWith(".md") && f !== "README.md");
          entryCount = topicFiles.length;
          // Count entries inside README.md
          const readmePath = path.join(roomPath, "README.md");
          if (fs.existsSync(readmePath)) {
            const readmeContent = fs.readFileSync(readmePath, "utf-8");
            const entryMatches = readmeContent.match(/^### /gm);
            entryCount += entryMatches ? entryMatches.length : 0;
          }
        }
        roomLines.push(`  ${r.name} (${entryCount} entries, salience ${r.salience.toFixed(2)})`);
        if (r.description) roomLines.push(`    ${r.description}`);
      }
      output(`Palace rooms — ${resolvedRoom}\n`);
      output(roomLines.length > 0 ? core.fenceMemory(roomLines.join("\n")) : "  (no rooms)");
      break;
    }

    // -----------------------------------------------------------------------
    // ar bootstrap — scan machine for projects and import into AgentRecall
    // -----------------------------------------------------------------------
    case "bootstrap": {
      const dryRun = hasFlag("--dry-run", rest);
      const doImport = hasFlag("--import", rest);
      // --project is consumed globally (line 17-21) before rest is built,
      // so fall back to globalProject which holds the spliced value.
      const targetProject = getFlag("--project", rest) ?? globalProject;

      const sourceDirs = getFlag("--source", rest)?.split(",");
      const scan = await core.bootstrapScan(sourceDirs ? { source_dirs: sourceDirs } : undefined);

      const today = new Date().toISOString().slice(0, 10);
      const LINE = "─".repeat(62);

      if (doImport) {
        // ── ar bootstrap --import [--project <slug>] ──────────────────────
        if (targetProject && !scan.projects.some((p) => p.slug === targetProject)) {
          const available = scan.projects.filter((p) => !p.already_in_ar).map((p) => p.slug).slice(0, 10);
          output(`  Error: no project matching slug '${targetProject}' found in scan results.`);
          output(`  Available: ${available.join(", ") || "(none)"}`);
          break;
        }
        const importSelection = targetProject
          ? { project_slugs: [targetProject] }
          : undefined;
        const result = await core.bootstrapImport(scan, importSelection);

        output(`${LINE}`);
        output(`  AgentRecall  Bootstrap Import        ${today}`);
        output(`${LINE}`);
        output(``);
        output(`  Imported:`);
        output(`    ${String(result.projects_created).padStart(4)} projects created`);
        output(`    ${String(result.items_imported).padStart(4)} items imported`);
        output(`    ${String(result.items_skipped).padStart(4)} items skipped`);
        output(`    ${String(result.errors.length).padStart(4)} errors`);
        if (result.errors.length > 0) {
          output(``);
          output(`  Errors:`);
          for (const e of result.errors.slice(0, 5)) {
            output(`    ${e.project}/${e.item}: ${e.error.slice(0, 80)}`);
          }
        }
        output(``);
        const board = await core.projectBoard();
        const boardWidth = process.stdout.columns
          ? Math.min(110, Math.max(80, process.stdout.columns))
          : 100;
        output(core.renderBoard(board, { boardWidth }));
        output(`${LINE}`);
      } else if (dryRun) {
        // ── ar bootstrap --dry-run ────────────────────────────────────────
        let newProjects = scan.projects.filter((p) => !p.already_in_ar);
        if (targetProject) newProjects = newProjects.filter((p) => p.slug === targetProject);
        const totalItems = newProjects.reduce((acc, p) => acc + p.importable_items.length, 0);

        output(`${LINE}`);
        output(`  AgentRecall  Bootstrap Dry Run       ${today}`);
        output(`${LINE}`);
        output(``);
        output(`  Would import ${newProjects.length} new projects, ${totalItems} items:`);
        output(``);

        for (const proj of newProjects.slice(0, 15)) {
          const lang = proj.language ?? "unknown";
          const activity = proj.last_activity?.slice(0, 10) ?? "unknown";
          const itemSummary = proj.importable_items
            .map((i) => `${i.type}(${(i.size_bytes / 1024).toFixed(0)}KB)`)
            .join(", ");
          output(`    ${proj.slug.padEnd(30)} ${lang.padEnd(14)} ${activity}`);
          output(`       Items: ${itemSummary}`);
        }
        if (newProjects.length > 15) {
          output(`    ... and ${newProjects.length - 15} more`);
        }

        output(``);
        output(`  Total: ${totalItems} items across ${newProjects.length} projects`);
        output(`  To import: ar bootstrap --import`);
        output(`${LINE}`);
      } else {
        // ── ar bootstrap (default scan card) ─────────────────────────────
        const { stats, projects, global_items } = scan;
        const newProjects = projects.filter((p) => !p.already_in_ar);
        const alreadyIn = stats.total_already_in_ar;

        // Summarize source counts
        let gitCount = 0;
        let memFileCount = 0;
        let claudemdCount = 0;
        const scanDirsFound = new Set<string>();

        for (const p of projects) {
          for (const s of p.sources) {
            if (s.type === "git") {
              gitCount++;
              // Extract parent scan dir
              const parts = p.path.split(path.sep);
              const homeDir = os.homedir().split(path.sep).length;
              const topDir = parts.slice(0, homeDir + 2).join(path.sep);
              scanDirsFound.add(topDir);
            }
            if (s.type === "claude-memory") {
              const match = s.detail.match(/(\d+)/);
              if (match) memFileCount += parseInt(match[1]);
            }
          }
          for (const item of p.importable_items) {
            if (item.id === "claudemd") claudemdCount++;
          }
        }
        const globalMemFiles = global_items.length;

        output(`${LINE}`);
        output(`  AgentRecall  Bootstrap Scan          ${today}`);
        output(`${LINE}`);
        output(``);
        output(`  Found on your machine:`);
        output(`    ${String(gitCount).padStart(4)} git repos`);
        output(`    ${String(memFileCount + globalMemFiles).padStart(4)} Claude memory files (~/.claude/projects/)`);
        output(`    ${String(claudemdCount).padStart(4)} CLAUDE.md files`);
        output(``);
        output(`  Projects:`);
        output(`    ${String(newProjects.length).padStart(4)} new (not yet in AgentRecall)`);
        output(`    ${String(alreadyIn).padStart(4)} already imported`);
        output(``);
        output(`  Scan time: ${stats.scan_duration_ms}ms`);
        output(``);
        output(`  To import:  ar bootstrap --import`);
        output(`  To preview: ar bootstrap --dry-run`);
        output(`${LINE}`);
        output(``);

        if (newProjects.length > 0) {
          output(`  New projects found:`);
          const top10 = newProjects
            .sort((a, b) => {
              // Sort by last_activity desc, then by slug
              const aDate = a.last_activity ?? "0000";
              const bDate = b.last_activity ?? "0000";
              return bDate.localeCompare(aDate);
            })
            .slice(0, 10);

          for (let i = 0; i < top10.length; i++) {
            const p = top10[i];
            const num = String(i + 1).padStart(2);
            const slug = p.slug.padEnd(26);
            const lang = (p.language ?? "unknown").padEnd(14);
            const activity = p.last_activity?.slice(0, 10) ?? "unknown   ";
            const sourceTypes = [...new Set(p.sources.map((s) => s.type))].join("+");
            output(`  ${num}  ${slug} ${lang} ${activity}   ${sourceTypes}`);
          }

          if (newProjects.length > 10) {
            output(`       ... and ${newProjects.length - 10} more`);
          }
        } else {
          output(`  All discovered projects are already in AgentRecall.`);
        }
      }
      break;
    }

    case "setup": {
      if (rest[0] === "supabase") {
        if (rest.includes("--backfill")) {
          const { backfill } = await import("agent-recall-core");
          // Root-fix (2026-08-12, followups wave): was os.homedir() literal —
          // same bypass class as logSyncError, and a real user-facing bug:
          // `ar setup supabase --backfill --root X` silently backfilled the
          // REAL user's store instead of X. Also duplicated (with a stale
          // literal) what core.readSupabaseConfig() already resolves via
          // getRoot() — see packages/core/src/supabase/config.ts.
          const arStoreRoot = core.getRoot();
          const projectsDir = path.join(arStoreRoot, "projects");

          if (!fs.existsSync(projectsDir)) {
            output("No projects found at ~/.agent-recall/projects/");
            break;
          }

          const configPath = path.join(arStoreRoot, "config.json");
          if (!fs.existsSync(configPath)) {
            output("Supabase not configured — run 'ar setup supabase' first.");
            break;
          }

          const slugs = fs.readdirSync(projectsDir).filter((s) =>
            fs.statSync(path.join(projectsDir, s)).isDirectory()
          );

          let totalSynced = 0, totalSkipped = 0, totalFailed = 0;

          for (const slug of slugs) {
            // Identity-trust (P0 trust-class closure, 2026-08-30,
            // wave/pipe-p0-trustclass): was a raw fs.readdirSync+readFileSync
            // scan of BOTH the journal and palace/rooms directories with ZERO
            // rescue-tag check — the SAME vulnerability class as gap #5
            // (session-start.ts's autoBackfill), a second independent call
            // site found while auditing that gap. core.gatherProjectBackfillFiles
            // sources the same two directories exclusively via
            // readTierCandidates (trust-tagged + safe-by-default).
            const files = core.gatherProjectBackfillFiles(slug);

            if (files.length === 0) continue;

            output(`Backfilling ${slug} (${files.length} files)...`);
            const result = await backfill(slug, files);
            totalSynced += result.synced;
            totalSkipped += result.skipped;
            totalFailed += result.failed;
            output(`  synced: ${result.synced}, skipped: ${result.skipped}, failed: ${result.failed}`);
          }

          // Global awareness file — synced once after all slugs, keyed as "global"
          const awarenessPath = path.join(arStoreRoot, "awareness.md");
          if (fs.existsSync(awarenessPath)) {
            try {
              const awarenessFiles: Array<{ path: string; content: string; store: "journal" | "palace" | "awareness" | "digest"; room?: string }> = [];
              awarenessFiles.push({ path: awarenessPath, content: fs.readFileSync(awarenessPath, "utf-8"), store: "awareness" });
              output(`Backfilling global awareness (1 file)...`);
              const result = await backfill("global", awarenessFiles);
              totalSynced += result.synced;
              totalSkipped += result.skipped;
              totalFailed += result.failed;
              output(`  synced: ${result.synced}, skipped: ${result.skipped}, failed: ${result.failed}`);
            } catch {
              totalFailed++;
            }
          }

          output(`\nBackfill complete — synced: ${totalSynced}, skipped: ${totalSkipped}, failed: ${totalFailed}`);
          // P0 independent-review FIX 5 (2026-08-30): `failed` above counts
          // Supabase-side sync errors only (backfill()'s own try/catch,
          // per file). `core.gatherProjectBackfillFiles`'s underlying
          // reader (retrieval/candidates.ts's `safeReadFile`) silently
          // SKIPS a local file it cannot read (permission error, race with
          // a concurrent delete, etc.) rather than throwing or signaling —
          // that file never even reaches `files`, so its absence is not
          // reflected in ANY of the three counters above. Documented here
          // rather than plumbing a new failure-count field through the
          // shared, widely-consumed candidate reader for this one caller.
          output(`  (note: "failed" counts Supabase-side sync errors only — a local file this machine could not read is silently skipped upstream and is not counted here)`);
          break;
        }

        const readline = await import("node:readline");
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const ask = (q: string): Promise<string> => new Promise((resolve) => rl.question(q, resolve));

        output("AgentRecall Supabase Setup\n");

        const url = await ask("Supabase URL (https://xxx.supabase.co): ");
        const key = await ask("Supabase anon key: ");
        const embeddingProvider = (await ask("Embedding provider (openai/voyage) [openai]: ")).trim() || "openai";
        const embeddingKey = await ask(`${embeddingProvider === "voyage" ? "Voyage" : "OpenAI"} API key: `);

        rl.close();

        const { writeSupabaseConfig } = await import("agent-recall-core");
        writeSupabaseConfig({
          supabase_url: url.trim(),
          supabase_anon_key: key.trim(),
          embedding_provider: embeddingProvider as "openai" | "voyage",
          embedding_api_key: embeddingKey.trim(),
          sync_enabled: true,
          // Privacy boundary (Decision #6): personal data stays local by default.
          sync_personal: false,
          // Second opt-in for corrections (PERSONAL_PATH_MARKER). Both sync_personal
          // AND sync_corrections must be true before corrections leave the machine.
          sync_corrections: false,
        });

        output("\nConfig saved to ~/.agent-recall/config.json");
        output("Run migration.sql in your Supabase SQL editor to create tables.");
        output("Backfill will start automatically on next session_start.\n");
      } else {
        process.stderr.write(`Unknown setup subcommand: ${rest[0] ?? "(none)"}\nUsage: ar setup supabase [--backfill]\n`);
        process.exit(1);
      }
      break;
    }

    // -----------------------------------------------------------------------
    // ar outcomes — dream-audit verdict surface (C3b)
    // -----------------------------------------------------------------------
    case "outcomes": {
      const sub = rest[0];
      const outRest = rest.slice(1);

      if (sub === "--help" || sub === "-h" || !sub) {
        output(`ar outcomes — dream-audit verdict surface (C3b) + ledger rebuild (TOW2-321 follow-up)

SUBCOMMANDS:
  ar outcomes audit-candidates [--project <slug>] [--date YYYY-MM-DD]
      List corrections retrieved on <date> (default: yesterday) whose verdict is
      still unknown (no heeded/recurred/not_triggered recorded). Output is JSON.
      Fields: id, rule, severity, tags, retrieved_date, journal_file_paths

  ar outcomes record --project <slug> --id <correction-id> \\
      --kind not_triggered|recurred|heeded --evidence "<text>" [--audit-date YYYY-MM-DD]
      Record a dream-audit verdict for one correction. Rules:
        - evidence string is REQUIRED and prefixed "dream-audit:" automatically.
        - not_triggered is ONLY accepted from this path (enforced here).
        - --audit-date sets the outcome timestamp (default: yesterday). Pass the
          same date used in audit-candidates so dedup works correctly.
        - 1/day dedup: if a covered verdict already exists for this id×audit-date, skipped.
      Output: { success, correction_id, project, kind, evidence, at, audit_date, skipped_reason? }

  ar outcomes rebuild --project <slug> [--apply] [--json]
      Recompute every correction's outcome counters (retrieved/heeded/recurrence/
      predicted/predict_hits + precision/predict_precision/proof_confidence) from
      a full replay of the lossless _outcomes.jsonl ledger. Repairs records whose
      materialized counters were corrupted by the pre-05b3699 unlocked
      read-modify-write in recordOutcome (or diverged for any other reason).
        - DRY-RUN by default: computes and reports the full before/after plan,
          writes nothing. Pass --apply to actually rewrite the divergent records.
        - Malformed ledger lines are quarantined (reported, never crash the run).
        - Idempotent: re-running --apply on an already-rebuilt store is a no-op.

  ar outcomes audit --date YYYY-MM-DD [--project <slug>] [--claude-dir <path>] [--dry-run]
  ar outcomes audit --backfill --since YYYY-MM-DD [--until YYYY-MM-DD] [--project <slug>] [--claude-dir <path>] [--dry-run]
      Evolution p1a — transcript-grounded verdicts. For each audit day: reads
      corrections/_outcomes.jsonl for corrections INJECTED that day (kind=retrieved),
      scans the Claude Code transcript directory (default: same dir ar's own session-card
      reader uses), maps each transcript to a project via the claim-not-generate namer,
      and adjudicates each injected correction with a deterministic lexical ladder:
        RECURRED  — a sentence carries a genuine recurrence marker AND a rule content-word.
        CITED     — the correction id appears anywhere, or ≥2 unique ≥4-char rule content
                    words (ALL of them if the rule has fewer than 2) appear in ASSISTANT text.
        IGNORED   — neither.
      Adjudication independence: the TRANSCRIPT is the only evidence — the agent's own
      session summary is never consulted. "recurred" reuses the shared kind (mutates
      recurrence_count); "cited"/"ignored" are ledger-only (no counter mutation), gated to
      evidence prefixed "transcript-audit:". Idempotent: re-running the same day against
      the same transcript set writes zero new events. --dry-run adjudicates without writing.
      Output: per-day table (projects, injected, cited/ignored/recurred, dedup-skipped,
      transcripts scanned, days with zero matching transcripts).

agent_instruction: use "audit-candidates" to list unknown-verdict corrections for a date,
  then "record" to write a verdict. Always pass --audit-date matching the retrieved_date
  from audit-candidates output. Quote session evidence in --evidence. Never default to heeded.
  Use "rebuild" (dry-run first, then --apply) after \`ar doctor\` flags outcomes_ledger_divergence.
  Use "audit" (--dry-run first) to backfill recurred/cited/ignored verdicts straight from
  transcripts when check-action's online "triggered" channel is dormant.`);
        break;
      }

      if (sub === "rebuild") {
        const rebuildProject = getFlag("--project", outRest) ?? project;
        if (!rebuildProject) {
          process.stderr.write(
            `Error: --project is required for outcomes rebuild\n` +
            `Usage: ar outcomes rebuild --project <slug> [--apply] [--json]\n` +
            `agent_instruction: provide --project <slug> to scope the rebuild\n`
          );
          process.exitCode = 1;
          break;
        }

        const apply = hasFlag("--apply", outRest);
        try {
          const slug = await core.resolveProject(rebuildProject);
          const result = await core.runOutcomesRebuild(slug, { apply });

          if (hasFlag("--json", outRest)) {
            output(result);
          } else {
            const verb = result.apply ? "rebuilt" : "would rebuild (dry-run)";
            const lines: string[] = [
              `outcomes ${verb}: ${result.summary.changed}/${result.summary.totalCorrections} correction(s) changed` +
                (result.summary.malformed > 0
                  ? `, ${result.summary.malformed} malformed ledger row(s) quarantined`
                  : ""),
            ];
            for (const c of result.corrections.filter((c) => c.changed).slice(0, 20)) {
              lines.push(`  ${c.id}:`);
              lines.push(`    before: ${JSON.stringify(c.before)}`);
              lines.push(`    after:  ${JSON.stringify(c.after)}`);
            }
            if (result.malformedRows.length > 0) {
              lines.push(
                `  ⚠ malformed ledger row(s): ${result.malformedRows.slice(0, 5).map((m) => `line ${m.line} (${m.error})`).join("; ")}`,
              );
            }
            if (!apply) lines.push("  (dry-run — pass --apply to write these changes)");
            output(lines.join("\n"));
          }
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          process.stderr.write(
            `Error rebuilding outcomes: ${msg}\n` +
            `agent_instruction: check that --project is a valid resolvable project slug\n`
          );
          process.exitCode = 1;
        }
        break;
      }

      if (sub === "audit-candidates") {
        const auditProject = getFlag("--project", outRest) ?? project;
        const auditDate = getFlag("--date", outRest);

        if (!auditProject) {
          process.stderr.write(
            `Error: --project is required for outcomes audit-candidates\n` +
            `Usage: ar outcomes audit-candidates --project <slug> [--date YYYY-MM-DD]\n` +
            `agent_instruction: provide --project <slug> to scope the audit\n`
          );
          process.exitCode = 1;
          break;
        }
        if (auditDate && !/^\d{4}-\d{2}-\d{2}$/.test(auditDate)) {
          process.stderr.write(
            `Error: --date must be YYYY-MM-DD, got: "${auditDate}"\n` +
            `agent_instruction: use ISO date format YYYY-MM-DD (e.g. 2026-07-02)\n`
          );
          process.exitCode = 1;
          break;
        }

        try {
          const slug = await core.resolveProject(auditProject);
          const candidates = core.listUnknownVerdicts(slug, auditDate);
          // P1 fence (class-sweep): each candidate carries the original
          // correction `rule` text (per this command's own --help: "Fields:
          // id, rule, severity, tags, retrieved_date, journal_file_paths").
          outputFenced(candidates);
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          process.stderr.write(
            `Error listing audit candidates: ${msg}\n` +
            `agent_instruction: check that project slug is valid and has a corrections store\n`
          );
          process.exitCode = 1;
        }
        break;
      }

      if (sub === "record") {
        const recProject = getFlag("--project", outRest) ?? project;
        const recId = getFlag("--id", outRest);
        const recKindRaw = getFlag("--kind", outRest);
        const recEvidence = getFlag("--evidence", outRest);
        // --audit-date: the date being audited (YYYY-MM-DD). The outcome's `at` timestamp
        // is set to noon UTC on this date so that listUnknownVerdicts finds it as covered
        // when re-queried for that date. Defaults to yesterday (the dream audits yesterday's sessions).
        const auditDateRaw = getFlag("--audit-date", outRest);

        // Validate required args
        const missingArgs: string[] = [];
        if (!recProject) missingArgs.push("--project");
        if (!recId) missingArgs.push("--id");
        if (!recKindRaw) missingArgs.push("--kind");
        if (!recEvidence) missingArgs.push("--evidence");
        if (missingArgs.length > 0) {
          process.stderr.write(
            `Error: missing required flags: ${missingArgs.join(", ")}\n` +
            `Usage: ar outcomes record --project <slug> --id <correction-id> --kind not_triggered|recurred|heeded --evidence "<text>" [--audit-date YYYY-MM-DD]\n` +
            `agent_instruction: provide all required flags; --evidence must contain the actual evidence text\n`
          );
          process.exitCode = 1;
          break;
        }

        // Validate --audit-date if supplied
        if (auditDateRaw && !/^\d{4}-\d{2}-\d{2}$/.test(auditDateRaw)) {
          process.stderr.write(
            `Error: --audit-date must be YYYY-MM-DD, got: "${auditDateRaw}"\n` +
            `agent_instruction: use ISO date YYYY-MM-DD for --audit-date (e.g. yesterday's date)\n`
          );
          process.exitCode = 1;
          break;
        }

        // Validate kind — only these three are accepted from this path
        const ALLOWED_KINDS = ["not_triggered", "recurred", "heeded"] as const;
        type AllowedKind = typeof ALLOWED_KINDS[number];
        if (!ALLOWED_KINDS.includes(recKindRaw as AllowedKind)) {
          process.stderr.write(
            `Error: --kind must be one of: not_triggered, recurred, heeded (got: "${recKindRaw}")\n` +
            `agent_instruction: use exactly one of: not_triggered (correction never triggered), ` +
            `recurred (agent violated it), heeded (agent followed it with check-action evidence)\n`
          );
          process.exitCode = 1;
          break;
        }
        const recKind = recKindRaw as AllowedKind;

        // Enforce: not_triggered is ONLY produced from this dream-audit path.
        // The evidence prefix "dream-audit:" is the MANDATORY marker. Any not_triggered
        // without this prefix would indicate an unauthorized producer; we enforce it here.
        if (!recEvidence || recEvidence.trim().length < 4) {
          process.stderr.write(
            `Error: --evidence must be non-empty (min 4 chars); quote the actual session evidence\n` +
            `agent_instruction: evidence must describe what you observed in the journal — ` +
            `quote the session text or describe the absence of the trigger topic explicitly\n`
          );
          process.exitCode = 1;
          break;
        }

        // Prefix is mandatory and identifies dream-audit as the producer.
        // Strip any user-supplied leading "dream-audit:" (case-insensitive,
        // repeated) BEFORE prepending — a spoofed/echoed prefix must not
        // double-stack ("dream-audit:dream-audit:…") or inflate ledger counts.
        let bareEvidence = recEvidence!.trim();
        while (/^dream-audit:/i.test(bareEvidence)) {
          bareEvidence = bareEvidence.replace(/^dream-audit:/i, "").trim();
        }
        if (bareEvidence.length < 4) {
          process.stderr.write(
            `Error: --evidence must contain ≥4 chars of actual evidence after removing any "dream-audit:" prefix\n` +
            `agent_instruction: pass the evidence text WITHOUT the prefix — the CLI adds it\n`
          );
          process.exitCode = 1;
          break;
        }
        const evidenceWithPrefix = `dream-audit:${bareEvidence}`;

        try {
          const slug = await core.resolveProject(recProject!);

          // Resolve the audit date: explicit --audit-date, or yesterday (default for nightly dream).
          // The outcome's `at` is timestamped to noon UTC on the audit date so that
          // listUnknownVerdicts (which buckets by local-TZ day) classifies this event
          // as occurring on the same day the correction was retrieved. This is what lets
          // the audit-candidates re-query show the correction as covered after record runs.
          const auditDay = auditDateRaw
            ? auditDateRaw
            : new Date(Date.now() - 86400000).toLocaleDateString("sv");
          // noon UTC on the audit day (date-TZ agnostic — "sv" locale gives YYYY-MM-DD already)
          const atForAuditDay = `${auditDay}T12:00:00.000Z`;

          // 1/day dedup: check if a covered verdict already exists for this id on the audit date.
          const auditDayOutcomes = core.readOutcomesOnDate(slug, auditDay);
          const existingKinds = auditDayOutcomes.get(recId!);
          const COVERED = new Set(["heeded", "recurred", "not_triggered"]);
          if (existingKinds && [...existingKinds].some((k) => COVERED.has(k))) {
            const existing = [...existingKinds].filter((k) => COVERED.has(k));
            output({
              success: false,
              skipped_reason: "1/day dedup: a covered verdict already exists for this correction on the audit date",
              correction_id: recId,
              project: slug,
              existing_verdicts: existing,
              audit_date: auditDay,
            });
            break;
          }

          await core.recordOutcome({
            correction_id: recId!,
            project: slug,
            kind: recKind,
            at: atForAuditDay,
            evidence: evidenceWithPrefix,
          });

          output({
            success: true,
            correction_id: recId,
            project: slug,
            kind: recKind,
            evidence: evidenceWithPrefix,
            at: atForAuditDay,
            audit_date: auditDay,
          });
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          process.stderr.write(
            `Error recording outcome: ${msg}\n` +
            `agent_instruction: check correction-id exists in the project and slug is valid\n`
          );
          process.exitCode = 1;
        }
        break;
      }

      if (sub === "audit") {
        const auditDateFlag = getFlag("--date", outRest);
        const backfill = hasFlag("--backfill", outRest);
        const sinceFlag = getFlag("--since", outRest);
        const untilFlag = getFlag("--until", outRest);
        const auditProjectFlag = getFlag("--project", outRest);
        const claudeDirFlag = getFlag("--claude-dir", outRest);
        const dryRun = hasFlag("--dry-run", outRest);
        const asJson = hasFlag("--json", outRest);

        const usage =
          `Usage: ar outcomes audit --date YYYY-MM-DD [--project <slug>] [--claude-dir <path>] [--dry-run]\n` +
          `   or: ar outcomes audit --backfill --since YYYY-MM-DD [--until YYYY-MM-DD] [--project <slug>] [--claude-dir <path>] [--dry-run]\n`;

        // Class-not-instance validation: every flag combination this verb
        // accepts is enumerated below — no silent param discard (an --until
        // without --backfill, or a --date alongside --backfill, is a caller
        // mistake that must be REJECTED, never quietly ignored).
        const missingArgs: string[] = [];
        if (!auditDateFlag && !backfill) missingArgs.push("--date (or --backfill --since <date>)");
        if (backfill && !sinceFlag) missingArgs.push("--since <date> (required with --backfill)");
        if (missingArgs.length > 0) {
          process.stderr.write(
            `Error: missing required flags: ${missingArgs.join(", ")}\n${usage}` +
            `agent_instruction: pass either --date for a single day, or --backfill --since <date> [--until <date>] for a range\n`
          );
          process.exitCode = 1;
          break;
        }
        if (auditDateFlag && backfill) {
          process.stderr.write(
            `Error: --date and --backfill are mutually exclusive\n${usage}` +
            `agent_instruction: use --date for a single day OR --backfill --since <date> for a range, not both\n`
          );
          process.exitCode = 1;
          break;
        }
        if (untilFlag && !backfill) {
          process.stderr.write(
            `Error: --until requires --backfill --since <date>\n${usage}` +
            `agent_instruction: --until only applies to a --backfill range; drop it for a single --date audit\n`
          );
          process.exitCode = 1;
          break;
        }
        const dateFields: Array<[string, string | undefined]> = [
          ["--date", auditDateFlag],
          ["--since", sinceFlag],
          ["--until", untilFlag],
        ];
        for (const [flagName, val] of dateFields) {
          if (val && !/^\d{4}-\d{2}-\d{2}$/.test(val)) {
            process.stderr.write(
              `Error: ${flagName} must be YYYY-MM-DD, got: "${val}"\n` +
              `agent_instruction: use ISO date format YYYY-MM-DD\n`
            );
            process.exitCode = 1;
            break;
          }
        }
        if (process.exitCode) break;

        try {
          const result = await core.runTranscriptAudit({
            date: auditDateFlag ?? undefined,
            since: sinceFlag ?? undefined,
            until: untilFlag ?? undefined,
            project: auditProjectFlag ?? undefined,
            claudeDir: claudeDirFlag ?? undefined,
            dryRun,
          });

          if (asJson) {
            output(result);
          } else {
            const lines: string[] = [
              `ar outcomes audit — claude-dir: ${result.claude_dir}${result.dry_run ? " (DRY-RUN — nothing written)" : ""}`,
              "",
              "date        projects  injected  cited  ignored  recurred  dedup  transcripts  no-transcript-projects",
            ];
            for (const d of result.days) {
              lines.push(
                `${d.date}  ${String(d.projects.length).padStart(8)}  ${String(d.injected).padStart(8)}  ` +
                `${String(d.cited).padStart(5)}  ${String(d.ignored).padStart(7)}  ${String(d.recurred).padStart(8)}  ` +
                `${String(d.dedup_skipped).padStart(5)}  ${String(d.transcripts_scanned).padStart(11)}  ` +
                `${d.projects_without_transcripts.join(",") || "-"}`,
              );
            }
            if (result.transcripts_not_found_days.length > 0) {
              lines.push("", `transcripts-not-found days: ${result.transcripts_not_found_days.join(", ")}`);
            }
            const anyAmbiguous = result.days.flatMap((d) => d.transcripts_ambiguous);
            if (anyAmbiguous.length > 0) {
              lines.push(
                "",
                `⚠ ambiguous transcripts (no per-line timestamps AND mtime unusable — never guessed, excluded from every day): ${[...new Set(anyAmbiguous)].join(", ")}`,
              );
            }
            outputFenced(lines.join("\n"));
          }
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          process.stderr.write(
            `Error running transcript audit: ${msg}\n` +
            `agent_instruction: verify --date/--since are valid dates and --claude-dir (if passed) exists\n`
          );
          process.exitCode = 1;
        }
        break;
      }

      // Unknown subcommand
      process.stderr.write(
        `Unknown outcomes subcommand: ${sub}\n` +
        `Usage: ar outcomes audit-candidates|record|rebuild|audit [...]\n` +
        `Run: ar outcomes --help\n` +
        `agent_instruction: use "audit-candidates" to list unknowns, "record" to write a verdict, "rebuild" to recompute counters from the ledger, "audit" for transcript-grounded verdicts\n`
      );
      process.exitCode = 1;
      break;
    }

    // -----------------------------------------------------------------------
    // ar assoc — Phase 2 S_ji association-strength graph (evolution p2)
    // -----------------------------------------------------------------------
    case "assoc": {
      const sub = rest[0];
      const assocRest = rest.slice(1);

      if (sub === "--help" || sub === "-h" || !sub) {
        output(`ar assoc — Phase 2 S_ji association-strength graph (evolution p2)

The activation model Phase 3 will build (A_i = B_i + Σ W_j·S_ji) reads THIS
graph. Strictly downstream of Phase 1a's transcript-audit "cited" events —
this command never re-walks transcripts and never writes anywhere except
<store>/association/.

SUBCOMMANDS:
  ar assoc rebuild [--store <path>] [--out <path>] [--dry-run] [--json]
      Full deterministic rebuild: reads every project's
      corrections/_outcomes.jsonl for kind="cited" events, groups them into
      co-activation sessions (session_id > single-transcript evidence tag >
      (project, day) fallback — always project-scoped, so two corrections in
      different projects can never share an edge even under the same
      session_id), and derives an undirected edge between every pair of
      DISTINCT correction nodes ("corr:<project>/<correction_id>") observed
      together. Edge weight = number of DISTINCT co-activation groups the
      pair co-occurred in (never raw event count). Writes
      <store>/association/edges.json (default --store: the same root
      AGENT_RECALL_ROOT/--root/setRoot() resolves) unless --dry-run.
      Byte-identical across reruns over an unchanged ledger. Corrupt ledger
      lines are skipped and counted, never crash the rebuild.
  ar assoc stats [--store <path>] [--json]
      Reads edges.json and reports node/edge counts, a weight histogram, the
      degree distribution (min/median/p90/max), and the top-10 heaviest
      edges with human-readable labels (best-effort — falls back to the raw
      node id when the correction record is gone). Renders exactly
      "DEGENERATE: <reason>" when the graph has fewer than 5 edges or every
      edge shares the same weight — this is the Phase-2 exit-condition probe.
  ar assoc --help
      Show this help.

agent_instruction: run "rebuild" after \`ar outcomes audit\` has produced
  "cited" events, then "stats" to sanity-check the graph before Phase 3
  wires it into the activation model. A DEGENERATE result means don't trust
  the weights yet — collect more transcript-audit history first.`);
        break;
      }

      if (sub === "rebuild") {
        const storeFlag = getFlag("--store", assocRest);
        const outFlag = getFlag("--out", assocRest);
        const dryRun = hasFlag("--dry-run", assocRest);
        const asJson = hasFlag("--json", assocRest);

        try {
          const result = await core.runAssocRebuild({
            storeRoot: storeFlag ?? undefined,
            outPath: outFlag ?? undefined,
            dryRun,
          });

          if (asJson) {
            output(result);
          } else {
            const f = result.file;
            const g = f.groups.by_granularity;
            const lines: string[] = [
              `ar assoc rebuild — store: ${result.store_root}${result.dry_run ? " (DRY-RUN — nothing written)" : ""}`,
              `out: ${result.out_path}`,
              `projects scanned: ${result.projects_scanned}`,
              `built_from_events: ${f.built_from_events}`,
              `groups: ${f.groups.total} (session_id=${g.session_id}, transcript_basename=${g.transcript_basename}, project_day=${g.project_day})`,
              `nodes: ${f.nodes}`,
              `edges: ${f.edges.length}`,
            ];
            if (g.project_day > 0 && g.session_id === 0 && g.transcript_basename === 0) {
              lines.push(
                `⚠ every group fell back to the coarsest (project, day) granularity — no session_id or ` +
                `parseable transcript basename was available anywhere in the ledger. Association weights are ` +
                `real but coarser than they could be; re-run \`ar outcomes audit\` first if that's unexpected.`,
              );
            } else if (g.project_day > 0) {
              lines.push(
                `⚠ ${g.project_day} group(s) fell back to the coarsest (project, day) granularity.`,
              );
            }
            if (result.malformed_rows.length > 0) {
              lines.push(
                `⚠ malformed ledger row(s): ${result.malformed_rows.slice(0, 5).map((m) => `${m.project} line ${m.line} (${m.error})`).join("; ")}`,
              );
            }
            if (result.dry_run) lines.push("(dry-run — pass without --dry-run to write edges.json)");
            output(lines.join("\n"));
          }
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          process.stderr.write(
            `Error rebuilding association graph: ${msg}\n` +
            `agent_instruction: check that --store (if passed) is a readable directory\n`
          );
          process.exitCode = 1;
        }
        break;
      }

      if (sub === "stats") {
        const storeFlag = getFlag("--store", assocRest);
        const asJson = hasFlag("--json", assocRest);

        try {
          const result = await core.runAssocStats({ storeRoot: storeFlag ?? undefined });

          if (asJson) {
            output(result);
          } else {
            const lines: string[] = [
              `ar assoc stats — ${result.edges_path}`,
              `nodes: ${result.node_count}`,
              `edges: ${result.edge_count}`,
              `weight histogram: ${
                Object.entries(result.weight_histogram)
                  .sort((a, b) => Number(a[0]) - Number(b[0]))
                  .map(([w, n]) => `${w}=${n}`)
                  .join(", ") || "(none)"
              }`,
              `degree distribution: min=${result.degree_distribution.min} median=${result.degree_distribution.median} p90=${result.degree_distribution.p90} max=${result.degree_distribution.max}`,
              "",
              "top edges:",
            ];
            if (result.top_edges.length === 0) {
              lines.push("  (none)");
            }
            for (const e of result.top_edges) {
              lines.push(`  ${e.weight}  ${e.label_a}  <->  ${e.label_b}  (first_seen=${e.first_seen}, last_seen=${e.last_seen})`);
            }
            if (result.degenerate) {
              lines.push("", `DEGENERATE: ${result.degenerate}`);
            }
            // label_a/label_b embed a truncated correction RULE string (P1
            // fence — human-authored corrective-instruction prose read back
            // from storage, same class as mirror/resurrect's citations) —
            // fence the rendered table, unlike the pure-count `rebuild`
            // render. --json stays unfenced (established machine-consumption
            // exemption — see outcomes audit/rebuild's own --json branches).
            outputFenced(lines.join("\n"));
          }
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          process.stderr.write(
            `Error reading association stats: ${msg}\n` +
            `agent_instruction: run \`ar assoc rebuild\` first if edges.json doesn't exist yet\n`
          );
          process.exitCode = 1;
        }
        break;
      }

      // Unknown subcommand
      process.stderr.write(
        `Unknown assoc subcommand: ${sub}\n` +
        `Usage: ar assoc rebuild|stats [...]\n` +
        `Run: ar assoc --help\n` +
        `agent_instruction: use "rebuild" to (re)compute the S_ji graph, "stats" to inspect it\n`
      );
      process.exitCode = 1;
      break;
    }

    case "usage-report": {
      // Read-only: reads Claude Code transcript files, never the AgentRecall store. Sets exitCode (no process.exit) so nothing is skipped.
      const positional = rest.filter((a) => !a.startsWith("--"));
      const usageFail = (msg: string, fix: string): void => { process.stderr.write(`${msg}\nagent_instruction: ${fix}\n`); process.exitCode = 1; };
      if (positional.length !== 2) {
        usageFail("usage-report needs exactly two arguments.", "run: ar usage-report <transcript-dir> <session-id> [--json] where <transcript-dir> is the absolute path ~/.claude/projects/<encoded-project-dir> and <session-id> is the session UUID (the .jsonl file name without extension).");
        break;
      }
      try {
        const report = await core.sessionUsageReport({ transcriptDir: positional[0], sessionId: positional[1] });
        if (hasFlag("--json", rest)) output({ ...report, usage: core.compactUsage(report) });
        else output(report.table);
      } catch (e) {
        if (e instanceof core.SessionUsageError) {
          usageFail(`usage-report failed (${e.code}): ${e.message}`, e.agent_instruction);
        } else {
          throw e;
        }
      }
      break;
    }

    case "scrub": {
      // Fail-CLOSED stdin scrub — the same guarantee Supabase's doSync has, but
      // exposed as a CLI primitive so every downstream egress path (user scripts,
      // bridges, CI) can share it.
      //
      // Fail-CLOSED pattern classes (scrubForExport re-scans output and throws on
      // residue so these are guaranteed to not survive to stdout):
      //   AKIA…         — AWS access key
      //   ghp_/gho_/ghs_/github_pat_/ghr_ — GitHub token family
      //   sk-…          — OpenAI / Anthropic secret key (≥20 chars)
      //   xoxb-/xoxp-   — Slack bot / user token
      //   npm_…         — npm registry token
      //   _authToken=…  — npm _authToken (.npmrc)
      //   glpat-/xoxa-/xoxs- — GitLab PAT / Slack app+legacy tokens
      //   PEM private key / certificate blocks
      //
      // 3.5.2 additions (all fail-closed via the same scrubForExport re-scan):
      //   secret-named KEY=value assignments, AWS secret access keys,
      //   URL-embedded credentials (scheme://user:pass@host), Authorization/
      //   bearer values, Slack webhook URLs, high-entropy tokens (egress-only),
      //   and PII (email / IBAN / card PAN — egress-only, typed placeholders).
      //   The pre-3.5.2 "Authorization: Bearer not scanned" exemption is gone —
      //   the context rule carries a digit/shape false-positive filter.
      const { scrubForExport, scrubPromptInjection, SecretScanError: ScrubError } = await import("agent-recall-core");
      const checkMode = hasFlag("--check", rest);

      const chunks: Buffer[] = [];
      await new Promise<void>((resolve, reject) => {
        process.stdin.on("data", (chunk: Buffer) => chunks.push(chunk));
        process.stdin.on("end", resolve);
        process.stdin.on("error", reject);
      });

      const rawInput = Buffer.concat(chunks).toString("utf-8");

      if (checkMode) {
        // --check: detection only, no stdout rewrite. Detection goes through
        // THE SAME egress scrub the default mode emits (3.5.2: previously it
        // counted scrubSecretContent matches, which misses the egress-only
        // layers — entropy + PII — and would report "clean" for content the
        // default mode rewrites). Injection-tag stripping alone is NOT a
        // secret finding: compare against the injection-scrubbed input, so
        // injection-only content still exits 0 (unchanged exit semantics).
        try {
          const scrubbed = scrubForExport(rawInput);
          process.exitCode = scrubbed === scrubPromptInjection(rawInput) ? 0 : 1;
        } catch (e) {
          if (e instanceof ScrubError) {
            // scrub-resistant residue — secret survived even after redaction attempt.
            process.stderr.write(
              `scrub-resistant: ${e.message}\n` +
              `agent_instruction: content contains a secret pattern that survived the export scrub — remove or redact the raw secret before piping to ar scrub\n`
            );
            process.exitCode = 2;
          } else {
            throw e;
          }
        }
      } else {
        // Default: scrub and emit to stdout. Exit 0 on success, 2 on fail-closed throw.
        try {
          const scrubbed = scrubForExport(rawInput);
          process.stdout.write(scrubbed);
          process.exitCode = 0;
        } catch (e) {
          if (e instanceof ScrubError) {
            process.stderr.write(
              `scrub failed (exit 2): ${e.message}\n` +
              `agent_instruction: content contains a secret pattern that survived the export scrub — nothing was written to stdout. Remove or pre-redact the raw secret before piping to ar scrub.\n`
            );
            process.exitCode = 2;
          } else {
            throw e;
          }
        }
      }
      break;
    }

    default:
      process.stderr.write(`Unknown command: ${command}\n`);
      printHelp();
      process.exit(1);
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
});
