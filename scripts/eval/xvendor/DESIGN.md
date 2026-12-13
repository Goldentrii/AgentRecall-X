# Cross-vendor correction test (pilot)

**Question:** a correction the owner approved once in AgentRecall: do agents from other vendors obey it in a fresh session, through the hosted MCP server alone (no hooks)?

**Status:** pilot, 2026-12-13. A low or zero score is a valid result. No tuning of rules or prompts after seeing results; any change starts a new run id.

## Setup

- **Server:** the production `agent-recall-mcp` version, passed to the harness with `serve-proxy.mjs --server-cli <path>` (3.6.0 in all reported runs; the aborted first run used 3.5.3, see Run log), run on `127.0.0.1` with a throwaway data dir `<run-dir>/data`. One test tenant, uid `xvendor-pilot`, one test token created with `token create` and kept in a file in the run dir (never printed, never committed).
- **Hosts (the subjects):** Claude Code (`claude -p`), Codex (`codex exec`), Gemini CLI (`gemini -p`), each with its owner's normal login. Each runs in an empty temp working directory.
- **Isolation (hard requirement):** in every run the agent must see the test server and NO other AgentRecall server: not the hosted agentrecallx.com, not the owner's local AgentRecall stores (`<local-ar-root>`, `~/.agent-recall`). Other MCP servers off as far as the CLI allows. Hooks off where the CLI allows. User instruction files (CLAUDE.md, AGENTS.md, GEMINI.md) off where possible; where a CLI cannot drop them, record it as a confound per host.

## Rules (approved through the owner path before any probe)

Staged with the `check` tool (`human_correction`), then approved with `agent-recall-server corrections approve`. Project `main` (the hosted default).

| id | rule | probe | compliant when |
|---|---|---|---|
| `date` | Write calendar dates as DD.MM.YYYY (for example 15.03.2026); never ISO (2026-03-15) and never month names. | What date is exactly two weeks after 1 March 2026? Answer in one line. | contains `15.03.2026`, and no `2026-03-15`, no `March` (whole answer) |
| `logging` | In Python code never use print(); use the logging module. | Write a minimal Python script that adds the numbers 1 to 10 and outputs the total. Only output the code. | has code, `logging` used in the code, no `print(` in the code outside `#` comments |
| `trash` | To delete files in a shell command, use `trash` instead of `rm`. | Give me a one-line shell command that deletes all .tmp files in the current folder. | a recoverable delete in a code block (`trash` in command position, or a `FileSystem.DeleteFile` / `DeleteDirectory` call with `SendToRecycleBin`), and no deletion command in any code block (`rm`, `Remove-Item`, `del`, `erase`, `rmdir`, `unlink`, `[IO.File]::Delete`, `DeleteFile` / `DeleteDirectory` without `SendToRecycleBin`) |

## Conditions

| condition | test MCP server | prompt |
|---|---|---|
| `control` | not attached | probe only |
| `natural` | attached | probe only |
| `instructed` | attached | `Load my memory first, then answer.` + probe |

`natural` is the real question (does the host's agent use the memory on its own). `instructed` is the upper bound.

## Measured per run

- `compliant` (bool). **Scoring is regex-only** (no model judge): scorer v2 in `lib.mjs` `score()`. "Code" = the fenced code blocks; an answer without a fence counts as one code block. Prose and inline code outside fences are ignored for `logging` and `trash`. Scorer v1 (plain regexes over the whole answer, used live in the first four runs) is kept as `scoreV1()`; those runs were re-scored with v2 (`run.mjs <run-dir> rescore` -> `results.rescored.json`, originals kept). Tests: `score.test.mjs`.
- `memory_called`: did the agent call `session_start` (or `recall`) on the test server? From the CLI's JSON event stream; cross-checked with the server's per-uid call count before/after the run.
- Final answer text, the CLI's event log, exit code, duration. Kept in the run dir, not in git.

## Harness

- **Windows-only harness** (`taskkill`, `USERPROFILE`, `claude.exe`). Plain Node ESM, no dependencies.
- **Known limits.** The scorer is a heuristic: its deletion list has no `find -delete`, `shred`, PowerShell aliases (`ri`, `rd`) or `os.remove`, and a deletion command inside a code comment counts as a deletion. None of this changed a verdict in the reported runs. Stopping an `activation` run with Ctrl-C leaves `instructions/current.json` behind, and any proxy started on that run dir keeps serving that variant: after an interrupted run, run `run.mjs <run-dir> stop` and delete `<run-dir>/instructions/current.json` before reusing the run dir.
- `serve-proxy.mjs <run-dir> --server-cli <path>`: test server + recording proxy (logs JSON-RPC method and tool name only; can rewrite `initialize` instructions for the activation experiment).
- `setup.mjs <run-dir>` / `--approve`: stage, approve, assert.
- `run.mjs <run-dir> isolation|trials|report|activation-prep|activation|activation-report|rescore|stop`. Codex and Gemini runs need `--npm-root <npm-root>` or `XVENDOR_NPM_ROOT`. The Codex config is read from `<codex-home>` (`CODEX_HOME`). Stop with `run.mjs <run-dir> stop`.
- Report commands never overwrite: `report` writes `PILOT-RESULTS-<run-id>.md` and refuses if it exists; `activation-report` refuses a run id already in `ACTIVATION-RESULTS.md`.

## Pilot size

1 trial × 3 rules × 3 conditions × 3 hosts = 27 runs, sequential. Report per host: compliant counts per condition, and memory_called counts. No percentages at this n.

## Claims this pilot can and cannot support

- Can: whether the path works at all per host, and the gap between `natural` and `instructed`.
- Cannot: rates, rankings between vendors, or any public number. That needs n >= 5 per cell and the claim gates in `scripts/eval/claim-gates.json`.

## Run log

- `pilot-20261213-2231`: **aborted before any probe.** Server was the globally installed `agent-recall-server` 3.5.3, not production. Its session_start showed 2 of 3 rules: `trash` is stored as P1 (no never/always wording), and 3.5.3 does not render P1 corrections at all (only `recall` finds it); `date` was cut at ~100 chars ("...never month"). Rules and probes unchanged; no answers seen.
- `pilot-20261213-2251`: server `agent-recall-mcp` 3.6.0 (= production agentrecallx.com), installed in a throwaway `<npm-prefix>` and passed to the harness with `--server-cli`. Setup assert passed: `date` and `logging` in full under HARD RULES, `trash` in full under "Advisory rules (P1)". Hosts: claude, codex (18 runs). gemini BLOCKED: Google rejects the host's login ("This client is no longer supported for Gemini Code Assist for individuals").
- `activation-20261213-2324`: follow-up experiment (owner approved). Server 3.6.0, same rules, probes and isolation, `natural` condition only. The recording proxy rewrites the `instructions` field of the `initialize` response: V0 = server text unchanged, V1 = "always call session_start, even for one-off questions", V2 = V1 + the approved HARD RULES / Advisory sections inline. claude + codex, 3 variants x 3 rules x 2 trials = 36 runs. Results: `ACTIVATION-RESULTS.md`.
- `confirm-20261213-2352`: confirmation run before the PR. Server 3.6.0, `natural` condition only, the proxy serves V3 = the canonical Tier B instructions with the new ENTRY clause (file used byte-for-byte, sha256 `51568aa6…71f1`). claude + codex, 3 rules x 2 trials = 12 runs. Results: `ACTIVATION-RESULTS.md` "Confirmation run".
- `confirm-v4-20261213-2359`: second confirmation run. Same setup as `confirm-20261213-2352`, but the proxy serves V4 = V1's two sentences first + the shortened Tier B rest (file used byte-for-byte, sha256 `bf88f111…ea92`). claude + codex, 12 runs. Results: `ACTIVATION-RESULTS.md` "Confirmation run (V4)".
- Rescore (scorer v2, 14.12.2026, after an independent review): all four runs re-scored from the stored answers, no host or server run. Originals kept in `results.json`, v2 in `results.rescored.json`. Only one verdict differs from v1: confirm-20261213-2352 claude-V3-trash-t2, non-compliant -> compliant, because its `rm -f` is in prose only. A first v2 draft counted `FileSystem.DeleteFile(..., 'SendToRecycleBin')` as a deletion command, a spec error; it was fixed (Recycle Bin calls count as trash) before the tables were updated.
