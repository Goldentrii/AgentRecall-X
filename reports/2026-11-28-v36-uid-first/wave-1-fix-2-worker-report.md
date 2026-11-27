# AgentRecall-X v3.6 Wave 1 — Worker Report (wave-1-fix-2, covers all of Wave 1)

- Worktree: `F:\Projects\arx-v36-worktree`, branch `feat/v3.6-uid-first`. Base: `0958eef` (release 3.5.4).
- Worker: claude-opus-5-5. Nothing committed, pushed or published. No `package.json` version touched.
- Status: **GREEN**. Build, lint, workspace tests and the tray test all exit 0. No escalation.

---

## 1. wave-1-fix-2: the three review findings

| # | Finding | Fix | File |
|---|---------|-----|------|
| 1 | Encoding damage: `import-memory.ts` had been re-saved through a cp1252 round trip, which turned three characters into mojibake | Restored line 2 `import-memory.ts — "Import memory"` (U+2014), line 8 `(multipart.ts → tar-import.ts)` (U+2192) and line 397, the user-facing 422 message `(projects/<name>/… and the awareness, identity and insight files)` (U+2026). The file is UTF-8 without BOM and LF only; no other line changed. `git diff` of this file now shows **only** the `countAlwaysFollow` hunk and its docblock. | `packages/mcp-server/src/http/import-memory.ts` |
| 1b | Regression guard | The existing test "replace with an archive that holds no memory files changes nothing" (the 422 "Nothing to import" path, reusing `startEnv`/`tarOf`) now also checks that the page contains `projects/&lt;name&gt;/… and the awareness, identity and insight files` and does **not** contain `â`. The page HTML-escapes the message (`message()` in site.ts), so the escaped form is what it actually renders; the test passes against that. The mojibake form would have failed both checks. | `packages/mcp-server/test/hosted-import.test.mjs` |
| 2 | Docblock placement: `/** Does a path segment stay safe on every common file system? */` sat above `USER_DIRS`, `USER_JSON_RE` and `isUserFile` instead of above `segmentOk` | Moved the docblock down so it sits directly on `segmentOk`. `USER_DIRS`, `USER_JSON_RE` and `isUserFile` keep their own comments and now come after `isRuleFile`, ahead of that docblock. No code change. | `packages/mcp-server/src/http/tar-import.ts` |
| 3 | Inaccurate header: `Never request content, arguments, IPs or tokens.` | Replaced with: "No request content, IPs or tokens are stored; of a tool call's arguments, only the project slug (as the session-window key)." This is what is actually stored: `observe()` reads `arguments.project` (stored as the window key) and `session_end`'s `session_ref`, which is only compared and never stored. | `packages/mcp-server/src/http/activity.ts` |
| 4 | Stray verifier artefact | Deleted `.wave1-test.log` at the repo root. | (removed, untracked) |

---

## 2. All Wave 1 changes, file by file

### packages/core
- **`src/storage/session.ts`**: In tenant scope, idempotency keys (`root::sid::project`) go into **separate**, insertion-ordered, capped stores: `tenantStartClaims` (Set, max `TENANT_START_CLAIMS_MAX = 4096`) and `tenantEndCache` (Map, max `TENANT_END_CACHE_MAX = 1024`). The oldest entry is evicted first, and a claim or set moves its key to the newest end. New exports: `idempotencyStateSize()`, plus the two caps. `resetIdempotencyState()` clears all four stores. The local (stdio) Set/Map path is untouched.
- **`src/types.ts`**: Adds `TenantContext.sessionRef?: string`. `withTenant` validates it with `TENANT_SID_RE` and throws on a bad value, since that would be a server bug. New `requestSessionRef()`.
- **`src/index.ts`**: Exports `requestSessionRef`, `idempotencyStateSize`, `TENANT_START_CLAIMS_MAX` and `TENANT_END_CACHE_MAX`.
- **`src/tools-logic/session-start.ts`**: New `hostedEmptyState(slug, staged)`, which tells the agent to put rules through `check` with a structured `human_correction {rule, why, applies_when}` and never through `remember`. There is a staged (owner-gate) wording and a direct one. It is one line and keeps the `No memory yet for <slug>: ` prefix. Its docblock sits below `continuityHeaderText` (fix-1). `SessionStartResult.session_ref` is set only when the tenant has a `sessionRef`; there is no key at all otherwise.
- **`src/tools-logic/session-start-render.ts`**: Appends `   session_ref: <ref>` to the FIRST header line only, in both modes, and only when present. Local output is byte-identical.

### packages/mcp-server
- **`src/http/activity.ts`**: Adds `SESSION_IDLE_MS` (30 min), `SESSION_REF_MAX_AGE_MS` (24 h), `SESSION_PROJECTS_MAX` (6), `SESSION_WINDOWS_MAX` (2), `SessionWindow`, `ActivityEntry.sessions` and `deriveSid()`. The sid is the first 32 hex of sha256 over `ar-sid-v1`, uid, key, project and start, NUL-joined.
  - `observe()` now also returns `project` (trimmed, lowercased, `PROJECT_RE`; `auto` gives undefined) and, for `session_end` only, `sessionRef` (32 hex). Both come from the first `tools/call` with a known tool name.
  - New `sessionFor(uid, key, project, ref?)` never throws and picks a window in this order: a matching stored ref younger than 24 h; else the newest window idle ≤ 30 min; else a new window.
  - `parseSessions` drops malformed persisted data, `capSessions` enforces the caps, and `record()` keeps existing windows.
  - Header comment updated (fix-2: truthful argument sentence).
- **`src/http/serve.ts`**: A request with tool calls uses `sid = sessionFor(uid, key, obs.project ?? HOSTED_DEFAULT_PROJECT, obs.sessionRef)` and passes `sessionRef = sid` to `withTenant`. If that returns null, or the request has no tool call, it keeps `randomUUID()` and sets no sessionRef.
- **`src/tools/session-end.ts`**: Adds an optional `session_ref` input (`z.string().optional()`, so a bad value never rejects the save) with a description. The JSON payload gets `session_ref: requestSessionRef()`, which is undefined and therefore absent outside a tenant scope with a ref.
- **`src/http/tar-import.ts`**: Directories `user`, `user/corrections` and `user/corrections/_pending` are allowed. The only allowed files are `user/habits.json`, `user/corrections/<name>.json` and `user/corrections/_pending/<name>.json`; anything else under `user/` is classed `type`. `isRuleFile` is true for every `user/` path. Header comment updated, and the docblock is back on `segmentOk` (fix-2).
- **`src/http/import-memory.ts`**: `countAlwaysFollow` also counts active p0 files in `user/corrections/` (excluding `_`-prefixed files), and still works when there is no `projects/` directory. Encoding restored (fix-2).

### apps/tray
- **`test/fixtures/session-start-empty.txt`**: Line 4 now has the new staged empty-state sentence for slug `main`.
- **`test/view.test.mjs`**: New test: `AgentRecall — main   session_ref: <32 hex>` parses as project `main` with `other` empty. `apps/tray/src/view.ts` is unchanged.

### docs
- **`docs/hosted-server.md`**: The "Your agents" paragraph now describes the stored session windows accurately. The Allowlist and "Always-follow rules are opt-in" paragraphs list the exact `user/` paths and the `user/corrections` p0 count.

---

## 3. Pre-existing tests that were edited, and why

| Test file | Test | Edit | Why |
|-----------|------|------|-----|
| `packages/core/test/first-run-texts.test.mjs` | "empty memory" hosted loop (cards + full) | Byte cap raised from `<= 320` to `<= 420`. Added assertions: `check`, `human_correction {rule, why, applies_when}`, no `save each with remember`, `Do not save rules with remember`, `owner approves`, `Ask the user which rules`, the `No memory yet for main: ` prefix, one line. Existing assertions (`remember`, `session_end`, no `ar identity`/`bootstrap_scan`) kept. | The brief changed the wording (rules go through `check`, not `remember`), and the new sentence is longer. The brief set the 420-byte cap. |
| `apps/tray/test/fixtures/session-start-empty.txt` | fixture used by "empty account: fresh, nothing to show…" | Line 4 replaced with the new staged sentence | The fixture mirrors real `session_start` output; the old sentence no longer exists. |
| `packages/mcp-server/test/hosted-activity.test.mjs` | file header imports only | `before` added to the `node:test` import; `net` and `createHash` imported; `observe`, `deriveSid`, `SESSION_IDLE_MS` and `SESSION_REF_MAX_AGE_MS` imported from dist. No existing test body changed. | Needed by the new session-window unit and e2e suites. |
| `packages/mcp-server/test/hosted-import.test.mjs` | "replace with an archive that holds no memory files changes nothing" | **Added** two assertions (escaped `projects/&lt;name&gt;/…` text present; no `â`). Nothing removed. | fix-2 regression guard against the mojibake coming back. |

No existing assertion was weakened or deleted, apart from the documented 320→420 byte cap above. `hosted-server.test.mjs` and `hosted-site.test.mjs` show `M` in `git status` but have **no content diff** (`git diff` is empty; `core.autocrlf=true` stat artefact). They were not touched in this phase.

## 4. New tests (all passing)
- core `first-run-texts`: hosted without the owner gate (exact "record" wording); hosted behind the gate (exact "propose" wording); `derived session ref (v3.6)` ×3 (header tail in both modes; no key or tail without a ref and locally; a malformed sessionRef throws).
- core `lifecycle-idempotency`: 10,000 random tenant sids stay within both caps; a stable sid claims once and returns its cached session_end, and a different tenant root shares nothing; local behaviour is unchanged and uncapped.
- mcp-server `hosted-activity`:
  - observe ×3.
  - session windows ×8: sid derivation; reuse vs different project, credential or uid; 31 min idle starts a new window; ref is scoped to uid + credential + project and expires after 24 h; caps; only project, start, last and sid are stored; malformed data is dropped; `sessionFor` never throws.
  - e2e ×5: same ref within a window; +31 min gives a new ref while the old ref still echoes; forged, other-credential, other-user, expired and garbage refs are ignored and the save still succeeds; the activity file holds no request content; schema check.
- mcp-server `hosted-import`: user/ `classifyPath` matrix; user/ box off vs ticked; `countAlwaysFollow` over user/corrections; the download contains the user/ paths; the 422 page encoding assertion (fix-2).
- tray `view.test`: a `session_ref` header tail parses correctly.

## 5. Commands run (this phase) and results

| Command | Result |
|---------|--------|
| `git diff -- packages/mcp-server/src/http/import-memory.ts` (before fix) | 3 mojibake hunks + countAlwaysFollow hunk |
| `git diff -- packages/mcp-server/src/http/import-memory.ts` (after fix) | **only** the countAlwaysFollow hunk (docblock + body) |
| encoding probe (node) on the 4 context files | all: no BOM, 0 CR, 0 `â` |
| `npm run build` | exit 0 (core, mcp-server incl. copy-site-assets, sdk, cli) |
| `node --test --test-name-pattern="holds no memory files" packages/mcp-server/test/hosted-import.test.mjs` | 1/1 pass (confirms the escaped form is what renders) |
| `node --test packages/mcp-server/test/hosted-import.test.mjs packages/mcp-server/test/hosted-activity.test.mjs` | 79 tests, 79 pass, 0 fail |
| `npm run lint` | exit 0 (tsc --noEmit for core, mcp-server, sdk, cli) |
| `npm test` (via node spawnSync, summary lines tallied) | **exit 0**; 7 runner summaries; 3275 tests, 3269 pass, **0 fail**, 0 cancelled, 6 skipped (platform-gated skips that already existed), 0 todo |
| `node --test apps/tray/test/view.test.mjs` | 19 tests, 19 pass, 0 fail |
| `git grep -n -I -e "\u00e2\u20ac" -- packages apps docs/hosted-server.md` (exact code points via node spawnSync) | exit 1, no output (no matches) |
| `git diff --check -- packages/mcp-server` | clean |
| `.wave1-test.log` exists? | `false` (deleted) |

The build, lint and test runs passed first time; no fix attempts were needed.

## 6. Files changed in wave-1-fix-2
- `packages/mcp-server/src/http/import-memory.ts`: 3 characters restored (lines 2, 8, 397)
- `packages/mcp-server/src/http/tar-import.ts`: docblock moved onto `segmentOk`
- `packages/mcp-server/src/http/activity.ts`: header sentence corrected
- `packages/mcp-server/test/hosted-import.test.mjs`: 422-page encoding assertions added
- `.wave1-test.log`: deleted
- `reports/2026-11-28-v36-uid-first/wave-1-fix-2-worker-report.md`: this report

Cumulative Wave 1 diff (`git diff --stat`): 17 files, +836 / −28, all within packages/core, packages/mcp-server, apps/tray/test(/fixtures) and docs/hosted-server.md. Untracked and not by this worker: `docs/proposals/2026-11-27-fable-5-2-agent-first-architecture.md` and the `reports/` briefs.

## 7. Notes for the verifier
- On Windows `cmd`, `%ERRORLEVEL%` after `&` is expanded at parse time, and a literal `â€` passed through the console codepage may be mangled. Run the SUCCESS_WHEN `git grep` with exact code points (e.g. `node -e` + `spawnSync('git',['grep',…,'\u00e2\u20ac',…])`) to get a reliable exit code.
- `findstr` cannot match the `ℹ` summary lines of `node --test`; tally them from captured output instead.

FEEDBACK_HINTS: The mojibake came from an editor or tool re-saving a UTF-8 file through cp1252. Consider a CI guard (`git grep -I -e "\u00e2\u20ac"` over packages/apps/docs, or a node check for U+00E2 followed by U+20AC/U+2020) and an `.editorconfig` `charset = utf-8`. Briefs that name Windows verification commands should give codepage-safe forms (node spawnSync), because cmd `%ERRORLEVEL%` and console codepages give false results. The `core.autocrlf=true` stat-dirty entries (`hosted-server.test.mjs`, `hosted-site.test.mjs`) are not real changes and can be cleared with `git add --renormalize` or `git update-index --refresh` before commit.
