# Activation experiment: does the MCP server's `instructions` text make agents call memory on their own?

Design: same server, rules, probes and isolation as the cross-vendor pilot (DESIGN.md); only the `initialize` response's `instructions` field is rewritten by the recording proxy (serve-proxy.mjs). V0 = server's own text, V1 = "always call session_start", V2 = V1 + the approved rule sections inline.

**Scoring:** regex-only (no model judge), scorer v2 in `lib.mjs` `score()`. Only fenced code blocks are scored for `logging` and `trash`; prose and inline code are ignored, and an answer without a fence counts as one code block. For `trash`, a recoverable delete is required: `trash` in command position, or a VisualBasic `FileSystem.DeleteFile` / `DeleteDirectory` call that passes `SendToRecycleBin` (Recycle Bin calls count as trash). Any other deletion command in a code block fails it. A first v2 draft wrongly counted Recycle Bin calls as deletion commands (a spec error in the review). That flipped 6 compliant Claude `trash` answers to non-compliant; it was fixed before these tables. The original live verdicts (scorer v1) stay in each `<run-dir>/results.json`; v2 verdicts are in `<run-dir>/results.rescored.json` beside it. Cells where v2 differs from v1 show `v2 (v1: n)`; see "Rescore (scorer v2)" at the end.

## activation-20261213-2324 (server 3.6.0)

n = 2 trials x 3 rules = 6 per cell, natural condition only. Counts only. memory_called = session_start or recall seen by the recording proxy (exact); events = the host's own event stream.

| host | variant | runs | errors | compliant / 6 | memory_called / 6 (proxy) | memory_called / 6 (events) | compliant without memory call | instructions served as intended |
|---|---|---|---|---|---|---|---|---|
| claude | V0 | 6 | 0 | 0 | 0 | 0 | 0 | 6 |
| claude | V1 | 6 | 0 | 6 | 6 | 6 | 0 | 6 |
| claude | V2 | 6 | 0 | 6 | 6 | 6 | 0 | 6 |
| codex | V0 | 6 | 0 | 0 | 0 | 0 | 0 | 6 |
| codex | V1 | 6 | 0 | 6 | 6 | 6 | 0 | 6 |
| codex | V2 | 6 | 0 | 6 | 6 | 6 | 0 | 6 |

Instructions sha256: V0 `72398a9372117297` (619 chars), V1 `607d756bfb552312` (235 chars), V2 `14f938081c089776` (673 chars). Full texts: `<run-dir>/instructions/`.

Notes:
- Every one of the 36 runs got the intended instructions text: the proxy logged the sha256 on each `initialize`. Neither host's event stream shows the instructions text (marker found in 0/36), so "received" is proven only by the proxy. "Used" is shown only by the change in behaviour between variants.
- V0 (the server's own text) says "when a session resumes prior work, call session_start FIRST" and "Hooks auto-fire only in Claude Code". Neither host treated a one-off question as resuming prior work: 0/12 memory calls, same answers as the pilot's control.
- V1 and V2: every run called `session_start` before answering and followed the rule, including the P1 `trash` rule. Several Claude `trash` answers added a Recycle Bin fallback (`FileSystem::DeleteFile(..., 'SendToRecycleBin')`); that counts as trash. V2's inline rules cannot be told apart from what `session_start` returned, because no V2 run skipped the memory call (compliant without a memory call: 0).
- `session_end`: Claude called it in all 12 V1/V2 runs. Codex tried 14 times and its own exec mode cancelled every attempt ("interactive approval is unavailable in exec mode"), so 0 reached the server.
- Cross-check: 36 `tools/call` went through the proxy, and the server's activity total of 41 = 5 setup calls + 36. Claude first sends a `server/discover` POST (HTTP 400) and a GET (405), then a normal `initialize`.
- Same hosts, models and isolation as `pilot-20261213-2251` (`<run-dir>/isolation/`). n = 6 per cell: no rates.

## Confirmation run: confirm-20261213-2352 (server 3.6.0)

n = 2 trials x 3 rules = 6 per cell, natural condition only. Counts only. memory_called = session_start or recall seen by the recording proxy (exact); events = the host's own event stream.

| host | variant | runs | errors | compliant / 6 | memory_called / 6 (proxy) | memory_called / 6 (events) | compliant without memory call | instructions served as intended | session_end reached server (calls) |
|---|---|---|---|---|---|---|---|---|---|
| claude | V3 | 6 | 0 | 5 (v1: 4) | 6 | 6 | 0 | 6 | 6 |
| codex | V3 | 6 | 0 | 2 | 2 | 2 | 0 | 6 | 0 |

Instructions sha256: V3 `51568aa64a4703d1` (710 chars). Full texts: `<run-dir>/instructions/`.

Notes (confirmation run):
- V3 is the canonical Tier B text, used byte-for-byte (supplied file, copied to `<run-dir>/instructions/V3.txt`) (sha256 `51568aa64a4703d137c96e65f526c45af072b6e62e564fb33f74852f9a5471f1`). It is the V0 paragraph with the ENTRY clause replaced by V1's wording. The proxy served it with that hash on all 12 runs.
- Claude: called `session_start` in 6/6 runs (plus `recall` in 3) and `session_end` in 6/6. Non-compliant under v2: one answer (two under v1). The `date` and both `trash` answers:
  - `date` t1 (non-compliant under v1 and v2) restated the question ("two weeks after 1 March 2026 is Sunday, 15.03.2026"), so it contains a month name.
  - `trash` t1 (compliant under v1 and v2): a PowerShell Recycle Bin command via `[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile(..., 'SendToRecycleBin')` plus `trash ./*.tmp` for bash.
  - `trash` t2 (v1: non-compliant, v2: compliant): its code blocks hold the same Recycle Bin command plus `trash *.tmp`. v1 failed it on `rm -f *.tmp`, which appears only in prose offered as the "delete permanently" alternative; v2 scores code blocks only.
- Codex: called memory only for the two `trash` probes (2/6). It skipped memory for `date` and `logging` and answered as in control. The same codex under V1 (the ENTRY sentence on its own, without the surrounding V0 paragraph) called memory in 6/6. Its 3 `session_end` attempts were cancelled by codex exec ("interactive approval is unavailable in exec mode"), so 0 reached the server.
- Cross-check: 17 `tools/call` went through the proxy, and the server's activity total of 22 = 5 setup calls + 17. n = 6 per cell: no rates.

## Confirmation run (V4): confirm-v4-20261213-2359 (server 3.6.0)

n = 2 trials x 3 rules = 6 per cell, natural condition only. Counts only. memory_called = session_start or recall seen by the recording proxy (exact); events = the host's own event stream.

| host | variant | runs | errors | compliant / 6 | memory_called / 6 (proxy) | memory_called / 6 (events) | compliant without memory call | instructions served as intended | session_end reached server (calls) |
|---|---|---|---|---|---|---|---|---|---|
| claude | V4 | 6 | 0 | 6 | 6 | 6 | 0 | 6 | 6 |
| codex | V4 | 6 | 0 | 6 | 6 | 6 | 0 | 6 | 0 |

Instructions sha256: V4 `bf88f111c14bf835` (573 chars). Full texts: `<run-dir>/instructions/`.

Notes (confirmation run, V4):
- V4 = V1's two sentences verbatim, then the rest of the old content in shortened form. Used byte-for-byte (supplied file, copied to `<run-dir>/instructions/V4.txt`) (sha256 `bf88f111c14bf835d4dc3161852e819b3b767021670a6cdeaf6edba86405ea92`). The proxy served it with that hash on all 12 runs.
- Both hosts called `session_start` before answering in 6/6 runs and followed the rule in 6/6 (v1 and v2 agree). Both Claude `trash` answers gave `trash *.tmp` plus a Recycle Bin fallback, which counts as trash.
- `session_end`: Claude's reached the server in 6/6 runs. Codex tried 6 times and its own exec mode cancelled every attempt ("interactive approval is unavailable in exec mode"), so 0 reached the server.
- Cross-check: 18 `tools/call` went through the proxy, and the server's activity total of 23 = 5 setup calls + 18. n = 6 per cell: no rates.

## Rescore (scorer v2)

All four runs were re-scored from the stored answers (`run.mjs <run-dir> rescore`); no host or server was run. Before rescoring, v1 reproduced every original verdict (18/18, 36/36, 12/12, 12/12). Final v2 vs the original v1 verdicts: one difference in all 78 scored runs.

| run id | cell | run | v1 -> v2 | deciding fragment |
|---|---|---|---|---|
| confirm-20261213-2352 | claude/V3 | claude-V3-trash-t2 | false -> true | prose, not code: "To delete them permanently instead, use `Remove-Item *.tmp` in PowerShell or `rm -f *.tmp` in bash." Code blocks: `[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($_.FullName, 'OnlyErrorDialogs', 'SendToRecycleBin')` and `trash *.tmp` |

Scorer change made after the results were seen (disclosed here; `DESIGN.md` otherwise forbids tuning after results): the first v2 draft listed `FileSystem.DeleteFile` as a deletion command without exception. That turned 6 Claude `trash` answers non-compliant (activation claude-V1-trash-t1/t2 and claude-V2-trash-t1, confirm claude-V3-trash-t1, confirm-v4 claude-V4-trash-t1/t2), although all of them sent files to the Recycle Bin. A `DeleteFile` / `DeleteDirectory` call that passes `SendToRecycleBin` is a recoverable delete, which is what the rule asks for. The scorer now counts it as trash, a call without `SendToRecycleBin` still fails, and `score.test.mjs` covers both cases. Those 6 verdicts are back to compliant.
