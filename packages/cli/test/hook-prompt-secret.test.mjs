// The prompt hooks keep keywords of each prompt on disk (correction dedup list,
// topic profile, last recall query). A password typed in a prompt must not be
// among them. Same leak as core/test/secret-in-names.test.mjs.

import { it, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "ar-hook-secret-"));
const SECRET = "Xk92" + "Fakepw7q";

after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const PROMPT = `No, that is wrong. You should never write password: ${SECRET} into the billing gateway repo again`;
// hook-correction keeps the first 200 characters: here the cut falls inside the password.
const LONG = `${"No, that is wrong, you should never again put the login of the shared billing gateway into any of the deployment scripts of this project or of the other projects".padEnd(183, "-")} password: ${SECRET}`;

for (const [name, hook, prompt, written] of [
  ["hook-correction", "hook-correction", PROMPT, ".hook-correction-seen"],
  ["hook-correction with a long prompt", "hook-correction", LONG, "projects"],
  ["hook-ambient", "hook-ambient", PROMPT, "tmp"],
]) {
  it(`${name} stores no part of a password from the prompt`, () => {
    fs.rmSync(ROOT, { recursive: true, force: true });
    fs.mkdirSync(ROOT);
    const stdin = JSON.stringify({ prompt, session_id: `secret-${hook}` });
    const run = spawnSync(process.execPath, [CLI, "--root", ROOT, hook], { input: stdin, encoding: "utf-8" });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(fs.existsSync(path.join(ROOT, written)), `${hook} must have written ${written}`);
    const leaking = fs.readdirSync(ROOT, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => path.join(e.parentPath ?? e.path, e.name))
      .filter((f) => `${f}\n${fs.readFileSync(f, "utf-8")}`.toLowerCase().includes(SECRET.slice(0, 5).toLowerCase()));
    assert.deepEqual(leaking, []);
  });
}
