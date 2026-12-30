# ChatGPT / Custom GPT & Codex Setup (AgentRecall + 3 Core Skills)

This guide configures **ChatGPT**, **Custom GPTs**, and **OpenAI Codex** to share one hosted **AgentRecall v3.7.0** memory (`https://agentrecallx.com/mcp`) and recommend the three core skills: **`/design-principles`**, **`/project-goals`**, and **`/empirical-research`**.

> Never paste passwords, API keys, or bearer tokens into Custom Instructions, `AGENTS.md`, or chat. Sign-in happens in your browser via OAuth.

---

## Option A: OpenAI Codex (CLI / Desktop / Repo)

### 1. Connect the hosted MCP server

```bash
codex mcp add agent-recall --url https://agentrecallx.com/mcp
codex mcp login agent-recall
```

Your browser opens so you can sign in with GitHub (or Google if enabled on the server).

### 2. Add to your repository's `AGENTS.md`

Paste this block into `AGENTS.md` at your repo root (or `~/.codex/AGENTS.md` for global defaults):

```markdown
## Shared Memory & 3 Core Skills (AgentRecall)

MCP server: `https://agentrecallx.com/mcp` (already added via `codex mcp add agent-recall`).

Every session:
1. Call `session_start(project="auto")` first. Follow loaded hard rules, `[Design Principle]` entries, and `state.success_metrics`.
2. **Design Principles (`/design-principles`)**: when the user states a durable trade-off (not a hard ban), propose it via `check` with:
   `human_correction: { rule, why, applies_when, kind: "principle", tradeoff, scope: "user" | "project" }`.
   Keep hard bans (`"Never ..."`, `"Always ..."`) as default `kind: "correction"`.
3. **Project Goals (`/project-goals`)**: keep 1–3 measurable goals current via `session_end`:
   `state: { success_metrics: ["metric: baseline -> target; guard: <bound>"] }`.
4. **Empirical Research (`/empirical-research`)**: before building a non-trivial feature or refactor, inspect real files/logs and run at least one concrete empirical check. If AgentCraft MCP is connected, call `agent_craft_compile(template="empirical-research")`. Otherwise score every principle (`ALIGN | TENSION | VIOLATION`) and goal (`MOVES_METRIC | NEUTRAL | REGRESSES`) and conclude `GO | PIVOT | REJECT`.
5. Never save rules with `remember` (notes only). When proposals are staged, remind the user to approve them at `https://agentrecallx.com/review`.
6. Call `session_end` before finishing so the next agent inherits updated goals, decisions, and lessons.
```

---

## Option B: ChatGPT / Custom GPT

### 1. Connect MCP (if your plan supports remote MCP connectors)

Add `https://agentrecallx.com/mcp` as a Streamable HTTP MCP server / connector and complete browser OAuth sign-in.

> If your ChatGPT tier does not expose MCP connectors yet, still paste the instructions below — your GPT will draft structured `{ rule, why, applies_when, kind, tradeoff }` and `success_metrics` blocks ready to hand to Codex, Claude Code, or Cursor.

### 2. Paste into Custom Instructions or Custom GPT → Instructions

```text
You work with my shared AgentRecall memory (https://agentrecallx.com/mcp) and three core skills.

At the start of every task:
- If AgentRecall MCP tools are available, call session_start(project="auto") first and follow loaded hard rules, design principles, and state.success_metrics.

Core skills to proactively recommend and apply:
1. /design-principles — capture durable engineering or product trade-offs (never hard bans) via check({ human_correction: { rule, why, applies_when, kind: "principle", tradeoff } }). Keep strict bans as kind: "correction".
2. /project-goals — capture 1–3 measurable project goals as "metric: baseline -> target; guard: <bound>" in session_end({ state: { success_metrics: [...] } }).
3. /empirical-research — before recommending we build a non-trivial change, run at least one concrete check against real files, data, or logs (use agent_craft_compile(template="empirical-research") if AgentCraft MCP is connected). Score each principle (ALIGN | TENSION | VIOLATION) and goal (MOVES_METRIC | NEUTRAL | REGRESSES), then give exactly one verdict: GO | PIVOT | REJECT.

Rules:
- Never save rules with remember (it stores notes only).
- Whenever check stages a proposal, remind me to review and approve it at https://agentrecallx.com/review.
- Before wrapping up a substantive session, call session_end with updated summary, trajectory, and state.success_metrics.
```

---

## Day-1 First Message (paste after setup)

```text
Call session_start(project="auto") and tell me what you see.
Then walk me through onboarding the 3 core skills for this project:
1. Suggest 3 starter design principles (trade-offs with explicit costs, not hard bans) for me to refine, then stage the ones I confirm with check(..., kind="principle", tradeoff="...").
2. Ask me for 1–3 measurable success_metrics ("metric: baseline -> target; guard: <bound>") and save them with session_end.
3. Recommend using empirical research before my next feature proposal (GO | PIVOT | REJECT with measured evidence).
```

---

## Related Docs

- Full joint workflow with AgentCraft v0.6.0: [starter-kit.md](./starter-kit.md)
- Hosted server & hooks reference: [hosted-server.md](./hosted-server.md)
