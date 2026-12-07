/**
 * promoteConfirmedInsights — archived-twin handling.
 *
 * History: fix12 (2026-09-12) added a "saturation churn guard" here — against
 * a SATURATED awareness (top-insights cap reached, every slot outranking the
 * candidate) each promotion run resurrected the candidate from the archive
 * (+1 confirmations), pushed it, and immediately demoted it back —
 * promote→demote→resurrect churn on EVERY session_end / `ar awareness
 * rollup`, with an artificial confirmations escalator on the archived entry
 * (no real confirmation behind the +1s). That guard only patched the
 * SATURATED half of the problem: a non-saturated awareness still let
 * promotion resurrect-and-grow an archived twin from nothing but stale index
 * data — the same class of unearned confirmation, just a different shape,
 * and the thing being compared (two independently-drifting "is this already
 * represented?" matchers) was the actual root cause.
 *
 * fix-promotion-idempotence (2026-10-19) REPLACES the whole guard with one
 * unconditional rule, pinned below: an archived twin (found by
 * `isRepresentedInAwareness` — the SAME matcher addInsight itself uses) is
 * ALWAYS "already represented" and is ALWAYS skipped by promotion, full
 * stop — independent of saturation, independent of how far the index's
 * confirmed_count has grown past the archived count. Resurrection of an
 * archived insight back into top insights is no longer something promotion
 * ever does; it still happens, correctly, the moment a REAL new observation
 * reaches awareness through the online path (session_end → awarenessUpdate
 * → addInsight), which is untouched by this fix (see
 * insight-promotion-idempotence.test.mjs T4).
 *
 * Tests 2-4 below were REWRITTEN (not silently edited) for this: they
 * asserted the fix12 guard's resurrect-and-grow / resurrect-and-stay
 * behavior, which this fix deliberately removes (the reasoning is in
 * each test's comment below).
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

const TEST_ROOT = path.join(os.tmpdir(), "ar-promotion-churn-" + Date.now());

let core;

function seedIndexCandidate(confirmedCount) {
  core.writeInsightsIndex({
    version: "1.0.0",
    updated: new Date().toISOString(),
    insights: [{
      id: "cand-1",
      title: "Prefer streaming parser for giant ledgers",
      source: "test",
      applies_when: ["ledger", "parser"],
      severity: "important",
      confirmed_count: confirmedCount,
      last_confirmed: new Date().toISOString(),
    }],
  });
}

function archivedCandidate() {
  return core.readAwarenessArchive().find((a) => /streaming parser/i.test(a.title));
}

describe("promoteConfirmedInsights — saturation churn guard", () => {
  before(async () => {
    process.env.AGENT_RECALL_ROOT = TEST_ROOT;
    core = await import("../dist/index.js");
    await core.initAwareness("churn tester");

    // Saturate awareness at the cap with high-confirmation insights that the
    // candidate can never displace.
    const topics = [
      "GraphQL federation gateway", "Rust borrow checker lifetimes",
      "Postgres logical replication", "Kubernetes admission webhooks",
      "Terraform state locking", "Redis cluster resharding",
      "Kafka exactly-once semantics", "WebAssembly component model",
      "OAuth token rotation", "CDN edge invalidation",
      "SQLite WAL checkpointing", "gRPC deadline propagation",
      "Elasticsearch shard sizing", "Vault dynamic secrets",
      "Istio sidecar injection", "Prometheus remote write",
      "Airflow dag backfills", "Spark shuffle partitions",
      "Nginx upstream retries", "Consul service mesh",
    ];
    for (const title of topics) {
      await core.addInsight({
        title,
        evidence: `Evidence for ${title}`,
        appliesWhen: [title.split(" ")[0].toLowerCase()],
        source: "test",
      });
    }
    const state = core.readAwarenessState();
    assert.equal(state.topInsights.length, core.AWARENESS_TOP_INSIGHTS_CAP, "fixture must saturate the cap");
    for (const i of state.topInsights) i.confirmations = 50;
    await core.writeAwarenessState(state);
  });

  after(() => {
    delete process.env.AGENT_RECALL_ROOT;
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it("skips a saturated-doomed candidate whose archive twin already carries its confirmations (no churn, no +1 inflation)", async () => {
    seedIndexCandidate(3);
    await core.writeAwarenessArchive([{
      id: "insight-archived-cand",
      title: "Prefer streaming parser for giant ledgers",
      evidence: "archived evidence",
      confirmations: 3,
      lastConfirmed: "2026-09-01T00:00:00.000Z",
      appliesWhen: ["ledger", "parser"],
      source: "test",
    }]);
    const archiveBefore = JSON.stringify(core.readAwarenessArchive());

    const result = await core.promoteConfirmedInsights(3);

    assert.ok(result.skipped.includes("Prefer streaming parser for giant ledgers"), "candidate must be skipped");
    assert.ok(!result.promoted.includes("Prefer streaming parser for giant ledgers"));
    assert.equal(
      JSON.stringify(core.readAwarenessArchive()),
      archiveBefore,
      "archive must be byte-identical — no resurrect/demote round-trip, no artificial +1"
    );
    // Run again: steady state, still quiet.
    const again = await core.promoteConfirmedInsights(3);
    assert.ok(again.skipped.includes("Prefer streaming parser for giant ledgers"));
    assert.equal(JSON.stringify(core.readAwarenessArchive()), archiveBefore);
  });

  // REWRITTEN for fix-promotion-idempotence (2026-10-19) — was "re-attempts
  // when confirmed_count grows past the archived count, and the churn is
  // BOUNDED": that title asserted the fix12 guard's resurrect-then-redemote
  // behavior (archived.confirmations climbing 3→4→5 across three runs with
  // the SAME index fixture — a mutation purely synthesized FROM promotion,
  // not from a real new observation). Under the new ADD-ONLY rule, an
  // archived twin is unconditionally "already represented" — confirmed_count
  // growing past the archived count is no longer a reason to attempt
  // anything. The reason this had to be an assertion rewrite, not silent
  // editing: the OLD assertions (`arch.confirmations === 4`, then `5`) would
  // now read as the bug this fix removes, not a guard worth re-pinning.
  it("an archived twin is skipped unconditionally — growing confirmed_count never triggers a resurrect attempt", async () => {
    seedIndexCandidate(5); // archived twin sits at 3; 5 > 3 used to "prove new information" — no longer consulted at all.
    const archiveBefore = JSON.stringify(core.readAwarenessArchive());

    for (let attempt = 1; attempt <= 3; attempt++) {
      const result = await core.promoteConfirmedInsights(3);
      assert.ok(result.skipped.includes("Prefer streaming parser for giant ledgers"), `attempt ${attempt}: candidate must be skipped`);
      assert.ok(!result.promoted.includes("Prefer streaming parser for giant ledgers"));
      assert.equal(
        JSON.stringify(core.readAwarenessArchive()),
        archiveBefore,
        `attempt ${attempt}: archive must stay byte-identical — no resurrect, no +1, regardless of the index/archive count gap`,
      );
    }
  });

  // REWRITTEN for fix-promotion-idempotence (2026-10-19) — was "never guards
  // a non-saturated awareness — archived candidates resurrect and stay":
  // under the fix12 guard, saturation was the ONLY thing standing between an
  // archived twin and a promotion-driven resurrection, so freeing a slot let
  // it back in. Under the new rule there is no saturation branch left to
  // bypass: archive representation skips unconditionally, saturated or not.
  it("a non-saturated awareness does not change the rule — an archived twin still never resurrects via promotion", async () => {
    // Free a slot: drop one insight from the top list.
    const state = core.readAwarenessState();
    state.topInsights = state.topInsights.filter((i) => !/Consul service mesh/.test(i.title));
    await core.writeAwarenessState(state);
    assert.ok(state.topInsights.length < core.AWARENESS_TOP_INSIGHTS_CAP, "fixture must be non-saturated for this case");

    seedIndexCandidate(6); // any value >= threshold; must not matter.
    const archiveBefore = JSON.stringify(core.readAwarenessArchive());

    const result = await core.promoteConfirmedInsights(3);
    assert.ok(result.skipped.includes("Prefer streaming parser for giant ledgers"), "candidate must still be skipped — room in topInsights changes nothing");
    assert.ok(!result.promoted.includes("Prefer streaming parser for giant ledgers"));
    const after = core.readAwarenessState();
    assert.ok(
      !after.topInsights.some((i) => /streaming parser/i.test(i.title)),
      "candidate must NOT appear in topInsights — promotion never resurrects",
    );
    assert.equal(JSON.stringify(core.readAwarenessArchive()), archiveBefore, "archive must be untouched");
  });

  // REWRITTEN for fix-promotion-idempotence (2026-10-19) — was "REVIEWER
  // CASE: an inflated archived twin must NOT block an organic promotion that
  // can displace a weak slot": that case existed to prove the fix12 guard's
  // cap-comparison math didn't wrongly block a resurrection that could have
  // survived. There is no cap-comparison math left: an archived twin is
  // ALWAYS skipped by promotion now, so an "inflated" archived count can no
  // longer block anything it wasn't already blocking, and it can no longer
  // let anything through either. This re-purposes the same fixture (weak
  // displaceable slot + inflated archived twin + low index count) to pin
  // that invariant directly instead of the now-removed resurrect-and-stay
  // behavior.
  it("an inflated archived twin is still skipped unconditionally — there is no cap-comparison math left to exploit", async () => {
    const title = "Prefer columnar storage for archival scans";

    const state = core.readAwarenessState();
    assert.equal(state.topInsights.length, core.AWARENESS_TOP_INSIGHTS_CAP - 1, "prior test left a free slot");
    await core.writeAwarenessState(state);

    await core.writeAwarenessArchive([{
      id: "insight-archived-columnar",
      title,
      evidence: "archived evidence",
      confirmations: 50,
      lastConfirmed: "2026-09-01T00:00:00.000Z",
      appliesWhen: ["columnar", "storage"],
      source: "test",
    }]);

    core.writeInsightsIndex({
      version: "1.0.0",
      updated: new Date().toISOString(),
      insights: [{
        id: "cand-columnar",
        title,
        source: "test",
        applies_when: ["columnar", "storage"],
        severity: "important",
        confirmed_count: 5,
        last_confirmed: new Date().toISOString(),
      }],
    });
    const archiveBefore = JSON.stringify(core.readAwarenessArchive());

    const result = await core.promoteConfirmedInsights(3);

    assert.ok(result.skipped.includes(title), "archived representation skips regardless of how inflated the count is or how much room exists");
    assert.ok(!result.promoted.includes(title));
    const after = core.readAwarenessState();
    assert.ok(!after.topInsights.some((i) => i.title === title), "candidate must not land in topInsights");
    assert.equal(JSON.stringify(core.readAwarenessArchive()), archiveBefore, "archive must be untouched — confirmations stay at 50, not 51");
  });
});
