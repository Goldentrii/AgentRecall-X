import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { useTempCore } from "./helpers/temp-core.mjs";
import { collectCorrectionClusterSignals } from "../dist/tools-logic/habit-induction.js";
import * as fs from "node:fs";
import * as path from "node:path";

const t = useTempCore("ar-principles-goals-");
const NOW = new Date("2026-12-30T10:00:00.000Z");

describe("design principles (kind: 'principle') and tradeoff", () => {
  it("records, exports with tradeoff, and renders under its own section without double-rendering", async () => {
    const slug = "prin-proj";
    // Baseline: zero principles → principles field absent, header absent
    const emptyStart = await t.core.sessionStart({ project: slug });
    assert.equal(emptyStart.principles, undefined);
    const emptyText = t.core.renderSessionStart(emptyStart, { abTag: false });
    assert.ok(!emptyText.includes(t.core.PRINCIPLES_HEADER));

    // Record a regular correction and a design principle via check()
    await t.core.check({
      goal: "Set repo guardrails",
      confidence: "high",
      project: slug,
      human_correction: {
        rule: "Never push without explicit owner approval",
        why: "Safety policy for releases",
        applies_when: ["git", "push"],
      },
    });
    const res = await t.core.check({
      goal: "Record tradeoff principle",
      confidence: "high",
      project: slug,
      human_correction: {
        kind: "principle",
        rule: "Prefer mechanical checks over prose rules for invariants",
        why: "Models drift on prose rules across long sessions while compiler checks never forget",
        tradeoff: "prefer compiler/test checks over markdown reminders when enforcing invariants",
        applies_when: ["verification", "invariants"],
      },
    });
    assert.equal(res.correction_gate_rejected, undefined);

    const active = t.core.readActiveCorrections(slug);
    const prin = active.find((r) => r.kind === "principle");
    assert.ok(prin, "principle should be stored as kind: 'principle'");
    assert.equal(prin.severity, "p1", "principles are always forced to p1");
    assert.equal(prin.tradeoff, "prefer compiler/test checks over markdown reminders when enforcing invariants");
    assert.equal(prin.authoritative, false, "principles are non-blocking decision guides by default");

    // Export preserves kind and tradeoff
    const exported = t.core.exportCorrections({ project: slug });
    const exportedPrin = exported.find((e) => e.id === prin.id);
    const exportedCorr = exported.find((e) => e.kind === "correction");
    assert.ok(exportedPrin);
    assert.equal(exportedPrin.kind, "principle");
    assert.equal(exportedPrin.tradeoff, prin.tradeoff);
    assert.equal("tradeoff" in exportedCorr, false, "tradeoff omitted on regular corrections");

    // sessionStart partitions principles out of corrections & advisory_rules
    const started = await t.core.sessionStart({ project: slug });
    assert.equal(started.principles?.length, 1);
    assert.equal(started.principles[0].id, prin.id);
    assert.ok(!started.corrections.some((c) => c.id === prin.id), "not in HARD RULES");
    assert.ok(!(started.advisory_rules ?? []).some((c) => c.id === prin.id), "not in advisory_rules");

    const rendered = t.core.renderSessionStart(started, { abTag: false });
    assert.ok(rendered.includes(t.core.PRINCIPLES_HEADER));
    assert.ok(rendered.includes("Prefer mechanical checks over prose rules for invariants"));
    assert.ok(rendered.includes("prefer compiler/test checks over markdown reminders"));
  });

  it("scrubs secrets in tradeoff on export (fail-closed) and on write", async () => {
    const slug = "prin-scrub";
    const fakeKey = "sk-" + "ant-api03-" + "A".repeat(48);
    await t.core.writeCorrection(slug, {
      id: "2026-12-30-scrub-prin",
      date: "2026-12-30",
      severity: "p1",
      kind: "principle",
      project: slug,
      rule: "Always redact credentials before exporting snapshots",
      context: "Always redact credentials before exporting snapshots",
      tradeoff: `prefer scrubbing over raw values like ${fakeKey}`,
      tags: ["security"],
    });
    const stored = t.core.readActiveCorrections(slug).find((r) => r.id === "2026-12-30-scrub-prin");
    assert.ok(stored);
    assert.ok(!stored.tradeoff.includes(fakeKey), "secret must be scrubbed on write");
    const exported = t.core.exportCorrections({ project: slug });
    assert.ok(!exported[0].tradeoff.includes(fakeKey), "secret must not appear in export");
  });
});

describe("StateCard success_metrics (/project-goals)", () => {
  it("merges, carries forward, round-trips, and formats success_metrics right below Goal", () => {
    const first = t.core.mergeStateCard({
      previous: null,
      session: "s1",
      now: NOW,
      state: {
        goal: "Ship reliable billing",
        success_metrics: ["p95 latency < 800ms", "zero reconciliation drift"],
        pointers: ["billing/invoice.ts"],
      },
    });
    assert.deepEqual(first.card.success_metrics, ["p95 latency < 800ms", "zero reconciliation drift"]);

    // Carry forward when omitted on next session_end
    const second = t.core.mergeStateCard({
      previous: first.card,
      session: "s2",
      now: NOW,
      state: { next: "Run load test" },
    });
    assert.deepEqual(second.card.success_metrics, ["p95 latency < 800ms", "zero reconciliation drift"]);

    // Serialize + parse round-trip
    const md = t.core.serializeStateCard(second.card);
    assert.ok(md.includes("## Success metrics\n- p95 latency < 800ms\n- zero reconciliation drift"));
    const parsed = t.core.parseStateCard(md, NOW);
    assert.ok(parsed);
    assert.deepEqual(parsed.success_metrics, ["p95 latency < 800ms", "zero reconciliation drift"]);

    // Format puts Success metrics immediately after Goal
    const lines = t.core.formatStateSection(parsed);
    const goalIdx = lines.findIndex((l) => l.startsWith("Goal: "));
    assert.equal(lines[goalIdx + 1], "Success metrics:");
    assert.equal(lines[goalIdx + 2], "  - p95 latency < 800ms");
    assert.equal(lines[goalIdx + 3], "  - zero reconciliation drift");
  });

  it("trims pointers/open_decisions/blockers before success_metrics when over STATE_CARD_FILE_CAP", () => {
    const longItem = (ch, n) => ch.repeat(n);
    const merged = t.core.mergeStateCard({
      previous: null,
      session: "s-cap",
      now: NOW,
      state: {
        goal: longItem("g", 280),
        success_metrics: ["keep-metric-1", "keep-metric-2"],
        open_decisions: Array.from({ length: 5 }, (_, i) => `${i}-${longItem("d", 155)}`),
        blockers: Array.from({ length: 5 }, (_, i) => `${i}-${longItem("b", 155)}`),
        pointers: Array.from({ length: 8 }, (_, i) => `${i}-${longItem("p", 195)}`),
        next: longItem("n", 280),
      },
      summary: longItem("s", 190),
    });
    assert.deepEqual(merged.card.success_metrics, ["keep-metric-1", "keep-metric-2"], "durable metrics survive trimming");
    assert.ok(
      merged.truncated.includes("pointers") || merged.truncated.includes("open_decisions") || merged.truncated.includes("blockers"),
    );
  });

  it("older state-card.md without Success metrics parses with empty array and renders unchanged", () => {
    const legacy = "---\nkind: state-card\nupdated: 2026-12-30T10:00:00.000Z\nsession: s0\n---\n## Goal\nShip\n## Next\nTest\n";
    const parsed = t.core.parseStateCard(legacy, NOW);
    assert.deepEqual(parsed.success_metrics, []);
    assert.deepEqual(t.core.formatStateSection(parsed), ["State (updated 2026-12-30)", "Goal: Ship", "Next: Test"]);
  });

  it("success_metrics alone counts as state card content", () => {
    const body = {
      updated: NOW.toISOString(),
      session: "s1",
      goal: "",
      success_metrics: ["error rate < 0.5%"],
      open_decisions: [],
      blockers: [],
      next: "",
      pointers: [],
      last_session: "",
    };
    assert.equal(t.core.stateCardHasContent(body), true);
  });
});

describe("P0 hardening & Phase 2 closed loop", () => {
  it("P0-1: proposalDigest binds rule_kind + tradeoff while preserving legacy 2-tuple", () => {
    const legacy = t.core.proposalDigest("Rule\n\nWhy: reason", ["a"]);
    const corr = t.core.proposalDigest("Rule\n\nWhy: reason", ["a"], "correction", undefined);
    assert.equal(corr, legacy, "legacy corrections stay byte-compatible");
    const p1 = t.core.proposalDigest("Rule\n\nWhy: reason", ["a"], "principle", "prefer A over B");
    const p2 = t.core.proposalDigest("Rule\n\nWhy: reason", ["a"], "principle", "prefer B over A");
    assert.notEqual(p1, legacy);
    assert.notEqual(p1, p2);
    // Tampering tradeoff fails readStagedProposal
    const row = {
      id: `2026-12-30--rule-${p1}`,
      ts: NOW.toISOString(),
      last_seen: NOW.toISOString(),
      seen_count: 1,
      project: "p",
      kind: "correction",
      rule_kind: "principle",
      tradeoff: "prefer B over A",
      channel: "check_structured_unconfirmed",
      rule: "Rule",
      context: "Rule\n\nWhy: reason",
      severity: "p1",
      applies_when: ["a"],
      digest: p1,
      reason: "test",
      provenance: { source: "s", mode: "told" },
    };
    assert.equal(t.core.readStagedProposal(row), null, "tampered tradeoff must be rejected");
    assert.ok(t.core.readStagedProposal({ ...row, tradeoff: "prefer A over B" }), "intact proposal passes");
  });

  it("P0-2: rejects hard-ban phrasing as principle and prevents principles from displacing blocking P0", async () => {
    const slug = "prin-block";
    const rejected = await t.core.check({
      goal: "Try filing a ban as a principle",
      confidence: "high",
      project: slug,
      human_correction: {
        kind: "principle",
        rule: "Never delete production tables without approval",
        why: "Safety ban",
        applies_when: ["db", "delete"],
      },
    });
    assert.match(rejected.correction_gate_rejected ?? "", /hard-ban/);

    // Seed 1 authoritative P0 correction + 6 higher-overlap non-authoritative principles
    await t.core.writeCorrection(slug, {
      id: "2026-12-30-auth-p0",
      date: "2026-12-30",
      severity: "p0",
      kind: "correction",
      authoritative: true,
      project: slug,
      rule: "Never deploy billing schema without rollback test",
      context: "Never deploy billing schema without rollback test",
      tags: ["deploy", "billing"],
    });
    for (let i = 0; i < 6; i++) {
      await t.core.writeCorrection(slug, {
        id: `2026-12-30-prin-${i}`,
        date: "2026-12-30",
        severity: "p1",
        kind: "principle",
        authoritative: false,
        project: slug,
        rule: `Prefer modular design variant ${i} for billing deploy schema migration rollback`,
        context: `Prefer modular design variant ${i} for billing deploy schema migration rollback`,
        tags: ["deploy", "billing", "schema", "migration", "rollback"],
      });
    }
    const ca = await t.core.checkAction({
      action_description: "deploy billing schema migration rollback",
      project: slug,
    });
    assert.equal(ca.verdict, "blocked", "authoritative P0 must never be displaced by principles");
    assert.equal(ca.matching_corrections[0].id, "2026-12-30-auth-p0");
    assert.match(ca.warning ?? "", /CONFLICT/);
  });

  it("Phase 2: habit-induction skips principles; ingest-craft routes principle_override without polluting recurrence_count; phantom-rules flags only adjudicated overrides across >=2 days", async () => {
    const slugA = "p2-alpha";
    const slugB = "p2-beta";
    const sharedRule = "Prefer reusing existing helpers before creating new abstractions";
    for (const s of [slugA, slugB]) {
      await t.core.writeCorrection(s, {
        id: "prin-shared",
        date: "2026-12-28",
        severity: "p1",
        kind: "principle",
        project: s,
        rule: sharedRule,
        context: sharedRule,
        tradeoff: "prefer reuse over bespoke helpers",
        tags: ["reuse"],
      });
    }
    const cluster = collectCorrectionClusterSignals();
    assert.ok(!cluster.some((c) => c.do.toLowerCase().includes("reusing existing helpers")), "principle must not become a habit");

    const outbox = path.join(t.root, "p2-outbox.jsonl");
    const lines = [
      // Self-report (untrusted) — must NOT trigger overridden_principle
      { schema: "craft-outbox/v1", event_id: "e1", ts: "2026-12-28T10:00:00Z", type: "principle_override", sop_id: "sop1", rule_id: "prin-shared", scope: "project", project: slugA, independent: true, verdict: "TENSION", reason: "latency budget" },
      { schema: "craft-outbox/v1", event_id: "e2", ts: "2026-12-29T10:00:00Z", type: "principle_override", sop_id: "sop2", rule_id: "prin-shared", scope: "project", project: slugA, independent: true, verdict: "VIOLATION", reason: "custom parser needed" },
    ];
    fs.writeFileSync(outbox, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf-8");

    // 1. Untrusted run → weak only, NOT flagged
    await t.core.ingestCraftOutbox(outbox, { trustIndependentVerifier: false });
    const recWeak = t.core.readActiveCorrections(slugA).find((r) => r.id === "prin-shared");
    assert.equal(recWeak.recurrence_count ?? 0, 0, "principle override must never bump recurrence_count");
    assert.equal(recWeak.overridden_count ?? 0, 0, "weak override must not bump adjudicated overridden_count");
    assert.ok(!t.core.diagnosePhantomRules().phantoms.some((p) => p.id === "prin-shared" && p.kind === "overridden_principle"));

    // 2. Trusted re-run → adjudicated across 2 distinct days → flagged as overridden_principle, still 0 recurrence_count
    await t.core.ingestCraftOutbox(outbox, { trustIndependentVerifier: true });
    const recAdj = t.core.readActiveCorrections(slugA).find((r) => r.id === "prin-shared");
    assert.equal(recAdj.recurrence_count ?? 0, 0, "must still leave recurrence_count at 0");
    assert.equal(recAdj.overridden_count, 2);
    const diag = t.core.diagnosePhantomRules();
    assert.ok(diag.phantoms.some((p) => p.id === "prin-shared" && p.kind === "overridden_principle"));
  });
});
