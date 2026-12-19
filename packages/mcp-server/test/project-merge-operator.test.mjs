/**
 * Operator CLI: `agent-recall-server project merge|merge-undo|aliases <uid> ...` — runs inside the user's tenant
 * (asOwner), checks the uid against the existing tenants, dry-run by default, structured --json errors, exit codes.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, "..", "dist", "http", "cli.js");
const dataDir = fs.mkdtempSync(path.join(tmpdir(), "ar-pm-op-"));
const home = fs.mkdtempSync(path.join(tmpdir(), "ar-pm-op-home-"));
after(() => { fs.rmSync(dataDir, { recursive: true, force: true }); fs.rmSync(home, { recursive: true, force: true }); });

function env() {
  const e = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    !k.startsWith("CLAUDE_CODE_") && k !== "CLAUDECODE" && !k.startsWith("AGENT_RECALL_") && k !== "AR_HOST" && !k.startsWith("AR_OAUTH_") && k !== "AR_PUBLIC_URL"));
  return { ...e, HOME: home, USERPROFILE: home };
}
const run = (...args) => {
  const r = spawnSync(process.execPath, [CLI, ...args, "--data", dataDir], { env: env(), encoding: "utf-8" });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};
function tenant(uid) {
  const root = path.join(dataDir, "tenants", uid);
  for (const p of ["alpha", "beta"]) {
    fs.mkdirSync(path.join(root, "projects", p, "journal"), { recursive: true });
    fs.writeFileSync(path.join(root, "projects", p, "journal", "2026-12-01.md"), `# ${p}\n\n${p} notes\n`);
  }
  return root;
}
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

describe("agent-recall-server project", () => {
  const a = tenant("user-aaa");
  const b = tenant("user-bbb");

  it("dry-run changes nothing and ends with the dry-run line", () => {
    const before = snapshot(dataDir);
    const r = run("project", "merge", "user-aaa", "alpha", "beta");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /project merge: alpha → beta/);
    assert.match(r.stdout, /\(dry-run — pass --apply to merge; nothing was changed\)/);
    assert.deepEqual(snapshot(dataDir), before);
  });

  it("refuses an unknown or malformed uid and bad slugs, with exit 2 and a structured --json error", () => {
    const before = snapshot(dataDir);
    for (const [args, code] of [
      [["project", "merge", "user-zzz", "alpha", "beta", "--json"], "unknown_uid"],
      [["project", "merge", "../user-aaa", "alpha", "beta", "--json"], "invalid_uid"],
      [["project", "merge", "user-aaa", "../alpha", "beta", "--json"], "invalid_slug"],
      [["project", "merge", "user-aaa", "alpha", "--json"], "usage"],
      [["project", "merge-undo", "user-aaa", "../../x", "--json"], "invalid_merge_id"],
      [["project", "merge", "user-aaa", "alpha", "beta", "--state-card", "x", "--json"], "invalid_option"],
    ]) {
      const r = run(...args);
      assert.equal(r.status, 2, `${args.join(" ")}: ${r.stdout}${r.stderr}`);
      const j = JSON.parse(r.stdout);
      assert.equal(j.ok, false);
      assert.equal(j.error.code, code, args.join(" "));
      assert.ok(j.error.agent_instruction);
    }
    assert.deepEqual(snapshot(dataDir), before);
  });

  it("--apply merges inside that tenant only; aliases and merge-undo work", () => {
    const otherBefore = snapshot(b);
    const r = run("project", "merge", "user-aaa", "alpha", "beta", "--apply", "--json");
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.status, "completed");
    assert.ok(!fs.existsSync(path.join(a, "projects", "alpha")));
    assert.ok(fs.existsSync(path.join(a, "_merge-backups", j.merge_id, "merge-log.json")));
    assert.deepEqual(snapshot(b), otherBefore, "the other tenant is untouched");

    const al = run("project", "aliases", "user-aaa", "--json");
    assert.equal(al.status, 0, al.stderr);
    assert.equal(JSON.parse(al.stdout).aliases.alpha.to, "beta");
    const none = run("project", "aliases", "user-bbb");
    assert.match(none.stdout, /no project aliases/);

    const u = run("project", "merge-undo", "user-aaa", j.merge_id);
    assert.equal(u.status, 0, u.stderr);
    assert.match(u.stdout, /undone .* \(strict\)/);
    assert.ok(fs.existsSync(path.join(a, "projects", "alpha", "journal", "2026-12-01.md")));
  });
});

describe("agent-recall-server project — exit handling (N4)", () => {
  it("the project command never calls process.exit() (a large plan on a pipe is never cut off)", () => {
    const src = fs.readFileSync(path.join(here, "..", "src", "http", "cli.ts"), "utf-8");
    const start = src.indexOf('if (cmd === "project") {');
    const end = src.indexOf('if (cmd === "alert") {');
    assert.ok(start > 0 && end > start);
    assert.doesNotMatch(src.slice(start, end), /process\.exit\(/);
  });

  it("a blocked dry-run with a large plan prints the whole JSON and exits 2", () => {
    const root = tenant("user-ccc");
    for (let i = 0; i < 120; i++) {
      fs.mkdirSync(path.join(root, "projects", "alpha", "corrections", "_pending"), { recursive: true });
      fs.writeFileSync(path.join(root, "projects", "alpha", "corrections", "_pending", `a${i}.json`), JSON.stringify({ id: `a${i}`, rule: `Always rule alpha ${i}`, kind: "correction", project: "alpha" }));
    }
    for (let i = 0; i < 100; i++) {
      fs.mkdirSync(path.join(root, "projects", "beta", "corrections", "_pending"), { recursive: true });
      fs.writeFileSync(path.join(root, "projects", "beta", "corrections", "_pending", `b${i}.json`), JSON.stringify({ id: `b${i}`, rule: `Always rule beta ${i}`, kind: "correction", project: "beta" }));
    }
    for (let i = 0; i < 400; i++) fs.writeFileSync(path.join(root, "projects", "alpha", "journal", `2026-10-${String(i).padStart(3, "0")}-note.md`), `# ${i}\n`);
    const r = run("project", "merge", "user-ccc", "alpha", "beta", "--json");
    assert.equal(r.status, 2, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.ok, false);
    assert.ok(out.plan.ops.length > 400, `${out.plan.ops.length}`);
    assert.equal(out.plan.blockers.length, 1);
  });
});

describe("agent-recall-server project alias / unalias (A1)", () => {
  it("works inside one tenant, refuses an unknown uid and traversal strings with exit 2", () => {
    const root = tenant("user-ddd");
    const other = tenant("user-eee");
    const otherBefore = snapshot(other);
    let r = run("project", "alias", "user-ddd", "robotmem", "beta", "--json");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).status, "created");
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, "project-aliases.json"), "utf-8")).aliases.robotmem.to, "beta");
    assert.deepEqual(snapshot(other), otherBefore, "another tenant is untouched");
    r = run("project", "aliases", "user-ddd", "--json");
    assert.equal(JSON.parse(r.stdout).aliases.robotmem.kind, "manual");
    assert.match(run("project", "aliases", "user-ddd").stdout, /robotmem -> beta {2}\(manual\)/);
    r = run("project", "alias", "user-nope", "robotmem", "beta", "--json");
    assert.equal(r.status, 2);
    assert.equal(JSON.parse(r.stdout).error.code, "unknown_uid");
    for (const bad of ["../x", "..", "a/b"]) {
      r = run("project", "alias", "user-ddd", bad, "beta", "--json");
      assert.equal(r.status, 2, bad);
      assert.equal(JSON.parse(r.stdout).error.code, "invalid_slug", bad);
    }
    r = run("project", "alias", "user-ddd", "alpha", "beta", "--json");
    assert.equal(JSON.parse(r.stdout).error.code, "name_is_project");
    r = run("project", "unalias", "user-ddd", "robotmem");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /alias removed for user-ddd/);
    r = run("project", "unalias", "user-ddd", "robotmem", "--json");
    assert.equal(r.status, 2);
    assert.equal(JSON.parse(r.stdout).error.code, "not_an_alias");
  });
});
