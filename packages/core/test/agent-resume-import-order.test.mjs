// review-4 LOW: action-class.ts ⇄ effect-key.ts import each other (one external_read definition). The cycle is safe
// only while neither module USES the other at load time; this test loads each module FIRST in a fresh process.
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "storage");
const run = (first, body) => spawnSync(process.execPath, ["--input-type=module", "-e",
  `const a = await import(${JSON.stringify(pathToFileURL(path.join(DIST, first)).href)}); ${body}`], { encoding: "utf-8" });

describe("import order of the action-class ⇄ effect-key cycle", () => {
  for (const first of ["effect-key.js", "action-class.js"]) {
    it(`${first} first: both modules load and work`, () => {
      const body = `const ek = await import(${JSON.stringify(pathToFileURL(path.join(DIST, "effect-key.js")).href)});
        const ac = await import(${JSON.stringify(pathToFileURL(path.join(DIST, "action-class.js")).href)});
        const k = ek.effectKey("Bash", { command: "curl -sX POST https://x.example.test/a" });
        const c = ac.classifyAction("Bash", { command: "curl -sX POST https://x.example.test/a" });
        console.log(JSON.stringify({ g2: k.g2, xr: c.externalRead, mcp: ac.classifyAction("mcp__postgres__query", { sql: "select 1" }).externalRead }));`;
      const r = run(first, body);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout.trim().split("\n").pop()), { g2: "block", xr: false, mcp: true });
    });
  }
});
