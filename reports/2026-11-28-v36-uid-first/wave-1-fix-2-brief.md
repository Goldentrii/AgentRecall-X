ROLE: Opus 5.5 implementer closing three review findings on AgentRecall-X v3.6 Wave 1. Small, surgical edits only; then write the complete Wave 1 worker report.
PHASE: wave-1-fix-2
CONTEXT: Worktree F:\Projects\arx-v36-worktree (branch feat/v3.6-uid-first). Target files: packages/mcp-server/src/http/import-memory.ts, packages/mcp-server/src/http/tar-import.ts, packages/mcp-server/src/http/activity.ts, packages/mcp-server/test/hosted-import.test.mjs
REUSE_CHECK: Reuse the existing 'Nothing to import' test path and startEnv/tarOf helpers in hosted-import.test.mjs for the regression assertion. No new modules.
OUTPUT TO: reports/2026-11-28-v36-uid-first/wave-1-fix-2-worker-report.md

PRECONDITIONS & CONSTRAINTS:
- Do not change any behaviour, signature or test expectation other than what the steps name.
- Never save a file in an encoding other than UTF-8 without BOM; do not alter line endings of untouched lines.
- Do not touch package versions or any file outside the four context files, the stray log and the report.
- Do not weaken or delete existing assertions.
- Do NOT run git push, npm publish, or touch any path outside the worktree.
- Do NOT commit directly; leave clean built & tested files for the independent Fable verifier.

STEPS:
1. Read every file listed in CONTEXT in full before making any edits.
2. import-memory.ts was re-saved with a wrong encoding. Restore the three corrupted spots to the original characters: line 2 `import-memory.ts — "Import memory"`, line 8 `(multipart.ts → tar-import.ts)`, line 397 user-facing message `(projects/<name>/… and the awareness, identity and insight files)`. Then confirm `git diff` for this file shows only the countAlwaysFollow change and its docblock.
3. hosted-import.test.mjs: in (or next to) the existing test that gets the 422 'Nothing to import' page, assert the response text contains `projects/&lt;name&gt;/…` or the unescaped form, whichever the page really renders, and does not contain the character `â`.
4. tar-import.ts: the docblock `/** Does a path segment stay safe on every common file system? */` is now separated from segmentOk by USER_DIRS, USER_JSON_RE and isUserFile. Move those three declarations (with their own comments) above that docblock so it sits directly on segmentOk again.
5. activity.ts header comment: replace `Never request content, arguments, IPs or tokens.` with a truthful sentence: no request content, IPs or tokens are stored, and of a tool call's arguments only the project slug (as the session-window key).
6. Delete the stray file `.wave1-test.log` at the repo root (a verifier artefact, not source).
7. Write the complete worker report for all of Wave 1: what changed per file, every pre-existing test edited and why, and the commands you ran with their results.
8. Run build and targeted + workspace tests. IF build fails OR any test fails: diagnose root cause, fix the implementation, and re-run until green; IF blocked after 4 fix attempts: ESCALATE with exact error output in REPORT.
9. Write structured completion REPORT (including exact files changed, test output summary, and a final FEEDBACK_HINTS: line) to reports/2026-11-28-v36-uid-first/wave-1-fix-2-worker-report.md and EMIT summary.

SUCCESS_WHEN: `git grep -n -I -e "\u00e2\u20ac" -- packages apps docs/hosted-server.md` returns nothing; `git diff -- packages/mcp-server/src/http/import-memory.ts` shows only the countAlwaysFollow hunk; `.wave1-test.log` no longer exists; `npm run build`, `npm run lint`, `npm test` and `node --test apps/tray/test/view.test.mjs` exit 0 with the new 422-page assertion passing; the report file exists and is complete.
