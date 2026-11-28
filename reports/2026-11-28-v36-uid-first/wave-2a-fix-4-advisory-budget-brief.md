ROLE: Opus 5.5 implementer applying an architect ruling on the session_start token budget for AgentRecall-X v3.6 Wave 2A. Your §5.1 finding was correct: the realistic-load payload is about 1534 tokens and the test only passes because the advisory block was carved out of the 1500 bar. Ruling: the advisory block gets a real serialized-size budget, and the test measures the whole payload again. Small, surgical change; run the full suite; append a short report.
PHASE: wave-2a-fix-4-advisory-budget
CONTEXT: Worktree F:\Projects\arx-v36-worktree (branch feat/v3.6-uid-first). Target files: packages/core/src/tools-logic/session-start.ts, packages/core/test/session-start-injection.test.mjs, packages/core/test/session-start-user-rules.test.mjs, packages/core/test/session-start-single-scan.test.mjs, docs/proposals/2026-11-27-fable-5-2-agent-first-architecture.md
REUSE_CHECK: Reuse SECTION_CHAR_LIMITS and the JSON-serialized budget basis that applyCorrectionBudget already uses (JSON.stringify(item).length), ADVISORY_RULES_MAX, toAdvisoryRule, the ranked P1 list and the existing rules_more field. No new field, no renderer change.
OUTPUT TO: reports/2026-11-28-v36-uid-first/wave-2a-fix-4-advisory-budget-worker-report.md

PRECONDITIONS & CONSTRAINTS:
- Never drop or trim a P0 because of this budget: it applies to advisory (P1) rules only.
- Never drop a P1 silently: every active P1 that is not shown is counted in rules_more.
- Record 'retrieved' only for the P1 rules actually shown after the budget is applied.
- Do not change the render format, check.ts, storage files, or anything under packages/mcp-server/src/http; do not touch package versions.
- Do not weaken any assertion: the realistic-load test must end up stricter than it is now (whole-payload bar restored).
- Do NOT run git push, npm publish, or touch any path outside the worktree.
- Do NOT commit directly; leave clean built & tested files for the independent Fable verifier.

STEPS:
1. Read every file listed in CONTEXT in full before making any edits.
2. session-start.ts: add `advisory_total: 1200` (serialized JSON chars) to SECTION_CHAR_LIMITS and document it in the budget comment, including the new documented total: 1500 tokens for the pre-v3.6 sections plus 300 for the advisory block = 1800 (cite proposal section 2.5). Admit ranked P1s in order while count < ADVISORY_RULES_MAX and the running sum of JSON.stringify(toAdvisoryRule(c)).length stays <= advisory_total; stop at the first one that does not fit. Always admit the first P1 when there is one. rules_more = active deduped P1s minus shown.
3. Make sure the 'retrieved' loop and `hasRules` use the post-budget shown list.
4. session-start-injection.test.mjs realistic-load case: keep the advisory assertions, and assert BOTH (a) the whole payload JSON.stringify(result).length / 4 <= 1800 tokens and (b) the payload without advisory_rules and rules_more <= 1500 tokens. Keep the console.log with the measured numbers. Update the comment to state the ruling.
5. session-start-user-rules.test.mjs: add cases: 10 P1 rules of about 280 characters each -> fewer than 10 shown, serialized advisory_rules <= 1200 chars, rules_more equals the remainder, the rendered `+N more` line matches, and retrieved outcomes exist only for the shown ones; one single very long P1 is still shown (first always admitted). The existing 14-short-P1 case (10 shown, rules_more 4) must still pass unchanged.
6. Run `npm run build`, `npm run lint`, each step of `npm test`, and the tray test; report totals and the measured realistic-load numbers.
7. Run build and targeted + workspace tests. IF build fails OR any test fails: diagnose root cause, fix the implementation, and re-run until green; IF blocked after 4 fix attempts: ESCALATE with exact error output in REPORT.
8. Write structured completion REPORT (including exact files changed, test output summary, and a final FEEDBACK_HINTS: line) to reports/2026-11-28-v36-uid-first/wave-2a-fix-4-advisory-budget-worker-report.md and EMIT summary.

SUCCESS_WHEN: `npm run build`, `npm run lint`, `npm test` and `node --test apps/tray/test/view.test.mjs` exit 0; the realistic-load test asserts the whole payload <= 1800 tokens and the pre-advisory payload <= 1500 tokens; the new budget cases exist and pass; `git diff` for this task touches only session-start.ts and the two test files; the report states the measured token numbers.
