/**
 * `ar project merge | merge-undo | aliases` — smoke tests against a temp store: dry-run changes nothing, --apply
 * merges and aliases, --json is parseable with structured errors (code + agent_instruction), refusals exit 2.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { runCli, tmpDir, cleanupTmp } from "./helpers/run-cli.mjs";

after(cleanupTmp);

function store() {
  const root = tmpDir("ar-pm-cli-");
  const w = (rel, s) => { const p = path.join(root, ...rel.split("/")); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
  w("projects/alpha/journal/2026-12-01.md", "# 2026-12-01\n\nalpha notes\n");
  w("projects/alpha/journal/2026-12-02.md", "# 2026-12-02\n\nalpha only\n");
  w("projects/beta/journal/2026-12-01.md", "# 2026-12-01\n\nbeta notes\n");
  w("projects/alpha/palace/identity.md", "# alpha\n");
  w("projects/beta/palace/identity.md", "# beta\n");
  return root;
}
function snapshot(root) {
  const m = {};
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else m[path.relative(root, p)] = crypto.createHash("sha1").update(fs.readFileSync(p)).digest("hex");
    }
  })(root);
  return m;
}

describe("ar project merge", () => {
  it("dry-run prints the plan, ends with the dry-run line, exits 0 and changes nothing", async (t) => {
    const root = store();
    const before = snapshot(root);
    const r = await runCli(root, ["project", "merge", "alpha", "beta"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /project merge: alpha → beta/);
    assert.match(r.stdout, /append\s+projects\/alpha\/journal\/2026-12-01\.md → projects\/beta\/journal\/2026-12-01\.md/);
    assert.match(r.stdout, /keep-aside\s+projects\/alpha\/palace\/identity\.md/);
    assert.match(r.stdout, /\(dry-run — pass --apply to merge; nothing was changed\)\s*$/);
    assert.deepEqual(snapshot(root), before);
    t.diagnostic(`SAMPLE DRY-RUN OUTPUT\n${r.stdout}`);
  });

  it("--json dry-run is parseable", async () => {
    const root = store();
    const r = await runCli(root, ["project", "merge", "alpha", "beta", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.ok, true);
    assert.equal(j.dry_run, true);
    assert.ok(j.plan.ops.length > 3);
  });

  it("refusals exit 2 with a structured error in --json mode", async () => {
    const root = store();
    const before = snapshot(root);
    for (const [args, code] of [
      [["project", "merge", "../alpha", "beta", "--json"], "invalid_slug"],
      [["project", "merge", "alpha", "nowhere", "--json"], "into_missing"],
      [["project", "merge", "alpha", "beta", "--state-card", "../x", "--json"], "invalid_option"],
      [["project", "merge", "alpha", "--json"], "usage"],
      [["project", "merge-undo", "../../etc", "--json"], "invalid_merge_id"],
      [["project", "frobnicate", "--json"], "usage"],
    ]) {
      const r = await runCli(root, args);
      assert.equal(r.code, 2, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
      const j = JSON.parse(r.stdout);
      assert.equal(j.ok, false);
      assert.equal(j.error.code, code, args.join(" "));
      assert.ok(j.error.agent_instruction.length > 0);
    }
    const plain = await runCli(root, ["project", "merge", "alpha", "alpha"]);
    assert.equal(plain.code, 2);
    assert.match(plain.stderr, /agent_instruction:/);
    assert.deepEqual(snapshot(root), before);
  });

  it("--apply merges, aliases lists it, merge-undo restores it", async () => {
    const root = store();
    const before = snapshot(root);
    const r = await runCli(root, ["project", "merge", "alpha", "beta", "--apply", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.status, "completed");
    assert.ok(!fs.existsSync(path.join(root, "projects", "alpha")));
    assert.match(fs.readFileSync(path.join(root, "projects", "beta", "journal", "2026-12-01.md"), "utf-8"), /alpha notes/);

    const a = await runCli(root, ["project", "aliases", "--json"]);
    assert.equal(a.code, 0, a.stderr);
    const aj = JSON.parse(a.stdout);
    assert.equal(aj.aliases.alpha.to, "beta");
    assert.equal(aj.merges[0].merge_id, j.merge_id);
    const text = await runCli(root, ["project", "aliases"]);
    assert.match(text.stdout, /alpha → beta/);

    const again = await runCli(root, ["project", "merge", "alpha", "beta", "--apply"]);
    assert.equal(again.code, 0);
    assert.match(again.stdout, /nothing to do/);

    const u = await runCli(root, ["project", "merge-undo", j.merge_id]);
    assert.equal(u.code, 0, u.stderr);
    assert.match(u.stdout, /undone merge .* \(strict\)/);
    const after = snapshot(root);
    for (const k of Object.keys(after)) if (k.startsWith("_merge-backups")) delete after[k];
    assert.deepEqual(after, before);
  });
});

describe("ar project merge — terminal safety (F6)", () => {
  it("content-derived file names in the plan are printed with control characters escaped", async (t) => {
    const root = store();
    const evil = `notes/evil\u001b[2J\u001b]0;pwned\u0007name​.md`;
    try {
      fs.mkdirSync(path.join(root, "projects", "alpha", "notes"), { recursive: true });
      // beta already has notes/, so the plan lists alpha's notes file by file (a missing dir moves whole).
      fs.mkdirSync(path.join(root, "projects", "beta", "notes"), { recursive: true });
      fs.writeFileSync(path.join(root, "projects", "beta", "notes", "own.md"), "y\n");
      fs.writeFileSync(path.join(root, "projects", "alpha", ...evil.split("/")), "x\n");
    } catch {
      t.skip("this file system does not allow control characters in file names");
      return;
    }
    const r = await runCli(root, ["project", "merge", "alpha", "beta"]);
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /[\u001b\u0007​]/, "no raw control or invisible character reaches the terminal");
    assert.match(r.stdout, /evil\\u\{1b\}\[2J/);
    const j = JSON.parse((await runCli(root, ["project", "merge", "alpha", "beta", "--json"])).stdout);
    assert.ok(j.plan.ops.some((o) => o.path.includes("evil\u001b")), "--json keeps the exact path (JSON escapes it)");
  });
});

describe("ar project alias / unalias (A1)", () => {
  it("adds, lists apart from merge aliases, refuses with structured errors, and removes", async () => {
    const root = store();
    let r = await runCli(root, ["project", "alias", "robotmem", "beta", "--json"]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { ok: true, name: "robotmem", target: "beta", status: "created" });
    r = await runCli(root, ["project", "alias", "robotmem", "beta"]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /already points at "beta"; nothing changed/);
    r = await runCli(root, ["project", "alias", "alpha", "beta", "--json"]);
    assert.equal(r.code, 2);
    assert.equal(JSON.parse(r.stdout).error.code, "name_is_project");
    assert.match(JSON.parse(r.stdout).error.agent_instruction, /project merge alpha beta/);
    r = await runCli(root, ["project", "alias", "../x", "beta", "--json"]);
    assert.equal(r.code, 2);
    assert.equal(JSON.parse(r.stdout).error.code, "invalid_slug");
    assert.equal((await runCli(root, ["project", "merge", "alpha", "beta", "--apply"])).code, 0);
    const text = (await runCli(root, ["project", "aliases"])).stdout;
    assert.match(text, /manual aliases \(ar project alias\):\n  robotmem → beta/);
    assert.match(text, /aliases left by merges:\n  alpha → beta   merge \d{8}T\d{6}Z-[0-9a-f]{8}/);
    const j = JSON.parse((await runCli(root, ["project", "aliases", "--json"])).stdout);
    assert.equal(j.aliases.robotmem.kind, "manual");
    assert.equal(j.aliases.alpha.kind, "merge");
    r = await runCli(root, ["project", "unalias", "alpha", "--json"]);
    assert.equal(r.code, 2);
    assert.equal(JSON.parse(r.stdout).error.code, "merge_alias");
    r = await runCli(root, ["project", "unalias", "robotmem"]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /alias removed: "robotmem"/);
    r = await runCli(root, ["project", "unalias", "robotmem", "--json"]);
    assert.equal(r.code, 2);
    assert.equal(JSON.parse(r.stdout).error.code, "not_an_alias");
  });
});
