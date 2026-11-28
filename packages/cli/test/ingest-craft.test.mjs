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
    assert.equal(s1.violated_weak, 1);
    assert.equal(s1.violated_adjudicated, 1);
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
    assert.deepEqual(alphaEvidence, ["craft-dispatch:sop-1", "craft-independent-verifier:sop-1"]);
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
    const u = await runCli(root, ["corrections", "no-such-sub"]);
    assert.equal(u.code, 1);
    assert.match(u.stderr, /ar corrections ingest-craft <outbox-path> \[--json\]/);
    const missing = await runCli(root, ["corrections", "ingest-craft", path.join(root, "nope.jsonl"), "--json"]);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /outbox not found/);
  });
});
