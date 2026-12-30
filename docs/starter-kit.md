# AgentRecall v3.7.0 × AgentCraft v0.6.0 — Early-Adopter Starter Kit

Get the three compounding skills working together in about 5 minutes:

1. **`/design-principles`** — durable engineering/product **trade-offs** (`kind: "principle"` + `tradeoff`), kept separate from hard bans (`kind: "correction"`).
2. **`/project-goals`** — measurable **`state.success_metrics`** stored in your project state card so every session knows what "better" actually means.
3. **`/empirical-research`** — an analytical gate (`GO | PIVOT | REJECT`) that runs real checks against your principles and goals before you write production code.

> Hosted users connect to `https://agentrecallx.com/mcp` via browser OAuth — no local CLI required and no tokens pasted into chat. For ChatGPT / Custom GPT & Codex copy-paste instructions, see [chatgpt-codex-setup.md](./chatgpt-codex-setup.md).

---

## 1. Connect AgentRecall (2 minutes)

Pick your client:

- **Claude Code:**
  ```bash
  claude mcp add --scope user --transport http agent-recall https://agentrecallx.com/mcp
  ```
  Then run `/mcp` → `agent-recall` → **Authenticate**.
- **Codex:**
  ```bash
  codex mcp add agent-recall --url https://agentrecallx.com/mcp
  codex mcp login agent-recall
  ```
- **Cursor** (`~/.cursor/mcp.json`):
  ```json
  { "mcpServers": { "agent-recall": { "url": "https://agentrecallx.com/mcp" } } }
  ```
- **ChatGPT / Custom GPT / claude.ai:** add `https://agentrecallx.com/mcp` as a remote Streamable HTTP MCP connector and complete browser sign-in (or see [chatgpt-codex-setup.md](./chatgpt-codex-setup.md)).

Verify by asking your agent to call:

```json
session_start({ "project": "auto" })
```

---

## 2. Seed Design Principles (not hard bans)

Use `kind: "principle"` for **judgment and trade-offs**. Hard bans (`"Never push without approval"`) belong in default `kind: "correction"` (P0) — `AgentRecall` enforces P1 on principles and rejects hard-ban wording saved as a principle.

```json
check({
  "goal": "Seed durable design principles for this repo",
  "confidence": "high",
  "project": "my-app",
  "human_correction": {
    "rule": "Prefer mechanical checks over prose rules when enforcing invariants.",
    "why": "Prose reminders drifted across sessions and sub-agents.",
    "applies_when": ["architecture", "validation", "ci"],
    "scope": "user",
    "kind": "principle",
    "tradeoff": "Higher upfront test/script cost in exchange for reliable enforcement across agents."
  }
})
```

Behind the hosted owner gate, proposed rules and principles wait at `https://agentrecallx.com/review` until you approve them (look for the `[Design Principle]` badge and `Trade-off:` line).

---

## 3. Seed Measurable Project Goals

Record 1–3 falsifiable metrics in `session_end` (`state.success_metrics`, up to 6 entries × 160 chars). Format hint: `"metric: baseline -> target; guard: <bound>"`.

```json
session_end({
  "project": "my-app",
  "summary": "Seeded initial design principles and measurable project goals.",
  "state": {
    "goal": "Improve agent reliability on first-try PRs",
    "success_metrics": [
      "first-try CI pass rate: 62% -> >=85%; guard: no skipped tests",
      "mean review revisions/PR: 2.8 -> <=1.2; guard: latency p95 <= 400ms"
    ],
    "next": "Run empirical research on the next proposed feature before coding."
  }
})
```

Every subsequent `session_start` loads these goals and your active principles automatically.

---

## 4. Gate Proposals with Empirical Research

Before implementing a non-trivial proposal, test it with real evidence instead of debate.

With **AgentCraft v0.6.0 MCP** connected:

```json
agent_craft_compile({
  "template": "empirical-research",
  "goal": "Evaluate adding an in-process LRU cache for hot reads",
  "vars": {
    "proposal": "Add a 64 MB per-process LRU cache for read endpoints",
    "principles": "Use inherited AgentRecall principles (auto-wired with ar:<id> tags when present)",
    "project_goals": "latency p95: 420ms -> <=200ms; guard: stale-read window <= 5s",
    "scope": "src/api/read.ts, load-test logs"
  },
  "output_to": "docs/research/lru-cache-verdict.md"
})
```

Without AgentCraft, ask the agent to follow the same protocol directly:
1. Inspect real files/logs inside `scope`.
2. Run at least one concrete empirical check (query, benchmark, throwaway prototype, or read-only probe) — emit `DATA_UNAVAILABLE` if blocked.
3. Score every principle (`ALIGN | TENSION | VIOLATION`, keeping `ar:<id>` tags) and every `success_metrics` entry (`MOVES_METRIC | NEUTRAL | REGRESSES`).
4. Emit exactly one verdict: **`GO` | `PIVOT` | `REJECT`**.

---

## 5. Closed-Loop Override Tracking (Phase 2)

Principles are meant to bend when reality warrants it — they are **never** silently deleted or treated as stale failures just because nobody violated them:

- Record intentional trade-offs with `agent_craft_feedback(sop_id, overridden_principles=[{ rule_id, verdict: "TENSION" | "VIOLATION", reason }])` (or CLI `--independent-verifier` for adjudicated runs).
- `AgentRecall v3.7.0` tracks overrides separately (`overridden_count`, never inflating `recurrence_count` or corrupting `heed_rate`).
- Only `>= 2` adjudicated overrides across distinct `(day, target)` pairs surface `overridden_principle` on `/review` so you can decide whether to refine the principle or keep the exception.

---

## Ready-to-Paste Day-1 Prompt

```text
Start by calling session_start(project="auto").
Then help me set up our 3 core skills:
1. Ask me for 3-5 durable design principles (trade-offs, not hard bans) and propose each with check({ human_correction: { rule, why, applies_when, kind: "principle", tradeoff } }). Keep hard bans as kind: "correction".
2. Ask me for 1-3 measurable project goals in the form "metric: baseline -> target; guard: <bound>" and save them with session_end({ state: { success_metrics: [...] } }).
3. Whenever I propose a non-trivial change, run an empirical research check first (using agent_craft_compile(template="empirical-research") if available) and report GO | PIVOT | REJECT with measured evidence.
Tell me when any proposed rules or principles are waiting for my approval on /review.
```
