// Lesson recall over a large store (2026-12-30). recallInsights searched only
// keywords (applies_when, skill_tags), by substring and with every word worth the same, so a
// lesson was not found by its own title and common words drowned rare ones:
// a replay of 287 real lessons found 33 % of them in the top 20. It now ranks
// by rare words over title + keywords (BM25), which the higher index limit
// (INSIGHTS_INDEX_CAP) needs: more stored lessons, more competitors.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

import { addIndexedInsight, readInsightsIndex, recallInsights } from "../dist/palace/insights-index.js";

let root;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(tmpdir(), "ar-lesson-rank-"));
  process.env.AGENT_RECALL_ROOT = root;
});
afterEach(() => {
  delete process.env.AGENT_RECALL_ROOT;
  fs.rmSync(root, { recursive: true, force: true });
});

let seq = 0;
const entry = (title, applies_when = [], extra = {}) => ({
  id: `idx-${++seq}`, title, source: "fixture", applies_when, projects: ["proj-a"], severity: "important",
  confirmed_count: 1, last_confirmed: "2026-12-01T00:00:00.000Z", ...extra,
});
const write = (insights) =>
  fs.writeFileSync(path.join(root, "insights-index.json"), JSON.stringify({ version: "1.0.0", updated: "x", insights }));
const titles = (query, limit = 5, project) => recallInsights(query, limit, project).map((i) => i.title);

describe("recallInsights ranking", () => {
  it("finds a lesson by the words of its title, not only its keywords", () => {
    write([entry("Zod regex becomes a JSON Schema pattern", ["tool schemas"]), entry("Rotate keys monthly", ["security"])]);
    assert.deepEqual(titles("why does the regex fail"), ["Zod regex becomes a JSON Schema pattern"]);
  });

  it("a rare word outranks words that many lessons share", () => {
    const common = Array.from({ length: 30 }, (_, i) => entry(`Deploy release checklist item ${i}`, ["deploy", "release", "production"]));
    write([...common, entry("Quokka service needs a warm cache", ["cache"])]);
    assert.equal(titles("deploy release of the quokka service to production")[0], "Quokka service needs a warm cache");
  });

  it("a word inside another word is not a match", () => {
    write([entry("Artwork export needs sRGB", ["art"]), entry("Warm the cache at start", ["start"])]);
    assert.deepEqual(titles("before you start"), ["Warm the cache at start"]);
  });

  it("other forms of a word and attached punctuation still match", () => {
    write([entry("Check the queue first", ["deployment"])]);
    assert.equal(titles("two (deployments), one failed").length, 1);
  });

  it("a query finds the other common forms of a keyword, both ways", () => {
    for (const [a, b] of [["rule", "rules"], ["file", "files"], ["cache", "caches"], ["cache", "caching"], ["class", "classes"], ["release", "releasing"],
      ["query", "queries"], ["queue", "queues"], ["run", "running"], ["commit", "committed"], ["auth", "authentication"], ["type", "TypeScript"], ["PR", "PRs"],
      ["배포", "배포할"], ["앱", "앱"], ["デプロイ", "デプロイする"], ["API", "APIのキー"]]) {
      write([entry("Zebra", [a]), entry("Marmalade", ["quokka"])]);
      assert.deepEqual(titles(b), ["Zebra"], `${b} finds ${a}`);
      write([entry("Zebra", [b]), entry("Marmalade", ["quokka"])]);
      assert.deepEqual(titles(a), ["Zebra"], `${a} finds ${b}`);
    }
  });

  it("the word itself outranks a word that only begins like it", () => {
    write([entry("Service tokens expire"), entry("Restart the server after config change")]);
    assert.equal(titles("server")[0], "Restart the server after config change");
  });

  it("a Japanese particle alone is not a match", () => {
    write([entry("zebra 設定の確認"), entry("料金表を更新する")]);
    assert.deepEqual(titles("料金の支払い"), ["料金表を更新する"]);
  });

  it("a two-letter word such as CI is searchable", () => {
    write([entry("Pin the runner image", ["CI"]), entry("Rotate keys monthly", ["security"])]);
    assert.deepEqual(titles("CI/CD is red"), ["Pin the runner image"]);
  });

  it("Chinese text matches on segmented words", () => {
    write([entry("部署之前必须检查缓存", ["发布"]), entry("合同需要确认注册信息", ["合同"])]);
    assert.equal(titles("这次部署的缓存有问题")[0], "部署之前必须检查缓存");
  });

  it("at equal text, the asking project's lesson and the more confirmed lesson come first", () => {
    write([
      entry("Retry webhook alpha", ["webhook"], { projects: ["proj-b"] }),
      entry("Retry webhook bravo", ["webhook"]),
    ]);
    assert.equal(titles("webhook", 5, "proj-a")[0], "Retry webhook bravo");
    write([entry("Retry webhook alpha", ["webhook"]), entry("Retry webhook bravo", ["webhook"], { confirmed_count: 4 })]);
    assert.equal(titles("webhook")[0], "Retry webhook bravo");
  });

  it("no shared word means no result, and an entry without keywords does not throw", () => {
    write([entry("Rotate keys monthly"), { ...entry("Hand edited"), applies_when: undefined }]);
    assert.deepEqual(titles("quarterly invoice"), []);
    assert.deepEqual(titles("the and of"), []);
  });
});

describe("insights index limit", () => {
  it("lesson 201 pushes nothing out", async () => {
    write(Array.from({ length: 200 }, (_, i) => entry(`Lesson number${i} about topic${i} zone${i}`, ["x"], { projects: ["proj-b"] })));
    const evicted = [];
    const saved = await addIndexedInsight(
      { title: "Unrelated quokka cache rule", source: "a", applies_when: ["cache"], projects: ["proj-a"], severity: "important" },
      { onEvict: (e) => evicted.push(e.title) },
    );
    assert.ok(saved);
    assert.deepEqual(evicted, []);
    assert.equal(readInsightsIndex().insights.length, 201);
  });
});
