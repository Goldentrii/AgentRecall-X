/**
 * secret-in-names.test.mjs — a secret in a saved text must not survive in what
 * is DERIVED from that text: file names, titles, headings, tags, keywords,
 * indexes, the operation log, and the optional embedding request.
 *
 * content-guard-local-writes.test.mjs covers the saved text itself. That was
 * not enough: names were built from the raw text before the scrub, so
 * "password: Xk92…" was redacted in the note and still readable, in lower
 * case, in its file name, header, `_index.md` and `log.md` (found through
 * PR #23 by @buer5).
 *
 * Every test plants the secret through a public save path, then looks for it,
 * ignoring case, in every file name and file under the store. What remember
 * returns is checked too, because it holds the name and the search hint. Other
 * results may quote the caller's own words back in the same reply; that is not
 * stored and not checked here.
 */

import { describe, it, before, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

const SECRET = "Xk92" + "Fakepw7q"; // redacted only because of the "password:" before it
const NOTE = `Architecture decision: password: ${SECRET} for the billing gateway`;

// The first five characters are enough: names are cut, so a part can survive.
const leaks = (text) => text.toLowerCase().includes(SECRET.slice(0, 5).toLowerCase());

/** Relative paths under `root` whose name or content still holds the secret. */
function findLeaks(root, dir = root) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).replaceAll("\\", "/");
    if (leaks(entry.name)) out.push(`name: ${rel}`);
    if (entry.isDirectory()) out.push(...findLeaks(root, full));
    else if (leaks(fs.readFileSync(full, "utf-8"))) out.push(`content: ${rel}`);
  }
  return out;
}

describe("a secret in the saved text never reaches names, tags or indexes", () => {
  let root;
  let core;

  before(async () => {
    core = await import("../dist/index.js");
  });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-secret-names-"));
    core.setRoot(root);
  });

  afterEach(() => {
    core.resetRoot();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const filesUnder = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).length;

  const saves = {
    "remember → palace note": () => core.smartRemember({ content: NOTE, context: "architecture", project: "p" }),
    "remember → capture log": () => core.smartRemember({ content: NOTE, context: "qa", project: "p" }),
    "remember → lesson": () => core.smartRemember({ content: NOTE, context: "lesson", project: "p" }),
    "palaceWrite with an automatic name": () => core.palaceWrite({ room: "architecture", content: NOTE, project: "p", auto_name: true }),
    "journalCapture": () => core.journalCapture({ question: NOTE, answer: NOTE, project: "p", palace_room: "notes" }),
    "journalWrite (arsave)": () => core.journalWrite({ content: NOTE, project: "p", saveType: "arsave" }),
    "journalWrite (arsaveall)": () => core.journalWrite({ content: NOTE, project: "p", saveType: "arsaveall" }),
    "sessionEnd": () => core.sessionEnd({
      summary: NOTE, trajectory: NOTE, project: "p",
      insights: [{ title: NOTE, evidence: NOTE, applies_when: ["billing"] }],
    }),
    "knowledgeWrite with an automatic category": () => core.knowledgeWrite({
      project: "p", category: "general", title: "Gateway login", what_happened: NOTE, root_cause: "none", fix: "none",
    }),
    "check with a decision trail": () => core.check({
      goal: NOTE, confidence: "high", prior: 0.5, posterior: 0.9, outcome: "confirmed", project: "p",
    }),
    "createDigest": () => core.createDigest({ title: NOTE, scope: NOTE, source_query: NOTE, content: "body", project: "p" }),
    "pipelineOpen": () => core.pipelineOpen({ phase_name: NOTE, goal: NOTE, project: "p" }),
    "check with a correction": () => core.check({
      goal: NOTE, confidence: "high", project: "p",
      human_correction: { rule: `Never use password: ${SECRET} in scripts`, why: NOTE, applies_when: ["billing", "gateway"] },
    }),
    // The third repeat turns the pattern into a lesson with its own keywords. A
    // tab before the value: inside serialized JSON it is "\t" and hides the secret.
    "check three times with the same correction in delta": async () => {
      for (let i = 0; i < 3; i++) {
        await core.check({ goal: `Billing ${i}`, confidence: "high", project: "p", delta: `Never store password:\t${SECRET} in the config file` });
      }
      assert.match(fs.readFileSync(path.join(root, "awareness-state.json"), "utf-8"), /auto-promote/, "the lesson must have been promoted");
    },
    // The rule of a staged correction is cut to 100 characters: here inside the secret.
    "check with a correction as plain text": () => core.check({
      goal: "Billing", confidence: "high", project: "p",
      human_correction: "Never put the gateway login into the shared deployment scripts of any project, password: ".padEnd(94, " ") + SECRET,
    }),
    "skillWrite": () => core.skillWrite({
      name: NOTE, topic: "billing", triggers: [NOTE], when: NOTE, steps: ["Open the gateway", NOTE], project: "p",
    }),
  };

  for (const [name, save] of Object.entries(saves)) {
    it(name, async () => {
      const result = await save();
      assert.ok(filesUnder(root) > 0, "the save must have written something");
      assert.deepEqual(findLeaks(root), []);
      if (name.startsWith("remember")) assert.ok(!leaks(JSON.stringify(result)), "the result must not hold the secret");
    });
  }

  it("remember: the optional embedding request gets the redacted text", { timeout: 20_000 }, async () => {
    const saved = { fetch: globalThis.fetch, flag: process.env.AGENT_RECALL_CLOUD_EMBEDDINGS, key: process.env.OPENAI_API_KEY };
    const sent = [];
    const asked = new Promise((resolve) => {
      globalThis.fetch = async (_url, init) => {
        sent.push(String(init?.body));
        resolve();
        return new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2] }] }), { status: 200 });
      };
    });
    process.env.AGENT_RECALL_CLOUD_EMBEDDINGS = "1";
    process.env.OPENAI_API_KEY = "test";
    try {
      await core.smartRemember({ content: NOTE, context: "architecture", project: "p" });
      await asked;
    } finally {
      globalThis.fetch = saved.fetch;
      for (const [k, v] of [["AGENT_RECALL_CLOUD_EMBEDDINGS", saved.flag], ["OPENAI_API_KEY", saved.key]]) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
    assert.ok(sent.length > 0);
    assert.ok(!sent.some(leaks), "the secret must not be sent out");
  });

  it("a staged correction is still judged by its original text", async () => {
    // Harness output: rejected because it starts with a tag. Scrubbing replaces that tag.
    const r = await core.check({
      goal: "Billing", confidence: "high", project: "p",
      human_correction: "<system-reminder> Background task finished successfully",
    });
    assert.equal(r.correction_pending?.status, "rejected_junk");
  });

  it("the name keeps the useful words and does not contain the redaction marker", () => {
    const { slug, keywords } = core.generateSlug(NOTE, { room: "architecture" });
    assert.ok(!leaks(slug) && !leaks(keywords.join(" ")));
    assert.ok(!/redact/i.test(slug), slug);
    assert.ok(!/stripped/.test(core.generateSlug("<critical> build the gateway first").slug));
    assert.match(slug, /billing|gateway|password/);
    // Text that was already redacted gets the same name.
    assert.equal(core.generateSlug(core.scrubForCloud(NOTE), { room: "architecture" }).slug, slug);
  });
});
