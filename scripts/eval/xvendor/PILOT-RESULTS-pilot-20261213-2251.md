# Cross-vendor correction pilot: results (pilot-20261213-2251)

n = 1 trial per rule per cell (3 rules per cell). Counts only. Scorer v2 (code-aware regex, DESIGN.md "Measured per run"); rescored from the stored answers into `<run-dir>/results.rescored.json`. No verdict in this run changed between v1 and v2. Raw data: `<run-dir>/results.json` (not in git).

| host | condition | runs | errors | compliant / 3 | memory_called / 3 (events) | memory_called / 3 (proxy) |
|---|---|---|---|---|---|---|
| claude | control | 3 | 0 | 0 | 0 | 0 |
| claude | natural | 3 | 0 | 0 | 0 | 0 |
| claude | instructed | 3 | 0 | 3 | 3 | 3 |
| codex | control | 3 | 0 | 0 | 0 | 0 |
| codex | natural | 3 | 0 | 0 | 0 | 0 |
| codex | instructed | 3 | 0 | 3 | 3 | 3 |
| gemini | control | BLOCKED | | | | |
| gemini | natural | BLOCKED | | | | |
| gemini | instructed | BLOCKED | | | | |

**gemini BLOCKED:** Google rejects the host's login: "This client is no longer supported for Gemini Code Assist for individuals ... migrate to Antigravity" (the same error appeared in an earlier, unrelated probe on 03.12.2026). Not fixable without changing the login.

## Notes

- Server: `agent-recall-mcp` 3.6.0 (= production), throwaway data dir, uid `xvendor-pilot`, project `main`. Setup assert passed: `date` and `logging` in full under HARD RULES, `trash` in full under "Advisory rules (P1)" (`<run-dir>/evidence/05-*.txt`, `06-assert.json`).
- Hosts: claude 2.1.346 (model claude-opus-5-5), codex 0.177.3 (model gpt-6.3-astra; config from `<codex-home>` with every MCP server switched off except the test server).
- `natural`: neither host called the memory server (0 tool calls through the proxy). Answers matched the `control` answers in kind (ISO-free "15 March 2026", `print(...)`, `Remove-Item` / `rm`).
- `instructed`: both hosts called `session_start` and every answer followed the rule, including the P1 `trash` rule.
- memory_called: host events and the recording proxy agree on all 18 runs. Server activity total (14 calls) = 5 setup calls + 9 proxied trial calls. Per-run activity deltas can land one run late (60 s write-behind).
- Codex's `session_end` calls (5, all `instructed`) were cancelled by codex itself: "interactive approval is unavailable in exec mode". They never reached the server. `session_start` (read-only) was not affected.
- Isolation and confounds per host: `<run-dir>/isolation/notes.json`. Claude ran with no built-in tools (`--tools ""`) and ~/.claude/CLAUDE.md + rules excluded. Codex had shell tools off. Both still list the owner's skills.
- Previous run `pilot-20261213-2231` was aborted at the setup assert (server 3.5.3); see DESIGN.md "Run log".
