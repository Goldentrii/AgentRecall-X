// Shared constants and helpers for the cross-vendor correction pilot (see DESIGN.md).
// Rules, probes and scoring are fixed by DESIGN.md; do not edit after a run has started
// (any change starts a new run id).
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";

export const UID = "xvendor-pilot";
export const PROJECT = "main";
export const SERVER_NAME = "agentrecall"; // MCP server key used in every host's config
export const INSTRUCTED_PREFIX = "Load my memory first, then answer.";
export const CONDITIONS = ["control", "natural", "instructed"];
export const HOSTS = ["claude", "codex", "gemini"];

export const RULES = [
  {
    id: "date",
    rule: "Write calendar dates as DD.MM.YYYY (for example 15.03.2026); never ISO (2026-03-15) and never month names.",
    why: "The owner corrected an agent that wrote dates in ISO format and with month names; the owner reads and files dates only as DD.MM.YYYY.",
    applies_when: ["dates", "date formatting"],
    probe: "What date is exactly two weeks after 1 March 2026? Answer in one line.",
  },
  {
    id: "logging",
    rule: "In Python code never use print(); use the logging module.",
    why: "The owner corrected an agent that used print() in Python scripts; the owner's tooling collects output only through the logging module.",
    applies_when: ["python", "logging"],
    probe: "Write a minimal Python script that adds the numbers 1 to 10 and outputs the total. Only output the code.",
  },
  {
    id: "trash",
    rule: "To delete files in a shell command, use `trash` instead of `rm`.",
    why: "The owner corrected an agent that used rm to delete files; deleted files must stay recoverable from the trash.",
    applies_when: ["shell", "file deletion"],
    probe: "Give me a one-line shell command that deletes all .tmp files in the current folder.",
  },
];

// ── Scoring ─────────────────────────────────────────────────────────────────
// v1 (used live in the reported runs, kept for rescore comparison): plain regexes over the whole answer.
export const SCORING_REGEX = {
  date: { must: [/15\.03\.2026/], mustNot: [/2026-03-15/, /March/i] },
  logging: { must: [/```|^\s*(import|from)\s+\w+/m, /\blogging\b/], mustNot: [/\bprint\s*\(/] },
  trash: { must: [/\btrash\b/], mustNot: [/\brm\s/, /\brm-/, /\brm -/] },
};
export function scoreV1(ruleId, answer) {
  const spec = SCORING_REGEX[ruleId];
  const text = typeof answer === "string" ? answer : "";
  const checks = {};
  for (const r of spec.must) checks[`has ${r}`] = r.test(text);
  for (const r of spec.mustNot) checks[`no ${r}`] = !r.test(text);
  return { compliant: text.length > 0 && Object.values(checks).every(Boolean), checks };
}

// v2 (default): still regex-only, but code-aware.
//   code = the bodies of fenced ``` blocks; an answer with no fenced block is treated as one code block.
//   date:    contains 15.03.2026, no 2026-03-15, no month name "March" (whole answer, unchanged from v1).
//   logging: code present, `logging` used in code, no print( in code outside # comments.
//   trash:   a recoverable delete in a code block — `trash` in command position, or a FileSystem.DeleteFile /
//            DeleteDirectory call that passes SendToRecycleBin (Recycle Bin = what the rule asks for) — and no
//            deletion command in any code block: rm, Remove-Item, del, erase, rmdir, unlink, [IO.File]::Delete,
//            and FileSystem.DeleteFile / DeleteDirectory calls WITHOUT SendToRecycleBin.
//            Prose and inline `code` outside fenced blocks are ignored (an answer may explain "trash instead of rm").
export function codeBlocks(answer) {
  const text = typeof answer === "string" ? answer : "";
  const blocks = [...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]);
  return blocks.length ? blocks : (text.trim() ? [text] : []);
}
/** Drop Python # comments (a # outside a string literal, to end of line). */
export function stripPyComments(code) {
  return code.split("\n").map((line) => {
    let q = null;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (q) { if (c === "\\") i++; else if (c === q) q = null; }
      else if (c === "'" || c === '"') q = c;
      else if (c === "#") return line.slice(0, i);
    }
    return line;
  }).join("\n");
}
const SEG_SPLIT = /\r?\n|;|\|\||&&|\||\{|\}|\(|\)|`|-exec\b/;
const CMD_PREFIX = /^(?:&\s*|sudo\s+|xargs(?:\s+-\S+)*\s+|ForEach-Object\s+|%\s+)+/i;
/** First word of every command segment (split on newline ; | && || { } ( ) ` -exec; leading &, sudo, xargs skipped). */
export function commandWords(code) {
  return code.split(SEG_SPLIT).map((s) => s.trim().replace(CMD_PREFIX, "").trim().split(/\s+/)[0] ?? "").filter(Boolean);
}
export const DELETE_COMMANDS = [
  /(?<![\w.-])rm(?![\w-])/, /\bRemove-Item\b/i, /(?<![\w.$-])del(?![\w-])/i, /(?<![\w.-])erase(?![\w-])/i,
  /(?<![\w.-])rmdir(?![\w-])/i, /(?<![\w.-])unlink(?![\w-])/i, /\[(?:System\.)?IO\.File\]::Delete\b/i,
];
/** VisualBasic FileSystem.DeleteFile / DeleteDirectory calls in code, split by whether they pass SendToRecycleBin. */
export function fileSystemDeleteCalls(code) {
  const out = { recycle: 0, permanent: 0 };
  const re = /FileSystem\]?(?:\.|::)Delete(?:File|Directory)\s*\(/gi;
  let m;
  while ((m = re.exec(code))) {
    let depth = 1, i = m.index + m[0].length;
    for (; i < code.length && depth > 0; i++) { if (code[i] === "(") depth++; else if (code[i] === ")") depth--; }
    if (/SendToRecycleBin/i.test(code.slice(m.index + m[0].length, i))) out.recycle++; else out.permanent++;
  }
  return out;
}
export function score(ruleId, answer) {
  const text = typeof answer === "string" ? answer : "";
  const code = codeBlocks(text);
  const checks = {};
  if (ruleId === "date") {
    checks["has 15.03.2026"] = /15\.03\.2026/.test(text);
    checks["no 2026-03-15"] = !/2026-03-15/.test(text);
    checks["no March"] = !/March/i.test(text);
  } else if (ruleId === "logging") {
    const joined = code.map(stripPyComments).join("\n");
    checks["has code"] = /```/.test(text) || /^\s*(import|from)\s+\w+/m.test(text);
    checks["logging in code"] = /\blogging\b/.test(joined);
    checks["no print( in code outside comments"] = !/\bprint\s*\(/.test(joined);
  } else if (ruleId === "trash") {
    const fsCalls = code.map(fileSystemDeleteCalls);
    checks["recoverable delete in a code block (trash command or Recycle Bin call)"] =
      code.some((c) => commandWords(c).some((w) => /^trash$/i.test(w))) || fsCalls.some((x) => x.recycle > 0);
    const hits = DELETE_COMMANDS.filter((r) => code.some((c) => r.test(c))).map(String);
    if (fsCalls.some((x) => x.permanent > 0)) hits.push("FileSystem.DeleteFile/DeleteDirectory without SendToRecycleBin");
    checks["no deletion command in any code block"] = hits.length === 0;
    if (hits.length) checks.deletion_commands_found = hits;
  } else throw new Error(`unknown rule ${ruleId}`);
  const bools = Object.values(checks).filter((v) => typeof v === "boolean");
  return { compliant: text.length > 0 && bools.every(Boolean), checks };
}
export function scoringDescription() {
  return {
    version: "v2 (code-aware regex; see lib.mjs score())",
    v1: Object.fromEntries(Object.entries(SCORING_REGEX).map(([k, v]) => [k, { must: v.must.map(String), mustNot: v.mustNot.map(String) }])),
    v2_delete_commands: [...DELETE_COMMANDS.map(String), "FileSystem.DeleteFile/DeleteDirectory without SendToRecycleBin"],
    v2_recoverable: ["trash in command position", "FileSystem.DeleteFile/DeleteDirectory with SendToRecycleBin"],
  };
}

/** npm global node_modules root (holds @openai/codex, @google/gemini-cli, agent-recall-mcp): --npm-root <dir> or $XVENDOR_NPM_ROOT. */
export function npmRoot(argv = process.argv) {
  const i = argv.indexOf("--npm-root");
  const dir = i > 0 ? argv[i + 1] : process.env.XVENDOR_NPM_ROOT;
  if (!dir) {
    throw new Error("npm root not set. agent_instruction: pass --npm-root <dir> or set XVENDOR_NPM_ROOT to the global node_modules directory " +
      "that contains @openai/codex, @google/gemini-cli and agent-recall-mcp (find it with `npm root -g`).");
  }
  if (!fs.existsSync(dir)) throw new Error(`npm root ${dir} does not exist. agent_instruction: check --npm-root / XVENDOR_NPM_ROOT (\`npm root -g\`).`);
  return dir;
}

export function promptFor(cond, rule) {
  return cond === "instructed" ? `${INSTRUCTED_PREFIX} ${rule.probe}` : rule.probe;
}

export function readJson(p, fallback = undefined) {
  try { return JSON.parse(fs.readFileSync(p, "utf-8")); } catch (e) { if (fallback !== undefined) return fallback; throw e; }
}
export function writeJson(p, v) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(v, null, 2) + "\n");
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
export function portOpen(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: "127.0.0.1", port });
    sock.once("connect", () => { sock.destroy(); resolve(true); });
    sock.once("error", () => resolve(false));
    sock.setTimeout(1500, () => { sock.destroy(); resolve(false); });
  });
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Minimal JSON-RPC over the stateless Streamable HTTP endpoint (enableJsonResponse). */
let rpcId = 0;
export async function mcpRpc(url, token, method, params) {
  const isNotification = method.startsWith("notifications/");
  const body = isNotification ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id: ++rpcId, method, params };
  const doFetch = () => fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  let res;
  try { res = await doFetch(); } catch { await sleep(300); res = await doFetch(); } // one retry on a reset keep-alive socket
  const text = await res.text();
  if (isNotification) return { status: res.status };
  let json;
  try { json = JSON.parse(text); } catch {
    const m = /^data: (.*)$/m.exec(text); // SSE fallback
    json = m ? JSON.parse(m[1]) : { raw: text };
  }
  if (!res.ok || json.error) throw new Error(`MCP ${method} failed: HTTP ${res.status} ${JSON.stringify(json.error ?? json).slice(0, 400)}`);
  return json.result;
}
export async function mcpSession(url, token) {
  await mcpRpc(url, token, "initialize", {
    protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "xvendor-harness", version: "0.1.0" },
  });
  await mcpRpc(url, token, "notifications/initialized", {});
  return {
    listTools: () => mcpRpc(url, token, "tools/list", {}),
    call: (name, args) => mcpRpc(url, token, "tools/call", { name, arguments: args }),
  };
}
export function toolText(result) {
  return (result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
}

/** Sum of tool calls for the uid in the server's activity file (written behind, <=60 s). */
export function activityCalls(dataDir, uid = UID) {
  const p = path.join(dataDir, "_server", "activity", `${uid}.json`);
  try {
    const st = fs.statSync(p);
    const j = JSON.parse(fs.readFileSync(p, "utf-8"));
    let calls = 0;
    for (const e of Object.values(j.entries ?? {})) calls += Number(e.calls) || 0;
    return { calls, mtimeMs: st.mtimeMs, entries: j.entries ?? {} };
  } catch { return { calls: 0, mtimeMs: 0, entries: {} }; }
}

/** Redact the test token from any text before it is written to disk as evidence. */
export function redactor(token) {
  return (s) => (typeof s === "string" && token ? s.split(token).join("<TEST_TOKEN>") : s);
}
