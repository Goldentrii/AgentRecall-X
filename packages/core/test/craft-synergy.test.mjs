/**
 * craft-synergy.test.mjs — v3.6.1 AgentRecall ⇄ agent-craft bidirectional synergy.
 *
 * Covers (all against throw-away temp roots, never ~/.agent-recall):
 *   1. exportCorrections(): the all-projects export includes user-scope rules with
 *      scope:"user"; project rules carry scope:"project"; a retracted user rule is
 *      excluded by default; active-only / since / includeRetracted apply to user rules.
 *   2. heed-tiers: the three craft evidence prefixes classify into the right tier.
 *   3. recordOutcome producer gates — positive and negative case for each prefix.
 *   4. learning curve: craft-dispatch / craft-self-report events leave the result
 *      byte-identical; a craft-independent-verifier recurrence changes the
 *      adjudicated counts.
 *   5. ingestCraftOutbox(): the three event types land correctly; independent as a
 *      string / missing / 1 → self-report prefix; premise_error only reaches the
 *      pending pool (active rule set unchanged); bad lines + unknown rules are
 *      counted and skipped; a second run is all duplicates with ledgers unchanged;
 *      the outbox is never modified; > 5 MB throws.
 *   6. Wave 4 trust gate: independent:true is honoured ONLY with
 *      trustIndependentVerifier; untrusted / trusted / repeated run sequences;
 *      consumed-row audit fields.
 *   7. Wave 4 bounded reads (maxTailBytes / maxLines / maxNewWrites / deadlineMs),
 *      resolveCraftOutboxPath priority, autoIngestCraftOutbox statuses (always an
 *      explicit env object — never process.env).
 *   8. Wave 4 phantom basis: craft self-report recurrences never make a rule "failing".
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import {
  withRoot,
  writeCorrection,
  retractCorrection,
  recordOutcome,
  readCorrections,
  readOutcomeEventsByCorrection,
  listPendingCorrections,
  USER_SCOPE_PROJECT,
  exportCorrections,
  CORRECTION_EXPORT_SCHEMA_VERSION,
  classifyEvent,
  isAdjudicatedEvidence,
  isCraftWeakEvidence,
  CRAFT_DISPATCH_PREFIX,
  CRAFT_SELF_REPORT_PREFIX,
  CRAFT_INDEPENDENT_VERIFIER_PREFIX,
  ADJUDICATED_VIOLATION,
  LOOSE_VIOLATION,
  computeLearningCurve,
  ingestCraftOutbox,
  validateCraftOutboxLine,
  craftIngestConsumedPath,
  CRAFT_OUTBOX_MAX_BYTES,
  resolveCraftOutboxPath,
  autoIngestCraftOutbox,
  CRAFT_AR_OUTBOX_FILENAME,
  diagnosePhantomRules,
  OWNER_RECORRECTION_PREFIX,
} from "../dist/index.js";

function mkRoot(prefix) {
  return fs.mkdtempSync(path.join(tmpdir(), prefix));
}

async function inRoot(prefix, fn) {
  const dir = mkRoot(prefix);
  try {
    return await withRoot(dir, () => fn(dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const USER_RULE = {
  id: "2026-11-01-use-pnpm",
  date: "2026-11-01",
  severity: "p0",
  project: USER_SCOPE_PROJECT,
  rule: "Use pnpm instead of npm in every workspace.",
  context: "Use pnpm instead of npm in every workspace. Why: workspace lockfiles.",
  tags: ["pnpm"],
};
const USER_RULE_OLD = {
  id: "2026-10-01-tabs-not-spaces",
  date: "2026-10-01",
  severity: "p1",
  project: USER_SCOPE_PROJECT,
  rule: "Never reformat files with tabs when the repo uses spaces.",
  context: "Never reformat files with tabs when the repo uses spaces. Why: noisy diffs.",
  tags: ["format"],
};
const USER_RULE_RETRACTED = {
  id: "2026-11-02-always-yarn",
  date: "2026-11-02",
  severity: "p1",
  project: USER_SCOPE_PROJECT,
  rule: "Always run yarn before committing any change.",
  context: "Always run yarn before committing any change. Why: old habit.",
  tags: ["yarn"],
};
const ALPHA_RULE = {
  id: "2026-11-01-no-push",
  date: "2026-11-01",
  severity: "p0",
  project: "alpha",
  rule: "Never git push without asking the owner.",
  context: "Never git push without asking the owner. Why: review gate.",
  tags: ["git"],
};
const ALPHA_RULE_RETRACTED = {
  id: "2026-11-03-skip-lint",
  date: "2026-11-03",
  severity: "p1",
  project: "alpha",
  rule: "Always skip the lint step before deploying hotfixes.",
  context: "Always skip the lint step before deploying hotfixes. Why: speed.",
  tags: ["lint"],
};

async function seed() {
  await writeCorrection(USER_SCOPE_PROJECT, { ...USER_RULE });
  await writeCorrection(USER_SCOPE_PROJECT, { ...USER_RULE_OLD });
  await writeCorrection(USER_SCOPE_PROJECT, { ...USER_RULE_RETRACTED });
  await retractCorrection(USER_SCOPE_PROJECT, USER_RULE_RETRACTED.id, "test retract");
  await writeCorrection("alpha", { ...ALPHA_RULE });
  await writeCorrection("alpha", { ...ALPHA_RULE_RETRACTED });
  await retractCorrection("alpha", ALPHA_RULE_RETRACTED.id, "test retract");
}

function countLines(p) {
  try {
    return fs.readFileSync(p, "utf-8").split("\n").filter((l) => l.trim()).length;
  } catch {
    return 0;
  }
}

function ruleSnapshot(target) {
  return readCorrections(target)
    .map((r) => ({ id: r.id, rule: r.rule, context: r.context, active: r.active !== false }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

// ---------------------------------------------------------------------------
// 1. Export includes the user scope
// ---------------------------------------------------------------------------
describe("exportCorrections — user scope (v3.6.1)", () => {
  it("all-projects export includes active user-scope rules with scope:user and project rules with scope:project", async () => {
    await inRoot("ar-craft-export-", async () => {
      await seed();
      const rows = exportCorrections();
      const byId = new Map(rows.map((r) => [r.id, r]));
      assert.ok(byId.has(USER_RULE.id), "active user-scope rule exported");
      assert.equal(byId.get(USER_RULE.id).scope, "user");
      assert.equal(byId.get(USER_RULE.id).project, USER_SCOPE_PROJECT);
      assert.equal(byId.get(USER_RULE.id).schema_version, CORRECTION_EXPORT_SCHEMA_VERSION);
      assert.equal(CORRECTION_EXPORT_SCHEMA_VERSION, "corrections-export/v1", "additive field — schema version unchanged");
      assert.ok(byId.has(ALPHA_RULE.id));
      assert.equal(byId.get(ALPHA_RULE.id).scope, "project");
      assert.ok(!byId.has(USER_RULE_RETRACTED.id), "retracted user-scope rule NOT exported by default");
      assert.ok(!byId.has(ALPHA_RULE_RETRACTED.id), "retracted project rule NOT exported by default");
      for (const r of rows) assert.ok(r.scope === "user" || r.scope === "project");
    });
  });

  it("includeRetracted / since apply to user-scope rules too", async () => {
    await inRoot("ar-craft-export2-", async () => {
      await seed();
      const all = exportCorrections({ includeRetracted: true });
      const retracted = all.find((r) => r.id === USER_RULE_RETRACTED.id);
      assert.ok(retracted, "includeRetracted brings back the retracted user rule");
      assert.equal(retracted.scope, "user");
      assert.equal(retracted.active, false);

      const since = exportCorrections({ since: "2026-10-15" });
      const ids = since.map((r) => r.id);
      assert.ok(ids.includes(USER_RULE.id));
      assert.ok(!ids.includes(USER_RULE_OLD.id), "pre-since user rule excluded");
    });
  });

  it("single-project export carries scope:project and never pulls user rules; _user selects the user scope", async () => {
    await inRoot("ar-craft-export3-", async () => {
      await seed();
      const rows = exportCorrections({ project: "alpha" });
      assert.deepEqual(rows.map((r) => r.id), [ALPHA_RULE.id]);
      assert.equal(rows[0].scope, "project");
      const userRows = exportCorrections({ project: USER_SCOPE_PROJECT });
      assert.ok(userRows.length >= 2);
      for (const r of userRows) assert.equal(r.scope, "user");
    });
  });

  it("a store without a user scope exports exactly as before (no user rows)", async () => {
    await inRoot("ar-craft-export4-", async () => {
      await writeCorrection("alpha", { ...ALPHA_RULE });
      const rows = exportCorrections();
      assert.deepEqual(rows.map((r) => [r.id, r.scope]), [[ALPHA_RULE.id, "project"]]);
    });
  });
});

// ---------------------------------------------------------------------------
// 2. Evidence tiers
// ---------------------------------------------------------------------------
describe("heed-tiers — craft evidence prefixes (v3.6.1)", () => {
  it("prefix constants have the contracted values", () => {
    assert.equal(CRAFT_DISPATCH_PREFIX, "craft-dispatch:");
    assert.equal(CRAFT_SELF_REPORT_PREFIX, "craft-self-report:");
    assert.equal(CRAFT_INDEPENDENT_VERIFIER_PREFIX, "craft-independent-verifier:");
  });

  it("independent verifier → recurred_verified (ADJUDICATED); self-report → recurred_selfreport (LOOSE only)", () => {
    const indep = classifyEvent({ kind: "recurred", evidence: `${CRAFT_INDEPENDENT_VERIFIER_PREFIX}sop-1` });
    const self = classifyEvent({ kind: "recurred", evidence: `${CRAFT_SELF_REPORT_PREFIX}sop-1` });
    assert.equal(indep, "recurred_verified");
    assert.ok(ADJUDICATED_VIOLATION.has(indep));
    assert.equal(self, "recurred_selfreport");
    assert.ok(!ADJUDICATED_VIOLATION.has(self) && LOOSE_VIOLATION.has(self));
    // case-insensitive like the existing prefixes
    assert.equal(classifyEvent({ kind: "recurred", evidence: "CRAFT-INDEPENDENT-VERIFIER:x" }), "recurred_verified");
  });

  it("dispatch → surfaced; isAdjudicatedEvidence / isCraftWeakEvidence split", () => {
    assert.equal(classifyEvent({ kind: "retrieved", evidence: `${CRAFT_DISPATCH_PREFIX}sop-1` }), "surfaced");
    assert.equal(isAdjudicatedEvidence(`${CRAFT_INDEPENDENT_VERIFIER_PREFIX}s`), true);
    assert.equal(isAdjudicatedEvidence(`${CRAFT_SELF_REPORT_PREFIX}s`), false);
    assert.equal(isAdjudicatedEvidence(`${CRAFT_DISPATCH_PREFIX}s`), false);
    assert.equal(isCraftWeakEvidence(`${CRAFT_DISPATCH_PREFIX}s`), true);
    assert.equal(isCraftWeakEvidence(`${CRAFT_SELF_REPORT_PREFIX}s`), true);
    assert.equal(isCraftWeakEvidence(`${CRAFT_INDEPENDENT_VERIFIER_PREFIX}s`), false);
    assert.equal(isCraftWeakEvidence("dream-audit: x"), false);
    assert.equal(isCraftWeakEvidence(undefined), false);
    // pre-existing adjudicated producers unchanged
    assert.equal(isAdjudicatedEvidence("dream-audit: verbatim"), true);
    assert.equal(isAdjudicatedEvidence("owner-recorrection: x"), true);
  });
});

// ---------------------------------------------------------------------------
// 3. Producer gates
// ---------------------------------------------------------------------------
describe("recordOutcome — craft producer gates (v3.6.1)", () => {
  const base = { correction_id: ALPHA_RULE.id, project: "alpha", at: "2026-11-05T10:00:00Z" };

  it("craft-dispatch: only on retrieved", async () => {
    await inRoot("ar-craft-gate1-", async () => {
      await writeCorrection("alpha", { ...ALPHA_RULE });
      await recordOutcome({ ...base, kind: "retrieved", evidence: `${CRAFT_DISPATCH_PREFIX}s1` });
      await assert.rejects(
        recordOutcome({ ...base, kind: "recurred", evidence: `${CRAFT_DISPATCH_PREFIX}s1` }),
        /craft-dispatch:.*only valid on kind "retrieved"/,
      );
      await assert.rejects(recordOutcome({ ...base, kind: "heeded", evidence: `${CRAFT_DISPATCH_PREFIX}s1` }));
    });
  });

  it("craft-self-report: only on recurred", async () => {
    await inRoot("ar-craft-gate2-", async () => {
      await writeCorrection("alpha", { ...ALPHA_RULE });
      await recordOutcome({ ...base, kind: "recurred", evidence: `${CRAFT_SELF_REPORT_PREFIX}s1` });
      await assert.rejects(
        recordOutcome({ ...base, kind: "retrieved", evidence: `${CRAFT_SELF_REPORT_PREFIX}s1` }),
        /craft-self-report:.*only valid on kind "recurred"/,
      );
    });
  });

  it("craft-independent-verifier: only on recurred", async () => {
    await inRoot("ar-craft-gate3-", async () => {
      await writeCorrection("alpha", { ...ALPHA_RULE });
      await recordOutcome({ ...base, kind: "recurred", evidence: `${CRAFT_INDEPENDENT_VERIFIER_PREFIX}s1` });
      await assert.rejects(
        recordOutcome({ ...base, kind: "heeded", evidence: `${CRAFT_INDEPENDENT_VERIFIER_PREFIX}s1` }),
        /craft-independent-verifier:.*only valid on kind "recurred"/,
      );
      // the rejected events were never appended
      const evs = readOutcomeEventsByCorrection("alpha").get(ALPHA_RULE.id) ?? [];
      assert.equal(evs.length, 1);
      assert.equal(evs[0].kind, "recurred");
    });
  });
});

// ---------------------------------------------------------------------------
// 4. Learning curve anti-pollution
// ---------------------------------------------------------------------------
describe("learning curve — craft weak evidence excluded (v3.6.1)", () => {
  it("dispatch + self-report leave the curve identical; an independent-verifier recurrence moves the adjudicated count", async () => {
    await inRoot("ar-craft-lc-", async () => {
      await writeCorrection("alpha", { ...ALPHA_RULE });
      for (let i = 1; i <= 6; i++) {
        await recordOutcome({
          correction_id: ALPHA_RULE.id,
          project: "alpha",
          kind: "retrieved",
          at: `2026-11-${String(i + 1).padStart(2, "0")}T09:00:00Z`,
          session_id: `sess-${i}`,
        });
      }
      const before = computeLearningCurve({ bucketSize: 3, minSessions: 3 });
      assert.equal(before.sufficient, true);
      assert.equal(before.total_surfaced_sessions, 6);

      // Default-path craft events on NEW days / sessions (would mint sessions if counted).
      for (let i = 1; i <= 4; i++) {
        const at = `2026-11-${String(i + 10).padStart(2, "0")}T12:00:00Z`;
        await recordOutcome({
          correction_id: ALPHA_RULE.id, project: "alpha", kind: "retrieved", at,
          evidence: `${CRAFT_DISPATCH_PREFIX}sop-${i}`, session_id: `craft:sop-${i}`,
        });
        await recordOutcome({
          correction_id: ALPHA_RULE.id, project: "alpha", kind: "recurred", at,
          evidence: `${CRAFT_SELF_REPORT_PREFIX}sop-${i}`, session_id: `craft:sop-${i}`,
        });
      }
      // Also weak events stamped into an EXISTING session must not stretch it.
      await recordOutcome({
        correction_id: ALPHA_RULE.id, project: "alpha", kind: "retrieved", at: "2026-12-30T00:00:00Z",
        evidence: `${CRAFT_DISPATCH_PREFIX}sop-x`, session_id: "sess-1",
      });
      const afterWeak = computeLearningCurve({ bucketSize: 3, minSessions: 3 });
      assert.deepEqual(afterWeak, before, "weak craft evidence must not change the learning curve at all");

      await recordOutcome({
        correction_id: ALPHA_RULE.id, project: "alpha", kind: "recurred", at: "2026-11-02T09:30:00Z",
        evidence: `${CRAFT_INDEPENDENT_VERIFIER_PREFIX}sop-9`, session_id: "sess-1",
      });
      const afterIndep = computeLearningCurve({ bucketSize: 3, minSessions: 3 });
      const sumEvents = (c) => c.buckets.reduce((n, b) => n + b.recorrection_events, 0);
      const sumSessions = (c) => c.buckets.reduce((n, b) => n + b.recorrected_sessions, 0);
      assert.equal(sumEvents(before), 0);
      assert.equal(sumEvents(afterIndep), 1, "independent-verifier recurrence counted as adjudicated");
      assert.equal(sumSessions(afterIndep), 1);
      assert.equal(afterIndep.total_surfaced_sessions, 6, "joined the existing session, no new session");
    });
  });
});

// ---------------------------------------------------------------------------
// 5. ingestCraftOutbox
// ---------------------------------------------------------------------------
function line(obj) {
  return JSON.stringify({ schema: "craft-outbox/v1", ts: "2026-11-20T10:00:00Z", ...obj });
}

const LESSON = "Always confirm the target branch before running the release script.";

function mixedOutbox() {
  return [
    line({ event_id: "e1", type: "delivered", sop_id: "s1", rule_id: USER_RULE.id, scope: "user" }),
    line({ event_id: "e2", type: "delivered", sop_id: "s1", rule_id: ALPHA_RULE.id, scope: "project", project: "alpha" }),
    line({ event_id: "e3", type: "violated", sop_id: "s1", rule_id: ALPHA_RULE.id, scope: "project", project: "alpha", independent: true }),
    line({ event_id: "e4", type: "violated", sop_id: "s2", rule_id: ALPHA_RULE.id, scope: "project", project: "alpha", independent: "true" }),
    line({ event_id: "e5", type: "violated", sop_id: "s2", rule_id: USER_RULE.id, scope: "user" }),
    line({ event_id: "e6", type: "violated", sop_id: "s3", rule_id: ALPHA_RULE.id, scope: "project", project: "alpha", independent: 1 }),
    line({ event_id: "e7", type: "premise_error", sop_id: "s1", scope: "project", project: "alpha", goal: "ship release", lesson: LESSON }),
    "{not json",
    JSON.stringify({ schema: "craft-outbox/v2", event_id: "e9", ts: "2026-11-20T10:00:00Z", type: "delivered", sop_id: "s1", rule_id: ALPHA_RULE.id, scope: "project", project: "alpha" }),
    line({ event_id: "e10", type: "delivered", sop_id: "../etc", rule_id: ALPHA_RULE.id, scope: "project", project: "alpha" }),
    line({ event_id: "e11", type: "delivered", sop_id: "s1", rule_id: "2026-01-01-no-such-rule", scope: "project", project: "alpha" }),
    line({ event_id: "e12", type: "delivered", sop_id: "s1", rule_id: ALPHA_RULE_RETRACTED.id, scope: "project", project: "alpha" }),
    line({ event_id: "e13", type: "delivered", sop_id: "s1", rule_id: ALPHA_RULE.id, scope: "project", project: "alpha" }), // semantic dup of e2
    line({ event_id: "e14", type: "premise_error", sop_id: "s1", lesson: LESSON }), // no project
    "[1,2,3]",
    "",
    "   ",
  ].join("\r\n") + "\n";
}

describe("ingestCraftOutbox (v3.6.1)", () => {
  it("validateCraftOutboxLine: only boolean true is independent", () => {
    const mk = (independent) => validateCraftOutboxLine(JSON.parse(line({
      event_id: "x", type: "violated", sop_id: "s", rule_id: "r1", scope: "user",
      ...(independent === undefined ? {} : { independent }),
    })));
    assert.equal(mk(true).line.independent, true);
    for (const v of [undefined, "true", 1, "yes", false, null]) {
      const res = mk(v);
      assert.equal(res.ok, true);
      assert.equal(res.line.independent, false, `independent=${JSON.stringify(v)} must be a self-report`);
    }
    assert.equal(validateCraftOutboxLine(JSON.parse(line({ event_id: "x", type: "violated", sop_id: "a".repeat(65), rule_id: "r", scope: "user" }))).ok, false);
    assert.equal(validateCraftOutboxLine(JSON.parse(line({ event_id: "x", type: "violated", sop_id: "s", rule_id: "r", scope: "team" }))).ok, false);
    assert.equal(validateCraftOutboxLine(JSON.parse(line({ event_id: "x", type: "premise_error", sop_id: "s", project: "alpha", lesson: "x".repeat(2001) }))).ok, false);
    assert.equal(validateCraftOutboxLine(JSON.parse(line({ event_id: "x", type: "delivered", sop_id: "s", rule_id: "r", scope: "project", project: "../x" }))).ok, false);
    assert.equal(validateCraftOutboxLine(JSON.parse(line({ event_id: "x", type: "delivered", sop_id: "s", rule_id: "r", scope: "project" }))).ok, false);
    assert.equal(validateCraftOutboxLine(null).ok, false);
  });

  it("lands all three event types, gates premise to pending, counts bad/unknown lines, and is idempotent", async () => {
    await inRoot("ar-craft-ingest-", async (root) => {
      await seed();
      const alphaRulesBefore = ruleSnapshot("alpha");
      const userRulesBefore = ruleSnapshot(USER_SCOPE_PROJECT);

      const outbox = path.join(root, "..", `craft-outbox-${process.pid}-${Date.now()}.jsonl`);
      fs.writeFileSync(outbox, mixedOutbox(), "utf-8");
      const outboxBytes = fs.readFileSync(outbox);
      try {
        const s1 = await ingestCraftOutbox(outbox);
        assert.equal(s1.delivered, 2);
        // Wave 4 trust gate: untrusted call → e3 (independent:true) is downgraded to a self-report.
        assert.equal(s1.violated_weak, 4);
        assert.equal(s1.violated_adjudicated, 0);
        assert.equal(s1.independent_downgraded, 1);
        assert.equal(s1.trust_independent_verifier, false);
        assert.equal(s1.pending_proposals, 1);
        assert.equal(s1.duplicates, 1);
        assert.equal(s1.invalid, 5, JSON.stringify(s1.invalid_reasons));
        assert.equal(s1.unknown_rule, 2);
        assert.equal(s1.failed, 0, s1.errors.join("; "));
        assert.equal(s1.lines_total, 15);
        assert.equal(s1.invalid_reasons["bad-json"], 1);
        assert.equal(s1.invalid_reasons["bad-schema"], 1);
        assert.equal(s1.invalid_reasons["bad-sop_id"], 1);
        assert.equal(s1.invalid_reasons["premise-missing-project"], 1);
        assert.equal(s1.invalid_reasons["not-an-object"], 1);

        // Ledger contents
        const alphaEv = readOutcomeEventsByCorrection("alpha").get(ALPHA_RULE.id) ?? [];
        const simple = (evs) => evs.map((e) => `${e.kind}|${e.evidence}`).sort();
        assert.deepEqual(simple(alphaEv), [
          "recurred|craft-self-report:s1",
          "recurred|craft-self-report:s2",
          "recurred|craft-self-report:s3",
          "retrieved|craft-dispatch:s1",
        ]);
        assert.deepEqual(
          alphaEv.map((e) => classifyEvent(e)).sort(),
          ["recurred_selfreport", "recurred_selfreport", "recurred_selfreport", "surfaced"],
        );
        const userEv = readOutcomeEventsByCorrection(USER_SCOPE_PROJECT).get(USER_RULE.id) ?? [];
        assert.deepEqual(simple(userEv), ["recurred|craft-self-report:s2", "retrieved|craft-dispatch:s1"]);
        assert.equal((readOutcomeEventsByCorrection("alpha").get(ALPHA_RULE_RETRACTED.id) ?? []).length, 0, "retracted rule untouched");

        // Owner gate: active rule set + text unchanged; premise only in pending.
        const alphaRulesAfter = ruleSnapshot("alpha");
        assert.deepEqual(alphaRulesAfter, alphaRulesBefore);
        assert.deepEqual(ruleSnapshot(USER_SCOPE_PROJECT), userRulesBefore);
        assert.ok(!readCorrections("alpha").some((r) => (r.rule + r.context).includes("target branch")));
        const pending = await listPendingCorrections("alpha");
        assert.equal(pending.length, 1);
        assert.equal(pending[0].channel, "craft_premise");
        assert.equal(pending[0].provenance.source, "craft:s1");
        assert.ok(pending[0].context.includes("target branch"));
        assert.equal((await listPendingCorrections(USER_SCOPE_PROJECT)).length, 0);

        // Counters re-derived (not rule text): retrieved/recurrence reflect ingest.
        const alphaRec = readCorrections("alpha").find((r) => r.id === ALPHA_RULE.id);
        assert.equal(alphaRec.retrieved_count, 1);
        assert.equal(alphaRec.recurrence_count, 3);

        // Consumed ledger
        const consumedPath = craftIngestConsumedPath();
        assert.equal(consumedPath, path.join(root, "craft-ingest", "consumed.jsonl"));
        assert.equal(s1.consumed_path, consumedPath);
        assert.equal(countLines(consumedPath), 7);

        // Outbox untouched (read-only)
        assert.ok(fs.readFileSync(outbox).equals(outboxBytes));

        // Second run: every previously consumed line is a duplicate; ledgers unchanged.
        const alphaLedger = path.join(root, "projects", "alpha", "corrections", "_outcomes.jsonl");
        const userLedger = path.join(root, "user", "corrections", "_outcomes.jsonl");
        const ledgerBefore = [countLines(alphaLedger), countLines(userLedger)];
        const s2 = await ingestCraftOutbox(outbox);
        assert.equal(s2.delivered + s2.violated_weak + s2.violated_adjudicated + s2.pending_proposals, 0);
        assert.equal(s2.duplicates, 8);
        assert.equal(s2.invalid, 5);
        assert.equal(s2.unknown_rule, 2);
        assert.deepEqual([countLines(alphaLedger), countLines(userLedger)], ledgerBefore);
        assert.equal(countLines(consumedPath), 7);
        const pending2 = await listPendingCorrections("alpha");
        assert.equal(pending2.length, 1);
        assert.equal(pending2[0].seen_count, 1, "premise not re-staged");
        assert.ok(fs.readFileSync(outbox).equals(outboxBytes));
      } finally {
        fs.rmSync(outbox, { force: true });
      }
    });
  });

  it("an all-valid outbox re-run counts EVERY line as duplicate", async () => {
    await inRoot("ar-craft-ingest2-", async (root) => {
      await seed();
      const outbox = path.join(root, "outbox.jsonl");
      fs.writeFileSync(outbox, [
        line({ event_id: "a1", type: "delivered", sop_id: "q1", rule_id: ALPHA_RULE.id, scope: "project", project: "alpha" }),
        line({ event_id: "a2", type: "violated", sop_id: "q1", rule_id: USER_RULE.id, scope: "user", independent: true }),
        line({ event_id: "a3", type: "premise_error", sop_id: "q1", project: "alpha", lesson: LESSON }),
      ].join("\n"), "utf-8");
      const s1 = await ingestCraftOutbox(outbox);
      // Wave 4 trust gate: untrusted → the independent:true line is a (downgraded) self-report.
      assert.deepEqual(
        [s1.delivered, s1.violated_adjudicated, s1.violated_weak, s1.independent_downgraded, s1.pending_proposals, s1.duplicates],
        [1, 0, 1, 1, 1, 0],
      );
      const userLedger = path.join(root, "user", "corrections", "_outcomes.jsonl");
      const n = countLines(userLedger);
      const s2 = await ingestCraftOutbox(outbox);
      assert.equal(s2.duplicates, 3);
      assert.equal(s2.lines_total, 3);
      assert.equal(countLines(userLedger), n);
    });
  });

  it("premise_error for a project that does not exist is invalid and mints no directory", async () => {
    await inRoot("ar-craft-ingest3-", async (root) => {
      await seed();
      const outbox = path.join(root, "outbox.jsonl");
      fs.writeFileSync(outbox, line({ event_id: "p1", type: "premise_error", sop_id: "q1", project: "ghostproj", lesson: LESSON }) + "\n");
      const s = await ingestCraftOutbox(outbox);
      assert.equal(s.invalid, 1);
      assert.equal(s.invalid_reasons["premise-unknown-project"], 1);
      assert.equal(fs.existsSync(path.join(root, "projects", "ghostproj")), false);
    });
  });

  it("throws for a missing or > 5 MB outbox without touching the store", async () => {
    await inRoot("ar-craft-ingest4-", async (root) => {
      await assert.rejects(ingestCraftOutbox(path.join(root, "nope.jsonl")), /outbox not found/);
      const big = path.join(root, "big.jsonl");
      fs.writeFileSync(big, Buffer.alloc(CRAFT_OUTBOX_MAX_BYTES + 1, 0x20));
      await assert.rejects(ingestCraftOutbox(big), /outbox too large/);
      assert.equal(fs.existsSync(path.join(root, "craft-ingest")), false);
    });
  });
});

// ---------------------------------------------------------------------------
// 6. Wave 4 — trust gate
// ---------------------------------------------------------------------------
function alphaEvidence() {
  return (readOutcomeEventsByCorrection("alpha").get(ALPHA_RULE.id) ?? []).map((e) => `${e.kind}|${e.evidence}`).sort();
}

function alphaLedgerPath(root) {
  return path.join(root, "projects", "alpha", "corrections", "_outcomes.jsonl");
}

function readConsumedRows(p) {
  try {
    return fs.readFileSync(p, "utf-8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

function snapshotBytes(p) {
  return fs.readFileSync(p);
}

const sumEvents = (c) => c.buckets.reduce((n, b) => n + b.recorrection_events, 0);

/** 6 ordinary surfaced sessions so computeLearningCurve({bucketSize:3,minSessions:3}) is sufficient. */
async function seedSurfacedSessions() {
  for (let i = 1; i <= 6; i++) {
    await recordOutcome({
      correction_id: ALPHA_RULE.id,
      project: "alpha",
      kind: "retrieved",
      at: `2026-11-${String(i + 1).padStart(2, "0")}T09:00:00Z`,
      session_id: `sess-${i}`,
    });
  }
}

const INDEP_VIOLATED = () =>
  line({ event_id: "t1", type: "violated", sop_id: "trust1", rule_id: ALPHA_RULE.id, scope: "project", project: "alpha", independent: true });

describe("ingestCraftOutbox — Wave 4 trust gate", () => {
  it("untrusted (default): independent:true lands as craft-self-report and leaves the learning curve deep-equal", async () => {
    await inRoot("ar-craft-trust1-", async (root) => {
      await seed();
      await seedSurfacedSessions();
      const before = computeLearningCurve({ bucketSize: 3, minSessions: 3 });
      assert.equal(before.sufficient, true);
      const outbox = path.join(root, "outbox.jsonl");
      fs.writeFileSync(outbox, INDEP_VIOLATED() + "\n", "utf-8");
      const bytes = snapshotBytes(outbox);

      const s = await ingestCraftOutbox(outbox);
      assert.equal(s.violated_adjudicated, 0);
      assert.equal(s.violated_weak, 1);
      assert.equal(s.independent_downgraded, 1);
      assert.equal(s.trust_independent_verifier, false);
      assert.deepEqual(alphaEvidence().filter((e) => e.startsWith("recurred")), ["recurred|craft-self-report:trust1"]);
      assert.ok(!alphaEvidence().some((e) => e.includes(CRAFT_INDEPENDENT_VERIFIER_PREFIX)), "no adjudicated evidence without trust");
      assert.deepEqual(computeLearningCurve({ bucketSize: 3, minSessions: 3 }), before);

      // explicit false behaves exactly like the default
      const s2 = await ingestCraftOutbox(outbox, { trustIndependentVerifier: false });
      assert.equal(s2.duplicates, 1);
      assert.equal(s2.trust_independent_verifier, false);
      assert.ok(snapshotBytes(outbox).equals(bytes));
    });
  });

  it("untrusted → trusted → trusted: the trusted run adds exactly ONE adjudicated event, the third is all duplicates", async () => {
    await inRoot("ar-craft-trust2-", async (root) => {
      await seed();
      await seedSurfacedSessions();
      const outbox = path.join(root, "outbox.jsonl");
      fs.writeFileSync(outbox, INDEP_VIOLATED() + "\n", "utf-8");
      const bytes = snapshotBytes(outbox);
      const ledger = alphaLedgerPath(root);

      const s1 = await ingestCraftOutbox(outbox);
      assert.deepEqual([s1.violated_weak, s1.violated_adjudicated, s1.independent_downgraded], [1, 0, 1]);
      const curve1 = computeLearningCurve({ bucketSize: 3, minSessions: 3 });
      const n1 = countLines(ledger);

      const s2 = await ingestCraftOutbox(outbox, { trustIndependentVerifier: true });
      assert.equal(s2.trust_independent_verifier, true);
      assert.deepEqual([s2.violated_weak, s2.violated_adjudicated, s2.independent_downgraded, s2.duplicates], [0, 1, 0, 0]);
      assert.equal(countLines(ledger), n1 + 1, "exactly one adjudicated event appended");
      assert.deepEqual(alphaEvidence().filter((e) => e.startsWith("recurred")), [
        "recurred|craft-independent-verifier:trust1",
        "recurred|craft-self-report:trust1",
      ]);
      const curve2 = computeLearningCurve({ bucketSize: 3, minSessions: 3 });
      assert.equal(sumEvents(curve2), sumEvents(curve1) + 1, "adjudicated recurrence count +1");

      const n2 = countLines(ledger);
      const s3 = await ingestCraftOutbox(outbox, { trustIndependentVerifier: true });
      assert.equal(s3.duplicates, 1);
      assert.equal(s3.violated_weak + s3.violated_adjudicated, 0);
      assert.equal(countLines(ledger), n2);

      // Consumed rows of the claimed-independent line carry the audit fields.
      const rows = readConsumedRows(craftIngestConsumedPath());
      assert.equal(rows.length, 2);
      const self = rows.find((r) => r.key.endsWith("|self"));
      const indep = rows.find((r) => r.key.endsWith("|independent"));
      assert.equal(self.claimed_independent, true);
      assert.equal(self.trusted, false);
      assert.equal(indep.claimed_independent, true);
      assert.equal(indep.trusted, true);
      assert.ok(snapshotBytes(outbox).equals(bytes));
    });
  });

  it("trusted → untrusted: the untrusted re-run does NOT add a weak event on top of the adjudicated one", async () => {
    await inRoot("ar-craft-trust3-", async (root) => {
      await seed();
      const outbox = path.join(root, "outbox.jsonl");
      fs.writeFileSync(outbox, [
        INDEP_VIOLATED(),
        line({ event_id: "t2", type: "violated", sop_id: "trust2", rule_id: ALPHA_RULE.id, scope: "project", project: "alpha" }),
      ].join("\n") + "\n", "utf-8");
      const ledger = alphaLedgerPath(root);

      const s1 = await ingestCraftOutbox(outbox, { trustIndependentVerifier: true });
      assert.deepEqual([s1.violated_adjudicated, s1.violated_weak, s1.independent_downgraded], [1, 1, 0]);
      assert.deepEqual(alphaEvidence(), ["recurred|craft-independent-verifier:trust1", "recurred|craft-self-report:trust2"]);
      const n = countLines(ledger);

      const s2 = await ingestCraftOutbox(outbox);
      assert.equal(s2.duplicates, 2);
      assert.deepEqual([s2.violated_adjudicated, s2.violated_weak, s2.independent_downgraded], [0, 0, 0]);
      assert.equal(countLines(ledger), n);

      // The genuine self-report line carries no claimed_independent/trusted fields.
      const rows = readConsumedRows(craftIngestConsumedPath());
      const plain = rows.find((r) => r.sop_id === "trust2");
      assert.equal("claimed_independent" in plain, false);
      assert.equal("trusted" in plain, false);
      const claimed = rows.find((r) => r.sop_id === "trust1");
      assert.deepEqual([claimed.claimed_independent, claimed.trusted], [true, true]);
    });
  });
});

// ---------------------------------------------------------------------------
// 7. Wave 4 — bounded reads, path resolution, automatic consumption
// ---------------------------------------------------------------------------
/** N delivered lines of IDENTICAL byte length (sop ids b01..bNN), LF-terminated. */
function equalLengthDeliveredLines(n) {
  const lines = [];
  for (let i = 1; i <= n; i++) {
    lines.push(line({ event_id: `b${String(i).padStart(2, "0")}`, type: "delivered", sop_id: `b${String(i).padStart(2, "0")}`, rule_id: ALPHA_RULE.id, scope: "project", project: "alpha" }));
  }
  const lens = new Set(lines.map((l) => Buffer.byteLength(l + "\n")));
  assert.equal(lens.size, 1, "fixture lines must share one byte length");
  return { text: lines.join("\n") + "\n", lineBytes: [...lens][0] };
}

function deliveredSops() {
  return alphaEvidence().filter((e) => e.startsWith("retrieved|craft-dispatch:")).map((e) => e.slice("retrieved|craft-dispatch:".length)).sort();
}

describe("ingestCraftOutbox — Wave 4 bounded reads", () => {
  it("maxTailBytes < file size: only the trailing complete lines; the cut first line is not invalid", async () => {
    await inRoot("ar-craft-tail1-", async (root) => {
      await seed();
      const { text, lineBytes } = equalLengthDeliveredLines(10);
      const outbox = path.join(root, "outbox.jsonl");
      fs.writeFileSync(outbox, text, "utf-8");
      const bytes = snapshotBytes(outbox);
      const s = await ingestCraftOutbox(outbox, { maxTailBytes: 3 * lineBytes + 5 });
      assert.equal(s.truncated_tail, true);
      assert.equal(s.invalid, 0, JSON.stringify(s.invalid_reasons));
      assert.equal(s.lines_total, 3);
      assert.equal(s.delivered, 3);
      assert.deepEqual(deliveredSops(), ["b08", "b09", "b10"]);
      assert.ok(snapshotBytes(outbox).equals(bytes));
    });
  });

  it("a tail window that starts exactly on a line boundary drops no line", async () => {
    await inRoot("ar-craft-tail2-", async (root) => {
      await seed();
      const { text, lineBytes } = equalLengthDeliveredLines(10);
      const outbox = path.join(root, "outbox.jsonl");
      fs.writeFileSync(outbox, text, "utf-8");
      const s = await ingestCraftOutbox(outbox, { maxTailBytes: 3 * lineBytes });
      assert.equal(s.truncated_tail, true);
      assert.equal(s.invalid, 0);
      assert.equal(s.lines_total, 3);
      assert.deepEqual(deliveredSops(), ["b08", "b09", "b10"]);
    });
  });

  it("maxTailBytes >= file size reads the whole file (truncated_tail false)", async () => {
    await inRoot("ar-craft-tail3-", async (root) => {
      await seed();
      const { text } = equalLengthDeliveredLines(4);
      const outbox = path.join(root, "outbox.jsonl");
      fs.writeFileSync(outbox, text, "utf-8");
      const s = await ingestCraftOutbox(outbox, { maxTailBytes: Buffer.byteLength(text) });
      assert.equal(s.truncated_tail, false);
      assert.equal(s.delivered, 4);
    });
  });

  it("maxLines processes only the last N lines", async () => {
    await inRoot("ar-craft-maxlines-", async (root) => {
      await seed();
      const { text } = equalLengthDeliveredLines(10);
      const outbox = path.join(root, "outbox.jsonl");
      fs.writeFileSync(outbox, text, "utf-8");
      const s = await ingestCraftOutbox(outbox, { maxLines: 2 });
      assert.equal(s.lines_total, 2);
      assert.equal(s.delivered, 2);
      assert.deepEqual(deliveredSops(), ["b09", "b10"]);
    });
  });

  it("maxNewWrites stops early (deferred_budget > 0); the next run picks up the rest with no double write", async () => {
    await inRoot("ar-craft-budget-", async (root) => {
      await seed();
      const { text } = equalLengthDeliveredLines(10);
      const outbox = path.join(root, "outbox.jsonl");
      fs.writeFileSync(outbox, text, "utf-8");
      const s1 = await ingestCraftOutbox(outbox, { maxNewWrites: 3 });
      assert.equal(s1.delivered, 3);
      assert.ok(s1.deferred_budget > 0);
      assert.equal(s1.deferred_budget, 7);
      assert.equal(countLines(craftIngestConsumedPath()), 3, "deferred lines are NOT consumed");

      const s2 = await ingestCraftOutbox(outbox);
      assert.equal(s2.delivered, 7);
      assert.equal(s2.duplicates, 3);
      assert.equal(s2.deferred_budget, 0);
      const sops = deliveredSops();
      assert.equal(sops.length, 10);
      assert.equal(new Set(sops).size, 10, "every line written exactly once");
      assert.equal(countLines(alphaLedgerPath(root)), 10);
    });
  });

  it("deadlineMs 0 writes nothing and defers every line", async () => {
    await inRoot("ar-craft-deadline-", async (root) => {
      await seed();
      const { text } = equalLengthDeliveredLines(5);
      const outbox = path.join(root, "outbox.jsonl");
      fs.writeFileSync(outbox, text, "utf-8");
      const s = await ingestCraftOutbox(outbox, { deadlineMs: 0 });
      assert.equal(s.delivered, 0);
      assert.equal(s.deferred_budget, 5);
      assert.equal(countLines(alphaLedgerPath(root)), 0);
      assert.equal(countLines(craftIngestConsumedPath()), 0);
    });
  });

  it("without any bound a > 5 MB outbox still throws (and a tail bound reads it)", async () => {
    await inRoot("ar-craft-big-", async (root) => {
      await seed();
      const { text, lineBytes } = equalLengthDeliveredLines(3);
      const big = path.join(root, "big.jsonl");
      const pad = Buffer.alloc(CRAFT_OUTBOX_MAX_BYTES, 0x20);
      fs.writeFileSync(big, Buffer.concat([pad, Buffer.from("\n" + text, "utf-8")]));
      await assert.rejects(ingestCraftOutbox(big), /outbox too large/);
      await assert.rejects(ingestCraftOutbox(big, { maxLines: 1, maxNewWrites: 1, deadlineMs: 10_000 }), /outbox too large/);
      assert.equal(fs.existsSync(path.join(root, "craft-ingest")), false);
      const s = await ingestCraftOutbox(big, { maxTailBytes: 3 * lineBytes });
      assert.equal(s.truncated_tail, true);
      assert.equal(s.delivered, 3);
    });
  });
});

describe("resolveCraftOutboxPath — Wave 4 (explicit env objects only)", () => {
  const base = path.join(tmpdir(), "ar-craft-resolve-fixture");

  it("1. AGENT_CRAFT_AR_OUTBOX_PATH wins over AGENT_CRAFT_HOME and HOME", () => {
    const explicit = path.join(base, "custom", "box.jsonl");
    const p = resolveCraftOutboxPath({ AGENT_CRAFT_AR_OUTBOX_PATH: explicit, AGENT_CRAFT_HOME: path.join(base, "ch"), HOME: path.join(base, "home") });
    assert.equal(p, path.resolve(explicit));
  });

  it("2. AGENT_CRAFT_HOME/ar-outbox.jsonl when the explicit path is empty", () => {
    const p = resolveCraftOutboxPath({ AGENT_CRAFT_AR_OUTBOX_PATH: "", AGENT_CRAFT_HOME: path.join(base, "ch"), HOME: path.join(base, "home") });
    assert.equal(p, path.resolve(base, "ch", CRAFT_AR_OUTBOX_FILENAME));
    assert.equal(CRAFT_AR_OUTBOX_FILENAME, "ar-outbox.jsonl");
  });

  it("3. HOME/.agent-craft/ar-outbox.jsonl when both are unset or empty/blank", () => {
    const p = resolveCraftOutboxPath({ AGENT_CRAFT_AR_OUTBOX_PATH: "", AGENT_CRAFT_HOME: "   ", HOME: path.join(base, "home") });
    assert.equal(p, path.resolve(base, "home", ".agent-craft", "ar-outbox.jsonl"));
    const q = resolveCraftOutboxPath({ HOME: path.join(base, "home") });
    assert.equal(q, p);
  });
});

describe("autoIngestCraftOutbox — Wave 4 (explicit env objects only)", () => {
  function envFor(outbox, extra = {}) {
    return { AGENT_CRAFT_AR_OUTBOX_PATH: outbox, ...extra };
  }

  it("takes at most one parameter (no trust parameter can exist)", () => {
    assert.ok(autoIngestCraftOutbox.length <= 1, `arity ${autoIngestCraftOutbox.length}`);
  });

  it("disabled: AGENT_RECALL_CRAFT_AUTO_INGEST=0 does nothing", async () => {
    await inRoot("ar-craft-auto-disabled-", async (root) => {
      await seed();
      const outbox = path.join(root, "outbox.jsonl");
      fs.writeFileSync(outbox, equalLengthDeliveredLines(2).text, "utf-8");
      const r = await autoIngestCraftOutbox(envFor(outbox, { AGENT_RECALL_CRAFT_AUTO_INGEST: "0" }));
      assert.equal(r.status, "disabled");
      assert.equal(countLines(alphaLedgerPath(root)), 0);
      assert.equal(fs.existsSync(path.join(root, "craft-ingest")), false);
    });
  });

  it("no-outbox: missing path → no-outbox and no craft-ingest directory is created", async () => {
    await inRoot("ar-craft-auto-none-", async (root) => {
      const outbox = path.join(root, "nope", "ar-outbox.jsonl");
      const r = await autoIngestCraftOutbox(envFor(outbox));
      assert.equal(r.status, "no-outbox");
      assert.equal(r.outbox, path.resolve(outbox));
      assert.equal(fs.existsSync(path.join(root, "craft-ingest")), false);
    });
  });

  it("empty: zero-byte outbox", async () => {
    await inRoot("ar-craft-auto-empty-", async (root) => {
      const outbox = path.join(root, "outbox.jsonl");
      fs.writeFileSync(outbox, "");
      const r = await autoIngestCraftOutbox(envFor(outbox));
      assert.equal(r.status, "empty");
      assert.equal(fs.existsSync(path.join(root, "craft-ingest")), false);
    });
  });

  it("skipped: the path is a directory", async () => {
    await inRoot("ar-craft-auto-dir-", async (root) => {
      const dir = path.join(root, "outbox-dir");
      fs.mkdirSync(dir);
      const r = await autoIngestCraftOutbox(envFor(dir));
      assert.equal(r.status, "skipped");
    });
  });

  it("ingested: a valid outbox is consumed untrusted; the outbox is byte-identical afterwards", async () => {
    await inRoot("ar-craft-auto-ok-", async (root) => {
      await seed();
      const outbox = path.join(root, "outbox.jsonl");
      fs.writeFileSync(outbox, equalLengthDeliveredLines(2).text, "utf-8");
      const bytes = snapshotBytes(outbox);
      const r = await autoIngestCraftOutbox(envFor(outbox));
      assert.equal(r.status, "ingested");
      assert.equal(r.summary.delivered, 2);
      assert.equal(r.summary.trust_independent_verifier, false);
      const r2 = await autoIngestCraftOutbox(envFor(outbox));
      assert.equal(r2.status, "ingested");
      assert.equal(r2.summary.duplicates, 2);
      assert.ok(snapshotBytes(outbox).equals(bytes));
    });
  });

  it("garbage content never throws and is counted invalid", async () => {
    await inRoot("ar-craft-auto-garbage-", async (root) => {
      const outbox = path.join(root, "outbox.jsonl");
      fs.writeFileSync(outbox, "garbage\n{not json\n\u0000\u0001binary\n");
      const r = await autoIngestCraftOutbox(envFor(outbox));
      assert.equal(r.status, "ingested");
      assert.equal(r.summary.invalid, 3);
      assert.equal(r.summary.failed, 0);
    });
  });

  it("a claimed-independent line only ever produces craft-self-report evidence", async () => {
    await inRoot("ar-craft-auto-indep-", async (root) => {
      await seed();
      const outbox = path.join(root, "outbox.jsonl");
      fs.writeFileSync(outbox, INDEP_VIOLATED() + "\n", "utf-8");
      // Even a hostile env carrying "trust-looking" keys cannot enable trust.
      const r = await autoIngestCraftOutbox(envFor(outbox, {
        AGENT_RECALL_TRUST_INDEPENDENT_VERIFIER: "1",
        AGENT_CRAFT_TRUST_INDEPENDENT_VERIFIER: "1",
      }));
      assert.equal(r.status, "ingested");
      assert.equal(r.summary.violated_adjudicated, 0);
      assert.equal(r.summary.violated_weak, 1);
      assert.equal(r.summary.independent_downgraded, 1);
      assert.equal(r.summary.trust_independent_verifier, false);
      assert.deepEqual(alphaEvidence(), ["recurred|craft-self-report:trust1"]);
    });
  });
});

// ---------------------------------------------------------------------------
// 8. Wave 4 — phantom / Rule Health recurrence basis
// ---------------------------------------------------------------------------
describe("diagnosePhantomRules — craft self-reports are not failures (Wave 4)", () => {
  const at = (d) => `2026-11-${d}T10:00:00Z`;

  it("delivered + only craft-self-report recurrences → holding, no rewrite_hint; an ordinary recurrence then flips it to failing", async () => {
    await inRoot("ar-craft-phantom1-", async () => {
      await writeCorrection("alpha", { ...ALPHA_RULE });
      await recordOutcome({ correction_id: ALPHA_RULE.id, project: "alpha", kind: "retrieved", at: at("05"), session_id: "s1" });
      await recordOutcome({
        correction_id: ALPHA_RULE.id, project: "alpha", kind: "recurred", at: at("06"),
        evidence: `${CRAFT_SELF_REPORT_PREFIX}sopA`, session_id: "craft:sopA",
      });
      // Raw on-disk counter still counts the self-report (recomputeCorrectionCounters untouched).
      assert.equal(readCorrections("alpha").find((r) => r.id === ALPHA_RULE.id).recurrence_count, 1);

      const d1 = diagnosePhantomRules();
      const f1 = d1.phantoms.find((p) => p.id === ALPHA_RULE.id);
      assert.ok(!f1 || f1.kind !== "failing", JSON.stringify(f1));
      assert.ok(!f1 || !f1.rewrite_hint);
      assert.ok(!d1.phantoms.some((p) => p.kind === "failing"));
      assert.equal(d1.health.failing, 0);
      assert.equal(d1.health.holding, 1);

      await recordOutcome({
        correction_id: ALPHA_RULE.id, project: "alpha", kind: "recurred", at: at("07"),
        evidence: `${OWNER_RECORRECTION_PREFIX} owner restated the rule`, session_id: "s2",
      });
      assert.equal(readCorrections("alpha").find((r) => r.id === ALPHA_RULE.id).recurrence_count, 2);
      const d2 = diagnosePhantomRules();
      const f2 = d2.phantoms.find((p) => p.id === ALPHA_RULE.id);
      assert.equal(f2.kind, "failing");
      assert.ok(f2.rewrite_hint && f2.rewrite_hint.length > 10);
      assert.equal(f2.recurrence_count, 2, "finding reports the raw on-disk count");
      assert.equal(d2.health.failing, 1);
      assert.equal(d2.health.holding, 0);
    });
  });

  it("a craft-independent-verifier recurrence alone → failing", async () => {
    await inRoot("ar-craft-phantom2-", async () => {
      await writeCorrection("alpha", { ...ALPHA_RULE });
      await recordOutcome({ correction_id: ALPHA_RULE.id, project: "alpha", kind: "retrieved", at: at("05"), session_id: "s1" });
      await recordOutcome({
        correction_id: ALPHA_RULE.id, project: "alpha", kind: "recurred", at: at("06"),
        evidence: `${CRAFT_INDEPENDENT_VERIFIER_PREFIX}sopB`, session_id: "craft:sopB",
      });
      const d = diagnosePhantomRules();
      const f = d.phantoms.find((p) => p.id === ALPHA_RULE.id);
      assert.equal(f.kind, "failing");
      assert.ok(f.rewrite_hint);
      assert.equal(d.health.failing, 1);
      assert.equal(readCorrections("alpha").find((r) => r.id === ALPHA_RULE.id).recurrence_count, 1);
    });
  });
});
