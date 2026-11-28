ROLE: Opus 5.5 implementer doing housekeeping for AgentRecall-X v3.6 Wave 2 before the commit. No source or test change is wanted. The previous run stopped during its own verification and left a scratch directory in the worktree and a hand-edited packages/mcp-server/dist/http/tar-import.js (the verifier has since rebuilt cleanly and the full suite is green on the clean build).
PHASE: wave-2b-3-cleanup-and-report
CONTEXT: Worktree F:\Projects\arx-v36-worktree (branch feat/v3.6-uid-first). Target files: reports/2026-11-28-v36-uid-first/wave-2b-2-user-scope-roundtrip-brief.md, packages/mcp-server/src/http/tar-import.ts, packages/core/src/storage/corrections.ts, packages/core/src/storage/pending.ts, packages/mcp-server/test/hosted-import.test.mjs
REUSE_CHECK: Reuse the findings already gathered in .w2b2-scratch (probe output, logs) for the report before deleting it. Nothing new is built.
OUTPUT TO: reports/2026-11-28-v36-uid-first/wave-2b-3-cleanup-and-report-worker-report.md

PRECONDITIONS & CONSTRAINTS:
- Do not modify any file under packages/, apps/ or docs/: this task changes no source, test or doc.
- Do not hand-edit anything under any dist/ directory. If you ever mutate dist for a check, run `npm run clean && npm run build` before you finish.
- Never leave scratch files, logs or probes in the worktree; do not touch package versions.
- Do not report a result you did not observe in this run.
- Do NOT run git push, npm publish, or touch any path outside the worktree.
- Do NOT commit directly; leave clean built & tested files for the independent Fable verifier.

STEPS:
1. Read every file listed in CONTEXT in full before making any edits.
2. Delete the directory `.w2b2-scratch/` at the repo root with everything in it. Confirm `git status --short` no longer lists it and lists no other stray file outside packages/, apps/, docs/ and reports/.
3. Write the complete worker report for wave-2b-2 at reports/2026-11-28-v36-uid-first/wave-2b-2-user-scope-roundtrip-worker-report.md: (a) the list of every file core writes under <root>/user/, with the function that writes each; (b) what changed in tar-import.ts; (c) every pre-existing test in hosted-import.test.mjs that was edited, with the reason; (d) the new tests by name.
4. Run `npm run clean`, `npm run build`, `npm run lint`, then each step of `npm test` and `node --test apps/tray/test/view.test.mjs`, and put the per-package pass/fail totals you observed in the report. State plainly in the report that an earlier run left dist/http/tar-import.js hand-edited and that totals are from a clean build.
5. Run build and targeted + workspace tests. IF build fails OR any test fails: diagnose root cause, fix the implementation, and re-run until green; IF blocked after 4 fix attempts: ESCALATE with exact error output in REPORT.
6. Write structured completion REPORT (including exact files changed, test output summary, and a final FEEDBACK_HINTS: line) to reports/2026-11-28-v36-uid-first/wave-2b-3-cleanup-and-report-worker-report.md and EMIT summary.

SUCCESS_WHEN: `.w2b2-scratch/` does not exist; `git status --short` shows no untracked path outside packages/core/test, and reports/; `git diff --stat` is byte-for-byte the same set of files as before this task; the wave-2b-2 worker report exists with sections (a) to (d) and observed totals from a clean build with 0 failures.
