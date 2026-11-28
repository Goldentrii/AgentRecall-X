# Wave 2B-2 — user-scope round trip (Download my memory → Import memory): worker report

Branch `feat/v3.6-uid-first`, worktree `F:\Projects\arx-v36-worktree`. Brief: `wave-2b-2-user-scope-roundtrip-brief.md`.

> **Provenance of this report.** The run that did the Wave 2B-2 implementation stopped while verifying it. It did not
> write this report. It left a scratch directory (`.w2b2-scratch/`) in the worktree and a **hand-edited
> `packages/mcp-server/dist/http/tar-import.js`**. The verifier has since rebuilt cleanly. Wave 2B-3 (cleanup) wrote this
> report: it read the source diff, re-ran the scratch probe against a fresh build, then deleted the scratch directory and did
> `npm run clean && npm run build`. **All totals below come from that clean build in the 2B-3 run. None are copied from the
> earlier run's logs.** The dist file is now plain `tsc` output again: `dist/http/tar-import.js` contains
> `USER_CORRECTIONS_FILE_RE` and no hand edits.

## (a) Every file core writes under `<root>/user/`, and the function that writes it

Core reaches the user scope only through the sentinel project `USER_SCOPE_PROJECT = "_user"` (`storage/paths.ts`).
`projectSubPath("_user", "corrections")` resolves it to `<root>/user/corrections/` and checks the result with
`assertInsideRoot` against both the root and `<root>/user/`. Every writer below takes that path.

| File under `<root>/user/` | Written by (core) | Observed in the real hosted flow |
|---|---|---|
| `corrections/<date>--<slug>[-<idhash8>].json` (active rule record, `scope: "user"`) | `writeCorrection` (`storage/corrections.ts`) → `writeRecordAtomic`. It is rewritten in place by `recordOutcome`, `retractCorrection`, `setCorrectionTier` and `runOutcomesRebuild` (apply), all through `writeRecordAtomic` | yes, after the owner approves |
| `corrections/_index.md` | `regenerateCorrectionsIndex` (corrections.ts). Called after every record write above | yes, after approve |
| `corrections/_outcomes.jsonl` | `recordOutcome` (corrections.ts) appends with `fs.appendFileSync`. session_start sends a user rule's outcome to the `_user` ledger (`session-start.ts`: `c.scope === "user" ? USER_SCOPE_PROJECT : slug`); the row is written by deferred bookkeeping on the next write tool call | yes, after session_start + the next write call |
| `corrections/_rejected.jsonl` | `logRejectedCorrection` (corrections.ts), called from `writeCorrection` when the capture gate rejects the text | reachable in source (`writeCorrection("_user", …)` with gate-rejected text); **not produced in the probe**, because a user-scope proposal is validated before staging |
| `corrections/_pending/<date>--<slug>-<digest32>.json` (staged row, `scope: "user"`) | `stagePendingCorrection` (`storage/pending.ts`) → `writeRecordAtomic`. Removed by `resolvePendingCorrection` / `prunePending` | yes, after `check` with `human_correction.scope: "user"` |
| `corrections/_pending/_rejected.jsonl` | `logPendingRejection` → `appendAuditLine` (pending.ts). Written on review reject, hard noise, TTL expiry, cap eviction, a superseded partial and a refused id collision | yes, after reject on /review |
| `corrections/_pending/_resolved.jsonl` | `resolvePendingCorrection(…, "promote")` → `appendAuditLine` (pending.ts) | yes, after approve on /review |

Transient files are written in the same directories and then renamed away. They are never left behind on success, and the
import refuses them on purpose (they are in the "type" table of the classification test):
- `writeRecordAtomic` writes `<file>.tmp.<pid>.<ms>`
- `regenerateCorrectionsIndex` writes `_index.md.tmp-<8 hex>`
- the rotation in `logRejectedCorrection` writes `_rejected.jsonl.tmp.<pid>.<ms>`

The rotation in `appendAuditLine` rewrites the file in place.

These are **not** written under `user/`:
- `user/habits.json`: the import has admitted it since Wave 1, but no writer exists in `packages/`. A search for `habits`
  found it only in `tar-import.ts` and its test.
- `_ab_arms.jsonl`: `ab-experiment.ts` keys it by project slug. session_start uses `USER_SCOPE_PROJECT` only to read
  records, to list pending rows and to pick the outcome ledger.
- lock files: `withLock` creates `<root>/.lock-<name>`, at the root.

**Probe, re-run in the 2B-3 run** against a freshly built server. This was the deleted scratch probe: an in-process server
with the GitHub mock and an agent token, checking the user directory of tenant `gh-900`. Its output:

```
-- after propose:              corrections/_pending/2026-11-28--never-force-push-to-the-shared-f1c519408639209c9c24c3622fbf45e5.json
   approve 303
-- after approve:              corrections/2026-11-28--never-force-push-to-the-shared-branch-without.json, corrections/_index.md, corrections/_pending/_resolved.jsonl
   all projects in ss: true
-- after session_start:        (unchanged: the outcome is queued)
-- after remember (flush):     + corrections/_outcomes.jsonl
   reject 303
-- after reject:               + corrections/_pending/_rejected.jsonl
-- after a project-scope noise string: (unchanged: project scope never writes under user/)
```

## (b) What changed in `packages/mcp-server/src/http/tar-import.ts`

Policy changes:
- `USER_JSON_RE = /^[^/]+\.json$/` is replaced by `USER_CORRECTIONS_FILE_RE = /^[^/]+\.(?:json|jsonl|md)$/`. The
  match is case-sensitive: lower case only.
- `isUserFile` admits:
  - `user/habits.json`;
  - a single-level file directly in `user/corrections/` or `user/corrections/_pending/` that matches the regex.

  Everything else under `user/` is still `type`: deeper paths, other names directly in `user/`, other or upper-case
  extensions, temp files. Dotfiles are refused earlier in `classifyPath` (any segment starting with `.`).
- `isRuleFile` is unchanged: `segs[0] === "user"` → rule file. Every admitted `user/` file, the ledgers and `_index.md`
  included, is therefore skipped and counted unless the owner ticks the rules box.
- `USER_DIRS` is unchanged. No path rule or limit was relaxed: traversal, control characters, reserved names,
  case-fold collisions, wrapper consistency, length and depth are all untouched.

Comment changes:
- the header comment, the `isRuleFile` comment and the `isUserFile` comment now state the new rule;
- a new doc comment on the regex lists the core files it exists for.

`git diff` of this file: +22 / −10 lines, all in the doc comments, the regex constant and the two `isUserFile` return
lines. `import-memory.ts` and `export-tar.ts` were not changed. The task's other file was `docs/hosted-server.md`: the
Allowlist and "Always-follow rules are opt-in" paragraphs now describe the user/ rule exactly as implemented.

## (c) Pre-existing tests in `hosted-import.test.mjs` that were edited, and why

Both are in `describe("import — rules are opt-in, digests never")`. No assertion was deleted or weakened, and every edit
follows from the verdict change the brief asked for.

1. **`classifyPath: only the exact user/ paths pass, all as rule files; traversal, extra depth and wrong extensions do not`**
   - Two paths moved from the refused-as-`type` list to a new must-pass-as-rule-file list:
     `"user/corrections/a.md"` and `"user/corrections/a.jsonl"`. Reason: Wave 2B-2 deliberately changes their verdict;
     single-level `.md` / `.jsonl` in `user/corrections/` are now user-scope rule files.
   - The test was extended, not weakened:
     - more must-pass paths: the five core ledger/index names, `_pending/a.md`, `_pending/a.jsonl`, and two wrapped paths;
     - more refused-as-`type` paths: other extensions, upper and mixed case, temp-file names, names directly in
       `user/`, deeper paths, `_pending/_pending/`, `_archive/`, dotfiles;
     - more refused-as-`path` cases: traversal, backslash, absolute, `//`, control characters, reserved names, trailing
       dot or space, illegal characters, an over-long segment, a trailing slash on a file;
     - two wrapper-consistency asserts for a `.jsonl` user path.
   - The existing `path` loop now labels its failures with `JSON.stringify(p)` so control characters are readable. The
     assertion is the same.
2. **`user/ rules: box off → skipped and counted; box ticked → imported and counted as always-follow`**
   - Box off: the expected skipped-rules count `3` → `4`. The fixture `USER_ARCHIVE` contains `user/corrections/a.md`,
     which is now a rule file (skipped and counted) instead of a refused path.
   - The `/left out/` message text changed from "extra-depth / wrong-extension" to "extra-depth / wrong-place", because a
     `.md` there is no longer a wrong extension. The regex assertion is the same.
   - Box ticked: the expected tenant snapshot gains `"user/corrections/a.md"`.

   The fixture still has refused `user/` entries (`user/corrections/deep/x.json`, `user/notes.md`,
   `user/../escape.json`), so the left-out and no-escape asserts still test something.

## (d) New tests, by name

New `describe("import — the user scope round-trips through download and import")`:

**Shared setup.** The `before` hook drives the real flow for user A (`gh-301`):
- three `check` calls with `scope: "user"`;
- owner approve and reject on `/review`;
- `session_start` in `alpha`, which renders `(all projects)`;
- a write call that flushes the outcome row.

It then asserts A's `user/` is exactly one record + `_index.md` + `_outcomes.jsonl` + one waiting row +
`_pending/_rejected.jsonl` + `_pending/_resolved.jsonl`. Finally it downloads, and asserts the archive holds every file of
A's `user/`, byte-identical.

The tests:
1. `every user/ entry of the download is admitted, as a rule file; no user/ entry would be refused`
2. `add mode with the rules box: B's user/ is byte-identical to A's, nothing of it refused, and B's agent gets the rule in another project`
   - B's `session_start` in project `gamma` contains `(all projects) <rule>`; the rejected proposal is absent.
   - The refused count in the log equals the policy's refusals outside `user/`; no `user/` sample is shown.
   - "1 always-follow correction is now active".
3. `add mode WITHOUT the box: nothing under user/ is created, every user/ file is counted as a skipped rule, and C's agent never gets it`
4. `replace mode with the box over a user who has a different user rule: D's user/ becomes A's, the old tree is in trash`
   - D's old `user/` files are byte-identical in `_server/trash/gh-304-<ts>/`.
   - D's `session_start` shows A's rule and not D's old one.

The classification additions listed in (c)1 are the brief's step-4 table; they extend the existing test rather than add a
new one.

## Verification (2B-3 run, clean build)

Steps:
- `npm run clean` → `npm run build` (exit 0) → `npm run lint` (exit 0);
- every step of the root `npm test` chain, run one by one;
- `node --test apps/tray/test/view.test.mjs`.

Observed node:test totals:

| Step | Exit | Tests | Pass | Fail | Skipped |
|---|---|---|---|---|---|
| `npm test -w packages/core` | 0 | 2312 | 2310 | 0 | 2 |
| `npm test -w packages/mcp-server` | 0 | 632 | 628 | 0 | 4 |
| `npm test -w packages/sdk` | 0 | 42 | 42 | 0 | 0 |
| `npm test -w packages/cli` | 0 | 314 | 314 | 0 | 0 |
| `node --test scripts/eval/cards-at-cap-fixture.test.mjs` | 0 | 4 | 4 | 0 | 0 |
| `node --test scripts/sync-readme.test.mjs` | 0 | 5 | 5 | 0 | 0 |
| `node --test scripts/listings-drift.test.mjs` | 0 | 15 | 15 | 0 | 0 |
| `node --test apps/tray/test/view.test.mjs` | 0 | 21 | 21 | 0 | 0 |

**0 failures, 0 cancelled.**

A targeted run of `packages/mcp-server/test/hosted-import.test.mjs` passed: 59 tests, 59 pass, 0 fail. All four
round-trip tests and both edited tests are shown as ✔.

## Note on scope versus the brief's SUCCESS_WHEN

In the working tree, `packages/core/src/storage/corrections.ts` and `pending.ts` differ from HEAD. Those diffs are only
the Wave 2A `scope: "user"` stamping (`isUserScopeProject` import, the `scope?: "user"` fields, the stamping lines). They
are not Wave 2B-2 changes. For this wave, the diff touches `tar-import.ts`, `hosted-import.test.mjs` and
`docs/hosted-server.md`.
