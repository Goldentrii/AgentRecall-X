/** session_end over MCP: insights[].action / target reach the store, and an unknown action is refused by the schema. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const root = fs.mkdtempSync(path.join(tmpdir(), "ar-mcp-lesson-actions-"));
process.env.AGENT_RECALL_ROOT = root;
const { buildServer } = await import("../dist/build-server.js");

const OLD = { title: "Use pnpm workspaces for the monorepo build", evidence: "npm hoisting broke two packages", applies_when: ["monorepo", "package manager"] };
const NEW = { title: "Use yarn workspaces for the monorepo build", evidence: "Windows runners cannot create the pnpm symlinks", applies_when: ["monorepo", "windows"] };

describe("session_end lesson actions over MCP", () => {
  let server, client;
  before(async () => {
    server = buildServer({ tier: "B", full: false, extras: false, ambientCapture: false });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "lesson-actions", version: "0.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
  });
  after(async () => { await client.close(); await server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const end = (summary, insight) => client.callTool({ name: "session_end", arguments: { project: "proj-a", summary, insights: [insight] } });
  const titles = () => JSON.parse(fs.readFileSync(path.join(root, "awareness-state.json"), "utf-8")).topInsights.map((i) => i.title);

  it("replace retires the target", async () => {
    await end("Chose pnpm for the monorepo", OLD);
    assert.deepEqual(titles(), [OLD.title]);
    const r = await end("Moved the monorepo to yarn", { ...NEW, action: "replace", target: OLD.title });
    assert.ok(!r.isError);
    assert.deepEqual(titles(), [NEW.title]);
    assert.match(r.content.map((c) => c.text).join("\n"), /retired, replaced by/);
  });

  it("an unknown action is refused, nothing is saved", async () => {
    const r = await end("Bad action", { ...OLD, action: "delete", target: NEW.title }).catch((e) => ({ isError: true, e }));
    assert.ok(r.isError);
    assert.deepEqual(titles(), [NEW.title]);
  });
});
