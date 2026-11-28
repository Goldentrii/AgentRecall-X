/**
 * Every tool's `project` argument is bounded at the schema (it reaches
 * path.join in core): at most 100 characters, no "/", "\", ".." or control
 * characters. Empty and "auto" stay allowed (core resolves both as auto).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { projectArg, PROJECT_ARG_MAX } from "../dist/tools/project-param.js";

const ok = (v) => projectArg().safeParse(v).success;

describe("projectArg", () => {
  it("accepts slugs, auto, empty and names core decides on", () => {
    for (const v of ["auto", "", "my-app", "AgentRecall-X", "my_app.v2", "项目", "x".repeat(PROJECT_ARG_MAX)]) {
      assert.equal(ok(v), true, JSON.stringify(v));
    }
  });

  it("refuses separators, traversal, control characters and overlong values", () => {
    for (const v of ["a/b", "a\\b", "..", "../x", "x..y", "a\u0000b", "a\nb", "a\u007fb", "x".repeat(PROJECT_ARG_MAX + 1)]) {
      assert.equal(ok(v), false, JSON.stringify(v));
    }
  });

  it("every tool's project argument is projectArg(), whatever the line layout", () => {
    const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "tools");
    const bare = [];
    const unimported = [];
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".ts") && n !== "project-param.ts")) {
      const src = fs.readFileSync(path.join(dir, f), "utf8");
      // Any `project:` schema key built from zod directly: `z.string()`, `z\n  .string()`, `z.union(...)`.
      if (/\bproject:\s*z\b/.test(src)) bare.push(f);
      if (/\bproject:\s*projectArg\(\)/.test(src) && !src.includes('from "./project-param.js"')) unimported.push(f);
    }
    assert.deepEqual(bare, [], "project arguments not built with projectArg()");
    assert.deepEqual(unimported, []);
  });

  it("the published JSON Schema carries no regex pattern for project", async () => {
    const { z } = await import("zod/v4").then((m) => ({ z: m.z ?? m }));
    const schema = z.toJSONSchema(z.object({ project: projectArg().default("auto") }));
    assert.equal(schema.properties.project.pattern, undefined);
    assert.equal(schema.properties.project.maxLength, PROJECT_ARG_MAX);
  });
});
