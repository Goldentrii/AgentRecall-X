/**
 * promoteConfirmedInsights must be a FIXED POINT: running it repeatedly with
 * no new real-world data must never change awareness-state.json or
 * awareness-archive.json after the first run, and must report
 * `promoted.length === 0` once everything it could legitimately add has
 * been added (fix-promotion-idempotence, 2026-10-19).
 *
 * ── The bug ──────────────────────────────────────────────────────────────
 * promoteConfirmedInsights used `titlePresentInAwareness` (plain word
 * overlap, >0.5 ratio on words longer than 3 chars) to decide "is this
 * index entry already represented in awareness?". addInsight — the function
 * promotion calls when the answer is "no" — uses a COMPLETELY DIFFERENT
 * matcher internally (top-6 weighted keywords, ratio >0.5/>0.6, plus an
 * archive-resurrection check titlePresentInAwareness never consulted at
 * all). When the two matchers disagreed — titlePresentInAwareness said
 * "not present" for a title addInsight would actually MERGE — promotion
 * called addInsight anyway, and addInsight silently merged into the
 * "undetected" twin: confirmations++ and lastConfirmed=now with ZERO new
 * evidence behind the bump. Re-run with the exact same index and the exact
 * same awareness state, and it happened again, and again — never a fixed
 * point.
 *
 * ── The fix ──────────────────────────────────────────────────────────────
 * `isRepresentedInAwareness` (palace/awareness.ts) is now the ONE matcher
 * for "already represented?", built from the SAME comparisons addInsight
 * uses internally. promoteConfirmedInsights is strictly ADD-ONLY: if the
 * shared matcher says "represented" (top insights OR archive, regardless of
 * saturation), promotion always skips — it never increments, never
 * refreshes lastConfirmed, never resurrects. Real new confirmations still
 * reach awareness the same way they always did: session_end → awarenessUpdate
 * → addInsight.
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

const TEST_ROOT = path.join(os.tmpdir(), "ar-promo-idem-" + Date.now());

const OLD_DATE = "2026-09-01T00:00:00.000Z";

describe("promoteConfirmedInsights — idempotence / fixed point (fix-promotion-idempotence)", () => {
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
    return {
      state: read("awareness-state.json"),
      archive: read("awareness-archive.json"),
      md: read("awareness.md"),
    };
  }

  function topInsight({ title, confirmations, lastConfirmed = OLD_DATE, appliesWhen = [] }) {
    return {
      id: `top-${Math.random().toString(36).slice(2)}`,
      title,
      evidence: `Real evidence confirmed across several sessions for: ${title}`,
      confirmations,
      lastConfirmed,
      appliesWhen,
      source: "test",
      source_project: "_global",
      trend: "stable",
    };
  }

  function archivedInsight({ title, confirmations, lastConfirmed = OLD_DATE }) {
    return {
      id: `arch-${Math.random().toString(36).slice(2)}`,
      title,
      evidence: `Archived evidence for: ${title}`,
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

  // The REAL disagreeing pair, derived empirically: addInsight's own
  // keyword matcher (top-6
  // weighted keywords, strong tier >0.6 — evidence-independent, verified
  // with deliberately UNRELATED evidence on both sides) MERGES these two
  // titles; titlePresentInAwareness (word-overlap, words >3 chars) does not.
  const DUP_TOP_TITLE = "A multi-agent reviewer pipeline finds issues a single review pass misses";
  const DUP_INDEX_TITLE = "Multi-agent review catches issues no single pass can find";

  it("PROOF: the disagreeing pair actually disagrees on unmodified matchers", () => {
    // addInsight's own matcher: merges (action !== "added").
    // (Exercised properly inside the fixed-point test below via a real
    // addInsight call; this assertion pins the OLD, still-present
    // titlePresentInAwareness grammar's side of the disagreement so the
    // pair can never silently drift into agreement as the codebase evolves.)
    const saysPresent = core.titlePresentInAwareness(DUP_INDEX_TITLE, [DUP_TOP_TITLE.toLowerCase()]);
    assert.equal(saysPresent, false, "titlePresentInAwareness must MISS this pair for the test to be meaningful");
  });

  it("T1 fixed point — saturated top (a: exact twin, b: disagreeing near-duplicate twin, c: archived twin)", async () => {
    resetStore();
    await core.initAwareness("idempotence tester");

    const EXACT_TITLE = "Prefer connection pooling for database clients";
    const ARCHIVE_TITLE = "Retry with exponential backoff prevents thundering herd failures";

    const filler = Array.from({ length: 18 }, (_, i) =>
      topInsight({ title: `Synthetic filler pattern number ${i} about caching strategies`, confirmations: 50 }),
    );
    const topInsights = [
      ...filler,
      topInsight({ title: EXACT_TITLE, confirmations: 4 }),
      topInsight({ title: DUP_TOP_TITLE, confirmations: 7 }),
    ];
    assert.equal(topInsights.length, core.AWARENESS_TOP_INSIGHTS_CAP, "fixture must saturate the cap for case (c)");

    const state = core.readAwarenessState();
    state.topInsights = topInsights;
    await core.writeAwarenessState(state);
    await core.writeAwarenessArchive([archivedInsight({ title: ARCHIVE_TITLE, confirmations: 2 })]);

    core.writeInsightsIndex({
      version: "1.0.0",
      updated: new Date().toISOString(),
      insights: [
        indexEntry({ title: EXACT_TITLE, confirmed_count: 5 }), // (a)
        indexEntry({ title: DUP_INDEX_TITLE, confirmed_count: 4 }), // (b)
        indexEntry({ title: ARCHIVE_TITLE, confirmed_count: 6 }), // (c) — index count (6) > archived (2): a disagreement-driven guard must not need this comparison at all.
      ],
    });

    const run1 = await core.promoteConfirmedInsights(3);
    assert.deepEqual(run1.promoted, [], "nothing in this fixture is NOT already represented — run 1 must add nothing");
    assert.deepEqual(
      new Set(run1.skipped),
      new Set([EXACT_TITLE, DUP_INDEX_TITLE, ARCHIVE_TITLE]),
      "all three must be recognized as already represented",
    );

    const snap1 = snapshotStore();

    const run2 = await core.promoteConfirmedInsights(3);
    const run3 = await core.promoteConfirmedInsights(3);
    const snap2 = snapshotStore();
    const snap3 = snapshotStore();

    assert.equal(run2.promoted.length, 0, "run 2 must promote nothing");
    assert.equal(run3.promoted.length, 0, "run 3 must promote nothing");
    assert.deepEqual(snap2, snap1, "awareness-state.json / awareness-archive.json / awareness.md must be byte-identical after run 2");
    assert.deepEqual(snap3, snap1, "awareness-state.json / awareness-archive.json / awareness.md must be byte-identical after run 3");
  });

  it("T1 fixed point — non-saturated top (d: archived twin, e: genuinely new)", async () => {
    resetStore();
    await core.initAwareness("idempotence tester");

    const D_TITLE = "Validate webhook signatures before processing the payload";
    const E_TITLE = "Debouncing search input cuts redundant API calls substantially";

    const state = core.readAwarenessState();
    state.topInsights = [topInsight({ title: "Unrelated pre-existing insight about log rotation", confirmations: 10 })];
    await core.writeAwarenessState(state);
    await core.writeAwarenessArchive([archivedInsight({ title: D_TITLE, confirmations: 2 })]);

    core.writeInsightsIndex({
      version: "1.0.0",
      updated: new Date().toISOString(),
      insights: [
        indexEntry({ title: D_TITLE, confirmed_count: 5 }), // (d)
        indexEntry({ title: E_TITLE, confirmed_count: 4 }), // (e)
      ],
    });

    const run1 = await core.promoteConfirmedInsights(3);
    // (d): archived representation is ALWAYS sufficient reason to skip —
    // deliberate design choice: resurrection-via-
    // promotion is removed entirely; a real observation resurrects it.
    assert.ok(run1.skipped.includes(D_TITLE), "(d) archived twin must be skipped even when top is non-saturated");
    assert.ok(!run1.promoted.includes(D_TITLE));
    // (e): genuinely new — must be added exactly once.
    assert.ok(run1.promoted.includes(E_TITLE), "(e) genuinely new insight must be promoted");

    const snap1 = snapshotStore();
    const archiveBefore = JSON.stringify(core.readAwarenessArchive());

    const run2 = await core.promoteConfirmedInsights(3);
    const run3 = await core.promoteConfirmedInsights(3);
    const snap2 = snapshotStore();
    const snap3 = snapshotStore();

    assert.equal(run2.promoted.length, 0, "run 2 must promote nothing new");
    assert.equal(run3.promoted.length, 0, "run 3 must promote nothing new");
    assert.deepEqual(snap2, snap1, "files must be byte-identical after run 2");
    assert.deepEqual(snap3, snap1, "files must be byte-identical after run 3");
    assert.equal(JSON.stringify(core.readAwarenessArchive()), archiveBefore, "archive must stay untouched — no resurrect-then-redemote churn");
  });

  it("T2 — a genuinely new >=3 index entry is promoted exactly once, at its index count", async () => {
    resetStore();
    await core.initAwareness("idempotence tester");
    const TITLE = "Batching small writes into one transaction reduces lock contention";

    core.writeInsightsIndex({
      version: "1.0.0",
      updated: new Date().toISOString(),
      insights: [indexEntry({ title: TITLE, confirmed_count: 3 })],
    });

    const run1 = await core.promoteConfirmedInsights(3);
    assert.deepEqual(run1.promoted, [TITLE]);

    const landed = core.readAwarenessState().topInsights.find((i) => i.title === TITLE);
    assert.ok(landed, "must land in topInsights");
    assert.equal(landed.confirmations, 3, "a promoted lesson starts at its index confirmed_count (3.6.3 capacity rule b), not 1");

    const run2 = await core.promoteConfirmedInsights(3);
    assert.deepEqual(run2.promoted, [], "second run must not re-promote");
    assert.deepEqual(run2.skipped, [TITLE]);
    const run3 = await core.promoteConfirmedInsights(3);
    assert.deepEqual(run3.promoted, []);

    const after = core.readAwarenessState().topInsights.find((i) => i.title === TITLE);
    assert.equal(after.confirmations, 3, "confirmations must NOT climb across repeated runs with no new data");
  });

  it("T3 — per-entry mirror: no already-represented entry ever gets confirmations+1 or a new lastConfirmed from promotion", async () => {
    resetStore();
    await core.initAwareness("idempotence tester");

    const EXACT_TITLE = "Prefer connection pooling for database clients";
    const ARCHIVE_TITLE = "Retry with exponential backoff prevents thundering herd failures";

    const state = core.readAwarenessState();
    state.topInsights = [
      topInsight({ title: EXACT_TITLE, confirmations: 4, lastConfirmed: OLD_DATE }),
      topInsight({ title: DUP_TOP_TITLE, confirmations: 7, lastConfirmed: OLD_DATE }),
    ];
    await core.writeAwarenessState(state);
    await core.writeAwarenessArchive([archivedInsight({ title: ARCHIVE_TITLE, confirmations: 2, lastConfirmed: OLD_DATE })]);

    core.writeInsightsIndex({
      version: "1.0.0",
      updated: new Date().toISOString(),
      insights: [
        indexEntry({ title: EXACT_TITLE, confirmed_count: 50 }), // huge index count — must still be ignored
        indexEntry({ title: DUP_INDEX_TITLE, confirmed_count: 50 }),
        indexEntry({ title: ARCHIVE_TITLE, confirmed_count: 50 }),
      ],
    });

    await core.promoteConfirmedInsights(3);

    const after = core.readAwarenessState();
    const exact = after.topInsights.find((i) => i.title === EXACT_TITLE);
    const dup = after.topInsights.find((i) => i.title === DUP_TOP_TITLE);
    const archived = core.readAwarenessArchive().find((a) => a.title === ARCHIVE_TITLE);

    assert.equal(exact.confirmations, 4, "exact-title twin: confirmations must be untouched");
    assert.equal(exact.lastConfirmed, OLD_DATE, "exact-title twin: lastConfirmed must be untouched");
    assert.equal(dup.confirmations, 7, "disagreeing near-duplicate twin: confirmations must be untouched");
    assert.equal(dup.lastConfirmed, OLD_DATE, "disagreeing near-duplicate twin: lastConfirmed must be untouched");
    assert.equal(archived.confirmations, 2, "archived twin: confirmations must be untouched");
    assert.equal(archived.lastConfirmed, OLD_DATE, "archived twin: lastConfirmed must be untouched");
  });

  it("T4 pendulum guard — a REAL new observation via awarenessUpdate that matches an existing insight still increments by exactly 1", async () => {
    resetStore();
    await core.initAwareness("idempotence tester");

    const TITLE = "Prefer streaming parser for giant ledgers";
    const state = core.readAwarenessState();
    state.topInsights = [topInsight({ title: TITLE, confirmations: 3, lastConfirmed: OLD_DATE })];
    await core.writeAwarenessState(state);

    const before = core.readAwarenessState().topInsights.find((i) => i.title === TITLE);
    assert.equal(before.confirmations, 3);

    const result = await core.awarenessUpdate({
      insights: [
        {
          title: "Streaming parsers handle giant ledgers without loading everything into memory",
          evidence: "Observed again this session: a multi-GB ledger file crashed the eager parser; the streaming one did not.",
          applies_when: ["ledger", "parser"],
          source: "session_end 2026-10-19",
        },
      ],
    });
    assert.equal(result.insights_processed[0].action, "merged", "a real new observation on the same topic must MERGE, not add a duplicate");

    const after = core.readAwarenessState().topInsights.find((i) => i.title === TITLE);
    assert.equal(after.confirmations, 4, "a genuine new observation must still increment by exactly 1 — the fix must not make ANY confirmation path inert");
  });

  it("T5 dream night — a candidate reaching 'promote' rises by exactly 1 that night (direct addInsight path + promotion pass must not double count)", async () => {
    resetStore();
    await core.initAwareness("idempotence tester");

    // A: genuinely new to BOTH awareness and insights-index. The index is
    // saturated (at its cap, all confirmed_count >= 2, none evictable) and
    // A matches none of them — addIndexedInsight returns null on A's FIRST
    // key, so dream-admission takes the capBlocked DIRECT addInsight branch
    // (~L408) for A.
    //
    // B: a DIFFERENTLY-WORDED near-duplicate of A. B already has its OWN
    // index entry (confirmed_count=2, pre-existing) that is NOT a match for
    // A or for any padding entry under the index's own containment matcher
    // (findSimilarInsight) — so B crosses the threshold the ORDINARY way
    // (one new observation bumps its EXISTING index entry 2→3), never
    // touching the capBlocked branch.
    //
    // A and B are engineered (padded with disjoint nonsense tokens) so
    // that:
    //   - findSimilarInsight(A, [...,B]) does NOT match (different index
    //     entries — B's own accumulation is independent of A's capBlocked
    //     write);
    //   - addInsight's OWN top-insights matcher DOES merge A and B (strong
    //     tier, evidence-independent — confirmed empirically);
    //   - titlePresentInAwareness MISSES the pair (the same disagreement
    //     class as T1(b), just exercised through dream-admission instead of
    //     promoteConfirmedInsights directly).
    // Pre-fix: A lands via the direct write (confirmations=1), then the
    // promotion pass (buggy matcher) ALSO merges B into A — confirmations=2
    // for ONE genuinely-new topic in ONE night. Post-fix: the promotion pass
    // recognizes A as B's twin via the SAME matcher addInsight used for the
    // direct write, skips, and confirmations stays at 1.
    const A_TITLE =
      "Multi-agent review catches issues no single pass can find xenops quokka aardvark zeppelin obsidian";
    const B_TITLE =
      "A multi-agent reviewer pipeline finds issues a single review pass misses tundra mahogany kilowatt nimbus satchel";

    const indexMatch = core.findSimilarInsight(A_TITLE, [
      { id: "x", title: B_TITLE, source: "t", applies_when: [], severity: "minor", confirmed_count: 2, last_confirmed: "x" },
    ]);
    assert.equal(indexMatch, null, "PROOF: A and B must NOT match under the index's own containment matcher");

    const padding = Array.from({ length: core.INSIGHTS_INDEX_CAP - 1 }, (_, i) =>
      indexEntry({ title: `Synthetic unrelated deployment pipeline pattern number ${i}`, confirmed_count: 2, applies_when: ["deployment"] }),
    );
    const bEntry = indexEntry({ title: B_TITLE, confirmed_count: 2, applies_when: ["review"] });
    core.writeInsightsIndex({ version: "1.0.0", updated: new Date().toISOString(), insights: [...padding, bEntry] });
    assert.equal(core.readInsightsIndex().insights.length, core.INSIGHTS_INDEX_CAP, "fixture must saturate the index for capBlocked");

    const runDate = new Date("2026-10-19T02:00:00.000Z");
    const d = (n) => new Date(runDate.getTime() - n * 86_400_000).toISOString().slice(0, 10);

    const candidates = [
      {
        title: A_TITLE,
        observations: [
          { date: d(0), project: "projA" },
          { date: d(1), project: "projA" },
          { date: d(2), project: "projA" },
        ],
        applies_when: ["review"],
        evidence: "Observed in three separate sessions this week.",
      },
      {
        title: B_TITLE,
        observations: [{ date: d(0), project: "projB" }],
        applies_when: ["review"],
      },
    ];

    const report = await core.runDreamAdmission(candidates, { runDate, threshold: 3 });
    assert.deepEqual(report.errors, []);
    assert.equal(core.readInsightsIndex().insights.length, core.INSIGHTS_INDEX_CAP, "A must never have entered the index (capBlocked all the way)");

    const landed = core.readAwarenessState().topInsights.filter((i) => i.title === A_TITLE || i.title === B_TITLE);
    assert.equal(landed.length, 1, "exactly ONE awareness entry must exist for this topic, not two");
    assert.equal(landed[0].confirmations, 1, "that insight's confirmations must rise by exactly 1 this dream night");
  });

  // ── Code-review followup (2026-10-19): the FIRST version of
  // isRepresentedInAwareness over-corrected and could silently, permanently
  // DROP a genuinely distinct insight — the mirror-image of the bug this
  // file exists to pin. Two independent, reproduced ways that happened:
  //   T6 — treating ANY moderate (0.5–0.6) keyword-ratio title match as
  //        "represented" regardless of evidence (addInsight itself only
  //        merges a moderate match when evidence ALSO overlaps >0.3).
  //   T7 — applying the CJK word-overlap safety net unconditionally to
  //        every title, not just non-ASCII ones, so two unrelated ASCII
  //        titles sharing a long common tail phrase false-matched.
  // Both are fixed: isRepresentedInAwareness now takes the real evidence
  // the candidate would be promoted with and replicates addInsight's own
  // moderate-tier evidence tie-break exactly (via the shared
  // evidenceOverlapAboveThreshold helper), and the CJK fallback only runs
  // when the checked title actually contains non-ASCII characters.

  it("T6 moderate-tier evidence divergence — a distinct insight with moderate title overlap but unrelated evidence is promoted, not silently dropped", async () => {
    resetStore();
    await core.initAwareness("idempotence tester");

    const TOP_TITLE = "User enables dark mode frequently";
    const NEW_TITLE = "User enables dark theme instantly";

    // Real top insight with REAL, unrelated-to-promotion evidence (the
    // topInsight() helper's auto-generated evidence text never overlaps
    // promotion's "Auto-promoted from insights-index…" synthetic text).
    await core.writeAwarenessState({
      identity: "x",
      topInsights: [topInsight({ title: TOP_TITLE, confirmations: 5 })],
      compoundInsights: [],
      trajectory: "",
      blindSpots: [],
      lastUpdated: OLD_DATE,
    });

    core.writeInsightsIndex({
      version: "1.0.0",
      updated: new Date().toISOString(),
      insights: [indexEntry({ title: NEW_TITLE, confirmed_count: 3 })],
    });

    const result = await core.promoteConfirmedInsights(3);
    assert.ok(
      result.promoted.includes(NEW_TITLE),
      `a moderate title-overlap candidate with unrelated evidence must be promoted as new, not skipped — got promoted=${JSON.stringify(result.promoted)} skipped=${JSON.stringify(result.skipped)}`,
    );
    const after = core.readAwarenessState();
    assert.equal(after.topInsights.length, 2, "both the original and the new insight must exist as SEPARATE entries");
    const original = after.topInsights.find((i) => i.title === TOP_TITLE);
    assert.equal(original.confirmations, 5, "the original top insight must be untouched — no false merge");
  });

  it("T7 CJK-safety-net scoping — two unrelated ASCII titles sharing a long common tail phrase are NOT treated as the same insight", async () => {
    resetStore();
    await core.initAwareness("idempotence tester");

    const A_TITLE = "Falcon umbrella sparrow kettle lighthouse reviewed quarterly expense reports thoroughly before approval meetings";
    const B_TITLE = "Walrus jellyfish octopus bicycle telescope reviewed quarterly expense reports thoroughly before approval meetings";

    await core.writeAwarenessState({
      identity: "x",
      topInsights: [topInsight({ title: A_TITLE, confirmations: 4 })],
      compoundInsights: [],
      trajectory: "",
      blindSpots: [],
      lastUpdated: OLD_DATE,
    });

    core.writeInsightsIndex({
      version: "1.0.0",
      updated: new Date().toISOString(),
      insights: [indexEntry({ title: B_TITLE, confirmed_count: 3 })],
    });

    const result = await core.promoteConfirmedInsights(3);
    assert.ok(
      result.promoted.includes(B_TITLE),
      `two ASCII titles sharing only generic tail vocabulary must NOT be treated as represented — got promoted=${JSON.stringify(result.promoted)} skipped=${JSON.stringify(result.skipped)}`,
    );
    const after = core.readAwarenessState();
    assert.equal(after.topInsights.length, 2, "both titles must land as separate entries");
    const original = after.topInsights.find((i) => i.title === A_TITLE);
    assert.equal(original.confirmations, 4, "the original top insight must be untouched");
  });

  it("error paths — a corrupt awareness-archive.json and an empty insights-index never throw, and a genuinely new insight still promotes", async () => {
    resetStore();
    await core.initAwareness("idempotence tester");

    // Empty index (no file at all yet) — readInsightsIndex() returns insights: [].
    const emptyRun = await core.promoteConfirmedInsights(3);
    assert.deepEqual(emptyRun, { promoted: [], skipped: [] }, "an empty/missing insights-index.json must not throw and must promote nothing");

    // Now seed a real index entry, but corrupt the archive file promotion now
    // reads UNCONDITIONALLY on every run (not just when saturated).
    const TITLE = "Chunking large log uploads avoids request-body size limits";
    core.writeInsightsIndex({
      version: "1.0.0",
      updated: new Date().toISOString(),
      insights: [indexEntry({ title: TITLE, confirmed_count: 3 })],
    });
    fs.writeFileSync(path.join(TEST_ROOT, "awareness-archive.json"), "{ this is not valid JSON", "utf-8");

    const result = await core.promoteConfirmedInsights(3);
    assert.deepEqual(result.promoted, [TITLE], "a corrupt archive must not block a genuinely new promotion (readAwarenessArchive fails closed to [])");
    assert.ok(core.readAwarenessState().topInsights.some((i) => i.title === TITLE));
  });
});
