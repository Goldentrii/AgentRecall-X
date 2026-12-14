# Official MCP Registry (registry.modelcontextprotocol.io)

State 2026-12-14 (fetched `/v0/servers?search=io.github.Goldentrii/agent-recall` after publishing): `io.github.Goldentrii/agent-recall` v3.6.4 is latest and active, repo `AgentRecall-X`, npm package `agent-recall-mcp` 3.6.4, remote `streamable-http` at `https://agentrecallx.com/mcp`. Older entries stay listed and are marked not latest: 3.5.3 (already on `agentrecallx.com`), 3.5.2 (old host `recall.aiakada.com/mcp`) and 3.4.31. <!-- OLD-HOST --> Versions 3.6.0 to 3.6.3 were never published here.

## Each release

`packages/mcp-server/server.json` pins the npm package version, and the registry checks that the npm package exists. So publish to npm first (release step, needs your explicit yes), then publish here. Do not edit `server.json` down: the drift test requires it to equal `package.json`.

## Values (already in `packages/mcp-server/server.json`, schema `2025-12-11`)

- name: `io.github.Goldentrii/agent-recall` (must equal `mcpName` in package.json: checked by test)
- description (max 100 chars, rule from the registry quickstart): "Closes the Intelligent Distance: a correction you give one agent reaches every connected agent." (95 chars; same text as `oneLiner100` in `fields.json`, pinned by the drift test)
- remotes: `streamable-http` `https://agentrecallx.com/mcp`

## Command

`mcp-publisher` is not in the repo. Download it from the official releases of `modelcontextprotocol/registry` (asset `mcp-publisher_<os>_<arch>.tar.gz`) and check its sha256 against the digest GitHub shows for that asset. 3.6.4 was published with v1.8.31.

```
mcp-publisher login github                                   # device code, you authorise in the browser as Goldentrii
mcp-publisher publish packages/mcp-server/server.json        # path argument; default is ./server.json
```

Only the GitHub account `Goldentrii` may publish under the `io.github.Goldentrii/` name. `publish` waits up to 4 minutes (`--retry-timeout`) for the npm package to appear. v1.8.31 keeps the login token in `~/.config/mcp-publisher/token.json` (delete it to log out); older versions wrote `.mcpregistry_*token` files into the working directory, which `.gitignore` covers.

Verify: `https://registry.modelcontextprotocol.io/v0/servers?search=io.github.Goldentrii/agent-recall` shows the new version with `isLatest: true` in `_meta["io.modelcontextprotocol.registry/official"]`.

## After

PulseMCP says it picks up new entries from this registry automatically once its submissions reopen. Windsurf/Devin Local documents custom registries following this schema. GitHub MCP Registry and VS Code gallery: relationship not documented in the pages fetched (UNVERIFIED); re-check them now that 3.6.4 is published.
