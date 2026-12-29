import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { useTempCore } from "./helpers/temp-core.mjs";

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
        rule: "Always prefer mechanical checks over prose rules for invariants",
        why: "Models drift on prose rules across long sessions while compiler checks never forget",
        tradeoff: "prefer compiler/test checks over markdown reminders when enforcing invariants",
        applies_when: ["verification", "invariants"],
      },
    });
    assert.equal(res.correction_gate_rejected, undefined);

    const active = t.core.readActiveCorrections(slug);
    const prin = active.find((r) => r.kind === "principle");
    assert.ok(prin, "principle should be stored as kind: 'principle'");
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
    assert.ok(rendered.includes("Always prefer mechanical checks over prose rules for invariants"));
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
