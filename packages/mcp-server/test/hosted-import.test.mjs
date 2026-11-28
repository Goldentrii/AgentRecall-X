/**
 * hosted-import.test.mjs — "Import memory" on the /connect dashboard (the mirror of
 * "Download my memory").
 *
 * In-process server with the GitHub mock (as in hosted-site.test.mjs) so the clock, the
 * limits and the swap hooks can be injected; the test plays the browser. What must hold:
 * the round trip works; add never overwrites; replace keeps the old data in trash for 7
 * days; an agent token or a bad CSRF is refused before any byte is staged; one user never
 * touches another; and every hostile archive is refused or skipped with nothing written
 * outside the staging directory and the signer's own tenant.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startMock, b64url, sha256b64, GH } from "./lib/mock-providers.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
/** No memory in a tenant: the directory is absent, or empty (a first sign-in creates it empty). */
const noMemory = (dir) => !fs.existsSync(dir) || fs.readdirSync(dir).length === 0;
const DIST = path.join(here, "..", "dist", "http");
const readSrc = (f) => fs.readFileSync(path.join(here, "..", "src", "http", f), "utf8");
const load = (f) => import(pathToFileURL(path.join(DIST, f)).href);

const root = fs.mkdtempSync(path.join(tmpdir(), "ar-import-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

// ---- helpers ---------------------------------------------------------------------

const freePort = () => new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const form = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined)).toString();
const csrfOf = (html) => /name="csrf" value="([^"]+)"/.exec(html)?.[1];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000) {
  for (let t = 0; t < ms; t += 25) { if (await fn()) return true; await sleep(25); }
  return false;
}

/** Minimal ustar writer for test archives. e: {name, data, type, declared, magic, linkname}. */
function tarOf(entries, { end = true } = {}) {
  const out = [];
  for (const e of entries) {
    const data = Buffer.from(e.data ?? "");
    const type = e.type ?? "0";
    const size = e.declared ?? (type === "0" ? data.length : 0);
    const h = Buffer.alloc(512, 0);
    let name = e.name;
    let prefix = "";
    if (Buffer.byteLength(name) > 100) {
      const i = name.lastIndexOf("/", name.length - 1 - 1);
      for (let k = name.lastIndexOf("/"); k > 0; k = name.lastIndexOf("/", k - 1)) {
        if (Buffer.byteLength(name.slice(k + 1)) <= 100 && Buffer.byteLength(name.slice(0, k)) <= 155) { prefix = name.slice(0, k); name = name.slice(k + 1); break; }
      }
      void i;
    }
    h.write(name, 0, "utf8");
    h.write("0000644\0", 100, "ascii");
    h.write("0000000\0", 108, "ascii");
    h.write("0000000\0", 116, "ascii");
    h.write(size.toString(8).padStart(11, "0") + "\0", 124, "ascii");
    h.write("00000000000\0", 136, "ascii");
    h.write("        ", 148, "ascii");
    h.write(type, 156, "ascii");
    if (e.linkname) h.write(e.linkname, 157, "utf8");
    h.write(e.magic ?? "ustar\0" + "00", 257, "latin1");
    h.write(prefix, 345, "utf8");
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
    out.push(h);
    if (type === "0" && e.declared === undefined) {
      out.push(data, Buffer.alloc((512 - (data.length % 512)) % 512));
    } else if (e.declared !== undefined && e.data !== undefined) {
      out.push(data); // truncated on purpose: no padding
    }
  }
  if (end) out.push(Buffer.alloc(1024));
  return Buffer.concat(out);
}

/** Every regular file under dir, as sorted relative posix paths. */
function snapshot(dir) {
  const out = [];
  const walk = (d, rel) => {
    let list;
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else out.push(r);
    }
  };
  walk(dir, "");
  return out.sort();
}

class Browser {
  constructor(base) { this.base = base; this.jar = new Map(); }
  cookieFor(p) { return [...this.jar.values()].filter((c) => p === c.path || p.startsWith(c.path + "/")).map((c) => `${c.name}=${c.value}`).join("; "); }
  keep(res) {
    for (const sc of res.headers.getSetCookie?.() ?? []) {
      const [pair, ...attrs] = sc.split(";").map((s) => s.trim());
      const i = pair.indexOf("=");
      const name = pair.slice(0, i);
      const value = pair.slice(i + 1);
      const attr = Object.fromEntries(attrs.map((a) => { const j = a.indexOf("="); return j < 0 ? [a.toLowerCase(), true] : [a.slice(0, j).toLowerCase(), a.slice(j + 1)]; }));
      if (attr["max-age"] === "0" || value === "") this.jar.delete(name);
      else this.jar.set(name, { name, value, path: attr.path ?? "/" });
    }
  }
  async go(target, { method = "GET", body, headers = {}, site = "same-origin", cookie, rawBody } = {}) {
    const url = new URL(target, this.base);
    const h = { connection: "close", ...(site ? { "sec-fetch-site": site } : {}), ...headers };
    const c = cookie ?? this.cookieFor(url.pathname);
    if (c) h.cookie = c;
    if (body !== undefined) h["content-type"] = "application/x-www-form-urlencoded";
    const res = await fetch(url, { method, redirect: "manual", headers: h, body: rawBody ?? (body === undefined ? undefined : form(body)) });
    this.keep(res);
    const text = await res.text();
    return { status: res.status, text, headers: res.headers, location: res.headers.get("location") };
  }
  post(target, body, opts = {}) { return this.go(target, { ...opts, method: "POST", body }); }

  /** A multipart upload as the browser's form sends it: text fields first (in the given order), the file last. */
  upload(fields, archive, opts = {}) {
    const b = "----arx" + randomBytes(8).toString("hex");
    const parts = [];
    const all = { mode: "add", confirm: "", rules_seen: "1", rules: "1", ...fields };
    for (const k of ["csrf", "mode", "confirm", "rules_seen", "rules"]) {
      const v = all[k];
      if (v !== undefined) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
    }
    if (archive !== null) parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="archive"; filename="m.tar"\r\nContent-Type: application/x-tar\r\n\r\n`), archive, Buffer.from("\r\n"));
    parts.push(Buffer.from(`--${b}--\r\n`));
    return this.go("/connect/import", { ...opts, method: "POST", rawBody: Buffer.concat(parts), headers: { ...(opts.headers ?? {}), "content-type": `multipart/form-data; boundary=${b}` } });
  }
}

async function signIn(b, mock, profile) {
  await b.go("/connect");
  const s = await b.post("/connect/start", { provider: "github" });
  assert.equal(s.status, 302, s.text);
  const up = new URL(s.location);
  const code = mock.issue("github", { profile, challenge: up.searchParams.get("code_challenge"), nonce: up.searchParams.get("nonce") });
  const cb = await b.go(`/authorize/callback/github?${form({ code, state: up.searchParams.get("state") })}`, { site: "cross-site" });
  assert.equal(cb.status, 302, cb.text);
  const dash = await b.go(cb.location);
  assert.equal(dash.status, 200, dash.text);
  return dash;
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

async function tool(base, token, name, args) {
  const r = await fetch(base + "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, connection: "close" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const j = await r.json();
  assert.ok(j.result, JSON.stringify(j));
  return j.result.content.map((c) => c.text).join("\n");
}

/** Reads a tar made by export-tar: [{name, type, data}]. */
function readTar(buf) {
  const out = [];
  let off = 0;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((x) => x === 0)) break;
    const field = (a, n) => h.subarray(a, a + n).toString("utf8").replace(/\0.*$/, "");
    const size = parseInt(field(124, 12), 8);
    out.push({ name: (field(345, 155) ? field(345, 155) + "/" : "") + field(0, 100), type: field(156, 1), data: buf.subarray(off + 512, off + 512 + size) });
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

let serverMod, oauthMod;
before(async () => {
  serverMod = await load("serve.js");
  oauthMod = await load("oauth-config.js");
});

/** An in-process server with open sign-up. */
async function startEnv({ quotaBytes, limits, hooks, perHour, clock, maxConcurrent, ipOf } = {}) {
  const dataDir = fs.mkdtempSync(path.join(root, "data-"));
  const mock = await startMock();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  mock.state.base = base;
  const config = oauthMod.loadOAuthConfig({ publicUrl: base }, { AR_OAUTH_SIGNUP: "open", AR_OAUTH_GITHUB_CLIENT_ID: GH.id, AR_OAUTH_GITHUB_CLIENT_SECRET: GH.secret });
  const logs = [];
  const server = await serverMod.startHttpServer({
    dataDir, port, host: "127.0.0.1", full: false, oauth: config, quotaBytes, log: (l) => logs.push(l),
    oauthTesting: {
      providerUrls: mock.urls, loginLimits: { perIp: 10000, global: 100000, windowMs: 600000 },
      ...(clock ? { now: () => clock.t } : {}),
      importTesting: { limits, hooks, perHour, maxConcurrent, ipOf },
    },
  });
  const tenants = (uid) => path.join(dataDir, "tenants", uid);
  const staging = path.join(dataDir, "_server", "import-staging");
  const trash = path.join(dataDir, "_server", "trash");
  return {
    base, dataDir, mock, logs, tenants, staging, trash,
    async user(id) {
      const b = new Browser(base);
      const dash = await signIn(b, mock, { id });
      return { b, csrf: csrfOf(dash.text), uid: `gh-${id}`, dash };
    },
    async close() { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); await mock.close(); },
  };
}

const GOOD = [
  { name: "projects/main/journal/2026-01-01.md", data: "# imported note\nhello\n" },
  { name: "projects/main/corrections/2026-01-01-never-force-push.json", data: JSON.stringify({ id: "2026-01-01-never-force-push", date: "2026-01-01", severity: "p0", project: "main", rule: "never force push", context: "x", tags: [] }) },
  { name: "awareness.md", data: "# awareness\n" },
];

const stagingEmpty = (env) => !fs.existsSync(env.staging) || fs.readdirSync(env.staging).length === 0;

// ---- units -------------------------------------------------------------------------

describe("import — units", () => {
  it("classifyPath: safe memory paths pass; unsafe or foreign ones do not", async () => {
    const { classifyPath } = await load("tar-import.js");
    const ok = (p, dir = false) => classifyPath(p, dir, undefined).ok === true;
    const why = (p, dir = false) => { const r = classifyPath(p, dir, undefined); return r.ok ? "ok" : r.why; };
    assert.ok(ok("projects/main/journal/2026-01-01.md"));
    assert.ok(ok("projects/my_proj-1/palace/rooms/a/b.JSON"));
    assert.ok(ok("awareness.md") && ok("identity-card.md") && ok("MANIFEST.md") && ok("feedback-log.json"));
    assert.ok(ok("agentrecall-gh-1/projects/main/x.md"), "the download's wrapper directory is stripped");
    for (const p of ["../x.md", "projects/../x.md", "/etc/x.md", "C:/x.md", "projects\\main\\x.md", "projects//main/x.md", "./projects/main/x.md", "projects/main/./x.md", "projects/main/x.md\0", "projects/main/\u0001.md", "projects/main/CON.md", "projects/main/nul", "projects/main/a.md.", "projects/main/a.md ", "projects/main/a:b.md", `projects/main/${"a".repeat(256)}.md`, "a/".repeat(20) + "x.md", "x".repeat(600), "projects/main/x.md/"]) {
      assert.equal(why(p), "path", JSON.stringify(p));
    }
    for (const p of ["config.json", "telemetry/x.json", "tmp/a.md", "working-memory/a.md", "_unclaimed/s/a.md", "hook-health.json", "sync-errors.log", ".lock-x", "recent-sessions.jsonl", "embeddings/index.bin", "projects/Bad Slug/a.md", "projects/UPPER/a.md", "projects/main/a.bin", "projects/main/noext", "projects/main/.hidden.md", "projects/main/.git/x.md", "projects/x.md", "projects/main"]) {
      assert.equal(why(p), "type", p);
    }
    assert.equal(classifyPath("agentrecall-a/projects/main/x.md", false, "agentrecall-b").ok, false, "a second wrapper is refused");
    assert.equal(classifyPath("projects/main/x.md", false, "agentrecall-b").ok, false, "unwrapped entry in a wrapped archive");
  });

  it("the multipart reader gives the same result however the body is cut into chunks", async () => {
    const { MultipartParser } = await load("multipart.js");
    const b = "XyZ-boundary";
    const body = Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="csrf"\r\n\r\nabc\r\n--${b}\r\nContent-Disposition: form-data; name="archive"; filename="a.tar"\r\n\r\nDATA\r\n--XyZ-boundarX\r\nMORE\r\n--${b}--\r\n`);
    for (let cut = 1; cut < body.length; cut++) {
      const parts = [];
      const p = new MultipartParser(b, { start: (i) => parts.push({ name: i.name, data: "" }), data: (c) => { parts[parts.length - 1].data += c.toString(); }, end: () => undefined });
      await p.write(body.subarray(0, cut));
      await p.write(body.subarray(cut));
      p.finish();
      assert.deepEqual(parts, [{ name: "csrf", data: "abc" }, { name: "archive", data: "DATA\r\n--XyZ-boundarX\r\nMORE" }], `cut ${cut}`);
    }
    const p = new MultipartParser(b, { start() {}, data() {}, end() {} });
    await p.write(body.subarray(0, 60));
    assert.throws(() => p.finish(), /cut off/);
    await assert.rejects(new MultipartParser(b, { start() {}, data() {}, end() {} }).write(Buffer.from("junk before\r\n--" + b + "\r\n")), /before the first boundary/);
  });

  it("sweepTrash removes entries older than 7 days by the timestamp in their name, and leaves what it cannot date", async () => {
    const { sweepTrash } = await load("import-memory.js");
    const data = fs.mkdtempSync(path.join(root, "sweep-"));
    const trash = path.join(data, "_server", "trash");
    const now = Date.UTC(2026, 10, 12, 12, 0, 0);
    const iso = (ms) => new Date(ms).toISOString().replace(/[:.]/g, "-");
    const day = 86400000;
    for (const n of [`gh-1-${iso(now - 8 * day)}`, `gh-2-${iso(now - 6 * day)}`, `gh-3-${iso(now - 9 * day)}-late`, "mystery-dir"]) {
      fs.mkdirSync(path.join(trash, n, "projects"), { recursive: true });
      fs.writeFileSync(path.join(trash, n, "projects", "a.md"), "x");
    }
    assert.equal(await sweepTrash(data, now), 2);
    assert.deepEqual(fs.readdirSync(trash).sort(), [`gh-2-${iso(now - 6 * day)}`, "mystery-dir"].sort());
  });
});

// ---- the dashboard -------------------------------------------------------------------

describe("import — dashboard and instructions", () => {
  let env;
  before(async () => { env = await startEnv(); });
  after(async () => { await env.close(); });

  it("the dashboard has the import card: warning, both modes, pack commands, agent prompt; csrf comes before the file", async () => {
    const u = await env.user(1);
    const html = u.dash.text;
    assert.match(html, /<form method="post" action="\/connect\/import" enctype="multipart\/form-data">/);
    assert.match(html, /Only import an archive you made yourself\./);
    assert.match(html, /Its rules become active for all your agents\./);
    assert.match(html, /name="mode" value="add" checked/);
    assert.match(html, /name="mode" value="replace"/);
    assert.match(html, /agent-recall-memory\.tar/);
    assert.match(html, /tar --format=ustar/);
    assert.match(html, /AGENT_RECALL_ROOT/);
    const f = html.slice(html.indexOf('action="/connect/import"'));
    assert.ok(f.indexOf('name="csrf"') < f.indexOf('name="mode"') && f.indexOf('name="mode"') < f.indexOf('name="confirm"') && f.indexOf('name="confirm"') < f.indexOf('name="rules_seen"') && f.indexOf('name="rules_seen"') < f.indexOf('name="rules"') && f.indexOf('name="rules"') < f.indexOf('name="archive"'), "fields precede the file");
    assert.match(html, /Also import always-follow rules \(corrections\)/);
    assert.ok(!/name="rules" value="1" checked/.test(html), "the rules box is off by default");
    const csp = (await u.b.go("/connect")).headers.get("content-security-policy");
    assert.match(csp, /form-action 'self'/);
    assert.match(csp, /script-src 'sha256-/);
  });

  it("/connect.md tells an agent how to pack, and that only the human can upload", async () => {
    const md = (await new Browser(env.base).go("/connect.md")).text;
    assert.match(md, /## Import a local memory/);
    assert.match(md, /tar --format=ustar/);
    assert.match(md, /cannot upload/);
    assert.match(md, /REPLACE/);
  });
});

// ---- happy paths ---------------------------------------------------------------------

describe("import — round trip, add, replace", () => {
  it("memory written through MCP, downloaded as .tar, imports into ANOTHER account: recall finds it and session_start shows the state card", async () => {
    const env = await startEnv();
    try {
      const alice = await env.user(101);
      const tokA = await mcpOAuthToken(env.base, env.mock, { id: 101 }, "Alice agent");
      await tool(env.base, tokA, "remember", { content: "ZEBRAPELICAN-FACT: the deploy key rotates on Tuesdays" });
      await tool(env.base, tokA, "session_end", { summary: "Round trip session", insights: [], trajectory: "next: ship", state: { goal: "ROUNDTRIP-GOAL-XYZ", next: "ship the import" } });
      const dl = await alice.b.go("/connect/download", { method: "POST", body: { csrf: alice.csrf } });
      assert.equal(dl.status, 200);
      const res = await fetch(env.base + "/connect/download", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie: alice.b.cookieFor("/connect"), "sec-fetch-site": "same-origin", connection: "close" }, body: form({ csrf: alice.csrf }) });
      const archive = Buffer.from(await res.arrayBuffer());
      assert.ok(readTar(archive).some((e) => e.name.startsWith("agentrecall-gh-101/projects/")), "the export has the wrapper directory");

      const bob = await env.user(202);
      const tokB = await mcpOAuthToken(env.base, env.mock, { id: 202 }, "Bob agent");
      assert.ok(!/rotates on Tuesdays/.test(await tool(env.base, tokB, "recall", { query: "ZEBRAPELICAN deploy key" })), "bob starts empty");
      const r = await bob.b.upload({ csrf: bob.csrf, mode: "add" }, archive);
      assert.equal(r.status, 200, r.text);
      assert.match(r.text, /Memory imported/);
      assert.match(r.headers.get("content-security-policy"), /script-src 'sha256-/);
      assert.ok(/rotates on Tuesdays/.test(await tool(env.base, tokB, "recall", { query: "ZEBRAPELICAN deploy key" })), "recall finds the imported fact");
      const start = await tool(env.base, tokB, "session_start", { project: "auto" });
      assert.match(start, /ROUNDTRIP-GOAL-XYZ/, "the state card came along");
      assert.ok(stagingEmpty(env), "staging is gone");
      assert.ok(snapshot(env.tenants("gh-101")).length > 0, "alice still has hers");
    } finally { await env.close(); }
  });

  it("an archive made with the system tar and the pack command's selection imports; junk in the store never does", async (t) => {
    const probe = spawnSync("tar", ["--version"], { encoding: "utf8" });
    if (probe.status !== 0) return void t.skip("no tar on PATH");
    const env = await startEnv();
    try {
      const store = fs.mkdtempSync(path.join(root, "store-"));
      const w = (rel, content) => { fs.mkdirSync(path.dirname(path.join(store, rel)), { recursive: true }); fs.writeFileSync(path.join(store, rel), content); };
      w("projects/demo/journal/2026-02-02.md", "# from my pc\n");
      w("projects/demo/corrections/2026-02-02-x.json", JSON.stringify({ severity: "p0", rule: "r", active: true }));
      w("projects/demo/.lock-x", "lock");
      w("projects/demo/vectors.bin", "binary");
      w("awareness.md", "# aw\n");
      w("config.json", JSON.stringify({ supabase_key: "SECRET-KEY" }));
      w("telemetry/t.jsonl", "{}");
      fs.writeFileSync(path.join(store, "list.txt"), ["awareness.md", "projects/demo/journal/2026-02-02.md", "projects/demo/corrections/2026-02-02-x.json", "projects/demo/vectors.bin", "config.json", "telemetry/t.jsonl"].join("\n") + "\n");
      const made = spawnSync("tar", ["--format=ustar", "-cf", "out.tar", "-T", "list.txt"], { cwd: store, encoding: "utf8" });
      assert.equal(made.status, 0, made.stderr);
      const u = await env.user(5);
      const r = await u.b.upload({ csrf: u.csrf }, fs.readFileSync(path.join(store, "out.tar")));
      assert.equal(r.status, 200, r.text);
      const got = snapshot(env.tenants("gh-5"));
      assert.deepEqual(got, ["awareness.md", "projects/demo/corrections/2026-02-02-x.json", "projects/demo/journal/2026-02-02.md"]);
      assert.match(r.text, /<strong>1<\/strong> always-follow correction is now active/);
    } finally { await env.close(); }
  });

  it("add mode never overwrites an existing file; new files are added", async () => {
    const env = await startEnv();
    try {
      const u = await env.user(11);
      const dir = path.join(env.tenants("gh-11"), "projects", "main", "journal");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "2026-01-01.md"), "MINE-ORIGINAL");
      const r = await u.b.upload({ csrf: u.csrf, mode: "add" }, tarOf(GOOD));
      assert.equal(r.status, 200, r.text);
      assert.equal(fs.readFileSync(path.join(dir, "2026-01-01.md"), "utf8"), "MINE-ORIGINAL");
      assert.ok(fs.existsSync(path.join(env.tenants("gh-11"), "awareness.md")));
      assert.ok(fs.existsSync(path.join(env.tenants("gh-11"), "projects", "main", "corrections", "2026-01-01-never-force-push.json")));
      assert.match(r.text, /left as they were/);
    } finally { await env.close(); }
  });

  it("replace needs the typed word REPLACE, swaps the memory, and keeps the old data in trash", async () => {
    const clock = { t: Date.now() };
    const env = await startEnv({ clock });
    try {
      const u = await env.user(12);
      const old = path.join(env.tenants("gh-12"), "projects", "old");
      fs.mkdirSync(old, { recursive: true });
      fs.writeFileSync(path.join(old, "keep.md"), "OLD-MEMORY");
      const no = await u.b.upload({ csrf: u.csrf, mode: "replace", confirm: "replace please" }, tarOf(GOOD));
      assert.equal(no.status, 400);
      assert.ok(fs.existsSync(path.join(old, "keep.md")), "nothing changed without the confirmation");
      assert.ok(stagingEmpty(env));
      const ok = await u.b.upload({ csrf: u.csrf, mode: "replace", confirm: "REPLACE" }, tarOf(GOOD));
      assert.equal(ok.status, 200, ok.text);
      assert.deepEqual(snapshot(env.tenants("gh-12")), ["awareness.md", "projects/main/corrections/2026-01-01-never-force-push.json", "projects/main/journal/2026-01-01.md"]);
      const kept = fs.readdirSync(env.trash);
      assert.equal(kept.length, 1);
      assert.match(kept[0], /^gh-12-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/);
      assert.equal(fs.readFileSync(path.join(env.trash, kept[0], "projects", "old", "keep.md"), "utf8"), "OLD-MEMORY");
      assert.ok(stagingEmpty(env));

      // 7 days later any import sweeps the trash.
      clock.t += 8 * 86400000;
      const again = await env.user(13);
      const r = await again.b.upload({ csrf: again.csrf }, tarOf(GOOD));
      assert.equal(r.status, 200, r.text);
      assert.ok(await until(() => !fs.existsSync(env.trash) || fs.readdirSync(env.trash).length === 0), "trash older than 7 days is deleted");
    } finally { await env.close(); }
  });

  it("replace with an archive that holds no memory files changes nothing", async () => {
    const env = await startEnv();
    try {
      const u = await env.user(14);
      fs.mkdirSync(path.join(env.tenants("gh-14"), "projects", "keep"), { recursive: true });
      fs.writeFileSync(path.join(env.tenants("gh-14"), "projects", "keep", "a.md"), "KEEP");
      const r = await u.b.upload({ csrf: u.csrf, mode: "replace", confirm: "REPLACE" }, tarOf([{ name: "config.json", data: "{}" }]));
      assert.equal(r.status, 422);
      // The "Nothing to import" page shows its message in clean UTF-8 (a mis-encoded save once turned "…" into mojibake).
      assert.ok(r.text.includes("projects/&lt;name&gt;/\u2026 and the awareness, identity and insight files"), r.text.slice(0, 600));
      assert.ok(!r.text.includes("\u00e2"), "no mojibake on the 422 page");
      assert.equal(fs.readFileSync(path.join(env.tenants("gh-14"), "projects", "keep", "a.md"), "utf8"), "KEEP");
      assert.ok(!fs.existsSync(env.trash) || fs.readdirSync(env.trash).length === 0);
    } finally { await env.close(); }
  });

  it("an archive that would create thousands of folders (or free empty files) is refused: inodes are charged", async () => {
    const env = await startEnv();
    try {
      const u = await env.user(16);
      const many = Array.from({ length: 2100 }, (_, i) => ({ name: `projects/main/d${i}/x.md`, data: "" }));
      const r = await u.b.upload({ csrf: u.csrf }, tarOf(many));
      assert.equal(r.status, 413, r.text.slice(0, 200));
      assert.deepEqual(snapshot(env.tenants("gh-16")), []);
      assert.ok(stagingEmpty(env));
    } finally { await env.close(); }
  });

  it("only the most recent replaced memory is kept in trash per account", async () => {
    const env = await startEnv();
    try {
      const u = await env.user(17);
      for (const n of ["ONE", "TWO", "THREE"]) {
        fs.mkdirSync(path.join(env.tenants("gh-17"), "projects", "main"), { recursive: true });
        fs.writeFileSync(path.join(env.tenants("gh-17"), "projects", "main", "marker.md"), n);
        const r = await u.b.upload({ csrf: u.csrf, mode: "replace", confirm: "REPLACE" }, tarOf(GOOD));
        assert.equal(r.status, 200, r.text);
        await sleep(5);
      }
      const kept = fs.readdirSync(env.trash);
      assert.equal(kept.length, 1);
      assert.equal(fs.readFileSync(path.join(env.trash, kept[0], "projects", "main", "marker.md"), "utf8"), "THREE");
    } finally { await env.close(); }
  });

  it("the cached usage figure is dropped after an import (UsageTracker.invalidate)", async () => {
    const { UsageTracker } = await load("limits.js");
    let scans = 0;
    const ut = new UsageTracker({ quotaBytes: 1000, ttlMs: 60_000 });
    ut.scan = async () => ++scans * 100;
    assert.equal(await ut.usage("gh-1", "/x"), 100);
    assert.equal(await ut.usage("gh-1", "/x"), 100, "cached");
    ut.invalidate("gh-1");
    assert.equal(await ut.usage("gh-1", "/x"), 200, "re-scanned after invalidate");
    assert.ok(readSrc("serve.ts").includes("onTenantChanged: (u) => usage?.invalidate(u)"), "serve.ts wires the import to the tracker");
  });
});

// ---- who may import ---------------------------------------------------------------------

describe("import — who may import", () => {
  let env, alice, bob, aroAlice;
  before(async () => {
    env = await startEnv();
    alice = await env.user(21);
    bob = await env.user(22);
    aroAlice = await mcpOAuthToken(env.base, env.mock, { id: 21 }, "Alice agent");
  });
  after(async () => { await env.close(); });

  it("an agent token (ar_ / aro_) gets 403, even beside a valid session and a valid csrf; nothing is staged or written", async () => {
    const before = snapshot(env.dataDir);
    for (const auth of [`Bearer ${aroAlice}`, "Bearer ar_nope"]) {
      const r = await alice.b.upload({ csrf: alice.csrf }, tarOf(GOOD), { headers: { authorization: auth } });
      assert.equal(r.status, 403);
      assert.match(r.text, /does not accept API tokens/);
      const bare = await new Browser(env.base).upload({ csrf: "x" }, tarOf(GOOD), { headers: { authorization: auth } });
      assert.equal(bare.status, 403);
    }
    assert.deepEqual(snapshot(env.dataDir).filter((f) => !before.includes(f) && !f.startsWith("_server/activity")), []);
    assert.ok(!fs.existsSync(env.staging));
  });

  it("missing, wrong, foreign or cross-site CSRF is refused before any byte is staged; no session is 401", async () => {
    const big = tarOf([{ name: "projects/main/a.md", data: "z".repeat(200_000) }]);
    const cases = [
      ["no csrf", { mode: "add" }, {}, 403],
      ["wrong csrf", { csrf: "wrong", mode: "add" }, {}, 403],
      ["another session's csrf", { csrf: bob.csrf, mode: "add" }, {}, 403],
      ["csrf after the file", null, {}, 403],
      ["cross-site", { csrf: alice.csrf }, { site: "cross-site" }, 403],
      ["same-site sibling", { csrf: alice.csrf }, { site: "same-site" }, 403],
      ["foreign Origin", { csrf: alice.csrf }, { site: undefined, headers: { origin: "https://evil.example" } }, 403],
      ["no session", { csrf: alice.csrf }, { cookie: "" }, 401],
    ];
    for (const [label, fields, opts, status] of cases) {
      let r;
      if (fields === null) {
        // The file first, the token after it: the file must never be taken.
        const b = "----late";
        const body = Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="archive"; filename="m.tar"\r\n\r\n`), big, Buffer.from(`\r\n--${b}\r\nContent-Disposition: form-data; name="csrf"\r\n\r\n${alice.csrf}\r\n--${b}--\r\n`)]);
        r = await alice.b.go("/connect/import", { method: "POST", rawBody: body, headers: { "content-type": `multipart/form-data; boundary=${b}` } });
      } else {
        r = await alice.b.upload(fields, big, opts);
      }
      assert.equal(r.status, status, `${label}: ${r.text.slice(0, 200)}`);
      assert.ok(!fs.existsSync(env.staging), `${label}: staging was never even created`);
      assert.ok(noMemory(env.tenants("gh-21")), `${label}: nothing in the tenant`);
    }
  });

  it("user A's import never touches user B, even when the archive is full of B's name", async () => {
    fs.mkdirSync(path.join(env.tenants("gh-22"), "projects", "main"), { recursive: true });
    fs.writeFileSync(path.join(env.tenants("gh-22"), "projects", "main", "b.md"), "BOB-ONLY");
    const bBefore = snapshot(env.tenants("gh-22"));
    const r = await alice.b.upload({ csrf: alice.csrf, mode: "replace", confirm: "REPLACE" }, tarOf([
      ...GOOD.map((e) => ({ ...e, name: "agentrecall-gh-22/" + e.name })),
      { name: "../gh-22/projects/main/b.md", data: "OVERWRITTEN" },
      { name: "agentrecall-gh-22/../../tenants/gh-22/projects/main/b.md", data: "OVERWRITTEN" },
    ]));
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(snapshot(env.tenants("gh-22")), bBefore);
    assert.equal(fs.readFileSync(path.join(env.tenants("gh-22"), "projects", "main", "b.md"), "utf8"), "BOB-ONLY");
    assert.ok(fs.existsSync(path.join(env.tenants("gh-21"), "awareness.md")), "A got her own import");
  });
});

// ---- hostile archives ------------------------------------------------------------------------

describe("import — hostile archives", () => {
  const outsideDirs = [];
  const check = async ({ label, entries, tarOpts, limits, quotaBytes, hooks, expect }) => {
    const env = await startEnv({ limits, quotaBytes, hooks: typeof hooks === "function" ? hooks(root) : hooks });
    try {
      const u = await env.user(31);
      const sentinel = path.join(root, `sentinel-${randomBytes(4).toString("hex")}`);
      fs.mkdirSync(sentinel);
      outsideDirs.push(sentinel);
      const before = snapshot(root).filter((f) => !f.startsWith("data-"));
      const r = await u.b.upload({ csrf: u.csrf, mode: "add" }, entries instanceof Buffer ? entries : tarOf(entries, tarOpts));
      await expect(r, env, u);
      assert.ok(stagingEmpty(env), `${label}: staging removed`);
      assert.deepEqual(snapshot(root).filter((f) => !f.startsWith("data-")), before, `${label}: nothing written outside the data directory`);
      const written = snapshot(env.dataDir).filter((f) => !f.startsWith("_server/"));
      assert.ok(written.every((f) => f.startsWith("tenants/gh-31/")), `${label}: only the signer's tenant was written: ${written}`);
      assert.deepEqual(fs.readdirSync(sentinel), [], `${label}: the outside directory is empty`);
      return { r, env, files: snapshot(env.tenants("gh-31")) };
    } finally { await env.close(); }
  };

  const importedOnly = (names) => async (r, env) => {
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(snapshot(env.tenants("gh-31")), names);
  };
  const good1 = { name: "projects/main/journal/ok.md", data: "ok" };

  const skipCases = {
    "../ traversal": [{ name: "../evil.md", data: "x" }, { name: "projects/../../evil.md", data: "x" }, { name: "projects/main/../../../evil.md", data: "x" }],
    "absolute paths": [{ name: "/etc/evil.md", data: "x" }, { name: "/projects/main/evil.md", data: "x" }],
    "drive letters": [{ name: "C:/evil.md", data: "x" }, { name: "c:projects/main/evil.md", data: "x" }],
    "backslashes": [{ name: "projects\\main\\evil.md", data: "x" }, { name: "..\\evil.md", data: "x" }],
    "symlink entries": [{ name: "projects/main/link.md", type: "2", linkname: "/etc/passwd" }, { name: "projects/main/link2.md", type: "2", linkname: "../../x" }],
    "hardlink entries": [{ name: "projects/main/hard.md", type: "1", linkname: "projects/main/journal/ok.md" }],
    "device and fifo entries": [{ name: "projects/main/dev.md", type: "3" }, { name: "projects/main/fifo.md", type: "6" }],
    "config.json at the root": [{ name: "config.json", data: JSON.stringify({ supabase_key: "k" }) }],
    "a bad project slug": [{ name: "projects/Bad Slug/a.md", data: "x" }, { name: "projects/UP/a.md", data: "x" }, { name: "projects/-x/a.md", data: "x" }],
    "disallowed extensions": [{ name: "projects/main/run.sh", data: "x" }, { name: "projects/main/a.bin", data: "x" }, { name: "projects/main/noext", data: "x" }, { name: "projects/main/.hidden.md", data: "x" }],
    "not-memory roots": [{ name: "telemetry/x.json", data: "x" }, { name: "tmp/x.md", data: "x" }, { name: "working-memory/x.md", data: "x" }, { name: "_unclaimed/s/x.md", data: "x" }, { name: "hook-health.json", data: "x" }, { name: "sync-errors.log", data: "x" }, { name: ".lock-1", data: "x" }, { name: "recent-sessions.jsonl", data: "x" }],
    "duplicate entries": [{ name: "projects/main/dup.md", data: "FIRST" }, { name: "projects/main/dup.md", data: "SECOND" }],
    "case-fold collisions": [{ name: "projects/main/Case.md", data: "FIRST" }, { name: "projects/main/case.md", data: "SECOND" }],
    "Windows-reserved names": [{ name: "projects/main/CON.md", data: "x" }, { name: "projects/main/aux", data: "x" }, { name: "projects/main/trail.md.", data: "x" }],
  };
  for (const [label, evil] of Object.entries(skipCases)) {
    it(`${label}: skipped and counted, the good entry still imports`, async () => {
      const expected = ["projects/main/journal/ok.md"];
      if (label === "duplicate entries") expected.unshift("projects/main/dup.md");
      if (label === "case-fold collisions") expected.unshift("projects/main/Case.md");
      expected.sort();
      const { r } = await check({ label, entries: [good1, ...evil], expect: importedOnly(expected) });
      assert.match(r.text, /left out/);
    });
  }

  it("a file over the size cap is refused and skipped", async () => {
    await check({ label: "oversize", entries: [good1, { name: "projects/main/huge.md", data: "x".repeat(5000) }], limits: { maxFileBytes: 1000 }, expect: async (r, env) => {
      assert.equal(r.status, 200, r.text);
      assert.match(r.text, /too large/);
      assert.deepEqual(snapshot(env.tenants("gh-31")), ["projects/main/journal/ok.md"]);
    } });
  });

  it("a declared size larger than the data (cut-off archive) imports nothing", async () => {
    await check({ label: "truncated", entries: [good1, { name: "projects/main/cut.md", declared: 5000, data: "y".repeat(100) }], expect: async (r, env) => {
      assert.equal(r.status, 400, r.text);
      assert.deepEqual(snapshot(env.tenants("gh-31")), [], "nothing, not even the good file before it");
    } });
    await check({ label: "no end marker", entries: [good1], tarOpts: { end: false }, expect: async (r, env) => {
      assert.equal(r.status, 400, r.text);
      assert.deepEqual(snapshot(env.tenants("gh-31")), []);
    } });
  });

  it("too many entries aborts the import", async () => {
    await check({ label: "entries", entries: Array.from({ length: 9 }, (_, i) => ({ name: `projects/main/n${i}.md`, data: "x" })), limits: { maxEntries: 5 }, expect: async (r, env) => {
      assert.equal(r.status, 400, r.text);
      assert.match(r.text, /too many entries/);
      assert.deepEqual(snapshot(env.tenants("gh-31")), []);
    } });
  });

  it("an archive over the quota aborts while streaming, nothing is imported", async () => {
    await check({ label: "quota", entries: [good1, { name: "projects/main/a.md", data: "x".repeat(30_000) }, { name: "projects/main/b.md", data: "x".repeat(30_000) }], quotaBytes: 40_000, expect: async (r, env) => {
      assert.equal(r.status, 413, r.text);
      assert.deepEqual(snapshot(env.tenants("gh-31")), []);
    } });
  });

  it("pax and GNU extension headers, v7/GNU magic, and a bad checksum abort the import", async () => {
    for (const [label, bad] of [
      ["pax x", { name: "pax", type: "x", data: "" }],
      ["pax g", { name: "pax", type: "g", data: "" }],
      ["GNU long name", { name: "././@LongLink", type: "L", data: "" }],
      ["GNU magic", { name: "projects/main/a.md", data: "x", magic: "ustar  \0" }],
    ]) {
      await check({ label, entries: [good1, bad], expect: async (r, env) => {
        assert.equal(r.status, 400, `${label}: ${r.text}`);
        assert.deepEqual(snapshot(env.tenants("gh-31")), [], label);
      } });
    }
    const corrupt = tarOf([good1]);
    corrupt[10] ^= 0xff;
    await check({ label: "checksum", entries: corrupt, expect: async (r) => assert.equal(r.status, 400, r.text) });
    await check({ label: "garbage", entries: Buffer.from("this is not a tar archive at all".repeat(40)), expect: async (r) => assert.equal(r.status, 400, r.text) });
  });

  it("a parent directory swapped for a link mid-import writes nothing outside", async (t) => {
    const outside = path.join(root, "swap-outside");
    fs.mkdirSync(outside, { recursive: true });
    for (const point of ["beforeFile", "beforeOpen"]) {
      let swapped = false;
      const hooks = () => ({
        [point]: async (abs) => {
          if (swapped || !abs.endsWith("swap.md")) return;
          swapped = true;
          const parent = path.dirname(abs);
          fs.rmSync(parent, { recursive: true, force: true });
          try { fs.symlinkSync(outside, parent, "junction"); } catch { t.diagnostic("links not permitted here"); }
        },
      });
      await check({ label: `swap at ${point}`, entries: [good1, { name: "projects/main/swapdir/swap.md", data: "ESCAPED" }], hooks, expect: async (r, env) => {
        assert.equal(r.status, 400, `${point}: ${r.text}`);
        assert.deepEqual(snapshot(env.tenants("gh-31")), [], "the whole import was abandoned");
      } });
      assert.deepEqual(fs.readdirSync(outside), [], `${point}: nothing landed in the link's target`);
    }
  });

  it("a tenant directory swapped for a link while adding is never followed", async (t) => {
    const outside = path.join(root, "commit-outside");
    fs.mkdirSync(outside, { recursive: true });
    let swapped = false;
    const hooks = () => ({
      beforeCommitFile: async (dest) => {
        if (swapped || !dest.endsWith("late.md")) return;
        swapped = true;
        const parent = path.dirname(dest);
        fs.rmSync(parent, { recursive: true, force: true });
        try { fs.symlinkSync(outside, parent, "junction"); } catch { t.diagnostic("links not permitted here"); }
      },
    });
    await check({ label: "commit swap", entries: [{ name: "projects/main/late/late.md", data: "ESCAPED" }], hooks, expect: async (r) => { assert.equal(r.status, 400, r.text); } });
    assert.deepEqual(fs.readdirSync(outside), [], "nothing landed in the link's target");
  });
});

// ---- disconnects, locks, rate ---------------------------------------------------------------------

describe("import — disconnects, one at a time, rate limit", () => {
  /** Starts an upload and sends only its beginning; returns controls. */
  function slowUpload(env, u, firstBytes, extraHeaders = {}) {
    const b = "----slow" + randomBytes(4).toString("hex");
    const url = new URL("/connect/import", env.base);
    const req = http.request({ host: url.hostname, port: url.port, path: url.pathname, method: "POST", headers: {
      "content-type": `multipart/form-data; boundary=${b}`, cookie: u.b.cookieFor("/connect"), "sec-fetch-site": "same-origin", "transfer-encoding": "chunked", connection: "close", ...extraHeaders,
    } });
    req.on("error", () => undefined);
    const resp = new Promise((resolve) => req.on("response", (res) => { const c = []; res.on("data", (d) => c.push(d)); res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(c).toString() })); }));
    req.write(`--${b}\r\nContent-Disposition: form-data; name="csrf"\r\n\r\n${u.csrf}\r\n--${b}\r\nContent-Disposition: form-data; name="mode"\r\n\r\nadd\r\n--${b}\r\nContent-Disposition: form-data; name="confirm"\r\n\r\n\r\n--${b}\r\nContent-Disposition: form-data; name="rules_seen"\r\n\r\n1\r\n--${b}\r\nContent-Disposition: form-data; name="archive"; filename="m.tar"\r\n\r\n`);
    req.write(firstBytes);
    return { req, resp, finish(rest) { req.write(rest); req.end(`\r\n--${b}--\r\n`); } };
  }

  it("a client that disconnects mid-upload leaves no staging directory and frees the per-user lock", async () => {
    const env = await startEnv();
    try {
      const u = await env.user(41);
      const full = tarOf(GOOD);
      const s = slowUpload(env, u, full.subarray(0, 700));
      assert.ok(await until(() => fs.existsSync(env.staging) && fs.readdirSync(env.staging).length === 1), "staging exists while the upload is open");
      s.req.destroy();
      assert.ok(await until(() => stagingEmpty(env)), "staging removed after the disconnect");
      assert.ok(env.logs.some((l) => l.includes("import aborted uid=gh-41")), "logged as aborted");
      const r = await u.b.upload({ csrf: u.csrf }, full);
      assert.equal(r.status, 200, "the lock was released: " + r.text);
      assert.deepEqual(snapshot(env.tenants("gh-41")).length > 0, true);
    } finally { await env.close(); }
  });

  it("a second concurrent import is refused while the first runs; the first still completes", async () => {
    const env = await startEnv();
    try {
      const u = await env.user(42);
      const full = tarOf(GOOD);
      const s = slowUpload(env, u, full.subarray(0, 700));
      assert.ok(await until(() => fs.existsSync(env.staging) && fs.readdirSync(env.staging).length === 1));
      const second = await u.b.upload({ csrf: u.csrf }, full);
      assert.equal(second.status, 409, second.text);
      s.finish(full.subarray(700));
      const first = await s.resp;
      assert.equal(first.status, 200, first.text);
      assert.match(first.text, /Memory imported/);
    } finally { await env.close(); }
  });

  it("an upload that stalls is dropped after the idle timeout and its staging removed", async () => {
    const env = await startEnv({ limits: { idleMs: 300 } });
    try {
      const u = await env.user(43);
      const s = slowUpload(env, u, tarOf(GOOD).subarray(0, 600));
      assert.ok(await until(() => fs.existsSync(env.staging)));
      assert.ok(await until(() => stagingEmpty(env), 3000), "idle timeout cleans up");
      s.req.destroy();
      const r = await u.b.upload({ csrf: u.csrf }, tarOf(GOOD));
      assert.equal(r.status, 200, r.text);
    } finally { await env.close(); }
  });

  it("only a few imports per hour per user", async () => {
    const env = await startEnv({ perHour: 2 });
    try {
      const u = await env.user(44);
      assert.equal((await u.b.upload({ csrf: u.csrf }, tarOf(GOOD))).status, 200);
      assert.equal((await u.b.upload({ csrf: u.csrf }, tarOf(GOOD))).status, 200);
      assert.equal((await u.b.upload({ csrf: u.csrf }, tarOf(GOOD))).status, 429);
      const other = await env.user(45);
      assert.equal((await other.b.upload({ csrf: other.csrf }, tarOf(GOOD))).status, 200, "another user is not limited");
    } finally { await env.close(); }
  });
});

// ---- rules, slots, recovery, digests ---------------------------------------------------------

const RULE_ARCHIVE = () => tarOf([
  { name: "projects/main/journal/ok.md", data: "ok" },
  { name: "projects/main/corrections/2026-01-01-r.json", data: JSON.stringify({ severity: "p0", rule: "r", active: true }) },
  { name: "projects/main/corrections/_pending/x.json", data: "{}" },
  { name: "projects/main/palace/behavior-policies.json", data: "{}" },
  { name: "projects/main/personal/blind-spots.json", data: "{}" },
  { name: "identity-card.md", data: "# me" },
  { name: "projects/main/digest/index.json", data: "{}" },
  { name: "projects/main/digest/digest-1-abcdef12.md", data: "x" },
]);
const RULE_FILES = ["identity-card.md", "projects/main/corrections/2026-01-01-r.json", "projects/main/corrections/_pending/x.json", "projects/main/palace/behavior-policies.json", "projects/main/personal/blind-spots.json"];

describe("import — rules are opt-in, digests never", () => {
  it("isRuleFile and classifyPath: the instruction-bearing files are marked, digests are refused", async () => {
    const { classifyPath, isRuleFile } = await load("tar-import.js");
    for (const p of RULE_FILES) assert.equal(classifyPath(p, false, undefined).rule, true, p);
    assert.equal(classifyPath("projects/main/journal/a.md", false, undefined).rule, false);
    assert.equal(classifyPath("projects/main/palace/rooms/x/a.md", false, undefined).rule, false);
    assert.equal(isRuleFile(["projects", "main", "palace", "x", "behavior-policies.json"]), false);
    for (const p of ["projects/main/digest/index.json", "projects/main/digest/digest-1-abcdef12.md", "projects/main/digest/a/b.md"]) assert.equal(classifyPath(p, false, undefined).ok, false, p);
  });

  it("with the box off, every rule file is skipped and counted; digests are refused; the rest imports", async () => {
    const env = await startEnv();
    try {
      const u = await env.user(61);
      const r = await u.b.upload({ csrf: u.csrf, rules: undefined }, RULE_ARCHIVE());
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(snapshot(env.tenants("gh-61")), ["projects/main/journal/ok.md"]);
      assert.match(r.text, /<strong>5<\/strong> always-follow rules were not imported\. Import again with the box ticked to include them\./);
      assert.match(r.text, /<strong>0<\/strong> always-follow corrections are now active/);
    } finally { await env.close(); }
  });

  it("with the box ticked, the rule files come in and the active count is shown; digests are still refused", async () => {
    const env = await startEnv();
    try {
      const u = await env.user(62);
      const r = await u.b.upload({ csrf: u.csrf, rules: "1" }, RULE_ARCHIVE());
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(snapshot(env.tenants("gh-62")), ["projects/main/journal/ok.md", ...RULE_FILES].sort());
      assert.match(r.text, /<strong>1<\/strong> always-follow correction is now active/);
      assert.ok(!/were not imported/.test(r.text));
    } finally { await env.close(); }
  });

  // v3.6: user-scope rules (user/habits.json, user/corrections/**) are an exact allowlist and always rule files.
  // Wave 2B-2: single-level .json/.jsonl/.md files in user/corrections/ and user/corrections/_pending/ (core's ledgers).
  const USER_FILES = ["user/corrections/2026-01-01-u.json", "user/corrections/_pending/p.json", "user/habits.json"];
  const USER_ARCHIVE = () => tarOf([
    { name: "user", type: "5" },
    { name: "user/corrections", type: "5" },
    { name: "user/corrections/_pending", type: "5" },
    { name: "projects/main/journal/ok.md", data: "ok" },
    { name: "user/habits.json", data: "{}" },
    { name: "user/corrections/2026-01-01-u.json", data: JSON.stringify({ severity: "p0", rule: "user-wide rule", active: true }) },
    { name: "user/corrections/_pending/p.json", data: "{}" },
    { name: "user/corrections/deep/x.json", data: "{}" },
    { name: "user/notes.md", data: "x" },
    { name: "user/corrections/a.md", data: "x" },
    { name: "user/../escape.json", data: "x" },
  ]);

  it("classifyPath: only the exact user/ paths pass, all as rule files; traversal, extra depth and wrong extensions do not", async () => {
    const { classifyPath, isRuleFile } = await load("tar-import.js");
    const why = (p, dir = false) => { const r = classifyPath(p, dir, undefined); return r.ok ? "ok" : r.why; };
    for (const p of USER_FILES) {
      const v = classifyPath(p, false, undefined);
      assert.equal(v.ok, true, p);
      assert.equal(v.rule, true, `${p} is a rule file`);
    }
    assert.equal(classifyPath("agentrecall-gh-1/user/habits.json", false, undefined).rule, true, "wrapped too");
    for (const d of ["user", "user/", "user/corrections", "user/corrections/_pending/"]) assert.equal(why(d, true), "ok", d);
    for (const d of ["user/other", "user/corrections/deep", "user/corrections/_pending/deeper", "user/habits.json"]) assert.equal(why(d, true), "type", `dir ${d}`);
    // The files core writes next to the records (Wave 2B-2): ledgers and the index, directly in either directory.
    for (const p of [
      "user/corrections/_index.md", "user/corrections/_outcomes.jsonl", "user/corrections/_rejected.jsonl",
      "user/corrections/_pending/_rejected.jsonl", "user/corrections/_pending/_resolved.jsonl",
      "user/corrections/a.md", "user/corrections/a.jsonl", "user/corrections/_pending/a.md", "user/corrections/_pending/a.jsonl",
      "agentrecall-gh-1/user/corrections/_outcomes.jsonl", "agentrecall-gh-1/user/corrections/_pending/_resolved.jsonl",
    ]) {
      const v = classifyPath(p, false, undefined);
      assert.equal(v.ok, true, p);
      assert.equal(v.rule, true, `${p} is a rule file`);
    }
    for (const p of [
      "user", "user/other.json", "user/habits.md", "user/habits.JSON", "user/habits.json.bak", "user/corrections",
      "user/corrections/a.JSON", "user/corrections/noext",
      "user/corrections/deep/a.json", "user/corrections/_pending/deep/a.json", "user/corrections/_pending/a.txt",
      "user/x/corrections/a.json", "user/.hidden.json", "user/corrections/.a.json", "user/habits/x.json",
      // still refused after Wave 2B-2: other extensions, upper/mixed case, names directly in user/, deeper paths, dotfiles, temp files
      "user/corrections/a.txt", "user/corrections/a.MD", "user/corrections/a.Md", "user/corrections/a.JSONL", "user/corrections/a.Jsonl",
      "user/corrections/_pending/a.JSONL", "user/corrections/_pending/a.MD", "user/corrections/a.jsonl.bak", "user/corrections/a.mdx",
      "user/corrections/a.json.tmp.123.456", "user/corrections/_index.md.tmp-ab12cd34", "user/corrections/.jsonl", "user/corrections/.md",
      "user/habits.jsonl", "user/notes.md", "user/_outcomes.jsonl", "user/x.jsonl",
      "user/corrections/deep/a.jsonl", "user/corrections/deep/a.md", "user/corrections/_pending/deep/a.jsonl", "user/corrections/_pending/deep/a.md",
      "user/corrections/_pending/_pending/a.jsonl", "user/x/corrections/_outcomes.jsonl", "user/corrections/_archive/a.md",
      "user/corrections/.a.jsonl", "user/corrections/.a.md", "user/corrections/_pending/.x.md", "user/corrections/.git/a.md",
    ]) assert.equal(why(p), "type", p);
    for (const p of [
      "user/../x.json", "user/corrections/../../x.json", "user/./habits.json", "user\\habits.json", "/user/habits.json", "user//habits.json", "user/corrections/a:b.json",
      "user/corrections/../_outcomes.jsonl", "user/corrections/_pending/../../x.jsonl", "user/corrections/./a.md", "user\\corrections\\a.jsonl",
      "/user/corrections/a.md", "user/corrections//a.jsonl", "user/corrections/a\u0001.jsonl", "user/corrections/a\u007f.md",
      "user/corrections/CON.jsonl", "user/corrections/nul.md", "user/corrections/_pending/aux.md", "user/corrections/a.jsonl.", "user/corrections/a.md ",
      "user/corrections/a|b.jsonl", "user/corrections/a?.md", `user/corrections/${"a".repeat(256)}.jsonl`, "user/corrections/a.md/",
    ]) {
      assert.equal(why(p), "path", JSON.stringify(p));
    }
    assert.equal(classifyPath("agentrecall-a/user/corrections/_outcomes.jsonl", false, "agentrecall-b").ok, false, "a second wrapper is refused");
    assert.equal(classifyPath("user/corrections/_outcomes.jsonl", false, "agentrecall-b").ok, false, "unwrapped entry in a wrapped archive");
    assert.equal(isRuleFile(["user", "anything"]), true);
    assert.equal(isRuleFile(["user"]), true);
  });

  it("user/ rules: box off → skipped and counted; box ticked → imported and counted as always-follow", async () => {
    const env = await startEnv();
    try {
      const off = await env.user(64);
      const r1 = await off.b.upload({ csrf: off.csrf, rules: undefined }, USER_ARCHIVE());
      assert.equal(r1.status, 200, r1.text);
      assert.deepEqual(snapshot(env.tenants("gh-64")), ["projects/main/journal/ok.md"]);
      // Wave 2B-2: user/corrections/a.md is now a user-scope rule file (single level, .md), so 4 rule files, not 3.
      assert.match(r1.text, /<strong>4<\/strong> always-follow rules were not imported/);
      assert.match(r1.text, /<strong>0<\/strong> always-follow corrections are now active/);
      assert.match(r1.text, /left out/, "the extra-depth / wrong-place user/ entries are refused and counted");

      const on = await env.user(65);
      const r2 = await on.b.upload({ csrf: on.csrf, rules: "1" }, USER_ARCHIVE());
      assert.equal(r2.status, 200, r2.text);
      assert.deepEqual(snapshot(env.tenants("gh-65")), ["projects/main/journal/ok.md", ...USER_FILES, "user/corrections/a.md"].sort());
      assert.match(r2.text, /<strong>1<\/strong> always-follow correction is now active/, "the user-scope p0 counts");
      assert.ok(!/were not imported/.test(r2.text));
      assert.ok(!fs.existsSync(path.join(env.tenants("gh-65"), "escape.json")) && !fs.existsSync(path.join(env.dataDir, "tenants", "escape.json")));
    } finally { await env.close(); }
  });

  it("countAlwaysFollow counts active p0 files in user/corrections, not _-prefixed, not inactive, not p1", async () => {
    const { countAlwaysFollow } = await load("import-memory.js");
    const t = fs.mkdtempSync(path.join(root, "count-"));
    const put = (rel, rec) => { fs.mkdirSync(path.dirname(path.join(t, rel)), { recursive: true }); fs.writeFileSync(path.join(t, rel), JSON.stringify(rec)); };
    assert.equal(await countAlwaysFollow(t), 0, "nothing at all");
    put("user/corrections/a.json", { severity: "p0", active: true });
    assert.equal(await countAlwaysFollow(t), 1, "user/ only, no projects/ directory");
    put("user/corrections/b.json", { severity: "p0" });
    put("user/corrections/c.json", { severity: "p0", active: false });
    put("user/corrections/d.json", { severity: "p1", active: true });
    put("user/corrections/_e.json", { severity: "p0", active: true });
    put("user/corrections/_pending/f.json", { severity: "p0", active: true });
    put("projects/main/corrections/g.json", { severity: "p0", active: true });
    assert.equal(await countAlwaysFollow(t), 3);
  });

  it("the download includes the user/ paths (export walks the whole tenant)", async () => {
    const env = await startEnv();
    try {
      const u = await env.user(66);
      const t = env.tenants("gh-66");
      for (const [rel, data] of [["user/habits.json", "{}"], ["user/corrections/2026-01-01-u.json", JSON.stringify({ severity: "p0", rule: "r", active: true })], ["user/corrections/_pending/p.json", "{}"]]) {
        fs.mkdirSync(path.dirname(path.join(t, rel)), { recursive: true });
        fs.writeFileSync(path.join(t, rel), data);
      }
      const res = await fetch(env.base + "/connect/download", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie: u.b.cookieFor("/connect"), "sec-fetch-site": "same-origin", connection: "close" }, body: form({ csrf: u.csrf }) });
      assert.equal(res.status, 200);
      const names = readTar(Buffer.from(await res.arrayBuffer())).filter((e) => e.type === "0").map((e) => e.name);
      for (const rel of USER_FILES) assert.ok(names.includes(`agentrecall-gh-66/${rel}`), `${rel} in ${names.join(",")}`);
    } finally { await env.close(); }
  });

  it("mode, confirm and rules_seen must all arrive before the file: a missing one is a 400, nothing staged", async () => {
    const env = await startEnv();
    try {
      const u = await env.user(63);
      for (const missing of ["mode", "confirm", "rules_seen"]) {
        const r = await u.b.upload({ csrf: u.csrf, [missing]: undefined }, tarOf(GOOD));
        assert.equal(r.status, 400, missing);
        assert.ok(!fs.existsSync(env.staging) && noMemory(env.tenants("gh-63")), missing);
      }
      assert.equal((await u.b.upload({ csrf: u.csrf, rules: "yes" }, tarOf(GOOD))).status, 400, "a bad rules value");
      assert.equal((await u.b.upload({ csrf: u.csrf, mode: "merge" }, tarOf(GOOD))).status, 400, "a bad mode");
    } finally { await env.close(); }
  });
});

// ---- user scope: "Download my memory" → "Import memory" is a faithful round trip (Wave 2B-2) ----------------

describe("import — the user scope round-trips through download and import", () => {
  // A user-scope rule is made through the REAL flow (check scope 'user' → owner approves on /review → session_start),
  // so A's user/ holds exactly what core writes there: the record, _index.md, _outcomes.jsonl and the _pending ledgers.
  const RULE = "Never push to the release branch on a Friday without asking the owner.";
  const REJECTED = "Never delete the staging bucket without asking the owner.";
  const WAITING = "Never rename the main repository without asking the owner.";
  const D_RULE = "Never merge a dependency bump without asking the owner.";
  const WRAP = "agentrecall-gh-301/";
  let env, archive, aUser, userEntries, classifyPath;

  const userDirOf = (uid) => path.join(env.tenants(uid), "user");
  /** Every regular file under a tenant's user/, as { "user/<rel>": Buffer }. */
  const userFiles = (uid) => Object.fromEntries(snapshot(userDirOf(uid)).map((rel) => [`user/${rel}`, fs.readFileSync(path.join(userDirOf(uid), ...rel.split("/")))]));
  const pendingRows = (uid) => {
    const dir = path.join(userDirOf(uid), "corrections", "_pending");
    return !fs.existsSync(dir) ? [] : fs.readdirSync(dir).filter((f) => f.endsWith(".json") && !f.startsWith("_")).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
  };
  const proposeUser = (token, rule) => tool(env.base, token, "check", {
    goal: "record what the owner said", project: "alpha",
    human_correction: { rule, why: "The owner said so in chat on the last deploy.", applies_when: ["git", "deploy"], scope: "user" },
  });
  /** The owner decides a user-scope row on /review (the same browser session as /connect). */
  async function decide(u, action, id) {
    const page = await u.b.go("/review");
    assert.equal(page.status, 200, page.text.slice(0, 300));
    const r = await u.b.post(`/review/${action}`, { id, scope: "user", csrf: csrfOf(page.text) });
    assert.equal(r.status, 303, r.text.slice(0, 300));
    assert.equal(r.location, "/review");
  }
  const importLine = (uid) => env.logs.filter((l) => l.startsWith(`[connect] import uid=${uid} `)).at(-1);
  const refusedIn = (line) => Number(/ refused=(\d+) /.exec(line)?.[1]);
  /** What the import must decide for each archive entry, judged by the same classifyPath. */
  const verdicts = () => readTar(archive).map((e) => ({ ...e, v: classifyPath(e.name, e.type === "5", undefined) }));

  before(async () => {
    ({ classifyPath } = await load("tar-import.js"));
    env = await startEnv();
    const a = await env.user(301);
    const tok = await mcpOAuthToken(env.base, env.mock, { id: 301 }, "A agent");
    for (const rule of [RULE, REJECTED, WAITING]) assert.match(await proposeUser(tok, rule), /"status":\s*"staged"/);
    const idOf = (rule) => pendingRows("gh-301").find((r) => r.context.startsWith(rule))?.id;
    await decide(a, "approve", idOf(RULE));
    await decide(a, "reject", idOf(REJECTED));
    const start = await tool(env.base, tok, "session_start", { project: "alpha" });
    assert.ok(start.includes(`(all projects) ${RULE}`), `A's own session_start renders it:\n${start}`);
    // session_start queues its "retrieved" outcome; the next write tool call applies it (deferred bookkeeping).
    await tool(env.base, tok, "remember", { content: "a note so the queued bookkeeping is applied", project: "alpha" });
    assert.ok(await until(() => fs.existsSync(path.join(userDirOf("gh-301"), "corrections", "_outcomes.jsonl"))), "the outcome row was written");

    // What core wrote under A's user/: one active record, its index, the outcome ledger, the waiting row and both _pending ledgers.
    const names = snapshot(userDirOf("gh-301"));
    const records = names.filter((n) => /^corrections\/[^_/][^/]*\.json$/.test(n));
    const rows = names.filter((n) => /^corrections\/_pending\/[^_/][^/]*\.json$/.test(n));
    assert.equal(records.length, 1, names.join(","));
    assert.equal(rows.length, 1, names.join(","));
    assert.deepEqual(names, [...records, "corrections/_index.md", "corrections/_outcomes.jsonl", ...rows, "corrections/_pending/_rejected.jsonl", "corrections/_pending/_resolved.jsonl"].sort());
    const rec = JSON.parse(fs.readFileSync(path.join(userDirOf("gh-301"), ...records[0].split("/")), "utf8"));
    assert.equal(rec.scope, "user");
    assert.equal(rec.severity, "p0");
    assert.ok(rec.context.startsWith(RULE));

    const res = await fetch(env.base + "/connect/download", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie: a.b.cookieFor("/connect"), "sec-fetch-site": "same-origin", connection: "close" }, body: form({ csrf: a.csrf }) });
    assert.equal(res.status, 200);
    archive = Buffer.from(await res.arrayBuffer());
    aUser = userFiles("gh-301");
    userEntries = readTar(archive).filter((e) => e.type === "0" && e.name.startsWith(`${WRAP}user/`));
    assert.deepEqual(userEntries.map((e) => e.name.slice(WRAP.length)).sort(), Object.keys(aUser).sort(), "the download has every file of A's user/");
    for (const e of userEntries) assert.ok(aUser[e.name.slice(WRAP.length)].equals(e.data), `${e.name}: the download is byte-identical`);
  });
  after(async () => { await env?.close(); });

  it("every user/ entry of the download is admitted, as a rule file; no user/ entry would be refused", () => {
    for (const { name, type, v } of verdicts()) {
      if (!name.startsWith(`${WRAP}user`)) continue;
      assert.equal(v.ok, true, `${name} (${type === "5" ? "dir" : "file"}) is admitted`);
      if (type === "0") assert.equal(v.rule, true, `${name} is a rule file`);
    }
  });

  it("add mode with the rules box: B's user/ is byte-identical to A's, nothing of it refused, and B's agent gets the rule in another project", async () => {
    const b = await env.user(302);
    const tokB = await mcpOAuthToken(env.base, env.mock, { id: 302 }, "B agent");
    assert.ok(!(await tool(env.base, tokB, "session_start", { project: "gamma" })).includes(RULE), "B starts without it");
    assert.equal(fs.existsSync(userDirOf("gh-302")), false);
    const r = await b.b.upload({ csrf: b.csrf, mode: "add", rules: "1" }, archive);
    assert.equal(r.status, 200, r.text);

    assert.deepEqual(Object.keys(userFiles("gh-302")).sort(), Object.keys(aUser).sort(), "exactly A's user/ files, nothing more or less");
    for (const [rel, data] of Object.entries(userFiles("gh-302"))) assert.ok(data.equals(aUser[rel]), `${rel} is byte-identical`);
    // Refusals are only what the policy refuses outside user/ (the log line carries the count); none is a user/ entry.
    const refused = verdicts().filter((e) => !e.v.ok);
    assert.ok(refused.every((e) => !e.name.startsWith(`${WRAP}user`)), refused.map((e) => e.name).join(","));
    assert.equal(refusedIn(importLine("gh-302")), refused.length, importLine("gh-302"));
    assert.ok(!/<code>[^<]*user\//.test(r.text), "no user/ path among the left-out samples");
    assert.ok(!/not imported/.test(r.text), "no rule file was skipped");
    assert.match(r.text, /<strong>1<\/strong> always-follow correction is now active/, "the user-scope p0 counts as always-follow");

    const start = await tool(env.base, tokB, "session_start", { project: "gamma" });
    assert.ok(start.includes(`(all projects) ${RULE}`), `B's agent gets it in gamma, marked (all projects):\n${start}`);
    assert.ok(!start.includes(REJECTED), "the rejected proposal never activates");
  });

  it("add mode WITHOUT the box: nothing under user/ is created, every user/ file is counted as a skipped rule, and C's agent never gets it", async () => {
    const c = await env.user(303);
    const tokC = await mcpOAuthToken(env.base, env.mock, { id: 303 }, "C agent");
    const r = await c.b.upload({ csrf: c.csrf, mode: "add", rules: undefined }, archive);
    assert.equal(r.status, 200, r.text);
    assert.equal(fs.existsSync(userDirOf("gh-303")), false, "no user/ directory at all");
    const ruleFiles = verdicts().filter((e) => e.type === "0" && e.v.ok && e.v.rule);
    assert.ok(userEntries.every((u) => ruleFiles.some((f) => f.name === u.name)), "every user/ file is among the rule files");
    assert.ok(userEntries.length >= 6);
    const n = ruleFiles.length;
    assert.match(r.text, new RegExp(`<strong>${n}</strong> always-follow ${n === 1 ? "rule was" : "rules were"} not imported`), "the skipped count covers every user/ file");
    assert.match(r.text, /<strong>0<\/strong> always-follow corrections are now active/);
    const start = await tool(env.base, tokC, "session_start", { project: "gamma" });
    assert.ok(!start.includes(RULE), `C's agent has no such rule:\n${start}`);
    assert.equal(fs.existsSync(userDirOf("gh-303")), false, "session_start created no user scope either");
  });

  it("replace mode with the box over a user who has a different user rule: D's user/ becomes A's, the old tree is in trash", async () => {
    const d = await env.user(304);
    const tokD = await mcpOAuthToken(env.base, env.mock, { id: 304 }, "D agent");
    assert.match(await proposeUser(tokD, D_RULE), /"status":\s*"staged"/);
    await decide(d, "approve", pendingRows("gh-304")[0].id);
    // (No session_start for D before the replace: it would queue a "retrieved" write for D's old rule, and a background
    // flush landing after the swap would append to the NEW user/ ledger while this test compares it byte for byte.)
    const oldUser = userFiles("gh-304");
    const oldRecord = Object.keys(oldUser).find((k) => /^user\/corrections\/[^_/][^/]*\.json$/.test(k));
    assert.ok(oldRecord, Object.keys(oldUser).join(","));
    const oldRec = JSON.parse(oldUser[oldRecord].toString("utf8"));
    assert.equal(oldRec.scope, "user", "D has an active user rule of their own before the replace");
    assert.ok(oldRec.context.startsWith(D_RULE) && oldRec.active !== false);

    const r = await d.b.upload({ csrf: d.csrf, mode: "replace", confirm: "REPLACE", rules: "1" }, archive);
    assert.equal(r.status, 200, r.text);
    const now = userFiles("gh-304");
    assert.deepEqual(Object.keys(now).sort(), Object.keys(aUser).sort(), "D's user/ is exactly A's");
    for (const [rel, data] of Object.entries(now)) assert.ok(data.equals(aUser[rel]), `${rel} is byte-identical`);
    assert.ok(!(oldRecord in now), "D's old rule is no longer in the tenant");

    const kept = fs.readdirSync(env.trash).filter((n) => n.startsWith("gh-304-"));
    assert.equal(kept.length, 1, kept.join(","));
    assert.match(kept[0], /^gh-304-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/);
    const trashed = path.join(env.trash, kept[0]);
    for (const [rel, data] of Object.entries(oldUser)) assert.ok(fs.readFileSync(path.join(trashed, ...rel.split("/"))).equals(data), `${rel} kept in trash`);
    assert.ok(JSON.parse(fs.readFileSync(path.join(trashed, ...oldRecord.split("/")), "utf8")).context.startsWith(D_RULE));

    const start = await tool(env.base, tokD, "session_start", { project: "gamma" });
    assert.ok(start.includes(`(all projects) ${RULE}`), `A's rule is active for D:\n${start}`);
    assert.ok(!start.includes(D_RULE), "D's replaced rule is not");
  });
});

describe("import — slots cannot be hogged", () => {
  const slow = (env, u, bytes, headers) => {
    const b = "----s" + randomBytes(4).toString("hex");
    const url = new URL("/connect/import", env.base);
    const req = http.request({ host: url.hostname, port: url.port, path: url.pathname, method: "POST", headers: { "content-type": `multipart/form-data; boundary=${b}`, cookie: u.b.cookieFor("/connect"), "sec-fetch-site": "same-origin", "transfer-encoding": "chunked", connection: "close", ...headers } });
    req.on("error", () => undefined);
    req.write(`--${b}\r\nContent-Disposition: form-data; name="csrf"\r\n\r\n${u.csrf}\r\n--${b}\r\nContent-Disposition: form-data; name="mode"\r\n\r\nadd\r\n--${b}\r\nContent-Disposition: form-data; name="confirm"\r\n\r\n\r\n--${b}\r\nContent-Disposition: form-data; name="rules_seen"\r\n\r\n1\r\n--${b}\r\nContent-Disposition: form-data; name="archive"; filename="m.tar"\r\n\r\n`);
    req.write(bytes);
    return req;
  };

  it("an upload under the minimum throughput is dropped, its staging removed, its slot freed", async () => {
    const env = await startEnv({ limits: { minBytesPerSec: 1_000_000, windowMs: 300 }, maxConcurrent: 1 });
    try {
      const u = await env.user(71);
      const req = slow(env, u, tarOf(GOOD).subarray(0, 600));
      assert.ok(await until(() => fs.existsSync(env.staging) && fs.readdirSync(env.staging).length === 1));
      assert.ok(await until(() => stagingEmpty(env), 3000), "dropped for being too slow");
      assert.ok(env.logs.some((l) => l.includes("import aborted uid=gh-71 kind=408")));
      req.destroy();
      const r = await u.b.upload({ csrf: u.csrf }, tarOf(GOOD));
      assert.equal(r.status, 200, "the slot is free again: " + r.text);
    } finally { await env.close(); }
  });

  it("one import at a time per network address: another account from the same address is refused with 409", async () => {
    const env = await startEnv();
    try {
      const a = await env.user(72);
      const b = await env.user(73);
      const req = slow(env, a, tarOf(GOOD).subarray(0, 600));
      assert.ok(await until(() => fs.existsSync(env.staging) && fs.readdirSync(env.staging).length === 1));
      const r = await b.b.upload({ csrf: b.csrf }, tarOf(GOOD));
      assert.equal(r.status, 409, r.text);
      assert.match(r.text, /network address/);
      req.destroy();
    } finally { await env.close(); }
  });

  it("when every server slot is taken the answer is 503 with Retry-After and its own message; 409 stays for the user's own second import", async () => {
    const env = await startEnv({ maxConcurrent: 1, ipOf: (req) => String(req.headers["x-test-ip"] ?? "none") });
    try {
      const a = await env.user(74);
      const b = await env.user(75);
      const req = slow(env, a, tarOf(GOOD).subarray(0, 600), { "x-test-ip": "ip-a" });
      assert.ok(await until(() => fs.existsSync(env.staging) && fs.readdirSync(env.staging).length === 1));
      const full = await b.b.upload({ csrf: b.csrf }, tarOf(GOOD), { headers: { "x-test-ip": "ip-b" } });
      assert.equal(full.status, 503, full.text);
      assert.equal(full.headers.get("retry-after"), "60");
      assert.match(full.text, /busy importing for other users, try again in a minute/);
      assert.ok(!/Already importing/.test(full.text));
      const own = await a.b.upload({ csrf: a.csrf }, tarOf(GOOD), { headers: { "x-test-ip": "ip-c" } });
      assert.equal(own.status, 409);
      assert.match(own.text, /your account/);
      req.destroy();
    } finally { await env.close(); }
  });
});

describe("import — an interrupted replace is recovered", () => {
  const iso = (ms) => new Date(ms).toISOString().replace(/[:.]/g, "-");
  const put = (trash, name, content) => { fs.mkdirSync(path.join(trash, name, "projects", "main"), { recursive: true }); fs.writeFileSync(path.join(trash, name, "projects", "main", "a.md"), content); };

  it("restoreOrphans puts the newest recent trash entry back when the tenant is missing or empty, and never otherwise", async () => {
    const { restoreOrphans } = await load("import-memory.js");
    const data = fs.mkdtempSync(path.join(root, "orphan-"));
    const trash = path.join(data, "_server", "trash");
    const now = Date.now();
    const logs = [];
    put(trash, `gh-9-${iso(now - 120_000)}`, "OLDER");
    put(trash, `gh-9-${iso(now - 60_000)}`, "NEWEST");
    put(trash, `gh-8-${iso(now - 60_000)}`, "EMPTYDIR");
    put(trash, `gh-7-${iso(now - 60_000)}`, "TENANT-EXISTS");
    put(trash, `gh-6-${iso(now - 3 * 3600_000)}`, "TOO-OLD-DELIBERATE");
    fs.mkdirSync(path.join(data, "tenants", "gh-8"), { recursive: true });
    fs.mkdirSync(path.join(data, "tenants", "gh-7", "projects"), { recursive: true });
    fs.writeFileSync(path.join(data, "tenants", "gh-7", "projects", "keep.md"), "LIVE");
    assert.equal(await restoreOrphans(data, now, (l) => logs.push(l)), 2);
    const read = (uid) => fs.readFileSync(path.join(data, "tenants", uid, "projects", "main", "a.md"), "utf8");
    assert.equal(read("gh-9"), "NEWEST");
    assert.equal(read("gh-8"), "EMPTYDIR");
    assert.ok(!fs.existsSync(path.join(data, "tenants", "gh-6")), "an old trash entry is a deliberate replace, never resurrected");
    assert.equal(fs.readFileSync(path.join(data, "tenants", "gh-7", "projects", "keep.md"), "utf8"), "LIVE");
    assert.ok(!fs.existsSync(path.join(data, "tenants", "gh-7", "projects", "main")), "a live tenant is untouched");
    assert.ok(logs.some((l) => l.includes("uid=gh-9")) && logs.some((l) => l.includes("uid=gh-8")), "logged");
    assert.equal(await restoreOrphans(data, now, () => {}), 0, "idempotent");
  });

  it("before an import for that account, its orphaned memory is restored first, then the import adds to it", async () => {
    const env = await startEnv();
    try {
      const u = await env.user(81);
      put(env.trash, `gh-81-${iso(Date.now() - 30_000)}`, "ORPHANED-DATA");
      const r = await u.b.upload({ csrf: u.csrf }, tarOf(GOOD));
      assert.equal(r.status, 200, r.text);
      assert.equal(fs.readFileSync(path.join(env.tenants("gh-81"), "projects", "main", "a.md"), "utf8"), "ORPHANED-DATA");
      assert.ok(fs.existsSync(path.join(env.tenants("gh-81"), "awareness.md")));
      assert.ok(env.logs.some((l) => l.includes("import recovery: restored the memory of uid=gh-81")));
    } finally { await env.close(); }
  });

  it("at server start every account with a recent orphan is restored", async () => {
    const dataDir = fs.mkdtempSync(path.join(root, "data-"));
    put(path.join(dataDir, "_server", "trash"), `gh-82-${iso(Date.now() - 10_000)}`, "BOOT-RESTORE");
    const mock = await startMock();
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    mock.state.base = base;
    const config = oauthMod.loadOAuthConfig({ publicUrl: base }, { AR_OAUTH_SIGNUP: "open", AR_OAUTH_GITHUB_CLIENT_ID: GH.id, AR_OAUTH_GITHUB_CLIENT_SECRET: GH.secret });
    const server = await serverMod.startHttpServer({ dataDir, port, host: "127.0.0.1", full: false, oauth: config, log: () => {}, oauthTesting: { providerUrls: mock.urls } });
    try {
      assert.ok(await until(() => fs.existsSync(path.join(dataDir, "tenants", "gh-82", "projects", "main", "a.md"))), "restored at start");
    } finally { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); await mock.close(); }
  });
});
