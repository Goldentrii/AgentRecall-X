/**
 * hosted-activity.test.mjs — the per-agent activity store (activity.ts) as a unit:
 * deleted files stay deleted, bounded flush batches, failed writes keep the data,
 * unreadable files are never overwritten, the in-memory cap holds.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const { ActivityStore, observe, deriveSid, SESSION_IDLE_MS, SESSION_REF_MAX_AGE_MS } = await import(pathToFileURL(path.join(here, "..", "dist", "http", "activity.js")).href);
const root = fs.mkdtempSync(path.join(tmpdir(), "ar-act-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const KEY = "token:aaaaaaaaaaaa";
const obs = { client: "Claude Code", toolCalls: 1 };
const fresh = (opts = {}) => new ActivityStore(fs.mkdtempSync(path.join(root, "d-")), { flushMs: 3_600_000, ...opts });

describe("activity store", () => {
  it("last_call moves only on a tool call, never on a request that is not one", () => {
    const dataDir = fs.mkdtempSync(path.join(root, "d-"));
    let t = Date.parse("2026-03-02T09:00:00Z");
    const s = new ActivityStore(dataDir, { flushMs: 3_600_000, now: () => t });
    s.record("alice", KEY, { client: "Claude Code", toolCalls: 0 });
    assert.equal(s.entriesOf("alice")[KEY].last_call, undefined, "initialize alone");
    t += 1000;
    s.record("alice", KEY, { toolCalls: 1, tool: "recall" });
    const called = s.entriesOf("alice")[KEY];
    assert.equal(called.last_call, new Date(t).toISOString());
    t += 1000;
    s.record("alice", KEY, { toolCalls: 0 });
    const after = s.entriesOf("alice")[KEY];
    assert.equal(after.last_call, called.last_call, "a later non-call keeps it");
    assert.equal(after.last_seen, new Date(t).toISOString());
    s.flush();
    assert.equal(new ActivityStore(dataDir).entriesOf("alice")[KEY].last_call, called.last_call, "survives a reload");
  });

  it("an entry saved before last_call existed still loads, without it", () => {
    const s = fresh();
    const file = s.fileFor("alice");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, entries: { [KEY]: { client: "Old", first_seen: "2026-01-01T00:00:00.000Z", last_seen: "2026-01-02T00:00:00.000Z", calls: 4 } } }));
    const e = s.entriesOf("alice")[KEY];
    assert.equal(e.calls, 4);
    assert.equal(e.last_call, undefined);
  });

  it("a file the operator deleted is not recreated by the next flush", () => {
    const s = fresh();
    s.record("alice", KEY, obs);
    s.flush();
    const file = s.fileFor("alice");
    assert.ok(fs.existsSync(file));
    fs.rmSync(file);
    s.record("alice", KEY, obs);
    s.flush();
    assert.ok(!fs.existsSync(file), "deleted on purpose: stays deleted");
    s.record("alice", KEY, obs); // a later request starts fresh from disk
    s.flush();
    assert.ok(fs.existsSync(file), "new activity after the slot was dropped is recorded again");
  });

  it("the timer flush writes at most 200 users per tick; shutdown writes all", () => {
    const writes = [];
    const s = fresh({ write: (f) => writes.push(f) });
    for (let i = 0; i < 450; i++) s.record(`user-${String(i).padStart(4, "0")}`, KEY, obs);
    s.flush(false);
    assert.equal(writes.length, 200);
    s.flush(); // shutdown path
    assert.equal(writes.length, 450);
  });

  it("a failed write keeps the data and a later write succeeds", () => {
    let fail = true;
    const writes = [];
    const s = fresh({ write: (f) => { if (fail) throw new Error("disk full"); writes.push(f); }, log: () => {} });
    s.record("alice", KEY, obs);
    s.flush();
    assert.equal(writes.length, 0);
    fail = false;
    s.flush();
    assert.equal(writes.length, 1);
  });

  it("an unreadable (not absent, not corrupt) file is never overwritten", () => {
    const writes = [];
    const s = fresh({ write: (f) => writes.push(f), log: () => {} });
    fs.mkdirSync(s.fileFor("alice"), { recursive: true }); // reading a directory fails with EISDIR, not ENOENT
    s.record("alice", KEY, obs);
    assert.deepEqual(s.entriesOf("alice"), {});
    s.flush();
    assert.equal(writes.length, 0);
  });

  it("a corrupt file is replaced", () => {
    const s = fresh();
    fs.mkdirSync(path.dirname(s.fileFor("alice")), { recursive: true });
    fs.writeFileSync(s.fileFor("alice"), "{not json");
    s.record("alice", KEY, obs);
    s.flush();
    assert.equal(JSON.parse(fs.readFileSync(s.fileFor("alice"), "utf-8")).entries[KEY].calls, 1);
  });

  it("the in-memory user cap holds even when every slot is dirty", () => {
    const s = fresh({ write: () => { throw new Error("no disk"); }, log: () => {} });
    for (let i = 0; i < 10_050; i++) s.record(`u${String(i).padStart(6, "0")}`, KEY, obs);
    assert.ok(s.slots.size <= 10_000, `slots: ${s.slots.size}`);
  });
});

// ---- derived sessions (v3.6) ---------------------------------------------------------

const call = (name, args, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const REF_A = "0123456789abcdef0123456789abcdef";

describe("observe: project and session_ref of the first known tool call", () => {
  it("project is trimmed and lowercased; 'auto', bad slugs and non-strings are undefined", () => {
    assert.equal(observe(call("remember", { project: "  Main " })).project, "main");
    assert.equal(observe(call("recall", { project: "my_proj-1" })).project, "my_proj-1");
    for (const bad of ["auto", "AUTO", "Bad Slug", "-x", "", "a".repeat(65), 42, null, ["main"]]) {
      assert.equal(observe(call("remember", { project: bad })).project, undefined, JSON.stringify(bad));
    }
    assert.equal(observe(call("remember", {})).project, undefined);
    assert.equal(observe({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "remember" } }).project, undefined, "no arguments at all");
  });

  it("session_ref is taken from session_end only, and only in the derived-sid shape", () => {
    assert.equal(observe(call("session_end", { session_ref: REF_A })).sessionRef, REF_A);
    assert.equal(observe(call("session_start", { session_ref: REF_A })).sessionRef, undefined, "not from session_start");
    assert.equal(observe(call("remember", { session_ref: REF_A })).sessionRef, undefined, "not from remember");
    for (const bad of [REF_A.toUpperCase(), REF_A.slice(1), REF_A + "0", "zz" + REF_A.slice(2), ` ${REF_A}`, 7, null, {}]) {
      assert.equal(observe(call("session_end", { session_ref: bad })).sessionRef, undefined, JSON.stringify(bad));
    }
  });

  it("the first tools/call whose name is a known tool decides; later calls and unknown tools do not", () => {
    const o = observe([
      call("not_a_tool", { project: "zeta", session_ref: REF_A }, 1),
      call("session_end", { project: "alpha", session_ref: REF_A }, 2),
      call("remember", { project: "beta" }, 3),
    ]);
    assert.equal(o.toolCalls, 3);
    assert.equal(o.project, "alpha");
    assert.equal(o.sessionRef, REF_A);
    assert.equal(o.tool, "remember", "last_tool keeps its old meaning (the last known tool)");
    const o2 = observe([call("remember", {}, 1), call("session_end", { project: "beta", session_ref: REF_A }, 2)]);
    assert.equal(o2.project, undefined, "the first known call had no project: the default applies");
    assert.equal(o2.sessionRef, undefined);
  });
});

describe("activity store: derived session windows", () => {
  const T0 = Date.parse("2026-11-28T09:00:00.000Z");
  const KEY2 = "token:bbbbbbbbbbbb";
  const setup = (opts = {}) => {
    const dataDir = fs.mkdtempSync(path.join(root, "s-"));
    const clock = { t: T0 };
    const s = new ActivityStore(dataDir, { flushMs: 3_600_000, now: () => clock.t, ...opts });
    const touch = (uid = "alice", key = KEY) => s.record(uid, key, { toolCalls: 1, tool: "remember" });
    return { dataDir, clock, s, touch };
  };

  it("a new window's sid is the first 32 hex of sha256('ar-sid-v1', uid, key, project, start) joined by NUL", () => {
    const { s, touch } = setup();
    touch();
    const sid = s.sessionFor("alice", KEY, "main");
    const start = new Date(T0).toISOString();
    assert.equal(sid, createHash("sha256").update(["ar-sid-v1", "alice", KEY, "main", start].join("\0")).digest("hex").slice(0, 32));
    assert.equal(sid, deriveSid("alice", KEY, "main", start));
    assert.match(sid, /^[a-f0-9]{32}$/);
  });

  it("same credential + project within the idle window reuse the sid; another project, credential or uid does not", () => {
    const { s, clock, touch } = setup();
    touch(); touch("alice", KEY2); touch("bob");
    const a = s.sessionFor("alice", KEY, "main");
    clock.t += SESSION_IDLE_MS - 1000;
    assert.equal(s.sessionFor("alice", KEY, "main"), a, "29 min later: same window");
    clock.t += SESSION_IDLE_MS; // the last call bumped `last`, so this is exactly at the edge again
    assert.equal(s.sessionFor("alice", KEY, "main"), a, "the window slides with each call");
    const others = [s.sessionFor("alice", KEY, "other"), s.sessionFor("alice", KEY2, "main"), s.sessionFor("bob", KEY, "main")];
    assert.equal(new Set([a, ...others]).size, 4, "all different");
  });

  it("after 31 idle minutes a new window starts; a stored ref still selects the old one within 24 h", () => {
    const { s, clock, touch } = setup();
    touch();
    const old = s.sessionFor("alice", KEY, "main");
    clock.t += 31 * 60_000;
    const fresh2 = s.sessionFor("alice", KEY, "main");
    assert.notEqual(fresh2, old);
    assert.equal(s.sessionFor("alice", KEY, "main"), fresh2, "without a ref: the new window");
    clock.t += 1000;
    assert.equal(s.sessionFor("alice", KEY, "main", old), old, "the old ref is honoured");
    assert.equal(s.sessionFor("alice", KEY, "main", "f".repeat(32)), old, "a forged ref falls back to the newest idle-valid window (the old one was just bumped)");
  });

  it("a ref is honoured only for the same uid + credential + project and while younger than 24 h", () => {
    const { s, clock, touch } = setup();
    touch(); touch("alice", KEY2); touch("bob");
    const mine = s.sessionFor("alice", KEY, "main");
    const otherKey = s.sessionFor("alice", KEY2, "main");
    const otherUid = s.sessionFor("bob", KEY, "main");
    const otherProject = s.sessionFor("alice", KEY, "side");
    assert.equal(s.sessionFor("alice", KEY, "main", otherKey), mine, "another credential's ref is ignored");
    assert.equal(s.sessionFor("alice", KEY, "main", otherUid), mine, "another user's ref is ignored");
    assert.equal(s.sessionFor("alice", KEY, "main", otherProject), mine, "another project's ref is ignored");
    for (const junk of ["", "garbage", mine.toUpperCase(), mine + "0", undefined, null, 5]) {
      assert.equal(s.sessionFor("alice", KEY, "main", junk), mine, `junk ref ${JSON.stringify(junk)}`);
    }
    // Keep the window alive with calls for 24 h; the ref stops counting once it is that old.
    clock.t += SESSION_IDLE_MS + 1;
    const second = s.sessionFor("alice", KEY, "main");
    assert.notEqual(second, mine);
    clock.t = T0 + SESSION_REF_MAX_AGE_MS - 1000;
    assert.equal(s.sessionFor("alice", KEY, "main", mine), mine, "just under 24 h: honoured");
    clock.t = T0 + SESSION_REF_MAX_AGE_MS + SESSION_IDLE_MS + 60_000;
    const third = s.sessionFor("alice", KEY, "main");
    assert.ok(third !== mine && third !== second, "idle: a new window");
    assert.ok(s.entriesOf("alice")[KEY].sessions.main.some((w) => w.sid === mine), "the old window is still stored");
    assert.equal(s.sessionFor("alice", KEY, "main", mine), third, "over 24 h old: the stored ref is no longer honoured");
  });

  it("caps: at most 2 windows per project and 6 projects per credential, oldest by last evicted", () => {
    const { s, clock, touch } = setup();
    touch();
    const sids = [];
    for (let i = 0; i < 4; i++) { sids.push(s.sessionFor("alice", KEY, "main")); clock.t += SESSION_IDLE_MS + 1; }
    const ws = s.entriesOf("alice")[KEY].sessions.main;
    assert.deepEqual(ws.map((w) => w.sid), sids.slice(2), "the two newest windows remain");
    for (let p = 0; p < 9; p++) { s.sessionFor("alice", KEY, `p${p}`); clock.t += 1000; }
    const projects = Object.keys(s.entriesOf("alice")[KEY].sessions).sort();
    assert.equal(projects.length, 6);
    assert.deepEqual(projects, ["p3", "p4", "p5", "p6", "p7", "p8"]);
  });

  it("only project, start, last and sid are stored; record() keeps the windows; they survive flush + reload", () => {
    const { s, dataDir, clock, touch } = setup();
    touch();
    const sid = s.sessionFor("alice", KEY, "main");
    clock.t += 1000;
    touch(); // a later record() must not drop the windows
    s.flush();
    const file = JSON.parse(fs.readFileSync(s.fileFor("alice"), "utf-8"));
    const entry = file.entries[KEY];
    assert.deepEqual(Object.keys(entry.sessions), ["main"]);
    assert.deepEqual(entry.sessions.main, [{ sid, start: new Date(T0).toISOString(), last: new Date(T0).toISOString() }]);
    for (const w of entry.sessions.main) assert.deepEqual(Object.keys(w).sort(), ["last", "sid", "start"]);
    const reloaded = new ActivityStore(dataDir, { flushMs: 3_600_000, now: () => clock.t });
    reloaded.record("alice", KEY, { toolCalls: 1 });
    assert.equal(reloaded.sessionFor("alice", KEY, "main"), sid, "the reloaded window is reused");
  });

  it("malformed persisted sessions are dropped, the valid windows kept, and sessionFor still works", () => {
    const { s, clock } = setup();
    const file = s.fileFor("alice");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const iso = new Date(T0).toISOString();
    const good = { sid: REF_A, start: iso, last: iso };
    fs.writeFileSync(file, JSON.stringify({ version: 1, entries: {
      [KEY]: { client: "X", first_seen: iso, last_seen: iso, calls: 1, sessions: {
        main: [good, { sid: "XYZ", start: iso, last: iso }, { sid: REF_A.replace("0", "f"), start: "yesterday", last: iso }, { sid: REF_A.replace("1", "e") }, null, 7, "s"],
        "Bad Slug": [good],
        "__proto__": [good],
        constructor: "not an array",
        empty: [],
        side: [{ sid: REF_A.replace("2", "d"), start: iso, last: iso, content: "SECRET request text" }],
      } },
      [KEY2]: { client: "Y", first_seen: iso, last_seen: iso, calls: 1, sessions: "garbage" },
      "token:cccccccccccc": { client: "Z", first_seen: iso, last_seen: iso, calls: 1, sessions: [good] },
    } }));
    const e = s.entriesOf("alice");
    assert.deepEqual(Object.keys(e[KEY].sessions).sort(), ["main", "side"]);
    assert.deepEqual(e[KEY].sessions.main, [good]);
    assert.deepEqual(e[KEY].sessions.side, [{ sid: REF_A.replace("2", "d"), start: iso, last: iso }], "unknown fields are not carried");
    assert.equal(e[KEY2].sessions, undefined);
    assert.equal(e["token:cccccccccccc"].sessions, undefined);
    clock.t += 1000;
    assert.equal(s.sessionFor("alice", KEY, "main"), REF_A, "the valid persisted window is reused");
    assert.match(s.sessionFor("alice", KEY, "constructor"), /^[a-f0-9]{32}$/, "a prototype-named project is just a project");
  });

  it("sessionFor never throws and returns null when nothing can be stored", () => {
    const { s, touch } = setup({ log: () => {} });
    assert.equal(s.sessionFor("alice", KEY, "main"), null, "no entry yet (record() first)");
    touch();
    assert.equal(s.sessionFor("../x", KEY, "main"), null);
    assert.equal(s.sessionFor("alice", "nope", "main"), null);
    assert.equal(s.sessionFor("alice", KEY, "Bad Slug"), null);
    assert.equal(s.sessionFor("alice", KEY, undefined), null);
    s.slots.get("alice").entries[KEY].sessions = { main: "corrupt in memory" };
    assert.doesNotThrow(() => s.sessionFor("alice", KEY, "main"));
    const blocked = setup({ log: () => {} });
    fs.mkdirSync(blocked.s.fileFor("alice"), { recursive: true }); // unreadable (EISDIR): slot is null
    blocked.touch();
    assert.equal(blocked.s.sessionFor("alice", KEY, "main"), null);
  });
});

// ---- derived sessions end to end (in-process server, injected clock) --------------------

describe("hosted session_ref end to end", () => {
  let startHttpServer, createToken;
  const clock = { t: Date.parse("2026-11-28T09:00:00.000Z") };
  let server, base, dataDir, tokA1, tokA2, tokB;

  const freePort = () => new Promise((resolve) => {
    const n = net.createServer();
    n.listen(0, "127.0.0.1", () => { const p = n.address().port; n.close(() => resolve(p)); });
  });
  async function tool(token, name, args) {
    const r = await fetch(base + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}`, connection: "close" },
      body: JSON.stringify(call(name, args)),
    });
    const j = await r.json();
    assert.ok(j.result, JSON.stringify(j));
    return j.result;
  }
  const startRef = async (token, args = {}) => {
    const res = await tool(token, "session_start", args);
    const text = res.content.map((c) => c.text).join("\n");
    const m = /^AgentRecall — \S+.*   session_ref: ([a-f0-9]{32})$/m.exec(text);
    assert.ok(m, `header carries the session_ref: ${text.slice(0, 400)}`);
    return m[1];
  };
  const end = async (token, args) => {
    const res = await tool(token, "session_end", { insights: [], ...args });
    assert.ok(!res.isError, JSON.stringify(res));
    const payload = res.content.map((c) => { try { return JSON.parse(c.text); } catch { return null; } }).find((x) => x && "success" in x);
    assert.equal(payload.success, true, "the save succeeds");
    return payload;
  };

  before(async () => {
    ({ startHttpServer } = await import(pathToFileURL(path.join(here, "..", "dist", "http", "serve.js")).href));
    ({ createToken } = await import(pathToFileURL(path.join(here, "..", "dist", "http", "tokens.js")).href));
    dataDir = fs.mkdtempSync(path.join(root, "e2e-"));
    tokA1 = createToken(dataDir, "alice-s", "one").token;
    tokA2 = createToken(dataDir, "alice-s", "two").token;
    tokB = createToken(dataDir, "bob-s", "bob").token;
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    server = await startHttpServer({ dataDir, port, host: "127.0.0.1", full: false, log: () => {}, activityTesting: { now: () => clock.t, flushMs: 3_600_000 } });
  });
  after(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  });

  it("same credential + project in the window → same ref; another project, credential or uid → different", async () => {
    const a = await startRef(tokA1);
    clock.t += 60_000;
    assert.equal(await startRef(tokA1, { project: "auto" }), a, "'auto' is the default project");
    assert.equal(await startRef(tokA1, { project: "main" }), a, "explicit main is the same project");
    const others = [await startRef(tokA1, { project: "side" }), await startRef(tokA2), await startRef(tokB)];
    assert.equal(new Set([a, ...others]).size, 4);
  });

  it("+31 min → a new ref; session_end with the old ref echoes it, without a ref the new one", async () => {
    const before31 = await startRef(tokA1);
    clock.t += 31 * 60_000;
    const now = await startRef(tokA1);
    assert.notEqual(now, before31);
    assert.equal((await end(tokA1, { summary: "Closing the current session without a ref." })).session_ref, now);
    clock.t += 1000;
    assert.equal((await end(tokA1, { summary: "Closing the earlier session explicitly.", session_ref: before31 })).session_ref, before31);
  });

  it("forged, other-credential, other-user, expired and garbage refs are ignored and the save succeeds", async () => {
    clock.t += 31 * 60_000;
    const mine = await startRef(tokA1);
    const otherCred = await startRef(tokA2);
    const otherUser = await startRef(tokB);
    let i = 0;
    for (const ref of ["f".repeat(32), otherCred, otherUser, "garbage", "", mine.toUpperCase(), "x".repeat(5000)]) {
      const p = await end(tokA1, { summary: `Ignored ref case ${i++}: the save still goes through.`, session_ref: ref });
      assert.equal(p.session_ref, mine, `ref ${ref.slice(0, 40)} ignored`);
    }
    clock.t += 25 * 3600_000;
    const p = await end(tokA1, { summary: "A day later with an expired ref.", session_ref: mine });
    assert.match(p.session_ref, /^[a-f0-9]{32}$/);
    assert.notEqual(p.session_ref, mine, "an expired ref is not honoured");
  });

  it("the activity file holds only slugs, times and derived sids (no request content)", async () => {
    await end(tokA1, { summary: "ZEBRA-SECRET-SUMMARY content must never reach the activity file", project: "secretproj" });
    server.flushActivity();
    const raw = fs.readFileSync(path.join(dataDir, "_server", "activity", "alice-s.json"), "utf-8");
    assert.ok(!raw.includes("ZEBRA-SECRET"), "no request content");
    const file = JSON.parse(raw);
    for (const e of Object.values(file.entries)) {
      for (const [p, ws] of Object.entries(e.sessions ?? {})) {
        assert.match(p, /^[a-z0-9][a-z0-9_-]{0,63}$/);
        for (const w of ws) assert.deepEqual(Object.keys(w).sort(), ["last", "sid", "start"]);
      }
    }
  });

  it("session_end's input schema has an optional string session_ref", async () => {
    const r = await fetch(base + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${tokA1}`, connection: "close" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const j = await r.json();
    const endTool = j.result.tools.find((t) => t.name === "session_end");
    assert.equal(endTool.inputSchema.properties.session_ref.type, "string");
    assert.ok(!(endTool.inputSchema.required ?? []).includes("session_ref"), "optional");
  });
});
