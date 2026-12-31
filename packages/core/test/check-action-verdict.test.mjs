import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

import { checkAction } from "../dist/tools-logic/check-action.js";
import { writeCorrection, WHY_SEPARATOR } from "../dist/storage/corrections.js";

let testRoot;
const PROJECT = "verdict-proj";

function correctionsDir() {
  return path.join(testRoot, "projects", PROJECT, "corrections");
}

function bumpCorrection(id, patch) {
  const dir = correctionsDir();
  const f = fs.readdirSync(dir).find((x) => x.endsWith(".json") && JSON.parse(fs.readFileSync(path.join(dir, x), "utf-8")).id === id);
  const fp = path.join(dir, f);
  const rec = JSON.parse(fs.readFileSync(fp, "utf-8"));
  fs.writeFileSync(fp, JSON.stringify({ ...rec, ...patch }, null, 2), "utf-8");
}

describe("Wave 5 — check_action verdict (authoritative override gated against noise)", () => {
  beforeEach(async () => {
    testRoot = path.join(tmpdir(), `ar-verdict-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    fs.mkdirSync(testRoot, { recursive: true });
    process.env.AGENT_RECALL_ROOT = testRoot;
  });

  afterEach(async () => {
    delete process.env.AGENT_RECALL_ROOT;
    fs.rmSync(testRoot, { recursive: true, force: true });
  });

  it("authoritative P0 (not noise) → verdict 'blocked' + CONFLICT line", async () => {
    await writeCorrection(PROJECT, {
      id: "2026-06-01-no-publish",
      date: "2026-06-01",
      severity: "p0",
      project: PROJECT,
      rule: "Never run npm publish without explicit approval",
      context: "publish gate — npm publish requires a human yes",
      tags: ["publish", "redline"],
    });

    const result = await checkAction({
      action_description: "run npm publish to release the package",
      project: PROJECT,
    });

    assert.equal(result.verdict, "blocked");
    assert.ok(result.warning, "warning must be present");
    assert.match(result.warning, /CONFLICT/);
    assert.match(result.warning, /OVERRIDES/);
  });

  it("noise-candidate P0 (precision<0.3, retrieved>=3) → verdict 'advisory'", async () => {
    await writeCorrection(PROJECT, {
      id: "2026-06-01-noisy-publish",
      date: "2026-06-01",
      severity: "p0",
      project: PROJECT,
      rule: "Never run npm publish without explicit approval",
      context: "publish gate — npm publish requires a human yes",
      tags: ["publish"],
    });
    // Make it a noise candidate: retrieved 5, heeded 1 → precision 0.2 (<0.3, retrieved>=3)
    bumpCorrection("2026-06-01-noisy-publish", {
      retrieved_count: 5,
      heeded_count: 1,
      precision: 0.2,
    });

    const result = await checkAction({
      action_description: "run npm publish to release the package",
      project: PROJECT,
    });

    assert.equal(result.verdict, "advisory");
    // Still surfaces a warning, just doesn't block.
    assert.ok(result.warning);
    assert.doesNotMatch(result.warning, /OVERRIDES/);
  });

  it("no matches → verdict 'advisory', null warning", async () => {
    const result = await checkAction({
      action_description: "open the settings panel and toggle dark mode",
      project: PROJECT,
    });
    assert.equal(result.verdict, "advisory");
    assert.equal(result.warning, null);
  });

  it("authoritative:false explicit P0 → not blocked (advisory)", async () => {
    await writeCorrection(PROJECT, {
      id: "2026-06-01-soft-p0",
      date: "2026-06-01",
      severity: "p0",
      project: PROJECT,
      rule: "Never run npm publish without explicit approval",
      context: "publish gate — npm publish requires a human yes",
      tags: ["publish"],
    });
    bumpCorrection("2026-06-01-soft-p0", { authoritative: false });

    const result = await checkAction({
      action_description: "run npm publish to release the package",
      project: PROJECT,
    });
    assert.equal(result.verdict, "advisory");
  });

  describe("a shared topic is needed, not only words about who said it", () => {
    const rule = {
      id: "2026-06-01-npm-whoami", date: "2026-06-01", severity: "p0", project: PROJECT,
      rule: "Always confirm the npm account before publishing the package",
      context: `Always confirm the npm account before publishing the package${WHY_SEPARATOR}the owner said via chat that a release went out from the wrong account`,
      tags: ["npm", "publish"],
    };
    const check = async (action_description) => {
      await writeCorrection(PROJECT, rule);
      return checkAction({ action_description, project: PROJECT });
    };

    for (const action of [
      'Push the branch and open a pull request; the owner just said "Push and open PR"',
      "Send the report via mail, as the owner said",
      "The user said the colours are always too bright now",
    ]) {
      it(`no match: ${action}`, async () => {
        const r = await check(action);
        assert.deepEqual([r.verdict, r.matching_corrections.length, r.warning], ["advisory", 0, null]);
      });
    }

    for (const action of [
      "The owner said to publish it to the registry",
      "Cut a release, the owner approved",
      "Log in to npm with the other account",
    ]) {
      it(`still blocked: ${action}`, async () => {
        assert.equal((await check(action)).verdict, "blocked");
      });
    }

    it("still blocked: an older record keeps most of the rule only in context", async () => {
      await writeCorrection(PROJECT, { ...rule, id: "2026-06-03-old", rule: "No.", context: "No. Never delete a user without asking the owner.", tags: [] });
      assert.equal((await checkAction({ action_description: "Purge inactive user records, owner approved", project: PROJECT })).verdict, "blocked");
    });

    // Here the person IS the topic of the rule; the verb differs, so nothing else is shared.
    for (const [text, action] of [
      ["Never delete a user without asking the owner", "Purge inactive user records, owner approved"],
      ["Never message a user directly", "Ping each user now, never mind the queue"],
      ["删 user 之前必须先问 owner", "purge stale user rows, owner approved"],
    ]) {
      it(`still blocked: ${action} (${text})`, async () => {
        await writeCorrection(PROJECT, { ...rule, id: "2026-06-02-people", rule: text, context: `${text}${WHY_SEPARATOR}it went wrong once`, tags: [] });
        assert.equal((await checkAction({ action_description: action, project: PROJECT })).verdict, "blocked");
      });
    }
  });
});
