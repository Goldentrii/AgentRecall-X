// packages/core/test/lesson-actions.test.mjs
//
// Explicit lesson actions. Title similarity can only guess whether a new
// lesson is an old one: "Use pnpm workspaces" / "Use yarn workspaces" differ
// by one word and still merge. The saving agent knows, so it may say so:
//   action "new"     — store it as its own lesson, whatever it resembles
//   action "confirm" — `target` held again: strengthen it
//   action "update"  — `target` is the same lesson, reworded or corrected
//   action "replace" — `target` is no longer true; this lesson takes its place
// Without `action` nothing changes (title matching, as before).
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

import { readAwarenessState, readAwarenessArchive } from "../dist/palace/awareness.js";
import { readInsightsIndex, writeInsightsIndex } from "../dist/palace/insights-index.js";
import { awarenessUpdate } from "../dist/tools-logic/awareness-update.js";
import { sessionEnd } from "../dist/tools-logic/session-end.js";

let root;

beforeEach(() => {
  root = path.join(tmpdir(), `ar-lesson-actions-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  fs.mkdirSync(root, { recursive: true });
  process.env.AGENT_RECALL_ROOT = root;
});

afterEach(() => {
  delete process.env.AGENT_RECALL_ROOT;
  fs.rmSync(root, { recursive: true, force: true });
});

const PNPM = {
  title: "Use pnpm workspaces for the monorepo build",
  evidence: "npm hoisting broke two packages in the monorepo",
  applies_when: ["monorepo", "package manager"],
};
const YARN = {
  title: "Use yarn workspaces for the monorepo build",
  evidence: "The Windows runner cannot create the pnpm symlinks",
  applies_when: ["monorepo", "windows"],
};

let n = 0;
/** Seed one lesson in awareness (top list or archive) and in the index. */
function seed(lesson, { where = "top", confirmations = 4, indexed = true } = {}) {
  const entry = {
    id: `insight-seed-${++n}`,
    title: lesson.title,
    evidence: lesson.evidence,
    confirmations,
    lastConfirmed: "2026-11-01T00:00:00.000Z",
    appliesWhen: [...lesson.applies_when],
    source: "fixture",
    source_project: "proj-a",
    trend: "stable",
  };
  fs.writeFileSync(
    path.join(root, "awareness-state.json"),
    JSON.stringify({ identity: "t", topInsights: where === "top" ? [entry] : [], compoundInsights: [], trajectory: "", blindSpots: [], lastUpdated: "2026-11-01T00:00:00.000Z" }),
  );
  if (where === "archive") fs.writeFileSync(path.join(root, "awareness-archive.json"), JSON.stringify([entry]));
  if (indexed) {
    writeInsightsIndex({
      version: "1.0.0",
      updated: "",
      insights: [{ id: `idx-seed-${n}`, title: lesson.title, source: "fixture", applies_when: [...lesson.applies_when], projects: ["proj-a"], severity: "important", confirmed_count: confirmations, last_confirmed: "2026-11-01T00:00:00.000Z" }],
    });
  }
  return entry;
}

let s = 0;
const save = (...insights) => sessionEnd({ summary: `Session ${++s} about the monorepo build`, insights, project: "proj-a" });
const top = () => readAwarenessState().topInsights;
const indexTitles = () => readInsightsIndex().insights.map((i) => i.title).sort();

describe("no action: unchanged title matching", () => {
  it("the pnpm / yarn pair still merges (this is what the actions are for)", async () => {
    seed(PNPM);
    const r = await save(YARN);
    assert.deepEqual(r.insights_merged, [{ title: YARN.title, into: PNPM.title }]);
    assert.match(r.card, /action:"new"/, "the warning tells the agent how to keep them apart");
  });
});

describe('action "new"', () => {
  for (const where of ["top", "archive"]) {
    it(`keeps a one-word-different lesson apart (old one in ${where})`, async () => {
      seed(PNPM, { where });
      const r = await save({ ...YARN, action: "new" });
      assert.equal(r.insights_added, 1);
      assert.equal(r.insights_merged, undefined);
      assert.equal(r.insights_resurrected, undefined);
      assert.ok(top().some((i) => i.title === YARN.title && i.evidence === YARN.evidence));
      const old = [...top(), ...readAwarenessArchive()].find((i) => i.title === PNPM.title);
      assert.equal(old.confirmations, 4, "the old lesson is untouched");
      assert.deepEqual(indexTitles(), [PNPM.title, YARN.title].sort());
    });
  }

  it("the very same title is still one lesson, not a duplicate row", async () => {
    seed(PNPM);
    await save({ ...PNPM, action: "new" });
    assert.equal(top().length, 1);
    assert.equal(indexTitles().length, 1);
  });
});

describe('action "confirm"', () => {
  it("strengthens the target although the titles share no words", async () => {
    seed(PNPM);
    const r = await save({ title: "Hoisted dependencies hide missing declarations", evidence: "A third package failed the same way today", applies_when: ["monorepo", "dependencies"], action: "confirm", target: PNPM.title });
    assert.equal(top().length, 1);
    assert.equal(top()[0].title, PNPM.title);
    assert.equal(top()[0].confirmations, 5);
    assert.match(top()[0].evidence, /third package failed/);
    assert.deepEqual(indexTitles(), [PNPM.title]);
    assert.equal(readInsightsIndex().insights[0].confirmed_count, 5);
    assert.equal(r.insights_added, 0);
    assert.equal(r.insights_confirmed, 1);
  });

  it("brings an archived target back to the top list", async () => {
    seed(PNPM, { where: "archive" });
    await save({ ...YARN, action: "confirm", target: PNPM.title });
    assert.deepEqual(top().map((i) => i.title), [PNPM.title]);
    assert.equal(top()[0].confirmations, 5);
    assert.deepEqual(readAwarenessArchive(), []);
  });
});

describe('action "update"', () => {
  for (const where of ["top", "archive"]) {
    it(`rewrites the target, keeps its history and count (${where})`, async () => {
      const old = seed(PNPM, { where });
      const reworded = { ...PNPM, title: "Use pnpm workspaces with node-linker=hoisted for the monorepo build", evidence: "Plain pnpm broke Electron packaging; the hoisted linker fixed it" };
      const r = await save({ ...reworded, action: "update", target: PNPM.title });
      assert.equal(top().length, 1);
      const now = top()[0];
      assert.equal(now.id, old.id, "same lesson");
      assert.equal(now.title, reworded.title);
      assert.equal(now.evidence, reworded.evidence, "replaced, not appended");
      assert.equal(now.confirmations, 5);
      assert.deepEqual(now.previous, { title: PNPM.title, evidence: PNPM.evidence });
      assert.deepEqual(readAwarenessArchive(), []);
      assert.deepEqual(indexTitles(), [reworded.title]);
      assert.deepEqual(r.insights_updated, [{ title: reworded.title, from: PNPM.title }]);
      assert.equal(r.insights_added, 0);
    });
  }
});

describe('action "replace"', () => {
  for (const where of ["top", "archive"]) {
    it(`retires the target and starts the new lesson at 1 (${where})`, async () => {
      const old = seed(PNPM, { where });
      const r = await save({ ...YARN, action: "replace", target: PNPM.title });
      assert.deepEqual(top().map((i) => i.title), [YARN.title]);
      const now = top()[0];
      assert.notEqual(now.id, old.id);
      assert.equal(now.confirmations, 1, "a reversed lesson does not inherit trust");
      assert.deepEqual(now.previous, { title: PNPM.title, evidence: PNPM.evidence });
      assert.deepEqual(readAwarenessArchive(), [], "the retired lesson cannot be resurrected");
      assert.deepEqual(indexTitles(), [YARN.title], "nor promoted back from the index");
      assert.deepEqual(r.insights_replaced, [{ title: YARN.title, replaced: PNPM.title }]);
    });
  }
});

describe("target lookup", () => {
  it("ignores case and punctuation", async () => {
    seed(PNPM);
    await save({ ...YARN, action: "replace", target: "use PNPM workspaces for the monorepo build." });
    assert.deepEqual(top().map((i) => i.title), [YARN.title]);
  });

  it("accepts a title cut with … as recall prints it", async () => {
    seed(PNPM);
    await save({ ...YARN, action: "replace", target: "Use pnpm workspaces for the mono…" });
    assert.deepEqual(top().map((i) => i.title), [YARN.title]);
  });

  it("an unknown target loses nothing: stored as new, touches no other lesson, and says so", async () => {
    seed(PNPM);
    const r = await save({ ...YARN, action: "replace", target: "Use npm workspaces everywhere" });
    assert.deepEqual(top().map((i) => i.title).sort(), [PNPM.title, YARN.title].sort());
    assert.equal(top().find((i) => i.title === PNPM.title).confirmations, 4);
    assert.deepEqual(r.insights_target_not_found, [{ title: YARN.title, target: "Use npm workspaces everywhere" }]);
    assert.match(r.card, /no stored lesson/i);
  });

  it("an ambiguous cut title is not guessed", async () => {
    seed(PNPM);
    const twin = { ...PNPM, title: "Use pnpm workspaces for the mobile build", action: "new" };
    await save(twin);
    const r = await save({ ...YARN, action: "replace", target: "Use pnpm workspaces for the mo…" });
    assert.equal(r.insights_target_not_found.length, 1);
    assert.equal(top().length, 3);
  });

  it("an action that needs a target but has none is stored as new and says so", async () => {
    seed(PNPM);
    const r = await save({ ...YARN, action: "update" });
    assert.equal(top().length, 2);
    assert.deepEqual(r.insights_target_not_found, [{ title: YARN.title, target: "" }]);
  });

  it("works when only the index still knows the target", async () => {
    seed(PNPM, { where: "none" });
    const r = await save({ ...YARN, action: "replace", target: PNPM.title });
    assert.deepEqual(indexTitles(), [YARN.title]);
    assert.equal(r.insights_target_not_found, undefined);
    assert.deepEqual(r.insights_replaced, [{ title: YARN.title, replaced: PNPM.title }]);
  });
});

describe("review findings", () => {
  const other = (...insights) => sessionEnd({ summary: `Session ${++s} from another project`, insights, project: "proj-b" });

  for (const action of ["replace", "update"]) {
    it(`${action} cannot touch a lesson only another project owns`, async () => {
      seed(PNPM);
      const r = await other({ ...YARN, action, target: PNPM.title });
      const kept = top().find((i) => i.title === PNPM.title);
      assert.equal(kept?.evidence, PNPM.evidence);
      assert.equal(kept.confirmations, 4);
      assert.ok(top().some((i) => i.title === YARN.title), "the new lesson is still saved");
      assert.deepEqual(indexTitles(), [PNPM.title, YARN.title].sort());
      assert.deepEqual(r.insights_target_not_owned, [{ title: YARN.title, target: PNPM.title, project: "proj-a" }]);
      assert.equal(r.insights_replaced ?? r.insights_updated, undefined);
      assert.match(r.card, /belongs to project proj-a/);
    });
  }

  it("another project may confirm it, but does not own it by doing so", async () => {
    seed(PNPM);
    await other({ ...PNPM, action: "confirm", target: PNPM.title });
    assert.equal(top()[0].confirmations, 5);
    const r = await other({ ...YARN, action: "replace", target: PNPM.title });
    assert.equal(r.insights_target_not_owned?.length, 1);
    assert.ok(top().some((i) => i.title === PNPM.title));
  });

  for (const gone of ["awareness", "index"]) {
    it(`nor when only the other store still knew the owner (not in ${gone})`, async () => {
      seed(PNPM, gone === "awareness" ? { where: "none" } : { indexed: false });
      const r = await other({ ...PNPM, action: "confirm", target: PNPM.title }, { ...YARN, action: "replace", target: PNPM.title });
      assert.equal(r.insights_target_not_owned?.[0]?.project, "proj-a");
      assert.ok(top().some((i) => i.title === PNPM.title));
      assert.ok(indexTitles().includes(PNPM.title));
    });
  }

  it("a short cut title is not trusted, even when only one lesson starts with it (review)", async () => {
    seed(PNPM);
    const r = await save({ ...YARN, action: "replace", target: "Use pnpm…" });
    assert.equal(r.insights_target_not_found.length, 1);
    assert.ok(top().some((i) => i.title === PNPM.title));
  });

  for (const action of ["update", "replace"]) {
    it(`${action} into a title a third lesson already has keeps the target's text`, async () => {
      seed(PNPM);
      await save({ ...YARN, action: "new" });
      await save({ ...YARN, evidence: "The CI image ships yarn and nothing else", action, target: PNPM.title });
      assert.deepEqual(top().map((i) => i.title), [YARN.title]);
      assert.equal(top()[0].confirmations, 2);
      assert.deepEqual(top()[0].previous, { title: PNPM.title, evidence: PNPM.evidence });
      assert.deepEqual(indexTitles(), [YARN.title]);
    });
  }

  it("two saves replacing one target at once: only one reports it retired", async () => {
    seed(PNPM);
    const one = { ...YARN, source: "t", action: "replace", target: PNPM.title };
    const two = { ...one, title: "Use bun workspaces for the monorepo build" };
    const rs = await Promise.all([one, two].map((i) => awarenessUpdate({ insights: [i], project: "proj-a" })));
    const processed = rs.map((r) => r.insights_processed[0]);
    assert.ok(!indexTitles().includes(PNPM.title));
    assert.deepEqual(indexTitles(), [one.title, two.title].sort(), "both new lessons are stored");
    for (const p of processed) assert.equal((p.replaced === undefined) !== (p.target_not_found === undefined), true);
  });

  it("an archived target with a full top list: updated, one lesson demoted, none lost", async () => {
    const old = seed(PNPM, { where: "archive" });
    const state = readAwarenessState();
    const words = ["alpha", "bravo", "cobalt", "delta", "ember", "falcon", "garnet", "harbor", "indigo", "jasper", "kernel", "lagoon", "marble", "nectar", "onyx", "pepper", "quartz", "raven", "saffron", "timber"];
    state.topInsights = words.map((w, i) => ({ ...old, id: `fill-${i}`, title: `Always rotate ${w} credentials quarterly`, evidence: `${w} incident`, confirmations: 2 }));
    fs.writeFileSync(path.join(root, "awareness-state.json"), JSON.stringify(state));
    const title = "Use pnpm workspaces with the hoisted linker";
    await save({ ...PNPM, title, action: "update", target: PNPM.title });
    assert.equal(top().length, 20);
    assert.ok(top().some((i) => i.id === old.id && i.title.endsWith(title)));
    assert.equal(readAwarenessArchive().length, 1);
    assert.match(readAwarenessArchive()[0].title, /^Always rotate/);
  });

  // Safety consolidation re-titles a well-confirmed lesson "CRYSTALLIZED: …" in awareness, not in the index.
  describe("a crystallized target, named by its plain title", () => {
    const crystal = () => {
      seed(PNPM);
      const state = readAwarenessState();
      state.topInsights[0].title = `CRYSTALLIZED: ${PNPM.title}`;
      fs.writeFileSync(path.join(root, "awareness-state.json"), JSON.stringify(state));
    };
    const run = async (insight) => (await awarenessUpdate({ insights: [{ source: "t", ...insight }], project: "proj-a" })).lessons;

    it("replace retires it in both stores", async () => {
      crystal();
      const r = await run({ ...YARN, action: "replace", target: PNPM.title });
      assert.deepEqual(top().map((i) => i.title), [YARN.title]);
      assert.deepEqual(indexTitles(), [YARN.title]);
      assert.deepEqual(r.replaced, [{ title: YARN.title, replaced: PNPM.title }]);
    });

    it("update rewords it in both stores", async () => {
      crystal();
      const title = "Use pnpm workspaces with the hoisted linker";
      await run({ ...PNPM, title, action: "update", target: `CRYSTALLIZED: ${PNPM.title}` });
      assert.deepEqual(top().map((i) => [i.title, i.confirmations]), [[title, 5]]);
      assert.deepEqual(indexTitles(), [title]);
    });

    it("confirm strengthens the one lesson, and is not reported as a merge", async () => {
      crystal();
      const r = await run({ ...PNPM, action: "confirm", target: PNPM.title });
      assert.deepEqual(top().map((i) => [i.title, i.confirmations]), [[`CRYSTALLIZED: ${PNPM.title}`, 5]]);
      assert.deepEqual(indexTitles(), [PNPM.title]);
      assert.deepEqual(r.merged, []);
    });
  });

  it("a lesson staged as incomplete says which action was not applied", async () => {
    seed(PNPM);
    const r = await save({ ...YARN, applies_when: ["good,", "then"], action: "replace", target: PNPM.title });
    assert.equal(r.insights_pending, 1);
    const dir = path.join(root, "projects", "proj-a", "corrections", "_pending");
    const staged = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), "utf8")).join("\n");
    assert.match(staged, /Not applied: action/);
    assert.ok(staged.includes(PNPM.title));
  });
});

// Most stored lessons are only in the index: awareness keeps the top 20 and an archive of 50.
describe("who owns a lesson after another project saved it again (3.7.1 release review)", () => {
  const as = (project) => async (...insights) => {
    await new Promise((done) => setTimeout(done, 3)); // the id holds the save time in ms
    return awarenessUpdate({ insights: insights.map((i) => ({ source: "test", ...i })), ...(project ? { project } : {}) });
  };
  const [a, b, c, noProject] = [as("proj-a"), as("proj-b"), as("proj-c"), as(undefined)];
  const confirm = { ...PNPM, action: "confirm", target: PNPM.title };
  const awarenessDrops = () => {
    const state = readAwarenessState();
    fs.writeFileSync(path.join(root, "awareness-state.json"), JSON.stringify({ ...state, topInsights: [] }));
  };
  const indexEvicts = () => writeInsightsIndex({ version: "1.0.0", updated: "", insights: [] });

  /** Who may replace the lesson now: each project tries on a copy of the store. */
  async function owners() {
    const files = ["awareness-state.json", "awareness-archive.json", "insights-index.json"].map((n) => path.join(root, n));
    const before = files.map((f) => (fs.existsSync(f) ? fs.readFileSync(f) : null));
    const may = [];
    for (const [name, who] of Object.entries({ a, b, c })) {
      for (const action of ["update", "replace"]) {
        const { lessons } = await who({ ...YARN, title: "Install every new package with bun", action, target: PNPM.title });
        const done = lessons.updated ?? lessons.replaced;
        assert.notEqual(done === undefined, lessons.target_not_owned === undefined, "either done or refused");
        if (done) may.push(`${name} ${action}`);
        files.forEach((f, k) => (before[k] === null ? fs.rmSync(f, { force: true }) : fs.writeFileSync(f, before[k])));
      }
    }
    return may;
  }
  const only = (name) => [`${name} update`, `${name} replace`];
  const anyone = ["a", "b", "c"].flatMap(only);

  const orders = {
    "a, b": [[() => a(PNPM), () => b(PNPM)], only("a")],
    "a, b confirms": [[() => a(PNPM), () => b(confirm)], only("a")],
    "a, index evicts, b": [[() => a(PNPM), indexEvicts, () => b(PNPM)], only("a")],
    "a, index evicts, b, a again": [[() => a(PNPM), indexEvicts, () => b(PNPM), () => a(PNPM)], only("a")],
    "a, index evicts, no project": [[() => a(PNPM), indexEvicts, () => noProject(PNPM)], only("a")],
    "a, awareness drops, b": [[() => a(PNPM), awarenessDrops, () => b(PNPM)], only("a")],
    "a, awareness drops, b confirms, a again": [[() => a(PNPM), awarenessDrops, () => b(confirm), () => a(confirm)], only("a")],
    "a, awareness drops, no project": [[() => a(PNPM), awarenessDrops, () => noProject(PNPM)], only("a")],
    "no project, b": [[() => noProject(PNPM), () => b(PNPM)], anyone],
    "no project, index evicts, b": [[() => noProject(PNPM), indexEvicts, () => b(PNPM)], anyone],
  };
  for (const [order, [steps, expected]] of Object.entries(orders)) {
    it(`${order}: ${expected === anyone ? "anyone" : "only a"} may change it`, async () => {
      for (const step of steps) await step();
      assert.deepEqual(await owners(), expected);
    });
  }

  const NOTES = { title: "Keep release notes short and dated", evidence: "Nobody read the long ones", applies_when: ["release"] };
  for (const gone of ["neither store", "awareness", "the index"]) {
    it(`rewording an older lesson into proj-b's title does not take that lesson over (missing from ${gone})`, async () => {
      await a(NOTES);
      await b(PNPM);
      if (gone === "awareness") {
        const state = readAwarenessState();
        fs.writeFileSync(path.join(root, "awareness-state.json"), JSON.stringify({ ...state, topInsights: state.topInsights.filter((i) => i.title !== PNPM.title) }));
      }
      if (gone === "the index") {
        const index = readInsightsIndex();
        writeInsightsIndex({ ...index, insights: index.insights.filter((i) => i.title !== PNPM.title) });
      }
      const { lessons } = await a({ ...PNPM, action: "update", target: NOTES.title });
      assert.deepEqual(lessons.updated, [{ title: PNPM.title, from: NOTES.title }]);
      assert.deepEqual(indexTitles(), [PNPM.title]);
      assert.deepEqual(top().map((i) => i.title), [PNPM.title]);
      assert.equal(readInsightsIndex().insights[0].previous.title, NOTES.title);
      assert.deepEqual(await owners(), only("b"));
    });
  }

  it("a lesson whose age the store cannot tell stays closed to both when the stores disagree", async () => {
    await a(PNPM);
    const index = readInsightsIndex();
    writeInsightsIndex({ ...index, insights: index.insights.map((i) => ({ ...i, id: "imported", projects: ["proj-b"] })) });
    assert.deepEqual(await owners(), []);
  });

  it("an old awareness entry without a project does not open the lesson to everyone", async () => {
    await a(PNPM);
    const state = readAwarenessState();
    delete state.topInsights[0].source_project;
    fs.writeFileSync(path.join(root, "awareness-state.json"), JSON.stringify(state));
    assert.deepEqual(await owners(), only("a"));
  });

  it("two entries with one title: the older one counts", async () => {
    await a(PNPM);
    const [mine] = top();
    awarenessDrops();
    fs.writeFileSync(path.join(root, "awareness-archive.json"), JSON.stringify([mine]));
    const state = readAwarenessState();
    state.topInsights = [{ ...mine, id: `insight-${Date.now() + 1000}`, source_project: "proj-b" }];
    fs.writeFileSync(path.join(root, "awareness-state.json"), JSON.stringify(state));
    assert.deepEqual((await b({ ...YARN, action: "replace", target: PNPM.title })).lessons.target_not_owned?.map((x) => x.project), ["proj-a"]);
  });
});

describe("the index keeps what an updated or replaced lesson said before (3.7.1 release review)", () => {
  const indexed = (title) => readInsightsIndex().insights.find((i) => i.title === title);
  const before = { title: PNPM.title, applies_when: PNPM.applies_when };

  for (const where of ["none", "top", "archive"]) {
    for (const action of ["update", "replace"]) {
      it(`${action}, target in ${where === "none" ? "the index only" : `the index and awareness (${where})`}`, async () => {
        seed(PNPM, { where });
        await save({ ...YARN, action, target: PNPM.title });
        assert.deepEqual(indexed(YARN.title).previous, before);
        assert.deepEqual(indexed(YARN.title).applies_when, YARN.applies_when, "only the new keywords are searched");
      });
    }
  }

  for (const action of ["update", "replace"]) {
    it(`${action} into a title a third lesson already has`, async () => {
      seed(PNPM, { where: "none" });
      await save({ ...YARN, action: "new" });
      await save({ ...YARN, action, target: PNPM.title });
      assert.deepEqual(indexTitles(), [YARN.title]);
      assert.deepEqual(indexed(YARN.title).previous, before);
    });
  }

  it("a plain save or confirmation adds no previous", async () => {
    seed(PNPM);
    await save({ ...YARN, action: "new" }, { ...PNPM, action: "confirm", target: PNPM.title });
    assert.ok(readInsightsIndex().insights.every((i) => !("previous" in i)));
  });
});
