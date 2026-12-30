// packages/core/test/lesson-false-merge.test.mjs
//
// False lesson merges (hosted, 2026-11-28). One session_end with three new
// lessons stored two of them under OLD, unrelated titles:
//   "Hosted slugs must be folded to lowercase before any path or index use"
//     → resurrected "Hosted token/usage metrics must stay aggregate unless PRIVACY.md changes"
//   "Guard tests that grep source must match multi-line forms"
//     → resurrected "A guard test that bans bare characters distorts Chinese copy; ban claim patterns instead"
// The pairs share one or two words ("hosted", "must"; "guard", "test"). A
// false merge drops the new lesson's title and evidence and revives an
// unrelated one, so lesson memory degrades on every save.
//
// Awareness: the 3.5.x rule (archive title cut to 3 keywords, any 2 shared →
// resurrect) produced exactly these two (the awareness tests below fail on
// v3.5.4); findAwarenessTwin (3.6.3) already keeps them apart, so here they
// are regression guards. Index: the observed pairs never merged there (0.25 /
// 0.11 containment), but findSimilarInsight's containment rule (shared /
// shorter >= 0.6) merged a short title into a long one on generic words. The
// synthetic "apart" cases below fail on main and pass with titleMatchScore's
// coverage floor. Genuine paraphrases still merge.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

import { addInsight, readAwarenessState, readAwarenessArchive } from "../dist/palace/awareness.js";
import { findSimilarInsight, normalizeTitle, addIndexedInsight, readInsightsIndex } from "../dist/palace/insights-index.js";
import { sessionEnd } from "../dist/tools-logic/session-end.js";

let root;

beforeEach(() => {
  root = path.join(tmpdir(), `ar-false-merge-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  fs.mkdirSync(root, { recursive: true });
  process.env.AGENT_RECALL_ROOT = root;
});

afterEach(() => {
  delete process.env.AGENT_RECALL_ROOT;
  fs.rmSync(root, { recursive: true, force: true });
});

// ── The two observed pairs (verbatim titles) ────────────────────────────────
const OLD_PRIVACY = {
  title: "Hosted token/usage metrics must stay aggregate unless PRIVACY.md changes",
  evidence: "Usage dashboard showed per-tenant token counts; PRIVACY.md promises aggregates only",
};
const NEW_SLUGS = {
  title: "Hosted slugs must be folded to lowercase before any path or index use",
  evidence: "Mixed-case project slug created a second tenant directory and split the lesson index",
};
const OLD_GUARD = {
  title: "A guard test that bans bare characters distorts Chinese copy; ban claim patterns instead",
  evidence: "Banning the bare word forced awkward Chinese wording in the README",
};
const NEW_GUARD = {
  title: "Guard tests that grep source must match multi-line forms",
  evidence: "The grep guard missed a call split across three lines and the banned API shipped",
};
const PAIRS = [
  ["slugs vs privacy", NEW_SLUGS, OLD_PRIVACY],
  ["guard grep vs guard Chinese copy", NEW_GUARD, OLD_GUARD],
];

function stored(lesson, extra = {}) {
  return {
    id: `insight-${Math.random().toString(16).slice(2)}`,
    title: lesson.title,
    evidence: lesson.evidence,
    confirmations: 3,
    lastConfirmed: "2026-11-01T00:00:00.000Z",
    appliesWhen: ["fixture"],
    source: "fixture",
    source_project: "agentrecall",
    trend: "stable",
    ...extra,
  };
}

function writeTop(topInsights) {
  fs.writeFileSync(
    path.join(root, "awareness-state.json"),
    JSON.stringify({ identity: "t", topInsights, compoundInsights: [], trajectory: "", blindSpots: [], lastUpdated: "2026-11-01T00:00:00.000Z" }),
  );
}

function writeArchive(list) {
  fs.writeFileSync(path.join(root, "awareness-archive.json"), JSON.stringify(list));
}

function add(lesson) {
  return addInsight({ title: lesson.title, evidence: lesson.evidence, appliesWhen: ["hosted"], source: "test", source_project: "agentrecall" });
}

function indexEntry(title) {
  return { id: `idx-${title.length}`, title, source: "t", applies_when: [], severity: "minor", confirmed_count: 1, last_confirmed: "2026-11-01T00:00:00.000Z" };
}

describe("awareness: the observed pairs are separate lessons", () => {
  for (const [label, fresh, old] of PAIRS) {
    it(`archive: does not resurrect the old lesson (${label})`, async () => {
      writeArchive([stored(old)]);
      const r = await add(fresh);
      assert.equal(r.action, "added");
      assert.equal(r.resurrected, undefined, "no resurrection");
      assert.equal(r.insight.title, fresh.title, "stored under its own title");
      assert.equal(r.insight.evidence, fresh.evidence, "own evidence, nothing appended");
      assert.deepEqual(readAwarenessArchive().map((i) => i.title), [old.title], "old lesson stays archived");
    });

    it(`top list: does not merge into the old lesson (${label})`, async () => {
      writeTop([stored(old)]);
      const r = await add(fresh);
      assert.equal(r.action, "added", "not merged");
      assert.equal(r.insight.title, fresh.title);
      const top = readAwarenessState().topInsights;
      assert.equal(top.find((i) => i.title === old.title).confirmations, 3, "old lesson not strengthened");
      assert.equal(top.find((i) => i.title === old.title).evidence, old.evidence, "old evidence untouched");
    });
  }

  it("session_end with the observed three lessons reports no merge or resurrection", async () => {
    writeArchive([stored(OLD_PRIVACY), stored(OLD_GUARD)]);
    const third = {
      title: "Lesson index caps must evict by fair share per project",
      evidence: "One project's 240 saves pushed every other project's lessons out",
      applies_when: ["lessons"],
    };
    const r = await sessionEnd({
      summary: "Hosted slug fix and guard tests",
      insights: [
        { title: NEW_SLUGS.title, evidence: NEW_SLUGS.evidence, applies_when: ["hosted"] },
        { title: NEW_GUARD.title, evidence: NEW_GUARD.evidence, applies_when: ["tests"] },
        third,
      ],
      project: "agentrecall",
    });
    assert.equal(r.insights_resurrected, undefined, "nothing resurrected");
    assert.equal(r.insights_merged, undefined, "nothing merged");
    const titles = readAwarenessState().topInsights.map((i) => i.title);
    for (const t of [NEW_SLUGS.title, NEW_GUARD.title, third.title]) assert.ok(titles.includes(t), `stored: ${t}`);
    assert.ok(!titles.includes(OLD_PRIVACY.title) && !titles.includes(OLD_GUARD.title), "old lessons stay archived");
  });

  it("a genuine paraphrase still resurrects its archived lesson", async () => {
    const archived = {
      title: "Hosted slugs must be normalized to lowercase before any path or index use",
      evidence: "Mixed-case slug split the tenant directory",
    };
    writeArchive([stored(archived)]);
    const r = await add(NEW_SLUGS);
    assert.equal(r.resurrected, true);
    assert.equal(r.insight.title, archived.title);
  });

  it("a genuine paraphrase still merges into its top lesson", async () => {
    const existing = {
      title: "Guard tests that grep the source must match multi-line call forms",
      evidence: "A grep guard missed a split call",
    };
    writeTop([stored(existing)]);
    const r = await add(NEW_GUARD);
    assert.equal(r.action, "merged");
    assert.equal(r.insight.title, existing.title);
  });
});

describe("insights index: a few generic shared words never merge", () => {
  const NEVER = [
    // the observed pairs (both directions)
    [NEW_SLUGS.title, OLD_PRIVACY.title],
    [NEW_GUARD.title, OLD_GUARD.title],
    // short title, generic words only: containment 3/5 = 0.6 merged before
    ["Hosted data must stay private", OLD_PRIVACY.title],
    // "source / must / match": containment 3/5 = 0.6 merged before
    ["Source maps must match the build", NEW_GUARD.title],
    // one shared token: containment 1/1 = 1.0 merged before
    ["Docker", "Docker layer caching cuts build time in CI"],
    // short generalisation of a long lesson: kept apart on purpose (a duplicate loses nothing)
    ["Run migrations before deploy", "Always run database migrations before you deploy new code"],
  ];
  for (const [a, b] of NEVER) {
    it(`apart: "${a}" / "${b}"`, () => {
      assert.equal(findSimilarInsight(a, [indexEntry(b)]), null);
      assert.equal(findSimilarInsight(b, [indexEntry(a)]), null);
    });
  }

  const SAME = [
    ["Always run database migrations before deploying new code", "Run database migrations before deploying code"],
    ["Token-bucket rate limiting absorbs bursts better than fixed windows", "Token-bucket rate limiting absorbs bursts in the gateway too"],
    ["Hosted slugs must be normalized to lowercase before any path or index use", NEW_SLUGS.title],
    ["Use pnpm workspaces", "Use pnpm workspaces in the monorepo"],
    ["Avoid eval", "Avoid eval!"],
    ["Docker!", "docker"],
    // CJK paraphrases (fix #3 fixtures, cjk-insights-promotion.test.mjs)
    ["部署前必须运行测试", "部署之前必须要运行测试"],
    ["部署前必须运行测试", "部署前一定要运行测试"],
    ["永远不要跳过代码审查", "不要跳过代码审查"],
    ["在 staging 环境验证 nginx 配置变更", "在 staging 环境中验证 nginx 的配置变更"],
  ];
  for (const [a, b] of SAME) {
    it(`same: "${a}" / "${b}"`, () => {
      assert.ok(normalizeTitle(a).size > 0);
      assert.equal(findSimilarInsight(a, [indexEntry(b)])?.title, b);
      assert.equal(findSimilarInsight(b, [indexEntry(a)])?.title, a);
    });
  }

  it("of two titles containing the query, the closer-sized one wins (not list order)", () => {
    const far = indexEntry("Use pnpm workspaces for every package in the monorepo build");
    const near = indexEntry("Use pnpm workspaces everywhere");
    assert.equal(findSimilarInsight("Use pnpm workspaces", [far, near])?.title, near.title);
    assert.equal(findSimilarInsight("Use pnpm workspaces", [near, far])?.title, near.title);
  });

  it("addIndexedInsight keeps the short generic title as its own entry", async () => {
    await addIndexedInsight({ title: OLD_PRIVACY.title, source: "t", applies_when: [], projects: ["agentrecall"], severity: "important" });
    await addIndexedInsight({ title: "Hosted data must stay private", source: "t", applies_when: [], projects: ["agentrecall"], severity: "important" });
    const idx = readInsightsIndex().insights;
    assert.equal(idx.length, 2);
    assert.ok(idx.every((i) => i.confirmed_count === 1));
  });
});
