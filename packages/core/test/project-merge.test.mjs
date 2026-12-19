/**
 * project-merge.test.mjs — `ar project merge <from> <into>`: dry-run by default, verified backup, alias first,
 * idempotent phases, resumable after a failure, sweep of a reappeared directory, strict and forced undo.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { tmpdir } from "node:os";

import * as core from "../dist/index.js";

const NOW = new Date("2026-12-17T12:00:00Z");
const roots = [];
process.on("exit", () => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });
const mkRoot = (tag) => { const r = fs.mkdtempSync(path.join(tmpdir(), `ar-merge-${tag}-`)); roots.push(r); return r; };

let root;
const P = (...s) => path.join(root, ...s);
const w = (rel, content) => {
  const p = P(...rel.split("/"));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, typeof content === "string" ? content : JSON.stringify(content, null, 2));
};
const r = (rel) => fs.readFileSync(P(...rel.split("/")), "utf-8");
const rj = (rel) => JSON.parse(r(rel));
const ex = (rel) => fs.existsSync(P(...rel.split("/")));

/** rel → sha1 of every file under `dir` (default: the store root), minus `skip` top-level names. */
function snapshot(dir = root, skip = []) {
  const m = {};
  (function walk(d) {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (d === dir && skip.includes(e.name)) continue;
      if (e.isDirectory()) walk(p);
      else m[path.relative(dir, p).split(path.sep).join("/")] = crypto.createHash("sha1").update(fs.readFileSync(p)).digest("hex");
    }
  })(dir);
  return m;
}

const apply = (extra = {}) => core.applyProjectMerge({ from: "alpha", into: "beta", now: NOW, settleMs: 0, ...extra });
const plan = (extra = {}) => core.planProjectMerge({ from: "alpha", into: "beta", now: NOW, ...extra });

function room(project, slug, readme, meta = {}) {
  w(`projects/${project}/palace/rooms/${slug}/_room.json`, {
    slug, name: slug, description: "", created: "2026-11-01T00:00:00Z", updated: "2026-11-01T00:00:00Z", salience: 0.5,
    access_count: 0, last_accessed: "2026-11-01T00:00:00Z", tags: [], connections: [], ...meta,
  });
  w(`projects/${project}/palace/rooms/${slug}/README.md`, readme);
}

/** Two projects that exercise every per-item rule. */
async function seed() {
  // journal
  w("projects/alpha/journal/2026-12-01.md", "---\nproject: alpha\n---\n# 2026-12-01\n\nalpha worked on caching\n");
  w("projects/beta/journal/2026-12-01.md", "# 2026-12-01\n\nbeta worked on deploys\n");
  w("projects/alpha/journal/2026-12-02--card--s1.md", "---\nslug: alpha\n---\nsession card\n");
  w("projects/alpha/journal/index.md", "# alpha index\n");
  w("projects/alpha/journal/archive/raw/.consumed.json", { lastConsumedOffset: 10, lastConsumedAt: "2026-12-05T00:00:00.000Z" });
  w("projects/beta/journal/archive/raw/.consumed.json", { lastConsumedOffset: 3, lastConsumedAt: "2026-12-03T00:00:00.000Z" });
  w("projects/alpha/journal/archive/2026-10.md", "# archived alpha month\n");
  // palace
  room("alpha", "goals", "# goals\n\n## Memories\n\n### 2026-12-01 — high\nalpha goal: ship the cache\n\n### 2026-11-01 — medium\nshared goal entry\n",
    { created: "2026-10-01T00:00:00Z", updated: "2026-12-01T00:00:00Z", salience: 0.9 });
  room("beta", "goals", "# goals\n\n## Memories\n\n### 2026-11-01 — medium\nshared goal entry\n",
    { created: "2026-11-01T00:00:00Z", updated: "2026-11-15T00:00:00Z", salience: 0.4 });
  w("projects/alpha/palace/rooms/goals/deploys.md", "# deploys\n\n### 2026-12-01 — low\nalpha deploy note\n");
  room("alpha", "architecture", "# architecture\n\n## Memories\n\n### 2026-12-01 — high\nalpha arch\n");
  w("projects/alpha/palace/identity.md", "# alpha identity\n");
  w("projects/beta/palace/identity.md", "# beta identity\n");
  w("projects/alpha/palace/graph.json", { edges: [{ from: "goals", to: "architecture", type: "rel", weight: 1 }, { from: "a", to: "b", type: "x", weight: 1 }] });
  w("projects/beta/palace/graph.json", { edges: [{ from: "a", to: "b", type: "x", weight: 1 }] });
  w("projects/alpha/palace/behavior-policies.json", { rules: [
    { id: "rule_1", name: "push-gate", when: "before pushing", do: "ask the owner", created: "2026-11-01T00:00:00Z", hits: 3 },
    { id: "rule_2", name: "tests", when: "before commit", do: "run the tests", created: "2026-11-01T00:00:00Z", hits: 1 },
  ] });
  w("projects/beta/palace/behavior-policies.json", { rules: [
    { id: "rule_9", name: "push-gate", when: "before pushing", do: "ask the owner", created: "2026-11-02T00:00:00Z", hits: 2 },
    { id: "rule_2", name: "other", when: "always", do: "be nice", created: "2026-11-02T00:00:00Z", hits: 0 },
  ] });
  w("projects/alpha/palace/cwd-allowlist.json", { paths: ["/a", "/shared"] });
  w("projects/beta/palace/cwd-allowlist.json", { paths: ["/shared", "/b"] });
  w("projects/alpha/palace/pipeline/0001--design.md", "---\norder: 1\nphase: design\n---\nalpha design\n");
  w("projects/alpha/palace/pipeline/0002--build.md", "---\norder: 2\nphase: build\n---\nalpha build\n");
  w("projects/beta/palace/pipeline/0001--plan.md", "---\norder: 1\nphase: plan\n---\nbeta plan\n");
  w("projects/alpha/palace/skills/0001--deploy.md", "# deploy skill\n");
  w("projects/beta/palace/skills/0003--review.md", "# review skill\n");
  w("projects/alpha/palace/palace-index.json", { version: "1", project: "alpha", created: "", rooms: {}, identity_hash: "", last_lint: "" });
  // corrections — written through core so records and the outcome ledger agree
  const shared = { severity: "p1", rule: "Never deploy without explicit owner approval", context: "deploys need a human yes", tags: ["deploy"] };
  const a1 = await core.writeCorrection("alpha", { id: "deploy-gate", date: "2026-12-01", project: "alpha", ...shared, tags: ["deploy", "alpha-tag"] });
  const b1 = await core.writeCorrection("beta", { id: "deploy-approval", date: "2026-11-20", project: "beta", ...shared });
  const a2 = await core.writeCorrection("alpha", { id: "style", date: "2026-12-01", severity: "p0", project: "alpha", rule: "Always run the linter before you commit", context: "lint first", tags: [] });
  const b2 = await core.writeCorrection("beta", { id: "style", date: "2026-11-20", severity: "p1", project: "beta", rule: "Never use tabs for indentation in this repo", context: "spaces only", tags: [] });
  const a3 = await core.writeCorrection("alpha", { id: "unique-one", date: "2026-12-01", severity: "p1", project: "alpha", rule: "Always write the test before the fix", context: "tdd", tags: [] });
  for (const x of [a1, b1, a2, b2, a3]) assert.ok(x.written, JSON.stringify(x));
  const ev = (id, project, kind, at) => core.recordOutcome({ correction_id: id, project, kind, at });
  await ev(a1.id, "alpha", "retrieved", "2026-12-02T00:00:00Z");
  await ev(a1.id, "alpha", "heeded", "2026-12-02T01:00:00Z");
  await ev(b1.id, "beta", "retrieved", "2026-11-21T00:00:00Z");
  await ev(a2.id, "alpha", "retrieved", "2026-12-03T00:00:00Z");
  await ev(b2.id, "beta", "retrieved", "2026-11-22T00:00:00Z");
  w("projects/alpha/corrections/_rejected.jsonl", JSON.stringify({ ts: "2026-12-01T00:00:00Z", project: "alpha", rule: "noise", reason: "gate", gate_version: 1 }) + "\n");
  w("projects/alpha/corrections/_ab_arms.jsonl", JSON.stringify({ session_key: "k1", arm: "a" }) + "\n");
  w("projects/beta/corrections/_ab_arms.jsonl", JSON.stringify({ session_key: "k0", arm: "b" }) + "\n");
  // pending (staged)
  const pend = (project, id, rule, extra = {}) => w(`projects/${project}/corrections/_pending/${id}.json`, {
    id, ts: "2026-12-01T00:00:00Z", last_seen: "2026-12-01T00:00:00Z", seen_count: 1, project, kind: "correction", channel: "check",
    rule, context: "", severity: "p1", reason: "staged", provenance: "agent", ...extra,
  });
  pend("alpha", "p-same", "Always pin dependency versions", { ts: "2026-11-01T00:00:00Z", last_seen: "2026-12-10T00:00:00Z", seen_count: 2 });
  pend("beta", "p-same", "Always pin dependency versions", { ts: "2026-11-05T00:00:00Z", last_seen: "2026-12-01T00:00:00Z", seen_count: 1 });
  pend("alpha", "p-diff", "Never skip code review");
  pend("beta", "p-diff", "Always squash merge");
  // state card
  w("projects/alpha/state-card.md", "---\nkind: state-card\nupdated: 2026-12-15T00:00:00Z\nsession: s1\n---\n## Goal\nalpha goal\n");
  w("projects/beta/state-card.md", "---\nkind: state-card\nupdated: 2026-12-10T00:00:00Z\nsession: s0\n---\n## Goal\nbeta goal\n");
  // digest
  w("projects/alpha/digest/index.json", { version: "1", updated: "2026-12-01T00:00:00Z", entries: [{ id: "d-one", title: "t", project: "alpha" }, { id: "d-two", title: "t2", project: "alpha" }] });
  w("projects/alpha/digest/d-one.md", "digest one\n");
  w("projects/alpha/digest/d-two.md", "digest two (alpha)\n");
  w("projects/beta/digest/index.json", { version: "1", updated: "2026-12-01T00:00:00Z", entries: [{ id: "d-two", title: "t2", project: "beta" }] });
  w("projects/beta/digest/d-two.md", "digest two (beta)\n");
  // derived + misc
  w("projects/alpha/vector-index/index.json", { vectors: [] });
  w("projects/alpha/notes/todo.txt", "alpha todo\n");
  w("projects/alpha/alignment-log.json", { entries: [1] });
  w("projects/beta/alignment-log.json", { entries: [2] });
  // root files
  w("insights-index.json", { version: "1.0.0", updated: "2026-12-01T00:00:00Z", insights: [
    { id: "i1", title: "cache", source: "alpha", applies_when: [], projects: ["alpha", "beta"], severity: "minor", confirmed_count: 1, last_confirmed: "2026-12-01" },
    { id: "i2", title: "other", source: "gamma", applies_when: [], projects: ["gamma"], severity: "minor", confirmed_count: 1, last_confirmed: "2026-12-01" },
  ] });
  w("awareness-state.json", { identity: "me", topInsights: [
    { id: "t1", title: "from alpha", evidence: "e", confirmations: 1, lastConfirmed: "2026-12-01", appliesWhen: [], source: "x", source_project: "alpha" },
  ], compoundInsights: [], trajectory: "", blindSpots: [], lastUpdated: "2026-12-01T00:00:00Z" });
  w("recent-sessions.jsonl", [
    JSON.stringify({ ts: "2026-12-01T00:00:00Z", sid: "s1", slug: "alpha", title: "a" }),
    JSON.stringify({ ts: "2026-12-02T00:00:00Z", sid: "s2", slug: "gamma", title: "g" }),
  ].join("\n") + "\n");
  w("user/habits.json", { version: 1, habits: [{
    id: "h-aaaaaaaaaaaa", do: "Ask before deploying", scope: { project: "alpha" }, cites: [`correction:alpha:${a2.id}`, "state:alpha:s1"],
    observed_days: 1, sources: ["correction_cluster"], status: "candidate", key: "k:deploy", observations: [{ day: "2026-12-01", project: "alpha" }],
    created: "2026-12-01T00:00:00Z", updated: "2026-12-01T00:00:00Z",
  }] });
  w("projects/gamma/journal/2026-12-01.md", "# gamma\n");
  return { a1, b1, a2, b2, a3 };
}

beforeEach(() => {
  root = mkRoot("t");
  core.setRoot(root);
  core.resetProjectAliasCache();
});

describe("dry-run", () => {
  it("changes nothing, byte for byte, and lists every operation", async () => {
    await seed();
    const before = snapshot();
    const p = await plan();
    assert.deepEqual(snapshot(), before, "the dry-run wrote something");
    assert.equal(p.mode, "merge");
    assert.deepEqual(p.blockers, []);
    const kinds = new Set(p.ops.map((o) => o.kind));
    for (const k of ["move", "append", "merge", "rewrite", "rebuild", "keep-aside"]) assert.ok(kinds.has(k), `op kind ${k} listed`);
    assert.equal(p.ops[0].phase, "alias", "the alias comes first");
    assert.ok(p.ops.some((o) => o.path === "projects/alpha/journal/2026-12-01.md" && o.kind === "append"));
    assert.ok(p.ops.some((o) => o.path === "projects/alpha/palace/identity.md" && o.kind === "keep-aside"));
    assert.ok(p.collisions.includes("projects/alpha/palace/identity.md"));
    assert.equal(p.id_map.style, "style-2");
    assert.ok(p.root_files.includes("insights-index.json") && p.root_files.includes("recent-sessions.jsonl") && p.root_files.includes("user/habits.json"));
    const text = core.formatProjectMergePlan(p);
    assert.match(text, /project merge: alpha → beta/);
    assert.match(text, /style → style-2/);
    assert.match(text, /not rewritten:/);
  });
});

describe("apply", () => {
  it("backs up both projects and the rewritten root files byte for byte, aliases, and removes the old folder", async () => {
    await seed();
    const alphaBefore = snapshot(P("projects", "alpha"));
    const betaBefore = snapshot(P("projects", "beta"));
    const insightsBefore = r("insights-index.json");
    const res = await apply();
    assert.equal(res.status, "completed");
    assert.match(res.merge_id, core.MERGE_ID_RE);
    assert.ok(res.merge_id.startsWith("20261217T120000Z-"), "id uses the injected clock");
    const b = P("_merge-backups", res.merge_id);
    assert.deepEqual(snapshot(path.join(b, "projects", "alpha")), alphaBefore);
    assert.deepEqual(snapshot(path.join(b, "projects", "beta")), betaBefore);
    assert.equal(fs.readFileSync(path.join(b, "root", "insights-index.json"), "utf-8"), insightsBefore);
    const log = JSON.parse(fs.readFileSync(path.join(b, "merge-log.json"), "utf-8"));
    assert.equal(log.status, "completed");
    assert.deepEqual(log.phases.map((x) => x.phase), ["alias", ...core.MERGE_PHASES]);
    assert.equal(core.readProjectAliases().aliases.alpha.to, "beta");
    assert.equal(core.readProjectAliases().aliases.alpha.merge_id, res.merge_id);
    assert.ok(!ex("projects/alpha"), "old folder removed");
    assert.equal(res.from_dir_removed, true);
    assert.deepEqual(res.final_check.ledger_divergence_new, []);
    assert.deepEqual(res.final_check.index_drift, []);
    assert.equal(await core.resolveProject("alpha"), "beta");
    assert.deepEqual(core.listProjectMerges().map((m) => [m.from, m.into, m.status]), [["alpha", "beta", "completed"]]);
    assert.ok(!fs.readdirSync(root).some((n) => n.startsWith(".lock-")), "no lock left behind");
  });

  it("journal: same name appends the body (frontmatter dropped) once; other files move; indexes rebuilt; older consume marker kept", async () => {
    await seed();
    await apply();
    const merged = r("projects/beta/journal/2026-12-01.md");
    assert.ok(merged.startsWith("# 2026-12-01\n\nbeta worked on deploys\n"), "into's content first, unchanged");
    assert.match(merged, /<!-- agent-recall: merged from project "alpha" \(journal\/2026-12-01\.md, sha256:[0-9a-f]{12}\) -->/);
    assert.match(merged, /alpha worked on caching/);
    assert.doesNotMatch(merged, /project: alpha/, "the source frontmatter is not appended");
    assert.ok(ex("projects/beta/journal/2026-12-02--card--s1.md"));
    assert.ok(ex("projects/beta/journal/archive/2026-10.md"));
    assert.ok(ex("projects/beta/journal/index.md"), "index rebuilt for into");
    assert.doesNotMatch(r("projects/beta/journal/index.md"), /alpha index/);
    assert.equal(rj("projects/beta/journal/archive/raw/.consumed.json").lastConsumedAt, "2026-12-03T00:00:00.000Z");
  });

  it("palace: missing rooms move, existing rooms get the missing entries, room metadata and indexes are merged", async () => {
    await seed();
    await apply();
    assert.match(r("projects/beta/palace/rooms/architecture/README.md"), /alpha arch/);
    const goals = r("projects/beta/palace/rooms/goals/README.md");
    assert.match(goals, /alpha goal: ship the cache/);
    assert.equal(goals.split("shared goal entry").length - 1, 1, "an entry already present is not duplicated");
    assert.match(r("projects/beta/palace/rooms/goals/deploys.md"), /alpha deploy note/);
    const meta = rj("projects/beta/palace/rooms/goals/_room.json");
    assert.equal(meta.created, "2026-10-01T00:00:00Z");
    assert.equal(meta.updated, "2026-12-01T00:00:00Z");
    assert.equal(meta.salience, 0.9);
    assert.match(r("projects/beta/palace/rooms/_index.md"), /architecture/);
    const idx = rj("projects/beta/palace/palace-index.json");
    assert.equal(idx.project, "beta");
    assert.equal(idx.rooms.goals.memory_count, core.countRoomEntries("beta", "goals"));
  });

  it("palace files: identity kept aside, graph edges unioned, policies deduped with hits summed, allowlist unioned", async () => {
    await seed();
    await apply();
    assert.equal(r("projects/beta/palace/identity.md"), "# beta identity\n");
    assert.equal(r("projects/beta/_merged-from/alpha/palace/identity.md"), "# alpha identity\n");
    assert.equal(rj("projects/beta/palace/graph.json").edges.length, 2);
    const rules = rj("projects/beta/palace/behavior-policies.json").rules;
    assert.equal(rules.length, 3);
    assert.equal(rules.find((x) => x.name === "push-gate").hits, 5);
    const ids = rules.map((x) => x.id);
    assert.equal(new Set(ids).size, ids.length, "ids stay unique");
    assert.ok(ids.includes("rule_2-m2"), "a colliding id gets a new one");
    assert.deepEqual(rj("projects/beta/palace/cwd-allowlist.json").paths.sort(), ["/a", "/b", "/shared"]);
  });

  it("pipeline and skills are appended after the target's highest ordinal, in order", async () => {
    await seed();
    await apply();
    const pipe = fs.readdirSync(P("projects", "beta", "palace", "pipeline")).sort();
    assert.deepEqual(pipe, ["0001--plan.md", "0002--design.md", "0003--build.md"]);
    assert.match(r("projects/beta/palace/pipeline/0003--build.md"), /^---\norder: 3\n/);
    assert.deepEqual(fs.readdirSync(P("projects", "beta", "palace", "skills")).sort(), ["0003--review.md", "0004--deploy.md"]);
  });

  it("corrections: same rule consolidates, a taken id gets -N, outcome ids are mapped, no new ledger divergence", async () => {
    const ids = await seed();
    const res = await apply();
    const recs = core.readCorrections("beta");
    const byId = new Map(recs.map((x) => [x.id, x]));
    // consolidation into beta's record
    const gate = byId.get(ids.b1.id);
    assert.equal(gate.retrieved_count, 2);
    assert.equal(gate.heeded_count, 1);
    assert.equal(gate.proof_count, 2);
    assert.ok(gate.merged_from.includes(ids.a1.id));
    assert.ok(gate.tags.includes("alpha-tag") && gate.tags.includes("deploy"));
    assert.equal(byId.has(ids.a1.id), false, "the folded record is not a second record");
    assert.ok(fs.readdirSync(P("projects", "beta", "_merged-from", "alpha", "corrections")).length >= 1, "the original folded record is kept aside");
    // id collision
    assert.equal(res.plan.id_map.style, "style-2");
    assert.equal(byId.get("style-2").rule, "Always run the linter before you commit");
    assert.equal(byId.get("style-2").project, "beta");
    assert.equal(byId.get("style").rule, "Never use tabs for indentation in this repo");
    assert.equal(byId.get(ids.a3.id).project, "beta");
    // ledger
    const rows = r("projects/beta/corrections/_outcomes.jsonl").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(rows.every((x) => x.project === "beta"));
    assert.equal(rows.filter((x) => x.correction_id === "style-2").length, 1);
    assert.equal(rows.filter((x) => x.correction_id === ids.b1.id).length, 3);
    assert.equal(rows.filter((x) => x.correction_id === ids.a1.id).length, 0);
    const div = core.computeLedgerDivergence("beta");
    assert.deepEqual(div.entries.filter((e) => e.changed).map((e) => e.id), []);
    assert.match(r("projects/beta/corrections/_rejected.jsonl"), /"project":"beta"/);
    assert.equal(r("projects/beta/corrections/_ab_arms.jsonl").trim().split("\n").length, 2);
    assert.match(r("projects/beta/corrections/_index.md"), /style-2|linter/);
  });

  it("pending: same id + rule merges (earliest first-seen, latest last-seen); same id + other rule gets -N", async () => {
    await seed();
    const res = await apply();
    const same = rj("projects/beta/corrections/_pending/p-same.json");
    assert.equal(same.ts, "2026-11-01T00:00:00Z");
    assert.equal(same.last_seen, "2026-12-10T00:00:00Z");
    assert.equal(same.seen_count, 3);
    assert.equal(rj("projects/beta/corrections/_pending/p-diff.json").rule, "Always squash merge");
    const moved = rj("projects/beta/corrections/_pending/p-diff-2.json");
    assert.equal(moved.rule, "Never skip code review");
    assert.equal(moved.id, "p-diff-2");
    assert.equal(moved.project, "beta");
    assert.equal(res.plan.pending_id_map["p-diff"], "p-diff-2");
  });

  it("state card: newer wins by default, the loser is kept aside; a future-dated card is not trusted", async () => {
    await seed();
    await apply();
    assert.match(r("projects/beta/state-card.md"), /alpha goal/);
    assert.match(r("projects/beta/_merged-from/alpha/state-card.into.md"), /beta goal/);

    root = mkRoot("sc"); core.setRoot(root); core.resetProjectAliasCache();
    w("projects/alpha/state-card.md", "---\nkind: state-card\nupdated: 2031-01-01T00:00:00Z\nsession: s9\n---\nfuture alpha\n");
    w("projects/beta/state-card.md", "---\nkind: state-card\nupdated: 2026-12-10T00:00:00Z\nsession: s0\n---\nbeta now\n");
    await apply();
    assert.match(r("projects/beta/state-card.md"), /beta now/, "a card dated after `now` does not win 'newer'");
    assert.match(r("projects/beta/_merged-from/alpha/state-card.md"), /future alpha/);

    root = mkRoot("sc2"); core.setRoot(root); core.resetProjectAliasCache();
    w("projects/alpha/state-card.md", "---\nkind: state-card\nupdated: 2026-01-01T00:00:00Z\n---\nold alpha\n");
    w("projects/beta/state-card.md", "---\nkind: state-card\nupdated: 2026-12-10T00:00:00Z\n---\nbeta\n");
    await apply({ stateCard: "from" });
    assert.match(r("projects/beta/state-card.md"), /old alpha/, "--state-card from forces the source card");
  });

  it("digest: entries move with project rewritten; an id the target already has is kept aside", async () => {
    await seed();
    await apply();
    const idx = rj("projects/beta/digest/index.json");
    assert.deepEqual(idx.entries.map((e) => `${e.id}:${e.project}`).sort(), ["d-one:beta", "d-two:beta"]);
    assert.equal(r("projects/beta/digest/d-one.md"), "digest one\n");
    assert.equal(r("projects/beta/digest/d-two.md"), "digest two (beta)\n");
    assert.equal(r("projects/beta/_merged-from/alpha/digest/d-two.md"), "digest two (alpha)\n");
  });

  it("derived and misc: the vector index is not moved (rebuild), other files move, colliding ones are kept aside", async () => {
    await seed();
    const res = await apply();
    assert.ok(!ex("projects/beta/vector-index"));
    assert.ok(res.plan.ops.some((o) => o.kind === "rebuild" && o.path === "projects/alpha/vector-index"));
    assert.equal(r("projects/beta/notes/todo.txt"), "alpha todo\n");
    assert.deepEqual(rj("projects/beta/alignment-log.json"), { entries: [2] });
    assert.deepEqual(rj("projects/beta/_merged-from/alpha/alignment-log.json"), { entries: [1] });
  });

  it("root files: insights projects, awareness source_project, recency slug and habits (scope, observations, cites through the id map)", async () => {
    const ids = await seed();
    await apply();
    const ins = rj("insights-index.json").insights;
    assert.deepEqual(ins.find((i) => i.id === "i1").projects, ["beta"]);
    assert.deepEqual(ins.find((i) => i.id === "i2").projects, ["gamma"]);
    assert.equal(rj("awareness-state.json").topInsights[0].source_project, "beta");
    const rec = r("recent-sessions.jsonl").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(rec.map((x) => x.slug), ["beta", "gamma"]);
    const h = rj("user/habits.json").habits[0];
    assert.deepEqual(h.scope, { project: "beta" });
    assert.deepEqual(h.observations, [{ day: "2026-12-01", project: "beta" }]);
    assert.ok(ids.a2.id === "style");
    assert.deepEqual(h.cites.sort(), ["correction:beta:style-2", "state:beta:s1"]);
  });
});

describe("idempotence, failures, sweep", () => {
  it("applying twice is a no-op the second time", async () => {
    await seed();
    await apply();
    const after = snapshot();
    const again = await apply();
    assert.equal(again.status, "nothing-to-do");
    assert.deepEqual(snapshot(), after);
    assert.equal((await plan()).mode, "noop");
  });

  const POINTS = [
    "journal:written:journal/2026-12-01.md", "journal:ledger:journal/2026-12-01.md", "palace:end",
    "corrections:moved:*", "corrections:record:*", "corrections:written:corrections/consolidate/*", "corrections:end",
    "pending:moved:*", "pending:written:*", "digest:end", "root-files:end", "rebuilds:end",
  ];
  for (const point of POINTS) {
    it(`a failure injected at ${point} is logged before the rethrow, and a re-run completes without duplicates`, async () => {
      await seed();
      let fired = false;
      const hit = (p) => (point.endsWith("*") ? p.startsWith(point.slice(0, -1)) : p === point);
      await assert.rejects(apply({ faultHook: (p) => { if (hit(p) && !fired) { fired = true; throw new Error(`injected at ${p}`); } } }), /injected/);
      assert.ok(fired);
      const [m] = core.listProjectMerges();
      assert.equal(m.status, "failed");
      const log = JSON.parse(fs.readFileSync(P("_merge-backups", m.merge_id, "merge-log.json"), "utf-8"));
      const last = log.phases.at(-1);
      assert.equal(last.status, "failed");
      assert.equal(last.phase, point.split(":")[0]);
      assert.match(last.error, /injected/);
      assert.equal(core.readProjectAliases().aliases.alpha.to, "beta", "the alias stays");
      const p = await plan();
      assert.equal(p.mode, "resume");
      assert.equal(p.resume_merge_id, m.merge_id);
      const res = await apply();
      assert.equal(res.status, "completed");
      assert.equal(res.merge_id, m.merge_id, "the same merge resumed");
      assert.ok(!ex("projects/alpha"));
      const j = r("projects/beta/journal/2026-12-01.md");
      assert.equal(j.split("merged from project \"alpha\"").length - 1, 1, "appended exactly once");
      assert.equal(j.split("alpha worked on caching").length - 1, 1);
      const rows = r("projects/beta/corrections/_outcomes.jsonl").trim().split("\n");
      assert.equal(rows.length, 5, "every outcome row exactly once");
      assert.deepEqual(core.computeLedgerDivergence("beta").entries.filter((e) => e.changed).map((e) => e.id), []);
      assert.equal(rj("user/habits.json").habits.length, 1);
      assert.equal(core.listProjectMerges().length, 1);
    });
  }

  it("an old folder re-created after the merge is reported by the doctor and swept by a re-run", async () => {
    await seed();
    const first = await apply();
    w("projects/alpha/journal/2026-12-20.md", "# late write under the old name\n");
    assert.equal(core.runStoreDoctor().checks.find((c) => c.name === "alias_source_reappeared").level, "warn");
    const p = await plan();
    assert.equal(p.mode, "sweep");
    const res = await apply();
    assert.equal(res.status, "completed");
    assert.notEqual(res.merge_id, first.merge_id);
    assert.ok(!ex("projects/alpha"));
    assert.equal(r("projects/beta/journal/2026-12-20.md"), "# late write under the old name\n");
    assert.equal(core.runStoreDoctor().checks.find((c) => c.name === "alias_source_reappeared").level, "ok");
  });
});

describe("undo", () => {
  it("strict undo restores the store byte for byte and removes the alias", async () => {
    await seed();
    const before = snapshot(root, ["_merge-backups"]);
    const res = await apply();
    const u = await core.undoProjectMerge({ mergeId: res.merge_id });
    assert.equal(u.mode, "strict");
    assert.deepEqual(snapshot(root, ["_merge-backups"]), before);
    core.resetProjectAliasCache();
    assert.equal(core.resolveProjectAlias("alpha").slug, "alpha");
    assert.equal(core.listProjectMerges()[0].status, "undone");
    await assert.rejects(core.undoProjectMerge({ mergeId: res.merge_id }), (e) => e.code === "already_undone");
  });

  it("is refused after a later write; --force restores both folders and moves the newer files into the backup", async () => {
    await seed();
    const alphaBefore = snapshot(P("projects", "alpha"));
    const betaBefore = snapshot(P("projects", "beta"));
    const res = await apply();
    w("projects/beta/journal/2026-12-18.md", "# written after the merge\n");
    const future = new Date(Date.now() + 10_000);
    fs.utimesSync(P("projects", "beta", "journal", "2026-12-18.md"), future, future);
    const snap = snapshot();
    await assert.rejects(core.undoProjectMerge({ mergeId: res.merge_id }), (e) => {
      assert.equal(e.code, "undo_refused");
      assert.match(e.message, /2026-12-18\.md/);
      assert.match(e.agent_instruction, /_merge-backups/);
      return true;
    });
    assert.deepEqual(snapshot(), snap, "a refused undo changes nothing");
    const u = await core.undoProjectMerge({ mergeId: res.merge_id, force: true });
    assert.equal(u.mode, "force");
    assert.deepEqual(snapshot(P("projects", "alpha")), alphaBefore);
    assert.deepEqual(snapshot(P("projects", "beta")), betaBefore);
    assert.ok(u.not_restored.some((n) => n.startsWith("insights-index.json")), "root files are left and listed");
    assert.ok(!("alpha" in core.readProjectAliases().aliases), "alias removed");
    const displaced = fs.readdirSync(P("_merge-backups", res.merge_id)).find((n) => n.startsWith("undo-"));
    assert.equal(fs.readFileSync(P("_merge-backups", res.merge_id, displaced, "projects", "beta", "journal", "2026-12-18.md"), "utf-8"), "# written after the merge\n", "never deleted");
  });
});

describe("refusals", () => {
  const refused = async (input, code) => {
    const before = snapshot();
    for (const fn of [core.planProjectMerge, core.applyProjectMerge]) {
      await assert.rejects(fn({ now: NOW, settleMs: 0, ...input }), (e) => {
        assert.ok(e instanceof core.ProjectMergeError, `${e}`);
        assert.equal(e.code, code, e.message);
        assert.ok(e.agent_instruction.length > 0);
        return true;
      });
    }
    assert.deepEqual(snapshot(), before, `refusal ${code} wrote something`);
  };

  it("every precondition refuses and writes nothing", async () => {
    await seed();
    for (const bad of ["../alpha", "Alpha", "auto", "_user", "_unclaimed", "a/b", "", "x".repeat(65), ".."]) {
      await refused({ from: bad, into: "beta" }, "invalid_slug");
      await refused({ from: "alpha", into: bad }, "invalid_slug");
    }
    await refused({ from: "alpha", into: "alpha" }, "same_project");
    await refused({ from: "alpha", into: "nowhere" }, "into_missing");
    await refused({ from: "nowhere", into: "beta" }, "from_missing");
    await refused({ from: "alpha", into: "beta", stateCard: "../x" }, "invalid_option");
    w("project-aliases.json", { version: 1, aliases: { gamma: { to: "beta" } } });
    core.resetProjectAliasCache();
    await refused({ from: "alpha", into: "gamma" }, "into_is_alias");
    w("project-aliases.json", { version: 1, aliases: { alpha: { to: "gamma" } } });
    core.resetProjectAliasCache();
    await refused({ from: "alpha", into: "beta" }, "from_aliased_elsewhere");
  });

  it("pending overflow above the cap blocks the merge", async () => {
    for (let i = 0; i < 120; i++) w(`projects/alpha/corrections/_pending/a${i}.json`, { id: `a${i}`, rule: `Always rule alpha ${i}`, kind: "correction", project: "alpha" });
    for (let i = 0; i < 100; i++) w(`projects/beta/corrections/_pending/b${i}.json`, { id: `b${i}`, rule: `Always rule beta ${i}`, kind: "correction", project: "beta" });
    const p = await plan();
    assert.equal(p.blockers.length, 1);
    assert.match(p.blockers[0], /220/);
    const before = snapshot();
    await assert.rejects(apply(), (e) => e.code === "blocked");
    assert.deepEqual(snapshot(), before);
  });

  it("lock contention aborts cleanly without writing", async () => {
    await seed();
    const before = snapshot();
    const release = await core.acquireLock("project-merge");
    try {
      await assert.rejects(apply(), (e) => e.name === "LockContentionError");
    } finally { release(); }
    assert.deepEqual(snapshot(), before);
  });

  it("merge ids are validated before they reach a path", async () => {
    for (const id of ["../../etc", "20261217T000000Z-zzzzzzzz", "20261217T000000Z-1234567", "x/../y", ""]) {
      await assert.rejects(core.undoProjectMerge({ mergeId: id }), (e) => e.code === "invalid_merge_id", id);
    }
    await assert.rejects(core.undoProjectMerge({ mergeId: "20261217T000000Z-12345678" }), (e) => e.code === "merge_not_found");
  });
});

describe("tenants", () => {
  it("a merge in one tenant leaves another tenant untouched", async () => {
    const a = mkRoot("ta"), b = mkRoot("tb");
    for (const t of [a, b]) {
      for (const p of ["alpha", "beta"]) {
        fs.mkdirSync(path.join(t, "projects", p, "journal"), { recursive: true });
        fs.writeFileSync(path.join(t, "projects", p, "journal", "2026-12-01.md"), `# ${p}\n`);
      }
    }
    const before = snapshot(b);
    const res = await core.withTenant({ root: a, sid: "a1a1a1", defaultProject: "main" }, () => core.applyProjectMerge({ from: "alpha", into: "beta", now: NOW, settleMs: 0 }));
    assert.equal(res.status, "completed");
    assert.ok(!fs.existsSync(path.join(a, "projects", "alpha")));
    assert.ok(fs.existsSync(path.join(a, "_merge-backups", res.merge_id)));
    assert.deepEqual(snapshot(b), before);
    assert.equal(core.resolveProjectAlias("alpha", b).slug, "alpha");
  });
});

// ─── review round 1 ──────────────────────────────────────────────────────────

const backupDirOf = () => {
  const ids = fs.readdirSync(P("_merge-backups")).filter((n) => /^\d{8}T\d{6}Z-[0-9a-f]{8}$/.test(n)).sort();
  return P("_merge-backups", ids.at(-1));
};
const ledgerRows = () => fs.readFileSync(path.join(backupDirOf(), "ops-done.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
/** Apply with one injected crash at the first point matching `match`; returns the point that fired. */
async function crashAt(match) {
  let fired = null;
  await assert.rejects(apply({ faultHook: (p) => { if (fired === null && match(p)) { fired = p; throw new Error(`injected at ${p}`); } } }), /injected/);
  assert.ok(fired, "the fault point was reached");
  return fired;
}
const lineCounts = (text) => {
  const m = new Map();
  for (const l of text.trim().split("\n")) m.set(l, (m.get(l) ?? 0) + 1);
  return m;
};

describe("F1 strict undo compares the live tree with the completion manifest", () => {
  it("a file added after the merge with an OLD mtime is still detected (strict undo refused, nothing touched)", async () => {
    await seed();
    const res = await apply();
    w("projects/beta/journal/2026-12-03.md", "# straggler written during the merge window\n");
    const old = new Date("2020-01-01T00:00:00Z");
    fs.utimesSync(P("projects", "beta", "journal", "2026-12-03.md"), old, old);
    const snap = snapshot();
    await assert.rejects(core.undoProjectMerge({ mergeId: res.merge_id }), (e) => {
      assert.equal(e.code, "undo_refused");
      assert.match(e.message, /2026-12-03\.md was added after the merge/);
      return true;
    });
    assert.deepEqual(snapshot(), snap);
  });

  it("a file changed in place with its mtime restored is detected too", async () => {
    await seed();
    const res = await apply();
    const f = P("projects", "beta", "state-card.md");
    const st = fs.statSync(f);
    fs.writeFileSync(f, r("projects/beta/state-card.md") + "\nedited later\n");
    fs.utimesSync(f, st.atime, st.mtime);
    await assert.rejects(core.undoProjectMerge({ mergeId: res.merge_id }), (e) => e.code === "undo_refused" && /state-card\.md changed after the merge/.test(e.message));
    const log = JSON.parse(fs.readFileSync(path.join(backupDirOf(), "merge-log.json"), "utf-8"));
    assert.ok(log.manifest && Object.keys(log.manifest.into).length > 0, "the manifest is in merge-log.json");
    assert.equal(log.manifest.from, null, "from was removed");
  });
});

describe("F2 ledger: a crash, then live writes to the target, then a re-run", () => {
  for (const win of ["ledger", "renamed", "written"]) {
    it(`_outcomes.jsonl (crash after ${win}): every row once, the live row kept`, async () => {
      await seed();
      await crashAt((p) => p === `corrections:${win}:corrections/_outcomes.jsonl`);
      const live = JSON.stringify({ correction_id: "live-row", project: "beta", kind: "retrieved", at: "2026-12-17T11:00:00Z" });
      fs.appendFileSync(P("projects", "beta", "corrections", "_outcomes.jsonl"), live + "\n");
      const res = await apply();
      assert.equal(res.status, "completed");
      const text = r("projects/beta/corrections/_outcomes.jsonl");
      const counts = lineCounts(text);
      assert.equal(counts.get(live), 1, "the live row survives, once");
      for (const [line, n] of counts) assert.equal(n, 1, `duplicated row: ${line}`);
      assert.equal(text.trim().split("\n").length, 6, "5 merged rows + the live one");
    });
  }

  it("a consolidated record (crash after APPLIED) is not summed twice; a live counter bump is kept", async () => {
    const { b1 } = await seed();
    await crashAt((p) => p.startsWith("corrections:written:corrections/consolidate/"));
    const file = fs.readdirSync(P("projects", "beta", "corrections")).find((n) => n.endsWith(".json") && !n.startsWith("_") && rj(`projects/beta/corrections/${n}`).id === b1.id);
    const rel = `projects/beta/corrections/${file}`;
    const merged = rj(rel);
    w(rel, { ...merged, retrieved_count: (merged.retrieved_count ?? 0) + 7 });
    await apply();
    assert.equal(rj(rel).retrieved_count, (merged.retrieved_count ?? 0) + 7, "summed exactly once, live bump preserved");
  });

  it("a moved correction (crash after the link, before APPLIED) is neither re-consolidated into its own copy nor stored again as -2", async () => {
    await seed();
    const point = await crashAt((p) => p.startsWith("corrections:moved:corrections/move/"));
    const key = point.slice("corrections:moved:".length);
    const intent = ledgerRows().find((x) => x.t === "intent" && x.key === key);
    const dest = intent.dest;
    const rec = rj(dest);
    w(dest, { ...rec, heeded_count: (rec.heeded_count ?? 0) + 3 });
    await apply();
    assert.equal(rj(dest).heeded_count, (rec.heeded_count ?? 0) + 3, "the live bump is kept, nothing folded in again");
    assert.equal(rj(dest).retrieved_count, rec.retrieved_count, "counters not summed a second time");
    const all = fs.readdirSync(P("projects", "beta", "corrections")).filter((n) => n.endsWith(".json") && !n.startsWith("_")).map((n) => rj(`projects/beta/corrections/${n}`));
    assert.equal(all.filter((x) => x.rule === rec.rule).length, 1, "one record for that rule");
    assert.ok(!all.some((x) => x.id === `${rec.id}-2` || x.id === `${rec.id}-3`), "no -N duplicate");
    const aside = P("projects", "beta", "_merged-from", "alpha", "corrections");
    const asideRecs = fs.existsSync(aside) ? fs.readdirSync(aside).map((n) => JSON.parse(fs.readFileSync(path.join(aside, n), "utf-8"))) : [];
    assert.ok(!asideRecs.some((x) => x.rule === rec.rule), "not kept aside as a 'consolidated' original");
  });

  it("a merged pending row (crash after APPLIED) is not summed twice; a live seen_count bump is kept", async () => {
    await seed();
    await crashAt((p) => p === "pending:written:pending/p-same.json");
    const rel = "projects/beta/corrections/_pending/p-same.json";
    const cur = rj(rel);
    assert.equal(cur.seen_count, 3);
    w(rel, { ...cur, seen_count: cur.seen_count + 10 });
    await apply();
    assert.equal(rj(rel).seen_count, 13);
  });

  it("a plain move (crash after the link) is not kept aside again after the destination changed", async () => {
    await seed();
    await crashAt((p) => p === "journal:moved:move:projects/alpha/journal/2026-12-02--card--s1.md");
    fs.appendFileSync(P("projects", "beta", "journal", "2026-12-02--card--s1.md"), "live edit\n");
    await apply();
    assert.match(r("projects/beta/journal/2026-12-02--card--s1.md"), /live edit/);
    assert.ok(!ex("projects/beta/_merged-from/alpha/journal/2026-12-02--card--s1.md"), "no keep-aside copy");
    assert.ok(!ex("projects/alpha"));
  });

  it("a source that changed after its content was merged is kept in place and reported, never removed", async () => {
    await seed();
    await crashAt((p) => p === "journal:renamed:journal/2026-12-01.md");
    fs.appendFileSync(P("projects", "alpha", "journal", "2026-12-01.md"), "written to the old folder after the merge\n");
    const res = await apply();
    assert.equal(res.status, "completed");
    assert.equal(res.from_dir_removed, false);
    assert.deepEqual(res.leftovers, ["projects/alpha/journal/2026-12-01.md"]);
    assert.match(r("projects/alpha/journal/2026-12-01.md"), /after the merge/);
    assert.ok(res.plan.warnings.some((x) => x.startsWith("kept in place: projects/alpha/journal/2026-12-01.md")), res.plan.warnings.join("\n"));
    assert.equal(r("projects/beta/journal/2026-12-01.md").split("merged from project \"alpha\"").length - 1, 1, "appended once");
  });
});

describe("F3 journal phase holds the journal writers' locks", () => {
  it("a journal write to the same day file during the merge is not lost", async () => {
    const today = core.todayISO();
    w(`projects/alpha/journal/${today}.md`, `# ${today}\n\nalpha line\n`);
    w(`projects/beta/journal/${today}.md`, `# ${today}\n\nbeta line\n`);
    let pending = null;
    let raced = false;
    const res = await apply({ faultHook: (p) => {
      if (p !== `journal:ledger:journal/${today}.md`) return;
      if (fs.existsSync(P(".lock-journal-day-beta"))) {
        pending = core.journalWrite({ project: "beta", content: "LIVE-WRITE-DURING-MERGE" }); // waits for the lock
      } else {
        raced = true; // the writer holds no lock to wait on: it writes now, as a concurrent process would
        fs.appendFileSync(P("projects", "beta", "journal", `${today}.md`), "\nLIVE-WRITE-DURING-MERGE\n");
      }
    } });
    assert.equal(res.status, "completed");
    const wrote = pending ? await pending : null;
    const text = r(`projects/beta/journal/${today}.md`);
    assert.match(text, /alpha line/);
    const dir = P("projects", "beta", "journal");
    const all = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => fs.readFileSync(path.join(dir, f), "utf-8")).join("\n");
    assert.match(all, /LIVE-WRITE-DURING-MERGE/, raced ? "lost: the merge rewrote the file without the writers' lock"
      : `the waiting write is missing: ${JSON.stringify(wrote)} files=${fs.readdirSync(dir).join(",")}`);
    assert.equal(raced, false, "the merge held journal-day-beta while it rewrote the day file");
  });
});

describe("F4 undo order", () => {
  it("an older merge cannot be undone (even with --force) while a later merge of one of its projects is in place", async () => {
    await seed();
    const first = await apply();
    const second = await core.applyProjectMerge({ from: "beta", into: "gamma", now: NOW, settleMs: 0 });
    assert.equal(second.status, "completed");
    for (const force of [false, true]) {
      const snap = snapshot();
      await assert.rejects(core.undoProjectMerge({ mergeId: first.merge_id, force }), (e) => {
        assert.equal(e.code, "later_merge");
        assert.match(e.message, new RegExp(second.merge_id));
        assert.match(e.agent_instruction, new RegExp(`undo ${second.merge_id} first`));
        return true;
      });
      assert.deepEqual(snapshot(), snap, "nothing touched");
    }
    assert.equal((await core.undoProjectMerge({ mergeId: second.merge_id })).mode, "strict");
    assert.equal((await core.undoProjectMerge({ mergeId: first.merge_id })).mode, "strict");
  });
});

describe("F5 undo and backup under failure", () => {
  it("an undo that fails part-way is logged with what it did and how to finish; --force finishes it", async () => {
    await seed();
    const alphaBefore = snapshot(P("projects", "alpha"));
    const betaBefore = snapshot(P("projects", "beta"));
    const res = await apply();
    await assert.rejects(core.undoProjectMerge({ mergeId: res.merge_id, faultHook: (p) => { if (p === "undo:restored-into") throw new Error("injected undo crash"); } }), /injected undo crash/);
    const log = JSON.parse(fs.readFileSync(path.join(backupDirOf(), "merge-log.json"), "utf-8"));
    assert.equal(log.undone, undefined);
    assert.equal(log.undo_failures.length, 1);
    assert.match(log.undo_failures[0].error, /injected undo crash/);
    assert.ok(log.undo_failures[0].done.some((d) => d.startsWith("restored projects/beta")));
    assert.match(log.undo_failures[0].recovery, /merge-undo .* --force/);
    const u = await core.undoProjectMerge({ mergeId: res.merge_id, force: true });
    assert.equal(u.mode, "force");
    assert.deepEqual(snapshot(P("projects", "alpha")), alphaBefore);
    assert.deepEqual(snapshot(P("projects", "beta")), betaBefore);
  });

  it("undo takes the project locks: a held writer lock refuses it before anything moves", async () => {
    await seed();
    const res = await apply();
    const snap = snapshot();
    const release = await core.acquireLock("corrections-beta");
    try {
      await assert.rejects(core.undoProjectMerge({ mergeId: res.merge_id }), (e) => e.name === "LockContentionError");
    } finally { release(); }
    assert.deepEqual(snapshot(), snap);
  });

  const tamperBackup = () => {
    const d = backupDirOf();
    fs.appendFileSync(path.join(d, "projects", "beta", "journal", "2026-12-01.md"), "tampered\n");
  };
  it("a backup that does not verify is copied once more; a good second copy lets the merge run", async () => {
    await seed();
    const res = await apply({ faultHook: (p) => { if (p === "backup:copied:1") tamperBackup(); } });
    assert.equal(res.status, "completed");
    assert.equal(fs.readFileSync(path.join(backupDirOf(), "projects", "beta", "journal", "2026-12-01.md"), "utf-8"), "# 2026-12-01\n\nbeta worked on deploys\n");
  });

  it("a backup that fails verification twice is removed and the merge aborts with backup_mismatch, nothing else touched", async () => {
    await seed();
    const before = snapshot(root, ["_merge-backups"]);
    await assert.rejects(apply({ faultHook: (p) => { if (p.startsWith("backup:copied:")) tamperBackup(); } }), (e) => e.code === "backup_mismatch");
    assert.deepEqual(snapshot(root, ["_merge-backups"]), before);
    assert.deepEqual(fs.readdirSync(P("_merge-backups")), [], "this run's unverified backup is gone");
    assert.equal(core.resolveProjectAlias("alpha").slug, "alpha", "no alias");
  });

  it("an unverified backup left by a crash is marked aborted and a fresh merge runs", async () => {
    await seed();
    await assert.rejects(apply({ faultHook: (p) => { if (p === "backup:copied:1") throw new Error("crash during backup"); } }), /crash during backup/);
    const [stale] = core.listProjectMerges();
    assert.equal(stale.status, "started");
    assert.ok(ex("projects/alpha"), "nothing moved");
    assert.equal((await plan()).mode, "merge", "an unverified merge is not resumed");
    const res = await apply();
    assert.equal(res.status, "completed");
    assert.notEqual(res.merge_id, stale.merge_id);
    assert.equal(core.listProjectMerges().find((m) => m.merge_id === stale.merge_id).status, "aborted");
  });

  it("a failure after the phases (final check) is logged as failed and the re-run completes", async () => {
    await seed();
    await crashAt((p) => p === "final:check");
    const [m] = core.listProjectMerges();
    assert.equal(m.status, "failed");
    const log = JSON.parse(fs.readFileSync(path.join(backupDirOf(), "merge-log.json"), "utf-8"));
    assert.equal(log.phases.at(-1).phase, "final");
    assert.equal(log.manifest, undefined);
    const res = await apply();
    assert.equal(res.status, "completed");
    assert.equal(res.merge_id, m.merge_id);
  });
});

describe("fault injection: alias, state-card, misc and mid root-files", () => {
  for (const point of ["alias:end", "state-card:end", "misc:end", "root-files:done:insights-index.json", "root-files:done:awareness-state.json", "root-files:done:recent-sessions.jsonl"]) {
    it(`a failure at ${point} is logged and a re-run completes without duplicates`, async () => {
      await seed();
      await crashAt((p) => p === point);
      const [m] = core.listProjectMerges();
      assert.equal(m.status, "failed");
      const log = JSON.parse(fs.readFileSync(path.join(backupDirOf(), "merge-log.json"), "utf-8"));
      assert.equal(log.phases.at(-1).phase, point.split(":")[0]);
      const res = await apply();
      assert.equal(res.status, "completed");
      assert.equal(res.merge_id, m.merge_id);
      assert.ok(!ex("projects/alpha"));
      assert.equal(r("projects/beta/corrections/_outcomes.jsonl").trim().split("\n").length, 5);
      assert.deepEqual(rj("insights-index.json").insights[0].projects, ["beta"]);
      assert.equal(rj("awareness-state.json").topInsights[0].source_project, "beta");
      assert.ok(!r("recent-sessions.jsonl").includes('"slug":"alpha"'));
      assert.equal(r("projects/beta/state-card.md").includes("alpha goal"), true);
      assert.equal(core.listProjectMerges().length, 1);
    });
  }
});

describe("S3 prototype keys", () => {
  it("correction ids `constructor` and `toString` survive the outcome-ledger remap", async () => {
    w("projects/beta/journal/2026-12-01.md", "# beta\n");
    for (const id of ["constructor", "toString"]) {
      w(`projects/alpha/corrections/${id}.json`, { id, date: "2026-12-01", severity: "p1", project: "alpha", rule: `Always check ${id} handling`, context: "x", tags: [] });
    }
    w("projects/alpha/corrections/_outcomes.jsonl", ["constructor", "toString"].map((id) => JSON.stringify({ correction_id: id, project: "alpha", kind: "retrieved", at: "2026-12-02T00:00:00Z" })).join("\n") + "\n");
    const p = await plan();
    assert.equal(p.id_map.constructor, "constructor");
    assert.equal(p.id_map.toString, "toString");
    await apply();
    const rows = r("projects/beta/corrections/_outcomes.jsonl").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(rows.map((x) => x.correction_id).sort(), ["constructor", "toString"]);
    assert.ok(rows.every((x) => x.project === "beta"));
    assert.ok(ex("projects/beta/corrections/constructor.json"));
  });

  it("a project named `constructor` can be merged into and out of", async () => {
    w("projects/constructor/journal/2026-12-01.md", "# c\n");
    w("projects/alpha/journal/2026-12-02.md", "# a\n");
    const res = await core.applyProjectMerge({ from: "alpha", into: "constructor", now: NOW, settleMs: 0 });
    assert.equal(res.status, "completed");
    assert.equal(r("projects/constructor/journal/2026-12-02.md"), "# a\n");
    w("projects/beta/journal/2026-12-03.md", "# b\n");
    const res2 = await core.applyProjectMerge({ from: "constructor", into: "beta", now: NOW, settleMs: 0 });
    assert.equal(res2.status, "completed");
    core.resetProjectAliasCache();
    assert.equal(core.resolveProjectAlias("constructor").slug, "beta");
  });
});

describe("S4 a tampered merge log is refused before anything moves", () => {
  const tampered = [
    ["from_dir names the projects folder", (log) => { log.from_dir = "projects"; }],
    ["from_dir names a sibling project", (log) => { log.from_dir = "gamma"; }],
    ["into_dir names a sibling project", (log) => { log.into_dir = "gamma"; }],
    ["a root file outside the allowlist", (log) => { log.root_files.push({ rel: "user/../x", existed: true, pre_hash: null, post_hash: null }); }],
    ["a drive-letter root file", (log) => { log.root_files.push({ rel: "C:evil", existed: true, pre_hash: null, post_hash: null }); }],
    ["an unrelated root file", (log) => { log.root_files.push({ rel: "config.json", existed: true, pre_hash: null, post_hash: null }); }],
  ];
  for (const [name, edit] of tampered) {
    it(name, async () => {
      await seed();
      const res = await apply();
      const f = path.join(backupDirOf(), "merge-log.json");
      const log = JSON.parse(fs.readFileSync(f, "utf-8"));
      edit(log);
      fs.writeFileSync(f, JSON.stringify(log));
      const snap = snapshot();
      for (const force of [false, true]) {
        await assert.rejects(core.undoProjectMerge({ mergeId: res.merge_id, force }), (e) => e.code === "corrupt_log");
      }
      assert.deepEqual(snapshot(), snap);
    });
  }
});

describe("S5 backup size in the dry-run", () => {
  it("the plan states the backup's bytes and file count, and the rendered plan says it counts toward the quota", async () => {
    await seed();
    const p = await plan();
    let files = 0, bytes = 0;
    for (const d of ["alpha", "beta"]) for (const [rel] of Object.entries(snapshot(P("projects", d)))) { files++; bytes += fs.statSync(P("projects", d, ...rel.split("/"))).size; }
    for (const rf of p.root_files) if (fs.existsSync(P(...rf.split("/")))) { files++; bytes += fs.statSync(P(...rf.split("/"))).size; }
    assert.deepEqual(p.backup_estimate, { bytes, files });
    const text = core.formatProjectMergePlan(p);
    assert.match(text, new RegExp(`backup: about .* in ${files} file\\(s\\)`));
    assert.match(text, /storage quota/);
  });
});

describe("N3 unreadable correction records", () => {
  it("are listed once in the dry-run", async () => {
    await seed();
    w("projects/alpha/corrections/broken.json", "{ not json");
    const p = await plan();
    assert.equal(p.ops.filter((o) => o.path === "projects/alpha/corrections/broken.json").length, 1);
    assert.equal(p.collisions.filter((c) => c === "projects/alpha/corrections/broken.json").length, 1);
  });
});

// ─── review round 2 ──────────────────────────────────────────────────────────

const mergeLog = () => JSON.parse(fs.readFileSync(path.join(backupDirOf(), "merge-log.json"), "utf-8"));
const byRel = (a, b) => (a.rel < b.rel ? -1 : 1);

describe("R1 writes that land in the target while the merge runs", () => {
  it("a merge with no concurrent write records an empty list (rebuild outputs, indexes and moved files are the merge's own)", async () => {
    await seed();
    const res = await apply();
    assert.deepEqual(res.concurrent_writes, []);
    assert.deepEqual(mergeLog().concurrent_writes, []);
    assert.ok(!res.plan.warnings.some((x) => x.startsWith("written while the merge ran")), res.plan.warnings.join("\n"));
  });

  it("are named in the result and warnings; strict undo refuses and names them; --force keeps them and says where", async () => {
    await seed();
    const res = await apply({ faultHook: (p) => {
      if (p === "palace:end") w("projects/beta/notes/agent-save.md", "saved through the alias during the merge\n");
      if (p === "corrections:end") fs.appendFileSync(P("projects", "beta", "journal", "2026-12-01.md"), "\nLATE LINE\n");
    } });
    assert.equal(res.status, "completed");
    assert.deepEqual(res.concurrent_writes.map(({ rel, how }) => ({ rel, how })).sort(byRel), [
      { rel: "projects/beta/journal/2026-12-01.md", how: "changed" },
      { rel: "projects/beta/notes/agent-save.md", how: "added" },
    ]);
    assert.deepEqual(mergeLog().concurrent_writes.map((c) => c.rel).sort(), ["projects/beta/journal/2026-12-01.md", "projects/beta/notes/agent-save.md"]);
    for (const rel of ["projects/beta/journal/2026-12-01.md", "projects/beta/notes/agent-save.md"]) {
      assert.ok(res.plan.warnings.some((x) => x.startsWith("written while the merge ran") && x.endsWith(rel)), rel);
    }
    const snap = snapshot();
    await assert.rejects(core.undoProjectMerge({ mergeId: res.merge_id }), (e) => {
      assert.equal(e.code, "concurrent_writes");
      assert.match(e.message, /projects\/beta\/notes\/agent-save\.md/);
      assert.match(e.message, /projects\/beta\/journal\/2026-12-01\.md/);
      assert.match(e.agent_instruction, /--force/);
      assert.match(e.agent_instruction, /kept/);
      return true;
    });
    assert.deepEqual(snapshot(), snap, "a refused undo changes nothing");
    const u = await core.undoProjectMerge({ mergeId: res.merge_id, force: true });
    assert.equal(u.mode, "force");
    const note = u.not_restored.find((n) => n.startsWith("written while the merge ran: projects/beta/notes/agent-save.md (kept: now at "));
    assert.ok(note, u.not_restored.join("\n"));
    const displaced = fs.readdirSync(P("_merge-backups", res.merge_id)).find((n) => n.startsWith("undo-"));
    assert.equal(fs.readFileSync(P("_merge-backups", res.merge_id, displaced, "projects", "beta", "notes", "agent-save.md"), "utf-8"), "saved through the alias during the merge\n");
    assert.ok(!ex("projects/beta/notes/agent-save.md"), "the restored folder is the pre-merge one");
  });
});

describe("R2 a destination written by an unlocked writer between the merge's read and its rename", () => {
  const graphPoint = "palace:ledger:palace/graph.json";
  const liveEdge = (n) => {
    const g = rj("projects/beta/palace/graph.json");
    w("projects/beta/palace/graph.json", { ...g, edges: [...g.edges, { from: `live-${n}`, to: "x", type: "live", weight: 1 }] });
  };
  const edgeKeys = () => rj("projects/beta/palace/graph.json").edges.map((e) => `${e.from}>${e.to}`);

  it("is not overwritten: the merge is recomputed from the new content, so both the live write and the merge survive", async () => {
    await seed();
    let n = 0;
    const res = await apply({ faultHook: (p) => { if (p === graphPoint && n === 0) liveEdge(++n); } });
    assert.equal(res.status, "completed");
    const keys = edgeKeys();
    assert.ok(keys.includes("live-1>x"), "the live write survives");
    assert.ok(keys.includes("goals>architecture"), "the merged edge is there too");
    assert.equal(keys.filter((k) => k === "a>b").length, 1);
    assert.ok(res.plan.warnings.some((x) => x.startsWith("projects/beta/palace/graph.json was written by something else")), res.plan.warnings.join("\n"));
    assert.ok(res.concurrent_writes.some((c) => c.rel === "projects/beta/palace/graph.json" && c.how === "merged"));
    assert.ok(ledgerRows().some((x) => x.t === "void" && x.key === "palace/graph.json"));
  });

  it("three races in a row fail the phase (logged, nothing overwritten) and a re-run completes", async () => {
    await seed();
    let n = 0;
    await assert.rejects(apply({ faultHook: (p) => { if (p === graphPoint) liveEdge(++n); } }), /kept changing/);
    assert.equal(n, 3);
    const log = mergeLog();
    assert.equal(log.status, "failed");
    assert.equal(log.phases.at(-1).phase, "palace");
    assert.match(log.phases.at(-1).error, /palace\/graph\.json kept changing/);
    assert.deepEqual(edgeKeys().filter((k) => k.startsWith("live-")), ["live-1>x", "live-2>x", "live-3>x"], "every live write is still there");
    const res = await apply();
    assert.equal(res.status, "completed");
    const keys = edgeKeys();
    for (const k of ["live-1>x", "live-2>x", "live-3>x", "goals>architecture"]) assert.ok(keys.includes(k), k);
  });
});

describe("R3 undo order with an unfinished later merge", () => {
  it("an older merge cannot be undone while a later merge of one of its projects failed after its backup (resume it first)", async () => {
    await seed();
    const first = await apply();
    await assert.rejects(core.applyProjectMerge({ from: "beta", into: "gamma", now: NOW, settleMs: 0, faultHook: (p) => { if (p === "alias:end") throw new Error("injected later crash"); } }), /injected later crash/);
    const second = core.listProjectMerges().find((m) => m.from === "beta");
    assert.equal(second.status, "failed");
    for (const force of [false, true]) {
      const snap = snapshot();
      await assert.rejects(core.undoProjectMerge({ mergeId: first.merge_id, force }), (e) => {
        assert.equal(e.code, "later_merge");
        assert.match(e.message, new RegExp(`${second.merge_id} \\(beta → gamma, failed\\)`));
        assert.match(e.agent_instruction, /resume it first \(`ar project merge beta gamma --apply`\)/);
        return true;
      });
      assert.deepEqual(snapshot(), snap, "nothing touched");
    }
    const done = await core.applyProjectMerge({ from: "beta", into: "gamma", now: NOW, settleMs: 0 });
    assert.equal(done.merge_id, second.merge_id);
    await core.undoProjectMerge({ mergeId: second.merge_id });
    assert.equal((await core.undoProjectMerge({ mergeId: first.merge_id })).mode, "strict");
  });
});

describe("R4 a torn ledger line", () => {
  it("does not swallow the next record, and the resume reads that record", async () => {
    await seed();
    await crashAt((p) => p.includes(":written:"));
    const ledger = path.join(backupDirOf(), "ops-done.jsonl");
    const torn = '{"t":"intent","key":"torn-by-a-crash';
    fs.appendFileSync(ledger, torn);
    const second = await crashAt((p) => p.includes(":written:"));
    const lines = fs.readFileSync(ledger, "utf-8").split("\n");
    const at = lines.indexOf(torn);
    assert.ok(at >= 0, "the torn line stays on a line of its own");
    const next = JSON.parse(lines[at + 1]);
    assert.ok(next && typeof next.key === "string", "the record after it is intact");
    const key = second.split(":written:")[1];
    const rows = lines.filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
    assert.ok(rows.some((x) => x.t === "intent" && x.key === key) && rows.some((x) => x.t === "applied" && x.key === key));
    const res = await apply();
    assert.equal(res.status, "completed");
    assert.equal(r("projects/beta/journal/2026-12-01.md").split("merged from project \"alpha\"").length - 1, 1, "appended once");
    assert.equal(r("projects/beta/corrections/_outcomes.jsonl").trim().split("\n").length, 5, "every outcome row once");
  });
});

describe("R5 a record with the same rule that arrives after its consolidation", () => {
  it("is kept aside with an explicit warning naming it (its counters are not in the live record)", async () => {
    const { a1, b1 } = await seed();
    await crashAt((p) => p.startsWith("corrections:written:corrections/consolidate/"));
    const dir = P("projects", "alpha", "corrections");
    const orig = fs.readdirSync(dir).find((n) => n.endsWith(".json") && !n.startsWith("_") && rj(`projects/alpha/corrections/${n}`).id === a1.id);
    w("projects/alpha/corrections/deploy-gate-late.json", { ...rj(`projects/alpha/corrections/${orig}`), id: "deploy-gate-late", retrieved_count: 40 });
    const res = await apply();
    assert.equal(res.status, "completed");
    const warn = res.plan.warnings.find((x) => x.startsWith('not merged: projects/alpha/corrections/deploy-gate-late.json ("deploy-gate-late")'));
    assert.ok(warn, res.plan.warnings.join("\n"));
    assert.match(warn, new RegExp(`same rule as "${b1.id}"`));
    assert.match(warn, /NOT in projects\/beta\/corrections\//);
    assert.ok(!res.plan.warnings.some((x) => x.startsWith(`not merged: projects/alpha/corrections/${orig}`)), "the consolidated original is not reported");
    assert.ok(ex("projects/beta/_merged-from/alpha/corrections/deploy-gate-late.json"), "kept aside");
  });
});

describe("R8 ledger paths are re-checked on disk before an unlink", () => {
  it("a folder swapped for a symlink/junction between the move and the source removal is never deleted through", async (t) => {
    const outside = mkRoot("outside");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    try {
      fs.mkdirSync(path.join(outside, "probe-target"));
      fs.symlinkSync(path.join(outside, "probe-target"), path.join(outside, "probe-link"), linkType);
    } catch {
      t.skip("this platform cannot create a directory link without privileges");
      return;
    }
    w("projects/beta/journal/2026-12-01.md", "# beta\n");
    const rec = { id: "rule-x", date: "2026-12-01", severity: "p1", project: "alpha", rule: "Always check the symlink case", context: "x", tags: [] };
    w("projects/alpha/corrections/rule-x.json", rec);
    const victim = path.join(outside, "corrections", "rule-x.json");
    let bytes = null;
    // The step is linked into place; before its source is removed, the source folder becomes a link to a folder
    // outside the store holding a byte-identical file (the hash check alone would delete it).
    const res = await apply({ faultHook: (p) => {
      if (p !== "corrections:moved:corrections/move/rule-x.json") return;
      fs.renameSync(P("projects", "alpha", "corrections"), path.join(outside, "corrections"));
      fs.symlinkSync(path.join(outside, "corrections"), P("projects", "alpha", "corrections"), linkType);
      bytes = fs.readFileSync(victim);
    } });
    assert.ok(bytes, "the swap happened");
    assert.equal(res.status, "completed");
    assert.ok(fs.existsSync(victim), "the file behind the link was not deleted");
    assert.ok(fs.readFileSync(victim).equals(bytes));
    assert.ok(res.plan.warnings.some((x) => x.startsWith("not removed: projects/alpha/corrections/rule-x.json")), res.plan.warnings.join("\n"));
    assert.equal(rj("projects/beta/corrections/rule-x.json").project, "beta");
  });
});
