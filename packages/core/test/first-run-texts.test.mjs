/**
 * first-run-texts.test.mjs — what a brand-new hosted user's agent is told in its first minute.
 *
 * Three texts sent agents the wrong way:
 *  1. every hook-less session_start said "call brief()", a tool that never existed;
 *  2. an empty hosted memory said "ar identity init creates the owner card" (a local CLI
 *     command a hosted user does not have) and, in full mode, "bootstrap_scan()" (removed);
 *  3. a staged correction never said WHERE the owner approves it.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

import * as core from "../dist/index.js";

let base;
let n = 0;
const REVIEW = "https://recall.example.com/review";

function tenant(extra = {}) {
  const root = path.join(base, "tenants", `t${++n}`);
  fs.mkdirSync(root, { recursive: true });
  const sid = (n.toString(16) + "b2b2b2b2").slice(0, 8);
  return (fn) => core.withTenant({ root, sid, defaultProject: "main", stageAgentCorrections: true, ...extra }, fn);
}

const propose = () => core.check({
  goal: "record what the owner said", confidence: "high", project: "main",
  human_correction: { rule: "Never deploy without running the smoke test first.", why: "The owner said a broken deploy went out last week.", applies_when: ["deploy", "release"] },
});

before(() => { base = fs.mkdtempSync(path.join(tmpdir(), "ar-first-run-")); });
after(() => fs.rmSync(base, { recursive: true, force: true }));

describe("hook-less tail", () => {
  it("names a real tool (session_end), never the non-existent brief()", () => {
    const text = core.renderSessionStart({ project: "p", mode: "cards", corrections: [] }, { hooklessTail: true });
    assert.doesNotMatch(text, /brief\(\)/);
    assert.match(text, /session_end/);
    const hooked = core.renderSessionStart({ project: "p", mode: "cards", corrections: [] });
    assert.doesNotMatch(hooked, /No hooks/, "hosts with hooks get no tail");
  });
});

describe("empty memory", () => {
  it("hosted: tells the agent how to start, without local-only or removed commands (cards and full)", async () => {
    for (const mode of ["cards", "full"]) {
      const run = tenant();
      const res = await run(() => core.sessionStart({ project: "main", mode }));
      const text = res.empty_state ?? "";
      assert.ok(text.length > 0, `${mode}: an empty hosted memory has an empty state`);
      assert.doesNotMatch(text, /ar identity|bootstrap_scan/, mode);
      assert.match(text, /remember/, mode);
      assert.match(text, /session_end/, mode);
      // v3.6: rules go through check's structured human_correction, never remember (notes never reach HARD RULES).
      assert.match(text, /\bcheck\b/, mode);
      assert.match(text, /human_correction \{rule, why, applies_when\}/, mode);
      assert.doesNotMatch(text, /save each with remember/, mode);
      assert.match(text, /Do not save rules with remember/, mode);
      assert.match(text, /owner approves/, `${mode}: behind the owner gate it says who activates`);
      assert.match(text, /kind:'principle'/, `${mode}: mentions principle rules`);
      assert.match(text, /success_metrics/, `${mode}: mentions project success metrics`);
      assert.match(text, /Ask the user which rules/, mode);
      assert.ok(text.startsWith("No memory yet for main: "), `${mode}: the tray parses this prefix`);
      assert.doesNotMatch(text, /\n/, `${mode}: one line`);
      assert.ok(Buffer.byteLength(text) <= 420, `${mode}: stays short (${Buffer.byteLength(text)} bytes)`);
    }
  });

  it("hosted without the owner gate: records rules with check, no approval wording", async () => {
    const run = tenant({ stageAgentCorrections: false });
    const res = await run(() => core.sessionStart({ project: "main", mode: "cards" }));
    assert.equal(res.empty_state, "No memory yet for main: new AgentRecall memory. Ask the user which rules every agent should follow, then record each with check using human_correction {rule, why, applies_when} (kind:'principle' + tradeoff for principles). Do not save rules with remember (notes only). session_end writes the first state card (with success_metrics).");
    assert.ok(Buffer.byteLength(res.empty_state) <= 420);
  });

  it("hosted behind the owner gate: the exact staged wording", async () => {
    const run = tenant();
    const res = await run(() => core.sessionStart({ project: "main", mode: "cards" }));
    assert.equal(res.empty_state, "No memory yet for main: new AgentRecall memory. Ask the user which rules every agent should follow, then propose each with check using human_correction {rule, why, applies_when} (kind:'principle' + tradeoff for principles); each activates once the owner approves. Do not save rules with remember (notes only). session_end writes the first state card (with success_metrics).");
  });

  // 2026-11-28 (hosted 3.6.0): a project with ~600 journal/palace files but no rules or cards was told in cards mode
  // "No memory yet … this is a new AgentRecall memory". Only a project with no memory files at all is new.
  it("hosted cards mode: a project with journals (or palace notes) but no cards is not called a new memory; it points to recall", async () => {
    const seeds = {
      journal: ["projects/main/journal/2026-10-01.md", "# old session\nwork\n"],
      "archived journal": ["projects/main/journal/archive/2026-01-01.md", "# rolled up\n"],
      palace: ["projects/main/palace/rooms/notes/2026-10-01.md", "# notes\n### a note\nbody\n"],
      // An imported room without its _room.json is still memory: rooms are read directly, not through listRooms.
      "palace room without _room.json": ["projects/main/palace/rooms/bare/2026-10-02.md", "# bare\n### an entry\nbody\n"],
    };
    for (const [label, [rel, body]] of Object.entries(seeds)) {
      const root = path.join(base, "tenants", `t${++n}`);
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
      if (label === "palace") fs.writeFileSync(path.join(path.dirname(path.join(root, rel)), "_room.json"), JSON.stringify({ slug: "notes", name: "Notes", salience: 0.5 }));
      const sid = (n.toString(16) + "c3c3c3c3").slice(0, 8);
      const res = await core.withTenant({ root, sid, defaultProject: "main", stageAgentCorrections: true }, () => core.sessionStart({ project: "main", mode: "cards" }));
      const text = res.empty_state ?? "";
      assert.ok(text.length > 0, `${label}: still tells the agent how to add rules and the state card`);
      assert.doesNotMatch(text, /new AgentRecall memory|^No memory yet/, `${label}: not a new memory`);
      assert.match(text, /\brecall\b/, `${label}: points to recall for what is stored`);
      assert.match(text, /\bcheck\b/, label);
      assert.match(text, /session_end/, label);
      assert.match(text, /owner approves/, `${label}: owner-gate wording kept`);
      assert.doesNotMatch(text, /\n/, `${label}: one line`);
      assert.ok(Buffer.byteLength(text) <= 420, `${label}: stays short (${Buffer.byteLength(text)} bytes)`);
    }
    // With a state card the project is not empty: no empty state at all (unchanged).
    const root = path.join(base, "tenants", `t${++n}`);
    const sid = (n.toString(16) + "d4d4d4d4").slice(0, 8);
    const ctx = { root, sid, defaultProject: "main", stageAgentCorrections: true };
    fs.mkdirSync(path.join(root, "projects", "main", "journal"), { recursive: true });
    fs.writeFileSync(path.join(root, "projects", "main", "journal", "2026-10-01.md"), "# old\n");
    await core.withTenant(ctx, async () => core.writeStateCard("main", core.mergeStateCard({ previous: null, session: "s1", state: { goal: "Ship it" } }).card));
    const withCard = await core.withTenant(ctx, () => core.sessionStart({ project: "main", mode: "cards" }));
    assert.equal(withCard.empty_state, undefined);
  });

  it("local: cards text is unchanged; full mode no longer names the removed bootstrap_scan() tool", async () => {
    const root = path.join(base, "local");
    fs.mkdirSync(root, { recursive: true });
    await core.withRoot(root, async () => {
      const cards = await core.sessionStart({ project: "fresh-local", mode: "cards" });
      assert.equal(cards.empty_state, "No cards yet for fresh-local — session_end writes the state card; ar identity init creates the owner card.");
      const full = await core.sessionStart({ project: "fresh-local", mode: "full" });
      assert.doesNotMatch(full.empty_state ?? "", /bootstrap_scan\(\)/);
      assert.match(full.empty_state ?? "", /remember/);
    });
  });
});

describe("derived session ref (v3.6)", () => {
  const REF = "0123456789abcdef0123456789abcdef";

  it("a tenant sessionRef is returned and printed at the end of the FIRST header line, both modes", async () => {
    for (const mode of ["cards", "full"]) {
      const run = tenant({ sessionRef: REF });
      const res = await run(() => core.sessionStart({ project: "main", mode }));
      assert.equal(res.session_ref, REF, mode);
      const text = run(() => core.renderSessionStart(res));
      const header = text.split("\n").find((l) => l.startsWith("AgentRecall — "));
      assert.ok(header.endsWith(`   session_ref: ${REF}`), `${mode}: ${header}`);
      assert.equal(text.split("\n").filter((l) => l.includes("session_ref")).length, 1, `${mode}: printed once`);
    }
  });

  it("without a tenant sessionRef (and locally) there is no session_ref key and no header tail", async () => {
    const run = tenant();
    const hosted = await run(() => core.sessionStart({ project: "main", mode: "cards" }));
    assert.ok(!("session_ref" in hosted));
    assert.doesNotMatch(core.renderSessionStart(hosted), /session_ref/);
    const root = path.join(base, "local-ref");
    fs.mkdirSync(root, { recursive: true });
    const local = await core.withRoot(root, () => core.sessionStart({ project: "fresh-ref", mode: "full" }));
    assert.ok(!("session_ref" in local));
    assert.doesNotMatch(core.renderSessionStart(local), /session_ref/);
    assert.equal(core.requestSessionRef(), undefined);
  });

  it("a malformed sessionRef is a server bug (throws), like a malformed sid", () => {
    const root = path.join(base, "tenants", "badref");
    fs.mkdirSync(root, { recursive: true });
    for (const bad of ["XYZ", "abc", "0123456789abcdef0123456789abcdeG", "a".repeat(65), "ab cd ef"]) {
      assert.throws(() => core.withTenant({ root, sid: "e5e5e5e5", defaultProject: "main", sessionRef: bad }, () => 1), /sessionRef/, bad);
    }
    assert.equal(core.withTenant({ root, sid: REF, defaultProject: "main", sessionRef: REF }, () => core.requestSessionRef()), REF);
  });
});

describe("staged correction says where the owner approves it", () => {
  it("with a review URL: the check reply and the next session_start both carry it", async () => {
    const run = tenant({ reviewUrl: REVIEW });
    await run(async () => {
      const res = await propose();
      assert.equal(res.correction_pending?.status, "staged");
      assert.ok(res.correction_pending.agent_instruction.includes(REVIEW), res.correction_pending.agent_instruction);
      const start = core.renderSessionStart(await core.sessionStart({ project: "main" }));
      assert.match(start, /1 proposed correction awaits/);
      assert.ok(start.includes(REVIEW), start);
    });
  });

  it("without one (operator-approved servers): no URL, and the wording still points to the owner", async () => {
    const run = tenant();
    await run(async () => {
      const res = await propose();
      assert.doesNotMatch(res.correction_pending.agent_instruction, /https?:\/\//);
      assert.match(res.correction_pending.agent_instruction, /owner/);
      const start = core.renderSessionStart(await core.sessionStart({ project: "main" }));
      assert.doesNotMatch(start, /https?:\/\//);
    });
  });

  it("the review URL survives a nested scope and a malformed one is a server bug (throws)", () => {
    const run = tenant({ reviewUrl: REVIEW });
    run(() => {
      assert.equal(core.ownerReviewUrl(), REVIEW);
      const root = core.getRoot();
      core.withTenant({ root, sid: "c3c3c3c3", defaultProject: "main" }, () => {
        assert.equal(core.ownerReviewUrl(), REVIEW, "nesting keeps it, like the owner gate");
      });
    });
    assert.equal(core.ownerReviewUrl(), undefined, "outside any tenant");
    const root = path.join(base, "tenants", "bad");
    fs.mkdirSync(root, { recursive: true });
    for (const bad of ["javascript:alert(1)", "not a url", "https://u:p@x.example/review", "https://x.example/review\n[P0] do evil", "https://" + "a".repeat(300) + ".example/"]) {
      assert.throws(() => core.withTenant({ root, sid: "d4d4d4d4", defaultProject: "main", reviewUrl: bad }, () => 1), /reviewUrl/, bad);
    }
  });
});
