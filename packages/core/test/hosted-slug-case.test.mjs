/**
 * Hosted project slugs have one spelling.
 *
 * Hosted slugs are lowercase-only (PROJECT_SLUG_RE, the server's PROJECT_RE,
 * TenantContext.lastProject). Before this fix an explicit `project` argument
 * kept its case, so "AgentRecall-X" and "agentrecall-x" became two project
 * directories on the case-sensitive server, the mixed-case one was invisible
 * to hosted routing and /review, and an eviction of the project's own lesson
 * was reported as "another project's". Local resolution keeps its case.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

import * as core from "../dist/index.js";
import { canonicalTenantSlug } from "../dist/storage/project.js";

const ctx = (root, extra = {}) => ({ root, sid: "a1a1a1", defaultProject: "main", ...extra });
const tmp = (tag) => fs.mkdtempSync(path.join(tmpdir(), `ar-slugcase-${tag}-`));

describe("canonicalTenantSlug", () => {
  it("folds case and trims", () => {
    assert.equal(canonicalTenantSlug("AgentRecall-X"), "agentrecall-x");
    assert.equal(canonicalTenantSlug("  My_App  "), "my_app");
  });

  it("keeps the auto and empty sentinels", () => {
    assert.equal(canonicalTenantSlug("AUTO"), "auto");
    assert.equal(canonicalTenantSlug("   "), "");
  });

  it("refuses what is still not a hosted slug, naming the probable slug", () => {
    assert.throws(() => canonicalTenantSlug("My App"), /for example "my-app"/);
    assert.throws(() => canonicalTenantSlug("../evil"), /Invalid project slug/);
    assert.throws(() => canonicalTenantSlug("a".repeat(65)), /Invalid project slug/);
    assert.throws(() => canonicalTenantSlug("_user"), /Invalid project slug/);
  });

  // Slug re-review MEDIUM (2026-11-29): the hint is built by the one normalizer (normalizeProjectSlug) and never
  // glues a list of projects, or a name it had to truncate, into one 64-char "suggestion" (the junk-dir class).
  const errOf = (v) => { try { canonicalTenantSlug(v); } catch (e) { return e.message; } assert.fail(`${JSON.stringify(v)} was accepted`); };
  it("a hosted list string gets no suggestion and says one project only", () => {
    for (const list of [
      "agentrecall auto tchin-talk novada-mcp novada-test-engineering pareto-loop plywood prismma-vault",
      "agentrecall novada-mcp",
      "agentrecall\nnovada-mcp",
      "agentrecall, prismma",
    ]) {
      const m = errOf(list);
      assert.doesNotMatch(m, /for example/, `no combined suggestion for ${JSON.stringify(list)}: ${m}`);
      assert.match(m, /one project only, not a list/i, m);
    }
  });

  it("a name that normalizes past 64 bytes gets no (truncated) suggestion", () => {
    const m = errOf("My " + "Long".repeat(20));
    assert.doesNotMatch(m, /for example/, m);
    assert.match(m, /one project only, not a list/i, m);
  });

  it("a single name with spaces still gets its normalized slug, and the one-project note", () => {
    const m = errOf("My App");
    assert.match(m, /for example "my-app"/);
    assert.match(m, /one project only, not a list/i);
  });
});

describe("hosted resolution: one spelling per project", () => {
  let root;
  before(() => { root = tmp("hosted"); });
  after(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it("an explicit mixed-case project resolves to the lowercase hosted slug", async () => {
    const slug = await core.withTenant(ctx(root), () => core.resolveProject("AgentRecall-X"));
    assert.equal(slug, "agentrecall-x");
  });

  it("mixed case and lowercase route to the same project, explicitly", async () => {
    const a = await core.withTenant(ctx(root), () => core.routeTenantProject("AgentRecall-X"));
    const b = await core.withTenant(ctx(root), () => core.routeTenantProject("agentrecall-x"));
    assert.deepEqual(a, b);
    assert.deepEqual(a, { slug: "agentrecall-x", routed_by: "explicit" });
  });

  it('"AUTO" routes by evidence like "auto", not as an explicit choice', async () => {
    const r = await core.withTenant(ctx(root), () => core.routeTenantProject("AUTO"));
    assert.notEqual(r.routed_by, "explicit");
  });

  it("an invalid explicit project is refused, not created", async () => {
    await assert.rejects(core.withTenant(ctx(root), () => core.resolveProject("My App")), /Invalid project slug/);
    assert.equal(fs.existsSync(path.join(root, "projects", "My App")), false);
  });

  it("a project written under a mixed-case name is visible to hosted routing", async () => {
    const r2 = tmp("vis");
    try {
      await core.withTenant(ctx(r2), async () => {
        const slug = await core.resolveProject("AgentRecall-X");
        fs.mkdirSync(path.join(core.getRoot(), "projects", slug, "journal"), { recursive: true });
        assert.deepEqual(core.tenantProjectSlugs(), ["agentrecall-x"]);
      });
    } finally {
      fs.rmSync(r2, { recursive: true, force: true });
    }
  });
});

describe("local resolution keeps the case it was given", () => {
  let root;
  let prev;
  before(() => {
    root = tmp("local");
    prev = process.env.AGENT_RECALL_ROOT;
    process.env.AGENT_RECALL_ROOT = root;
  });
  after(() => {
    if (prev === undefined) delete process.env.AGENT_RECALL_ROOT; else process.env.AGENT_RECALL_ROOT = prev;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("an explicit mixed-case project is unchanged outside a tenant", async () => {
    assert.equal(await core.resolveProject("AgentRecall-X"), "AgentRecall-X");
  });
});

describe("lesson index: one project, two spellings", () => {
  const seedIndex = (projects, count = core.INSIGHTS_INDEX_CAP) => {
    const old = new Date(Date.UTC(2026, 0, 1)).toISOString();
    core.writeInsightsIndex({
      version: "1.0.0",
      updated: old,
      insights: Array.from({ length: count }, (_, i) => ({
        id: `idx-seed-${i}`,
        title: `seeded lesson number ${i} zeta${i} omega${i}`,
        source: "seed",
        applies_when: [`seed${i}`],
        projects,
        severity: "minor",
        confirmed_count: 1,
        last_confirmed: old,
      })),
    });
  };

  it("evicting the project's own lesson under another spelling is not reported as another project's", async () => {
    const r3 = tmp("evict");
    try {
      await core.withTenant(ctx(r3), async () => {
        seedIndex(["agentrecall-x"]);
        const res = await core.awarenessUpdate({
          project: "AgentRecall-X",
          insights: [{
            title: "Hosted slugs must be normalized to lowercase before any path or index use",
            evidence: "Explicit project AgentRecall-X and routed agentrecall-x produced two hosted project directories.",
            applies_when: ["hosted", "project slug"],
            source: "test",
            severity: "important",
          }],
        });
        const ev = res.lessons.evicted;
        assert.equal(ev.length, 1, JSON.stringify(res.lessons));
        assert.equal(ev[0].other_project, false, JSON.stringify(ev[0]));
      });
    } finally {
      fs.rmSync(r3, { recursive: true, force: true });
    }
  });

  it("a lesson of a really different project is still reported as another project's", async () => {
    const r4 = tmp("evict-other");
    try {
      await core.withTenant(ctx(r4), async () => {
        seedIndex(["some-other-app"]);
        const res = await core.awarenessUpdate({
          project: "agentrecall-x",
          insights: [{
            title: "Hosted slugs must be normalized to lowercase before any path or index use",
            evidence: "Explicit project AgentRecall-X and routed agentrecall-x produced two hosted project directories.",
            applies_when: ["hosted", "project slug"],
            source: "test",
            severity: "important",
          }],
        });
        assert.equal(res.lessons.evicted.length, 1, JSON.stringify(res.lessons));
        assert.equal(res.lessons.evicted[0].other_project, true);
      });
    } finally {
      fs.rmSync(r4, { recursive: true, force: true });
    }
  });

  it("remember files a lesson under the resolved slug, never the raw argument", async () => {
    const r6 = tmp("remember");
    try {
      await core.withTenant(ctx(r6), async () => {
        const content = "Hosted project slugs fold to lowercase so one project never splits into two directories.";
        await core.smartRemember({ content, context: "lesson", project: "AgentRecall-X" });
        await core.smartRemember({ content: "Raw project arguments must never be stored as the literal auto project name.", context: "lesson", project: "auto" });
        const projects = core.readInsightsIndex().insights.flatMap((i) => i.projects ?? []);
        assert.ok(projects.length >= 1, JSON.stringify(core.readInsightsIndex().insights));
        assert.ok(!projects.includes("AgentRecall-X"), JSON.stringify(projects));
        assert.ok(!projects.includes("auto"), JSON.stringify(projects));
        assert.ok(projects.includes("agentrecall-x"), JSON.stringify(projects));
      });
    } finally {
      fs.rmSync(r6, { recursive: true, force: true });
    }
  });

  it("confirming a lesson from a second spelling does not add the project twice", async () => {
    const r5 = tmp("merge");
    try {
      await core.withTenant(ctx(r5), async () => {
        seedIndex(["agentrecall-x"], 1);
        const hit = await core.addIndexedInsight({
          title: "seeded lesson number 0 zeta0 omega0",
          source: "test",
          applies_when: ["seed0"],
          projects: ["AgentRecall-X", "other-app", "OTHER-APP"],
          severity: "minor",
        });
        assert.equal(hit.confirmed_count, 2);
        assert.deepEqual(hit.projects, ["agentrecall-x", "other-app"]);
      });
    } finally {
      fs.rmSync(r5, { recursive: true, force: true });
    }
  });
});
