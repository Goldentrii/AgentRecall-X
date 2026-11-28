/**
 * project-param-grammar.test.mjs — review LOW (B1 fix round 1, 2026-11-27): an agent must be able to
 * pass a valid project slug on the FIRST try, so every canonical tool's `project` parameter carries the
 * one shared grammar text from core (PROJECT_SLUG_DESCRIPTION), next to PROJECT_SLUG_RE.
 */
import { it } from "node:test";
import assert from "node:assert/strict";
import { PROJECT_SLUG_DESCRIPTION, PROJECT_SLUG_MAX_BYTES } from "agent-recall-core";

const TOOLS = ["session-start", "session-end", "remember", "recall", "check"];

it("each canonical tool's project parameter describes the slug grammar (one shared text from core)", async () => {
  assert.match(PROJECT_SLUG_DESCRIPTION, new RegExp(`${PROJECT_SLUG_MAX_BYTES} bytes`));
  assert.match(PROJECT_SLUG_DESCRIPTION, /no spaces/);
  assert.match(PROJECT_SLUG_DESCRIPTION, /"auto"/);
  for (const t of TOOLS) {
    const { register } = await import(`../dist/tools/${t}.js`);
    let def;
    register({ registerTool: (_name, d) => { def = d; } });
    const project = def.inputSchema.project;
    assert.ok(project, `${t}: has a project parameter`);
    assert.equal(project.description, PROJECT_SLUG_DESCRIPTION, `${t}: project.describe() is the shared grammar text`);
    assert.equal(project.parse(undefined), "auto", `${t}: default stays "auto"`);
  }
});
