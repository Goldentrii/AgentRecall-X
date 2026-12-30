/**
 * Insight twin matching and promotion bounds — fixes from the independent
 * review of the 3.6.3 promotion-idempotence port.
 *
 * H1  An ASCII title made only of stopwords / very short words has NO
 *     keywords, so its keyword ratio against its own copy was 0: promotion
 *     re-added it on every run (3 runs → 3 copies). Exact (case-insensitive)
 *     title match now comes first for every title, and a side with fewer
 *     than 2 keywords falls back to the word-overlap ratio.
 * H2  extractKeywords drops every non-ASCII character, so "MCP 工具…" and
 *     "MCP 服务器…" both reduced to ["mcp"] and scored 1.0 — a strong match.
 *     Titles with non-ASCII characters now compare tokenizeWords tokens;
 *     ASCII titles need >= 2 keywords on both sides before the keyword ratio
 *     may decide. Checked on all three paths: demotion into the archive, a
 *     real observation (addInsight), promotion.
 * C   The "already represented?" decision for promotion now runs inside the
 *     awareness state lock (addInsight ifAbsent), so two concurrent passes
 *     cannot both add-then-merge the same lesson.
 * CAP With a full top list, promotion does not add an insight that would
 *     itself be the next one demoted (a promoted insight starts at 1
 *     confirmation); it never churns real lessons out of the archive.
 * B   Dream admission no longer says "VERIFIED present in awareness" when the
 *     equivalent lesson is only in the archive.
 * L   The "Auto-promoted from insights-index …" text every promoted insight
 *     carries is not evidence: two promoted insights only match at the strong
 *     tier.
 * Every fix has a mirror: what should still match, still matches.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

const TEST_ROOT = path.join(os.tmpdir(), "ar-twin-edge-" + process.pid + "-" + Date.now());
const OLD_DATE = "2026-09-01T00:00:00.000Z";
// One stamp for all index entries: promotion takes the later one first, so two
// entries stamped in different milliseconds would swap places.
const INDEX_DATE = new Date().toISOString();

// Evidence used by the five-path pair checks (same strings as the matcher
// design's pair table): "same" pairs carry overlapping evidence, "diff"
// pairs unrelated evidence.
const EV_SAME_A = "Observed in the payments service: the issue recurred right after a deploy.";
const EV_SAME_B = "Observed again in the payments service: the issue recurred right after a deploy.";
const EV_DIFF_A = "Archived: reconnect clients after a server restart took two retries.";
const EV_DIFF_B = "Observed: the agent guessed parameter meanings and the call failed.";

// Unique 7-letter alphabetic tokens (base-20 digits of n, n < 160000): all
// distinct and of equal length, so no token contains another, and generated
// titles only share the words written into the template.
function tok(n) {
  const a = "bcdfghjklmnpqrstvwxz";
  const digit = (k) => a[Math.floor(n / 20 ** k) % 20];
  return digit(3) + "a" + digit(2) + "o" + digit(1) + "u" + digit(0);
}
function distinctTitle(n) {
  return `Lesson ${tok(4 * n)} ${tok(4 * n + 1)} improves ${tok(4 * n + 2)} ${tok(4 * n + 3)}`;
}

describe("insight twin matching and promotion bounds (3.6.3 review fixes)", () => {
  let core;

  before(async () => {
    process.env.AGENT_RECALL_ROOT = TEST_ROOT;
    core = await import("../dist/index.js");
    fs.mkdirSync(TEST_ROOT, { recursive: true });
  });

  after(() => {
    delete process.env.AGENT_RECALL_ROOT;
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  function resetStore() {
    for (const f of ["awareness-state.json", "awareness-archive.json", "awareness.md", "insights-index.json"]) {
      fs.rmSync(path.join(TEST_ROOT, f), { force: true });
    }
    fs.rmSync(path.join(TEST_ROOT, "dreams"), { recursive: true, force: true });
  }

  function snapshotStore() {
    const read = (f) => {
      const p = path.join(TEST_ROOT, f);
      return fs.existsSync(p) ? fs.readFileSync(p, "utf-8") : null;
    };
    return { state: read("awareness-state.json"), archive: read("awareness-archive.json"), md: read("awareness.md") };
  }

  let seq = 0;
  function topInsight({ title, confirmations, evidence, lastConfirmed = OLD_DATE }) {
    return {
      id: `top-${++seq}`,
      title,
      evidence: evidence ?? `Real evidence confirmed across several sessions for: ${title}`,
      confirmations,
      lastConfirmed,
      appliesWhen: [],
      source: "test",
      source_project: "_global",
      trend: "stable",
    };
  }

  function archivedInsight({ title, confirmations, evidence, lastConfirmed = OLD_DATE }) {
    return {
      id: `arch-${++seq}`,
      title,
      evidence: evidence ?? `Archived evidence for: ${title}`,
      confirmations,
      lastConfirmed,
      appliesWhen: [],
      source: "test",
      source_project: "_global",
    };
  }

  function indexEntry(title, confirmed_count = 3) {
    return {
      id: `idx-${++seq}`,
      title,
      source: "test",
      applies_when: [],
      severity: "important",
      confirmed_count,
      last_confirmed: INDEX_DATE,
    };
  }

  function writeIndex(titles, count = 3) {
    core.writeInsightsIndex({ version: "1.0.0", updated: new Date().toISOString(), insights: titles.map((t) => indexEntry(t, count)) });
  }

  async function setTop(list) {
    const state = core.readAwarenessState();
    state.topInsights = list;
    await core.writeAwarenessState(state);
  }

  // ── H1 — stopword-only / very short ASCII titles ──────────────────────────
  const STOPWORD_TITLE = "Check before you run it";
  const OTHER_STOPWORD_TITLE = "Ask before you push it";

  it("H1 a stopword-only title is promoted once: three runs leave exactly 1 copy", async () => {
    resetStore();
    await core.initAwareness("twin tester");
    writeIndex([STOPWORD_TITLE]);

    const run1 = await core.promoteConfirmedInsights(3);
    const run2 = await core.promoteConfirmedInsights(3);
    const run3 = await core.promoteConfirmedInsights(3);

    assert.deepEqual(run1.promoted, [STOPWORD_TITLE]);
    assert.deepEqual(run2.promoted, [], "run 2 must not re-promote the same title");
    assert.deepEqual(run3.promoted, [], "run 3 must not re-promote the same title");
    const copies = core.readAwarenessState().topInsights.filter((i) => i.title === STOPWORD_TITLE);
    assert.equal(copies.length, 1, "exactly one copy in the top list");
    assert.equal(copies[0].confirmations, 3, "a promoted lesson starts at its index count (capacity rule b)");
  });

  it("H1 mirror: two different stopword-only titles stay two separate lessons", async () => {
    resetStore();
    await core.initAwareness("twin tester");
    writeIndex([STOPWORD_TITLE, OTHER_STOPWORD_TITLE]);

    const run1 = await core.promoteConfirmedInsights(3);
    assert.deepEqual(new Set(run1.promoted), new Set([STOPWORD_TITLE, OTHER_STOPWORD_TITLE]), "both must be promoted — they are different lessons");
    const run2 = await core.promoteConfirmedInsights(3);
    assert.deepEqual(run2.promoted, []);
    const titles = core.readAwarenessState().topInsights.map((i) => i.title).sort();
    assert.deepEqual(titles, [OTHER_STOPWORD_TITLE, STOPWORD_TITLE].sort());
  });

  it("H1 real observation: the same stopword-only title (different case/spacing) merges into its copy", async () => {
    resetStore();
    await core.initAwareness("twin tester");
    const r1 = await core.addInsight({ title: STOPWORD_TITLE, evidence: "A deploy script ran against the wrong host twice this week.", appliesWhen: [], source: "test" });
    assert.equal(r1.action, "added");
    const r2 = await core.addInsight({ title: "  check before  you RUN it ", evidence: "Same mistake again: a migration ran before review.", appliesWhen: [], source: "test" });
    assert.equal(r2.action, "merged", "an exact (case-insensitive) title is the same lesson");
    const all = core.readAwarenessState().topInsights;
    assert.equal(all.length, 1);
    assert.equal(all[0].confirmations, 2);
  });

  // ── H2 — one shared keyword must not decide ───────────────────────────────
  const PAIRS = [
    { name: "CJK + one English word", fresh: "MCP 工具描述必须写清楚参数含义", other: "MCP 服务器重启后客户端需要重新连接" },
    { name: "short ASCII titles sharing one keyword", fresh: "Check the docs first", other: "Update the docs" },
  ];

  for (const { name, fresh, other } of PAIRS) {
    it(`H2 demotion (${name}): the demoted lesson keeps its own archive entry; the archived one is untouched`, async () => {
      resetStore();
      await core.initAwareness("twin tester");
      await core.writeAwarenessArchive([archivedInsight({ title: other, confirmations: 3, evidence: "Archived: reconnect clients after a server restart." })]);
      const fillers = Array.from({ length: core.AWARENESS_TOP_INSIGHTS_CAP - 1 }, (_, i) => topInsight({ title: distinctTitle(500 + i), confirmations: 50 }));
      await setTop([...fillers, topInsight({ title: fresh, confirmations: 1, evidence: "Tool descriptions without parameter meanings confused the agent." })]);

      const r = await core.addInsight({ title: distinctTitle(900), evidence: "An unrelated new lesson that triggers the cap overflow.", appliesWhen: [], source: "test" });
      assert.equal(r.action, "replaced", "the cap overflow must demote the weakest lesson");
      assert.equal(r.demoted?.title, fresh);
      assert.equal(r.demoted?.archived_into, undefined, "the demoted lesson must not be folded into an unrelated archived one");

      const archive = core.readAwarenessArchive();
      assert.equal(archive.length, 2, "two distinct archive entries");
      assert.equal(archive.find((a) => a.title === other)?.confirmations, 3, "the archived lesson's confirmations are untouched");
      assert.equal(archive.find((a) => a.title === fresh)?.confirmations, 1, "the demoted lesson keeps its own identity and count");
    });

    it(`H2 real observation, archive (${name}): the archived lesson is not resurrected; the new one is added`, async () => {
      resetStore();
      await core.initAwareness("twin tester");
      await core.writeAwarenessArchive([archivedInsight({ title: other, confirmations: 3 })]);
      const archiveBefore = JSON.stringify(core.readAwarenessArchive());

      const r = await core.addInsight({ title: fresh, evidence: "Observed: the agent guessed parameter meanings and failed.", appliesWhen: [], source: "test" });
      assert.equal(r.action, "added");
      assert.equal(r.resurrected, undefined, "must not resurrect an unrelated archived lesson");
      assert.equal(r.insight.title, fresh, "the new title is stored");
      assert.equal(r.insight.confirmations, 1);
      assert.equal(JSON.stringify(core.readAwarenessArchive()), archiveBefore, "archive untouched");
    });

    it(`H2 real observation, top list (${name}): the new lesson does not merge into the unrelated one`, async () => {
      resetStore();
      await core.initAwareness("twin tester");
      await setTop([topInsight({ title: other, confirmations: 4 })]);

      const r = await core.addInsight({ title: fresh, evidence: "Observed: the agent guessed parameter meanings and failed.", appliesWhen: [], source: "test" });
      assert.equal(r.action, "added", "must be added, not merged");
      const top = core.readAwarenessState().topInsights;
      assert.equal(top.length, 2);
      assert.equal(top.find((i) => i.title === other).confirmations, 4, "the unrelated lesson keeps its count");
    });

    it(`H2 promotion (${name}): the new lesson is promoted although the other one is archived`, async () => {
      resetStore();
      await core.initAwareness("twin tester");
      await core.writeAwarenessArchive([archivedInsight({ title: other, confirmations: 3 })]);
      const archiveBefore = JSON.stringify(core.readAwarenessArchive());
      writeIndex([fresh]);

      const run1 = await core.promoteConfirmedInsights(3);
      assert.deepEqual(run1.promoted, [fresh]);
      const run2 = await core.promoteConfirmedInsights(3);
      assert.deepEqual(run2.promoted, []);
      assert.equal(JSON.stringify(core.readAwarenessArchive()), archiveBefore, "archive untouched");
      assert.equal(core.readAwarenessState().topInsights.find((i) => i.title === fresh)?.confirmations, 3, "stored at its index count");
    });
  }

  it("H2 mirror: an identical mixed CJK title still resurrects its archived copy", async () => {
    resetStore();
    await core.initAwareness("twin tester");
    await core.writeAwarenessArchive([archivedInsight({ title: PAIRS[0].fresh, confirmations: 2 })]);
    const r = await core.addInsight({ title: PAIRS[0].fresh, evidence: "Seen again: missing parameter meanings.", appliesWhen: [], source: "test" });
    assert.equal(r.resurrected, true);
    assert.equal(r.insight.confirmations, 3);
    assert.deepEqual(core.readAwarenessArchive(), []);
  });

  it("H2 mirror: a near-identical mixed CJK title (one extra character) still merges", async () => {
    resetStore();
    await core.initAwareness("twin tester");
    await setTop([topInsight({ title: "MCP 工具描述必须写清楚参数含义", confirmations: 2 })]);
    const r = await core.addInsight({ title: "MCP 工具描述必须写清楚参数的含义", evidence: "Seen again: missing parameter meanings.", appliesWhen: [], source: "test" });
    assert.equal(r.action, "merged");
    assert.equal(core.readAwarenessState().topInsights[0].confirmations, 3);
  });

  it("H2 mirror: an identical short ASCII title still merges", async () => {
    resetStore();
    await core.initAwareness("twin tester");
    await setTop([topInsight({ title: "Update the docs", confirmations: 2 })]);
    const r = await core.addInsight({ title: "Update the docs", evidence: "The README was stale again after the release.", appliesWhen: [], source: "test" });
    assert.equal(r.action, "merged");
    assert.equal(core.readAwarenessState().topInsights[0].confirmations, 3);
  });

  // ── C — concurrent promotion passes ───────────────────────────────────────
  it("C two promotion passes at the same time add a new lesson once, with confirmations 1", async () => {
    resetStore();
    await core.initAwareness("twin tester");
    const TITLE = "Batching small writes into one transaction reduces lock contention";
    writeIndex([TITLE]);

    const [a, b] = await Promise.all([core.promoteConfirmedInsights(3), core.promoteConfirmedInsights(3)]);
    const promotedCount = [...a.promoted, ...b.promoted].filter((t) => t === TITLE).length;
    assert.equal(promotedCount, 1, "exactly one pass promotes it; the other sees it represented");
    const copies = core.readAwarenessState().topInsights.filter((i) => i.title === TITLE);
    assert.equal(copies.length, 1);
    assert.equal(copies[0].confirmations, 3, "stored once at its index count; the second pass adds nothing");
  });

  it("C mirror: a real observation after promotion still merges (+1)", async () => {
    resetStore();
    await core.initAwareness("twin tester");
    const TITLE = "Batching small writes into one transaction reduces lock contention";
    writeIndex([TITLE]);
    await core.promoteConfirmedInsights(3);
    const r = await core.addInsight({ title: TITLE, evidence: "Seen again in the billing service.", appliesWhen: [], source: "test" });
    assert.equal(r.action, "merged");
    assert.equal(core.readAwarenessState().topInsights.find((i) => i.title === TITLE).confirmations, 4, "index count 3 + one real observation");
  });

  // ── CAP — promotion never churns a full store ─────────────────────────────
  async function seedFullStore({ topCount, topConfirmations = (i) => 2 + i, archiveCount = 10 }) {
    resetStore();
    await core.initAwareness("twin tester");
    await setTop(Array.from({ length: topCount }, (_, i) => topInsight({ title: distinctTitle(1000 + i), confirmations: topConfirmations(i) })));
    await core.writeAwarenessArchive(Array.from({ length: archiveCount }, (_, i) => archivedInsight({ title: distinctTitle(2000 + i), confirmations: 2 })));
    writeIndex(Array.from({ length: 60 }, (_, i) => distinctTitle(3000 + i)));
  }

  // Capacity rule (b): with a full top list a
  // candidate gets in only if its index confirmed_count is strictly greater
  // than the weakest top entry; it is stored WITH that count; candidates go
  // in descending count order. The weakest count only rises during a pass,
  // so nothing admitted is demoted in the same pass and the store settles.
  it("CAP 60 candidates vs top counts 2..21 + 10 archived: exactly 1 admitted, 0 dropped, run 2 byte-identical", async () => {
    await seedFullStore({ topCount: 20 });
    const archivedTitles = core.readAwarenessArchive().map((a) => a.title);

    const run1 = await core.promoteConfirmedInsights(3);
    assert.equal(run1.promoted.length, 1, "3 > 2: one candidate displaces the count-2 lesson; then the weakest is 3 and a tie waits");
    assert.equal(run1.held_back?.length, 59, "the other 59 are held back by the full top list");
    assert.equal(run1.archive_dropped, undefined, "nothing falls off the archive");
    const archive = core.readAwarenessArchive().map((a) => a.title);
    for (const t of archivedTitles) assert.ok(archive.includes(t), `real archived lesson ${t} must survive`);
    assert.ok(archive.includes(distinctTitle(1000)), "the displaced count-2 lesson is archived, not lost");

    const snap = snapshotStore();
    const run2 = await core.promoteConfirmedInsights(3);
    assert.deepEqual(run2.promoted, []);
    assert.deepEqual(snapshotStore(), snap, "run 2 is byte-identical");
  });

  it("CAP mirror: with 3 free top slots 4 are promoted (3 free + 1 displacing the count-2 lesson); run 2 changes nothing", async () => {
    await seedFullStore({ topCount: 17 });
    const archivedTitles = core.readAwarenessArchive().map((a) => a.title);

    const run1 = await core.promoteConfirmedInsights(3);
    assert.equal(run1.promoted.length, 4);
    assert.equal(core.readAwarenessState().topInsights.length, core.AWARENESS_TOP_INSIGHTS_CAP);
    const archive = core.readAwarenessArchive().map((a) => a.title);
    for (const t of archivedTitles) assert.ok(archive.includes(t), "no real archived lesson is dropped");

    const snap = snapshotStore();
    const run2 = await core.promoteConfirmedInsights(3);
    assert.deepEqual(run2.promoted, []);
    assert.deepEqual(snapshotStore(), snap, "run 2 is byte-identical");
  });

  it("CAP a lesson confirmed 50x enters a full top list on run 1 at 50; run 2 changes nothing", async () => {
    await seedFullStore({ topCount: 20 });
    const STRONG = distinctTitle(4000);
    writeIndex([STRONG], 50);

    const run1 = await core.promoteConfirmedInsights(3);
    assert.deepEqual(run1.promoted, [STRONG]);
    assert.equal(core.readAwarenessState().topInsights.find((i) => i.title === STRONG)?.confirmations, 50, "stored at its index count");

    const snap = snapshotStore();
    const run2 = await core.promoteConfirmedInsights(3);
    assert.deepEqual(run2.promoted, []);
    assert.deepEqual(snapshotStore(), snap, "run 2 is byte-identical");
  });

  it("CAP mirror: a tie with the weakest top entry waits (held back, nothing written)", async () => {
    await seedFullStore({ topCount: 20, topConfirmations: (i) => 3 + i });
    const TIE = distinctTitle(4100);
    writeIndex([TIE], 3);
    const snap = snapshotStore();

    const run1 = await core.promoteConfirmedInsights(3);
    assert.deepEqual(run1.promoted, []);
    assert.deepEqual(run1.held_back, [TIE]);
    assert.ok(run1.skipped.includes(TIE), "held-back titles are also listed in skipped");
    assert.deepEqual(snapshotStore(), snap);
  });

  it("CAP mirror: in descending order nothing admitted in a pass is demoted in the same pass", async () => {
    resetStore();
    await core.initAwareness("twin tester");
    await setTop([
      ...Array.from({ length: 17 }, (_, i) => topInsight({ title: distinctTitle(1000 + i), confirmations: 50 })),
      ...Array.from({ length: 3 }, (_, i) => topInsight({ title: distinctTitle(1050 + i), confirmations: 2 })),
    ]);
    const C4 = distinctTitle(3000), C9 = distinctTitle(3001), C6 = distinctTitle(3002), C5 = distinctTitle(3003);
    core.writeInsightsIndex({
      version: "1.0.0",
      updated: new Date().toISOString(),
      insights: [indexEntry(C4, 4), indexEntry(C9, 9), indexEntry(C6, 6), indexEntry(C5, 5)],
    });

    const run1 = await core.promoteConfirmedInsights(3);
    assert.deepEqual(run1.promoted, [C9, C6, C5], "processed by descending count; each displaces a count-2 lesson");
    assert.deepEqual(run1.held_back, [C4], "4 is not > 5 (the weakest after the pass)");
    const top = core.readAwarenessState().topInsights.map((i) => i.title);
    for (const t of run1.promoted) assert.ok(top.includes(t), `${t} admitted this pass must still be in the top list`);
    const archive = core.readAwarenessArchive().map((a) => a.title).sort();
    assert.deepEqual(archive, [distinctTitle(1050), distinctTitle(1051), distinctTitle(1052)].sort(), "only the three count-2 lessons were demoted");
  });

  it("CAP mirror: a real observation still enters a full top list (replaces the weakest)", async () => {
    await seedFullStore({ topCount: 20 });
    const r = await core.addInsight({ title: distinctTitle(4200), evidence: "Seen in production today, a genuinely new lesson.", appliesWhen: [], source: "test" });
    assert.equal(r.action, "replaced");
    assert.equal(r.demoted?.title, distinctTitle(1000), "the count-2 lesson is demoted");
  });

  it("CAP mirror: a top lesson with 0 confirmations is displaced once, and the archived lesson that falls off is reported", async () => {
    resetStore();
    await core.initAwareness("twin tester");
    const ZERO = distinctTitle(1100);
    await setTop([
      ...Array.from({ length: core.AWARENESS_TOP_INSIGHTS_CAP - 1 }, (_, i) => topInsight({ title: distinctTitle(1000 + i), confirmations: 5 })),
      topInsight({ title: ZERO, confirmations: 0 }),
    ]);
    const archive = Array.from({ length: 50 }, (_, i) => archivedInsight({ title: distinctTitle(2000 + i), confirmations: 2 }));
    await core.writeAwarenessArchive(archive);
    const C1 = distinctTitle(3000);
    const C2 = distinctTitle(3001);
    writeIndex([C1, C2]);

    const run1 = await core.promoteConfirmedInsights(3);
    assert.deepEqual(run1.promoted, [C1], "C1 (3) outranks the 0-confirmation lesson; C2 (3) then ties the weakest (C1 at 3) and waits");
    assert.deepEqual(run1.held_back, [C2]);
    assert.deepEqual(run1.archive_dropped, [{ title: distinctTitle(2049), project: "_global" }], "the archived lesson pushed off the end is named");
    const arch = core.readAwarenessArchive();
    assert.equal(arch.length, 50);
    assert.equal(arch[0].title, ZERO, "the displaced lesson is archived, not lost");

    const snap = snapshotStore();
    const run2 = await core.promoteConfirmedInsights(3);
    assert.deepEqual(run2.promoted, []);
    assert.deepEqual(snapshotStore(), snap, "run 2 is byte-identical");
  });

  // ── B — dream admission labels an archive match honestly ──────────────────
  const DREAM_TITLE = "Validate webhook signatures before processing the payload";
  async function dreamNight() {
    const runDate = new Date("2026-10-19T02:00:00.000Z");
    const d = (n) => new Date(runDate.getTime() - n * 86_400_000).toISOString().slice(0, 10);
    return core.runDreamAdmission(
      [{ title: DREAM_TITLE, observations: [{ date: d(0), project: "projA" }, { date: d(1), project: "projA" }, { date: d(2), project: "projA" }], applies_when: ["webhooks"] }],
      { runDate, threshold: 3 },
    );
  }

  it("B dream: a bar-clearing candidate whose twin is only in the archive is NOT reported as present in awareness", async () => {
    resetStore();
    await core.initAwareness("twin tester");
    await core.writeAwarenessArchive([archivedInsight({ title: DREAM_TITLE, confirmations: 2 })]);
    const archiveBefore = JSON.stringify(core.readAwarenessArchive());

    const report = await dreamNight();
    const r = report.results.find((x) => x.title === DREAM_TITLE);
    assert.ok(r, "candidate result present");
    assert.equal(r.outcome, "already-promoted", `got ${r.outcome}: ${r.reason}`);
    assert.doesNotMatch(r.reason, /VERIFIED present in awareness/);
    assert.match(r.reason, /archive/i);
    assert.equal(JSON.stringify(core.readAwarenessArchive()), archiveBefore, "promotion does not resurrect the archived twin");
  });

  it("B mirror: a twin in the top list is still reported as VERIFIED present in awareness", async () => {
    resetStore();
    await core.initAwareness("twin tester");
    await setTop([topInsight({ title: DREAM_TITLE, confirmations: 2 })]);

    const report = await dreamNight();
    const r = report.results.find((x) => x.title === DREAM_TITLE);
    assert.equal(r.outcome, "already-promoted", `got ${r.outcome}: ${r.reason}`);
    assert.match(r.reason, /VERIFIED present in awareness/);
  });

  // ── L — promotion boilerplate is not evidence ─────────────────────────────
  it("L a moderate-ratio pair in the index is promoted as two lessons (the shared 'Auto-promoted…' text is not evidence)", async () => {
    resetStore();
    await core.initAwareness("twin tester");
    const A = "User enables dark mode frequently";
    const B = "User enables dark theme instantly";
    writeIndex([A, B]);

    const run1 = await core.promoteConfirmedInsights(3);
    assert.deepEqual(new Set(run1.promoted), new Set([A, B]));
    const run2 = await core.promoteConfirmedInsights(3);
    assert.deepEqual(run2.promoted, []);
    assert.equal(core.readAwarenessState().topInsights.length, 2);
  });

  it("L mirror: a strong-ratio pair in the index is promoted once", async () => {
    resetStore();
    await core.initAwareness("twin tester");
    const A = "Prefer connection pooling for database clients";
    const B = "Prefer connection pooling for database connections";
    writeIndex([A, B]);

    const run1 = await core.promoteConfirmedInsights(3);
    assert.deepEqual(run1.promoted, [A]);
    assert.deepEqual(run1.skipped, [B]);
    assert.equal(core.readAwarenessState().topInsights.length, 1);
  });

  // ── Five-path pair check ─────────────────────────────────────────────────
  // A = the stored lesson, B = the incoming one. Returns one code per path:
  //   observation vs A in the top list:  M merged | a added apart
  //   observation vs A archived:         R resurrected | M | a
  //   demotion of B into an archive with A:  F folded into A | a
  //   promotion of B vs A in the top list:   S skipped | a added | M+1 merged
  //   promotion of B vs A archived:          S skipped | a added | R
  async function fivePaths(A, B, same) {
    const evA = same ? EV_SAME_A : EV_DIFF_A;
    const evB = same ? EV_SAME_B : EV_DIFF_B;
    const codes = [];

    resetStore(); await core.initAwareness("twin tester");
    await setTop([topInsight({ title: A, confirmations: 4, evidence: evA })]);
    let r = await core.addInsight({ title: B, evidence: evB, appliesWhen: [], source: "test" });
    codes.push("accepted" in r ? `gate:${r.reason}` : r.action === "merged" ? "M" : "a");

    resetStore(); await core.initAwareness("twin tester");
    await core.writeAwarenessArchive([archivedInsight({ title: A, confirmations: 3, evidence: evA })]);
    r = await core.addInsight({ title: B, evidence: evB, appliesWhen: [], source: "test" });
    codes.push("accepted" in r ? `gate:${r.reason}` : r.resurrected ? "R" : r.action === "merged" ? "M" : "a");

    resetStore(); await core.initAwareness("twin tester");
    await core.writeAwarenessArchive([archivedInsight({ title: A, confirmations: 3, evidence: evA })]);
    await setTop([
      ...Array.from({ length: core.AWARENESS_TOP_INSIGHTS_CAP - 1 }, (_, i) => topInsight({ title: distinctTitle(500 + i), confirmations: 50 })),
      topInsight({ title: B, confirmations: 1, evidence: evB }),
    ]);
    r = await core.addInsight({ title: distinctTitle(900), evidence: "An unrelated new lesson that triggers the cap overflow.", appliesWhen: [], source: "test" });
    codes.push(r.demoted?.title !== B ? `demoted:${r.demoted?.title}` : r.demoted.archived_into ? "F" : "a");

    resetStore(); await core.initAwareness("twin tester");
    await setTop([topInsight({ title: A, confirmations: 4, evidence: evA })]);
    writeIndex([B]);
    let pr = await core.promoteConfirmedInsights(3);
    const aConf = core.readAwarenessState().topInsights.find((i) => i.title === A)?.confirmations;
    codes.push(pr.promoted.includes(B) ? (aConf > 4 ? "M+1" : "a") : "S");

    resetStore(); await core.initAwareness("twin tester");
    await core.writeAwarenessArchive([archivedInsight({ title: A, confirmations: 3, evidence: evA })]);
    writeIndex([B]);
    pr = await core.promoteConfirmedInsights(3);
    codes.push(pr.promoted.includes(B) ? (core.readAwarenessArchive().length === 0 ? "R" : "a") : "S");

    return codes.join(" ");
  }

  // ── KEY — normalized title key, exact pass first ──────────────────────────
  it("KEY emoji-prefixed copy merges, resurrects, folds, and is skipped by promotion", async () => {
    assert.equal(await fivePaths("Always run migrations before restarting the API", "🔥 Always run migrations before restarting the API", true), "M R F S S");
  });

  it("KEY French title and its copy with a trailing period are one lesson in promotion", async () => {
    assert.equal(
      await fivePaths("Toujours vérifier les sauvegardes avant le déploiement en production", "Toujours vérifier les sauvegardes avant le déploiement en production.", true),
      "M R F S S",
    );
  });

  it("KEY an exact copy in the top list beats a fuzzy archive twin", async () => {
    resetStore();
    await core.initAwareness("twin tester");
    const T = "Prefer connection pooling for database clients";
    const FUZZY = "Prefer connection pooling for database connections"; // keyword ratio 0.8 to T
    await setTop([topInsight({ title: T, confirmations: 2, evidence: EV_SAME_A })]);
    await core.writeAwarenessArchive([archivedInsight({ title: FUZZY, confirmations: 3, evidence: EV_SAME_A })]);
    const archiveBefore = JSON.stringify(core.readAwarenessArchive());

    const r = await core.addInsight({ title: T, evidence: EV_SAME_B, appliesWhen: [], source: "test" });
    assert.equal(r.action, "merged", "the exact copy in the top list is the twin");
    assert.equal(r.resurrected, undefined, "the fuzzy archive twin must not be resurrected");
    assert.equal(core.readAwarenessState().topInsights.find((i) => i.title === T).confirmations, 3);
    assert.equal(JSON.stringify(core.readAwarenessArchive()), archiveBefore, "archive untouched");
  });

  it("KEY mirror: curly vs straight apostrophe is one lesson on every path", async () => {
    assert.equal(await fivePaths("Don't deploy on Fridays without a rollback plan", "Don’t deploy on Fridays without a rollback plan", true), "M R F S S");
  });

  it("KEY mirror: two stopword titles differing by one word stay apart on every path", async () => {
    assert.equal(await fivePaths("Check before you run it", "Ask before you push it", false), "a a a a a");
  });


  // ── ROUTE — route by the script of the letters ───────────────────────────
  // Latin titles keep 3.6.2's keyword rule; titles with letters from another
  // script match on the key or on full token-set containment (coverage >
  // 0.6). Paths checked here: observation vs top, observation vs archive,
  // demotion (promotion of non-Latin titles is pinned in the PROMO section).
  const FRAME_PAIRS = [
    ["ZH-frame", "生产环境部署前必须先备份数据库", "生产环境部署前必须先检查证书"],
    ["KR-frame", "배포 전에는 항상 반드시 백업을 확인한다", "배포 전에는 항상 반드시 인증서를 갱신한다"],
    ["X-zh-frame-long", "生产环境部署前必须先运行完整的回归测试套件", "生产环境部署前必须先运行完整的数据库备份脚本"],
    ["JP-frame2", "本番 環境 で は 必 ず ログ を 確認 する", "本番 環境 で は 必 ず 鍵 を 更新 する"],
  ];
  for (const [id, A, B] of FRAME_PAIRS) {
    it(`ROUTE ${id}: same-frame lessons in another script stay apart on observation, archive and demotion`, async () => {
      const codes = (await fivePaths(A, B, false)).split(" ");
      assert.deepEqual(codes.slice(0, 3), ["a", "a", "a"], `got ${codes.join(" ")}`);
    });
  }

  it("ROUTE C++ vs C# inside a mixed-script title stay apart (observation, archive, demotion, promotion vs archive)", async () => {
    const codes = (await fivePaths("用 C++ 写热路径代码", "用 C# 写热路径代码", false)).split(" ");
    assert.deepEqual([...codes.slice(0, 3), codes[4]], ["a", "a", "a", "a"], `got ${codes.join(" ")}`);
  });

  it("ROUTE paraphrase with an em dash merges via keywords", async () => {
    assert.equal(
      await fivePaths("Run database migrations before restarting the API server", "Run the database migrations first — then restart the API server", true),
      "M R F S S",
    );
  });

  // Mirrors that must stay green through the routing change.
  it("ROUTE mirror: an insertion-only / reordered Chinese restatement still merges on every path", async () => {
    assert.equal(await fivePaths("不要在周五下午发布新版本", "周五下午不要发布新版本", true), "M R F S S");
  });

  it("ROUTE mirror: a mixed staging/nginx restatement with inserted words still merges on every path", async () => {
    assert.equal(await fivePaths("在 staging 环境验证 nginx 配置变更", "在 staging 环境中验证 nginx 的配置变更", true), "M R F S S");
  });

  it("ROUTE mirror: a Chinese specialisation at coverage <= 0.6 stays apart (observation, archive, demotion)", async () => {
    const codes = (await fivePaths("部署前必须运行测试", "部署前必须运行数据库迁移回归测试", false)).split(" ");
    assert.deepEqual(codes.slice(0, 3), ["a", "a", "a"], `got ${codes.join(" ")}`);
  });

  it("ROUTE mirror: a 2-word legacy title and its longer form sharing 2 keywords merge on every path (= 3.6.2)", async () => {
    assert.equal(await fivePaths("Pin versions", "Pin dependency versions in CI", true), "M R F S S");
  });

  it("ROUTE mirror: an accented Latin paraphrase stays on the keyword rule and merges on every path", async () => {
    assert.equal(
      await fivePaths("Café Wi-Fi drops long SSH sessions after an idle timeout", "Café Wi-Fi drops long-running SSH sessions after idle timeout", true),
      "M R F S S",
    );
  });


  // ── PROMO — promotion's "represented?" (rule E) ──────────────────────────
  // Represented = a twin (key / routed rule) in the top list or archive, OR —
  // for titles with non-Latin letters only — 3.6.2's titlePresentInAwareness
  // matches a top-list title. The extra check can only cause a skip.
  async function promoteAgainstTop(topTitle, candidate) {
    resetStore();
    await core.initAwareness("twin tester");
    await setTop([topInsight({ title: topTitle, confirmations: 4 })]);
    writeIndex([candidate]);
    const before = snapshotStore();
    const result = await core.promoteConfirmedInsights(3);
    return { result, unchanged: JSON.stringify(snapshotStore()) === JSON.stringify(before) };
  }

  it("PROMO R4b index restatement is skipped when its twin is in the top list", async () => {
    const { result, unchanged } = await promoteAgainstTop("连接池耗尽导致请求超时增加", "连接池资源耗尽引发请求超时增加");
    assert.deepEqual(result, { promoted: [], skipped: ["连接池资源耗尽引发请求超时增加"] });
    assert.ok(unchanged, "a skip writes nothing");
  });

  it("PROMO FX3-zh-A2 index restatement is skipped when its twin is in the top list", async () => {
    const { result, unchanged } = await promoteAgainstTop("部署前必须运行测试", "部署之前必须要运行测试");
    assert.deepEqual(result, { promoted: [], skipped: ["部署之前必须要运行测试"] });
    assert.ok(unchanged);
  });

  it("PROMO frame pairs and C++/C# in another script: skipped vs the top list, added vs the archive (= 3.6.2)", async () => {
    for (const [A, B] of [...FRAME_PAIRS.map(([, a, b]) => [a, b]), ["用 C++ 写热路径代码", "用 C# 写热路径代码"]]) {
      const codes = (await fivePaths(A, B, false)).split(" ");
      assert.deepEqual(codes, ["a", "a", "a", "S", "a"], `${B}: got ${codes.join(" ")}`);
    }
  });

  it("PROMO mirror: Latin titles do not use the 3.6.2 word-overlap check (moderate pair promoted, T6 shape)", async () => {
    const { result } = await promoteAgainstTop("User enables dark mode frequently", "User enables dark theme instantly");
    assert.deepEqual(result.promoted, ["User enables dark theme instantly"]);
  });


  // ── B2 — dream admission with a full top list ─────────────────────────────
  async function dreamNightFor(title) {
    const runDate = new Date("2026-10-19T02:00:00.000Z");
    const d = (n) => new Date(runDate.getTime() - n * 86_400_000).toISOString().slice(0, 10);
    const report = await core.runDreamAdmission(
      [{ title, observations: [{ date: d(0), project: "projA" }, { date: d(1), project: "projA" }, { date: d(2), project: "projA" }], applies_when: ["dream"] }],
      { runDate, threshold: 3 },
    );
    return { report, r: report.results.find((x) => x.title === title), night: core.classifyNight(core.readDreamYield(report.run_date)) };
  }

  it("B2 a bar-cleared candidate held back by a full top list is not 'rejected' and the night is not 'filtered'", async () => {
    resetStore();
    await core.initAwareness("twin tester");
    await setTop(Array.from({ length: core.AWARENESS_TOP_INSIGHTS_CAP }, (_, i) => topInsight({ title: distinctTitle(1000 + i), confirmations: 50 })));
    const snapTop = JSON.stringify(core.readAwarenessState().topInsights);

    const { report, r, night } = await dreamNightFor(DREAM_TITLE);
    assert.deepEqual(report.promotion.held_back, [DREAM_TITLE], "promotion held it back (3 is not > 50)");
    assert.equal(r.outcome, "admitted", `got ${r.outcome}: ${r.reason}`);
    assert.match(r.reason, /waiting for room/);
    assert.match(r.reason, /> 50/);
    assert.equal(report.rejected, 0);
    assert.notEqual(night, "filtered");
    assert.equal(JSON.stringify(core.readAwarenessState().topInsights), snapTop, "the full top list is untouched");
  });

  it("B2 mirror: a quality-gate refusal is still 'rejected' and the night 'filtered'", async () => {
    resetStore();
    await core.initAwareness("twin tester");
    const { r, night } = await dreamNightFor("Test insight about webhook signature checks");
    assert.equal(r.outcome, "rejected", `got ${r.outcome}: ${r.reason}`);
    assert.match(r.reason, /quality gate/);
    assert.equal(night, "filtered");
  });


  // ── NEG — a negated lesson is never the same lesson ──────────────────────
  // Rule D merges on token containment; a correction ("do not X") contains
  // every token of "X" plus a negation marker. A merge that flips the
  // meaning is never a merge: if the tokens one title has and the other
  // lacks include a negation / prohibition marker, the titles stay apart on
  // every MERGE path (observation, resurrection, demotion). Promotion's
  // 3.6.2 overlap check (rule E) does NOT take the exception: a skip writes
  // nothing, so promotion fails toward "skip" as 3.6.2 did, and the
  // correction lands as its own lesson when it is really observed.
  const NEG_PAIRS = [
    ["部署前运行测试", "部署前不运行测试"],
    ["生产环境直接修改数据库", "生产环境禁止直接修改数据库"],
    ["在生产环境开启调试日志", "不要在生产环境开启调试日志"],
    ["배포 전에 테스트를 실행하세요", "배포 전에 테스트를 안 실행하세요"],
  ];
  for (const [A, B] of NEG_PAIRS) {
    it(`NEG ${B} stays apart from ${A} on every merge path; promotion skips it while ${A} is in the top list (= 3.6.2)`, async () => {
      assert.equal(await fivePaths(A, B, false), "a a a S a");
    });
  }

  it("NEG mirror: a real observation of the negated form is added as its own lesson; the original is untouched", async () => {
    for (const [A, B] of NEG_PAIRS) {
      resetStore();
      await core.initAwareness("twin tester");
      await setTop([topInsight({ title: A, confirmations: 4, evidence: EV_DIFF_A })]);
      const r = await core.addInsight({ title: B, evidence: EV_DIFF_B, appliesWhen: [], source: "test" });
      assert.equal(r.action, "added", `${B}: got ${r.action}`);
      assert.equal(r.insight.title, B);
      const top = core.readAwarenessState().topInsights;
      assert.equal(top.length, 2);
      assert.equal(top.find((i) => i.title === A).confirmations, 4, "the original lesson is untouched");
    }
  });

  // Restatements that insert a word the negation table also lists (避免 as
  // "to avoid", the ず of 必ず "definitely"): promotion must skip them while
  // the original is in the top list, exactly as 3.6.2 — rule E takes no
  // negation exception.
  for (const [A, B] of [
    ["部署前运行测试", "部署前运行测试避免回归"],
    ["本番前に設定を確認する", "本番前に必ず設定を確認する"],
  ]) {
    it(`PROMO restatement ${B} is skipped by promotion while ${A} is in the top list (= 3.6.2)`, async () => {
      const { result, unchanged } = await promoteAgainstTop(A, B);
      assert.deepEqual(result, { promoted: [], skipped: [B] });
      assert.ok(unchanged, "a skip writes nothing");
    });
  }

  it("NEG mirror: an inserted emphasis word (务必) still merges on every path", async () => {
    assert.equal(await fivePaths("部署前运行测试", "部署前务必运行测试", true), "M R F S S");
  });

  // ── EMPTY — a title with no words is not a lesson ─────────────────────────
  for (const T of ["🔥 🚀 ✅", "→ ← ↑"]) {
    it(`EMPTY ${T}: never re-promoted (0 or 1 copy after 3 runs) and refused as title_no_words`, async () => {
      resetStore();
      await core.initAwareness("twin tester");
      writeIndex([T]);
      for (let k = 0; k < 3; k++) await core.promoteConfirmedInsights(3);
      const copies = core.readAwarenessState().topInsights.filter((i) => i.title === T);
      assert.ok(copies.length <= 1, `got ${copies.length} copies`);
      const r = await core.addInsight({ title: T, evidence: "Observed in the payments service after a deploy.", appliesWhen: [], source: "test" });
      assert.deepEqual(r, { accepted: false, reason: "title_no_words" });
    });
  }

  // ── SETTLE — a full archive still settles within one promotion call ───────
  it("SETTLE a promotion that pushes a waiting candidate's archived twin off the archive is resolved in the same call", async () => {
    resetStore();
    await core.initAwareness("twin tester");
    const X = distinctTitle(5000); // count 45, represented only by the OLDEST archive entry
    const Y = distinctTitle(5001); // count 40, new
    await setTop([
      ...Array.from({ length: core.AWARENESS_TOP_INSIGHTS_CAP - 1 }, (_, i) => topInsight({ title: distinctTitle(1000 + i), confirmations: 50 })),
      topInsight({ title: distinctTitle(1100), confirmations: 1 }),
    ]);
    await core.writeAwarenessArchive([
      ...Array.from({ length: 49 }, (_, i) => archivedInsight({ title: distinctTitle(2000 + i), confirmations: 2 })),
      archivedInsight({ title: X, confirmations: 2 }),
    ]);
    core.writeInsightsIndex({ version: "1.0.0", updated: new Date().toISOString(), insights: [indexEntry(X, 45), indexEntry(Y, 40)] });

    const run1 = await core.promoteConfirmedInsights(3);
    assert.ok(run1.promoted.includes(Y));
    const snap = snapshotStore();
    const run2 = await core.promoteConfirmedInsights(3);
    assert.deepEqual(run2.promoted, [], "the next call must be a no-op");
    assert.deepEqual(snapshotStore(), snap, "run 2 is byte-identical to run 1");
  });

  it("SETTLE fuzz: 100 random stores with a full archive — run 2 is byte-identical to run 1", async () => {
    let seed = 0x363363;
    const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
    const unsettled = [];
    for (let store = 0; store < 100; store++) {
      resetStore();
      await core.initAwareness("twin tester");
      await setTop(Array.from({ length: core.AWARENESS_TOP_INSIGHTS_CAP }, (_, i) => topInsight({ title: distinctTitle(10000 + i), confirmations: int(1, 30) })));
      const archive = Array.from({ length: 50 }, (_, i) => archivedInsight({ title: distinctTitle(11000 + i), confirmations: int(1, 10) }));
      await core.writeAwarenessArchive(archive);
      const cands = [];
      for (let k = 0; k < 10; k++) {
        // half are exact twins of (mostly old) archived lessons, half are new
        const title = rnd() < 0.5 ? archive[int(30, 49)].title : distinctTitle(12000 + store * 20 + k);
        if (!cands.some((c) => c.title === title)) cands.push(indexEntry(title, int(3, 45)));
      }
      core.writeInsightsIndex({ version: "1.0.0", updated: new Date().toISOString(), insights: cands });
      await core.promoteConfirmedInsights(3);
      const snap = snapshotStore();
      const run2 = await core.promoteConfirmedInsights(3);
      if (run2.promoted.length > 0 || JSON.stringify(snapshotStore()) !== JSON.stringify(snap)) unsettled.push(store);
    }
    assert.deepEqual(unsettled, [], "stores that changed on run 2");
  });

  it("SETTLE session_end reports archived lessons that its promotion pass pushed off the archive", async () => {
    resetStore();
    await core.initAwareness("twin tester");
    const Y = distinctTitle(5001);
    await setTop([
      ...Array.from({ length: core.AWARENESS_TOP_INSIGHTS_CAP - 1 }, (_, i) => topInsight({ title: distinctTitle(1000 + i), confirmations: 50 })),
      topInsight({ title: distinctTitle(1100), confirmations: 1 }),
    ]);
    await core.writeAwarenessArchive(Array.from({ length: 50 }, (_, i) => archivedInsight({ title: distinctTitle(2000 + i), confirmations: 2 })));
    core.writeInsightsIndex({ version: "1.0.0", updated: new Date().toISOString(), insights: [indexEntry(Y, 40)] });

    const r = await core.sessionEnd({ summary: "Promotion pushes a lesson off the archive", project: "proj-a" });
    assert.deepEqual(r.insights_archive_dropped, [{ title: distinctTitle(2049), project: "_global" }]);
    assert.match(r.card, /dropped from the awareness archive/);
  });

  // ── OP — operators and signs are part of the key ──────────────────────────
  const OP_PAIRS = [
    ["Use === not ==", "Use == not ==="],
    ["Check a < b first", "Check a > b first"],
    ["Set it to -1", "Set it to 1"],
  ];
  for (const [A, B] of OP_PAIRS) {
    it(`OP "${A}" and "${B}" stay apart on all 5 paths`, async () => {
      assert.equal(await fivePaths(A, B, false), "a a a a a");
    });
  }

  it("OP mirror: a trailing exclamation mark is punctuation — still one lesson on every path", async () => {
    assert.equal(await fivePaths("Check before you run it", "Check before you run it!", true), "M R F S S");
  });

  // ── MAJ — route by the majority letter script ────────────────────────────
  it("MAJ an English title with one Greek letter (µs) stays on the keyword rule and merges on every path", async () => {
    assert.equal(
      await fivePaths("Keep p99 latency under 200 µs on API calls", "Keep p99 latency under 200 µs for every API call", true),
      "M R F S S",
    );
  });

  // ── TIE — deterministic order for equal counts ───────────────────────────
  it("TIE equal confirmed_count: the later last_confirmed goes first, then the title — independent of index order", async () => {
    const run = async (order) => {
      resetStore();
      await core.initAwareness("twin tester");
      await setTop([
        ...Array.from({ length: core.AWARENESS_TOP_INSIGHTS_CAP - 1 }, (_, i) => topInsight({ title: distinctTitle(1000 + i), confirmations: 50 })),
        topInsight({ title: distinctTitle(1100), confirmations: 2 }),
      ]);
      const entries = {
        P: { ...indexEntry(distinctTitle(6000), 3), last_confirmed: "2026-10-01T00:00:00.000Z" },
        Q: { ...indexEntry(distinctTitle(6001), 3), last_confirmed: "2026-10-05T00:00:00.000Z" },
        R: { ...indexEntry(distinctTitle(6002), 3), last_confirmed: "2026-10-05T00:00:00.000Z" },
      };
      core.writeInsightsIndex({ version: "1.0.0", updated: new Date().toISOString(), insights: order.map((k) => entries[k]) });
      return core.promoteConfirmedInsights(3);
    };
    const a = await run(["P", "Q", "R"]);
    const b = await run(["R", "Q", "P"]);
    const expected = [distinctTitle(6001), distinctTitle(6002)].sort()[0]; // Q and R tie on date → title order
    assert.deepEqual(a.promoted, [expected]);
    assert.deepEqual(b.promoted, [expected], "same winner whatever the index order");
  });

});
