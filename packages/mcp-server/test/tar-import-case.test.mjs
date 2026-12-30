/**
 * tar-import-case.test.mjs — the tenant import's path gates do not depend on letter case.
 *
 * On a case-insensitive file system `Digest/`, `Journal/Archive/Raw/` or `Corrections/` is the same folder as its
 * lower-case form, so every gate that REFUSES a path or puts it behind the "always-follow rules" opt-in compares its
 * segment names case-insensitively. Allowlists (the `projects/` and `user/` roots, the root files, the user-scope
 * names) stay exact: a case variant of an allowed name is refused, as before. The path itself is stored as written.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { Writable } from "node:stream";

const { classifyPath, isRuleFile } = await import("../dist/http/tar-import.js");
const { streamTenantTar } = await import("../dist/http/export-tar.js");

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const mk = (p) => { const d = fs.mkdtempSync(path.join(tmpdir(), p)); dirs.push(d); return d; };
const w = (root, rel, s) => { const p = path.join(root, ...rel.split("/")); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
/** "ok" | "rule" | "type" | "secret" | "path" */
const why = (p, wrapper) => { const v = classifyPath(p, false, wrapper); return v.ok ? (v.rule ? "rule" : "ok") : v.why; };

/** Each gated path in its canonical lower-case form, with its verdict, and case variants that must get the same one. */
const GATED = [
  ["projects/newp/digest/d.md", "type", ["projects/newp/Digest/d.md", "projects/newp/DIGEST/d.md"]],
  ["projects/newp/journal/archive/raw/x.md", "type", ["projects/newp/Journal/Archive/Raw/x.md", "projects/newp/journal/ARCHIVE/raw/x.md", "projects/newp/journal/archive/RAW/x.md"]],
  ["projects/newp/corrections/2026-12-01--x.json", "rule", ["projects/newp/Corrections/2026-12-01--x.json", "projects/newp/CORRECTIONS/2026-12-01--x.json"]],
  ["projects/newp/corrections/_pending/p.json", "rule", ["projects/newp/Corrections/_pending/p.json", "projects/newp/corrections/_PENDING/p.json"]],
  ["projects/newp/personal/profile.md", "rule", ["projects/newp/Personal/profile.md", "projects/newp/PERSONAL/profile.md"]],
  ["projects/newp/palace/behavior-policies.json", "rule", ["projects/newp/Palace/behavior-policies.json", "projects/newp/palace/Behavior-Policies.json", "projects/newp/PALACE/BEHAVIOR-POLICIES.JSON"]],
  ["projects/newp/gh/token.md", "secret", ["projects/newp/GH/token.md", "projects/newp/Gh/token.md"]],
  ["projects/newp/_merged-from/oldp/digest/d.md", "type", ["projects/newp/_merged-from/oldp/Digest/d.md", "projects/newp/_Merged-From/oldp/DIGEST/d.md"]],
  ["projects/newp/_merged-from/oldp/corrections/x.json", "rule", ["projects/newp/_merged-from/oldp/Corrections/x.json"]],
];

describe("tenant import gates ignore letter case", () => {
  for (const [lower, verdict, variants] of GATED) {
    it(`${lower} (${verdict}): every case variant is judged exactly like it`, () => {
      assert.equal(why(lower), verdict, "the canonical form keeps its verdict");
      for (const v of variants) {
        assert.equal(why(v), verdict, v);
        assert.equal(why(`agentrecall-u1/${v}`, "agentrecall-u1"), verdict, `wrapped: ${v}`);
      }
    });
  }

  it("isRuleFile flags the case variants of the always-follow rule paths", () => {
    for (const p of ["projects/newp/Corrections/x.json", "projects/newp/Personal/x.md", "projects/newp/Palace/Behavior-Policies.json", "projects/newp/_Merged-From/old/CORRECTIONS/x.json"]) {
      assert.equal(isRuleFile(p.split("/")), true, p);
    }
    assert.equal(isRuleFile("projects/newp/palace/rooms/behavior-policies.json".split("/")), false, "only the file directly in palace/");
    assert.equal(isRuleFile("projects/newp/Notes/x.md".split("/")), false);
  });

  it("a directory entry under a gated folder of any case is flagged as a rule folder", () => {
    const v = classifyPath("projects/newp/Corrections/", true, undefined);
    assert.equal(v.ok, true);
    assert.equal(v.rule, true);
  });
});

describe("invariants", () => {
  it("canonical lower-case paths keep exactly their previous verdicts", () => {
    const table = {
      "projects/newp/journal/2026-12-01.md": "ok",
      "projects/newp/journal/archive/2026-10.md": "ok",
      "projects/newp/journal/archive/raw/x.md": "type",
      "projects/newp/digest/d.md": "type",
      "projects/newp/digest-notes/d.md": "ok",
      "projects/newp/notes/digest.md": "ok",
      "projects/newp/corrections/x.json": "rule",
      "projects/newp/personal/x.md": "rule",
      "projects/newp/palace/behavior-policies.json": "rule",
      "projects/newp/palace/graph.json": "ok",
      "projects/newp/notes/credentials.md": "secret",
      "projects/newp/gh/token.md": "secret",
      "projects/newp/notes/x.bin": "type",
      "identity-card.md": "rule",
      "awareness.md": "ok",
      "project-aliases.json": "ok",
      "user/habits.json": "rule",
      "user/corrections/x.json": "rule",
      "config.json": "type",
      "_merge-backups/20261217T120000Z-0123abcd/merge-log.json": "type",
    };
    for (const [p, verdict] of Object.entries(table)) assert.equal(why(p), verdict, p);
  });

  it("the stored path is kept exactly as written (nothing is lower-cased or renamed)", () => {
    for (const p of ["projects/newp/Notes/Mixed-Case.md", "projects/newp/Corrections/2026-12-01--X.json", "projects/newp/Palace/Behavior-Policies.json"]) {
      const v = classifyPath(p, false, undefined);
      assert.equal(v.ok, true, p);
      assert.equal(v.rel, p);
      assert.deepEqual(v.segs, p.split("/"));
    }
  });

  it("allowlists stay exact: a case variant of an allowed root, root file or user-scope name is refused, as before", () => {
    for (const p of [
      "Projects/newp/journal/x.md", "PROJECTS/newp/journal/x.md", "User/habits.json", "user/Habits.json", "user/Corrections/x.json",
      "user/corrections/_Pending/x.json", "Identity-Card.md", "AWARENESS.md", "Project-Aliases.json", "_Merge-Backups/x/merge-log.json",
    ]) assert.equal(why(p), "type", p);
  });

  it("a case variant is never more permissive than its lower-case form", () => {
    const rank = { path: 0, type: 0, secret: 0, rule: 1, ok: 2 }; // lower = stricter
    const flip = (s) => s.split("/").map((seg, i) => (i < 2 ? seg : seg.toUpperCase())).join("/");
    for (const [lower] of GATED) {
      const up = flip(lower);
      assert.ok(rank[why(up)] <= rank[why(lower)], `${up}: ${why(up)} vs ${lower}: ${why(lower)}`);
    }
  });
});

describe("export", () => {
  it("a merge-backup folder in any letter case at the root is never exported", async () => {
    const root = mk("ar-case-tar-");
    w(root, "projects/newp/journal/2026-12-01.md", "# x\n");
    w(root, "projects/newp/Notes/_Merge-Backups.md", "# an ordinary note, not at the root\n");
    // On a case-insensitive file system "_Merge-Backups" IS the backup folder; on a case-sensitive one it can only
    // hold the same kind of copy, and the importer refuses it anyway.
    w(root, "_Merge-Backups/20261217T120000Z-0123abcd/projects/oldp/journal/a.md", "# backup\n");
    const chunks = [];
    const out = new Writable({ write(c, _e, cb) { chunks.push(Buffer.from(c)); cb(); } });
    const stats = await streamTenantTar(root, "agentrecall-u1", out);
    const buf = Buffer.concat(chunks);
    const names = [];
    for (let off = 0; off + 512 <= buf.length;) {
      const h = buf.subarray(off, off + 512);
      if (h.every((x) => x === 0)) break;
      const field = (a, n) => h.subarray(a, a + n).toString("utf8").replace(/\0.*$/, "");
      names.push((field(345, 155) ? field(345, 155) + "/" : "") + field(0, 100));
      off += 512 + Math.ceil(parseInt(field(124, 12), 8) / 512) * 512;
    }
    assert.ok(!names.some((n) => /^agentrecall-u1\/_merge-backups/i.test(n)), names.join("\n"));
    assert.ok(names.includes("agentrecall-u1/projects/newp/Notes/_Merge-Backups.md"), "only the root folder is excluded");
    assert.equal(stats.skipped, 0, "the excluded folder is not counted as skipped");
  });
});
