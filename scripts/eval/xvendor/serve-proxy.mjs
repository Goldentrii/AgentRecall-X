#!/usr/bin/env node
// Starts the installed agent-recall-server on a private loopback port and a recording
// reverse proxy on a second loopback port that the hosts connect to. The proxy logs, per
// request, only the HTTP path, status and the JSON-RPC method / tool NAME (never arguments,
// bodies or headers), plus the variant and sha256 of the instructions served on initialize to <run-dir>/proxy-log.jsonl, so each run's MCP traffic can be counted.
//
// Usage: node serve-proxy.mjs <run-dir> [--server-cli <path to agent-recall-mcp/dist/http/cli.js>] [--npm-root <dir>]
//        (default: <npm-root>/agent-recall-mcp/dist/http/cli.js, npm root from --npm-root or $XVENDOR_NPM_ROOT;
//        the path and version are recorded in server.json). Windows-only harness (see DESIGN.md "Harness").
// Stop:  POST http://127.0.0.1:<proxyPort>/__xvendor/shutdown with header x-xvendor-key
//        (key in <run-dir>/secret/control.txt) — normally via `node run.mjs <run-dir> stop`.
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { freePort, portOpen, sleep, writeJson, npmRoot } from "./lib.mjs";

const runDir = path.resolve(process.argv[2] ?? "");
if (!process.argv[2] || !fs.existsSync(runDir)) { console.error("usage: serve-proxy.mjs <run-dir>"); process.exit(2); }
const dataDir = path.join(runDir, "data");
const cliIdx = process.argv.indexOf("--server-cli");
let serverCli;
try { serverCli = path.resolve(cliIdx > 0 ? process.argv[cliIdx + 1] : path.join(npmRoot(), "agent-recall-mcp", "dist", "http", "cli.js")); }
catch (e) { console.error(`${e.message} Or pass --server-cli <path to agent-recall-mcp/dist/http/cli.js>.`); process.exit(2); }
if (!fs.existsSync(serverCli)) { console.error(`server cli not found: ${serverCli}. agent_instruction: pass --server-cli <path to agent-recall-mcp/dist/http/cli.js> (npm install --prefix <dir> agent-recall-mcp@<version>).`); process.exit(2); }
const serverVersion = JSON.parse(fs.readFileSync(path.join(path.dirname(serverCli), "..", "..", "package.json"), "utf-8")).version;
const logPath = path.join(runDir, "proxy-log.jsonl");

const serverPort = await freePort();
const proxyPort = await freePort();
const controlKey = randomBytes(16).toString("hex");
fs.mkdirSync(path.join(runDir, "secret"), { recursive: true });
fs.writeFileSync(path.join(runDir, "secret", "control.txt"), controlKey);

// Clean env: nothing that points at the owner's real stores or alerting.
const env = { ...process.env };
for (const k of Object.keys(env)) if (/^(AR_|AGENT_RECALL)/i.test(k)) delete env[k];
const serverOut = fs.openSync(path.join(runDir, "server.log"), "a");
const child = spawn(process.execPath, [serverCli, "serve", "--host", "127.0.0.1", "--port", String(serverPort), "--data", dataDir],
  { env, stdio: ["ignore", serverOut, serverOut], windowsHide: true });
child.on("exit", (code) => { fs.appendFileSync(logPath, JSON.stringify({ ts: new Date().toISOString(), event: "server_exit", code }) + "\n"); });

for (let i = 0; i < 150 && !(await portOpen(serverPort)); i++) await sleep(200);
if (!(await portOpen(serverPort))) { console.error("server did not start; see server.log"); child.kill(); process.exit(1); }

function rpcSummary(buf) {
  try {
    const j = JSON.parse(buf.toString("utf-8"));
    const msgs = Array.isArray(j) ? j : [j];
    return msgs.map((m) => {
      const o = { method: typeof m?.method === "string" ? m.method : (m?.result !== undefined || m?.error !== undefined ? "response" : "?") };
      if (o.method === "tools/call" && typeof m?.params?.name === "string") o.tool = m.params.name.slice(0, 64);
      if (o.method === "initialize" && typeof m?.params?.clientInfo?.name === "string") o.client = m.params.clientInfo.name.slice(0, 60);
      return o;
    });
  } catch { return buf.length ? [{ method: "unparsed" }] : []; }
}

// Activation experiment: <run-dir>/instructions/current.json = {variant, text|null}. text null (or no file)
// = pass the server's own instructions through unchanged. Read on every initialize, so the runner can switch
// variants between runs without restarting the server.
function currentVariant() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(runDir, "instructions", "current.json"), "utf-8"));
    return { variant: String(j.variant ?? "?"), text: typeof j.text === "string" ? j.text : null };
  } catch { return { variant: "server", text: null }; }
}

let shuttingDown = false;
const proxy = http.createServer((req, res) => {
  const t0 = Date.now();
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    if (req.url === "/__xvendor/shutdown" && req.method === "POST") {
      if (req.headers["x-xvendor-key"] !== controlKey) { res.writeHead(403).end(); return; }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
      shutdown();
      return;
    }
    const headers = { ...req.headers, host: `127.0.0.1:${serverPort}` };
    const rpc = req.method === "POST" ? rpcSummary(body) : [];
    const isInit = rpc.some((m) => m.method === "initialize");
    const up = http.request({ host: "127.0.0.1", port: serverPort, method: req.method, path: req.url, headers }, (ur) => {
      const rec = { ts: new Date(t0).toISOString(), t: t0, http: req.method, path: (req.url ?? "").split("?")[0].slice(0, 120), status: ur.statusCode, rpc };
      if (!isInit) {
        res.writeHead(ur.statusCode ?? 502, ur.headers);
        ur.pipe(res);
        ur.on("end", () => { rec.ms = Date.now() - t0; fs.appendFileSync(logPath, JSON.stringify(rec) + "\n"); });
        return;
      }
      // initialize: buffer the response and (optionally) replace result.instructions (activation experiment).
      const parts = [];
      ur.on("data", (c) => parts.push(c));
      ur.on("end", () => {
        let out = Buffer.concat(parts);
        const v = currentVariant();
        try {
          const ct = String(ur.headers["content-type"] ?? "");
          const raw = out.toString("utf-8");
          const sse = ct.includes("text/event-stream");
          const jsonText = sse ? (/^data: (.*)$/m.exec(raw)?.[1] ?? "") : raw;
          const j = JSON.parse(jsonText);
          const msgs = Array.isArray(j) ? j : [j];
          for (const m of msgs) {
            if (!m?.result || typeof m.result !== "object") continue;
            if (v.text !== null) m.result.instructions = v.text;
            const served = typeof m.result.instructions === "string" ? m.result.instructions : "";
            rec.instructions = { variant: v.variant, sha256: createHash("sha256").update(served).digest("hex"), chars: served.length, rewritten: v.text !== null };
          }
          const newJson = JSON.stringify(j);
          out = Buffer.from(sse ? raw.replace(jsonText, () => newJson) : newJson, "utf-8");
        } catch (e) { rec.instructions = { variant: v.variant, error: String(e?.message ?? e).slice(0, 200) }; }
        const h = { ...ur.headers };
        delete h["content-length"]; delete h["transfer-encoding"];
        h["content-length"] = String(out.length);
        res.writeHead(ur.statusCode ?? 502, h);
        res.end(out);
        rec.ms = Date.now() - t0;
        fs.appendFileSync(logPath, JSON.stringify(rec) + "\n");
      });
    });
    up.on("error", (e) => {
      fs.appendFileSync(logPath, JSON.stringify({ ts: new Date(t0).toISOString(), t: t0, http: req.method, path: req.url, status: 502, error: String(e.code ?? e) }) + "\n");
      if (!res.headersSent) res.writeHead(502).end();
    });
    up.end(body);
  });
});
// The test server is already running: if the proxy cannot start (port taken, server.json not writable), stop it
// instead of leaving an orphan holding the test data dir.
let ready = false;
try {
  await new Promise((resolve, reject) => { proxy.once("error", reject); proxy.listen(proxyPort, "127.0.0.1", resolve); });
  writeJson(path.join(runDir, "server.json"), {
    serverPort, proxyPort, serverPid: child.pid, proxyPid: process.pid,
    mcpUrl: `http://127.0.0.1:${proxyPort}/mcp`, directUrl: `http://127.0.0.1:${serverPort}/mcp`,
    startedAt: new Date().toISOString(), serverCli, serverVersion, dataDir,
  });
  ready = true;
} finally {
  if (!ready) { child.kill(); console.error("proxy failed to start; the test server was stopped"); process.exitCode = 1; }
}
console.log(`proxy ${proxyPort} -> server ${serverPort} (pid ${child.pid})`);

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  proxy.close();
  child.kill(); // TerminateProcess on Windows: activity is flushed only by its 60 s timer, so `run.mjs <run-dir> stop` waits for it first.
  setTimeout(() => process.exit(0), 1500);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
