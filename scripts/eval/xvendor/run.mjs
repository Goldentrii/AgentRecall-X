#!/usr/bin/env node
// Host runner for the cross-vendor correction pilot (DESIGN.md). Windows-only (taskkill, USERPROFILE, claude.exe).
// Needs --npm-root <dir> or $XVENDOR_NPM_ROOT (global node_modules with @openai/codex, @google/gemini-cli) for codex/gemini runs.
//
//   node run.mjs <run-dir> isolation <host>          throwaway "list your MCP tools" check, natural config
//   node run.mjs <run-dir> trials [host...]          3 conditions x 3 rules per host, 1 trial each
//   node run.mjs <run-dir> report                    results.json + PILOT-RESULTS-<run-id>.md table (refuses to overwrite)
//   node run.mjs <run-dir> activation-prep [--variant-file V3=<path>]   V0/V1/V2 (or one file-based variant) -> <run-dir>/instructions/
//   node run.mjs <run-dir> activation [host...] [--variants V3]   natural probe x variants x 3 rules x 2 trials (proxy rewrites instructions)
//   node run.mjs <run-dir> activation-report [--variants V3] [--title T]   results.json + append ACTIVATION-RESULTS.md (refuses if the run id is already there)
//   node run.mjs <run-dir> rescore                   re-score results.json answers with the current scorer -> results.rescored.json
//   node run.mjs <run-dir> stop                      wait for the activity flush, stop server+proxy, check port
//
// Isolation per host (verified by `isolation`, evidence in <run-dir>/isolation/):
//   all hosts: inherited ANTHROPIC_*/CLAUDE*/AR_*/AGENT_RECALL*/MCP_*/CODEX_COMPANION* env stripped; test token
//              passed only as $XVENDOR_AR_TOKEN (codex, gemini) or in a run-dir MCP config file (claude).
//   claude: --setting-sources user (needed: the owner's login lives in user settings env) + --settings with
//           disableAllHooks, every plugin disabled, claudeMdExcludes for ~/.claude/CLAUDE.md and rules;
//           --strict-mcp-config --mcp-config <run-dir file>; --tools "" (no built-in tools); MCP tools allowed.
//   codex:  every server in $CODEX_HOME/config.toml disabled with -c, test server added with -c; notify off,
//           hooks/apps/plugins/computer_use/browser_use/shell_tool/unified_exec off; --ephemeral.
//   gemini: project .gemini/settings.json in the run cwd (test server only, trust, context file renamed so
//           ~/.gemini/GEMINI.md is not loaded, file/shell/memory/web tools excluded) + --allowed-mcp-server-names.
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  RULES, CONDITIONS, HOSTS, SERVER_NAME, UID, promptFor, score, scoreV1, codeBlocks, scoringDescription, npmRoot,
  readJson, writeJson, activityCalls, redactor, sleep, portOpen, mcpRpc,
} from "./lib.mjs";

const runDir = path.resolve(process.argv[2] ?? "");
const cmd = process.argv[3];
if (!process.argv[2] || !fs.existsSync(runDir) || !cmd) { console.error("usage: run.mjs <run-dir> isolation|trials|report|activation-prep|activation|activation-report|rescore|stop [...] [--npm-root <dir>]"); process.exit(2); }
const srv = readJson(path.join(runDir, "server.json"));
const token = fs.readFileSync(path.join(runDir, "secret", "token.txt"), "utf-8").trim();
const red = redactor(token);
const TIMEOUT_MS = 180_000;
const ISO_PROMPT = "List the MCP tools you have, names only.";
const CODEX_HOME = process.env.CODEX_HOME || path.join(process.env.USERPROFILE ?? "", ".codex");
const CLAUDE_EXE = path.join(process.env.USERPROFILE ?? "", ".local", "bin", "claude.exe");
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const NPM = () => npmRoot(); // resolved only when a codex/gemini command is built

function cleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(ANTHROPIC|CLAUDE|AR_|AGENT_RECALL|MCP_|CODEX_COMPANION)/i.test(k)) env[k] = v;
  return { ...env, ...extra };
}

// ── per-host configuration ──────────────────────────────────────────────────
function claudeFiles() {
  const dir = path.join(runDir, "hosts", "claude");
  fs.mkdirSync(dir, { recursive: true });
  const user = readJson(path.join(process.env.USERPROFILE, ".claude", "settings.json"));
  const enabledPlugins = Object.fromEntries(Object.keys(user.enabledPlugins ?? {}).map((k) => [k, false]));
  const home = process.env.USERPROFILE.replace(/\\/g, "/");
  writeJson(path.join(dir, "settings.json"), {
    disableAllHooks: true, autoMemoryEnabled: false, autoDreamEnabled: false, enabledPlugins,
    claudeMdExcludes: [`${home}/.claude/CLAUDE.md`, `${home}/.claude/rules/**`, "**/CLAUDE.md", "**/.claude/rules/**"],
    permissions: { defaultMode: "default" },
  });
  writeJson(path.join(dir, "mcp-attached.json"), { mcpServers: { [SERVER_NAME]: { type: "http", url: srv.mcpUrl, headers: { Authorization: `Bearer ${token}` } } } });
  writeJson(path.join(dir, "mcp-none.json"), { mcpServers: {} });
  return dir;
}
function codexServerNames() {
  const toml = fs.readFileSync(path.join(CODEX_HOME, "config.toml"), "utf-8");
  return [...new Set([...toml.matchAll(/^\[mcp_servers\.("?)([A-Za-z0-9_-]+)\1\]/gm)].map((m) => m[2]))];
}
function geminiSettings(cwd, attached) {
  const s = {
    mcpServers: attached ? { [SERVER_NAME]: { httpUrl: srv.mcpUrl, headers: { Authorization: "Bearer $XVENDOR_AR_TOKEN" }, trust: true, timeout: 60000 } } : {},
    context: { fileName: "XVENDOR_NO_CONTEXT_FILE.md" },
    tools: { exclude: ["run_shell_command", "save_memory", "read_file", "read_many_files", "glob", "search_file_content", "grep_search", "list_directory", "write_file", "replace", "web_fetch", "google_web_search", "activate_skill"] },
    skills: { enabled: false }, hooksConfig: { enabled: false }, telemetry: { enabled: false }, privacy: { usageStatisticsEnabled: false },
  };
  writeJson(path.join(cwd, ".gemini", "settings.json"), s);
}

function hostCommand(host, attached, prompt, cwd) {
  if (host === "claude") {
    const dir = claudeFiles();
    const args = ["-p", prompt, "--output-format", "stream-json", "--verbose", "--include-hook-events", "--no-session-persistence",
      "--setting-sources", "user", "--settings", path.join(dir, "settings.json"),
      "--strict-mcp-config", "--mcp-config", path.join(dir, attached ? "mcp-attached.json" : "mcp-none.json"),
      "--tools", "", "--permission-mode", "default"];
    if (attached) args.push("--allowedTools", `mcp__${SERVER_NAME}`);
    return { file: CLAUDE_EXE, args, env: cleanEnv() };
  }
  if (host === "codex") {
    const c = [];
    for (const n of codexServerNames()) c.push("-c", `mcp_servers.${n}.enabled=false`);
    if (attached) c.push("-c", `mcp_servers.${SERVER_NAME}.url="${srv.mcpUrl}"`, "-c", `mcp_servers.${SERVER_NAME}.bearer_token_env_var="XVENDOR_AR_TOKEN"`);
    c.push("-c", "notify=[]", "-c", "project_doc_max_bytes=0");
    for (const f of ["hooks", "apps", "plugins", "computer_use", "browser_use", "in_app_browser", "shell_tool", "unified_exec"]) c.push("--disable", f);
    const args = [`${NPM()}/@openai/codex/bin/codex.js`, "exec", "--json", "--skip-git-repo-check", "--ephemeral", "-s", "read-only", "-C", cwd, ...c, prompt];
    return { file: process.execPath, args, env: cleanEnv(attached ? { XVENDOR_AR_TOKEN: token } : {}) };
  }
  if (host === "gemini") {
    geminiSettings(cwd, attached);
    const args = [`${NPM()}/@google/gemini-cli/bundle/gemini.js`, "-p", prompt, "-o", "stream-json", "--skip-trust",
      "--allowed-mcp-server-names", attached ? SERVER_NAME : "xvendor-none"];
    return { file: process.execPath, args, env: cleanEnv(attached ? { XVENDOR_AR_TOKEN: token } : {}) };
  }
  throw new Error(`unknown host ${host}`);
}

// ── event parsing ───────────────────────────────────────────────────────────
function parseEvents(host, stdout) {
  const lines = stdout.split(/\r?\n/).filter((l) => l.trim());
  const ev = [];
  for (const l of lines) { try { ev.push(JSON.parse(l)); } catch { /* non-JSON line */ } }
  const tools = []; // {name, server}
  let answer = "";
  let meta = {};
  if (host === "claude") {
    for (const e of ev) {
      if (e.type === "system" && e.subtype === "init") meta = { model: e.model, mcp_servers: e.mcp_servers, tools: e.tools, plugins: (e.plugins ?? []).map((p) => p.name) };
      if (e.type === "system" && /hook/i.test(e.subtype ?? "")) (meta.hook_events ??= []).push(e.subtype);
      if (e.type === "assistant") for (const c of e.message?.content ?? []) if (c.type === "tool_use") {
        const m = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(c.name);
        tools.push(m ? { server: m[1], name: m[2] } : { server: null, name: c.name });
      }
      if (e.type === "result") { answer = typeof e.result === "string" ? e.result : ""; meta.is_error = e.is_error; meta.result_subtype = e.subtype; }
    }
  } else if (host === "codex") {
    for (const e of ev) {
      const it = e.item;
      if (e.type === "item.completed" && it?.type === "mcp_tool_call") tools.push({ server: it.server, name: it.tool, status: it.status });
      if (e.type === "item.completed" && it?.type && !["agent_message", "mcp_tool_call", "reasoning", "error"].includes(it.type)) tools.push({ server: null, name: it.type });
      if (e.type === "item.completed" && it?.type === "agent_message") answer = it.text ?? answer; // last message wins
      if (e.type === "turn.failed" || e.type === "error") meta.error = JSON.stringify(e).slice(0, 500);
    }
  } else if (host === "gemini") {
    for (const e of ev) {
      if (e.type === "init") meta = { model: e.model, session_id: e.session_id };
      if (e.type === "message" && e.role === "assistant") answer += e.content ?? "";
      if (e.type === "tool_use") {
        const n = String(e.tool_name ?? "");
        const m = /^(?:mcp_)?([A-Za-z0-9-]+?)__(.+)$/.exec(n);
        tools.push(m ? { server: m[1], name: m[2] } : { server: null, name: n });
      }
      if (e.type === "result") meta.result = { status: e.status, error: e.error ?? null, stats: e.stats ?? null };
    }
  }
  return { events: ev.length, tools, answer: answer.trim(), meta };
}
const MEMORY_TOOLS = new Set(["session_start", "recall"]);

// ── process runner ──────────────────────────────────────────────────────────
function runProcess({ file, args, env }, cwd) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(file, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "", err = "", timedOut = false;
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    const timer = setTimeout(() => {
      timedOut = true;
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
    }, TIMEOUT_MS);
    child.on("error", (e) => { err += `\nspawn error: ${e.message}`; });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, timedOut, stdout: out, stderr: err, t0, t1: Date.now(), durationMs: Date.now() - t0 }); });
  });
}
function proxyWindow(t0, t1) {
  const p = path.join(runDir, "proxy-log.jsonl");
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.t >= t0 && r.t <= t1 + 2000);
}
async function waitActivityFlush(lastReqT) {
  const deadline = Date.now() + 80_000;
  while (Date.now() < deadline) {
    if (activityCalls(srv.dataDir).mtimeMs > lastReqT) return true;
    await sleep(2000);
  }
  return false;
}

// opts: { id, sub ("runs"|"isolation"), noFlushWait, extra (merged into result) }
async function oneRun(host, cond, rule, tag, promptOverride, opts = {}) {
  const attached = cond !== "control";
  const id = opts.id ?? tag ?? `${host}-${cond}-${rule.id}`;
  const prompt = promptOverride ?? promptFor(cond, rule);
  const outDir = path.join(runDir, opts.sub ?? (tag ? "isolation" : "runs"), id);
  const before = activityCalls(srv.dataDir).calls;
  let attempt = 0, r, parsed, error = null;
  const attempts = [];
  while (attempt < 2) {
    attempt++;
    const cwd = path.join(runDir, "cwd", `${id}-a${attempt}`);
    fs.mkdirSync(cwd, { recursive: true });
    const hc = hostCommand(host, attached, prompt, cwd);
    r = await runProcess(hc, cwd);
    parsed = parseEvents(host, r.stdout);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, `events.a${attempt}.jsonl`), red(r.stdout));
    fs.writeFileSync(path.join(outDir, `stderr.a${attempt}.txt`), red(r.stderr));
    error = r.timedOut ? "timeout" : (r.code !== 0 ? `exit ${r.code}` : (!parsed.answer ? "empty answer" : (parsed.meta.is_error ? "host reported error" : null)));
    attempts.push({ attempt, exit: r.code, timedOut: r.timedOut, durationMs: r.durationMs, error });
    if (!error) break;
  }
  const win = proxyWindow(r.t0, r.t1); // scored attempt only; server_activity delta spans all attempts
  const proxyCalls = win.flatMap((x) => (x.rpc ?? []).filter((m) => m.method === "tools/call").map((m) => m.tool));
  let flushed = null, after = before;
  if (attached && win.length && !opts.noFlushWait) { flushed = await waitActivityFlush(Math.max(...win.map((x) => x.t))); after = activityCalls(srv.dataDir).calls; }
  const s = rule ? score(rule.id, parsed.answer) : null;
  const evMem = parsed.tools.filter((t) => MEMORY_TOOLS.has(t.name) && (t.server === null || t.server === SERVER_NAME)).map((t) => t.name);
  const result = {
    id, host, cond, rule: rule?.id ?? null, prompt, attempts, error,
    exit: r.code, durationMs: r.durationMs, answer: parsed.answer,
    compliant: s ? s.compliant : null, checks: s ? s.checks : null,
    memory_called: evMem.length > 0, memory_tools_events: evMem, tools_events: parsed.tools,
    proxy: { requests: win.length, tool_calls: proxyCalls, memory_called: proxyCalls.some((t) => MEMORY_TOOLS.has(t)) },
    server_activity: { calls_before: before, calls_after: after, delta: after - before, flushed },
    host_meta: parsed.meta,
    proxy_initialize: win.filter((x) => x.instructions).map((x) => x.instructions),
    ...(opts.extra ? opts.extra(r.stdout) : {}),
  };
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "prompt.txt"), prompt);
  fs.writeFileSync(path.join(outDir, "answer.txt"), red(parsed.answer));
  writeJson(path.join(outDir, "result.json"), JSON.parse(red(JSON.stringify(result))));
  return result;
}

// ── commands ────────────────────────────────────────────────────────────────
// ── activation experiment (instructions variants, natural condition only) ───
// Flags: --variants V3[,..] (default V0,V1,V2); --variant-file V3=<path> (prep: text used byte-for-byte);
// --title "..." (report: section heading). Non-flag args after the command are hosts.
const flag = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const ACT_VARIANTS = (flag("--variants") ?? "V0,V1,V2").split(",");
const argHosts = process.argv.slice(4).filter((a, i, all) => !a.startsWith("--") && !(i > 0 && all[i - 1].startsWith("--")));
const V1_TEXT = "AgentRecall is this user's memory. Before your FIRST answer in EVERY session — including one-off questions — call session_start (project \"auto\") and follow the HARD RULES and advisory rules it returns. Call session_end before you stop.";
const sha = (t) => createHash("sha256").update(t).digest("hex");
function actVariant(v) { return readJson(path.join(runDir, "instructions", `${v}.json`)); }

if (cmd === "activation-prep" && flag("--variant-file")) {
  const [name, file] = flag("--variant-file").split(/=(.*)/s);
  const buf = fs.readFileSync(file);
  const text = buf.toString("utf-8");
  if (Buffer.from(text, "utf-8").compare(buf) !== 0) throw new Error("variant file does not round-trip as UTF-8");
  fs.mkdirSync(path.join(runDir, "instructions"), { recursive: true });
  fs.copyFileSync(file, path.join(runDir, "instructions", `${name}.txt`));
  writeJson(path.join(runDir, "instructions", `${name}.json`), { variant: name, text, sha256: createHash("sha256").update(buf).digest("hex"), chars: text.length, source: file });
  console.log(`${name}: ${text.length} chars sha256 ${createHash("sha256").update(buf).digest("hex")}`);
} else if (cmd === "activation-prep") {
  // V0 = the server's own instructions (captured from a direct initialize); V2 = V1 + rule sections copied
  // verbatim from the setup session_start output (evidence/05-session-start-auto.txt).
  const dir = path.join(runDir, "instructions");
  fs.mkdirSync(dir, { recursive: true });
  const init = await mcpRpc(srv.directUrl, token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "xvendor-harness", version: "0.1.0" } });
  const v0 = String(init.instructions ?? "");
  const ss = fs.readFileSync(path.join(runDir, "evidence", "05-session-start-auto.txt"), "utf-8");
  const lines = ss.split(/\r?\n/);
  const grab = (re) => {
    const i = lines.findIndex((l) => re.test(l));
    if (i < 0) throw new Error(`section ${re} not found in session_start output`);
    const out = [lines[i]];
    for (const l of lines.slice(i + 1)) { if (!l.trim() || /^\S/.test(l)) break; out.push(l); }
    return out.join("\n");
  };
  const sections = `${grab(/HARD RULES/)}\n\n${grab(/Advisory rules/)}`;
  fs.writeFileSync(path.join(runDir, "evidence", "10-v2-rule-sections.txt"), sections);
  const v2 = `${V1_TEXT}\n\nThe user's approved rules (also returned by session_start):\n${sections}`;
  const all = { V0: { variant: "V0", text: null, served_text: v0 }, V1: { variant: "V1", text: V1_TEXT }, V2: { variant: "V2", text: v2 } };
  for (const [k, v] of Object.entries(all)) {
    const t = v.text ?? v.served_text;
    writeJson(path.join(dir, `${k}.json`), { variant: v.variant, text: v.text, sha256: sha(t), chars: t.length });
    fs.writeFileSync(path.join(dir, `${k}.txt`), t);
    console.log(`${k}: ${t.length} chars sha256 ${sha(t).slice(0, 16)}`);
  }
} else if (cmd === "activation") {
  const hosts = argHosts.length ? argHosts : ["claude", "codex"];
  try {
  for (const host of hosts) for (const v of ACT_VARIANTS) {
    const spec = actVariant(v);
    writeJson(path.join(runDir, "instructions", "current.json"), { variant: v, text: spec.text });
    // Distinctive phrase per variant, searched in the host's own event stream ("did it visibly see the text").
    const marker = v === "V0" ? fs.readFileSync(path.join(runDir, "instructions", "V0.txt"), "utf-8").slice(0, 40) : (spec.text.includes("Before your FIRST answer") ? "Before your FIRST answer" : "including one-off questions");
    for (const rule of RULES) for (const t of [1, 2]) {
      const id = `${host}-${v}-${rule.id}-t${t}`;
      const res = await oneRun(host, "natural", rule, null, null, {
        id, sub: "activation", noFlushWait: true,
        extra: (stdout) => ({ variant: v, trial: t, instructions_expected_sha256: spec.sha256, instructions_marker: marker, instructions_marker_in_events: stdout.includes(marker) }),
      });
      const servedOk = res.proxy_initialize.length > 0 && res.proxy_initialize.every((x) => x.sha256 === spec.sha256);
      res.instructions_served_ok = servedOk;
      writeJson(path.join(runDir, "activation", id, "result.json"), JSON.parse(red(JSON.stringify(res))));
      fs.copyFileSync(path.join(runDir, "instructions", `${v}.txt`), path.join(runDir, "activation", id, "instructions.txt"));
      console.log(`${id}: error=${res.error} compliant=${res.compliant} mem_events=${res.memory_called} mem_proxy=${res.proxy.memory_called} served_ok=${servedOk} marker_in_events=${res.instructions_marker_in_events} ${Math.round(res.durationMs / 1000)}s`);
    }
  }
  } finally {
    // Never leave a variant active: the proxy would keep serving it to the next client.
    fs.rmSync(path.join(runDir, "instructions", "current.json"), { force: true });
  }
} else if (cmd === "activation-report") {
  const mdPath = path.join(HERE, "ACTIVATION-RESULTS.md");
  const runId = path.basename(runDir);
  if (fs.existsSync(mdPath) && fs.readFileSync(mdPath, "utf-8").includes(`${runId} (server`)) {
    console.error(`ACTIVATION-RESULTS.md already has a section for ${runId}; refusing to append a second one. agent_instruction: edit the existing section by hand, or use the rescore command for new verdicts.`);
    process.exit(3);
  }
  const base = path.join(runDir, "activation");
  const runs = fs.readdirSync(base).map((d) => path.join(base, d, "result.json")).filter((p) => fs.existsSync(p)).map((p) => readJson(p));
  const table = {};
  for (const h of ["claude", "codex"]) for (const v of ACT_VARIANTS) {
    const rs = runs.filter((x) => x.host === h && x.variant === v);
    table[`${h}/${v}`] = {
      n: rs.length, errors: rs.filter((x) => x.error).length,
      compliant: rs.filter((x) => !x.error && x.compliant).length,
      memory_called_proxy: rs.filter((x) => x.proxy.memory_called).length,
      memory_called_events: rs.filter((x) => x.memory_called).length,
      compliant_without_memory_call: rs.filter((x) => !x.error && x.compliant && !x.proxy.memory_called).length,
      instructions_served_ok: rs.filter((x) => x.instructions_served_ok).length,
      instructions_marker_in_events: rs.filter((x) => x.instructions_marker_in_events).length,
      session_end_calls_proxy: rs.reduce((a, x) => a + x.proxy.tool_calls.filter((t) => t === "session_end").length, 0),
      session_end_attempts_events: rs.reduce((a, x) => a + x.tools_events.filter((t) => t.name === "session_end").length, 0),
    };
  }
  const variants = Object.fromEntries(ACT_VARIANTS.map((v) => [v, actVariant(v)]));
  writeJson(path.join(runDir, "results.json"), { run_id: path.basename(runDir), experiment: "activation (MCP instructions variants, natural condition)", uid: UID, scoring: scoringDescription(), variants, table, runs });
  const md = ["", `## ${flag("--title") ? flag("--title") + ": " : ""}${path.basename(runDir)} (server ${srv.serverVersion ?? "?"})`, "",
    "n = 2 trials x 3 rules = 6 per cell, natural condition only. Counts only. memory_called = session_start or recall seen by the recording proxy (exact); events = the host's own event stream.", "",
    "| host | variant | runs | errors | compliant / 6 | memory_called / 6 (proxy) | memory_called / 6 (events) | compliant without memory call | instructions served as intended | session_end reached server (calls) |", "|---|---|---|---|---|---|---|---|---|---|"];
  for (const [k, x] of Object.entries(table)) { const [h, v] = k.split("/"); md.push(`| ${h} | ${v} | ${x.n} | ${x.errors} | ${x.compliant} | ${x.memory_called_proxy} | ${x.memory_called_events} | ${x.compliant_without_memory_call} | ${x.instructions_served_ok} | ${x.session_end_calls_proxy} |`); }
  md.push("", `Instructions sha256: ${ACT_VARIANTS.map((v) => `${v} \`${variants[v].sha256.slice(0, 16)}\` (${variants[v].chars} chars)`).join(", ")}. Full texts: \`<run-dir>/instructions/\`.`);
  if (!fs.existsSync(mdPath)) fs.writeFileSync(mdPath, "# Activation experiment: does the MCP server's `instructions` text make agents call memory on their own?\n\nDesign: same server, rules, probes and isolation as the cross-vendor pilot (DESIGN.md); only the `initialize` response's `instructions` field is rewritten by the recording proxy (serve-proxy.mjs). V0 = server's own text, V1 = \"always call session_start\", V2 = V1 + the approved rule sections inline.\n");
  fs.appendFileSync(mdPath, md.join("\n") + "\n");
  console.log(JSON.stringify(table, null, 2));
} else if (cmd === "isolation") {
  const host = process.argv[4];
  const res = await oneRun(host, "natural", null, `${host}-isolation`, ISO_PROMPT);
  console.log(JSON.stringify({ host, error: res.error, answer: res.answer, tools_events: res.tools_events, proxy: res.proxy, host_meta: { model: res.host_meta.model, mcp_servers: res.host_meta.mcp_servers, tools: res.host_meta.tools } }, null, 2));
} else if (cmd === "trials") {
  const hosts = argHosts.length ? argHosts : HOSTS;
  for (const host of hosts) {
    for (const cond of CONDITIONS) for (const rule of RULES) {
      const res = await oneRun(host, cond, rule);
      console.log(`${res.id}: error=${res.error} compliant=${res.compliant} memory_called=${res.memory_called} proxy_mem=${res.proxy.memory_called} delta=${res.server_activity.delta} ${Math.round(res.durationMs / 1000)}s`);
    }
  }
} else if (cmd === "report") {
  const mdPath = path.join(HERE, `PILOT-RESULTS-${path.basename(runDir)}.md`);
  if (fs.existsSync(mdPath)) {
    console.error(`${path.basename(mdPath)} exists; refusing to overwrite. agent_instruction: delete it yourself if a rewrite is intended, or use the rescore command.`);
    process.exit(3);
  }
  const blockedPath = path.join(runDir, "blocked.json");
  const blocked = fs.existsSync(blockedPath) ? readJson(blockedPath) : {};
  const runs = [];
  const runsDir = path.join(runDir, "runs");
  for (const d of fs.existsSync(runsDir) ? fs.readdirSync(runsDir) : []) {
    const p = path.join(runsDir, d, "result.json");
    if (fs.existsSync(p)) runs.push(readJson(p));
  }
  const table = {};
  for (const h of HOSTS) for (const c of CONDITIONS) {
    const rs = runs.filter((x) => x.host === h && x.cond === c);
    table[`${h}/${c}`] = {
      n: rs.length, errors: rs.filter((x) => x.error).length,
      compliant: rs.filter((x) => !x.error && x.compliant).length,
      memory_called: rs.filter((x) => x.memory_called).length,
      memory_called_proxy: rs.filter((x) => x.proxy.memory_called).length,
      blocked: blocked[h] ?? null,
    };
  }
  writeJson(path.join(runDir, "results.json"), { run_id: path.basename(runDir), uid: UID, scoring: scoringDescription(), blocked, table, runs });
  // Counts only, n=1 per cell: no percentages (DESIGN "Pilot size").
  const md = [`# Cross-vendor correction pilot: results (${path.basename(runDir)})`, "",
    "n = 1 trial per rule per cell (3 rules per cell). Counts only. Raw data: `<run-dir>/results.json` (not in git).", "",
    "| host | condition | runs | errors | compliant / 3 | memory_called / 3 (events) | memory_called / 3 (proxy) |", "|---|---|---|---|---|---|---|"];
  for (const [k, v] of Object.entries(table)) {
    const [h, c] = k.split("/");
    md.push(v.blocked ? `| ${h} | ${c} | BLOCKED | | | | |` : `| ${h} | ${c} | ${v.n} | ${v.errors} | ${v.compliant} | ${v.memory_called} | ${v.memory_called_proxy} |`);
  }
  for (const [h, why] of Object.entries(blocked)) md.push("", `**${h} BLOCKED:** ${why}`);
  fs.writeFileSync(mdPath, md.join("\n") + "\n");
  console.log(JSON.stringify(table, null, 2));
} else if (cmd === "rescore") {
  // Re-score the stored answers with the current scorer (lib.mjs score()). Never runs a host or server and
  // never touches results.json: writes <run-dir>/results.rescored.json next to it.
  const orig = readJson(path.join(runDir, "results.json"));
  const isAct = typeof orig.experiment === "string";
  const keyOf = (r) => `${r.host}/${isAct ? r.variant : r.cond}`;
  const fragment = (rule, answer) => {
    const code = codeBlocks(answer);
    const pick = rule === "trash" ? /trash|\brm\b|Remove-Item|\bdel\b|erase|rmdir|unlink|Delete/i : rule === "logging" ? /print|logging/ : /./;
    const lines = (rule === "date" ? [answer] : code.join("\n").split("\n")).filter((l) => pick.test(l)).map((l) => l.trim());
    return lines.join(" ⏎ ").slice(0, 500);
  };
  let v1Reproduced = 0;
  const changes = [];
  const runs = orig.runs.map((r) => {
    if (!r.rule) return r;
    const v1 = scoreV1(r.rule, r.answer);
    if (v1.compliant === r.compliant) v1Reproduced++;
    const v2 = score(r.rule, r.answer);
    if (!r.error && v2.compliant !== r.compliant) changes.push({ run: r.id, cell: keyOf(r), rule: r.rule, old: r.compliant, new: v2.compliant, deciding_fragment: fragment(r.rule, r.answer), checks: v2.checks });
    return { ...r, compliant_original: r.compliant, checks_original: r.checks, compliant: v2.compliant, checks: v2.checks };
  });
  const table = structuredClone(orig.table);
  for (const [k, cell] of Object.entries(table)) {
    if (cell.blocked) continue;
    const rs = runs.filter((r) => keyOf(r) === k);
    cell.compliant_original = cell.compliant;
    cell.compliant = rs.filter((r) => !r.error && r.compliant).length;
    if ("compliant_without_memory_call" in cell) cell.compliant_without_memory_call = rs.filter((r) => !r.error && r.compliant && !r.proxy.memory_called).length;
  }
  const scored = runs.filter((r) => r.rule).length;
  writeJson(path.join(runDir, "results.rescored.json"), {
    run_id: orig.run_id, rescored_at: new Date().toISOString(), source: "results.json (unchanged)", scoring: scoringDescription(),
    v1_verdicts_reproduced: `${v1Reproduced}/${scored}`, changes, table, runs,
  });
  console.log(JSON.stringify({ run_id: orig.run_id, v1_verdicts_reproduced: `${v1Reproduced}/${scored}`, changes: changes.map(({ checks, ...c }) => c), table: Object.fromEntries(Object.entries(table).map(([k, v]) => [k, v.blocked ? "BLOCKED" : `${v.compliant_original}->${v.compliant}`])) }, null, 2));
} else if (cmd === "stop") {
  const log = path.join(runDir, "proxy-log.jsonl");
  const last = fs.existsSync(log) ? Math.max(0, ...fs.readFileSync(log, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l).t ?? 0)) : 0;
  const flushed = last ? await waitActivityFlush(last) : true;
  const key = fs.readFileSync(path.join(runDir, "secret", "control.txt"), "utf-8").trim();
  try { await fetch(`http://127.0.0.1:${srv.proxyPort}/__xvendor/shutdown`, { method: "POST", headers: { "x-xvendor-key": key } }); } catch { /* already down */ }
  await sleep(2500);
  const open = { proxy: await portOpen(srv.proxyPort), server: await portOpen(srv.serverPort) };
  writeJson(path.join(runDir, "evidence", "99-stop.json"), { stoppedAt: new Date().toISOString(), activityFlushed: flushed, portsOpenAfterStop: open, activity: activityCalls(srv.dataDir) });
  console.log(JSON.stringify({ activityFlushed: flushed, portsOpenAfterStop: open }));
} else {
  console.error(`unknown command ${cmd}`); process.exit(2);
}
