/**
 * project-aliases.test.mjs — owner-created project slug aliases (<root>/project-aliases.json).
 *
 * The alias table is written by `ar project merge` (and setProjectAlias); every slug-level and directory-level reader
 * follows it, and a hand-edited or imported file can never smuggle an unvalidated slug into a path.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

import * as core from "../dist/index.js";
import { stderrOf } from "./helpers/temp-core.mjs";

const roots = [];
process.on("exit", () => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });
const mkRoot = (tag) => { const r = fs.mkdtempSync(path.join(tmpdir(), `ar-alias-${tag}-`)); roots.push(r); return r; };
const mkProject = (root, slug) => fs.mkdirSync(path.join(root, "projects", slug, "journal"), { recursive: true });
const writeAliases = (root, aliases) => fs.writeFileSync(path.join(root, "project-aliases.json"), typeof aliases === "string" ? aliases : JSON.stringify({ version: 1, aliases }));
const tctx = (root, extra = {}) => ({ root, sid: "a1a1a1", defaultProject: "main", ...extra });

let root;
beforeEach(() => {
  root = mkRoot("t");
  core.setRoot(root);
  core.resetProjectAliasCache();
});

describe("setProjectAlias", () => {
  it("writes the table atomically and resolves explicit old slugs locally", async () => {
    mkProject(root, "newp");
    await core.setProjectAlias("oldp", "newp");
    const file = JSON.parse(fs.readFileSync(path.join(root, "project-aliases.json"), "utf-8"));
    assert.equal(file.version, 1);
    assert.equal(file.aliases.oldp.to, "newp");
    assert.equal(file.aliases.oldp.merge_id, null);
    assert.equal(await core.resolveProject("oldp"), "newp");
    assert.equal(await core.resolveProject("newp"), "newp");
    assert.deepEqual(core.resolveProjectAlias("oldp"), { slug: "newp", via: "oldp" });
    assert.deepEqual(core.resolveProjectAlias("other"), { slug: "other" });
  });

  it("refuses a self-alias, a cycle, invalid slugs, sentinels and auto", async () => {
    mkProject(root, "a");
    mkProject(root, "b");
    await assert.rejects(core.setProjectAlias("a", "a"), /itself/);
    for (const bad of ["../x", "auto", "_user", "_unclaimed", "Bad Slug", "", "a/b", "x".repeat(65)]) {
      await assert.rejects(core.setProjectAlias(bad, "b"), /not a valid project slug/, `from ${JSON.stringify(bad)}`);
      await assert.rejects(core.setProjectAlias("zz", bad), /not a valid project slug/, `to ${JSON.stringify(bad)}`);
    }
    // a → b exists as an alias (b's dir exists, a's dir is removed first); then b → a would be a cycle.
    fs.rmSync(path.join(root, "projects", "a"), { recursive: true });
    await core.setProjectAlias("a", "b");
    fs.rmSync(path.join(root, "projects", "b"), { recursive: true });
    mkProject(root, "a");
    await assert.rejects(core.setProjectAlias("b", "a"), /cycle/);
    assert.ok(!("b" in core.readProjectAliases().aliases), "nothing written on refusal");
  });

  it("refuses a target without a directory and a source whose directory still exists", async () => {
    await assert.rejects(core.setProjectAlias("oldp", "ghost"), /has no directory/);
    mkProject(root, "newp");
    mkProject(root, "oldp");
    await assert.rejects(core.setProjectAlias("oldp", "newp"), /still has a directory/);
    assert.ok(!fs.existsSync(path.join(root, "project-aliases.json")));
  });
});

describe("resolution", () => {
  it("follows a chain transitively", async () => {
    mkProject(root, "c");
    writeAliases(root, { a: { to: "b", created: "2026-12-01T00:00:00Z", merge_id: null }, b: { to: "c", created: "2026-12-01T00:00:00Z", merge_id: null } });
    assert.deepEqual(core.resolveProjectAlias("a"), { slug: "c", via: "a" });
    assert.equal(await core.resolveProject("a"), "c");
  });

  it("a cycle or an over-deep chain resolves to the input and warns on stderr", async () => {
    writeAliases(root, { a: { to: "b" }, b: { to: "a" } });
    const [r, warned] = await stderrOf(() => core.resolveProjectAlias("a"), "cycle");
    assert.deepEqual(r, { slug: "a" });
    assert.equal(warned, 1);
    const deep = {};
    for (let i = 0; i < 10; i++) deep[`p${i}`] = { to: `p${i + 1}` };
    const root2 = mkRoot("deep");
    writeAliases(root2, deep);
    assert.deepEqual(core.resolveProjectAlias("p0", root2), { slug: "p0" });
  });

  it("a hand-edited file with traversal or invalid slugs is ignored entry by entry", async () => {
    mkProject(root, "newp");
    writeAliases(root, {
      "../evil": { to: "newp" }, "oldp": { to: "../x" }, "Bad Slug": { to: "newp" }, "auto": { to: "newp" },
      "_user": { to: "newp" }, "goodp": { to: "newp", merge_id: "../../etc" }, "selfp": { to: "selfp" },
    });
    const table = core.readProjectAliases().aliases;
    assert.deepEqual(Object.keys(table), ["goodp"]);
    // R6: a malformed merge id is never passed on, but the alias still counts as merge-created (not manual).
    assert.notEqual(table.goodp.merge_id, null, "a malformed merge id keeps the alias a merge alias");
    assert.ok(!table.goodp.merge_id.includes(".."), "the malformed value itself is dropped");
    assert.deepEqual(core.resolveProjectAlias("oldp"), { slug: "oldp" });
    assert.deepEqual(core.resolveProjectAlias("../evil"), { slug: "../evil" });
    assert.ok(core.projectSubPath("oldp").startsWith(path.join(root, "projects") + path.sep), "the path builder stays inside projects/");
    assert.ok(!core.projectSubPath("oldp").includes(".."));
  });

  it("a corrupt or missing file means no aliases", async () => {
    assert.deepEqual(core.readProjectAliases().aliases, {});
    writeAliases(root, "{ not json");
    assert.deepEqual(core.readProjectAliases().aliases, {});
    assert.deepEqual(core.resolveProjectAlias("oldp"), { slug: "oldp" });
    writeAliases(root, JSON.stringify([1, 2]));
    assert.deepEqual(core.readProjectAliases().aliases, {});
  });

  it("projectSubPath(old) lands in the target directory; the raw builder does not", async () => {
    mkProject(root, "newp");
    await core.setProjectAlias("oldp", "newp");
    assert.equal(core.projectSubPath("oldp", "journal"), path.join(root, "projects", "newp", "journal"));
    assert.equal(core.projectSubPathNoAlias("oldp", "journal"), path.join(root, "projects", "oldp", "journal"));
    assert.equal(core.journalDir("oldp"), path.join(root, "projects", "newp", "journal"));
  });

  it("exports the cache TTL (≤ 1000 ms) and sees a rewritten file after it", async () => {
    assert.ok(core.PROJECT_ALIAS_CACHE_TTL_MS > 0 && core.PROJECT_ALIAS_CACHE_TTL_MS <= 1000);
    mkProject(root, "newp");
    assert.deepEqual(core.resolveProjectAlias("oldp"), { slug: "oldp" });
    writeAliases(root, { oldp: { to: "newp" } }); // another process writes the file
    await new Promise((r) => setTimeout(r, core.PROJECT_ALIAS_CACHE_TTL_MS + 50));
    assert.equal(core.resolveProjectAlias("oldp").slug, "newp");
  });
});

describe("hosted (tenant) routing", () => {
  it("an explicit old slug, lastProject and a recency entry naming the old slug all route to the target", async () => {
    mkProject(root, "newp");
    mkProject(root, "other");
    writeAliases(root, { oldp: { to: "newp" } });
    const explicit = await core.withTenant(tctx(root), () => core.routeTenantProject("OldP"));
    assert.deepEqual(explicit, { slug: "newp", routed_by: "explicit" });
    const last = await core.withTenant(tctx(root, { lastProject: "oldp" }), () => core.routeTenantProject(undefined));
    assert.deepEqual(last, { slug: "newp", routed_by: "last_project" });
    fs.writeFileSync(path.join(root, "recent-sessions.jsonl"), JSON.stringify({ ts: "2026-12-01T00:00:00Z", sid: "s1", slug: "oldp", title: "t" }) + "\n");
    const recency = await core.withTenant(tctx(root), () => core.routeTenantProject(undefined));
    assert.deepEqual(recency, { slug: "newp", routed_by: "recency" });
  });

  it("a second tenant is unaffected by the first tenant's aliases", async () => {
    mkProject(root, "newp");
    writeAliases(root, { oldp: { to: "newp" } });
    const other = mkRoot("t2");
    mkProject(other, "oldp");
    mkProject(other, "zeta");
    const r = await core.withTenant(tctx(other), () => core.routeTenantProject("oldp"));
    assert.deepEqual(r, { slug: "oldp", routed_by: "explicit" });
    assert.equal(core.resolveProjectAlias("oldp", other).slug, "oldp");
    assert.equal(core.resolveProjectAlias("oldp", root).slug, "newp");
  });
});

describe("session_start", () => {
  it("says so once when the caller NAMED an alias, and writes nothing for it", async () => {
    mkProject(root, "newp");
    fs.writeFileSync(path.join(root, "projects", "newp", "journal", "2026-12-01.md"), "# 2026-12-01\n\nwork\n");
    writeAliases(root, { oldp: { to: "newp", merge_id: "20261217T120000Z-0123abcd" } });
    const viaOld = await core.withDeferredBookkeeping(() => core.sessionStart({ project: "oldp" }));
    assert.equal(viaOld.project, "newp");
    assert.equal(viaOld.project_alias_of, "oldp");
    assert.match(core.renderSessionStart(viaOld), /Project "oldp" is now "newp" \(merged by the owner\)/);
    const direct = await core.withDeferredBookkeeping(() => core.sessionStart({ project: "newp" }));
    assert.equal(direct.project_alias_of, undefined);
    assert.doesNotMatch(core.renderSessionStart(direct), /is now "newp"/);
    assert.ok(!fs.existsSync(path.join(root, "projects", "oldp")), "the old slug never gets a directory");
  });
});

describe("store doctor", () => {
  it("warns when an alias source directory exists again, and adds no check when there are no aliases", async () => {
    mkProject(root, "newp");
    const plain = await core.runStoreDoctor();
    assert.ok(!plain.checks.some((c) => c.name === "alias_source_reappeared"));
    await core.setProjectAlias("oldp", "newp");
    const ok = await core.runStoreDoctor();
    assert.equal(ok.checks.find((c) => c.name === "alias_source_reappeared")?.level, "ok");
    mkProject(root, "oldp");
    const warn = await core.runStoreDoctor();
    const c = warn.checks.find((x) => x.name === "alias_source_reappeared");
    assert.equal(c?.level, "warn");
    assert.match(JSON.stringify(c), /oldp/);
  });
});

describe("review round 1", () => {
  it("N1: an alias source is never a routing candidate, even when its directory reappeared", async () => {
    for (const p of ["newp", "other"]) mkProject(root, p);
    writeAliases(root, { oldp: { to: "newp" } });
    mkProject(root, "oldp"); // the old folder came back (a stale process wrote under the old name)
    core.resetProjectAliasCache();
    const slugs = await core.withTenant(tctx(root), async () => core.tenantProjectSlugs());
    assert.deepEqual(slugs, ["newp", "other"]);
    const route = await core.withTenant(tctx(root), () => core.routeTenantProject(undefined, "oldp oldp oldp"));
    assert.notEqual(route.slug, "oldp");
  });

  it("N2: the per-root alias cache is bounded", () => {
    for (let i = 0; i < core.PROJECT_ALIAS_CACHE_MAX + 50; i++) core.resolveProjectAlias("x", path.join(root, `tenant-${i}`));
    assert.ok(core.projectAliasCacheSize() <= core.PROJECT_ALIAS_CACHE_MAX, `${core.projectAliasCacheSize()}`);
  });

  it("S3: alias sources named like Object.prototype members are plain keys", async () => {
    mkProject(root, "newp");
    writeAliases(root, { constructor: { to: "newp" } });
    core.resetProjectAliasCache();
    assert.equal(core.resolveProjectAlias("constructor").slug, "newp");
    assert.equal(await core.removeProjectAlias("tostring"), false);
    assert.equal(await core.removeProjectAlias("constructor"), true);
    assert.equal(await core.removeProjectAlias("constructor"), false);
  });
});

describe("A1 manual aliases (ar project alias / unalias)", () => {
  const code = async (p) => { try { await p; return "ok"; } catch (e) { assert.ok(e instanceof core.ProjectMergeError, String(e)); assert.ok(e.agent_instruction.length > 0); return e.code; } };
  const aliasFile = () => path.join(root, "project-aliases.json");

  it("an extra name resolves to the target for session_start and remember, locally and in a tenant", async () => {
    mkProject(root, "agentrecall");
    fs.writeFileSync(path.join(root, "projects", "agentrecall", "journal", "2026-12-01.md"), "# 2026-12-01\n\nwork\n");
    const res = await core.createProjectAlias({ name: "robotmem", target: "agentrecall" });
    assert.deepEqual(res, { name: "robotmem", target: "agentrecall", status: "created" });
    assert.equal(core.readProjectAliases().aliases.robotmem.merge_id, null);
    assert.equal(await core.resolveProject("robotmem"), "agentrecall");
    const ss = await core.withDeferredBookkeeping(() => core.sessionStart({ project: "robotmem" }));
    assert.equal(ss.project, "agentrecall");
    assert.equal(ss.project_alias_of, "robotmem");
    assert.equal(ss.project_alias_kind, "manual");
    assert.match(core.renderSessionStart(ss), /Project "robotmem" is another name for "agentrecall" \(an alias set by the owner\)/);
    const rem = await core.remember({ content: "ROBOTMEM-FACT: the alias routes writes", project: "robotmem" });
    assert.ok(rem.success, JSON.stringify(rem));
    assert.ok(!fs.existsSync(path.join(root, "projects", "robotmem")), "nothing is written under the alias name");
    const tss = await core.withTenant(tctx(root), () => core.withDeferredBookkeeping(() => core.sessionStart({ project: "robotmem" })));
    assert.equal(tss.project, "agentrecall");
    assert.equal(tss.project_alias_kind, "manual");
    assert.deepEqual(await core.withTenant(tctx(root), () => core.routeTenantProject("robotmem")), { slug: "agentrecall", routed_by: "explicit" });
  });

  it("re-adding the same alias is a no-op; an alias of an alias stores the final target", async () => {
    mkProject(root, "agentrecall");
    await core.createProjectAlias({ name: "robotmem", target: "agentrecall" });
    const bytes = fs.readFileSync(aliasFile());
    assert.equal((await core.createProjectAlias({ name: "robotmem", target: "agentrecall" })).status, "unchanged");
    assert.ok(fs.readFileSync(aliasFile()).equals(bytes));
    assert.deepEqual(await core.createProjectAlias({ name: "rm2", target: "robotmem" }), { name: "rm2", target: "agentrecall", status: "created" });
    assert.equal(core.readProjectAliases().aliases.rm2.to, "agentrecall");
  });

  it("every refusal writes nothing", async () => {
    mkProject(root, "agentrecall");
    mkProject(root, "other");
    for (const bad of ["../x", "a/b", "..", "", "Robot", "_user", "_unclaimed", "auto", "test", "x".repeat(65), "C:evil"]) {
      assert.equal(await code(core.createProjectAlias({ name: bad, target: "agentrecall" })), "invalid_slug", `name ${JSON.stringify(bad)}`);
      assert.equal(await code(core.createProjectAlias({ name: "robotmem", target: bad })), "invalid_slug", `target ${JSON.stringify(bad)}`);
      assert.equal(await code(core.removeManualProjectAlias({ name: bad })), "invalid_slug");
    }
    assert.equal(await code(core.createProjectAlias({ name: "agentrecall", target: "agentrecall" })), "alias_cycle");
    assert.equal(await code(core.createProjectAlias({ name: "robotmem", target: "nowhere" })), "target_missing");
    await assert.rejects(core.createProjectAlias({ name: "other", target: "agentrecall" }), (e) => e.code === "name_is_project" && /use `ar project merge other agentrecall`/.test(e.agent_instruction));
    assert.ok(!fs.existsSync(aliasFile()), "no alias table was written by any refusal");
    await core.createProjectAlias({ name: "robotmem", target: "agentrecall" });
    assert.equal(await code(core.createProjectAlias({ name: "agentrecall", target: "robotmem" })), "alias_cycle");
    assert.equal(await code(core.createProjectAlias({ name: "robotmem", target: "other" })), "alias_exists");
    assert.equal(core.readProjectAliases().aliases.robotmem.to, "agentrecall");
    assert.equal(await code(core.removeManualProjectAlias({ name: "nothere" })), "not_an_alias");
  });

  it("unalias removes a manual alias; a merge-created one needs --force", async () => {
    mkProject(root, "agentrecall");
    await core.createProjectAlias({ name: "robotmem", target: "agentrecall" });
    assert.deepEqual(await core.removeManualProjectAlias({ name: "robotmem" }), { name: "robotmem", target: "agentrecall", status: "removed", merge_id: null });
    core.resetProjectAliasCache();
    assert.equal(core.resolveProjectAlias("robotmem").slug, "robotmem");
    writeAliases(root, { oldp: { to: "agentrecall", merge_id: "20261217T120000Z-0123abcd" } });
    core.resetProjectAliasCache();
    await assert.rejects(core.removeManualProjectAlias({ name: "oldp" }), (e) => {
      assert.equal(e.code, "merge_alias");
      assert.match(e.message, /split comes back/);
      assert.match(e.agent_instruction, /merge-undo 20261217T120000Z-0123abcd/);
      return true;
    });
    assert.equal(core.readProjectAliases().aliases.oldp.to, "agentrecall");
    assert.equal((await core.removeManualProjectAlias({ name: "oldp", force: true })).merge_id, "20261217T120000Z-0123abcd");
    assert.equal(core.readProjectAliases().aliases.oldp, undefined);
  });
});

describe("R6 alias kind", () => {
  it("only merge_id null (or no field) is manual; any other value, even malformed, is a merge alias", async () => {
    mkProject(root, "agentrecall");
    writeAliases(root, {
      bad: { to: "agentrecall", merge_id: "not-a-merge-id" },
      num: { to: "agentrecall", merge_id: 42 },
      man: { to: "agentrecall", merge_id: null },
      bare: { to: "agentrecall" },
    });
    core.resetProjectAliasCache();
    const t = core.readProjectAliases().aliases;
    assert.equal(t.man.merge_id, null);
    assert.equal(t.bare.merge_id, null);
    for (const k of ["bad", "num"]) {
      assert.notEqual(t[k].merge_id, null, k);
      assert.ok(!t[k].merge_id.includes("not-a-merge-id"), "the malformed value itself is never passed on");
      await assert.rejects(core.removeManualProjectAlias({ name: k }), (e) => {
        assert.equal(e.code, "merge_alias");
        assert.match(e.message, /a merge \(its merge id in project-aliases\.json is not valid\)/);
        assert.match(e.agent_instruction, /--force/);
        return true;
      });
    }
    const ss = await core.withDeferredBookkeeping(() => core.sessionStart({ project: "bad" }));
    assert.equal(ss.project_alias_kind, "merge");
    assert.equal((await core.removeManualProjectAlias({ name: "man" })).status, "removed");
    assert.equal((await core.removeManualProjectAlias({ name: "bad", force: true })).status, "removed");
    assert.deepEqual(Object.keys(core.readProjectAliases().aliases).sort(), ["bare", "num"]);
  });
});
