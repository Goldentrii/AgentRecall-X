ROLE: Opus 5.5 implementer for AgentRecall-X v3.6 Wave 2B, part 1: the owner's /review page and the operator CLI can see, approve and reject USER-scope proposals, clearly marked as global. Core (USER_SCOPE_PROJECT, check scope, confirmPendingCorrection, session_start merge) is landed and tested: do not change packages/core/src. Finish with a complete report listing every pre-existing test you edited and why, and run the FULL suite.
PHASE: wave-2b-1-review-user-scope
CONTEXT: Worktree F:\Projects\arx-v36-worktree (branch feat/v3.6-uid-first). Target files: packages/mcp-server/src/http/review.ts, packages/mcp-server/src/http/review-pages.ts, packages/mcp-server/src/http/cli.ts, packages/mcp-server/src/http/site.ts, packages/mcp-server/src/http/tenant-paths.ts, packages/mcp-server/src/http/oauth-pages.ts, packages/mcp-server/test/hosted-review.test.mjs, packages/mcp-server/test/hosted-corrections.test.mjs, packages/core/test/user-scope-rules.test.mjs, docs/hosted-server.md
REUSE_CHECK: Reuse USER_SCOPE_PROJECT, listPendingCorrections, readStagedProposal, confirmPendingCorrection and resolvePendingCorrection from agent-recall-core with the sentinel; asOwner, tenantRoot, tenantProjects; the existing signedPost / sameOrigin / CSRF / Authorization-403 middleware in review.ts; esc() and shell() for HTML; the browser + GitHub-mock harness already in hosted-review.test.mjs. No new route, no new session type.
OUTPUT TO: reports/2026-11-28-v36-uid-first/wave-2b-1-review-user-scope-worker-report.md

PRECONDITIONS & CONSTRAINTS:
- Never accept the sentinel `_user` or any `_`-prefixed value from the form's `project` field: the user scope is selected only by an explicit `scope=user` field, validated server-side.
- Do not weaken any /review protection: Authorization header -> 403, session + CSRF + same-origin + per-session budget all still apply to user-scope decisions.
- Never activate anything other than the exact row the page showed: readStagedProposal digest binding stays in force for user-scope rows.
- Every interpolated value in HTML goes through esc(); no script, no inline event handler.
- Do not change packages/core/src, tar-import.ts, import-memory.ts, site-pages.ts or package versions.
- Do not weaken or delete existing assertions.
- Do NOT run git push, npm publish, or touch any path outside the worktree.
- Do NOT commit directly; leave clean built & tested files for the independent Fable verifier.

STEPS:
1. Read every file listed in CONTEXT in full before making any edits.
2. review.ts listTenantProposals: also list the user scope (listPendingCorrections(USER_SCOPE_PROJECT, {strict:true})), even when the tenant has no project directory; ReviewItem gains `scope: 'user' | 'project'` (project shown as empty for user items). Never create user/ by looking.
3. review.ts routes: the approve/reject forms post `scope` ('user' or 'project'). scope 'user': the `project` field must be absent or empty, and decideProposal runs against USER_SCOPE_PROJECT. scope 'project' or absent: exactly today's validation. Any other scope value, scope 'user' with a non-empty project, or a project that fails PROJECT_RE -> 400 MSG_BAD_INPUT, nothing decided. Log line carries scope, never rule text.
4. review-pages.ts: a user-scope item shows a prominent badge with the exact text `[GLOBAL · ALL PROJECTS]` and a sentence that approving it makes every agent follow it in every project of this memory; project items look as today. The approved notice for a user rule says it is active in all projects. Add a notice key for it.
5. cli.ts (operator): the pending listing includes user-scope proposals marked as scope user, and confirm/reject accept `--scope user` instead of a project; without it behaviour is unchanged. Help text updated.
6. Tests in hosted-review.test.mjs (real binary + mock sign-in where the file already does so): an agent proposes with scope 'user' while working in project `alpha` -> /review shows it with the badge text and escaped; approve -> a DIFFERENT credential of the same user calling session_start with project `beta` gets the rule rendered with `(all projects)`; a second user sees neither proposal nor rule; reject path leaves nothing active; tampered posts (scope=user with project=alpha, scope=global, project=_user, project=../user, wrong digest) -> 400 or gone and nothing active; Authorization header on a user-scope approve -> 403; missing CSRF -> 403; a tenant with only user-scope proposals and no projects directory lists them; unit: the badge renders only for user items and hostile rule text is escaped. CLI: list shows the user proposal, confirm --scope user activates it.
7. docs/hosted-server.md: describe user-scope proposals on /review, the badge, the form field and the CLI flag.
8. Run build and targeted + workspace tests. IF build fails OR any test fails: diagnose root cause, fix the implementation, and re-run until green; IF blocked after 4 fix attempts: ESCALATE with exact error output in REPORT.
9. Write structured completion REPORT (including exact files changed, test output summary, and a final FEEDBACK_HINTS: line) to reports/2026-11-28-v36-uid-first/wave-2b-1-review-user-scope-worker-report.md and EMIT summary.

SUCCESS_WHEN: `npm run build`, `npm run lint`, every step of `npm test` and `node --test apps/tray/test/view.test.mjs` exit 0; every test named in step 5 exists and passes; `git diff --stat` for this task shows no change under packages/core/src, tar-import.ts, import-memory.ts or site-pages.ts; the report is complete with per-package totals.
