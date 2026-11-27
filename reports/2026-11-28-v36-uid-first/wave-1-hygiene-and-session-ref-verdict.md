# wave-1-hygiene-and-session-ref — Fable 5.2 Verification Verdict

**Wave 1 verdict: PASS** (verified on disk by the verifier, not from worker reports; 3 dispatches: initial run stopped after 6 core files, fix-1 completed the rest, fix-2 closed 3 review findings).
- `npm run build`, `npm run lint`: exit 0. `npm test`: exit 0 (core 2272, mcp-server 617, sdk 42, cli 314, scripts 4/5/15; 0 fail). `node --test apps/tray/test/view.test.mjs`: 19/19.
- Item 1 (Map leak): tenant keys in capped stores; test drives 10,000 random sids and asserts sizes equal the caps; same sid under another tenant root shares nothing; local store unchanged.
- Item 2 (first-run text): exact staged / non-staged strings asserted; keeps the `No memory yet for <slug>: ` prefix and one line (tray parser unchanged).
- Item 3 (session identity): unit + in-process e2e with injected clock: same credential+project -> same ref; other project/credential/uid -> different; +31 min -> new; old ref re-attaches; forged, foreign, expired and 5000-char refs ignored and the save succeeds; activity file holds only slug, times, sid.
- Item 4 (user/**): classification incl. traversal, extra depth, wrong extension; box off -> 3 skipped; box ticked -> imported and counted; download contains the three user/ paths (export already walks the tenant, no code change needed).
- Review findings fixed before commit: cp1252 mojibake in import-memory.ts (one user-facing string, now guarded by a test), two orphaned JSDoc blocks, an untrue "never arguments" header line.
- No package.json or lockfile change. `hosted-server.test.mjs` and `hosted-site.test.mjs` show ` M` in status but have no content diff.
- Known limits, by design: two conversations on one credential+project inside 30 min share a session; `auto` maps to `main` for the sid until Wave 3 routing; hosted session_start/session_end are now idempotent across requests within a window (previously never).
- Verifier slip: I left `.wave1-test.log` in the worktree via output redirection; removed in fix-2, redirection not used since.
