# v3.6 Wave 2A — fix 3 (single-scan regression) + complete Wave 2A worker report

- Worktree: `F:\Projects\arx-v36-worktree`, branch `feat/v3.6-uid-first` (HEAD `151b118`), nothing committed.
- Worker: claude-opus-5-5. Phase: `wave-2a-fix-3-single-scan`.
- Result: **GREEN.** `npm run build`, `npm run lint`, every step of `npm test` and `node --test apps/tray/test/view.test.mjs` exit 0. One finding for the verifier (§5.1).

---

## 1. The regression: diagnosis

`packages/core/test/session-start-single-scan.test.mjs`, case 1, failed with "expected exactly 2 corrections-dir scans, got 12". The earlier Wave 2A passes did not run the full suite, so this was missed.

**Method.** I used the existing `readCorrectionsScanLog` and no new instrumentation. A throwaway script (outside the source tree, deleted afterwards) rebuilt case 1's fixture on the built `dist`. It wrapped the log array's `push` *in the script only* to record a stack frame per scan. Result:

| Scans | Call site |
|---|---|
| 1 | `sessionStart` → `readCorrections(slug)`: the one up-front project snapshot |
| 5 | `recordOutcome` → locked target lookup `readCorrections(project)` |
| 5 | `recordOutcome` → `regenerateCorrectionsIndex` → `readCorrections(project)` |
| 1 | `sessionStart` → `getCorrectionKPIs(slug)`: the deliberate post-write KPI refresh |
| **12** | the first call. A second call the same day: **2** |

**Cause (the expected one).** Since v3.6 Wave 2A the 5 active P1 fillers (i = 1, 2, 4, 5, 7) are shown in `advisory_rules`. The P0-B loop therefore records a first `retrieved` outcome for each of them. Every such `recordOutcome` costs 2 scans inside its locked section: 5 × 2 = 10 extra. The test neutralised `recordOutcome` only for its P0 (`last_retrieved` = today) because before v3.6 no P1 was ever shown.

**Derivation is clean.** `session-start.ts` reads the project once (`allCorrectionsOnce`). It reads the user scope once, and only when `userScopeEnabled()` (`userCorrectionsOnce`). It threads both snapshots through `readP0Corrections` / `readActiveCorrections` / `predictCorrection` / `buildRecognition`. Apart from that, only the existing `getCorrectionKPIs(slug)` refresh scans. Nothing in derivation needed threading, so **`session-start.ts` is not changed by fix 3.**

## 2. Fix 3: what changed

Only one file: `packages/core/test/session-start-single-scan.test.mjs`. It stays CRLF like the original.

- **Case 1 (setup only).** The P1 fillers now get `last_retrieved: todayISO`, the same neutralisation the P0 already had. The setup comment is extended to explain why: P1s are surfaced since v3.6, each first `recordOutcome` costs its own scans (5 × 2 = the 10 reported), and the cost is pinned by its own case. **The assertion text and the value `scanCount === 2` are unchanged.** All other assertions in the case (P0 first, `alignment.retrieved === 2`, `heeded === 1`, pipeline phase) are unchanged and pass. The P1 stamps do not touch `retrieved_count`, so the alignment totals stay the same.
- **Case 2.** Unchanged (still asserts exactly 2).
- **Header comment.** A v3.6 paragraph explains the user-scope read. The `recordOutcome` paragraph now says the derivation cases neutralise it and the first-exposure case states its cost.
- **Hermeticity.** `before`/`after` save, clear and restore `AGENT_RECALL_USER_RULES`, so the original cases run with the user scope off regardless of the ambient environment. Two small helpers were added: `writeRawUserCorrection` and `withUserRules`.
- **New case A**, user scope on. With `AGENT_RECALL_USER_RULES=1`, seed project and user P0 + P1, all with `last_retrieved` = today. One call scans the project exactly **2** times and `USER_SCOPE_PROJECT` exactly **1** time. It also asserts that the user P0 (scope `"user"`) and the user P1 are in the payload, so the one user scan really fed the output.
- **New case B**, user scope off. The variable is unset and `<root>/user/corrections/` exists on disk with an unstamped user P0. `USER_SCOPE_PROJECT` is scanned **0** times, the project exactly 2 times, and no user rule surfaces. The user rule is deliberately unstamped: if the scope were read at all, it would also record outcomes into `_user`.
- **New case C**, first-exposure cost stated honestly. K = 4 rules (1 P0 + 3 P1), none ever retrieved, all shown (asserted).
  - The case first **measures** what one `recordOutcome("retrieved")` costs in scans on a control project, instead of hardcoding 2. That way the case follows any future change to the locked section rather than assuming it.
  - First call: exactly `2 + K × perOutcome` scans (today 2 + 4 × 2 = 10).
  - Second call the same day: back to exactly **2**. That second call goes through the existing once-per-session guard, with the per-day guard behind it.

Every brief constraint was respected:
- Both original cases still assert exactly 2, and neither was deleted.
- `retrieved` is still recorded for shown P1s, and no P0 is dropped.
- `recordOutcome` and `packages/core/src/storage/**` are untouched by fix 3. The storage diff is byte-identical to a snapshot taken before any fix-3 edit.
- No change under `packages/mcp-server/src/http`. No version bump.
- No new dependency and no new instrumentation (`readCorrectionsScanLog` / `resetReadCorrectionsScanLog` reused).

## 3. Commands and totals

| Command | Exit | Tests | Pass | Fail | Skipped |
|---|---|---|---|---|---|
| `npm run build` (core, mcp-server, sdk, cli) | 0 | – | – | – | – |
| `npm run lint` (`tsc --noEmit` ×4) | 0 | – | – | – | – |
| `npm test -w packages/core` | 0 | 2309 | 2307 | 0 | 2 |
| `npm test -w packages/mcp-server` | 0 | 621 | 617 | 0 | 4 |
| `npm test -w packages/sdk` | 0 | 42 | 42 | 0 | 0 |
| `npm test -w packages/cli` | 0 | 314 | 314 | 0 | 0 |
| `node --test scripts/eval/cards-at-cap-fixture.test.mjs` | 0 | 4 | 4 | 0 | 0 |
| `node --test scripts/sync-readme.test.mjs` | 0 | 5 | 5 | 0 | 0 |
| `node --test scripts/listings-drift.test.mjs` | 0 | 15 | 15 | 0 | 0 |
| `node --test apps/tray/test/view.test.mjs` | 0 | 21 | 21 | 0 | 0 |
| **Total** | | **3331** | **3325** | **0** | **6** |

- **How `npm test` was run.** The root `npm test` is the `&&` chain of the seven test commands above. Run as a single tool call, the whole chain hit the tool's time limit (`spawnSync ETIMEDOUT`), so I ran each command of the chain separately, unchanged. Each one's own exit code was captured with `spawnSync().status`, and each was 0, so the `&&` chain exits 0. The verifier may want to run `npm test` once end to end in a shell without that limit.
- **Skips.** All 6 are pre-existing Windows platform gates in files Wave 2A never touched:
  - core: symlink privilege; POSIX `0o600` file mode.
  - mcp-server: POSIX signal delivery (SIGTERM/SIGINT) and the shutdown flush.
- **Targeted run** (the 6 Wave 2A session-start / user-scope test files): 62 tests, 62 pass, 0 fail.
- **Mechanical checks:**
  - `git diff packages/core/src/storage` is byte-identical to the pre-fix-3 snapshot.
  - `git diff -- packages/mcp-server/src/http` is empty, with nothing untracked there.
  - No `"version"` line changed in any `package.json`.
  - The throwaway `.tmp-diag/` folder is removed.

## 4. Complete Wave 2A change list (whole worktree vs HEAD)

`git diff --stat`: 15 tracked files, +578 / −42. Plus 2 new test files and the 4 brief files. Everything except the single-scan test was already in the worktree before fix 3.

### Source
| File | Change |
|---|---|
| `packages/core/src/storage/paths.ts` (+52/−1) | `USER_SCOPE_PROJECT = "_user"`, `USER_SCOPE_DIRNAME`, `isUserScopeProject` (exact match), `userSubPath` (double `assertInsideRoot`: store root and `<root>/user`), `userScopeEnabled()` (tenant scope, or local `AGENT_RECALL_USER_RULES=1`). `projectSubPath` routes the sentinel to `<root>/user/corrections/...` only; any other first segment throws. |
| `packages/core/src/storage/corrections.ts` (+10/−1) | Optional `CorrectionRecord.scope?: "user"`. `writeCorrection` stamps it when writing to the sentinel and strips it otherwise. `recordOutcome` is untouched. |
| `packages/core/src/storage/pending.ts` (+10/−1) | Optional `PendingRecord.scope?: "user"`, stamped by `stagePendingCorrection` when staging to the sentinel. |
| `packages/core/src/storage/project.ts` (+18/−2) | `resolveProject` refuses the sentinel (a tool's `project` argument can never address the user scope). The invalid-slug escape hatch now only accepts a single direct child of `projects/`, which blocks `../user` and `user/corrections`. |
| `packages/core/src/tools-logic/check.ts` (+~100) | `human_correction.scope: "user" \| "project"`. `scopeRefusal` stores nothing for an unknown scope, or for `"user"` when the user scope is disabled. Staging, activation and pending resolution use `target` (the sentinel for user scope); goal, alignment and action matching keep the project. A staged user rule gets its own agent instruction. `confirmPendingCorrection(USER_SCOPE_PROJECT, id)` works only for the owner (the agent channel is refused as before), through the trusted `userScopeOnly` origin, which returns before any project-side write. |
| `packages/core/src/tools-logic/session-start.ts` (+98/−12) | One project snapshot plus one user snapshot (only if enabled), tagged by the scope they were read from (`tagScope`) and deduplicated by distilled rule identity, with user records first (`dedupeByRuleIdentity`). **Every** active P0 of both scopes is shown, with no cap (the old cap of 10 is gone). Up to 10 P1s go into `advisory_rules` (rule only), the rest into `rules_more`. `retrieved` is recorded for P0s and shown P1s, each in its own ledger (`_user` or the project), still behind the existing once-per-session and once-per-day guards and the A/B-OFF gate. User pending proposals are counted, never shown. Advisory rules make a project non-empty. `scope: "user"` appears on slim/advisory rules from the user scope. **Fix 3 did not change this file.** |
| `packages/core/src/tools-logic/session-start-render.ts` (+20/−2) | `ADVISORY_HEADER`, `scopeMarker` (`"(all projects) "`). The new `advisory_rules` section comes right after HARD RULES at rank 2 (droppable under the byte cap; HARD RULES stay rank 0). Advisory lines are bounded to 160 chars, plus a `… +N more` line. |
| `packages/core/src/index.ts` (+11/−1) | Exports `USER_SCOPE_PROJECT`, `isUserScopeProject`, `userSubPath`, `userScopeEnabled`, `ADVISORY_HEADER`, `scopeMarker`. |
| `packages/mcp-server/src/tools/check.ts` (+2/−1) | Tool description and zod schema gain `human_correction.scope`. |
| `packages/mcp-server/src/tools/session-start.ts` (+12/−2) | `formatVerbose`: scope marker on P0s, an advisory block, and the advisory fields left out of the context JSON. |
| `apps/tray/src/view.ts` (+4/−2) | `parseMemory` recognises the 📎 advisory header (its P1 lines parse like HARD RULES), and 📎 counts as a section start. |

### Tests: new
| File | Cases |
|---|---|
| `packages/core/test/user-scope-rules.test.mjs` (new) | (a) owner gate, (b) activation, (c) containment, (d) tenant isolation, (e) the `project` argument cannot address the user scope, (f) local opt-in, (g) project scope unchanged and unknown scope refused, (h) duplicates merge. |
| `packages/core/test/session-start-user-rules.test.mjs` (new) | Hosted cross-project rules, tenant isolation, all P0s with no cap (25 P0s, also under a 2048-byte cap), the advisory cap / `rules_more` / dedupe, per-scope `retrieved` ledgers, pending counts, local opt-in (user/ untouched, never created), A/B OFF. |
| `packages/core/test/session-start-render.test.mjs` | **Additions only**: one new case for the scope marker and the advisory block. No existing assertion changed. |
| `apps/tray/test/view.test.mjs` | **Additions only**: two new cases (the "(all projects)" text with its tier still parsed; the advisory block). No existing assertion changed. |

### Pre-existing tests edited, and why
1. **`packages/core/test/session-start-single-scan.test.mjs`** (fix 3, this report). Case 1's setup stamps `last_retrieved` = today on the P1 fillers. Reason: since v3.6 P1s are surfaced, so the same `recordOutcome` neutralisation that case already applied to its P0 must apply to them, or the case counts the out-of-scope locked section instead of derivation. The `=== 2` assertions in both cases are unchanged, and three cases were added (§2).
2. **`packages/core/test/session-start-injection.test.mjs`** (earlier Wave 2A pass). In "realistic load", the 8 seeded P1s now surface as `advisory_rules`. The test now:
   - asserts that the block holds all 8, has no `rules_more`, and is rule only;
   - bounds that block on its own at ≤ 1220 serialized chars;
   - applies the unchanged **1500-token** bar to the payload **without** the advisory block.
   This is a change in measurement scope, so see §5.1.

`packages/core/test/session-start-alignment-freshness.test.mjs` is **unchanged** and passes. A first-exposure P0 still yields non-null alignment.

## 5. Notes for the verifier

1. **Token bar (decision needed, not changed by me).** The injection test logs `payload: 5138 chars ≈ 1285 tokens (+ advisory_rules 977 chars, total 6133)`. Measured the old way (the whole JSON), the realistic-load payload is 6133 / 4 ≈ **1534 tokens, over the 1500 bar** the original assertion enforced. The current test passes only because an earlier Wave 2A pass excluded the new block from the bar and gave it its own ≤ 1220-char bound. That is arguably a weakening of an existing assertion. I left it as I found it because the brief limits fix 3 to the single-scan regression, but the owner or Fable should confirm it. The alternatives are: raise the documented bar with a new total, tighten `ADVISORY_RULE_MAX` / `ADVISORY_RULES_MAX`, or keep the split.
2. **First-exposure cost is real and by design.** Each rule shown for the first time on a day costs `recordOutcome`'s scans (2 today: the locked lookup plus `regenerateCorrectionsIndex`). With up to 10 P1s now shown, a project's first session_start of the day can cost up to 2 × (P0s + 10) extra scans, once per rule per day. On the hosted/MCP path these run in deferred bookkeeping, not inside the read's critical path. Case C pins this cost so it cannot grow silently. Reducing it would mean changing `recordOutcome`, which is out of scope here.
3. **The new cases were not mutation-tested.** I did not temporarily break `session-start.ts` to watch the three new cases fail. Their discriminating power rests on construction: case B's unstamped user rule would add `_user` scans if the scope were read, and case A asserts the user rules surfaced. Case 1's 10-scan failure was observed directly before the fix.

FEEDBACK_HINTS: Root cause was the expected one: v3.6 shows active P1s, so each first `retrieved` recordOutcome added 2 scans (5 P1 × 2 = 10). Derivation already read each scope exactly once, so fix 3 only touches the test (stamped P1s plus three new cases); session-start.ts and storage are unchanged. Every step of the `npm test` chain plus the tray suite exits 0 (3331 tests, 0 fail, 6 Windows-platform skips), but each step ran separately because the full chain exceeded the tool time limit. Before merge, decide whether the injection test's split token bar is acceptable: the full realistic-load payload is ≈1534 tokens, over the old 1500 bar.
