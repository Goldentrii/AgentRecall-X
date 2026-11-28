/**
 * user-scope-rules.test.mjs — v3.6 Wave 2A: rules that apply in EVERY project of one memory.
 *
 * A user rule is addressed ONLY by check()'s human_correction.scope "user" (and the owner's
 * confirmPendingCorrection(USER_SCOPE_PROJECT, id)); it lives under <root>/user/corrections/ and nowhere
 * else. A tool's `project` argument can never address it, the owner gate applies to it exactly as to a
 * project rule, tenants never see each other's user rules, and scope "project" / no scope behave as before.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

import * as core from "../dist/index.js";

let base;
let n = 0;
const RULE = "Never force-push a shared branch without asking the owner first.";
const WHY = "The owner said in chat that a force-push lost a teammate's work last month.";
const WHEN = ["git", "push"];
const USER = core.USER_SCOPE_PROJECT;

/** Fresh tenant root: `gated` = agent channel (owner gate on), `operator` = the owner's plain tenant scope. */
function tenant(defaultProject = "alpha") {
  const root = path.join(base, "tenants", `t${++n}`);
  fs.mkdirSync(root, { recursive: true });
  const sid = (n.toString(16) + "b2b2b2b2").slice(0, 8);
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

/** Run fn with AGENT_RECALL_USER_RULES set to `value` (undefined = unset), restoring it afterwards. */
async function withUserRulesEnv(value, fn) {
  const prev = process.env.AGENT_RECALL_USER_RULES;
  if (value === undefined) delete process.env.AGENT_RECALL_USER_RULES;
  else process.env.AGENT_RECALL_USER_RULES = value;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.AGENT_RECALL_USER_RULES;
    else process.env.AGENT_RECALL_USER_RULES = prev;
  }
}

const propose = (extra = {}, project = "alpha") =>
  core.check({
    goal: "record what the owner said about pushing",
    confidence: "high",
    project,
    human_correction: { rule: RULE, why: WHY, applies_when: WHEN, ...extra },
  });

/** Every file under `dir`, as forward-slash paths relative to `dir`. */
function walk(dir, rel = "") {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const r = rel ? `${rel}/${e.name}` : e.name;
    return e.isDirectory() ? walk(path.join(dir, e.name), r) : [r];
  });
}

/** Path + content of every file under `dir` — a byte-level snapshot. */
function snapshot(dir) {
  return Object.fromEntries(walk(dir).sort().map((f) => [f, fs.readFileSync(path.join(dir, f), "utf-8")]));
}

before(() => { base = fs.mkdtempSync(path.join(tmpdir(), "ar-user-scope-")); });
after(() => fs.rmSync(base, { recursive: true, force: true }));

describe("user scope — owner gate (a), activation (b), containment (c)", () => {
  const t = tenant("alpha");
  let id;

  it("(a) agent channel: scope 'user' proposed in project alpha is staged under user/corrections/_pending, not active, and cannot be confirmed by the agent", async () => {
    await t.gated(async () => {
      const res = await propose({ scope: "user" });
      assert.equal(res.project, "alpha", "check itself still runs for the resolved project");
      assert.equal(res.correction_pending?.status, "staged");
      assert.equal(res.correction_pending.scope, "user");
      assert.match(res.correction_pending.agent_instruction, /ALL projects/);
      assert.doesNotMatch(res.correction_pending.agent_instruction, /re-call check\(\)/);
      id = res.correction_pending.id;
      assert.ok(id);

      const file = path.join(t.root, "user", "corrections", "_pending", `${id}.json`);
      assert.ok(fs.existsSync(file), "the staged row lives under <root>/user/corrections/_pending/");
      const rows = await core.listPendingCorrections(USER);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].scope, "user");
      assert.equal(rows[0].channel, "check_structured_unconfirmed");
      assert.ok(core.readStagedProposal(rows[0]), "a complete, approvable proposal");

      assert.deepEqual(core.readCorrections(USER), [], "not active in the user scope");
      assert.deepEqual(core.readCorrections("alpha"), [], "and not in the project");
      assert.deepEqual(await core.listPendingCorrections("alpha"), [], "not staged in the project either");

      const out = await core.confirmPendingCorrection(USER, id);
      assert.equal(out.ok, false);
      assert.match(out.reason, /owner|operator/i);
      assert.deepEqual(core.readCorrections(USER), []);
      assert.equal((await core.listPendingCorrections(USER)).length, 1, "the proposal is still waiting");
    });
  });

  it("(b) owner scope: confirmPendingCorrection(USER_SCOPE_PROJECT, id) activates it in user/corrections", async () => {
    await t.operator(async () => {
      // The project's own pending store does not hold it.
      const wrong = await core.confirmPendingCorrection("alpha", id);
      assert.equal(wrong.ok, false);
      assert.match(wrong.reason, /not found/i);

      const out = await core.confirmPendingCorrection(USER, id);
      assert.equal(out.ok, true, out.reason);
      assert.ok(out.correction_id, "a new active record is reported by id");
      assert.equal(out.merged, undefined);

      const active = core.readCorrections(USER);
      assert.equal(active.length, 1);
      assert.equal(active[0].scope, "user");
      assert.equal(active[0].project, USER);
      assert.equal(active[0].id, out.correction_id);
      assert.ok(active[0].context.startsWith(RULE) && active[0].context.includes(WHY));
      assert.deepEqual(active[0].applies_when, WHEN);
      assert.deepEqual(await core.listPendingCorrections(USER), [], "the staged row is gone");
      assert.deepEqual(core.readCorrections("alpha"), [], "the project ledger is untouched");

      const onDisk = walk(path.join(t.root, "user", "corrections")).filter((f) => f.endsWith(".json") && !f.includes("/"));
      assert.equal(onDisk.length, 1, `one active record file under user/corrections: ${onDisk}`);
    });
  });

  it("(c) every file in the tenant is under user/corrections/ or one of project alpha's own non-correction files", () => {
    const files = walk(t.root);
    assert.ok(files.length > 0);
    const stray = files.filter((f) => {
      if (f.startsWith("user/corrections/")) return false;
      if (f.startsWith("projects/alpha/") && !f.startsWith("projects/alpha/corrections/")) return false;
      // check() on alpha records one lifecycle counter row; it must never be attributed to the user scope.
      if (f.startsWith("telemetry/")) return false;
      return true;
    });
    assert.deepEqual(stray, [], "no file outside user/corrections/ and alpha's own files");
    for (const f of files.filter((x) => x.startsWith("telemetry/"))) {
      const text = fs.readFileSync(path.join(t.root, f), "utf-8");
      assert.ok(!text.includes(USER), `${f} attributes nothing to the user-scope sentinel`);
      assert.ok(!text.includes("force-push"), `${f} holds no rule text`);
    }
    assert.equal(fs.existsSync(path.join(t.root, "projects", "_user")), false, "no projects/_user");
    assert.equal(fs.existsSync(path.join(t.root, "projects", "user")), false, "no projects/user");
    assert.equal(fs.existsSync(path.join(t.root, "projects", "alpha", "corrections")), false, "alpha got no correction files");
    // The user scope holds corrections only.
    assert.deepEqual(fs.readdirSync(path.join(t.root, "user")), ["corrections"]);
  });
});

describe("user scope — tenant isolation (d)", () => {
  it("tenant B reads no user rule and no pending row of tenant A, and B's tree holds none of A's text", async () => {
    const a = tenant("alpha");
    const b = tenant("alpha");
    const secret = "Never deploy the zebra-quokka service without asking the owner first.";
    const pendingRule = "Never rotate the zebra-quokka keys without asking the owner first.";
    await a.operator(async () => {
      const res = await propose({ rule: secret, scope: "user" });
      assert.equal(res.correction_gate_rejected, undefined);
      assert.equal(core.readCorrections(USER).length, 1);
    });
    await a.gated(async () => {
      assert.equal((await propose({ rule: pendingRule, scope: "user" })).correction_pending.status, "staged");
    });

    await b.operator(async () => {
      assert.deepEqual(core.readCorrections(USER), []);
      assert.deepEqual(await core.listPendingCorrections(USER), []);
      // B working normally (its own check with an action) never surfaces A's user rule.
      const res = await core.check({ goal: "deploy the service", confidence: "high", project: "alpha", action_description: "deploy the zebra-quokka service" });
      assert.ok(!JSON.stringify(res).includes("zebra-quokka service without"), "no A rule in B's check result");
    });
    await b.gated(async () => {
      assert.deepEqual(core.readCorrections(USER), []);
      assert.deepEqual(await core.listPendingCorrections(USER), []);
    });

    for (const f of walk(b.root)) {
      const text = fs.readFileSync(path.join(b.root, f), "utf-8");
      assert.ok(!text.includes("zebra-quokka service") && !text.includes("zebra-quokka keys"), `B's ${f} holds no A text`);
    }
    assert.equal(fs.existsSync(path.join(b.root, "user")), false, "B has no user scope at all");
  });
});

describe("user scope — a tool's project argument cannot address it (e)", () => {
  it("'_user', '../user', '..\\\\user', 'user/corrections' cannot read or write user/; a real project 'user' is ordinary", async () => {
    const t = tenant("alpha");
    const userRule = "Never merge a release branch without asking the owner first.";
    await t.operator(async () => {
      assert.equal((await propose({ rule: userRule, scope: "user" })).correction_gate_rejected, undefined);
      assert.equal(core.readCorrections(USER).length, 1, "a user rule is on disk");
    });
    const userDir = path.join(t.root, "user");
    const before = snapshot(userDir);

    const bad = ["_user", "../user", "..\\user", "user/corrections"];
    const probe = async () => {
      for (const p of bad) {
        // write: refused before anything is stored
        await assert.rejects(
          core.check({ goal: "g", confidence: "high", project: p, human_correction: { rule: "Never ship on Fridays without asking the owner first.", why: "The owner said so in chat.", applies_when: ["release"] } }),
          /Invalid project slug/, `check write with project ${JSON.stringify(p)}`,
        );
        // string form (staging path) refused too
        await assert.rejects(
          core.check({ goal: "g", confidence: "high", project: p, human_correction: "never ship on fridays without asking the owner first" }),
          /Invalid project slug/,
        );
        // read: action matching through that project is refused, so the user rule cannot be read through it
        await assert.rejects(
          core.check({ goal: "merge the release", confidence: "high", project: p, action_description: "merge the release branch" }),
          /Invalid project slug/, `check read with project ${JSON.stringify(p)}`,
        );
        // recall through that project either refuses or returns nothing of the user rule
        let recalled = "";
        try { recalled = JSON.stringify(await core.smartRecall({ query: "merge release branch owner", project: p })); } catch { /* refused */ }
        assert.ok(!recalled.includes("release branch without"), `recall with project ${JSON.stringify(p)} does not read user/`);
      }
    };
    await t.operator(probe);
    await t.gated(probe);

    assert.deepEqual(snapshot(userDir), before, "user/ is byte-for-byte unchanged");
    assert.equal(fs.existsSync(path.join(t.root, "projects", "_user")), false);
    assert.equal(fs.existsSync(path.join(t.root, "projects", "usercorrections")), false);
    // Note: smartRecall sanitizes an unvalidated project ("../user" → "user") and may initialise an empty
    // palace for the ORDINARY project projects/user — pre-existing behaviour, unrelated to <root>/user.
    // What matters here: nothing the probe reached under projects/ received the user rule. (projects/alpha is
    // excluded: the rule was recorded while working in alpha, and check() logs it in alpha's alignment log.)
    for (const f of walk(path.join(t.root, "projects")).filter((x) => !x.startsWith("alpha/"))) {
      const text = fs.readFileSync(path.join(t.root, "projects", f), "utf-8");
      assert.ok(!text.includes("release branch without"), `projects/${f} holds no user-rule text`);
    }
    assert.equal(fs.existsSync(path.join(t.root, "projects", "user", "corrections")), false, "no correction reached projects/user");

    // A real project named "user" is an ordinary project under projects/user and shares nothing with the user scope.
    const projectRule = "Never rename the user table without asking the owner first.";
    await t.operator(async () => {
      const res = await propose({ rule: projectRule }, "user");
      assert.equal(res.project, "user");
      assert.equal(res.correction_gate_rejected, undefined);
      const own = core.readCorrections("user");
      assert.equal(own.length, 1);
      assert.equal(own[0].scope, undefined, "a project rule carries no scope");
      assert.ok(own[0].rule.includes("user table"));
      assert.ok(!own.some((c) => c.rule.includes("release branch")), "the project named user does not see the user rule");
      assert.ok(!core.readCorrections(USER).some((c) => c.rule.includes("user table")), "the user scope does not see the project rule");
      assert.ok(fs.existsSync(path.join(t.root, "projects", "user", "corrections")));
    });
    assert.deepEqual(snapshot(userDir), before, "writing to project 'user' never touched <root>/user");

    // With projects/user/corrections now on disk, 'user/corrections' as a project is still refused.
    await t.operator(async () => {
      await assert.rejects(core.check({ goal: "g", confidence: "high", project: "user/corrections", action_description: "merge the release branch" }), /Invalid project slug/);
    });
    assert.equal(fs.existsSync(path.join(t.root, "projects", "usercorrections")), false);
  });
});

describe("user scope — local store opt-in (f)", () => {
  it("without AGENT_RECALL_USER_RULES: refused, nothing stored, no user/ directory", async () => {
    const root = localRoot();
    await withUserRulesEnv(undefined, () => core.withRoot(root, async () => {
      assert.equal(core.userScopeEnabled(), false);
      const res = await propose({ scope: "user" });
      assert.equal(res.correction_pending?.status, "invalid_structured");
      assert.match(res.correction_pending.agent_instruction, /not enabled on this store/);
      assert.equal(res.correction_pending.scope, "user");
      assert.ok(res.correction_gate_rejected);
      assert.deepEqual(core.readCorrections("alpha"), [], "not silently written to the project instead");
      assert.deepEqual(await core.listPendingCorrections("alpha"), []);
      const out = await core.confirmPendingCorrection(USER, "2026-01-01--nope-000000");
      assert.equal(out.ok, false);
      assert.match(out.reason, /not enabled/);
    }));
    assert.equal(fs.existsSync(path.join(root, "user")), false, "no user/ directory created");
    assert.equal(fs.existsSync(path.join(root, "projects", "alpha", "corrections")), false);
  });

  it("with AGENT_RECALL_USER_RULES=1: activated directly under user/corrections/", async () => {
    const root = localRoot();
    await withUserRulesEnv("1", () => core.withRoot(root, async () => {
      assert.equal(core.userScopeEnabled(), true);
      const res = await propose({ scope: "user" });
      assert.equal(res.correction_gate_rejected, undefined);
      assert.equal(res.correction_pending, undefined, "the plain valid-structured path, as for a project rule");
      const active = core.readCorrections(USER);
      assert.equal(active.length, 1);
      assert.equal(active[0].scope, "user");
      assert.deepEqual(core.readCorrections("alpha"), []);
    }));
    const files = walk(path.join(root, "user"));
    assert.ok(files.length > 0 && files.every((f) => f.startsWith("corrections/")), `only user/corrections/: ${files}`);
    assert.equal(fs.existsSync(path.join(root, "projects", "alpha", "corrections")), false);
  });
});

describe("user scope — project scope unchanged, unknown scope refused (g)", () => {
  for (const [label, extra] of [["absent scope", {}], ["scope 'project'", { scope: "project" }]]) {
    it(`${label}: activates in the project exactly as before (local, user rules enabled)`, async () => {
      const root = localRoot();
      await withUserRulesEnv("1", () => core.withRoot(root, async () => {
        const res = await propose(extra);
        assert.equal(res.correction_pending, undefined);
        assert.equal(res.correction_gate_rejected, undefined);
        const own = core.readCorrections("alpha");
        assert.equal(own.length, 1);
        assert.equal(own[0].project, "alpha");
        assert.equal(own[0].scope, undefined);
        assert.ok(!("scope" in own[0]), "no scope field is written for a project rule");
        assert.deepEqual(core.readCorrections(USER), []);
      }));
      assert.equal(fs.existsSync(path.join(root, "user")), false);
    });

    it(`${label}: staged in the project's own _pending in an agent channel, as before`, async () => {
      const t = tenant("alpha");
      await t.gated(async () => {
        const res = await propose(extra);
        assert.equal(res.correction_pending?.status, "staged");
        assert.equal(res.correction_pending.scope, undefined);
        assert.doesNotMatch(res.correction_pending.agent_instruction, /ALL projects/);
        const rows = await core.listPendingCorrections("alpha");
        assert.equal(rows.length, 1);
        assert.equal(rows[0].scope, undefined);
        assert.deepEqual(await core.listPendingCorrections(USER), []);
      });
      await t.operator(async () => {
        const [row] = await core.listPendingCorrections("alpha");
        assert.equal((await core.confirmPendingCorrection("alpha", row.id)).ok, true);
        assert.equal(core.readCorrections("alpha").length, 1);
        assert.deepEqual(core.readCorrections(USER), []);
      });
      assert.equal(fs.existsSync(path.join(t.root, "user")), false);
    });
  }

  for (const bad of ["global", "User", "", 1]) {
    it(`unknown scope ${JSON.stringify(bad)} stores nothing (local and agent channel)`, async () => {
      const root = localRoot();
      await withUserRulesEnv("1", () => core.withRoot(root, async () => {
        const res = await propose({ scope: bad });
        assert.equal(res.correction_pending?.status, "invalid_structured");
        assert.match(res.correction_pending.agent_instruction, /"user".*"project"/);
        assert.match(res.correction_pending.agent_instruction, /Nothing was stored/);
        assert.equal(res.correction_pending.id, undefined);
        assert.deepEqual(core.readCorrections("alpha"), []);
        assert.deepEqual(core.readCorrections(USER), []);
        assert.deepEqual(await core.listPendingCorrections("alpha"), []);
        // reject with an unknown scope is refused too (it never reaches either pending store)
        const rej = await core.check({ goal: "g", confidence: "high", project: "alpha", human_correction: { pending_id: "x", resolution: "reject", scope: bad } });
        assert.equal(rej.correction_pending?.status, "invalid_structured");
      }));
      assert.equal(fs.existsSync(path.join(root, "user")), false);
      assert.equal(fs.existsSync(path.join(root, "projects", "alpha", "corrections")), false);

      const t = tenant("alpha");
      await t.gated(async () => {
        const res = await propose({ scope: bad });
        assert.equal(res.correction_pending?.status, "invalid_structured");
        assert.deepEqual(await core.listPendingCorrections("alpha"), []);
        assert.deepEqual(await core.listPendingCorrections(USER), []);
      });
      assert.equal(fs.existsSync(path.join(t.root, "user")), false);
      assert.equal(fs.existsSync(path.join(t.root, "projects", "alpha", "corrections")), false);
    });
  }
});

describe("user scope — duplicates merge (h)", () => {
  it("restating an active user rule (direct, then through the owner gate) folds into the one record", async () => {
    const t = tenant("alpha");
    await t.operator(async () => {
      await propose({ scope: "user" });
      await propose({ scope: "user" }, "beta"); // the same rule, said while working in another project
      const active = core.readCorrections(USER);
      assert.equal(active.length, 1, "one user rule, not two");
      assert.equal(active[0].proof_count, 2);
    });
    const id = await t.gated(async () => (await propose({ scope: "user", why: "The owner repeated it in a later chat." })).correction_pending.id);
    await t.operator(async () => {
      const out = await core.confirmPendingCorrection(USER, id);
      assert.equal(out.ok, true, out.reason);
      assert.equal(out.merged, true);
      const active = core.readCorrections(USER);
      assert.equal(active.length, 1);
      assert.equal(active[0].proof_count, 3);
      assert.equal(active[0].scope, "user");
      assert.deepEqual(await core.listPendingCorrections(USER), []);
    });
    const records = walk(path.join(t.root, "user", "corrections")).filter((f) => f.endsWith(".json") && !f.includes("/"));
    assert.equal(records.length, 1);
  });
});

describe("user scope — the owner's review calls never create it by looking (i)", () => {
  it("strict listing, a confirm and a reject of an unknown id on a tenant without a user scope create no user/ directory", async () => {
    const t = tenant("alpha");
    await t.operator(async () => {
      assert.deepEqual(await core.listPendingCorrections(USER, { strict: true }), []);
      const out = await core.confirmPendingCorrection(USER, "2026-11-28--nope-" + "0".repeat(32));
      assert.equal(out.ok, false);
      assert.match(out.reason, /not found/);
      const rej = await core.resolvePendingCorrection(USER, "2026-11-28--nope-" + "0".repeat(32), "reject", { reason: "owner" });
      assert.equal(rej.success, false);
    });
    assert.equal(fs.existsSync(path.join(t.root, "user")), false, "no user/ after looking");
    assert.deepEqual(walk(t.root), [], "and nothing else was written");
  });
});
