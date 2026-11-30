/**
 * session-start-user-rules.test.mjs — v3.6 Wave 2A (fix 2): session_start merges user-scope and project rules.
 *
 *  - every active P0 of both scopes is in `corrections` and in the rendered text, whatever the count (no cap);
 *  - user rules carry scope "user" and render as "(all projects)";
 *  - active P1s of both scopes are a compact advisory block: at most 10 and at most 1200 serialized chars (the first
 *    P1 always shown), the rest counted in `rules_more`, "retrieved" recorded only for the shown;
 *  - duplicates across scopes appear once (the user record wins); a P1 that restates a P0 is not shown;
 *  - "retrieved" outcomes land in each rule's own ledger, once per session/day;
 *  - pending user proposals are counted, their text never shown;
 *  - locally the user scope is read only with AGENT_RECALL_USER_RULES=1, and reading never creates user/;
 *  - the A/B OFF arm shows none of it and records nothing.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

import * as core from "../dist/index.js";

let base;
let n = 0;
const USER = core.USER_SCOPE_PROJECT;
const WHY = "The owner said so in chat after a bad incident last month.";
const WHEN = ["git", "push"];

const savedAb = { enabled: process.env.AR_AB_ENABLED, force: process.env.AR_AB_FORCE };
before(() => {
  base = fs.mkdtempSync(path.join(tmpdir(), "ar-ss-user-rules-"));
  // Hermetic: an ambient A/B experiment would put some sessions in the OFF arm.
  delete process.env.AR_AB_ENABLED;
  delete process.env.AR_AB_FORCE;
});
after(() => {
  fs.rmSync(base, { recursive: true, force: true });
  if (savedAb.enabled !== undefined) process.env.AR_AB_ENABLED = savedAb.enabled;
  if (savedAb.force !== undefined) process.env.AR_AB_FORCE = savedAb.force;
});

/** Fresh tenant root: `gated` = agent channel (owner gate on), `operator` = the owner's plain tenant scope. */
function tenant(defaultProject = "alpha") {
  const root = path.join(base, "tenants", `t${++n}`);
  fs.mkdirSync(root, { recursive: true });
  const sid = (n.toString(16) + "c3c3c3c3").slice(0, 8);
  return {
    root,
    gated: (fn) => core.withTenant({ root, sid, defaultProject, stageAgentCorrections: true }, fn),
    operator: (fn) => core.withTenant({ root, sid, defaultProject }, fn),
  };
}

/** A fresh LOCAL (non-tenant) root. */
function localRoot() {
  const root = path.join(base, "local", `l${++n}`);
  fs.mkdirSync(root, { recursive: true });
  return root;
}

/** A project slug no earlier test used (session_start's once-per-session guard is keyed by slug). */
const slugOf = (label) => `${label}-${++n}`;

async function withEnv(vars, fn) {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}
const local = (root, userRules, fn) => withEnv({ AGENT_RECALL_USER_RULES: userRules }, () => core.withRoot(root, fn));

let fileSeq = 0;
/** Write an active correction file straight to disk: `scope` "user" → <root>/user/corrections, else the project. */
function seed(root, { project, scope, severity = "p0", rule, id, date = "2026-11-01", context }) {
  const dir = scope === "user" ? path.join(root, "user", "corrections") : path.join(root, "projects", project, "corrections");
  fs.mkdirSync(dir, { recursive: true });
  const rid = id ?? `${date}-r${++fileSeq}`;
  const rec = {
    id: rid, date, severity, project: scope === "user" ? USER : project, rule, context: context ?? rule,
    tags: [], kind: "correction", weight: 1, active: true, proof_count: 1, proof_confidence: severity === "p0" ? 1 : 0.7,
    ...(scope === "user" ? { scope: "user" } : {}),
  };
  fs.writeFileSync(path.join(dir, `${date}--${rid}.json`), JSON.stringify(rec, null, 2));
  return rid;
}

/** A staged pending row on disk (what a proposal leaves behind). */
function seedPending(root, scope, project, rule) {
  const dir = scope === "user" ? path.join(root, "user", "corrections", "_pending") : path.join(root, "projects", project, "corrections", "_pending");
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  const id = `2026-11-01--staged-${++fileSeq}`;
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
    id, ts: now, last_seen: now, seen_count: 1, project: scope === "user" ? USER : project, kind: "correction",
    channel: "check_structured_unconfirmed", rule, context: `${rule}\n\nWhy: ${WHY}`, severity: "p0", reason: "awaiting the owner",
    provenance: { source: "test", mode: "told" }, ...(scope === "user" ? { scope: "user" } : {}),
  }, null, 2));
  return id;
}

function walk(dir, rel = "") {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const r = rel ? `${rel}/${e.name}` : e.name;
    return e.isDirectory() ? walk(path.join(dir, e.name), r) : [r];
  });
}
const snapshot = (dir) => Object.fromEntries(walk(dir).sort().map((f) => [f, fs.readFileSync(path.join(dir, f), "utf-8")]));

/** session_start result + its rendered text. */
async function start(project, opts = {}) {
  const res = await core.sessionStart({ project, ...(opts.mode ? { mode: opts.mode } : {}) });
  const text = core.renderSessionStart(res, opts.maxBytes ? { maxBytes: opts.maxBytes } : {});
  return { res, text };
}

/** Retrieved outcome rows for `id` in a ledger file. */
function retrievedRows(file, id) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    .filter((r) => r.kind === "retrieved" && r.correction_id === id);
}

describe("session_start — user rules apply in every project (hosted)", () => {
  const RULE = "Never force-push a shared branch without asking the owner first.";
  const t = tenant("alpha");

  before(async () => {
    const id = await t.gated(async () => {
      const res = await core.check({ goal: "record the push rule", confidence: "high", project: "alpha", human_correction: { rule: RULE, why: WHY, applies_when: WHEN, scope: "user" } });
      return res.correction_pending.id;
    });
    await t.operator(async () => {
      const out = await core.confirmPendingCorrection(USER, id);
      assert.equal(out.ok, true, out.reason);
    });
  });

  it("a user rule approved while working in project A is in project B's corrections (scope 'user') and text", async () => {
    await t.gated(async () => {
      const { res, text } = await start("beta");
      const c = res.corrections.find((x) => x.rule === RULE);
      assert.ok(c, JSON.stringify(res.corrections));
      assert.equal(c.scope, "user");
      assert.equal(c.severity, "p0");
      assert.ok(text.includes(`  [P0] (all projects) ${RULE}`), text);
    });
  });

  it("and in a never-used project C", async () => {
    await t.gated(async () => {
      const { res, text } = await start("gamma-never-used");
      assert.ok(res.corrections.some((x) => x.rule === RULE && x.scope === "user"));
      assert.ok(text.includes(`(all projects) ${RULE}`), text);
      assert.equal(res.empty_state, undefined, "a project with user rules is not empty");
    });
    assert.equal(fs.existsSync(path.join(t.root, "projects", "_user")), false);
  });

  it("a project rule carries no scope and no (all projects) mark", async () => {
    const PROJECT_RULE = "Never rename the billing table without a migration plan.";
    await t.operator(async () => {
      await core.check({ goal: "g", confidence: "high", project: "delta", human_correction: { rule: PROJECT_RULE, why: WHY, applies_when: ["db"] } });
    });
    await t.gated(async () => {
      const { res, text } = await start("delta");
      const c = res.corrections.find((x) => x.rule === PROJECT_RULE);
      assert.ok(c);
      assert.ok(!("scope" in c), "no scope key on a project rule");
      assert.ok(text.includes(`  [P0] ${PROJECT_RULE}`), text);
      assert.ok(!text.includes(`(all projects) ${PROJECT_RULE}`));
    });
  });
});

describe("session_start — tenant isolation", () => {
  it("B's session_start result and text contain nothing of A's user rules or proposals", async () => {
    const a = tenant("alpha");
    const b = tenant("alpha");
    const P0 = "Never deploy the zebra-quokka service without asking the owner first.";
    const P1 = "Prefer the zebra-quokka naming for new queue topics.";
    const STAGED = "Never rotate the zebra-quokka keys without asking the owner first.";
    await a.operator(async () => {
      await core.check({ goal: "g", confidence: "high", project: "alpha", human_correction: { rule: P0, why: WHY, applies_when: WHEN, scope: "user" } });
    });
    seed(a.root, { scope: "user", severity: "p1", rule: P1 });
    await a.gated(async () => {
      assert.equal((await core.check({ goal: "g", confidence: "high", project: "alpha", human_correction: { rule: STAGED, why: WHY, applies_when: WHEN, scope: "user" } })).correction_pending.status, "staged");
      const { res, text } = await start("alpha");
      assert.ok(text.includes(P0) && text.includes(P1), "A itself sees its user rules");
      assert.ok(!text.includes(STAGED), "A never sees staged text");
      assert.equal(res.pending_corrections?.count, 1);
    });

    for (const scope of [b.gated, b.operator]) {
      await scope(async () => {
        for (const project of ["alpha", "beta"]) {
          const { res, text } = await start(project);
          const all = JSON.stringify(res) + text;
          assert.ok(!all.includes("zebra-quokka"), `B/${project} leaks A's user rules: ${all.slice(0, 300)}`);
          assert.deepEqual(res.corrections, []);
          assert.equal(res.advisory_rules, undefined);
          assert.equal(res.pending_corrections, undefined);
        }
      });
    }
    assert.equal(fs.existsSync(path.join(b.root, "user")), false, "B has no user scope at all");
  });
});

describe("session_start — every P0 is shown", () => {
  it("25 P0s (20 project + 5 user): all 25 returned and rendered, in cards and full mode, also under a 2048-byte cap", async () => {
    const root = localRoot();
    const project = slugOf("many-p0");
    const rules = [];
    for (let i = 0; i < 20; i++) { const r = `Never touch module m${i} without a review by the owner.`; seed(root, { project, rule: r }); rules.push([r, false]); }
    for (let i = 0; i < 5; i++) { const r = `Never ship feature f${i} without a changelog entry.`; seed(root, { scope: "user", rule: r }); rules.push([r, true]); }

    await local(root, "1", async () => {
      for (const mode of ["cards", "full"]) {
        for (const maxBytes of [undefined, 2048]) {
          const { res, text } = await start(project, { mode, maxBytes });
          assert.equal(res.corrections.length, 25, `${mode}: ${res.corrections.length} P0s returned`);
          assert.ok(res.corrections.every((c) => c.severity === "p0"));
          for (const [r, user] of rules) {
            const c = res.corrections.find((x) => x.rule === r);
            assert.ok(c, `${mode}: ${r} missing from corrections`);
            assert.equal(c.scope, user ? "user" : undefined);
            assert.ok(text.includes(`  [P0] ${user ? "(all projects) " : ""}${r}`), `${mode} cap ${maxBytes}: ${r} missing from the text`);
          }
          if (maxBytes && Buffer.byteLength((await start(project, { mode })).text) > maxBytes) assert.match(text, /payload cut/, "the cap applied, the P0s stayed");
        }
      }
    });
  });

  it("without user rules, more than 10 project P0s are all returned too (the old cap of 10 is gone)", async () => {
    const root = localRoot();
    const project = slugOf("p0-12");
    for (let i = 0; i < 12; i++) seed(root, { project, rule: `Never edit generated file g${i} by hand.` });
    await local(root, undefined, async () => {
      const { res, text } = await start(project);
      assert.equal(res.corrections.length, 12);
      assert.equal((text.match(/^ {2}\[P0\] /gm) ?? []).length, 12);
    });
  });
});

describe("session_start — advisory (P1) rules", () => {
  it("14 P1s (10 project + 4 user) → 10 shown, rules_more 4, and the '+4 more' line", async () => {
    const root = localRoot();
    const project = slugOf("many-p1");
    seed(root, { project, rule: "Never push without asking." });
    for (let i = 0; i < 10; i++) seed(root, { project, severity: "p1", rule: `Prefer helper h${i} over inline code.`, context: `Prefer helper h${i} over inline code. Long context that must never reach the advisory block at all.` });
    for (let i = 0; i < 4; i++) seed(root, { scope: "user", severity: "p1", rule: `Prefer short commit subject s${i}.` });

    await local(root, "1", async () => {
      for (const mode of ["cards", "full"]) {
        const { res, text } = await start(project, { mode });
        assert.equal(res.corrections.length, 1, "P1s never join the HARD RULES");
        assert.equal(res.advisory_rules.length, 10);
        assert.equal(res.rules_more, 4);
        for (const r of res.advisory_rules) {
          assert.equal(r.severity, "p1");
          assert.ok(!("context" in r), "rule only, no context");
          assert.ok(text.includes(`  [P1] ${r.scope === "user" ? "(all projects) " : ""}${r.rule}`), r.rule);
        }
        const lines = text.split("\n");
        const head = lines.indexOf("📎 Advisory rules (P1: follow unless the owner says otherwise):");
        assert.ok(head > lines.findIndex((l) => l.startsWith("⛔ HARD RULES")), "right after the HARD RULES");
        assert.equal(lines[head + 11], "  … +4 more advisory rules not shown");
        assert.ok(!text.includes("Long context that must never"), "no context in the text");
      }
    });
  });

  it("10 P1s of ~280 chars → the 1200-char advisory budget shows fewer, counts the rest, records 'retrieved' only for the shown", async () => {
    const root = localRoot();
    const project = slugOf("long-p1");
    const p0 = seed(root, { project, rule: "Never push without asking." });
    const ids = [];
    const ruleOf = new Map();
    for (let i = 0; i < 10; i++) {
      const rule = `Prefer variant v${i} of the long advisory guidance: `.padEnd(280, `keep diffs small and focused on topic t${i} `).slice(0, 280).trimEnd() + ".";
      assert.ok(rule.length >= 270 && rule.length <= 281, `setup: rule ${rule.length} chars`);
      const id = seed(root, { project, severity: "p1", rule });
      ids.push(id);
      ruleOf.set(id, rule);
    }
    const ledger = path.join(root, "projects", project, "corrections", "_outcomes.jsonl");

    await local(root, undefined, async () => {
      const { res, text } = await start(project);
      await core.flushAllBookkeeping?.();
      assert.equal(res.corrections.length, 1, "the P0 is untouched by the advisory budget");
      const shown = res.advisory_rules;
      assert.ok(shown.length >= 1 && shown.length < 10, `budget must cut the block: ${shown.length} shown`);
      const serialized = JSON.stringify(shown).length;
      assert.ok(serialized <= 1200, `serialized advisory_rules ${serialized} chars must be ≤1200`);
      assert.equal(res.rules_more, 10 - shown.length, "every P1 not shown is counted");
      for (const r of shown) assert.equal(r.rule, ruleOf.get(r.id), "shown whole, rule only");
      // Greedy in rank order: no P1 left out would have fit next to the shown block (+1 for its comma).
      const unshown = ids.filter((id) => !shown.some((r) => r.id === id));
      const smallest = Math.min(...unshown.map((id) => JSON.stringify({ id, severity: "p1", rule: ruleOf.get(id) }).length));
      assert.ok(serialized + 1 + smallest > 1200, `a left-out P1 (${smallest} chars) would have fit in ${serialized}`);

      const lines = text.split("\n");
      const head = lines.indexOf("📎 Advisory rules (P1: follow unless the owner says otherwise):");
      assert.ok(head >= 0, text);
      assert.equal(lines.slice(head + 1).filter((l) => l.startsWith("  [P1] ")).length, shown.length);
      assert.equal(lines[head + shown.length + 1], `  … +${res.rules_more} more advisory rules not shown`);

      const shownIds = new Set(shown.map((r) => r.id));
      for (const id of ids) assert.equal(retrievedRows(ledger, id).length, shownIds.has(id) ? 1 : 0, `retrieved for ${id} (shown: ${shownIds.has(id)})`);
      assert.equal(retrievedRows(ledger, p0).length, 1, "the P0 is recorded as before");
    });
  });

  it("a single P1 larger than the whole 1200-char budget is still shown (the first P1 is always admitted)", async () => {
    const root = localRoot();
    const project = slugOf("huge-p1");
    seed(root, { project, rule: "Never push without asking." });
    // A hand-edited record: the rule is bounded to 400 chars at display, so the size comes from a long id
    // (kept out of the file name).
    const dir = path.join(root, "projects", project, "corrections");
    const hugeId = `2026-11-02-${"hand-edited-advisory-".repeat(50)}`;
    const rule = "Prefer the documented migration path. ".repeat(12).trim();
    fs.writeFileSync(path.join(dir, "2026-11-02--huge.json"), JSON.stringify({
      id: hugeId, date: "2026-11-02", severity: "p1", project, rule, context: rule,
      tags: [], kind: "correction", weight: 1, active: true, proof_count: 3, proof_confidence: 0.95,
    }, null, 2));

    await local(root, undefined, async () => {
      const { res, text } = await start(project);
      assert.equal(res.advisory_rules.length, 1);
      assert.equal(res.advisory_rules[0].id, hugeId);
      assert.ok(JSON.stringify(res.advisory_rules).length > 1200, "setup: this one P1 alone exceeds the budget");
      assert.equal(res.rules_more, undefined);
      assert.ok(text.includes("📎 Advisory rules"), text);
      assert.ok(!text.includes("more advisory rules not shown"));
    });

    // With a lower-ranked P1 behind it, that one does not fit and is counted, never dropped silently.
    const project2 = slugOf("huge-p1-plus");
    const dir2 = path.join(root, "projects", project2, "corrections");
    fs.mkdirSync(dir2, { recursive: true });
    fs.writeFileSync(path.join(dir2, "2026-11-02--huge.json"), JSON.stringify({
      id: hugeId, date: "2026-11-02", severity: "p1", project: project2, rule, context: rule,
      tags: [], kind: "correction", weight: 1, active: true, proof_count: 3, proof_confidence: 0.95,
    }, null, 2));
    seed(root, { project: project2, severity: "p1", rule: "Prefer short commit subjects.", date: "2026-10-01" });
    await local(root, undefined, async () => {
      const { res, text } = await start(project2);
      assert.deepEqual(res.advisory_rules.map((r) => r.id), [hugeId]);
      assert.equal(res.rules_more, 1);
      assert.ok(text.includes("  … +1 more advisory rules not shown"), text);
    });
  });

  it("no P1 → advisory_rules and rules_more are absent (not empty)", async () => {
    const root = localRoot();
    const project = slugOf("no-p1");
    seed(root, { project, rule: "Never push without asking." });
    await local(root, undefined, async () => {
      const { res, text } = await start(project);
      assert.ok(!("advisory_rules" in res) && !("rules_more" in res), JSON.stringify(Object.keys(res)));
      assert.ok(!text.includes("📎"));
    });
  });

  it("the same rule in both scopes appears once, tagged user; a P1 that duplicates a P0 is not shown", async () => {
    const root = localRoot();
    const project = slugOf("dupes");
    const SAME = "Never merge to main without a green build.";
    const projectId = seed(root, { project, rule: SAME });
    const userId = seed(root, { scope: "user", rule: SAME });
    const P1_SAME = "Never merge to main without a green build!"; // same distilled identity as the P0
    seed(root, { project, severity: "p1", rule: P1_SAME });
    seed(root, { scope: "user", severity: "p1", rule: "Prefer rebase over merge commits." });
    seed(root, { project, severity: "p1", rule: "Prefer rebase over merge commits" }); // duplicates the user P1

    await local(root, "1", async () => {
      const { res, text } = await start(project);
      const hits = res.corrections.filter((c) => c.rule === SAME);
      assert.equal(hits.length, 1, JSON.stringify(res.corrections));
      assert.equal(hits[0].scope, "user");
      assert.equal(hits[0].id, userId);
      assert.ok(!res.corrections.some((c) => c.id === projectId));
      assert.equal((text.match(/Never merge to main without a green build/g) ?? []).length, 1, text);
      assert.ok(text.includes(`  [P0] (all projects) ${SAME}`));

      assert.deepEqual(res.advisory_rules.map((r) => [r.rule, r.scope]), [["Prefer rebase over merge commits.", "user"]]);
      assert.equal(res.rules_more, undefined);
    });
  });
});

describe("session_start — retrieved outcomes go to each rule's own ledger", () => {
  it("user rules → user/corrections/_outcomes.jsonl, project rules → the project's ledger, once on a repeated call", async () => {
    const root = localRoot();
    const project = slugOf("outcomes");
    const p0Project = seed(root, { project, rule: "Never push without asking." });
    const p1Project = seed(root, { project, severity: "p1", rule: "Prefer small pull requests." });
    const p0User = seed(root, { scope: "user", rule: "Never publish a package without the owner." });
    const p1User = seed(root, { scope: "user", severity: "p1", rule: "Prefer plain English in docs." });
    const projectLedger = path.join(root, "projects", project, "corrections", "_outcomes.jsonl");
    const userLedger = path.join(root, "user", "corrections", "_outcomes.jsonl");

    await local(root, "1", async () => {
      await start(project);
      await core.flushAllBookkeeping?.();
      await start(project);
      await core.flushAllBookkeeping?.();
    });
    for (const id of [p0Project, p1Project]) {
      assert.equal(retrievedRows(projectLedger, id).length, 1, `project ledger: ${id}`);
      assert.equal(retrievedRows(userLedger, id).length, 0);
    }
    for (const id of [p0User, p1User]) {
      assert.equal(retrievedRows(userLedger, id).length, 1, `user ledger: ${id}`);
      assert.equal(retrievedRows(projectLedger, id).length, 0);
      assert.equal(retrievedRows(userLedger, id)[0].project, USER);
    }
    assert.equal(fs.existsSync(path.join(root, "projects", "_user")), false);
  });
});

describe("session_start — pending user proposals are counted, never shown", () => {
  it("hosted agent channel: a staged user proposal is in the pending count, its text is absent", async () => {
    const t = tenant("alpha");
    const RULE = "Never close a customer ticket without the owner reading it first.";
    await t.gated(async () => {
      const res = await core.check({ goal: "g", confidence: "high", project: "alpha", human_correction: { rule: RULE, why: WHY, applies_when: ["support"], scope: "user" } });
      const id = res.correction_pending.id;
      for (const project of ["alpha", "beta"]) {
        const { res: ss, text } = await start(project);
        assert.equal(ss.pending_corrections?.count, 1, project);
        assert.deepEqual(ss.pending_corrections.ids, [id]);
        assert.ok(!JSON.stringify(ss).includes("customer ticket") && !text.includes("customer ticket"), "no staged text");
        assert.match(text, /⏳ 1 proposed correction awaits the owner's confirmation/);
      }
    });
  });

  it("local: project and user proposals add up; ids stay capped at 3", async () => {
    const root = localRoot();
    const project = slugOf("pending");
    for (let i = 0; i < 2; i++) seedPending(root, "project", project, `Never drop table t${i} in production.`);
    for (let i = 0; i < 3; i++) seedPending(root, "user", project, `Never email customer list c${i} externally.`);
    await local(root, "1", async () => {
      const { res, text } = await start(project);
      assert.equal(res.pending_corrections.count, 5);
      assert.equal(res.pending_corrections.ids.length, 3);
      assert.ok(!text.includes("customer list") && !text.includes("drop table"));
    });
  });
});

describe("session_start — local opt-in", () => {
  it("without AGENT_RECALL_USER_RULES an existing user/ directory is ignored and left untouched", async () => {
    const root = localRoot();
    const project = slugOf("optin");
    seed(root, { project, rule: "Never push without asking." });
    seed(root, { scope: "user", rule: "Never publish a package without the owner." });
    seed(root, { scope: "user", severity: "p1", rule: "Prefer plain English in docs." });
    seedPending(root, "user", project, "Never email the customer list externally.");
    const before = snapshot(path.join(root, "user"));

    await local(root, undefined, async () => {
      assert.equal(core.userScopeEnabled(), false);
      const { res, text } = await start(project);
      assert.deepEqual(res.corrections.map((c) => c.rule), ["Never push without asking."]);
      assert.equal(res.advisory_rules, undefined);
      assert.equal(res.pending_corrections, undefined);
      assert.ok(!text.includes("publish a package") && !text.includes("plain English") && !text.includes("(all projects)"));
      await core.flushAllBookkeeping?.();
    });
    assert.deepEqual(snapshot(path.join(root, "user")), before, "user/ is byte-for-byte unchanged");
  });

  it("with AGENT_RECALL_USER_RULES=1 on a store with no user/, reading never creates it", async () => {
    const root = localRoot();
    const project = slugOf("nocreate");
    seed(root, { project, rule: "Never push without asking." });
    await local(root, "1", async () => {
      await start(project);
      await start(project, { mode: "full" });
      await core.flushAllBookkeeping?.();
    });
    assert.equal(fs.existsSync(path.join(root, "user")), false);
  });
});

describe("session_start — A/B OFF arm", () => {
  // 2026-11-28: P0 hard rules (both scopes) are never suppressed by the experiment; P1 advisory surfaces are.
  it("P0 hard rules of both scopes stay; advisory_rules and rules_more are absent; 'retrieved' is recorded only for the shown P0s", async () => {
    const root = localRoot();
    const project = slugOf("ab-off");
    seed(root, { project, rule: "Never push without asking." });
    for (let i = 0; i < 12; i++) seed(root, { project, severity: "p1", rule: `Prefer helper h${i} over inline code.` });
    seed(root, { scope: "user", rule: "Never publish a package without the owner." });
    seed(root, { scope: "user", severity: "p1", rule: "Prefer plain English in docs." });

    await withEnv({ AR_AB_ENABLED: "1", AR_AB_FORCE: "off" }, () => local(root, "1", async () => {
      const { res, text } = await start(project);
      assert.equal(res.ab_arm, "off");
      assert.deepEqual(res.corrections.map((c) => c.severity), ["p0", "p0"]);
      assert.ok(text.includes("Never push without asking.") && text.includes("Never publish a package without the owner."), "P0s of both scopes rendered");
      assert.ok(!("advisory_rules" in res) && !("rules_more" in res));
      assert.ok(!text.includes("Prefer helper") && !text.includes("Prefer plain English") && !text.includes("📎"));
      await core.flushAllBookkeeping?.();
    }));
    const retrievedIn = (file) => !fs.existsSync(file) ? [] : fs.readFileSync(file, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((o) => o.kind === "retrieved");
    assert.equal(retrievedIn(path.join(root, "user", "corrections", "_outcomes.jsonl")).length, 1, "the user-scope P0 shown is recorded");
    assert.equal(retrievedIn(path.join(root, "projects", project, "corrections", "_outcomes.jsonl")).length, 1, "only the project P0, never the 12 suppressed P1s");
  });
});
