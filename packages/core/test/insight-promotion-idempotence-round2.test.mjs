/**
 * Round 2 of fix-promotion-idempotence (2026-10-19) — independent review
 * returned FIX-FIRST on round 1 with one CRITICAL and one HIGH.
 *
 * ── F1 CRITICAL — stale archive/state snapshot ─────────────────────────────
 * promoteConfirmedInsights read `state`/`archive` ONCE before its loop. A
 * real `addInsight` call inside the loop can mutate the on-disk archive
 * (cap-overflow demotion) or both state+archive (resurrection) — a write
 * the loop's stale in-memory copies never saw. A LATER candidate in the
 * SAME run was then judged "represented?" against data addInsight itself
 * no longer agreed with: `isRepresentedInAwareness` said "new", the real
 * `addInsight` call (which always reads fresh) resurrected an unrelated,
 * previously-stable archived insight instead. Reproduced: 2 promotable
 * candidates against a near-full (cap-1) awareness store → run 1
 * `promoted=[A,B]`, run 2 `promoted=[B]` (not `[]`!), run 3 `promoted=[]` —
 * never byte-identical, directly contradicting the fixed-point guarantee.
 * Fixed: `state`/`archive` are now re-read from disk at the top of EVERY
 * loop iteration (see R1).
 *
 * ── F2 HIGH — three different "same lesson" strength rules ────────────────
 * Top-insight matches used the full two-tier rule (ratio > 0.6 always
 * matches; 0.5–0.6 only with evidence overlap > 0.3 — T6, round 1). Archive
 * matches and the non-ASCII/CJK fallback used a WEAKER, evidence-blind
 * floor — letting an unrelated archived or CJK entry that merely shares
 * generic topic vocabulary silently and PERMANENTLY swallow a genuinely
 * new, correctly-confirmed insight. Fixed: ONE function, findAwarenessTwin,
 * applies the SAME two-tier rule everywhere (see R2–R4, R6).
 *
 * The design (orchestrator, round 2): findAwarenessTwin(title, evidence,
 * topInsights, archive) -> {where, idx} | null is now the ONE decision used
 * by BOTH addInsight (merge/resurrect/add) and promoteConfirmedInsights
 * (represented = twin !== null). This deliberately changes addInsight's
 * real-observation behavior in ONE way: a WEAK archive match (0.5–0.6, no
 * evidence overlap) no longer resurrects the wrong archived insight — it is
 * added as new, exactly like a weak top-insights match always has been
 * (R5 pins this, plus the unchanged cases around it).
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

const TEST_ROOT = path.join(os.tmpdir(), "ar-promo-idem-r2-" + Date.now());
const OLD_DATE = "2026-09-01T00:00:00.000Z";

describe("promoteConfirmedInsights / addInsight — round 2 (findAwarenessTwin)", () => {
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
  }

  function snapshotStore() {
    const read = (f) => {
      const p = path.join(TEST_ROOT, f);
      return fs.existsSync(p) ? fs.readFileSync(p, "utf-8") : null;
    };
    return { state: read("awareness-state.json"), archive: read("awareness-archive.json") };
  }

  function topInsight({ title, confirmations, lastConfirmed = OLD_DATE, evidence, appliesWhen = [] }) {
    return {
      id: `top-${Math.random().toString(36).slice(2)}`,
      title,
      evidence: evidence ?? `Real evidence confirmed across several sessions for: ${title}`,
      confirmations,
      lastConfirmed,
      appliesWhen,
      source: "test",
      source_project: "_global",
      trend: "stable",
    };
  }

  function archivedInsight({ title, confirmations, lastConfirmed = OLD_DATE, evidence }) {
    return {
      id: `arch-${Math.random().toString(36).slice(2)}`,
      title,
      evidence: evidence ?? `Archived evidence for: ${title}`,
      confirmations,
      lastConfirmed,
      appliesWhen: [],
      source: "test",
      source_project: "_global",
    };
  }

  function indexEntry({ title, confirmed_count, applies_when = [], projects }) {
    return {
      id: `idx-${Math.random().toString(36).slice(2)}`,
      title,
      source: "test",
      applies_when,
      projects,
      severity: "important",
      confirmed_count,
      last_confirmed: new Date().toISOString(),
    };
  }

  // ── R1 — near-full store, multiple candidates, demotions inside one run ──
  //
  // A GUARD since 3.6.3, not a reproduction. The original fixture (cap-1
  // fillers at 50 confirmations) had each candidate evict the previous one,
  // which is the churn the capacity rule now forbids. The stale-snapshot bug
  // it once reproduced is closed by construction: promotion's "represented?"
  // decision now runs inside the state lock, against state and archive read
  // there (addInsight ifAbsent). What this still pins: with two in-run
  // demotions (two 0-confirmation legacy slots), each candidate lands under
  // its own title at its own index count, the demoted lessons keep their
  // identity in the archive, and runs 2 and 3 are byte-identical.
  it("R1 near-full store (one free slot + two 0-confirmation slots, archive non-empty) + 3 new candidates with two in-run demotions: each lands under its own title; runs 2 and 3 are byte-identical", async () => {
    resetStore();
    await core.initAwareness("round2 tester");

    const fillers = Array.from({ length: core.AWARENESS_TOP_INSIGHTS_CAP - 3 }, (_, i) =>
      topInsight({ title: `Synthetic unrelated filler pattern number ${i} about queue backpressure`, confirmations: 50 }),
    );
    const Z1 = "Printer toner refills need the vendor part number";
    const Z2 = "Office plants need watering on Fridays";
    const state = core.readAwarenessState();
    state.topInsights = [...fillers, topInsight({ title: Z1, confirmations: 0 }), topInsight({ title: Z2, confirmations: 0 })];
    await core.writeAwarenessState(state);
    const LEGACY = "Legacy feature-flag rollout needs staged canary percentages";
    await core.writeAwarenessArchive([archivedInsight({ title: LEGACY, confirmations: 2 })]);

    const C1 = "Compressing websocket frames reduces mobile data usage significantly";
    const C2 = "Retrying idempotent POST requests with backoff avoids duplicate charges";
    const C3 = "Caching DNS-over-HTTPS responses locally cuts resolver round trips";
    core.writeInsightsIndex({
      version: "1.0.0",
      updated: new Date().toISOString(),
      insights: [
        indexEntry({ title: C1, confirmed_count: 3 }),
        indexEntry({ title: C2, confirmed_count: 3 }),
        indexEntry({ title: C3, confirmed_count: 3 }),
      ],
    });

    const run1 = await core.promoteConfirmedInsights(3);
    assert.deepEqual(new Set(run1.promoted), new Set([C1, C2, C3]), "run 1 must promote all 3: C1 into the free slot, C2 and C3 each displacing a 0-confirmation slot");
    const after1 = core.readAwarenessState();
    const archive1 = core.readAwarenessArchive();
    for (const title of [C1, C2, C3]) {
      const found = after1.topInsights.find((i) => i.title === title);
      assert.ok(found, `${title} must be in the top list under its OWN exact title`);
      assert.equal(found.confirmations, 3, `${title} must carry its own index count (3), not another entry's`);
    }
    for (const title of [Z1, Z2]) {
      const found = archive1.find((i) => i.title === title);
      assert.ok(found, `${title} must be archived under its own title, not folded into another entry`);
      assert.equal(found.confirmations, 0);
    }
    assert.equal(archive1.find((a) => a.title === LEGACY)?.confirmations, 2, "the unrelated pre-existing archived insight must be untouched");
    assert.equal(archive1.length, 3);

    const snap2base = snapshotStore();
    const run2 = await core.promoteConfirmedInsights(3);
    const snap2 = snapshotStore();
    const run3 = await core.promoteConfirmedInsights(3);
    const snap3 = snapshotStore();

    assert.deepEqual(run2, { promoted: [], skipped: [C1, C2, C3] }, "run 2 must promote nothing");
    assert.deepEqual(run3, { promoted: [], skipped: [C1, C2, C3] }, "run 3 must promote nothing");
    assert.deepEqual(snap2, snap2base, "store after run 2 must be byte-identical to right after run 1");
    assert.deepEqual(snap3, snap2, "store after run 3 must be byte-identical to after run 2");
  });

  // ── R2 — realistic shape: unrelated archived insight sharing topic words ──
  it("R2 realistic shape — an unrelated archived insight sharing only topic/vendor words no longer blocks a genuinely new insight", async () => {
    resetStore();
    await core.initAwareness("round2 tester");

    const ARCHIVED_TITLE = "Cloud VM web-console paste mangles long multi-line shell commands";
    const NEW_TITLE = "When a cloud VM dashboard says healthy but SSH and HTTPS both time out: suspect memory exhaustion, not a firewall rule";

    await core.writeAwarenessArchive([
      archivedInsight({
        title: ARCHIVED_TITLE,
        evidence: "Pasting a long multi-line command into the web console dropped characters and broke the quoting.",
        confirmations: 2,
      }),
    ]);
    core.writeInsightsIndex({
      version: "1.0.0",
      updated: new Date().toISOString(),
      insights: [indexEntry({ title: NEW_TITLE, confirmed_count: 3 })],
    });
    const archiveBefore = JSON.stringify(core.readAwarenessArchive());

    const run1 = await core.promoteConfirmedInsights(3);
    assert.deepEqual(run1.promoted, [NEW_TITLE], "the new memory-exhaustion insight must be promoted, exactly once");

    const run2 = await core.promoteConfirmedInsights(3);
    assert.deepEqual(run2, { promoted: [], skipped: [NEW_TITLE] }, "run 2 must promote nothing — the new insight is now represented under its own title");

    assert.equal(JSON.stringify(core.readAwarenessArchive()), archiveBefore, "the unrelated archived insight's confirmations/lastConfirmed must be completely untouched");
  });

  // ── R3 — mirror: a genuine archived twin (strong match) still never resurrects via promotion ──
  it("R3 mirror — a genuine archived twin (strong title match) is NOT promoted on any run, no count change, no resurrect churn", async () => {
    resetStore();
    await core.initAwareness("round2 tester");

    const TITLE = "Prefer streaming parser for giant ledgers";
    await core.writeAwarenessArchive([archivedInsight({ title: TITLE, confirmations: 3 })]);
    core.writeInsightsIndex({
      version: "1.0.0",
      updated: new Date().toISOString(),
      insights: [indexEntry({ title: TITLE, confirmed_count: 7 })],
    });
    const archiveBefore = JSON.stringify(core.readAwarenessArchive());

    for (let run = 1; run <= 3; run++) {
      const result = await core.promoteConfirmedInsights(3);
      assert.deepEqual(result, { promoted: [], skipped: [TITLE] }, `run ${run}: a genuine archived twin must be skipped, not promoted`);
      assert.equal(JSON.stringify(core.readAwarenessArchive()), archiveBefore, `run ${run}: archive must stay byte-identical — no resurrect, no +1`);
    }
  });

  // ── R4 — CJK: reviewer's case (two different CJK lessons sharing words) ──
  // Flipped for 3.6.3 (twin matcher rule E): promotion of
  // a title with non-Latin letters also counts it as represented when
  // 3.6.2's own titlePresentInAwareness rule matches the top list. That
  // keeps 3.6.2's Chinese dedup in promotion (R4b, the fix3 test) at the
  // price of skipping this unrelated pair — exactly as 3.6.2 did. A skip
  // writes nothing: the lesson stays in the index and reaches awareness the
  // first time it is really observed (mirror below). Deliberate, not a bug.
  it("R4a CJK — two different CJK lessons sharing generic tail words: promotion skips the new one while the other is in the top list (= 3.6.2)", async () => {
    resetStore();
    await core.initAwareness("round2 tester");

    const TOP_TITLE = "连接池耗尽导致请求超时增加"; // connection-pool exhaustion causes timeout increase
    const NEW_TITLE = "内存泄漏导致请求超时增加"; // memory leak causes timeout increase — different root cause

    const state = core.readAwarenessState();
    state.topInsights = [
      topInsight({
        title: TOP_TITLE,
        evidence: "生产环境连接池监控显示池耗尽事件，重启服务可恢复。",
        confirmations: 5,
      }),
    ];
    await core.writeAwarenessState(state);
    core.writeInsightsIndex({
      version: "1.0.0",
      updated: new Date().toISOString(),
      insights: [indexEntry({ title: NEW_TITLE, confirmed_count: 5 })],
    });

    const before = JSON.stringify(core.readAwarenessState());
    const run1 = await core.promoteConfirmedInsights(3);
    assert.deepEqual(run1, { promoted: [], skipped: [NEW_TITLE] }, "skipped by promotion, as in 3.6.2");
    assert.equal(JSON.stringify(core.readAwarenessState()), before, "a skip writes nothing");
  });

  it("R4a mirror — a real observation of that lesson is added as a new, separate lesson", async () => {
    resetStore();
    await core.initAwareness("round2 tester");
    const TOP_TITLE = "连接池耗尽导致请求超时增加";
    const NEW_TITLE = "内存泄漏导致请求超时增加";
    const state = core.readAwarenessState();
    state.topInsights = [topInsight({ title: TOP_TITLE, evidence: "生产环境连接池监控显示池耗尽事件，重启服务可恢复。", confirmations: 5 })];
    await core.writeAwarenessState(state);
    const r = await core.addInsight({ title: NEW_TITLE, evidence: "内存监控显示堆内存持续增长，请求超时随之增加。", appliesWhen: [], source: "test" });
    assert.equal(r.action, "added");
    const after = core.readAwarenessState();
    assert.equal(after.topInsights.length, 2);
    assert.equal(after.topInsights.find((i) => i.title === TOP_TITLE).confirmations, 5, "the other lesson is untouched");
  });

  // Rewritten for 3.6.3 (twin matcher rule D): the two titles
  // swap words (耗尽→资源耗尽, 导致→引发), and word overlap cannot tell a
  // swapped-word restatement from an unrelated same-frame lesson (unrelated
  // Chinese pairs score 0.909 and 0.929, this one 0.800). Non-Latin titles
  // now merge only on the normalized key or on full token containment, so a
  // real observation of this restatement is stored as its own lesson —
  // exactly as 3.6.2 did. Promotion still skips it (PROMO section).
  it("R4b a Chinese restatement with a substituted word is added as its own lesson on a real observation (= 3.6.2)", async () => {
    resetStore();
    await core.initAwareness("round2 tester");

    const TOP_TITLE = "连接池耗尽导致请求超时增加"; // connection-pool exhaustion causes timeout increase
    const RESTATEMENT_TITLE = "连接池资源耗尽引发请求超时增加"; // restatement with substituted words
    const SHARED_EVIDENCE_TOPIC = "生产环境连接池监控显示池耗尽事件，重启服务可恢复。";

    const state = core.readAwarenessState();
    state.topInsights = [
      topInsight({ title: TOP_TITLE, evidence: SHARED_EVIDENCE_TOPIC, confirmations: 5 }),
    ];
    await core.writeAwarenessState(state);

    const result = await core.awarenessUpdate({
      insights: [{
        title: RESTATEMENT_TITLE,
        evidence: SHARED_EVIDENCE_TOPIC + " 本次再次复现，现象一致。",
        applies_when: ["connection-pool"],
        source: "session_end 2026-10-19",
      }],
    });
    assert.equal(result.insights_processed[0].action, "added", "a substituted-word restatement is not merged (fail toward 'apart': a duplicate loses nothing)");
    const after = core.readAwarenessState();
    assert.equal(after.topInsights.length, 2);
    assert.equal(after.topInsights.find((i) => i.title === TOP_TITLE).confirmations, 5, "the existing lesson is untouched");
  });

  // ── R5 — addInsight real-observation parity ──
  it("R5a strong ASCII top-insight match still merges (unchanged)", async () => {
    resetStore();
    await core.initAwareness("round2 tester");
    const r1 = await core.addInsight({ title: "Prefer connection pooling for database clients", evidence: "Observed across 4 services that pooling cuts connection setup overhead.", appliesWhen: ["db"], source: "test" });
    assert.equal(r1.action, "added");
    const r2 = await core.addInsight({ title: "Prefer connection pooling for database connections", evidence: "A fifth service confirmed the same pooling benefit this week.", appliesWhen: ["db"], source: "test" });
    assert.equal(r2.action, "merged", "strong keyword-ratio match must still merge unconditionally");
  });

  it("R5b moderate ASCII top-insight match with NON-overlapping evidence is still added as new (unchanged)", async () => {
    resetStore();
    await core.initAwareness("round2 tester");
    const r1 = await core.addInsight({ title: "User enables dark mode frequently", evidence: "Observed 12 times across 3 projects that users prefer dark mode for eye strain reduction.", appliesWhen: ["ui"], source: "test" });
    assert.equal(r1.action, "added");
    const r2 = await core.addInsight({ title: "User enables dark theme instantly", evidence: "Session replay showed users toggling the theme switch within the first 2 seconds.", appliesWhen: ["ui"], source: "test" });
    assert.equal(r2.action, "added", "moderate ratio with non-overlapping evidence must still add as a SEPARATE insight");
    assert.equal(core.readAwarenessState().topInsights.length, 2);
  });

  it("R5c moderate ASCII top-insight match WITH overlapping evidence still merges (unchanged)", async () => {
    resetStore();
    await core.initAwareness("round2 tester");
    const r1 = await core.addInsight({ title: "User enables dark mode frequently", evidence: "Telemetry shows users toggle dark mode within the first session, citing eye strain at night.", appliesWhen: ["ui"], source: "test" });
    assert.equal(r1.action, "added");
    const r2 = await core.addInsight({ title: "User enables dark theme instantly", evidence: "More telemetry: users toggle dark mode in the first session, citing eye strain at night again.", appliesWhen: ["ui"], source: "test" });
    assert.equal(r2.action, "merged", "moderate ratio WITH overlapping evidence must still merge");
  });

  it("R5d STRONG archive match still resurrects (unchanged)", async () => {
    resetStore();
    await core.initAwareness("round2 tester");
    await core.writeAwarenessArchive([archivedInsight({ title: "Prefer streaming parser for giant ledgers", confirmations: 3, evidence: "Archived: streaming avoided an OOM on a 40GB ledger file." })]);
    const r = await core.addInsight({ title: "Prefer streaming parser for giant ledgers", evidence: "Confirmed again: a 60GB ledger required the streaming parser to avoid OOM.", appliesWhen: ["ledger"], source: "test" });
    assert.equal(r.action, "added", "addInsight reports 'added' for a resurrection (it returns to topInsights) — this is the existing, unchanged contract");
    assert.equal(r.insight.confirmations, 4, "resurrection still bumps confirmations by exactly 1 over the archived count (archived 3 + 1 rediscovery boost = 4), unchanged math");
    assert.deepEqual(core.readAwarenessArchive(), [], "archive must be empty — the entry was resurrected, unchanged behavior");
  });

  it("R5e WEAK archive match (ratio 0.5-0.6, no evidence overlap) is NOW added as new — the ONE deliberate behavior change", async () => {
    resetStore();
    await core.initAwareness("round2 tester");
    await core.writeAwarenessArchive([archivedInsight({
      title: "Code review process catches regressions before merge approval",
      evidence: "Engineering team found 4 regressions via mandatory 2-reviewer code review over Q2.",
      confirmations: 2,
    })]);
    const r = await core.addInsight({
      title: "Budget review process catches overspend before quarterly approval",
      evidence: "Finance team flagged 3 overspend cases via the new quarterly budget review this year.",
      appliesWhen: ["finance"],
      source: "test",
    });
    assert.equal(r.action, "added", "a weak, evidence-divergent archive match must now be added as a SEPARATE new insight, not resurrect the unrelated archived one");
    assert.equal(r.insight.confirmations, 1, "a genuinely new insight starts at confirmations 1, not a resurrection's 2");
    const archive = core.readAwarenessArchive();
    assert.equal(archive.length, 1, "the unrelated archived insight must still be sitting in the archive, untouched");
    assert.equal(archive[0].confirmations, 2, "its confirmations must be untouched (was 2, still 2 — pre-fix this would have become 3)");
  });

  // NOT "(unchanged)" — this is a genuine NEW capability, a side effect of
  // routing addInsight's own merge decision through findAwarenessTwin for
  // the first time. Pre-round-2 (both origin/main and round 1), addInsight
  // had NO non-ASCII/CJK fallback of its own at all — only
  // isRepresentedInAwareness (promotion's separate "represented?" check)
  // had one. Calling addInsight directly twice with the exact same CJK
  // title therefore produced TWO SEPARATE "added" entries pre-round-2 (RED,
  // see below) — confirmed independently by the reviewer as "pure-CJK
  // titles never merge in addInsight on either branch — a pre-existing
  // gap." findAwarenessTwin's non-ASCII fallback closes it as a byproduct
  // of giving addInsight and promotion the ONE shared decision.
  it("R5f pure-CJK identical title NOW merges via addInsight's own non-ASCII fallback (new capability, not a regression)", async () => {
    resetStore();
    await core.initAwareness("round2 tester");
    const TITLE = "部署前必须运行测试";
    const r1 = await core.addInsight({ title: TITLE, evidence: "第一次观察：跳过测试导致了一次生产事故。", appliesWhen: ["deploy"], source: "test" });
    assert.equal(r1.action, "added");
    const r2 = await core.addInsight({ title: TITLE, evidence: "第二次观察：同样的问题在另一个项目中重现。", appliesWhen: ["deploy"], source: "test" });
    assert.equal(r2.action, "merged", "a byte-identical CJK title must now merge via the exact-match fast path regardless of evidence (extractKeywords cannot see CJK content at all)");
  });

  it("R5g a very-short title (ASCII or CJK) is still rejected by the quality gate before any twin search runs (unchanged)", async () => {
    resetStore();
    await core.initAwareness("round2 tester");
    const rAscii = await core.addInsight({ title: "Fix bug", evidence: "Observed twice this week in staging.", appliesWhen: [], source: "test" });
    assert.equal(rAscii.accepted, false);
    assert.equal(rAscii.reason, "title_too_short");
  });

  // ── R6 — the reviewer's two reproduced cases, verbatim ──
  it("R6a reviewer's verbatim case (a) — ASCII archive false-positive now behaves correctly", async () => {
    resetStore();
    await core.initAwareness("round2 tester");
    await core.writeAwarenessArchive([{
      id: "arch-1", title: "Code review process catches regressions before merge approval",
      evidence: "Engineering team found 4 regressions via mandatory 2-reviewer code review over Q2.",
      confirmations: 2, lastConfirmed: "2026-01-01T00:00:00.000Z", appliesWhen: [], source: "test", source_project: "_global",
    }]);
    core.writeInsightsIndex({ version: "1.0.0", updated: new Date().toISOString(), insights: [{
      id: "idx-1", title: "Budget review process catches overspend before quarterly approval",
      source: "test", applies_when: [], severity: "important", confirmed_count: 5, last_confirmed: new Date().toISOString(),
    }] });
    const archiveBefore = JSON.stringify(core.readAwarenessArchive());
    const result = await core.promoteConfirmedInsights(3);
    assert.deepEqual(result, { promoted: ["Budget review process catches overspend before quarterly approval"], skipped: [] }, "verbatim reviewer case (a) must now promote, not skip forever");
    // The promoted list alone cannot tell the fix from the bug: base also
    // reports the title as promoted while it resurrects the unrelated
    // archived lesson in its place. Pin the store itself.
    assert.equal(JSON.stringify(core.readAwarenessArchive()), archiveBefore, "the unrelated archived lesson must stay archived, untouched");
    const landed = core.readAwarenessState().topInsights.find((i) => i.title === "Budget review process catches overspend before quarterly approval");
    assert.ok(landed, "the new title itself must be in the top list");
    assert.equal(landed.confirmations, 5, "as a new lesson, at its own index count (5)");
  });

  // Flipped for 3.6.3 (rule E, same reason as R4a): skipped by promotion
  // while the other lesson is in the top list, exactly as 3.6.2.
  it("R6b reviewer's case (b) — the unrelated CJK lesson is skipped by promotion while the other is in the top list (= 3.6.2)", async () => {
    resetStore();
    await core.initAwareness("round2 tester");
    const TOP_TITLE = "连接池耗尽导致请求超时增加";
    const NEW_TITLE = "内存泄漏导致请求超时增加";
    const state = core.readAwarenessState();
    state.topInsights = [{ id: "top-cjk-1", title: TOP_TITLE,
      evidence: "生产环境连接池监控显示池耗尽事件，重启服务可恢复。", confirmations: 5,
      lastConfirmed: "2026-01-01T00:00:00.000Z", appliesWhen: [], source: "seed", source_project: "_global", trend: "stable" }];
    await core.writeAwarenessState(state);
    core.writeInsightsIndex({ version: "1.0.0", updated: new Date().toISOString(), insights: [{
      id: "idx-cjk-1", title: NEW_TITLE, source: "test", applies_when: [], severity: "important",
      confirmed_count: 5, last_confirmed: new Date().toISOString() }] });
    const result = await core.promoteConfirmedInsights(3);
    assert.deepEqual(result, { promoted: [], skipped: [NEW_TITLE] }, "skipped by promotion, as in 3.6.2");
    assert.equal(core.readAwarenessState().topInsights.find((i) => i.title === TOP_TITLE).confirmations, 5, "the other lesson is untouched");
  });

  it("R6b mirror — with the other lesson only archived, promotion adds the new lesson (rule E checks the top list only)", async () => {
    resetStore();
    await core.initAwareness("round2 tester");
    await core.writeAwarenessArchive([archivedInsight({ title: "连接池耗尽导致请求超时增加", confirmations: 5 })]);
    core.writeInsightsIndex({ version: "1.0.0", updated: new Date().toISOString(), insights: [indexEntry({ title: "内存泄漏导致请求超时增加", confirmed_count: 5 })] });
    const result = await core.promoteConfirmedInsights(3);
    assert.deepEqual(result.promoted, ["内存泄漏导致请求超时增加"]);
  });

  // ── R7/R8 — round 3: archiveInsight's own second "same lesson" matcher ─────
  //
  // Independent re-review of round 2 found ONE MORE un-unified matcher:
  // `archiveInsight` (awareness.ts, called from both of addInsight's
  // cap-overflow demotion sites) ran its OWN inline 3-keyword/overlap>=2/
  // no-evidence/no-tiers duplicate check at the moment a demoted top-insight
  // is WRITTEN into the archive — never touched by round 1 or round 2,
  // because neither round's "grep for leftovers" targeted write-time archive
  // merges, only the read-time "represented?" question. Reproduced with the
  // reviewer's own GPU/solar pair — titles whose keyword ratio is EXACTLY
  // 0.5 over 6 keywords (not > 0.5), so round 2's own findAwarenessTwin
  // already treats them as correctly NOT twins — yet archiveInsight's
  // looser 3-keyword/overlap>=2 floor matched them anyway, discarding the
  // demoted insight's own identity and silently inflating an unrelated
  // archived entry's confirmations with zero new real data. Fixed: route
  // archiveInsight's duplicate check through bestArchiveTwin (the archive-
  // only half of findAwarenessTwin's rule) instead of its own inline check.
  const GPU_TITLE = "Thermal throttling degrades GPU batch inference throughput";
  const SOLAR_TITLE = "Thermal throttling degrades solar panel inverter output";

  it("R7 reviewer's GPU/solar pair through a REAL cap-overflow demotion — the demoted insight keeps its own identity in the archive", async () => {
    resetStore();
    await core.initAwareness("round2 tester");

    // GPU is already archived from a prior session.
    await core.writeAwarenessArchive([
      archivedInsight({ title: GPU_TITLE, confirmations: 1, evidence: "Earlier observation: GPU inference batches throttled under sustained load." }),
    ]);

    // Top is saturated (cap): 19 unrelated strong fillers + SOLAR sitting
    // alone at the lowest confirmations, so it is deterministically the
    // next thing a cap-overflow demotes (no tie-break ambiguity).
    const fillers = Array.from({ length: core.AWARENESS_TOP_INSIGHTS_CAP - 1 }, (_, i) =>
      topInsight({ title: `Synthetic unrelated filler pattern number ${i} about retry budgets`, confirmations: 50 }),
    );
    const state = core.readAwarenessState();
    state.topInsights = [
      ...fillers,
      topInsight({ title: SOLAR_TITLE, confirmations: 1, evidence: "Field report: solar inverter output dropped during a heat wave." }),
    ];
    await core.writeAwarenessState(state);

    // A brand-new, fully unrelated insight triggers the cap-overflow —
    // this is the REAL demotion: SOLAR (lowest confirmations) gets popped
    // from topInsights and written into the archive via archiveInsight().
    const r = await core.addInsight({
      title: "Idempotency keys prevent duplicate payment charges on retry",
      evidence: "Payment service logs show retried POSTs deduped correctly once idempotency keys were added.",
      appliesWhen: ["payments"],
      source: "test",
    });
    assert.equal(r.action, "replaced", "a brand-new insight against a saturated top must replace (cap-overflow), triggering the demotion under test");

    const archive = core.readAwarenessArchive();
    const gpuEntry = archive.find((a) => a.title === GPU_TITLE);
    const solarEntry = archive.find((a) => a.title === SOLAR_TITLE);
    assert.ok(gpuEntry, "the pre-existing GPU archive entry must still be present");
    assert.equal(gpuEntry.confirmations, 1, "GPU's confirmations must NOT be silently bumped by an unrelated demoted insight (pre-fix: 1 -> 2)");
    assert.ok(solarEntry, "SOLAR must keep its OWN identity as a distinct archive entry (pre-fix: folded into GPU and lost entirely)");
    assert.equal(solarEntry.confirmations, 1, "SOLAR's own confirmations (its own, not GPU's) must be preserved");
    assert.equal(archive.length, 2, "archive must contain exactly two distinct entries — GPU and SOLAR — never one merged row");
  });

  it("R8 mirror — a genuinely identical demoted insight still dedups with its archived twin (archiveInsight's fix must not become a new false negative)", async () => {
    resetStore();
    await core.initAwareness("round2 tester");
    const SAME_LESSON = "Database connection pool exhaustion causes request timeouts under load";

    await core.writeAwarenessArchive([
      archivedInsight({ title: SAME_LESSON, confirmations: 3, evidence: "Archived: connection pool exhaustion traced via slow-query logs." }),
    ]);

    const fillers = Array.from({ length: core.AWARENESS_TOP_INSIGHTS_CAP - 1 }, (_, i) =>
      topInsight({ title: `Synthetic unrelated filler pattern number ${i} about cache eviction`, confirmations: 50 }),
    );
    const state = core.readAwarenessState();
    state.topInsights = [
      ...fillers,
      // Genuinely the SAME lesson, byte-identical title, re-confirmed once
      // and now sitting at the lowest confirmations so it is what the next
      // cap-overflow demotes.
      topInsight({ title: SAME_LESSON, confirmations: 1, evidence: "Re-confirmed: same exhaustion pattern seen again in a different service." }),
    ];
    await core.writeAwarenessState(state);

    await core.addInsight({
      title: "Rate limiting prevents API abuse during traffic spikes",
      evidence: "Gateway metrics show abusive clients throttled cleanly after the rate limiter rollout.",
      appliesWhen: ["api"],
      source: "test",
    });

    const archive = core.readAwarenessArchive();
    const matches = archive.filter((a) => a.title === SAME_LESSON);
    assert.equal(matches.length, 1, "a genuinely identical demoted insight must still dedup into its ONE existing archive twin, not create a second row");
    assert.equal(matches[0].confirmations, 4, "confirmations must still sum (archived 3 + demoted's own 1 = 4), unchanged merge math");
  });
});
