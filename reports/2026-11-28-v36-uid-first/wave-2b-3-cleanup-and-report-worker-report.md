# Wave 2B-3 — cleanup and report: worker report

Branch `feat/v3.6-uid-first`, worktree `F:\Projects\arx-v36-worktree`. Brief: `wave-2b-3-cleanup-and-report-brief.md`.
This was housekeeping only. No file under `packages/`, `apps/` or `docs/` was edited. No dist file was hand-edited. No
package version was touched. Nothing was committed or pushed.

## What was done

1. **Read the CONTEXT files in full**:
   - the wave-2b-2 brief, `tar-import.ts` and `hosted-import.test.mjs`;
   - `pending.ts`;
   - `corrections.ts`: every write path read (records, `_index.md`, `_outcomes.jsonl`, `_rejected.jsonl`), the rest
     scanned;
   - the git diffs of those files and of `docs/hosted-server.md`.
2. **Reused the scratch findings, then removed them.** `.w2b2-scratch/` held `probe.mjs`, `run-tests.mjs`,
   `baseline.diff`, `hashes.csv` and `logs/step-0..7.log`.
   - It had no saved probe output, so `probe.mjs` was **re-run in this run** against the current build. Its output (the
     files core writes under `user/`) is in the wave-2b-2 report, section (a).
   - The old step logs were only used as context. None of their numbers are reported anywhere.
   - Then `.w2b2-scratch/` was deleted (`Test-Path` → `False`).
   - The probe deletes its own temp data directory (`fs.rmSync` of its `ar-probe-*` dir under the OS temp directory) at
     the end of the script.
3. **Wrote `reports/2026-11-28-v36-uid-first/wave-2b-2-user-scope-roundtrip-worker-report.md`** with:
   - (a) every file core writes under `<root>/user/` and its writer function, plus the observed probe output;
   - (b) the `tar-import.ts` change;
   - (c) the two pre-existing tests that were edited, with reasons;
   - (d) the four new round-trip tests by name;
   - the per-step totals from the clean build;
   - a plain statement that an earlier run left `dist/http/tar-import.js` hand-edited.
4. **Clean build and full verification**:
   - `npm run clean` and `npm run build`: exit 0.
   - A check of `dist/http/tar-import.js` after the build shows it is `tsc` output carrying `USER_CORRECTIONS_FILE_RE`.
   - `npm run lint`: exit 0.
   - Every step of `npm test` and the tray test were run one by one.
   - Totals were read from node:test's `ℹ` summary lines, in memory; no log files were written.

## Files changed by this task

- **Added:** `reports/2026-11-28-v36-uid-first/wave-2b-2-user-scope-roundtrip-worker-report.md`
- **Added:** `reports/2026-11-28-v36-uid-first/wave-2b-3-cleanup-and-report-worker-report.md` (this file)
- **Deleted (untracked):** `.w2b2-scratch/` and everything in it
- **Regenerated, not edited:** `packages/*/dist/**` and the `*.tsbuildinfo` files, through `npm run clean && npm run build`.
  These are build outputs and are ignored by git.

No tracked file changed. `git diff --stat` before this task and after it is the same set of 24 files, line for line:
`24 files changed, 1295 insertions(+), 112 deletions(-)`, from `apps/tray/src/view.ts` to
`packages/mcp-server/test/hosted-review.test.mjs`.

## Test output summary (observed in this run, clean build)

| Step | Exit | Tests | Pass | Fail | Cancelled | Skipped |
|---|---|---|---|---|---|---|
| `npm test -w packages/core` | 0 | 2312 | 2310 | 0 | 0 | 2 |
| `npm test -w packages/mcp-server` | 0 | 632 | 628 | 0 | 0 | 4 |
| `npm test -w packages/sdk` | 0 | 42 | 42 | 0 | 0 | 0 |
| `npm test -w packages/cli` | 0 | 314 | 314 | 0 | 0 | 0 |
| `node --test scripts/eval/cards-at-cap-fixture.test.mjs` | 0 | 4 | 4 | 0 | 0 | 0 |
| `node --test scripts/sync-readme.test.mjs` | 0 | 5 | 5 | 0 | 0 | 0 |
| `node --test scripts/listings-drift.test.mjs` | 0 | 15 | 15 | 0 | 0 | 0 |
| `node --test apps/tray/test/view.test.mjs` | 0 | 21 | 21 | 0 | 0 | 0 |

Targeted run of `packages/mcp-server/test/hosted-import.test.mjs`: 59 tests, 59 pass, 0 fail. This includes the four tests
in `import — the user scope round-trips through download and import`.

There were no failures, so step 5's fix loop was not needed and nothing was escalated. This task adds no tests.

## Worktree state at the end

`git status --short --untracked-files=all`:
- `M` for the same 24 tracked files as before;
- untracked: `packages/core/test/session-start-user-rules.test.mjs`, `packages/core/test/user-scope-rules.test.mjs`,
  and `reports/2026-11-28-v36-uid-first/*.md` (the briefs, the earlier worker reports and the two reports above).

`.w2b2-scratch/` is gone. There is no untracked path outside `packages/core/test/` and `reports/`.

FEEDBACK_HINTS: Running the root `npm test` chain step by step needs a summary that does not depend on the shell. A PowerShell `Select-String` on the `ℹ` glyph returned nothing because of console encoding, so an inline `node -e` wrapper was used; a small committed `scripts/test-summary.mjs` would make this repeatable without a scratch directory. Briefs that say "reuse the probe output" should ask the earlier worker to save it in the report, not in a scratch directory: here the output had to be regenerated. The brief's SUCCESS_WHEN for 2B-2 ("diff changes only tar-import.ts, hosted-import.test.mjs, docs") is hard to check while the Wave 2A core diffs to corrections.ts/pending.ts are still uncommitted in the same worktree; committing per wave, or recording a per-wave baseline diff, would make it checkable.
