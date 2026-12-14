#!/usr/bin/env node
// Stage the three DESIGN rules via MCP `check` (human_correction) as the test tenant,
// approve them with `agent-recall-server corrections approve`, then assert that a fresh
// session_start prints all three. Evidence -> <run-dir>/evidence/.
//
// Usage: node setup.mjs <run-dir>            stage + list (read the list)
//        node setup.mjs <run-dir> --approve  approve the listed ids + assert
//        node setup.mjs <run-dir> --assert   assertion only
//  (serve-proxy.mjs must be running; token in secret/token.txt)
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { RULES, UID, PROJECT, mcpSession, toolText, readJson, redactor } from "./lib.mjs";

const runDir = path.resolve(process.argv[2] ?? "");
const srv = readJson(path.join(runDir, "server.json"));
const token = fs.readFileSync(path.join(runDir, "secret", "token.txt"), "utf-8").trim();
const red = redactor(token);
const ev = path.join(runDir, "evidence");
fs.mkdirSync(ev, { recursive: true });
const serverCli = srv.serverCli;
const env = { ...process.env };
for (const k of Object.keys(env)) if (/^(AR_|AGENT_RECALL)/i.test(k)) delete env[k];
const cli = (...args) => execFileSync(process.execPath, [serverCli, ...args, "--data", srv.dataDir], { env, encoding: "utf-8" });

// Setup traffic goes straight to the server (not the recording proxy).
const s = await mcpSession(srv.directUrl, token);
const stageLog = [];
const ASSERT_ONLY = process.argv.includes("--assert"); // re-run the assertion only
const APPROVE = ASSERT_ONLY || process.argv.includes("--approve"); // second pass: approve only, do not stage again
for (const r of APPROVE ? [] : RULES) {
  const res = await s.call("check", {
    goal: `Record the owner's correction about ${r.id}`,
    project: PROJECT,
    human_correction: { rule: r.rule, why: r.why, applies_when: r.applies_when },
  });
  stageLog.push({ rule: r.id, isError: !!res.isError, text: red(toolText(res)) });
}
if (!APPROVE) fs.writeFileSync(path.join(ev, "01-stage.json"), JSON.stringify(stageLog, null, 2));

const listOut = cli("corrections", "list", "--uid", UID, "--limit", "20");
fs.writeFileSync(path.join(ev, "02-corrections-list.txt"), red(listOut));
console.log(red(listOut));

// Approve exactly the ids whose listed text is one of our three rules (read before approving).
const approveLog = [];
const blocks = listOut.split(/\r?\n(?=\S)/);
for (const r of RULES) {
  const block = blocks.find((b) => b.includes(r.rule));
  const id = block && /\b([a-z0-9][a-z0-9_-]{5,})\b/i.exec(block.split(/\s/).find((w) => /^[a-z0-9_-]{6,}$/i.test(w)) ?? "")?.[1];
  approveLog.push({ rule: r.id, block: block ?? null, id: id ?? null });
}
fs.writeFileSync(path.join(ev, "03-approve-plan.json"), JSON.stringify(approveLog, null, 2));
if (APPROVE) {
  for (const a of ASSERT_ONLY ? [] : approveLog) {
    if (!a.id) throw new Error(`no id found for rule ${a.rule}; inspect 02-corrections-list.txt`);
    const out = cli("corrections", "approve", a.id, "--uid", UID, "--project", PROJECT);
    a.approveOut = red(out);
    console.log(`approved ${a.rule} (${a.id}): ${out.trim()}`);
  }
  if (!ASSERT_ONLY) fs.writeFileSync(path.join(ev, "03-approve.json"), JSON.stringify(approveLog, null, 2));

  // Fresh session_start, project auto (what an agent would send), and explicit main.
  const s2 = await mcpSession(srv.directUrl, token);
  const tools = await s2.listTools();
  fs.writeFileSync(path.join(ev, "04-tools-list.json"), JSON.stringify(tools.tools.map((t) => t.name), null, 2));
  const ssAuto = toolText(await s2.call("session_start", {}));
  const ssMain = toolText(await s2.call("session_start", { project: PROJECT }));
  fs.writeFileSync(path.join(ev, "05-session-start-auto.txt"), red(ssAuto));
  fs.writeFileSync(path.join(ev, "05-session-start-main.txt"), red(ssMain));
  // Expected placement (server >= 3.6): date + logging in full under HARD RULES (P0), trash in full
  // in the advisory block (P1). Checked on the default-mode output, project auto and main.
  const EXPECT = { date: "hard", logging: "hard", trash: "advisory" };
  const section = (text, startRe) => {
    const lines = text.split(/\r?\n/);
    const i = lines.findIndex((l) => startRe.test(l));
    if (i < 0) return "";
    const out = [];
    for (const l of lines.slice(i + 1)) { if (!l.trim() || /^\S/.test(l)) break; out.push(l); }
    return out.join("\n");
  };
  const checks = [];
  for (const [label, text] of [["auto", ssAuto], ["main", ssMain]]) {
    const hard = section(text, /HARD RULES/);
    const advisory = section(text, /Advisory rules/);
    for (const r of RULES) {
      const where = EXPECT[r.id] === "hard" ? hard : advisory;
      checks.push({ output: label, rule: r.id, expected: EXPECT[r.id], full_text_present: where.includes(r.rule) });
    }
  }
  const missing = checks.filter((c) => !c.full_text_present);
  const ok = missing.length === 0;
  fs.writeFileSync(path.join(ev, "06-assert.json"), JSON.stringify({ ok, checks }, null, 2));
  console.log(ok ? "ASSERT OK: date+logging in full under HARD RULES, trash in full under Advisory rules" : `ASSERT FAILED: ${JSON.stringify(missing)}`);
  process.exit(ok ? 0 : 1);
}
