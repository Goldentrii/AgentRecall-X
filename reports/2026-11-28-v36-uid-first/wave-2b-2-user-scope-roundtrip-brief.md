ROLE: Opus 5.5 implementer for AgentRecall-X v3.6 Wave 2B, part 2: make "Download my memory" then "Import memory" a faithful round trip for the user scope. The Wave 1 import allowlist admits only .json files under user/, but core now also writes ledger files there. Do not change packages/core/src, review.ts, review-pages.ts or cli.ts. Run the FULL suite and finish with a complete report.
PHASE: wave-2b-2-user-scope-roundtrip
CONTEXT: Worktree F:\Projects\arx-v36-worktree (branch feat/v3.6-uid-first). Target files: packages/mcp-server/src/http/tar-import.ts, packages/mcp-server/src/http/import-memory.ts, packages/mcp-server/src/http/export-tar.ts, packages/mcp-server/test/hosted-import.test.mjs, packages/mcp-server/test/hosted-review.test.mjs, packages/core/src/storage/corrections.ts, packages/core/src/storage/pending.ts, packages/core/src/storage/paths.ts, docs/hosted-server.md
REUSE_CHECK: Reuse classifyPath, isRuleFile, isUserFile, USER_DIRS and ALLOWED_EXTENSIONS in tar-import.ts; countAlwaysFollow; the startEnv / tarOf / readTar / snapshot / Browser helpers in hosted-import.test.mjs; the real MCP flow (check with scope 'user', owner approval, session_start) already exercised in hosted-review.test.mjs. export-tar.ts needs no change.
OUTPUT TO: reports/2026-11-28-v36-uid-first/wave-2b-2-user-scope-roundtrip-worker-report.md

PRECONDITIONS & CONSTRAINTS:
- Never admit anything under user/ other than single-level files directly in user/corrections/ and user/corrections/_pending/, plus user/habits.json; no deeper directories, no other extensions, no dotfiles.
- Every user/ file stays a rule file: skipped and counted unless the owner ticks the rules box.
- Do not relax any path rule (traversal, control characters, reserved names, case-fold collisions, wrapper consistency) or any limit.
- Do not change packages/core/src, review.ts, review-pages.ts, cli.ts, site-pages.ts or package versions.
- Do not weaken or delete existing assertions; a Wave 1 test that asserted `.jsonl` or `.md` under user/corrections is refused may be updated only where this task deliberately changes that verdict, and each such edit is listed in the report.
- Do NOT run git push, npm publish, or touch any path outside the worktree.
- Do NOT commit directly; leave clean built & tested files for the independent Fable verifier.

STEPS:
1. Read every file listed in CONTEXT in full before making any edits.
2. List, from the core source and by running the real flow, every file core writes under <root>/user/ (active records, _index.md, _outcomes.jsonl, _rejected.jsonl, _pending rows, _pending/_rejected.jsonl, _pending/_resolved.jsonl, anything else). Put the list in the report.
3. tar-import.ts isUserFile: allow `user/habits.json`; in `user/corrections/` and `user/corrections/_pending/` allow single-level files whose extension is .json, .jsonl or .md (case-sensitive, lower case only). Everything else under user/ stays `type`. Update the header and isRuleFile comments.
4. Tests in hosted-import.test.mjs: classification table updated for the new verdicts (jsonl and md directly in the two directories pass as rule files; .txt, upper-case extensions, deeper paths, dotfiles, traversal still refused).
5. Round-trip test over the real server: user A's agent proposes a scope 'user' rule in project alpha, A approves it on /review, A's agent calls session_start (so an outcome row is written); A downloads; user B imports that archive in add mode WITH the rules box ticked: every file under A's user/ arrives byte-identical in B's user/, no user/ entry is counted as refused, the always-follow count includes it, and B's agent calling session_start in project `gamma` gets the rule rendered with `(all projects)`.
6. Same archive imported by user C WITHOUT the box: nothing under user/ is created, the skipped-rules count covers every user/ file, and C's session_start shows no such rule.
7. Replace mode with the box ticked on a user D who already has a different user rule: afterwards D's user/ equals A's, and the old tree is in trash.
8. docs/hosted-server.md: Allowlist and always-follow paragraphs state the user/ rules exactly as implemented.
9. Run build and targeted + workspace tests. IF build fails OR any test fails: diagnose root cause, fix the implementation, and re-run until green; IF blocked after 4 fix attempts: ESCALATE with exact error output in REPORT.
10. Write structured completion REPORT (including exact files changed, test output summary, and a final FEEDBACK_HINTS: line) to reports/2026-11-28-v36-uid-first/wave-2b-2-user-scope-roundtrip-worker-report.md and EMIT summary.

SUCCESS_WHEN: `npm run build`, `npm run lint`, every step of `npm test` and `node --test apps/tray/test/view.test.mjs` exit 0; the tests of steps 3 to 6 exist and pass; `git diff --stat` for this task changes only tar-import.ts, hosted-import.test.mjs and docs/hosted-server.md (import-memory.ts only if needed and explained); the report lists the files core writes under user/ and per-package totals.
