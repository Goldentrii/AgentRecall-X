/**
 * hosted-connect-v36.test.mjs — v3.6 /connect additions:
 *   1. Looking at /connect on a brand-new account renders Owner Card + Rule Health / Learning Curve
 *      with strict sha256 CSP (zero inline style attributes) and creates NOTHING on disk.
 *   2. POST /connect/identity enforces the full owner-only boundary: refuses Bearer tokens (403),
 *      missing/wrong/foreign CSRF (403), cross-site Sec-Fetch-Site / Origin (403), signed-out (401),
 *      empty body, >1600-char body, and secret-containing body (creating nothing on disk on refusal).
 *   3. Saving a valid Owner Card writes <tenant>/identity-card.md (v1 -> v2) and the next MCP
 *      session_start immediately injects `Owner (identity card vN)` across projects.
 *   4. With >= 5 surfaced sessions + active rules + E3 recurrences, /connect renders accurate
 *      3-column Rule Health counts and plots the SVG learning curve + Wilson 95% whiskers.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startMock, b64url, sha256b64, GH, GG } from "./lib/mock-providers.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(here, "..", "dist", "http");
const CLI = path.join(DIST, "cli.js");
const PRELOAD = pathToFileURL(path.join(here, "lib", "provider-mock-preload.mjs")).href;

const root = fs.mkdtempSync(path.join(tmpdir(), "ar-connect-v36-"));
const fakeHome = path.join(root, "home");
fs.mkdirSync(fakeHome, { recursive: true });
after(() => fs.rmSync(root, { recursive: true, force: true }));

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

const form = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined)).toString();
const csrfOf = (html) => /name="csrf" value="([^"]+)"/.exec(html)?.[1];

function cleanEnv(extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    !k.startsWith("CLAUDE_CODE_") && k !== "CLAUDECODE" && !k.startsWith("AGENT_RECALL_") && k !== "AR_HOST" && !k.startsWith("AR_OAUTH_") && k !== "AR_PUBLIC_URL" && k !== "AR_PRIVACY_URL"));
  return { ...env, HOME: fakeHome, USERPROFILE: fakeHome, ...extra };
}

async function spawnServer(env, args = []) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const log = [];
  const proc = spawn(process.execPath, [...args, CLI, "serve", "--port", String(port)], {
    env: cleanEnv(typeof env === "function" ? env(base) : env), stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stderr.on("data", (d) => log.push(String(d)));
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("server did not start:\n" + log.join(""))), 30_000);
    proc.stderr.on("data", () => { if (log.join("").includes("listening on")) { clearTimeout(t); resolve(); } });
    proc.on("exit", (c) => { clearTimeout(t); reject(new Error(`server exited ${c}:\n${log.join("")}`)); });
  });
  return {
    base, log, proc,
    async stop() {
      if (proc.exitCode === null) { proc.kill(); await new Promise((r) => proc.once("exit", r)); }
    },
  };
}

class Browser {
  constructor(base) { this.base = base; this.jar = new Map(); }
  cookieFor(pathname) {
    return [...this.jar.values()].filter((c) => pathname === c.path || pathname.startsWith(c.path.endsWith("/") ? c.path : c.path + "/"))
      .map((c) => `${c.name}=${c.value}`).join("; ");
  }
  keep(res) {
    for (const sc of res.headers.getSetCookie?.() ?? []) {
      const [pair, ...attrs] = sc.split(";").map((s) => s.trim());
      const i = pair.indexOf("=");
      const name = pair.slice(0, i);
      const value = pair.slice(i + 1);
      const attr = Object.fromEntries(attrs.map((a) => { const j = a.indexOf("="); return j < 0 ? [a.toLowerCase(), true] : [a.slice(0, j).toLowerCase(), a.slice(j + 1)]; }));
      if (attr["max-age"] === "0" || value === "") this.jar.delete(name);
      else this.jar.set(name, { name, value, path: attr.path ?? "/", raw: sc });
    }
  }
  async raw(target, { method = "GET", body, headers = {}, site = "same-origin", cookie } = {}) {
    const url = new URL(target, this.base);
    const h = { connection: "close", ...(site ? { "sec-fetch-site": site } : {}), ...headers };
    const c = cookie ?? this.cookieFor(url.pathname);
    if (c) h.cookie = c;
    if (body !== undefined) h["content-type"] = "application/x-www-form-urlencoded";
    const res = await fetch(url, { method, redirect: "manual", headers: h, body: body === undefined ? undefined : form(body) });
    this.keep(res);
    return res;
  }
  async go(target, opts = {}) {
    const res = await this.raw(target, opts);
    const text = await res.text();
    return { status: res.status, text, headers: res.headers, location: res.headers.get("location") };
  }
  post(target, body, opts = {}) { return this.go(target, { ...opts, method: "POST", body }); }
}

async function signIn(b, mock, profile, provider = "github") {
  await b.go("/connect");
  const s = await b.post("/connect/start", { provider });
  const up = new URL(s.location);
  const code = mock.issue(provider, { profile, challenge: up.searchParams.get("code_challenge"), nonce: up.searchParams.get("nonce") });
  const cb = await b.go(`/authorize/callback/${provider}?${form({ code, state: up.searchParams.get("state") })}`, { site: "cross-site" });
  return b.go(cb.location);
}

async function mcpOAuthToken(base, mock, profile, name) {
  const CB = "http://127.0.0.1:53682/callback";
  const reg = await (await fetch(base + "/register", { method: "POST", headers: { "content-type": "application/json", connection: "close" }, body: JSON.stringify({ client_name: name, redirect_uris: [CB], token_endpoint_auth_method: "none" }) })).json();
  const verifier = b64url(randomBytes(32));
  const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: CB, code_challenge: sha256b64(verifier), code_challenge_method: "S256", state: "s1" });
  const a = await fetch(`${base}/authorize?${q}`, { redirect: "manual", headers: { connection: "close" } });
  const html = await a.text();
  const cookie = /^(ar_oauth_[a-f0-9]{12}=[^;]+)/.exec(a.headers.getSetCookie()[0])[1];
  const requestId = /name="request_id" value="([^"]+)"/.exec(html)[1];
  const s = await fetch(base + "/authorize/start", { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", cookie, connection: "close" }, body: form({ request_id: requestId, provider: "github" }) });
  const up = new URL(s.headers.get("location"));
  const code = mock.issue("github", { profile, challenge: up.searchParams.get("code_challenge"), nonce: up.searchParams.get("nonce") });
  const cb = await fetch(`${base}/authorize/callback/github?${form({ code, state: up.searchParams.get("state") })}`, { redirect: "manual", headers: { cookie, connection: "close" } });
  const ours = new URL(cb.headers.get("location")).searchParams.get("code");
  const t = await (await fetch(base + "/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", connection: "close" }, body: form({ client_id: reg.client_id, grant_type: "authorization_code", code: ours, code_verifier: verifier, redirect_uri: CB }) })).json();
  return t.access_token;
}

async function openMcpClient(base, token) {
  const client = new Client({ name: "v36-test-agent", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL("/mcp", base), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

function assertStrictCsp(r) {
  const csp = r.headers.get("content-security-policy");
  const style = /<style>([\s\S]*?)<\/style>/.exec(r.text)?.[1];
  const script = /<script>([\s\S]*?)<\/script>/.exec(r.text)?.[1];
  assert.ok(style && script, "exactly one style and script");
  const h = (s) => `'sha256-${createHash("sha256").update(s, "utf8").digest("base64")}'`;
  assert.ok(csp.includes(`style-src ${h(style)}`), "style sha256 matches");
  assert.ok(csp.includes(`script-src ${h(script)}`), "script sha256 matches");
  assert.ok(!/\sstyle="/i.test(r.text), "zero inline style attributes");
}

describe("/connect v3.6 — Owner card editor, Rule Health & SVG Learning Curve", () => {
  let dataDir, mock, srv;

  before(async () => {
    dataDir = path.join(root, "data");
    mock = await startMock();
    srv = await spawnServer((base) => {
      mock.state.base = base;
      return {
        AR_SERVER_DATA: dataDir, AR_PUBLIC_URL: base, AR_OAUTH_SIGNUP: "open", AR_TEST_PROVIDER_MOCK: mock.url,
        AR_PRIVACY_URL: "https://example.com/privacy",
        AR_OAUTH_GITHUB_CLIENT_ID: GH.id, AR_OAUTH_GITHUB_CLIENT_SECRET: GH.secret,
        AR_OAUTH_GOOGLE_CLIENT_ID: GG.id, AR_OAUTH_GOOGLE_CLIENT_SECRET: GG.secret,
      };
    }, ["--import", PRELOAD]);
  });

  after(async () => {
    await srv?.stop();
    await mock?.close();
  });

  it("viewing /connect on a fresh account renders both v3.6 panels under strict CSP and creates nothing on disk", async () => {
    const b = new Browser(srv.base);
    const dash = await signIn(b, mock, { id: 701 });
    assert.equal(dash.status, 200);
    assertStrictCsp(dash);
    assert.match(dash.text, /id="h-owner">Owner card</);
    assert.match(dash.text, /id="h-curve">Rule health &amp; learning curve</);
    assert.match(dash.text, /Need 5 more surfaced sessions \(0 of 5\) before plotting/);
    assert.deepEqual(fs.readdirSync(path.join(dataDir, "tenants", "gh-701")), [], "looking at /connect creates no files or subdirectories inside tenant root");
  });

  it("POST /connect/identity enforces auth/CSRF/origin/content guards and creates nothing on refusal", async () => {
    const owner = new Browser(srv.base);
    const other = new Browser(srv.base);
    const dash = await signIn(owner, mock, { id: 702 });
    const otherDash = await signIn(other, mock, { id: 703 });
    const csrf = csrfOf(dash.text);
    const otherCsrf = csrfOf(otherDash.text);
    const aro = await mcpOAuthToken(srv.base, mock, { id: 702 }, "Claude Code");

    // Bearer token refused even alongside valid session + CSRF
    assert.equal((await owner.post("/connect/identity", { csrf, body: "Hi" }, { headers: { authorization: `Bearer ${aro}` } })).status, 403);
    // Missing / wrong / foreign CSRF, cross-site, foreign origin, signed-out
    assert.equal((await owner.post("/connect/identity", { body: "Hi" })).status, 403);
    assert.equal((await owner.post("/connect/identity", { csrf: "bad", body: "Hi" })).status, 403);
    assert.equal((await owner.post("/connect/identity", { csrf: otherCsrf, body: "Hi" })).status, 403);
    assert.equal((await owner.post("/connect/identity", { csrf, body: "Hi" }, { site: "cross-site" })).status, 403);
    assert.equal((await owner.post("/connect/identity", { csrf, body: "Hi" }, { site: undefined, headers: { origin: "https://evil.example" } })).status, 403);
    assert.equal((await owner.post("/connect/identity", { csrf, body: "Hi" }, { cookie: "" })).status, 401);

    // Empty body -> 303 with error flash, nothing written
    const emptyRes = await owner.post("/connect/identity", { csrf, body: "   \n  " });
    assert.equal(emptyRes.status, 303);
    assert.match((await owner.go("/connect")).text, /Owner card cannot be empty/);

    // Too long (> 1600 chars) -> 303 with error flash, nothing written
    const longRes = await owner.post("/connect/identity", { csrf, body: "x".repeat(1650) });
    assert.equal(longRes.status, 303);
    assert.match((await owner.go("/connect")).text, /over 1,600 characters/);

    // Secret pattern -> 303 with error flash, nothing written
    const secRes = await owner.post("/connect/identity", { csrf, body: "My OpenAI key is sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890abcd" });
    assert.equal(secRes.status, 303);
    assert.match((await owner.go("/connect")).text, /looks like an API key, token or secret/);

    assert.deepEqual(fs.readdirSync(path.join(dataDir, "tenants", "gh-702")), [], "refused identity writes create no files inside tenant root");
  });

  it("saving a valid Owner card persists v1 -> v2 and immediately injects into MCP session_start", async () => {
    const owner = new Browser(srv.base);
    const dash = await signIn(owner, mock, { id: 704 });
    const csrf = csrfOf(dash.text);
    const aro = await mcpOAuthToken(srv.base, mock, { id: 704 }, "Cursor");

    const r1 = await owner.post("/connect/identity", {
      csrf,
      body: "Principal systems engineer. Prefer concise diffs; ask before schema migrations.",
    });
    assert.equal(r1.status, 303);
    const after1 = await owner.go("/connect");
    assertStrictCsp(after1);
    assert.match(after1.text, /Owner card saved/);
    assert.match(after1.text, /Active card \(v1\)/);
    assert.match(after1.text, /Principal systems engineer\./);

    const r2 = await owner.post("/connect/identity", {
      csrf,
      body: "Principal systems engineer. Prefer concise diffs; never force-push main.",
    });
    assert.equal(r2.status, 303);
    const after2 = await owner.go("/connect");
    assert.match(after2.text, /Active card \(v2\)/);

    const mcp = await openMcpClient(srv.base, aro);
    try {
      const start = await mcp.callTool({ name: "session_start", arguments: { project: "api-service" } });
      const text = start.content.map((c) => c.text ?? "").join("\n");
      assert.match(text, /Owner \(identity card v2\)/);
      assert.match(text, /Principal systems engineer\. Prefer concise diffs; never force-push main\./);
    } finally {
      await mcp.close();
    }
  });

  it("renders 3-column Rule Health and plotted SVG curve when >= 5 surfaced sessions exist", async () => {
    const owner = new Browser(srv.base);
    await signIn(owner, mock, { id: 705 });
    const tRoot = path.join(dataDir, "tenants", "gh-705");
    const cDir = path.join(tRoot, "projects", "main", "corrections");
    fs.mkdirSync(cDir, { recursive: true });

    // 3 active rules: 1 holding (retrieved=6, recurred=0), 1 failing (retrieved=6, recurred=1), 1 undelivered (retrieved=0)
    fs.writeFileSync(path.join(cDir, "2026-11-01-hold.json"), JSON.stringify({
      id: "2026-11-01-hold", date: "2026-11-01", project: "main", severity: "p0", active: true,
      rule: "Always run npm test before committing.", context: "Verify suite", retrieved_count: 6, recurrence_count: 0,
    }));
    fs.writeFileSync(path.join(cDir, "2026-11-01-fail.json"), JSON.stringify({
      id: "2026-11-01-fail", date: "2026-11-01", project: "main", severity: "p0", active: true,
      rule: "Ask before bumping versions.", context: "Lockstep release", retrieved_count: 6, recurrence_count: 1,
    }));
    fs.writeFileSync(path.join(cDir, "2026-11-10-undeliv.json"), JSON.stringify({
      id: "2026-11-10-undeliv", date: "2026-11-10", project: "main", severity: "p1", active: true,
      rule: "When editing SQL migrations, include a rollback comment.", context: "DB ops", retrieved_count: 0, recurrence_count: 0,
    }));

    // 10 surfaced sessions: bucket 1 (s1-5) has 2 E3 recurrences (40%), bucket 2 (s6-10) has 0 (0%) -> converging!
    const outcomes = [];
    for (let i = 1; i <= 10; i++) {
      const day = `2026-11-${String(i).padStart(2, "0")}`;
      const ts = `${day}T10:00:00.000Z`;
      outcomes.push(JSON.stringify({
        correction_id: "2026-11-01-hold", kind: "retrieved", at: day, recorded_at: ts, session_id: `sess-${i}`,
      }));
      if (i <= 2) {
        outcomes.push(JSON.stringify({
          correction_id: "2026-11-01-fail", kind: "recurred", at: day, recorded_at: ts, session_id: `sess-${i}`,
          evidence: "owner-recorrection:2026-11-01-fail",
        }));
      }
    }
    fs.writeFileSync(path.join(cDir, "_outcomes.jsonl"), outcomes.join("\n") + "\n");

    const page = await owner.go("/connect");
    assert.equal(page.status, 200);
    assertStrictCsp(page);
    assert.match(page.text, /<div class="hbox ok"><b>1<\/b><span>Holding/);
    assert.match(page.text, /<div class="hbox warn"><b>1<\/b><span>Still recurring/);
    assert.match(page.text, /<div class="hbox dim"><b>1<\/b><span>Not yet surfaced/);
    assert.match(page.text, /<path class="lc-line"/);
    assert.match(page.text, />s1-5</);
    assert.match(page.text, />s6-10</);
    assert.match(page.text, /Converging across 10 surfaced sessions/);
  });
});
