import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { removeTree } from "../../../../scripts/test-helpers/teardown.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "dist", "index.js");
const dirs = [];
export function tmpDir(prefix) { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); dirs.push(d); return d; }
/** Async: waits for background writers still naming a dir (the detached SessionEnd finalizer), never throws. */
export async function cleanupTmp() { await removeTree(dirs.splice(0)); }
/** Built CLI, isolated HOME, no inherited session ids (a parent Claude Code sets CLAUDE_CODE_SESSION_ID).
 * Wave 4: no inherited agent-craft outbox location / auto-ingest switch either, so hook-end's
 * auto-consumption only ever sees what a test passes explicitly via `env`. */
export function runCli(root, args, { stdin, env = {} } = {}) {
  const home = tmpDir("ar-cli-home-"), base = { ...process.env, HOME: home, USERPROFILE: home };
  for (const k of [
    "CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "SESSION_ID", "AGENT_RECALL_ROOT", "AR_AB_ENABLED",
    "AGENT_CRAFT_AR_OUTBOX_PATH", "AGENT_CRAFT_HOME", "AGENT_RECALL_CRAFT_AUTO_INGEST",
  ]) delete base[k];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, "--root", root, ...args], { env: { ...base, ...env } });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}
