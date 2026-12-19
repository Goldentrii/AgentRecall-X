/**
 * Project aliases at the MCP surface and in the memory archive:
 *  - session_start / recall naming a merged-away project stay byte-identical reads, and only an explicitly named old
 *    project gets the one "is now" line;
 *  - the tenant export carries project-aliases.json, never <root>/_merge-backups/, and the importer accepts the alias
 *    table while judging kept-aside files (projects/<p>/_merged-from/<old>/...) by their inner path.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { tmpdir } from "node:os";
import { Writable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { resetProjectAliasCache, resolveProjectAlias, flushAllBookkeeping } from "agent-recall-core";

for (const k of Object.keys(process.env)) if (k.startsWith("CLAUDE_CODE_") || k === "CLAUDECODE") delete process.env[k];
process.env.AR_HOST = "codex";
delete process.env.AR_AB_ENABLED;
const { buildServer } = await import("../dist/build-server.js");
const { streamTenantTar } = await import("../dist/http/export-tar.js");
const { classifyPath, isRuleFile } = await import("../dist/http/tar-import.js");

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const mk = (p) => { const d = fs.mkdtempSync(path.join(tmpdir(), p)); dirs.push(d); return d; };
const w = (root, rel, s) => { const p = path.join(root, ...rel.split("/")); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
function snapshot(root) {
  const m = {};
  (function walk(d) {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else m[path.relative(root, p)] = crypto.createHash("sha1").update(fs.readFileSync(p)).digest("hex");
    }
  })(root);
  return m;
}
const textOf = (res) => (res.content ?? []).map((c) => c.text ?? "").join("\n");

describe("session_start / recall through an alias", () => {
  it("are byte-identical reads, and the alias line appears only for the explicitly named old project", async () => {
    const root = mk("ar-alias-mcp-");
    process.env.AGENT_RECALL_ROOT = root;
    try {
      w(root, "projects/newp/journal/2026-12-01.md", "# 2026-12-01\n\nWOMBATCACHE keyed by content hash\n");
      w(root, "projects/newp/palace/rooms/goals/README.md", "# goals\n\n## Memories\n\n### 2026-12-01 — high\nship WOMBATCACHE\n");
      w(root, "project-aliases.json", JSON.stringify({ version: 1, aliases: { oldp: { to: "newp", created: "2026-12-17T00:00:00Z", merge_id: "20261217T120000Z-0123abcd" } } }));
      resetProjectAliasCache();
      const server = buildServer({ tier: "B", full: true, extras: false, ambientCapture: true });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "alias-test", version: "0.0.0" });
      await Promise.all([server.connect(st), client.connect(ct)]);
      try {
        // Steady state first (a first recall of a project with no palace scaffolds it — the same with or without an alias,
        // see "alias reads vs direct reads" below); what is measured here is only the reads through the alias.
        await client.callTool({ name: "session_start", arguments: { project: "newp" } });
        await client.callTool({ name: "recall", arguments: { project: "newp", query: "WOMBATCACHE" } });
        await flushAllBookkeeping();
        const before = snapshot(root);
        const viaOld = textOf(await client.callTool({ name: "session_start", arguments: { project: "oldp" } }));
        assert.match(viaOld, /Project "oldp" is now "newp" \(merged by the owner\)/);
        const direct = textOf(await client.callTool({ name: "session_start", arguments: { project: "newp" } }));
        assert.doesNotMatch(direct, /is now "newp"/);
        const rec = textOf(await client.callTool({ name: "recall", arguments: { project: "oldp", query: "WOMBATCACHE" } }));
        assert.match(rec, /WOMBATCACHE/, "recall under the old name finds the target's memory");
        assert.deepEqual(snapshot(root), before, "a read through an alias changed the store");
        assert.ok(!fs.existsSync(path.join(root, "projects", "oldp")));
      } finally { await client.close(); await server.close(); }
    } finally { delete process.env.AGENT_RECALL_ROOT; }
  });
});

describe("alias reads vs direct reads", () => {
  it("reading through the alias writes exactly what the same reads by the target's own name write (nothing more)", async () => {
    const run = async (useAlias) => {
      const root = mk("ar-alias-cmp-");
      process.env.AGENT_RECALL_ROOT = root;
      try {
        w(root, "projects/newp/journal/2026-12-01.md", "# 2026-12-01\n\nWOMBATCACHE keyed by content hash\n");
        if (useAlias) w(root, "project-aliases.json", JSON.stringify({ version: 1, aliases: { oldp: { to: "newp" } } }));
        resetProjectAliasCache();
        const server = buildServer({ tier: "B", full: true, extras: false, ambientCapture: true });
        const [ct, st] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: "alias-cmp", version: "0.0.0" });
        await Promise.all([server.connect(st), client.connect(ct)]);
        const name = useAlias ? "oldp" : "newp";
        try {
          await client.callTool({ name: "session_start", arguments: { project: name } });
          await client.callTool({ name: "recall", arguments: { project: name, query: "WOMBATCACHE" } });
        } finally { await client.close(); await server.close(); }
        // Every file's BYTES, hashed. Two runs in two fresh stores differ only by the clock and the store path, so those
        // (and generated ids) are normalized before hashing; everything else must be identical.
        const norm = (buf) => buf.toString("utf8").split(root).join("<root>")
          .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g, "<ts>")
          .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
          .replace(/\b1\d{12}\b/g, "<ms>");
        const hashes = {};
        for (const f of Object.keys(snapshot(root)).filter((x) => x !== "project-aliases.json").sort()) {
          hashes[f.split(path.sep).join("/")] = crypto.createHash("sha256").update(norm(fs.readFileSync(path.join(root, f)))).digest("hex");
        }
        return hashes;
      } finally { delete process.env.AGENT_RECALL_ROOT; }
    };
    const direct = await run(false);
    const viaAlias = await run(true);
    assert.deepEqual(Object.keys(viaAlias), Object.keys(direct), "the same files");
    assert.deepEqual(viaAlias, direct, "the same bytes (clock, store path and generated ids normalized)");
    assert.ok(!Object.keys(viaAlias).some((f) => f.includes("oldp")), "nothing is ever written under the old name");
  });
});

function collect() {
  const chunks = [];
  const out = new Writable({ write(c, _e, cb) { chunks.push(Buffer.from(c)); cb(); } });
  return { out, buf: () => Buffer.concat(chunks) };
}
function tarNames(buf) {
  const out = [];
  let off = 0;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const field = (a, n) => h.subarray(a, a + n).toString("utf8").replace(/\0.*$/, "");
    const size = parseInt(field(124, 12), 8);
    out.push({ name: (field(345, 155) ? field(345, 155) + "/" : "") + field(0, 100), type: field(156, 1) });
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

describe("archive", () => {
  it("export carries the alias table and kept-aside files, never the merge backups", async () => {
    const root = mk("ar-alias-tar-");
    w(root, "projects/newp/journal/2026-12-01.md", "# x\n");
    w(root, "projects/newp/_merged-from/oldp/palace/identity.md", "# old identity\n");
    w(root, "project-aliases.json", JSON.stringify({ version: 1, aliases: { oldp: { to: "newp" } } }));
    w(root, "_merge-backups/20261217T120000Z-0123abcd/merge-log.json", "{}");
    w(root, "_merge-backups/20261217T120000Z-0123abcd/projects/oldp/journal/a.md", "# backup\n");
    const { out, buf } = collect();
    const stats = await streamTenantTar(root, "agentrecall-u1", out);
    const names = tarNames(buf()).map((e) => e.name);
    assert.ok(names.includes("agentrecall-u1/project-aliases.json"), names.join("\n"));
    assert.ok(names.includes("agentrecall-u1/projects/newp/_merged-from/oldp/palace/identity.md"));
    assert.ok(!names.some((n) => n.includes("_merge-backups")), "backups are never exported");
    assert.equal(stats.skipped, 0, "the excluded backup folder is not counted as skipped");
    // Every exported file is importable (the alias table included).
    for (const e of tarNames(buf())) {
      const v = classifyPath(e.name, e.type === "5", "agentrecall-u1");
      assert.equal(v.ok, true, `${e.name}: ${v.why}`);
    }
  });

  it("import judges kept-aside paths by their inner path and refuses a forged merge backup", () => {
    const why = (p) => { const v = classifyPath(p, false, undefined); return v.ok ? (v.rule ? "rule" : "ok") : v.why; };
    assert.equal(why("project-aliases.json"), "ok");
    assert.equal(why("_merge-backups/20261217T120000Z-0123abcd/merge-log.json"), "type");
    assert.equal(why("projects/newp/_merged-from/oldp/journal/2026-12-01.md"), "ok");
    assert.equal(why("projects/newp/_merged-from/oldp/corrections/2026-12-01--x.json"), "rule", "a kept-aside correction is a rule file");
    assert.equal(why("projects/newp/_merged-from/oldp/palace/behavior-policies.json"), "rule");
    assert.equal(why("projects/newp/_merged-from/oldp/digest/d.md"), "type", "digests never come in, kept aside or not");
    assert.equal(why("projects/newp/_merged-from/oldp/journal/archive/raw/x.md"), "type", "raw transcripts never come in");
    assert.equal(why("projects/newp/_merged-from/Bad/journal/x.md"), "type");
    assert.equal(why("projects/newp/_merged-from/oldp"), "type");
    assert.equal(why("projects/newp/_merged-from/oldp/notes/credentials.md"), "secret");
    assert.equal(isRuleFile(["projects", "newp", "_merged-from", "oldp", "personal", "x.md"]), true);
  });

  it("S1: a nested keep-aside path is refused, so it can never slip past the digest, raw-transcript or rule-file gates", () => {
    const why = (p) => { const v = classifyPath(p, false, undefined); return v.ok ? (v.rule ? "rule" : "ok") : v.why; };
    for (const p of [
      "projects/newp/_merged-from/a/_merged-from/b/digest/d.md",
      "projects/newp/_merged-from/a/_merged-from/b/journal/archive/raw/x.md",
      "projects/newp/_merged-from/a/_merged-from/b/corrections/2026-12-01--x.json",
      "projects/newp/_merged-from/a/notes/_merged-from/b/x.md",
      "agentrecall-u1/projects/newp/_merged-from/a/_merged-from/b/palace/behavior-policies.json",
    ]) {
      const wrapped = p.startsWith("agentrecall-");
      const v = classifyPath(p, false, wrapped ? "agentrecall-u1" : undefined);
      assert.equal(v.ok, false, p);
      if (!wrapped) assert.equal(why(p), "type", p);
    }
    assert.equal(why("projects/newp/_merged-from/a/corrections/2026-12-01--x.json"), "rule", "one keep-aside level is still judged by its inner path");
  });

  it("R7: a case variant of _merged-from is judged like the real one (a case-insensitive file system sees one folder)", () => {
    const why = (p) => { const v = classifyPath(p, false, undefined); return v.ok ? (v.rule ? "rule" : "ok") : v.why; };
    assert.equal(why("projects/newp/_Merged-From/oldp/digest/d.md"), "type", "a digest kept aside under a case variant never comes in");
    assert.equal(why("projects/newp/_MERGED-FROM/oldp/journal/archive/raw/x.md"), "type");
    assert.equal(why("projects/newp/_Merged-From/oldp/corrections/2026-12-01--x.json"), "rule");
    assert.equal(why("projects/newp/_merged-from/a/_Merged-From/b/journal/x.md"), "type", "nested, case variant");
    assert.equal(why("projects/newp/_Merged-From/a/notes/_MERGED-from/b/x.md"), "type");
    assert.equal(why("projects/newp/_Merged-From/Bad/journal/x.md"), "type");
  });

  it("an imported alias table is validated on read: hostile entries are ignored", () => {
    const root = mk("ar-alias-imp-");
    w(root, "projects/newp/journal/a.md", "# a\n");
    w(root, "project-aliases.json", JSON.stringify({ version: 1, aliases: { "../../etc": { to: "newp" }, oldp: { to: "../../../tmp" }, good: { to: "newp" } } }));
    assert.equal(resolveProjectAlias("oldp", root).slug, "oldp");
    assert.equal(resolveProjectAlias("good", root).slug, "newp");
    assert.equal(resolveProjectAlias("../../etc", root).slug, "../../etc");
  });
});
