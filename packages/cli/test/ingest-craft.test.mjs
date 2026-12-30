/**
 * v3.6.1 craft synergy — `ar corrections ingest-craft <outbox> [--json]` end to end.
 *
 * Seeds active rules by writing correction JSON files straight into a temp
 * root (the simplest fixture an external integration test — e.g. agent-craft's —
 * can reproduce), runs the BUILT CLI twice, and checks the JSON summary, the
 * ledgers and the idempotency file. Never touches ~/.agent-recall.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { runCli, tmpDir, cleanupTmp } from "./helpers/run-cli.mjs";

after(cleanupTmp);

function seedRule(root, rel, rec) {
  const dir = path.join(root, ...rel);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${rec.id}.json`), JSON.stringify(rec), "utf-8");
}

function outboxLine(obj) {
  return JSON.stringify({ schema: "craft-outbox/v1", ts: "2026-11-20T10:00:00Z", ...obj });
}

function countLines(p) {
  try { return fs.readFileSync(p, "utf-8").split("\n").filter((l) => l.trim()).length; } catch { return 0; }
}

describe("ar corrections ingest-craft (v3.6.1)", () => {
  it("ingests an outbox, prints a JSON summary, and a re-run is all duplicates", async () => {
    const root = tmpDir("ar-ingest-craft-");
    seedRule(root, ["projects", "alpha", "corrections"], {
      id: "2026-11-01-no-push", date: "2026-11-01", severity: "p0", project: "alpha",
      rule: "Never git push without asking the owner.", context: "Never git push without asking the owner.",
      tags: ["git"], active: true, kind: "correction",
    });
    seedRule(root, ["user", "corrections"], {
      id: "2026-11-01-use-pnpm", date: "2026-11-01", severity: "p0", project: "_user",
      rule: "Use pnpm instead of npm in every workspace.", context: "Use pnpm instead of npm in every workspace.",
      tags: ["pnpm"], active: true, kind: "correction", scope: "user",
    });
    const outbox = path.join(root, "outbox", "craft-outbox.jsonl");
    fs.mkdirSync(path.dirname(outbox), { recursive: true });
    fs.writeFileSync(outbox, [
      outboxLine({ event_id: "e1", type: "delivered", sop_id: "sop-1", rule_id: "2026-11-01-no-push", scope: "project", project: "alpha" }),
      outboxLine({ event_id: "e2", type: "delivered", sop_id: "sop-1", rule_id: "2026-11-01-use-pnpm", scope: "user" }),
      outboxLine({ event_id: "e3", type: "violated", sop_id: "sop-1", rule_id: "2026-11-01-no-push", scope: "project", project: "alpha", independent: true }),
      outboxLine({ event_id: "e4", type: "violated", sop_id: "sop-1", rule_id: "2026-11-01-use-pnpm", scope: "user", independent: "true" }),
      outboxLine({ event_id: "e5", type: "premise_error", sop_id: "sop-1", scope: "project", project: "alpha", lesson: "Always confirm the deploy target environment before running the release script." }),
      outboxLine({ event_id: "e6", type: "delivered", sop_id: "sop-1", rule_id: "2026-01-01-missing", scope: "project", project: "alpha" }),
      "garbage line",
    ].join("\n") + "\n", "utf-8");
    const before = fs.readFileSync(outbox);

    const r1 = await runCli(root, ["corrections", "ingest-craft", outbox, "--json"]);
    assert.equal(r1.code, 0, r1.stderr);
    const s1 = JSON.parse(r1.stdout);
    assert.equal(s1.schema, "craft-ingest-summary/v1");
    assert.equal(s1.delivered, 2);
    // Wave 4 trust gate: no --trust-independent-verifier → e3 (independent:true) is a self-report.
    assert.equal(s1.violated_weak, 2);
    assert.equal(s1.violated_adjudicated, 0);
    assert.equal(s1.independent_downgraded, 1);
    assert.equal(s1.trust_independent_verifier, false);
    assert.equal(s1.pending_proposals, 1);
    assert.equal(s1.duplicates, 0);
    assert.equal(s1.invalid, 1);
    assert.equal(s1.unknown_rule, 1);
    assert.equal(s1.failed, 0);
    const consumed = path.join(root, "craft-ingest", "consumed.jsonl");
    assert.equal(path.resolve(s1.consumed_path), path.resolve(consumed));
    assert.equal(countLines(consumed), 5);

    const alphaLedger = path.join(root, "projects", "alpha", "corrections", "_outcomes.jsonl");
    const userLedger = path.join(root, "user", "corrections", "_outcomes.jsonl");
    const alphaEvidence = fs.readFileSync(alphaLedger, "utf-8").trim().split("\n").map((l) => JSON.parse(l).evidence).sort();
    assert.deepEqual(alphaEvidence, ["craft-dispatch:sop-1", "craft-self-report:sop-1"]);
    const userEvidence = fs.readFileSync(userLedger, "utf-8").trim().split("\n").map((l) => JSON.parse(l).evidence).sort();
    assert.deepEqual(userEvidence, ["craft-dispatch:sop-1", "craft-self-report:sop-1"]);
    const pendingDir = path.join(root, "projects", "alpha", "corrections", "_pending");
    assert.equal(fs.readdirSync(pendingDir).filter((f) => f.endsWith(".json") && !f.startsWith("_")).length, 1);
    // active ledger still holds exactly the one seeded rule
    assert.deepEqual(
      fs.readdirSync(path.join(root, "projects", "alpha", "corrections")).filter((f) => f.endsWith(".json") && !f.startsWith("_")),
      ["2026-11-01-no-push.json"],
    );

    const n = [countLines(alphaLedger), countLines(userLedger)];
    const r2 = await runCli(root, ["corrections", "ingest-craft", outbox, "--json"]);
    assert.equal(r2.code, 0, r2.stderr);
    const s2 = JSON.parse(r2.stdout);
    assert.equal(s2.duplicates, 5);
    assert.equal(s2.delivered + s2.violated_weak + s2.violated_adjudicated + s2.pending_proposals, 0);
    assert.deepEqual([countLines(alphaLedger), countLines(userLedger)], n);
    assert.ok(fs.readFileSync(outbox).equals(before), "outbox is read-only");

    // Human-readable mode
    const r3 = await runCli(root, ["corrections", "ingest-craft", outbox]);
    assert.equal(r3.code, 0, r3.stderr);
    assert.match(r3.stdout, /duplicates: 5/);
  });

  it("missing path → usage + exit 1; unknown subcommand usage lists ingest-craft", async () => {
    const root = tmpDir("ar-ingest-craft-usage-");
    const r = await runCli(root, ["corrections", "ingest-craft"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Usage: ar corrections ingest-craft <outbox-path> \[--json\]/);
    assert.match(r.stderr, /Usage: ar corrections ingest-craft <outbox-path> \[--json\] \[--trust-independent-verifier\]/);
    const u = await runCli(root, ["corrections", "no-such-sub"]);
    assert.equal(u.code, 1);
    assert.match(u.stderr, /ar corrections ingest-craft <outbox-path> \[--json\]/);
    assert.match(u.stderr, /ar corrections ingest-craft <outbox-path> \[--json\] \[--trust-independent-verifier\]/);
    // flag alone (no positional) is still "missing path", never taken as the path
    const flagOnly = await runCli(root, ["corrections", "ingest-craft", "--trust-independent-verifier"]);
    assert.equal(flagOnly.code, 1);
    assert.match(flagOnly.stderr, /Usage: ar corrections ingest-craft/);
    const missing = await runCli(root, ["corrections", "ingest-craft", path.join(root, "nope.jsonl"), "--json"]);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /outbox not found/);
  });
});

// ---------------------------------------------------------------------------
// Wave 4 — trust gate (CLI flag is the ONLY trust source) + hook-end auto-consumption
// ---------------------------------------------------------------------------
const ALPHA_RULE = {
  id: "2026-11-01-no-push", date: "2026-11-01", severity: "p0", project: "alpha",
  rule: "Never git push without asking the owner.", context: "Never git push without asking the owner.",
  tags: ["git"], active: true, kind: "correction",
};
const ALPHA_DIR = ["projects", "alpha", "corrections"];

function seedAlpha(root) {
  seedRule(root, ALPHA_DIR, { ...ALPHA_RULE });
}

function alphaLedger(root) {
  return path.join(root, ...ALPHA_DIR, "_outcomes.jsonl");
}

function ledgerEvidence(p) {
  try {
    return fs.readFileSync(p, "utf-8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l).evidence ?? "").sort();
  } catch {
    return [];
  }
}

function craftEvidence(root) {
  return ledgerEvidence(alphaLedger(root)).filter((e) => e.startsWith("craft-"));
}

function writeIndepOutbox(dir, sop = "sop-t") {
  const outbox = path.join(dir, "craft-outbox.jsonl");
  fs.writeFileSync(outbox, outboxLine({
    event_id: "t1", type: "violated", sop_id: sop, rule_id: ALPHA_RULE.id, scope: "project", project: "alpha", independent: true,
  }) + "\n", "utf-8");
  return outbox;
}

describe("ar corrections ingest-craft — Wave 4 trust gate", () => {
  it("without the flag independent:true lands as craft-self-report; JSON carries independent_downgraded + trust_independent_verifier", async () => {
    const root = tmpDir("ar-ic-trust-off-");
    seedAlpha(root);
    const outbox = writeIndepOutbox(tmpDir("ar-ic-trust-off-box-"));
    const r = await runCli(root, ["corrections", "ingest-craft", outbox, "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const s = JSON.parse(r.stdout);
    assert.equal(s.trust_independent_verifier, false);
    assert.equal(s.independent_downgraded, 1);
    assert.equal(s.violated_weak, 1);
    assert.equal(s.violated_adjudicated, 0);
    assert.deepEqual(craftEvidence(root), ["craft-self-report:sop-t"]);
    assert.ok(!ledgerEvidence(alphaLedger(root)).some((e) => e.startsWith("craft-independent-verifier:")));
  });

  it("with --trust-independent-verifier the line lands as craft-independent-verifier", async () => {
    const root = tmpDir("ar-ic-trust-on-");
    seedAlpha(root);
    const outbox = writeIndepOutbox(tmpDir("ar-ic-trust-on-box-"));
    const r = await runCli(root, ["corrections", "ingest-craft", outbox, "--json", "--trust-independent-verifier"]);
    assert.equal(r.code, 0, r.stderr);
    const s = JSON.parse(r.stdout);
    assert.equal(s.trust_independent_verifier, true);
    assert.equal(s.independent_downgraded, 0);
    assert.equal(s.violated_adjudicated, 1);
    assert.deepEqual(craftEvidence(root), ["craft-independent-verifier:sop-t"]);
    // human-readable mode states the trust mode and the downgrade count
    const h = await runCli(root, ["corrections", "ingest-craft", outbox]);
    assert.equal(h.code, 0, h.stderr);
    assert.match(h.stdout, /trust mode: untrusted/);
    assert.match(h.stdout, /independent claims downgraded to self-report: 0/);
    assert.match(h.stdout, /duplicates: 1/);
  });

  it("the flag written BEFORE the path still resolves the path correctly", async () => {
    const root = tmpDir("ar-ic-trust-order-");
    seedAlpha(root);
    const outbox = writeIndepOutbox(tmpDir("ar-ic-trust-order-box-"));
    const r = await runCli(root, ["corrections", "ingest-craft", "--trust-independent-verifier", outbox, "--json"]);
    assert.equal(r.code, 0, r.stderr);
    const s = JSON.parse(r.stdout);
    assert.equal(path.resolve(s.outbox), path.resolve(outbox));
    assert.equal(s.trust_independent_verifier, true);
    assert.equal(s.violated_adjudicated, 1);
    assert.deepEqual(craftEvidence(root), ["craft-independent-verifier:sop-t"]);
  });

  it("AGENT_RECALL_TRUST_INDEPENDENT_VERIFIER=1 without the flag does NOT enable trust", async () => {
    const root = tmpDir("ar-ic-trust-env-");
    seedAlpha(root);
    const outbox = writeIndepOutbox(tmpDir("ar-ic-trust-env-box-"));
    const r = await runCli(root, ["corrections", "ingest-craft", outbox, "--json"], {
      env: { AGENT_RECALL_TRUST_INDEPENDENT_VERIFIER: "1", AGENT_CRAFT_TRUST_INDEPENDENT_VERIFIER: "1" },
    });
    assert.equal(r.code, 0, r.stderr);
    const s = JSON.parse(r.stdout);
    assert.equal(s.trust_independent_verifier, false);
    assert.equal(s.independent_downgraded, 1);
    assert.deepEqual(craftEvidence(root), ["craft-self-report:sop-t"]);
  });
});

describe("ar hook-end — Wave 4 agent-craft outbox auto-consumption", () => {
  // Deliberately dissimilar lessons so the pending pool never merges them.
  const PREMISES = {
    "sop-h1": "Always confirm the deploy target environment before running the release script.",
    "sop-a": "Verify database migrations on a staging snapshot first, then schedule production rollout.",
    "sop-b": "Pin third-party container image digests whenever writing Kubernetes manifests.",
  };

  function writeMixedOutbox(dir, sop = "sop-h1") {
    const outbox = path.join(dir, "ar-outbox.jsonl");
    fs.writeFileSync(outbox, [
      outboxLine({ event_id: `${sop}-d`, type: "delivered", sop_id: sop, rule_id: ALPHA_RULE.id, scope: "project", project: "alpha" }),
      outboxLine({ event_id: `${sop}-v`, type: "violated", sop_id: sop, rule_id: ALPHA_RULE.id, scope: "project", project: "alpha", independent: true }),
      outboxLine({ event_id: `${sop}-p`, type: "premise_error", sop_id: sop, scope: "project", project: "alpha", lesson: PREMISES[sop] }),
    ].join("\n") + "\n", "utf-8");
    return outbox;
  }

  function activeRuleFiles(root) {
    const dir = path.join(root, ...ALPHA_DIR);
    return fs.readdirSync(dir).filter((f) => f.endsWith(".json") && !f.startsWith("_")).sort();
  }

  function ruleText(root) {
    const rec = JSON.parse(fs.readFileSync(path.join(root, ...ALPHA_DIR, `${ALPHA_RULE.id}.json`), "utf-8"));
    return { rule: rec.rule, context: rec.context, active: rec.active };
  }

  function pendingCount(root) {
    const dir = path.join(root, ...ALPHA_DIR, "_pending");
    try { return fs.readdirSync(dir).filter((f) => f.endsWith(".json") && !f.startsWith("_")).length; } catch { return 0; }
  }

  const stdinFor = (sid) => JSON.stringify({ session_id: sid });

  it("consumes delivered / claimed-independent violated / premise_error in SAFE mode; exit code + stdout unchanged; outbox read-only", async () => {
    const root = tmpDir("ar-he-craft-");
    seedAlpha(root);
    const outbox = writeMixedOutbox(tmpDir("ar-he-craft-box-"));
    const bytes = fs.readFileSync(outbox);
    const filesBefore = activeRuleFiles(root);
    const textBefore = ruleText(root);

    const r = await runCli(root, ["hook-end"], { stdin: stdinFor("craft-sess-1"), env: { AGENT_CRAFT_AR_OUTBOX_PATH: outbox } });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(craftEvidence(root), ["craft-dispatch:sop-h1", "craft-self-report:sop-h1"]);
    assert.ok(!ledgerEvidence(alphaLedger(root)).some((e) => e.startsWith("craft-independent-verifier:")));
    assert.equal(pendingCount(root), 1);
    assert.deepEqual(activeRuleFiles(root), filesBefore);
    assert.deepEqual(ruleText(root), textBefore);
    assert.ok(fs.readFileSync(outbox).equals(bytes), "outbox is read-only");
    assert.match(r.stderr, /\[AgentRecall hook-end craft-ingest\] delivered=1 weak=1 pending=1 downgraded=1/);

    // Control run: identical store, no outbox configured → byte-identical stdout + same exit code.
    const control = tmpDir("ar-he-craft-ctl-");
    seedAlpha(control);
    const c = await runCli(control, ["hook-end"], { stdin: stdinFor("craft-sess-1") });
    assert.equal(c.code, r.code);
    assert.equal(c.stdout, r.stdout, "stdout must not change because of auto-consumption");
    assert.equal(craftEvidence(control).length, 0);
    assert.equal(fs.existsSync(path.join(control, "craft-ingest")), false);

    // A different session id re-runs ingest: every line is a duplicate, ledger unchanged.
    const n = ledgerEvidence(alphaLedger(root)).length;
    const r2 = await runCli(root, ["hook-end"], { stdin: stdinFor("craft-sess-2"), env: { AGENT_CRAFT_AR_OUTBOX_PATH: outbox } });
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(r2.stdout, r.stdout);
    assert.equal(ledgerEvidence(alphaLedger(root)).length, n);
    assert.equal(pendingCount(root), 1);
    assert.ok(fs.readFileSync(outbox).equals(bytes));
  });

  it("the same session id twice: the second hook-end exits early at the session lock (no auto-consumption); the next session picks the lines up", async () => {
    const root = tmpDir("ar-he-craft-lock-");
    seedAlpha(root);
    const boxA = writeMixedOutbox(tmpDir("ar-he-craft-lock-a-"), "sop-a");
    const boxB = writeMixedOutbox(tmpDir("ar-he-craft-lock-b-"), "sop-b");
    const bytesB = fs.readFileSync(boxB);

    const r1 = await runCli(root, ["hook-end"], { stdin: stdinFor("lock-sess"), env: { AGENT_CRAFT_AR_OUTBOX_PATH: boxA } });
    assert.equal(r1.code, 0, r1.stderr);
    assert.deepEqual(craftEvidence(root), ["craft-dispatch:sop-a", "craft-self-report:sop-a"]);

    // Same session id, NEW outbox lines: the per-session end lock exits before auto-consumption.
    const r2 = await runCli(root, ["hook-end"], { stdin: stdinFor("lock-sess"), env: { AGENT_CRAFT_AR_OUTBOX_PATH: boxB } });
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(r2.stdout, "");
    assert.doesNotMatch(r2.stderr, /craft-ingest/);
    assert.deepEqual(craftEvidence(root), ["craft-dispatch:sop-a", "craft-self-report:sop-a"], "lock short-circuit: sop-b not consumed");
    assert.equal(pendingCount(root), 1);

    // A later session consumes what the locked run skipped.
    const r3 = await runCli(root, ["hook-end"], { stdin: stdinFor("lock-sess-next"), env: { AGENT_CRAFT_AR_OUTBOX_PATH: boxB } });
    assert.equal(r3.code, 0, r3.stderr);
    assert.deepEqual(craftEvidence(root), [
      "craft-dispatch:sop-a", "craft-dispatch:sop-b", "craft-self-report:sop-a", "craft-self-report:sop-b",
    ]);
    assert.equal(pendingCount(root), 2);
    assert.ok(fs.readFileSync(boxB).equals(bytesB));
  });

  it("garbage outbox or an outbox path that is a directory → exit 0", async () => {
    const root = tmpDir("ar-he-craft-bad-");
    seedAlpha(root);
    const boxDir = tmpDir("ar-he-craft-bad-box-");
    const garbage = path.join(boxDir, "garbage.jsonl");
    fs.writeFileSync(garbage, "garbage\n{not json\n\u0000\u0001\n");
    const gBytes = fs.readFileSync(garbage);
    const g = await runCli(root, ["hook-end"], { stdin: stdinFor("bad-1"), env: { AGENT_CRAFT_AR_OUTBOX_PATH: garbage } });
    assert.equal(g.code, 0, g.stderr);
    assert.equal(craftEvidence(root).length, 0);
    assert.ok(fs.readFileSync(garbage).equals(gBytes));

    const d = await runCli(root, ["hook-end"], { stdin: stdinFor("bad-2"), env: { AGENT_CRAFT_AR_OUTBOX_PATH: boxDir } });
    assert.equal(d.code, 0, d.stderr);
    assert.equal(craftEvidence(root).length, 0);
  });

  it("a missing outbox creates no craft-ingest directory", async () => {
    const root = tmpDir("ar-he-craft-none-");
    seedAlpha(root);
    const missing = path.join(tmpDir("ar-he-craft-none-box-"), "nope", "ar-outbox.jsonl");
    const r = await runCli(root, ["hook-end"], { stdin: stdinFor("none-1"), env: { AGENT_CRAFT_AR_OUTBOX_PATH: missing } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(fs.existsSync(path.join(root, "craft-ingest")), false);
    assert.equal(fs.existsSync(missing), false);
  });

  it("AGENT_RECALL_CRAFT_AUTO_INGEST=0 → no craft evidence at all", async () => {
    const root = tmpDir("ar-he-craft-off-");
    seedAlpha(root);
    const outbox = writeMixedOutbox(tmpDir("ar-he-craft-off-box-"));
    const bytes = fs.readFileSync(outbox);
    const r = await runCli(root, ["hook-end"], {
      stdin: stdinFor("off-1"), env: { AGENT_CRAFT_AR_OUTBOX_PATH: outbox, AGENT_RECALL_CRAFT_AUTO_INGEST: "0" },
    });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(craftEvidence(root).length, 0);
    assert.equal(pendingCount(root), 0);
    assert.equal(fs.existsSync(path.join(root, "craft-ingest")), false);
    assert.ok(fs.readFileSync(outbox).equals(bytes));
  });
});
