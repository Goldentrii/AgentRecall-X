/**
 * content-guard-serialized-json.test.mjs — secrets hidden by JSON escaping.
 *
 * Six stores scrubbed their data only AFTER JSON.stringify. In JSON a tab is
 * the two characters `\t`, a line break is `\n` and a backslash is doubled, so
 * a rule that needs real whitespace, a word boundary or a quoted value did not
 * match and the secret was saved in full.
 *
 * Second part: text that was cut to a length before it was scrubbed (half a
 * secret is no longer recognised as one), and the outcomes ledger, which was
 * not scrubbed at all.
 *
 * Every store is written through its public API and read back from disk.
 * All secrets are synthetic and built by concatenation.
 */
import { describe, it, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

const VALUE = "Fake" + "Pw" + "4471" + "xyz";
const HIDDEN_BY_ESCAPING = {
  "tab after the separator": `Always rotate password:\t${VALUE} for the gateway`,
  "line break before the key": `Rotate the gateway login.\npassword is ${VALUE} today`,
  "backslash inside a quoted value": `Rotate password="fake\\${VALUE}" for the gateway`,
};

const P = "json-scrub";
let core;
let root;
const inProject = (...parts) => path.join(root, "projects", P, ...parts);

/** store name → write the payload through the public API, return the file it lands in. */
const STORES = {
  "awareness-state.json (session_end lesson evidence)": async (text) => {
    await core.sessionEnd({
      summary: "Rotated the gateway login and checked the service.",
      insights: [{ title: "Gateway logins must be rotated every month", evidence: text, applies_when: ["gateway"] }],
      project: P,
    });
    return path.join(root, "awareness-state.json");
  },
  "awareness-archive.json": async (text) => {
    await core.writeAwarenessArchive([{
      id: "i1", title: "Gateway logins must be rotated", evidence: text, confirmations: 1,
      lastConfirmed: "2026-12-31", appliesWhen: ["gateway"], source: "test",
    }]);
    return path.join(root, "awareness-archive.json");
  },
  "insights-index.json": async (text) => {
    await core.addIndexedInsight({ title: text, source: "test", applies_when: ["gateway"], severity: "important" });
    return path.join(root, "insights-index.json");
  },
  "corrections/<rule>.json (retract reason)": async (text) => {
    await core.writeCorrection(P, {
      id: "c1", date: "2026-12-31", severity: "p1", project: P,
      rule: "Never deploy the gateway without approval", context: "Never deploy the gateway without approval", tags: [],
    });
    const [rec] = core.readCorrections(P);
    await core.retractCorrection(P, rec.id, text);
    const file = fs.readdirSync(inProject("corrections")).find((f) => f.endsWith(".json"));
    return inProject("corrections", file);
  },
  "corrections/_pending/_rejected.jsonl (reject reason)": async (text) => {
    const { id } = await core.stagePendingCorrection(P, {
      text: "Never deploy the gateway without approval", kind: "correction", channel: "test", reason: "test",
    });
    await core.resolvePendingCorrection(P, id, "reject", { reason: text });
    return inProject("corrections", "_pending", "_rejected.jsonl");
  },
  "alignment-log.json": async (text) => {
    core.appendAlignmentRecord(P, { date: "2026-12-31", goal: text, confidence: "high", assumptions: [text], delta: text });
    return inProject("alignment-log.json");
  },
};

describe("content-guard: stores that hold JSON redact secrets JSON escaping would hide", () => {
  before(async () => { core = await import("../dist/index.js"); });
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-json-scrub-"));
    core.setRoot(root);
  });
  afterEach(() => {
    core.resetRoot();
    fs.rmSync(root, { recursive: true, force: true });
  });

  for (const [store, write] of Object.entries(STORES)) {
    for (const [name, text] of Object.entries(HIDDEN_BY_ESCAPING)) {
      it(`${store}: ${name}`, async () => {
        const raw = fs.readFileSync(await write(text), "utf-8");
        assert.ok(!raw.includes(VALUE), "the fake password must not be on disk");
        assert.ok(raw.includes("[REDACTED:secret-value]"), "the redaction placeholder must be present");
        const docs = store.includes(".jsonl") || store.startsWith("alignment-log") ? raw.trim().split("\n") : [raw];
        for (const d of docs) assert.doesNotThrow(() => JSON.parse(d), "the file must stay valid JSON");
      });
    }
  }
});

describe("content-guard: the outcomes ledger and cut lesson evidence are redacted", () => {
  const HALF = VALUE.slice(0, 5); // what a cut left behind
  const RULE = "Never deploy the gateway without approval";
  /** Filler text of exactly n characters. */
  const filler = (n) => "The gateway login was rotated. ".repeat(60).slice(0, n);
  const ledger = () => fs.readFileSync(inProject("corrections", "_outcomes.jsonl"), "utf-8");

  before(async () => { core = await import("../dist/index.js"); });
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-cut-scrub-"));
    core.setRoot(root);
    await core.writeCorrection(P, { id: "c1", date: "2026-12-31", severity: "p1", project: P, rule: RULE, context: RULE, tags: [] });
  });
  afterEach(() => {
    core.resetRoot();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("recordOutcome: evidence is redacted, its prefix and the replayed counters are kept", async () => {
    const [{ id }] = core.readCorrections(P);
    const prefix = "transcript-audit:0b9f2c1e-aaaa-4bbb-8ccc-123456789abc:recurred";
    await core.recordOutcome({
      correction_id: id, project: P, kind: "recurred", at: "2026-12-31T12:00:00.000Z",
      evidence: `${prefix} — "again:\tpassword:\t${VALUE}"`,
    });
    const raw = ledger();
    assert.ok(!raw.includes(VALUE), "the fake password must not be on disk");
    const rows = raw.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(rows.length, 1);
    assert.ok(rows[0].evidence.startsWith(prefix), "readers match on this prefix");
    assert.equal(rows[0].correction_id, id);
    assert.equal(core.readCorrections(P)[0].recurrence_count, 1, "the counter is derived from the ledger row");
  });

  it("checkAction: the action is redacted before it is cut to 60 characters", async () => {
    const action = "Deploy the gateway now".padEnd(44, " .") + " password: " + VALUE; // the cut falls 5 characters into the value
    const r = await core.checkAction({ action_description: action, project: P });
    assert.ok(r.matching_corrections.length > 0, "the action must match the correction, or nothing is recorded");
    const raw = ledger();
    assert.ok(raw.includes("check-action consulted before"), "the outcome must be recorded");
    assert.ok(!raw.includes(HALF), "no part of the fake password may be on disk");
  });

  const lesson = (evidence) => core.addInsight({
    title: "Gateway logins must be rotated every month", evidence, appliesWhen: ["gateway"], source: "test",
  });

  it("addInsight: a confirmed lesson's evidence is redacted before the merge is cut to 1500 characters", async () => {
    await lesson(filler(1482));
    await lesson(`password: ${VALUE}`); // 1482 + " | " + "password: " leaves 5 characters of the value
    const [insight] = core.readAwarenessState().topInsights;
    assert.equal(insight.confirmations, 2, "the second save must merge");
    assert.ok(!insight.evidence.includes(HALF), "no part of the fake password may be on disk");
  });

  it("addInsight: evidence is redacted before awareness.md cuts it to 600 characters", async () => {
    await lesson(filler(585) + "password: " + VALUE + " was replaced");
    const md = fs.readFileSync(path.join(root, "awareness.md"), "utf-8");
    assert.ok(md.includes("- Evidence: The gateway login"), "the evidence must be rendered");
    assert.ok(!md.includes(HALF), "no part of the fake password may be on disk");
  });
});
