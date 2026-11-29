/**
 * session-usage-hardening.test.mjs — containment before any fs call, truncation, oversized / CRLF / split-UTF-8 lines,
 * strict timestamps, symlinks. Synthetic fixtures under os.tmpdir() only.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const core = await import(new URL("../dist/index.js", import.meta.url).href);
const { sessionUsageReport, SessionUsageError, compactUsage, renderUsageSection } = core;

const SID = "11111111-2222-3333-4444-555555555555";
const made = [];
function mkRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-usage-h-"));
  made.push(root);
  const dir = path.join(root, "proj");
  fs.mkdirSync(dir, { recursive: true });
  return { root, dir };
}
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const row = (id, ts, input = 1, model = "claude-opus-4") =>
  JSON.stringify({ timestamp: ts, message: { id, role: "assistant", model, usage: { input_tokens: input, output_tokens: 1 } } });
const mainFile = (dir) => path.join(dir, `${SID}.jsonl`);
const subDir = (dir) => path.join(dir, SID, "subagents");
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const run = (root, dir, limits) => sessionUsageReport({ transcriptDir: dir, sessionId: SID, allowedRoot: root }, limits);
async function code(p) {
  try { await p; } catch (e) { assert.ok(e instanceof SessionUsageError, String(e)); assert.ok(e.agent_instruction.length > 20); return e.code; }
  assert.fail("expected a SessionUsageError");
}
function trySymlink(t, target, link, type) {
  try { fs.symlinkSync(target, link, type); return true; } catch { t.skip("symlinks not permitted on this platform"); return false; }
}

/** Records every fs.promises call that receives a path under `needle`, while the callback runs. */
async function fsCallsTouching(needle, fn) {
  const names = ["realpath", "stat", "lstat", "readdir", "open", "access"];
  const originals = {};
  const hits = [];
  for (const n of names) {
    originals[n] = fs.promises[n];
    fs.promises[n] = function (p, ...rest) {
      if (typeof p === "string" && p.includes(needle)) hits.push(`${n}:${p}`);
      return originals[n].call(this, p, ...rest);
    };
  }
  try { await fn(); } finally { for (const n of names) fs.promises[n] = originals[n]; }
  return hits;
}

describe("containment happens before any fs call on the caller's path", () => {
  it("UNC, // and device paths are rejected as invalid_transcript_dir with no fs access", async () => {
    const { root } = mkRoot();
    for (const bad of ["//evil-host/share/x", "\\\\evil-host\\share\\x", "\\\\?\\C:\\evil", "\\\\.\\PhysicalDrive0"]) {
      const hits = await fsCallsTouching("evil", async () => {
        assert.equal(await code(sessionUsageReport({ transcriptDir: bad, sessionId: SID, allowedRoot: root })), "invalid_transcript_dir");
      });
      assert.deepEqual(hits, [], bad);
    }
  });

  it("a NON-existent path outside the root gets the same code as an existing one, and no fs call touches it", async () => {
    const { root } = mkRoot();
    const existing = fs.mkdtempSync(path.join(os.tmpdir(), "ar-usage-h-outside-"));
    made.push(existing);
    const ghost = path.join(os.tmpdir(), "ar-usage-h-ghost-evil-not-there");
    const a = await code(run(root, existing));
    const hits = await fsCallsTouching("ghost-evil", async () => { assert.equal(await code(run(root, ghost)), a); });
    assert.equal(a, "transcript_dir_not_allowed");
    assert.deepEqual(hits, []);
    // .. traversal that ends outside, for a path that does not exist
    assert.equal(await code(run(root, path.join(root, "..", "ar-usage-h-nonexistent-xyz"))), "transcript_dir_not_allowed");
  });

  it("inside the root a missing directory is transcript_dir_not_found", async () => {
    const { root } = mkRoot();
    assert.equal(await code(run(root, path.join(root, "nope"))), "transcript_dir_not_found");
  });

  it("a missing allowed root is transcript_root_not_found and tells the USER, not the agent to try other paths", async () => {
    const { dir } = mkRoot();
    const missing = path.join(os.tmpdir(), "ar-usage-h-root-does-not-exist");
    try { await sessionUsageReport({ transcriptDir: dir, sessionId: SID, allowedRoot: missing }); assert.fail("should throw"); }
    catch (e) {
      assert.equal(e.code, "transcript_root_not_found");
      assert.match(e.agent_instruction, /Tell the user/);
      assert.match(e.agent_instruction, /Do not retry with other paths/);
    }
  });

  it("a transcript dir that is a symlink out of the root is refused after realpath, with the same code", async (t) => {
    const { root } = mkRoot();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ar-usage-h-escape-"));
    made.push(outside);
    write(mainFile(outside), row("a", "2026-11-01T10:00:00Z"));
    const link = path.join(root, "linked");
    if (!trySymlink(t, outside, link, "dir")) return;
    assert.equal(await code(run(root, link)), "transcript_dir_not_allowed");
  });

  it("a symlinked session directory is not walked", async (t) => {
    const { root, dir } = mkRoot();
    write(mainFile(dir), row("main", "2026-11-01T10:00:00Z", 1));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ar-usage-h-sess-"));
    made.push(outside);
    write(path.join(outside, "subagents", "x.jsonl"), row("secret", "2026-11-01T10:00:00Z", 9999));
    if (!trySymlink(t, outside, path.join(dir, SID), "dir")) return;
    const r = await run(root, dir);
    assert.equal(r.totals.input, 1);
    assert.equal(r.files_read, 1);
  });

  it("every error code carries its own specific instruction (no shared boilerplate tail)", async () => {
    const { root, dir } = mkRoot();
    const seen = new Set();
    const collect = async (p) => { try { await p; } catch (e) { seen.add(e.agent_instruction); } };
    await collect(sessionUsageReport({ transcriptDir: dir, sessionId: "x", allowedRoot: root }));
    await collect(sessionUsageReport({ transcriptDir: "rel", sessionId: SID, allowedRoot: root }));
    await collect(run(root, path.join(os.tmpdir(), "ar-usage-h-ghost2")));
    await collect(run(root, path.join(root, "nope")));
    await collect(run(root, dir));
    assert.equal(seen.size, 5);
    for (const s of seen) assert.ok(!s.includes("Pass the absolute path of the Claude Code project transcript directory, e.g. <home>"), s);
  });
});

describe("truncation", () => {
  it("file cap: skipped.truncated, WARNING line in the table, compact flag, journal text says partial", async () => {
    const { root, dir } = mkRoot();
    write(mainFile(dir), row("m", "2026-11-01T10:00:00Z"));
    for (const n of ["a", "b", "c"]) write(path.join(subDir(dir), `${n}.jsonl`), row(`s-${n}`, "2026-11-01T10:00:00Z"));
    const full = await run(root, dir);
    assert.equal(full.skipped.truncated, false);
    assert.ok(!full.table.includes("WARNING"));
    const r = await run(root, dir, { maxFiles: 2 });
    assert.equal(r.skipped.truncated, true);
    assert.equal(r.files_read, 3); // main + 2 capped sub-agent files
    assert.match(r.table, /WARNING: PARTIAL REPORT/);
    assert.equal(compactUsage(r).truncated, true);
    assert.equal("truncated" in compactUsage(full), false);
    assert.match(renderUsageSection(compactUsage(r)), /partial: file cap reached/);
    assert.ok(!renderUsageSection(compactUsage(full)).includes("partial"));
  });

  it("depth cap: a directory below the limit sets truncated", async () => {
    const { root, dir } = mkRoot();
    write(mainFile(dir), row("m", "2026-11-01T10:00:00Z"));
    write(path.join(subDir(dir), "d1", "d2", "deep.jsonl"), row("deep", "2026-11-01T10:00:00Z"));
    assert.equal((await run(root, dir, { maxDepth: 2 })).skipped.truncated, true);
    assert.equal((await run(root, dir, { maxDepth: 3 })).skipped.truncated, false);
  });
});

describe("line reader", () => {
  it("an oversized line is discarded, counted, and its neighbours still count (also as the last line, no newline)", async () => {
    const { root, dir } = mkRoot();
    const huge = JSON.stringify({ message: { id: "huge", role: "assistant", model: "m", usage: { input_tokens: 777 } }, pad: "x".repeat(5000) });
    write(mainFile(dir), [row("a", "2026-11-01T10:00:00Z", 1), huge, row("b", "2026-11-01T10:00:30Z", 2), huge].join("\n"));
    const r = await run(root, dir, { maxLineBytes: 1000 });
    assert.equal(r.skipped.oversized_lines, 2);
    assert.equal(r.totals.input, 3);
    assert.equal(r.skipped.malformed_lines, 0);
  });

  it("CRLF line endings and a final line without a newline", async () => {
    const { root, dir } = mkRoot();
    write(mainFile(dir), `${row("a", "2026-11-01T10:00:00Z", 1)}\r\n${row("b", "2026-11-01T10:00:30Z", 2)}\r\n${row("c", "2026-11-01T10:01:00Z", 4)}`);
    const r = await run(root, dir);
    assert.equal(r.totals.requests, 3);
    assert.equal(r.totals.input, 7);
    assert.equal(r.skipped.malformed_lines, 0);
  });

  it("a multi-byte UTF-8 character split across read chunks decodes intact (same id string on both rows counts once)", async () => {
    const { root, dir } = mkRoot();
    const first = `{"message":{"id":"k\u20ack","role":"assistant","model":"m","usage":{"input_tokens":1}}}`;
    const head = '{"pad":"';
    const tail = '","message":{"id":"k';
    // put the euro sign (3 bytes) so it starts at byte 65535: it straddles the default 64 KiB read-chunk boundary
    const pad = 65535 - Buffer.byteLength(first + "\n") - Buffer.byteLength(head) - Buffer.byteLength(tail);
    assert.ok(pad > 0);
    const second = `${head}${"A".repeat(pad)}${tail}\u20ack","role":"assistant","model":"m","usage":{"input_tokens":2}}}`;
    const body = Buffer.from(`${first}\n${second}\n`, "utf8");
    assert.equal(body.indexOf(Buffer.from("\u20ac", "utf8"), 100), 65535, "fixture must straddle the chunk boundary");
    write(mainFile(dir), body);
    const r = await run(root, dir);
    assert.equal(r.totals.requests, 1, "a corrupted split character would give the second row a different key");
    assert.equal(r.totals.input, 2, "last occurrence wins");
  });
});

describe("timestamps", () => {
  it("only strict ISO-8601 with a zone counts; offsets are converted to UTC; everything else is no_timestamp", async () => {
    const { root, dir } = mkRoot();
    const stamps = ["2026-11-01T10:00:00+02:00", "2026-11-01 10:00:00", "2026-11-01T10:00:00", "Nov 1 2026", "2026-13-01T10:00:00Z", "1700000000", "2026-11-01T10:00:00.250Z"];
    write(mainFile(dir), stamps.map((s, i) => row(`r${i}`, s)).join("\n") + "\n");
    const r = await run(root, dir);
    assert.equal(r.totals.requests, 7);
    assert.equal(r.skipped.no_timestamp, 5);
    assert.equal(r.rates.window_start, "2026-11-01T08:00:00.000Z");
    assert.equal(r.rates.window_end, "2026-11-01T10:00:00.250Z");
    assert.equal(r.rates.active_minutes, 2); // 08:00 and 10:00 UTC minute buckets
  });
});

describe("model names", () => {
  it("< and > are stripped from non-synthetic models; the exact <synthetic> model is still dropped", async () => {
    const { root, dir } = mkRoot();
    write(mainFile(dir), [row("a", "2026-11-01T10:00:00Z", 1, "a<b>c"), row("b", "2026-11-01T10:00:00Z", 5, "<synthetic>"), row("c", "2026-11-01T10:00:00Z", 1, "< synthetic >")].join("\n") + "\n");
    const r = await run(root, dir);
    assert.equal(r.skipped.synthetic, 1);
    assert.deepEqual(r.by_model.map((m) => m.model).sort(), ["abc", "synthetic"]);
  });
});
