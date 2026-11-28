/**
 * habits.test.mjs — v3.6 Wave 4: user/habits.json + deterministic habit induction (Mode C).
 *
 *  - storage invariants: imperative `do` ≤120 chars on one line, ≥2 cites, observed_days derived from distinct
 *    (day, project) pairs, path jailed in <root>/user, reads never create anything;
 *  - a single session repeating writes (one project, one day) can never induce a habit; cross-project evidence makes
 *    a candidate, cross-day evidence raises it to proposed;
 *  - the same rule active in ≥2 projects is proposed directly; repeated owner rejections make a negative candidate;
 *  - only the owner activates (agent channel refused); only active habits reach session_start, as imperative lines;
 *  - a retired habit is never proposed again; session_end returns the pending-habit count without blocking;
 *  - two tenants never see each other's habits; locally nothing happens without AGENT_RECALL_USER_RULES=1.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

import * as core from "../dist/index.js";

let base;
let n = 0;
const DAY1 = "2026-11-01";
const DAY2 = "2026-11-02";
const DAY3 = "2026-11-03";

const savedEnv = { enabled: process.env.AR_AB_ENABLED, force: process.env.AR_AB_FORCE, user: process.env.AGENT_RECALL_USER_RULES };
before(() => {
  base = fs.mkdtempSync(path.join(tmpdir(), "ar-habits-"));
  delete process.env.AR_AB_ENABLED;
  delete process.env.AR_AB_FORCE;
  delete process.env.AGENT_RECALL_USER_RULES;
});
after(() => {
  fs.rmSync(base, { recursive: true, force: true });
  for (const [k, env] of [["enabled", "AR_AB_ENABLED"], ["force", "AR_AB_FORCE"], ["user", "AGENT_RECALL_USER_RULES"]]) {
    if (savedEnv[k] !== undefined) process.env[env] = savedEnv[k];
  }
});

function tenant(defaultProject = "main") {
  const root = path.join(base, "tenants", `t${++n}`);
  fs.mkdirSync(root, { recursive: true });
  const sid = (n.toString(16) + "a7a7a7a7").slice(0, 8);
  return {
    root,
    gated: (fn) => core.withTenant({ root, sid, defaultProject, stageAgentCorrections: true }, fn),
    operator: (fn) => core.withTenant({ root, sid, defaultProject }, fn),
  };
}

let seq = 0;
function seedCorrection(root, project, rule, date = DAY1) {
  const dir = path.join(root, "projects", project, "corrections");
  fs.mkdirSync(dir, { recursive: true });
  const id = `${date}-c${++seq}`;
  fs.writeFileSync(path.join(dir, `${date}--${id}.json`), JSON.stringify({
    id, date, severity: "p0", project, rule, context: rule, tags: [], kind: "correction", weight: 1, active: true,
    proof_count: 1, proof_confidence: 1,
  }, null, 2));
  return id;
}

function card(updated, blockers, session = `s-${++seq}`) {
  return { updated: `${updated}T10:00:00.000Z`, session, goal: "Ship the release", open_decisions: [], blockers, next: "", pointers: [], last_session: "" };
}

function seedOwnerRejection(root, project, rule, ts) {
  const dir = path.join(root, "projects", project, "corrections", "_pending");
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, "_rejected.jsonl"), JSON.stringify({
    ts, project, id: `p-${++seq}`, rule, reason: "rejected by the owner (review page)", channel: "check_structured_unconfirmed",
  }) + "\n");
}

const habitsFile = (root) => path.join(root, "user", "habits.json");

describe("habits storage invariants", () => {
  it("boundImperative: one line, ≤120 chars, capitalised, visible cut", () => {
    const long = "always run the full test suite before pushing anything to the shared main branch, and also tell the owner what changed and why it changed";
    const s = core.boundImperative(`  - ${long}\nsecond line`);
    assert.ok(s.length <= core.HABIT_DO_MAX, s);
    assert.ok(!/\n/.test(s));
    assert.ok(s.startsWith("Always run"), s);
    assert.ok(s.endsWith("…"), s);
    assert.equal(core.boundImperative("   "), "");
  });

  it("normalizeHabit refuses <2 cites, an over-long or multi-line `do`, a bad status; recomputes observed_days", () => {
    const ok = {
      id: "h-0123456789ab", key: "k", do: "Run tests first.", scope: "user", cites: ["a", "b"], status: "proposed", sources: ["state_pattern"],
      observed_days: 99, observations: [{ day: DAY1, project: "a" }, { day: DAY1, project: "a" }, { day: DAY1, project: "b" }],
    };
    const h = core.normalizeHabit(ok);
    assert.ok(h);
    assert.equal(h.observed_days, 2, "derived from distinct (day, project) pairs, never trusted from disk");
    assert.equal(core.normalizeHabit({ ...ok, cites: ["a"] }), null);
    assert.equal(core.normalizeHabit({ ...ok, cites: ["a", "a"] }), null, "duplicate cites count once");
    assert.equal(core.normalizeHabit({ ...ok, do: "x".repeat(121) }), null);
    assert.equal(core.normalizeHabit({ ...ok, do: "a\nb" }), null);
    assert.equal(core.normalizeHabit({ ...ok, status: "enabled" }), null);
  });

  it("habitsPath is <root>/user/habits.json; reading creates nothing", async () => {
    const t = tenant();
    await t.gated(async () => {
      assert.equal(core.habitsPath(), path.resolve(t.root, "user", "habits.json"));
      assert.deepEqual(core.readHabits(), []);
    });
    assert.equal(fs.existsSync(path.join(t.root, "user")), false);
  });
});

describe("induction — one session cannot farm a habit", () => {
  it("one project, one day, repeated writes and repeated induction runs → no habit at all", async () => {
    const t = tenant();
    const RULE = "Never deploy on a Friday afternoon without a rollback plan.";
    for (let i = 0; i < 6; i++) seedCorrection(t.root, "solo", RULE, DAY1);
    await t.gated(async () => {
      for (let i = 0; i < 6; i++) {
        core.writeStateCard("solo", card(DAY1, ["Flaky integration tests on the CI runner", "Flaky integration tests on the CI runner"]));
        const r = await core.runHabitInduction({ now: new Date(`${DAY1}T12:00:00Z`) });
        assert.equal(r.proposed, 0);
        assert.equal(r.candidates, 0);
      }
      assert.deepEqual(core.readHabits(), []);
    });
    assert.equal(fs.existsSync(habitsFile(t.root)), false, "nothing to write, nothing written");
  });

  it("the same blocker in two projects is a candidate (2 pairs); same-day reruns never raise it; a new day proposes it", async () => {
    const t = tenant();
    const BLOCKER = "Staging database credentials expire every week";
    await t.gated(async () => {
      core.writeStateCard("web", card(DAY1, [BLOCKER]));
      core.writeStateCard("api", card(DAY1, [BLOCKER]));
      for (let i = 0; i < 4; i++) await core.runHabitInduction();
      let [h] = core.readHabits();
      assert.ok(h);
      assert.equal(h.status, "candidate");
      assert.equal(h.observed_days, 2);
      assert.deepEqual(h.sources, ["state_pattern"]);
      assert.ok(h.cites.length >= 2 && h.cites.every((c) => /^state:(web|api):/.test(c)), JSON.stringify(h.cites));
      assert.ok(h.do.length <= 120 && h.do.startsWith("Check early"), h.do);

      // Candidates never reach an agent.
      const start = await core.sessionStart({ project: "web", mode: "cards" });
      assert.equal(start.habits, undefined);

      core.writeStateCard("web", card(DAY2, [BLOCKER]));
      core.writeStateCard("api", card(DAY2, [BLOCKER]));
      const r = await core.runHabitInduction();
      [h] = core.readHabits();
      assert.equal(h.observed_days, 4);
      assert.equal(h.status, "proposed");
      assert.deepEqual(r.promoted, [h.id]);
      assert.equal(r.proposed, 1);
    });
  });
});

describe("induction — rule approved in ≥2 projects → proposed; owner activates; session_start renders it", () => {
  const RULE = "Always run the database migrations in a transaction.";
  const t = tenant();
  let habitId;

  before(async () => {
    seedCorrection(t.root, "shop", RULE, DAY1);
    seedCorrection(t.root, "blog", RULE, DAY2);
    await t.gated(async () => {
      const r = await core.runHabitInduction();
      assert.equal(r.proposed, 1);
    });
  });

  it("is proposed at once, citing both real correction records", async () => {
    await t.gated(async () => {
      const [h] = core.readHabits();
      habitId = h.id;
      assert.equal(h.status, "proposed");
      assert.equal(h.do, RULE);
      assert.deepEqual(h.sources, ["correction_cluster"]);
      assert.equal(h.cites.length, 2);
      for (const c of h.cites) {
        const [, slug, id] = c.split(":");
        const files = fs.readdirSync(path.join(t.root, "projects", slug, "corrections"));
        assert.ok(files.some((f) => f.includes(id)), `cite ${c} names a real record`);
      }
      // Proposed is still not rendered.
      const { habits } = await core.sessionStart({ project: "elsewhere-1", mode: "cards" });
      assert.equal(habits, undefined);
    });
  });

  it("an agent channel cannot activate it", async () => {
    await t.gated(async () => {
      const out = await core.decideHabit(habitId, "activate");
      assert.equal(out.ok, false);
      assert.equal(out.reason, "agent_channel");
      assert.equal(core.readHabits()[0].status, "proposed");
    });
  });

  it("the owner activates it; it appears as an imperative line in session_start (cards and full) in any project", async () => {
    await t.operator(async () => {
      const out = await core.decideHabit(habitId, "activate");
      assert.equal(out.ok, true);
      assert.equal(out.habit.status, "active");
      assert.equal((await core.decideHabit(habitId, "activate")).reason, "gone", "a second click is gone");
    });
    await t.gated(async () => {
      for (const [project, mode] of [["fresh-cards", "cards"], ["fresh-full", "full"]]) {
        const res = await core.sessionStart({ project, mode });
        assert.deepEqual(res.habits?.map((h) => h.do), [RULE], mode);
        const text = core.renderSessionStart(res);
        assert.ok(text.includes(core.HABITS_HEADER), text);
        assert.ok(text.includes(`  • ${RULE}`), text);
      }
    });
  });

  it("is not proposed again once active, and induction keeps it active", async () => {
    await t.gated(async () => {
      const r = await core.runHabitInduction();
      assert.equal(r.proposed, 0);
      assert.equal(core.readHabits()[0].status, "active");
    });
  });
});

describe("induction — repeated owner rejections → negative candidate; retired is never revived", () => {
  it("two rejections on one day count once; on two days they make a candidate", async () => {
    const t = tenant();
    const RULE = "Always squash every commit before merging.";
    seedOwnerRejection(t.root, "ops", RULE, `${DAY1}T09:00:00.000Z`);
    seedOwnerRejection(t.root, "ops", RULE, `${DAY1}T09:05:00.000Z`);
    await t.gated(async () => {
      await core.runHabitInduction();
      assert.deepEqual(core.readHabits(), [], "one review sitting is one observation");
    });
    seedOwnerRejection(t.root, "ops", RULE, `${DAY2}T09:00:00.000Z`);
    await t.gated(async () => {
      await core.runHabitInduction();
      const [h] = core.readHabits();
      assert.equal(h.status, "candidate");
      assert.deepEqual(h.sources, ["review_decision"]);
      assert.ok(h.do.startsWith("Do not propose this rule again"), h.do);
      assert.ok(h.cites.every((c) => c.startsWith("rejection:ops:")));
    });
  });

  it("an approval of the identity resets the run of rejections", async () => {
    const t = tenant();
    const RULE = "Always pin dependency versions in the lockfile.";
    seedOwnerRejection(t.root, "lib", RULE, `${DAY1}T09:00:00.000Z`);
    seedOwnerRejection(t.root, "lib", RULE, `${DAY2}T09:00:00.000Z`);
    fs.appendFileSync(path.join(t.root, "projects", "lib", "corrections", "_pending", "_resolved.jsonl"),
      JSON.stringify({ ts: `${DAY3}T09:00:00.000Z`, project: "lib", id: "p-x", action: "promoted", rule: RULE }) + "\n");
    await t.gated(async () => {
      await core.runHabitInduction();
      assert.deepEqual(core.readHabits(), []);
    });
  });

  it("a retired (rejected) habit stays retired whatever new evidence arrives", async () => {
    const t = tenant();
    const RULE = "Never commit generated files to the repository.";
    seedCorrection(t.root, "one", RULE);
    seedCorrection(t.root, "two", RULE);
    let id;
    await t.gated(async () => { await core.runHabitInduction(); id = core.readHabits()[0].id; });
    await t.operator(async () => { assert.equal((await core.decideHabit(id, "retire")).ok, true); });
    seedCorrection(t.root, "three", RULE, DAY3);
    await t.gated(async () => {
      const r = await core.runHabitInduction();
      assert.equal(r.proposed, 0);
      const [h] = core.readHabits();
      assert.equal(h.status, "retired");
      assert.equal((await core.sessionStart({ project: "four", mode: "cards" })).habits, undefined);
    });
  });
});

describe("session_end — pending-habit hint, never a blocker", () => {
  it("returns habits_pending and a card line when a habit awaits the owner", async () => {
    const t = tenant("north");
    const RULE = "Always write a changelog entry for user-facing changes.";
    seedCorrection(t.root, "north", RULE);
    seedCorrection(t.root, "south", RULE);
    await t.gated(async () => {
      const res = await core.sessionEnd({ project: "north", summary: "Worked on the release notes and the changelog tooling today." });
      assert.equal(res.success, true);
      assert.equal(res.habits_pending, 1);
      assert.ok(res.card.includes("1 proposed habit awaits the owner's review"), res.card);
    });
  });
});

describe("tenant isolation", () => {
  it("tenant B never sees, induces from, or decides tenant A's habits", async () => {
    const a = tenant();
    const b = tenant();
    const RULE = "Always ask before deleting any cloud resource.";
    seedCorrection(a.root, "infra", RULE);
    seedCorrection(a.root, "apps", RULE);
    let id;
    await a.gated(async () => { await core.runHabitInduction(); id = core.readHabits()[0].id; });
    await a.operator(async () => { assert.equal((await core.decideHabit(id, "activate")).ok, true); });

    await b.gated(async () => {
      const r = await core.runHabitInduction();
      assert.equal(r.proposed + r.candidates, 0);
      assert.deepEqual(core.readHabits(), []);
      const res = await core.sessionStart({ project: "infra", mode: "cards" });
      assert.equal(res.habits, undefined);
      assert.ok(!core.renderSessionStart(res).includes(RULE));
    });
    await b.operator(async () => {
      assert.equal((await core.decideHabit(id, "retire")).reason, "gone");
    });
    assert.equal(fs.existsSync(habitsFile(b.root)), false, "B's store holds no habits file");
    await a.gated(async () => {
      assert.equal(core.readHabits()[0].status, "active", "A's habit untouched by B");
      assert.ok((await core.sessionStart({ project: "brand-new", mode: "cards" })).habits?.length === 1);
    });
  });
});

describe("local store", () => {
  it("without AGENT_RECALL_USER_RULES nothing is induced, written or rendered", async () => {
    const root = path.join(base, "local", `l${++n}`);
    seedCorrection(root, "x1", "Always lint before committing code.");
    seedCorrection(root, "x2", "Always lint before committing code.");
    await core.withRoot(root, async () => {
      const r = await core.runHabitInduction();
      assert.deepEqual(r, { proposed: 0, candidates: 0, created: [], promoted: [] });
      assert.equal((await core.decideHabit("h-0123456789ab", "activate")).reason, "disabled");
    });
    assert.equal(fs.existsSync(path.join(root, "user")), false);
  });
});

describe("renderer", () => {
  it("imperativeLine ends with punctuation and stays ≤120 chars; habits are a droppable rank-4 section", () => {
    assert.equal(core.imperativeLine("Run the tests first"), "Run the tests first.");
    assert.equal(core.imperativeLine("Run the tests first!"), "Run the tests first!");
    assert.ok(core.imperativeLine("word ".repeat(60)).length <= 121);
    const sections = core.sessionStartSections({ project: "p", mode: "cards", corrections: [], behavior_rules: [], habits: [{ id: "h-1", do: "Ask first", observed_days: 3 }] });
    const s = sections.find((x) => x.id === "habits");
    assert.equal(s.rank, 4);
    assert.deepEqual(s.lines, ["", core.HABITS_HEADER, "  • Ask first."]);
  });
});
