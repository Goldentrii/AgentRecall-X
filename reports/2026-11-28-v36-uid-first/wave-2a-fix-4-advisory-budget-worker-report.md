# Wave 2A fix 4: advisory (P1) block budget. Worker report

- Phase: wave-2a-fix-4-advisory-budget
- Worktree: F:\Projects\arx-v36-worktree (branch feat/v3.6-uid-first). Not committed and not pushed.
- Worker: claude-opus-5-5
- Status: **DONE**. Build, lint, every `npm test` step and the tray test exit 0.

## Ruling applied

The advisory block now has its own serialized-size budget, and the realistic-load test measures the whole payload again. Before this fix, the advisory block was left out of the 1500-token bar, and the realistic-load payload was about 1534 tokens (finding §5.1).

## Files changed by this task

The worktree already had uncommitted Wave 2A changes (fix 1–3) before this task. This task added no new changed paths: `git status` shows the same set as before. Within that set, this task edited only these three files:

1. `packages/core/src/tools-logic/session-start.ts`
   - **`SECTION_CHAR_LIMITS`:** added `advisory_total: 1200` (serialized JSON chars).
   - **Budget comment:** added an `advisory_rules: 1200 (~300 tokens)` row. It now states the documented total: 1500 tokens for the pre-v3.6 sections + 300 for the advisory block = 1800 tokens, citing `docs/proposals/2026-11-27-fable-5-2-agent-first-architecture.md` §2.5. It also states that the budget never touches a P0, and that every P1 it doesn't show is counted in `rules_more`.
   - **New `applyAdvisoryBudget(p1Ranked)`:**
     - Admits P1s in rank order while fewer than `ADVISORY_RULES_MAX` (10) are shown and the serialized block fits within `advisory_total`.
     - Stops at the first P1 that doesn't fit.
     - Always admits the first P1.
     - Each item's size is `JSON.stringify(toAdvisoryRule(c)).length`, the same basis `applyCorrectionBudget` uses.
   - **`p1Shown = applyAdvisoryBudget(p1Ranked)`** replaces `p1Ranked.slice(0, ADVISORY_RULES_MAX)`, and `p1More = p1Ranked.length - p1Shown.length`.
     - These read from `p1Shown`: the "retrieved" loop (`[...rawCorrections, ...p1Shown]`), `advisorySlim`, and therefore `advisory_rules` and `hasRules`. All of them now use the post-budget list, with no other change needed.
     - `rawCorrections`, `applyCorrectionBudget` and the P0 path are untouched.
   - **`advisory_rules` field doc:** now mentions the budget.
   - There is no new field and no renderer change.
2. `packages/core/test/session-start-injection.test.mjs`. This is the realistic-load case; the file's CRLF line endings are kept.
   - **Assertions:**
     - (a) whole payload `JSON.stringify(result).length / 4 <= 1800` tokens (new).
     - (b) payload without `advisory_rules` and `rules_more` `<= 1500` tokens (kept).
     - The `advisory_rules` section assertion went from `<= 1220` to `<= 1200`. It is stricter now, not looser.
   - **Kept:** the existing advisory assertions (8 shown, no `rules_more`, rule only).
   - **Comments and output:**
     - The ruling is stated in a comment.
     - The `console.log` now prints both measured numbers.
     - The stale "P1s NOT surfaced" comment and the header bullet are updated.
3. `packages/core/test/session-start-user-rules.test.mjs`. Two new cases:
   - **10 P1s of about 280 chars (270–281) plus 1 P0.** Checks:
     - fewer than 10 are shown and at least 1 is;
     - serialized `advisory_rules` ≤ 1200;
     - `rules_more` = 10 − shown;
     - each shown rule is whole and rule-only;
     - greedy stop: no left-out P1 would have fit next to the shown block;
     - the number of rendered `[P1]` lines equals the number shown;
     - the line right after them is exactly `  … +N more advisory rules not shown`;
     - a "retrieved" row exists for each shown P1 and for none of the others;
     - the P0 is still recorded.
   - **First P1 is always admitted.**
     - A single hand-edited P1 whose serialized item is over 1200 chars is still shown. Its size comes from a long id, because `displayRule` caps a rule at 400 chars and no rule text alone can exceed 1200 chars; the id is kept out of the file name. `rules_more` is absent and there is no "+N more" line.
     - With a lower-ranked short P1 behind it, the short one is counted: `rules_more` = 1 and the "+1 more" line renders.
   - **Unchanged:** the existing 14-short-P1 case (10 shown, `rules_more` 4, "+4 more" line) passes as written.

These were read but not modified: `session-start-single-scan.test.mjs` (its first-exposure case has 3 short P1s, well under the budget, and passes unchanged) and the proposal doc, which is only cited.

## Measured realistic-load numbers (`[realistic-load]` log line)

| Measure | Chars | ≈ Tokens (chars/4) | Bar |
|---|---|---|---|
| Whole payload | 6133 | **1534** | ≤ 1800 ✅ |
| Without advisory block | 5138 | **1285** | ≤ 1500 ✅ |
| `advisory_rules` (8 P1s) | 977 | ~245 | ≤ 1200 chars ✅ |

Per section: corrections=944, insights=481, rooms=391, captures=391 (cards-at-cap: json_delta=3867, terse_added=3931).

## Verification

| Command | Exit | Result |
|---|---|---|
| `npm run build` | 0 | core, mcp-server, sdk, cli |
| `npm run lint` | 0 | tsc --noEmit ×4 |
| `npm test -w packages/core` | 0 | 2311 tests, 2309 pass, 0 fail, 2 skipped |
| `npm test -w packages/mcp-server` | 0 | 621 tests, 617 pass, 0 fail, 4 skipped |
| `npm test -w packages/sdk` | 0 | 42/42 |
| `npm test -w packages/cli` | 0 | 314/314 |
| `node --test scripts/eval/cards-at-cap-fixture.test.mjs` | 0 | 4/4 |
| `node --test scripts/sync-readme.test.mjs` | 0 | 5/5 |
| `node --test scripts/listings-drift.test.mjs` | 0 | 15/15 |
| `node --test apps/tray/test/view.test.mjs` | 0 | 21/21 |
| Targeted run: user-rules + injection + single-scan | 0 | 37/37 |

**Mutation check.** I put the old `p1Ranked.slice(0, ADVISORY_RULES_MAX)` back into `dist` only. Both new cases failed and the other 30 tests in those files passed. I then removed `packages/core/tsconfig.tsbuildinfo` and the mutated `dist` file and ran a clean `npm run build`. `dist` is verified to contain `const p1Shown = applyAdvisoryBudget(p1Ranked)`, and all the runs above were made on that clean build.

## Notes for the verifier

- **Budget arithmetic.** The budget counts the full serialized array: `1 + Σ(JSON.stringify(toAdvisoryRule(c)).length + 1)`, which equals `JSON.stringify(advisory_rules).length`. The brief asked for the plain per-item sum. Counting the array as well is slightly stricter, by brackets and commas (at most 11 chars), and it lets the new test assert `JSON.stringify(advisory_rules).length <= 1200` exactly.
- **Constraints respected.** No change to P0 handling, `check.ts`, storage, `packages/mcp-server/src/http`, the renderer, CSP or package versions.
- **Skipped tests.** The 2 + 4 skipped tests are skips in suites this task did not touch.

FEEDBACK_HINTS: advisory_total counts the whole serialized array, so JSON.stringify(advisory_rules).length <= 1200 holds exactly (stricter than the per-item sum in the brief by up to 11 chars) | displayRule caps rules at 400 chars, so only a long hand-edited id can make a single P1 exceed 1200; the first-always case uses one | packages/core uses incremental tsc (tsconfig.tsbuildinfo): a deleted or hand-edited dist file is NOT re-emitted until the tsbuildinfo is removed; verifiers who touch dist should run `npm run clean` first | session-start-injection.test.mjs is CRLF while the other tests are LF; LF-only edit_file anchors fail on it
