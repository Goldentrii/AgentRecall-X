// packages/core/test/lesson-fair-share.test.mjs
//
// All projects of one memory share the capped lesson stores (insights index
// INSIGHTS_INDEX_CAP, awareness top list 20, awareness archive 50). A full store used to give
// up the oldest lowest-tier lesson of ANY project (index, archive) or the
// NEWEST one (top list), so:
//   - 3.5.3 memory test: project A kept 19 of 60 lessons after project B saved 240;
//   - 2026-12-14: one save of 3 lessons evicted 3 lessons of an unrelated
//     project, and lessons 2 and 3 of the save each demoted the one before.
// Fair share (src/palace/fair-share.ts): the project owning the most lessons
// gives one up, the saving project on a tie, then the oldest.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

import { pickFairShareVictim } from "../dist/palace/fair-share.js";
import { addIndexedInsight, readInsightsIndex, INSIGHTS_INDEX_CAP as CAP } from "../dist/palace/insights-index.js";
import { addInsight, readAwarenessState, readAwarenessArchive } from "../dist/palace/awareness.js";

// Title number no seeded entry has.
const NEW = CAP + 500;
const HALF = CAP / 2;

let root;

beforeEach(() => {
  root = path.join(tmpdir(), `ar-fair-share-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  fs.mkdirSync(root, { recursive: true });
  process.env.AGENT_RECALL_ROOT = root;
});

afterEach(() => {
  delete process.env.AGENT_RECALL_ROOT;
  fs.rmSync(root, { recursive: true, force: true });
});

// Mutually dissimilar titles (no shared keyword, no substring), as in lesson-save-report.test.mjs.
function word(i, pos) {
  const a = "abcdefghijklmnopqrstuvwxyz";
  return `q${a[pos]}${a[Math.floor(i / 676) % 26]}${a[Math.floor(i / 26) % 26]}${a[i % 26]}x`;
}
const title = (i) => `${word(i, 0)} ${word(i, 1)} ${word(i, 2)} ${word(i, 3)}`;
const at = (minute) => new Date(Date.UTC(2026, 0, 1) + minute * 60_000).toISOString();

function indexEntry(i, project, minute, count = 1) {
  return {
    id: `idx-${i}`,
    title: title(i),
    source: "fixture",
    applies_when: ["fixture"],
    projects: project === null ? [] : [project],
    severity: "important",
    confirmed_count: count,
    last_confirmed: at(minute),
  };
}

function topEntry(i, project, minute, confirmations = 1) {
  return {
    id: `insight-${i}`,
    title: title(i),
    evidence: `evidence for lesson ${i}`,
    confirmations,
    lastConfirmed: at(minute),
    appliesWhen: ["fixture"],
    source: "fixture",
    source_project: project,
    trend: "stable",
  };
}

function writeIndex(insights) {
  fs.writeFileSync(path.join(root, "insights-index.json"), JSON.stringify({ version: "1.0.0", updated: "x", insights }));
}
function writeTop(topInsights) {
  fs.writeFileSync(
    path.join(root, "awareness-state.json"),
    JSON.stringify({ identity: "t", topInsights, compoundInsights: [], trajectory: "", blindSpots: [], lastUpdated: at(0) }),
  );
}
function writeArchive(entries) {
  fs.writeFileSync(path.join(root, "awareness-archive.json"), JSON.stringify(entries));
}
const countBy = (list, key) => list.reduce((m, e) => { const k = key(e); m[k] = (m[k] ?? 0) + 1; return m; }, {});

describe("pickFairShareVictim", () => {
  const base = { isCandidate: () => true, ownersOf: (e) => e.p, ageOf: (e) => e.t };

  it("the project owning the most lessons gives one up, oldest first", () => {
    const xs = [{ p: ["a"], t: 1 }, { p: ["b"], t: 5 }, { p: ["b"], t: 3 }, { p: ["b"], t: 4 }];
    assert.equal(pickFairShareVictim(xs, base), 2);
  });

  it("the incoming lesson counts for its project, and the saving project gives up its own on a tie", () => {
    // a: 2 + incoming = 3, b: 3 → tie → a's oldest, although b's is older.
    const xs = [{ p: ["b"], t: 0 }, { p: ["a"], t: 7 }, { p: ["b"], t: 1 }, { p: ["a"], t: 6 }, { p: ["b"], t: 2 }];
    assert.equal(pickFairShareVictim(xs, { ...base, saving: ["a"] }), 3);
    // a: 1 + incoming = 2 < b: 3 → b's oldest.
    const ys = [{ p: ["b"], t: 0 }, { p: ["a"], t: 7 }, { p: ["b"], t: 1 }, { p: ["b"], t: 2 }];
    assert.equal(pickFairShareVictim(ys, { ...base, saving: ["a"] }), 0);
  });

  it("only candidates can go, but every lesson counts toward its project's share", () => {
    const xs = [{ p: ["b"], t: 0, c: 2 }, { p: ["b"], t: 1, c: 2 }, { p: ["a"], t: 9, c: 1 }, { p: ["b"], t: 5, c: 1 }];
    assert.equal(pickFairShareVictim(xs, { ...base, isCandidate: (e) => e.c === 1 }), 3);
    assert.equal(pickFairShareVictim(xs, { ...base, isCandidate: () => false }), -1);
    assert.equal(pickFairShareVictim([], base), -1);
  });

  it("project names compare case-insensitively; no owner means _global; NaN age is oldest", () => {
    const xs = [{ p: ["App"], t: 1 }, { p: ["app"], t: 2 }, { p: [], t: 0 }, { p: undefined, t: Number.NaN }, { p: ["_GLOBAL"], t: 3 }];
    // _global owns 3 (two unowned + one spelled _GLOBAL), app owns 2 → _global's NaN-aged entry.
    assert.equal(pickFairShareVictim(xs, base), 3);
  });

  it("a lesson with several owners weighs as its largest owner", () => {
    const xs = [{ p: ["a", "b"], t: 9 }, { p: ["b"], t: 1 }, { p: ["b"], t: 2 }, { p: ["c"], t: 0 }];
    // b owns 3 → among b's lessons the oldest (t 1).
    assert.equal(pickFairShareVictim(xs, base), 1);
  });
});

describe("insights index (INSIGHTS_INDEX_CAP)", () => {
  it("project A keeps all 60 lessons after project B fills the index past its limit", async () => {
    // Seeded up to 5 below the limit (a save rewrites the whole file, so thousands of saves would be slow); 40 real saves cross it.
    const xs = [];
    for (let i = 0; i < 60; i++) xs.push(indexEntry(i, "proj-a", i));
    for (let i = 60; i < CAP - 5; i++) xs.push(indexEntry(i, "proj-b", 100 + i));
    writeIndex(xs);
    for (let i = 0; i < 40; i++) await addIndexedInsight({ title: title(NEW + i), source: "b", applies_when: ["x"], projects: ["proj-b"], severity: "minor" });
    const counts = countBy(readInsightsIndex().insights, (e) => e.projects[0]);
    assert.deepEqual(counts, { "proj-a": 60, "proj-b": CAP - 60 });
  });

  it("a small project's save evicts the biggest project's oldest lesson, not the oldest lesson overall", async () => {
    const xs = [];
    for (let i = 0; i < 20; i++) xs.push(indexEntry(i, "proj-a", i));          // the oldest lessons
    for (let i = 20; i < CAP; i++) xs.push(indexEntry(i, "proj-b", 100 + i));
    writeIndex(xs);
    const evicted = [];
    await addIndexedInsight(
      { title: title(NEW), source: "c", applies_when: ["x"], projects: ["proj-c"], severity: "minor" },
      { onEvict: (e) => evicted.push(e.title) },
    );
    assert.deepEqual(evicted, [title(20)], "proj-b's oldest goes, not proj-a's");
  });

  it("the biggest project saving evicts its own oldest lesson", async () => {
    const xs = [];
    for (let i = 0; i < 50; i++) xs.push(indexEntry(i, "proj-a", i));
    for (let i = 50; i < CAP; i++) xs.push(indexEntry(i, "proj-b", 100 + i));
    writeIndex(xs);
    const evicted = [];
    await addIndexedInsight(
      { title: title(NEW), source: "b", applies_when: ["x"], projects: ["proj-b"], severity: "minor" },
      { onEvict: (e) => evicted.push(e.title) },
    );
    assert.deepEqual(evicted, [title(50)]);
  });

  it("a lesson saved without a project counts as global, so the global lessons give one up on a tie", async () => {
    const xs = [];
    for (let i = 0; i < HALF; i++) xs.push(indexEntry(i, "proj-b", i));        // the oldest
    for (let i = HALF; i < CAP; i++) xs.push(indexEntry(i, null, 100 + i));
    writeIndex(xs);
    const evicted = [];
    await addIndexedInsight(
      { title: title(NEW), source: "g", applies_when: ["x"], severity: "minor" },
      { onEvict: (e) => evicted.push(e.title) },
    );
    // _global: half + incoming > proj-b's half → the oldest global lesson.
    assert.deepEqual(evicted, [title(HALF)]);
  });

  it("confirmed lessons are still never evicted, whoever owns most", async () => {
    const xs = [];
    for (let i = 0; i < CAP - 10; i++) xs.push(indexEntry(i, "proj-b", i, 2));
    for (let i = CAP - 10; i < CAP; i++) xs.push(indexEntry(i, "proj-a", i));
    writeIndex(xs);
    const evicted = [];
    await addIndexedInsight(
      { title: title(NEW), source: "c", applies_when: ["x"], projects: ["proj-c"], severity: "minor" },
      { onEvict: (e) => evicted.push(e.title) },
    );
    assert.deepEqual(evicted, [title(CAP - 10)], "only a count-1 lesson can go");
  });
});

describe("awareness top list (cap 20)", () => {
  it("a save of 3 lessons keeps all 3 and demotes the other project's oldest", async () => {
    writeTop(Array.from({ length: 20 }, (_, i) => topEntry(i, "proj-b", i)));
    const demoted = [];
    for (let k = 0; k < 3; k++) {
      const r = await addInsight({ title: title(500 + k), evidence: `new evidence ${k}`, appliesWhen: ["x"], source: "a", source_project: "proj-a" });
      if (r.demoted) demoted.push(r.demoted.title);
    }
    const top = readAwarenessState().topInsights;
    assert.equal(top.length, 20);
    for (let k = 0; k < 3; k++) assert.ok(top.some((i) => i.title === title(500 + k)), `lesson ${k} of the save stays in the top list`);
    assert.deepEqual(demoted, [title(0), title(1), title(2)]);
  });

  it("the incoming lesson counts: a project that would own more gives up its own oldest", async () => {
    const top = [];
    for (let i = 0; i < 10; i++) top.push(topEntry(i, "proj-b", i));        // older
    for (let i = 10; i < 20; i++) top.push(topEntry(i, "proj-a", 100 + i));
    writeTop(top);
    // proj-a: 10 + incoming = 11 > proj-b 10 → proj-a's oldest.
    const r = await addInsight({ title: title(500), evidence: "new evidence", appliesWhen: ["x"], source: "a", source_project: "proj-a" });
    assert.equal(r.demoted?.title, title(10));
  });

  it("on a tie the saving project gives up its own oldest lesson, although the other's is older", async () => {
    const top = [];
    for (let i = 0; i < 10; i++) top.push(topEntry(i, "proj-b", i));        // the oldest
    for (let i = 10; i < 19; i++) top.push(topEntry(i, "proj-a", 100 + i));
    top.push(topEntry(19, "proj-c", 200));
    writeTop(top);
    // proj-a: 9 + incoming = 10, proj-b: 10 → tie → proj-a's oldest, not proj-b's older one.
    const r = await addInsight({ title: title(500), evidence: "new evidence", appliesWhen: ["x"], source: "a", source_project: "proj-a" });
    assert.equal(r.demoted?.title, title(10));
  });

  it("a non-numeric confirmation count counts as 0 and is demoted, never a random entry", async () => {
    const top = Array.from({ length: 20 }, (_, i) => topEntry(i, "proj-b", i, 3));
    top[7].confirmations = "broken";
    writeTop(top);
    const r = await addInsight({ title: title(500), evidence: "new evidence", appliesWhen: ["x"], source: "a", source_project: "proj-a" });
    assert.equal(r.demoted?.title, title(7));
  });

  it("higher-confirmed lessons still outrank fair share", async () => {
    const top = [];
    for (let i = 0; i < 18; i++) top.push(topEntry(i, "proj-b", i, 5));
    for (let i = 18; i < 20; i++) top.push(topEntry(i, "proj-a", i, 1));
    writeTop(top);
    const r = await addInsight({ title: title(500), evidence: "new evidence", appliesWhen: ["x"], source: "c", source_project: "proj-c" });
    assert.equal(r.demoted?.title, title(18));
  });
});

describe("awareness archive (cap 50)", () => {
  it("the project with the most archived lessons drops one, not the archive's oldest of a small project", async () => {
    const archive = [];
    for (let i = 0; i < 45; i++) archive.push(topEntry(100 + i, "proj-c", 1000 - i));
    for (let i = 45; i < 50; i++) archive.push(topEntry(100 + i, "proj-d", 1000 - i)); // the oldest five, at the end
    writeArchive(archive);
    writeTop(Array.from({ length: 20 }, (_, i) => topEntry(i, "proj-b", i)));
    const r = await addInsight({ title: title(500), evidence: "new evidence", appliesWhen: ["x"], source: "a", source_project: "proj-a" });
    assert.deepEqual(r.archive_dropped, [{ title: title(144), project: "proj-c" }], "proj-c's oldest, not proj-d's");
    const kept = countBy(readAwarenessArchive(), (e) => e.source_project);
    assert.deepEqual(kept, { "proj-b": 1, "proj-c": 44, "proj-d": 5 });
  });
});
