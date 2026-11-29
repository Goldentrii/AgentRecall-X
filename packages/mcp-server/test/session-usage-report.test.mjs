/**
 * session-usage-report.test.mjs — the local-only, read-only `session_usage_report` MCP tool (--full + localFilesystem).
 * Never registered on the default surface or on the hosted server; refuses to run inside a tenant scope.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { withTenant } from "agent-recall-core";

const SID = "11111111-2222-3333-4444-555555555555";
const mk = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const storeRoot = mk("ar-usage-mcp-store-");
const transcriptRoot = mk("ar-usage-mcp-transcripts-");
const projDir = path.join(transcriptRoot, "proj");
process.env.AGENT_RECALL_ROOT = storeRoot;
process.env.AGENT_RECALL_TRANSCRIPT_ROOT = transcriptRoot;
const { buildServer } = await import("../dist/build-server.js");

const line = (id, model, ts, u) => JSON.stringify({ type: "assistant", timestamp: ts, message: { id, role: "assistant", model, usage: u } });
before(() => {
  fs.mkdirSync(path.join(projDir, SID, "subagents"), { recursive: true });
  fs.writeFileSync(path.join(projDir, `${SID}.jsonl`), [
    line("a", "claude-opus-4", "2026-11-01T10:00:00Z", { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 50 }),
    line("b", "claude-opus-4", "2026-11-01T10:01:00Z", { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 2000, output_tokens: 20 }),
  ].join("\n") + "\n");
  fs.writeFileSync(path.join(projDir, SID, "subagents", "agent-1.jsonl"),
    line("s", "claude-sonnet-4", "2026-11-01T10:02:00Z", { input_tokens: 2, cache_creation_input_tokens: 20, cache_read_input_tokens: 200, output_tokens: 10 }) + "\n");
});
after(() => {
  delete process.env.AGENT_RECALL_ROOT;
  delete process.env.AGENT_RECALL_TRANSCRIPT_ROOT;
  fs.rmSync(storeRoot, { recursive: true, force: true });
  fs.rmSync(transcriptRoot, { recursive: true, force: true });
});

async function withClient(opts, fn) {
  const server = buildServer({ tier: "B", ambientCapture: false, ...opts });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "usage-test", version: "0.0.0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try { return await fn(client); } finally { await client.close(); await server.close(); }
}
const names = async (opts) => withClient(opts, async (c) => (await c.listTools()).tools.map((t) => t.name));
const call = (client, args) => client.callTool({ name: "session_usage_report", arguments: args });
const payload = (res) => JSON.parse(res.content[0].text);

describe("registration", () => {
  it("present only with full + localFilesystem", async () => {
    assert.ok((await names({ full: true, extras: false, localFilesystem: true })).includes("session_usage_report"));
    assert.ok((await names({ full: true, extras: true, localFilesystem: true })).includes("session_usage_report"));
  });
  it("absent on the default surface, on full without localFilesystem, and on the hosted configuration", async () => {
    assert.ok(!(await names({ full: false, extras: false })).includes("session_usage_report"));
    assert.ok(!(await names({ full: false, extras: false, localFilesystem: true })).includes("session_usage_report"), "needs --full too");
    assert.ok(!(await names({ full: true, extras: false })).includes("session_usage_report"));
    assert.ok(!(await names({ full: true, extras: false, localFilesystem: false, redactPaths: true })).includes("session_usage_report"));
    assert.equal((await names({ full: false, extras: false })).length, 5);
  });
  it("is annotated read-only and its description tells an LLM where the inputs come from", async () => {
    const tool = await withClient({ full: true, extras: false, localFilesystem: true }, async (c) => (await c.listTools()).tools.find((t) => t.name === "session_usage_report"));
    assert.deepEqual(tool.annotations, { readOnlyHint: true, openWorldHint: false });
    assert.equal(tool.title, "Session Usage Report");
    assert.match(tool.description, /^\[END OF SESSION/);
    for (const needle of [".claude/projects", "sub-agent", "session_end", "usage", "timestamps"]) assert.ok(tool.description.includes(needle), `description lacks ${needle}`);
    // both path forms, with single backslashes as the model sees them
    assert.ok(tool.description.includes("/home/me/.claude/projects/-home-me-app"));
    assert.ok(tool.description.includes("C:\\Users\\me\\.claude\\projects\\C--Users-me-app"));
    assert.ok(tool.description.includes("AGENT_RECALL_TRANSCRIPT_ROOT"));
    assert.ok(tool.description.includes("skipped.truncated"));
    const props = tool.inputSchema.properties;
    assert.deepEqual(Object.keys(props).sort(), ["format", "session_id", "transcript_dir"]);
    for (const k of Object.keys(props)) assert.ok(props[k].description && props[k].description.length > 10, `${k} needs a description`);
  });
});

describe("calls", () => {
  const opts = { full: true, extras: false, localFilesystem: true };

  it("success (default format both): report + table + usage that session_end accepts as-is", async () => {
    await withClient(opts, async (c) => {
      const res = await call(c, { transcript_dir: projDir, session_id: SID });
      assert.ok(!res.isError);
      assert.equal(res.content.length, 1);
      const p = payload(res);
      assert.equal(p.success, true);
      assert.equal(p.totals.requests, 3);
      assert.equal(p.totals.total, 10 + 100 + 1000 + 50 + 5 + 2000 + 20 + 2 + 20 + 200 + 10);
      assert.equal(typeof p.table, "string");
      assert.equal(p.usage.session_id, SID);
      assert.equal(p.usage.totals.requests, 3);
      assert.ok(!("table" in p.usage));
      assert.ok(!JSON.stringify(p.usage).includes(transcriptRoot));
    });
  });

  it("format json omits the table; format table returns only success, table and usage", async () => {
    await withClient(opts, async (c) => {
      const j = payload(await call(c, { transcript_dir: projDir, session_id: SID, format: "json" }));
      assert.equal(j.success, true);
      assert.ok(!("table" in j));
      assert.ok(j.usage);
      const t = payload(await call(c, { transcript_dir: projDir, session_id: SID, format: "table" }));
      assert.deepEqual(Object.keys(t).sort(), ["success", "table", "usage"]);
      assert.ok(t.table.includes("By model"));
    });
  });

  it("the usage object is accepted by session_end (round trip) and lands in the journal", async () => {
    await withClient(opts, async (c) => {
      const { usage } = payload(await call(c, { transcript_dir: projDir, session_id: SID }));
      const end = await c.callTool({ name: "session_end", arguments: { summary: "Round trip of the usage report into session_end.", project: "usage-roundtrip", usage } });
      assert.ok(!end.isError, JSON.stringify(end.content));
      const jdir = path.join(storeRoot, "projects", "usage-roundtrip", "journal");
      const text = fs.readdirSync(jdir).filter((f) => f.endsWith(".md") && f !== "index.md").map((f) => fs.readFileSync(path.join(jdir, f), "utf-8")).join("\n");
      assert.ok(text.includes("## Usage"));
      assert.ok(text.includes("claude-opus-4"));
    });
  });

  it("errors are structured: success:false, error code, message, agent_instruction, isError:true", async () => {
    await withClient(opts, async (c) => {
      const outside = mk("ar-usage-mcp-outside-");
      try {
        for (const [args, code] of [
          [{ transcript_dir: projDir, session_id: "99999999-2222-3333-4444-555555555555" }, "session_not_found"],
          [{ transcript_dir: outside, session_id: SID }, "transcript_dir_not_allowed"],
          [{ transcript_dir: path.join(transcriptRoot, "missing"), session_id: SID }, "transcript_dir_not_found"],
        ]) {
          const res = await call(c, args);
          assert.equal(res.isError, true, code);
          const p = payload(res);
          assert.equal(p.success, false);
          assert.equal(p.error, code);
          assert.ok(p.message.length > 0);
          assert.ok(p.agent_instruction.length > 20);
        }
      } finally { fs.rmSync(outside, { recursive: true, force: true }); }
    });
  });

  it("schema-level rejection for a bad session id or empty dir (the core validates again)", async () => {
    await withClient(opts, async (c) => {
      for (const args of [{ transcript_dir: projDir, session_id: "../x" }, { transcript_dir: "", session_id: SID }]) {
        let rejected = false;
        try { const res = await call(c, args); rejected = res.isError === true; } catch { rejected = true; }
        assert.ok(rejected, JSON.stringify(args));
      }
    });
  });

  it("inside a tenant scope the tool refuses with local_only (defence in depth)", async () => {
    await withClient(opts, async (c) => {
      const res = await withTenant({ root: storeRoot, sid: "aaaaaa", defaultProject: "main" }, () => call(c, { transcript_dir: projDir, session_id: SID }));
      assert.equal(res.isError, true);
      const p = payload(res);
      assert.equal(p.error, "local_only");
      assert.equal(p.success, false);
      assert.ok(p.agent_instruction.length > 20);
    });
  });
});

describe("session_end usage schema", () => {
  const good = {
    session_id: SID,
    totals: { requests: 1, input: 1, cache_write: 0, cache_read: 0, output: 1, total: 2 },
    by_model: [{ model: "claude-opus-4", requests: 1, input: 1, cache_write: 0, cache_read: 0, output: 1, total: 2 }],
    by_role_model: [{ role: "orchestrator", model: "claude-opus-4", requests: 1, input: 1, cache_write: 0, cache_read: 0, output: 1, total: 2 }],
    cache: { prompt_tokens: 1, cache_read_share: 0, cache_write_share: 0, uncached_share: 1 },
  };
  const end = async (c, usage, project) => {
    try { return await c.callTool({ name: "session_end", arguments: { summary: "Usage schema validation session.", project, usage } }); }
    catch (e) { return { isError: true, thrown: String(e) }; }
  };
  const journalOf = (project) => {
    const jdir = path.join(storeRoot, "projects", project, "journal");
    if (!fs.existsSync(jdir)) return "";
    return fs.readdirSync(jdir).filter((f) => f.endsWith(".md") && f !== "index.md").map((f) => fs.readFileSync(path.join(jdir, f), "utf-8")).join("\n");
  };

  it("rejects an unknown key, a hostile model string, a negative number, and a non-boolean truncated; nothing is written", async () => {
    await withClient({ full: true, extras: false, localFilesystem: true }, async (c) => {
      const bad = {
        "unknown key": { ...good, extra: 1 },
        "hostile model": { ...good, by_model: [{ ...good.by_model[0], model: "evil\n## Injected | x" }] },
        "angle brackets": { ...good, by_model: [{ ...good.by_model[0], model: "<script>" }] },
        "negative number": { ...good, totals: { ...good.totals, input: -1 } },
        "non-integer count": { ...good, totals: { ...good.totals, input: 1.5 } },
        "bad truncated": { ...good, truncated: "yes" },
      };
      let i = 0;
      for (const [label, usage] of Object.entries(bad)) {
        const project = `usage-bad-${i++}`;
        const res = await end(c, usage, project);
        assert.equal(res.isError, true, label);
        assert.equal(journalOf(project), "", `${label}: nothing may be journaled`);
      }
    });
  });

  it("accepts a valid usage (with truncated:true) on the local server and on the hosted configuration (redactPaths, no localFilesystem)", async () => {
    for (const [label, opts] of [["local", { full: true, extras: false, localFilesystem: true }], ["hosted config", { full: false, extras: false, redactPaths: true, localFilesystem: false }]]) {
      await withClient(opts, async (c) => {
        const project = `usage-ok-${label.replace(/\W/g, "")}`;
        const res = await end(c, { ...good, truncated: true }, project);
        assert.ok(!res.isError, `${label}: ${JSON.stringify(res)}`);
        const text = journalOf(project);
        assert.ok(text.includes("## Usage"), label);
        assert.ok(text.includes("partial: file cap reached"), label);
      });
    }
  });

  it("the usage parameter description tells agents to pass only a tool-obtained object", async () => {
    await withClient({ full: false, extras: false }, async (c) => {
      const t = (await c.listTools()).tools.find((x) => x.name === "session_end");
      const d = t.inputSchema.properties.usage.description;
      assert.match(d, /^Optional\. ONLY pass an object you actually obtained from the session_usage_report tool or from `ar usage-report <dir> <session-id> --json`/);
      assert.match(d, /Never estimate, edit or invent these numbers; if you have no such result, omit this field\.$/);
      const nested = JSON.stringify(t.inputSchema.properties.usage);
      assert.equal((nested.match(/"description"/g) ?? []).length, 1, "no per-field descriptions inside the usage schema");
    });
  });
});

describe("session_end usage: consistency, model charset, clamping", () => {
  const row = (model) => ({ model, requests: 1, input: 1, cache_write: 0, cache_read: 0, output: 1, total: 2 });
  const usageWith = (model, over = {}) => ({
    totals: { requests: 1, input: 1, cache_write: 0, cache_read: 0, output: 1, total: 2 },
    by_model: [row(model)],
    by_role_model: [{ role: "orchestrator", ...row(model) }],
    cache: { prompt_tokens: 1, cache_read_share: 0, cache_write_share: 0, uncached_share: 1 },
    ...over,
  });
  const end = async (c, usage, project) => {
    try { return await c.callTool({ name: "session_end", arguments: { summary: "Usage consistency validation session.", project, usage } }); }
    catch (e) { return { isError: true, thrown: String(e) }; }
  };
  const journalOf = (project) => {
    const jdir = path.join(storeRoot, "projects", project, "journal");
    return fs.existsSync(jdir) ? fs.readdirSync(jdir).filter((f) => f.endsWith(".md") && f !== "index.md").map((f) => fs.readFileSync(path.join(jdir, f), "utf-8")).join("\n") : "";
  };
  const opts = { full: false, extras: false };

  it("R9: rows that do not add up to the totals are rejected at the MCP boundary with usage_inconsistent + agent_instruction; nothing saved", async () => {
    await withClient(opts, async (c) => {
      const res = await end(c, usageWith("claude-opus-4", { totals: { requests: 1, input: 1, cache_write: 0, cache_read: 0, output: 1, total: 3 } }), "usage-incons");
      assert.equal(res.isError, true);
      const p = JSON.parse(res.content[0].text);
      assert.equal(p.error, "usage_inconsistent");
      assert.equal(p.success, false);
      assert.match(p.agent_instruction, /unchanged/);
      assert.equal(journalOf("usage-incons"), "");
    });
  });

  it("R8: '/', ':' and '@' in a model are rejected; real ids, brackets and the '?' placeholder pass", async () => {
    await withClient(opts, async (c) => {
      for (const m of ["a/b", "us.anthropic.x-v1:0", "x@y"]) assert.equal((await end(c, usageWith(m), "usage-charset-bad")).isError, true, m);
      let i = 0;
      for (const m of ["claude-opus-4-5-20251101", "claude-sonnet-4-5[1m]", "?"]) {
        const project = `usage-charset-ok-${i++}`;
        const res = await end(c, usageWith(m), project);
        assert.ok(!res.isError, `${m}: ${JSON.stringify(res)}`);
        assert.ok(journalOf(project).includes("## Usage"));
      }
    });
  });

  it("R10: a transcript with token counts near MAX_SAFE_INTEGER yields a usage object session_end accepts", async () => {
    const SID2 = "22222222-2222-3333-4444-555555555555";
    const big = 9_000_000_000_000_000;
    const l = (id, ts, model) => JSON.stringify({ type: "assistant", timestamp: ts, message: { id, role: "assistant", model, usage: { input_tokens: big, cache_creation_input_tokens: big, cache_read_input_tokens: big, output_tokens: big } } });
    fs.writeFileSync(path.join(projDir, `${SID2}.jsonl`), [l("a", "2026-11-01T10:00:00Z", "m1"), l("b", "2026-11-01T10:00:10Z", "m1"), l("c", "2026-11-01T10:00:20Z", "m2")].join("\n") + "\n");
    await withClient({ full: true, extras: false, localFilesystem: true }, async (c) => {
      const p = payload(await call(c, { transcript_dir: projDir, session_id: SID2 }));
      assert.equal(p.success, true);
      assert.equal(p.totals.input, Number.MAX_SAFE_INTEGER);
      const res = await end(c, p.usage, "usage-clamped");
      assert.ok(!res.isError, JSON.stringify(res));
      assert.ok(journalOf("usage-clamped").includes("## Usage"));
    });
  });
});
