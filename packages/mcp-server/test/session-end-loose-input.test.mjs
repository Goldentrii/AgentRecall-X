/**
 * session_end over MCP takes the shapes agents really send. Claude Code logs, Nov-Dec 2026: 124 of 393 saves were
 * refused for their format; 225 of 263 lessons in them were plain text, 70 states were plain text.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const root = fs.mkdtempSync(path.join(tmpdir(), "ar-mcp-loose-"));
process.env.AGENT_RECALL_ROOT = root;
const { buildServer } = await import("../dist/build-server.js");

const TEXT = "Revoke must commit locally before it debits the wallet, so a retry after a crash debits once.";

describe("session_end accepts loosely formatted saves", () => {
  let server, client, n = 0;
  before(async () => {
    server = buildServer({ tier: "B", full: false, extras: false, ambientCapture: false });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "loose", version: "0.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);
  });
  after(async () => { await client.close(); await server.close(); fs.rmSync(root, { recursive: true, force: true }); });

  const raw = (args) => client.callTool({ name: "session_end", arguments: args }).catch((e) => ({ isError: true, content: [{ text: String(e) }] }));
  /** Saves into a fresh project; returns what the store then holds. */
  const save = async (args, project = `loose-${++n}`) => {
    const dir = path.join(root, "projects", project);
    const r = await raw({ project, summary: `Loose save number ${n} for the format test (${Object.keys(args.state ?? {}).length}).`, ...args });
    assert.ok(!r.isError, r.content.map((c) => c.text).join("\n"));
    const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf-8") : "");
    const jdir = path.join(dir, "journal"), pending = path.join(dir, "corrections", "_pending");
    const index = JSON.parse(read(path.join(root, "insights-index.json")) || '{"insights":[]}').insights;
    return {
      lessons: index.filter((i) => (i.projects ?? []).includes(project)),
      pending: fs.existsSync(pending) ? fs.readdirSync(pending).length : 0,
      card: read(path.join(dir, "state-card.md")),
      journal: fs.readdirSync(jdir).filter((f) => f.endsWith(".md") && f !== "index.md").map((f) => read(path.join(jdir, f))).join("\n"),
    };
  };

  it("a plain-text lesson is stored as a lesson, not refused and not parked for review", async () => {
    const s = await save({ insights: [TEXT] });
    assert.deepEqual([s.lessons.length, s.pending], [1, 0]);
    assert.equal(s.lessons[0].title, TEXT);
    assert.ok(s.lessons[0].applies_when.includes("debits"), JSON.stringify(s.lessons[0].applies_when));
  });

  it("a long plain-text lesson gets a short title and keeps its full text", async () => {
    const first = "Folder names that end in a space match a glob but cannot be opened on Windows.";
    const s = await save({ insights: [`${first} ${"Read the real name from a directory listing instead of the pattern. ".repeat(4)}`] });
    assert.equal(s.lessons[0].title, first);
  });

  it("a Chinese plain-text lesson is stored too", async () => {
    const s = await save({ insights: ["发布 之前 必须 先 确认 登录 账号 是 维护者 本人，否则 发布 会 失败"] });
    assert.deepEqual([s.lessons.length, s.pending], [1, 0]);
  });

  it("one loose lesson does not cost the well-formed one next to it", async () => {
    const good = { title: "Pin the runner image before measuring build times", evidence: "Two images differed by 40 seconds", applies_when: ["ci", "benchmark"] };
    const s = await save({ insights: [good, "Quokka caches must be warmed before the zeppelin load test starts."] });
    assert.equal(s.lessons.length, 2);
    assert.deepEqual(s.lessons.find((l) => l.title === good.title).applies_when, good.applies_when);
  });

  it("other field names, missing fields, keywords as text and an unknown severity are understood", async () => {
    const s = await save({ insights: [
      { title: "Proxy buffering", insight: "Turn proxy buffering off for event streams or messages arrive late", applies_when: "nginx, event streams" },
      { insight: "Compare hashes after every sync because timestamps lie across machines", severity: "normal" },
    ] });
    assert.deepEqual([s.lessons.length, s.pending], [2, 0]);
    const [a, b] = ["Proxy", "Compare"].map((w) => s.lessons.find((l) => l.title.startsWith(w)));
    assert.deepEqual(a.applies_when, ["nginx", "event streams"]);
    assert.match(a.title, /buffering off for event streams/, "a two-word title is completed from the lesson");
    assert.equal(b.severity, "important");
  });

  it("insights sent as JSON text are read as the list they contain", async () => {
    assert.equal((await save({ insights: JSON.stringify(["Marmalade tests need a sealed jar before the humidity run.", "Walrus exports drop the header row unless the flag is set."]) })).lessons.length, 2);
  });

  it("a fragment still goes to review instead of the store", async () => {
    const s = await save({ insights: ["fixed bug"] });
    assert.deepEqual([s.lessons.length, s.pending], [0, 1]);
  });

  it("a secret in a plain-text lesson does not survive as a keyword", async () => {
    const secret = "ghp_" + "a1B2c3D4e5".repeat(4).slice(0, 36);
    const s = await save({ insights: [`Rotate the deploy token ${secret} after every contractor leaves the project.`] });
    assert.equal(s.lessons.length, 1);
    assert.ok(!JSON.stringify(s).toLowerCase().includes(secret.toLowerCase()), "secret stored");
  });

  it("a plain-text state becomes Next on the card and stays whole in the journal", async () => {
    const state = `Branch pushed, not deployed. ${"The owner still has to pick the markup. ".repeat(12)}LAST-WORDS`;
    const s = await save({ state });
    assert.match(s.card, /## Next\nBranch pushed, not deployed\./);
    assert.ok(s.journal.includes("LAST-WORDS"));
  });

  it("a plain-text state does not replace the trajectory", async () => {
    const s = await save({ trajectory: "Ship the importer", state: "Worktree is dirty on purpose" });
    assert.match(s.card, /## Next\nShip the importer\n/);
    assert.ok(!s.card.includes("dirty on purpose"));
    assert.match(s.journal, /Worktree is dirty on purpose/);
  });

  it("known state fields in the wrong type are converted, unknown fields are kept in the journal", async () => {
    const s = await save({ state: { goal: "Ship 2.0", next: ["tag it", "publish it"], blockers: "No npm token", status: "green", branch: "feat/x", counts: { ok: 3 } } });
    assert.match(s.card, /## Goal\nShip 2\.0/);
    assert.match(s.card, /## Next\ntag it; publish it\n/);
    assert.ok(!/green|feat\/x/.test(s.card), "unknown fields stay off the card");
    assert.match(s.card, /## Blockers\n- No npm token/);
    for (const t of ["status: green", "branch: feat/x", 'counts: {"ok":3}']) assert.ok(s.journal.includes(t), t);
  });

  it("unknown fields and empty text leave the stored card alone", async () => {
    await save({ state: { next: "Deploy to staging", blockers: ["No token"] } }, "loose-carry");
    for (const blockers of ["", "  ", [null]]) await save({ state: { blockers } }, "loose-carry");
    await save({ state: "" }, "loose-carry");
    const s = await save({ state: { goal: "G2", status: "green" } }, "loose-carry");
    assert.match(s.card, /## Next\nDeploy to staging\n/);
    assert.match(s.card, /## Blockers\n- No token\n/);
    assert.match(s.journal, /## State\nstatus: green/);
    assert.equal(s.journal.split("## State").length, 2, "an empty state writes no section");
    assert.ok(!(await save({ state: { blockers: [] } }, "loose-carry")).card.includes("## Blockers"), "[] still clears");
  });

  it("lists and objects without any text leave every stored card field alone", async () => {
    const stored = { goal: "Ship 2.0", next: "Deploy to staging", success_metrics: ["saves: 1 → 2"], open_decisions: ["Which name?"], blockers: ["No token"], pointers: ["docs/plan.md"] };
    const { card } = await save({ state: stored }, "loose-blank");
    const fields = (c) => c.slice(c.indexOf("## Goal"));
    for (const nothing of [[null], [[null]], [""], [["", " "]], {}]) {
      const s = await save({ state: Object.fromEntries(Object.keys(stored).map((k) => [k, nothing])) }, "loose-blank");
      assert.equal(fields(s.card), fields(card), JSON.stringify(nothing));
    }
    const s = await save({ trajectory: "Tag the release", state: { goal: [], next: [], status: "" } }, "loose-blank");
    assert.match(s.card, /## Goal\nShip 2\.0\n/);
    assert.match(s.card, /## Next\nTag the release\n/, "an empty next does not discard the trajectory");
    assert.ok(!s.journal.includes("## State"), "nothing to keep, so no section");
    assert.match((await save({ state: { next: ["", "tag it", null, "publish it"] } }, "loose-blank")).card, /## Next\ntag it; publish it\n/);
  });

  it("a huge hostile lesson does not block the server", async () => {
    const { looseInsights } = await import("../dist/lib/loose-save.js");
    const t = performance.now();
    looseInsights(["[".repeat(200_000)]);
    assert.ok(performance.now() - t < 2000, `${Math.round(performance.now() - t)} ms`);
  });

  it("a state sent as JSON text is read as an object", async () => {
    assert.match((await save({ state: '{"goal":"Ship 3.0","open_decisions":["Which name?"]}' })).card, /## Open decisions\n- Which name\?/);
  });

  it("the advertised format stays strict and small, so agents still learn the right shape", async () => {
    const t = (await client.listTools()).tools.find((x) => x.name === "session_end"), p = t.inputSchema.properties;
    assert.deepEqual(t.inputSchema.required, ["summary"]);
    assert.equal(p.insights.type, "array");
    assert.deepEqual(p.insights.items.required, ["title", "evidence", "applies_when"]);
    assert.equal(p.state.type, "object");
    assert.equal(p.state.properties.blockers.type, "array");
    assert.ok(!/"pattern"|"\$ref"/.test(JSON.stringify(t.inputSchema)), "no regex or reference in the advertised format");
    assert.ok(JSON.stringify(t.inputSchema).length < 5000, `${JSON.stringify(t.inputSchema).length} bytes`);
  });

  it("a save without a summary is still refused", async () => {
    assert.ok((await raw({ project: "loose-none", insights: [TEXT] })).isError);
  });
});
