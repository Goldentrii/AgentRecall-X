/**
 * rule-quality-hold.test.mjs — R2-L5 rule quality FLAGS (flag-only, owner decision 2026-11-28).
 *
 * Active rules whose TEXT suggests they are not a lasting rule (the agent's own narration captured as a
 * "correction", a context-free evaluative fragment, a one-release version-bump decision) are FLAGGED for the
 * owner: diagnosePhantomRules reports class + rewrite hint, and health counts them once. Delivery to agents is
 * unchanged — a flagged rule renders exactly as on origin/main, everywhere. Nothing on disk is deleted or rewritten.
 * A rule the owner approved at /review (a well-formed authored_by) is never flagged.
 *
 * Fixture rules: the 3 observed bad examples (synthetic copies of 2026-11-28 store texts) and, as mirrors, the
 * independent reviewer's confirmed false positives — each must NOT be flagged.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

import * as core from "../dist/index.js";

const AGENT_SPEECH = "Before re-running the sweep, let me set up the decisive isolation test so we know which flag matters.";
const FRAGMENT = "A small version is enough.";
const VERSION_PIN = "Keep it a patch: 3.4.36.";
const GOOD_P0 = "Never push without explicit approval.";
const GOOD_P1 = "Prefer plain English in docs.";
const OWNER = { type: "token", id: "0123456789ab" };

let base;
let n = 0;
const savedAb = { enabled: process.env.AR_AB_ENABLED, force: process.env.AR_AB_FORCE };
before(() => {
  base = fs.mkdtempSync(path.join(tmpdir(), "ar-rule-quality-"));
  delete process.env.AR_AB_ENABLED;
  delete process.env.AR_AB_FORCE;
});
after(() => {
  fs.rmSync(base, { recursive: true, force: true });
  if (savedAb.enabled !== undefined) process.env.AR_AB_ENABLED = savedAb.enabled;
  if (savedAb.force !== undefined) process.env.AR_AB_FORCE = savedAb.force;
});

/** A legacy/imported active record written straight to disk, exactly as an import copies it. */
function seed(root, project, { severity, rule, extra = {} }) {
  const dir = path.join(root, "projects", project, "corrections");
  fs.mkdirSync(dir, { recursive: true });
  const id = `2026-10-0${++n % 9 + 1}-r${n}`;
  const rec = {
    id, date: "2026-10-01", severity, project, rule, context: rule, tags: [], kind: "correction",
    weight: severity === "p0" ? 1 : 0.7, active: true, proof_count: 1, ...extra,
  };
  const file = path.join(dir, `${id}.json`);
  fs.writeFileSync(file, JSON.stringify(rec, null, 2));
  return { id, file };
}

const rec = (rule, extra = {}) => ({ id: "x", date: "2026-10-01", severity: "p1", project: "p", rule, context: rule, tags: [], ...extra });
const structured = (rule) => rec(rule, { context: `${rule}${core.WHY_SEPARATOR}The owner said so.`, applies_when: ["deploy"] });

describe("ruleQualityFlag — the class table", () => {
  it("flags the three observed examples, each under its own class", () => {
    assert.equal(core.ruleQualityFlag(rec(AGENT_SPEECH)), "agent_speech");
    assert.equal(core.ruleQualityFlag(rec(FRAGMENT)), "fragment");
    assert.equal(core.ruleQualityFlag(rec(VERSION_PIN)), "version_pinned");
  });

  it("agent narration: English lead clause or not, and Chinese", () => {
    for (const r of [
      "Let me check the build logs first.",
      "I'll run the full suite on the VM before pushing.",
      "Now let me verify the hook output.",
      "I am going to rerun the gate with the fix.",
      "让我先检查一下构建日志。",
      "我先跑一下测试再说。",
    ]) assert.equal(core.ruleQualityFlag(rec(r)), "agent_speech", r);
  });

  it("reviewer-confirmed false positives are NOT flagged (version_pinned)", () => {
    for (const r of [
      "Never use log4j below 2.17.1 — patch immediately.",
      "Never publish 2.0.0 without owner approval.",
      "Do not bump past 4.0.0 until the migration lands.",
      "Release builds must use Xcode 15.4.0.",
    ]) assert.equal(core.ruleQualityFlag(rec(r)), null, r);
    // A structured record (why + applies_when) pinning a bump is the owner's stated policy: not flagged.
    assert.equal(core.ruleQualityFlag(structured(VERSION_PIN)), null);
  });

  it("reviewer-confirmed false positives are NOT flagged (agent_speech)", () => {
    for (const r of [
      "Before any deploy, let me review the diff — never deploy without that.",
      "I'll review every PR myself; never merge without me.",
      "部署前，让我先确认一下，不要直接上线。",
      "我先看看再决定，别自己动生产库。",
    ]) assert.equal(core.ruleQualityFlag(rec(r)), null, r);
    assert.equal(core.ruleQualityFlag(structured("Let me check the build logs first.")), null);
  });

  it("reviewer-confirmed false positives are NOT flagged (fragment)", () => {
    for (const r of [
      "This repo is PUBLIC.",
      "The staging DB is read-only.",
      "That endpoint is deprecated.",
    ]) assert.equal(core.ruleQualityFlag(rec(r)), null, r);
  });

  it("other real rules are NOT flagged (mirror cases)", () => {
    for (const r of [
      GOOD_P0,
      GOOD_P1,
      "Let me be clear: never push without asking.",
      "Ask before deploying to production.",
      "Require explicit approval before push",
      "Be brief.",
      "The API must be versioned under /v2.",
      "Use node version 20.11.1 in CI.",
      "Show BOTH Opus 4.7 and 4.8 in the table.",
      "Never dispatch sub-agents on Fable 5 — always pass an explicit model.",
      "Production IP is 203.0.113.7; never publish it.",
      "禁止在未经用户确认的情况下发布代码",
    ]) assert.equal(core.ruleQualityFlag(rec(r)), null, r);
  });

  it("a fragment with a why or applies_when is not a fragment", () => {
    assert.equal(core.ruleQualityFlag(rec(FRAGMENT, { context: `${FRAGMENT}${core.WHY_SEPARATOR}Owner prefers the smallest bump.` })), null);
    assert.equal(core.ruleQualityFlag(rec(FRAGMENT, { applies_when: ["release", "version"] })), null);
  });

  it("owner-approved (well-formed authored_by) is never flagged; a malformed authored_by does not exempt", () => {
    for (const r of [AGENT_SPEECH, FRAGMENT, VERSION_PIN]) {
      assert.equal(core.ruleQualityFlag(rec(r, { authored_by: OWNER })), null, r);
      assert.notEqual(core.ruleQualityFlag(rec(r, { authored_by: "token:0123456789ab" })), null, `string authored_by: ${r}`);
      assert.notEqual(core.ruleQualityFlag(rec(r, { authored_by: { type: "token" } })), null, `incomplete authored_by: ${r}`);
    }
  });

  it("error path: a malformed record (hand-edited / imported) is never flagged and never throws", () => {
    for (const bad of [
      { id: "x", rule: 42, context: null },
      { id: "x", rule: undefined },
      { id: "x", rule: FRAGMENT, context: 7, applies_when: "release" },
    ]) assert.equal(core.ruleQualityFlag(bad), null, JSON.stringify(bad));
  });

  it("follow-up: agent_speech hint is hedged; owner-gate-like sentences get that hint if flagged at all", () => {
    const HEDGED = "If this is the agent's narration, retract it; if it is your own gate, rewrite it as 'Wait for my review before …'";
    assert.equal(core.RULE_QUALITY_FLAGS.find((r) => r.kind === "agent_speech").hint, HEDGED);
    for (const r of [
      "I will check the invoice before anything is sent to a customer.",
      "Let me review every customer email before it is sent.",
    ]) assert.ok([null, "agent_speech"].includes(core.ruleQualityFlag(rec(r))), r);
  });

  it("follow-up: version_pinned skips ban clauses and examples (e.g. / arrows)", () => {
    for (const r of [
      "Never bump major without approval; we are on 3.6.0.",
      "Always bump the patch version, e.g. 1.2.3 → 1.2.4.",
      "Always bump the patch version: 1.2.3 -> 1.2.4.",
    ]) assert.equal(core.ruleQualityFlag(rec(r)), null, r);
  });

  it("follow-up: 别 only as a ban (别再/别自己/clause start); a limit word counts only next to the version", () => {
    assert.equal(core.ruleQualityFlag(rec("让我先检查一下特别的配置。")), "agent_speech");
    assert.equal(core.ruleQualityFlag(rec("我先看看日志，别再动配置。")), null);
    assert.equal(core.ruleQualityFlag(rec("Keep it a patch: 3.4.36, ship it after lunch.")), "version_pinned");
    assert.equal(core.ruleQualityFlag(rec("Keep the patch line at 2.17.1 or later.")), null);
  });

  it("every class has a rewrite hint", () => {
    const kinds = core.RULE_QUALITY_FLAGS.map((row) => row.kind);
    assert.deepEqual([...kinds].sort(), ["agent_speech", "fragment", "version_pinned"]);
    for (const row of core.RULE_QUALITY_FLAGS) assert.ok(row.hint.length > 20, row.kind);
  });
});

describe("session_start — flagged rules are delivered exactly as before (flag-only)", () => {
  for (const mode of ["full", "cards"]) it(`[${mode}] flagged P0/P1 render as HARD RULES / advisory rules; no notice; files untouched`, async () => {
    const root = path.join(base, `local-${++n}`);
    fs.mkdirSync(root, { recursive: true });
    const project = `rq-${n}`;
    const flaggedP1 = [
      seed(root, project, { severity: "p1", rule: AGENT_SPEECH }),
      seed(root, project, { severity: "p1", rule: FRAGMENT }),
      seed(root, project, { severity: "p1", rule: VERSION_PIN }),
    ];
    const flaggedP0 = seed(root, project, { severity: "p0", rule: `Always: ${VERSION_PIN}` });
    seed(root, project, { severity: "p0", rule: GOOD_P0 });
    seed(root, project, { severity: "p1", rule: GOOD_P1 });

    const res = await core.withRoot(root, () => core.sessionStart({ project, mode }));
    const text = core.renderSessionStart(res);

    assert.deepEqual(res.corrections.map((c) => c.rule).sort(), [`Always: ${VERSION_PIN}`, GOOD_P0].sort());
    assert.deepEqual((res.advisory_rules ?? []).map((c) => c.rule).sort(), [AGENT_SPEECH, FRAGMENT, VERSION_PIN, GOOD_P1].sort());
    for (const r of [AGENT_SPEECH, FRAGMENT, VERSION_PIN, GOOD_P0, GOOD_P1]) assert.ok(text.includes(r), `rendered: ${r}`);
    assert.equal(res.held_rules, undefined);
    assert.equal(res.flagged_rules, undefined);
    assert.ok(!/held for the owner|flagged for/i.test(text), "agents see no flag notice");
    assert.ok(fs.existsSync(flaggedP0.file) && flaggedP1.every((f) => fs.existsSync(f.file)), "nothing deleted");
  });

  it("[full] recognition still lists a flagged P0 among permissions (unchanged surface)", async () => {
    const root = path.join(base, `local-${++n}`);
    fs.mkdirSync(root, { recursive: true });
    const project = `rq-${n}`;
    seed(root, project, { severity: "p0", rule: `Always: ${VERSION_PIN}` });
    const res = await core.withRoot(root, () => core.sessionStart({ project, mode: "full" }));
    assert.ok(JSON.stringify(res.recognition ?? {}).includes(VERSION_PIN));
  });
});

describe("diagnosePhantomRules — flagged classes", () => {
  it("reports each flagged rule with id, text, class and hint; counted once (not also 'not yet surfaced')", async () => {
    const root = path.join(base, `local-${++n}`);
    fs.mkdirSync(root, { recursive: true });
    const project = `rq-${n}`;
    const a = seed(root, project, { severity: "p1", rule: AGENT_SPEECH });
    seed(root, project, { severity: "p1", rule: FRAGMENT });
    seed(root, project, { severity: "p1", rule: VERSION_PIN });
    seed(root, project, { severity: "p0", rule: GOOD_P0 });
    const diag = await core.withRoot(root, () => core.diagnosePhantomRules(Date.parse("2026-11-28T12:00:00Z")));
    const byRule = new Map(diag.phantoms.map((p) => [p.rule, p]));
    assert.equal(byRule.get(AGENT_SPEECH)?.kind, "agent_speech");
    assert.equal(byRule.get(AGENT_SPEECH)?.id, a.id);
    assert.equal(byRule.get(FRAGMENT)?.kind, "fragment");
    assert.equal(byRule.get(VERSION_PIN)?.kind, "version_pinned");
    for (const r of [AGENT_SPEECH, FRAGMENT, VERSION_PIN]) assert.ok(byRule.get(r)?.rewrite_hint, r);
    assert.equal(diag.health.flagged, 3);
    assert.equal(diag.health.total_active, 4);
    // All four have 0 retrievals; only the unflagged one is "not yet surfaced". The boxes partition total_active.
    assert.equal(diag.health.undelivered, 1);
    assert.equal(diag.health.holding + diag.health.failing + diag.health.undelivered + diag.health.flagged, diag.health.total_active);
  });
});
