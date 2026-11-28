ROLE: Opus 5.5 implementer closing one regression in AgentRecall-X v3.6 Wave 2A. The full suite was not run last time: `npm test` fails in packages/core/test/session-start-single-scan.test.mjs (expected exactly 2 corrections-dir scans, got 12). Fix it properly and run the FULL suite. Finish with a complete report for all of Wave 2A (per-file changes, every pre-existing test edited and why, commands and totals).
PHASE: wave-2a-fix-3-single-scan
CONTEXT: Worktree F:\Projects\arx-v36-worktree (branch feat/v3.6-uid-first). Target files: packages/core/test/session-start-single-scan.test.mjs, packages/core/src/tools-logic/session-start.ts, packages/core/src/storage/corrections.ts, packages/core/src/storage/deferred-bookkeeping.ts, packages/core/test/session-start-user-rules.test.mjs, packages/core/test/session-start-alignment-freshness.test.mjs
REUSE_CHECK: Reuse readCorrectionsScanLog / resetReadCorrectionsScanLog (the existing scan counter), the single up-front snapshot already threaded through session_start, and the existing once-per-session and once-per-day guards on the 'retrieved' loop. No new instrumentation, no change to recordOutcome's locked critical section.
OUTPUT TO: reports/2026-11-28-v36-uid-first/wave-2a-fix-3-single-scan-worker-report.md

PRECONDITIONS & CONSTRAINTS:
- Do not change the assertion `scanCount === 2` in either existing case of session-start-single-scan.test.mjs, and do not delete either case.
- Do not stop recording 'retrieved' for shown P1 rules, and never drop a P0.
- Do not modify recordOutcome or any file under packages/core/src/storage except to read it.
- Derivation must not scan more than once per scope: one snapshot of the project, one of the user scope (only when userScopeEnabled()), plus the existing post-write KPI refresh of the project.
- Do not touch packages/mcp-server/src/http or package versions; do not weaken any other assertion.
- Do NOT run git push, npm publish, or touch any path outside the worktree.
- Do NOT commit directly; leave clean built & tested files for the independent Fable verifier.

STEPS:
1. Read every file listed in CONTEXT in full before making any edits.
2. Diagnose with the scan log which call sites produce the 10 extra scans. Expected cause: the test neutralises recordOutcome only for its P0 (last_retrieved stamped today), while its 5 active P1s are now shown and each records a first 'retrieved' outcome. If any extra scan comes from derivation instead (a second readCorrections of the project or user scope), remove it in session-start.ts by threading the snapshot.
3. If the cause is as expected: in the first case of session-start-single-scan.test.mjs, stamp `last_retrieved: todayISO` on the P1 fillers too, and extend the existing setup comment to say why (P1s are surfaced since v3.6, so the same neutralisation applies). Assertion text and value unchanged.
4. Add two cases to that file: (a) with AGENT_RECALL_USER_RULES=1 and seeded user rules whose last_retrieved is today, a call scans the project exactly 2 times and USER_SCOPE_PROJECT exactly 1 time; (b) without the variable and with a user/ directory on disk, USER_SCOPE_PROJECT is scanned 0 times.
5. Add one case that states the first-exposure cost honestly: with K rules shown for the first time today, the extra scans equal the scans recordOutcome makes for K outcomes, and a second call the same day is back to the baseline counts.
6. Run the full `npm run build`, `npm run lint`, `npm test` and `node --test apps/tray/test/view.test.mjs`; put the per-package pass/fail totals in the report.
7. Run build and targeted + workspace tests. IF build fails OR any test fails: diagnose root cause, fix the implementation, and re-run until green; IF blocked after 4 fix attempts: ESCALATE with exact error output in REPORT.
8. Write structured completion REPORT (including exact files changed, test output summary, and a final FEEDBACK_HINTS: line) to reports/2026-11-28-v36-uid-first/wave-2a-fix-3-single-scan-worker-report.md and EMIT summary.

SUCCESS_WHEN: `npm run build`, `npm run lint`, `npm test` (all four workspaces and the three script suites) and `node --test apps/tray/test/view.test.mjs` exit 0; session-start-single-scan.test.mjs still asserts exactly 2 in both original cases and contains the three new cases, all passing; `git diff --stat` shows no change under packages/core/src/storage beyond what was already there and none under packages/mcp-server/src/http; the Wave 2A report is complete with totals.
