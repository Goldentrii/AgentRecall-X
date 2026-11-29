/**
 * session-usage.test.mjs — session usage report: transcripts (orchestrator + sub-agents) → token / cache / rate figures.
 * Fixtures are synthetic JSONL files under os.tmpdir(); nothing here touches a real memory store or real transcripts.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const core = await import(new URL("../dist/index.js", import.meta.url).href);
const { sessionUsageReport, SessionUsageError, renderUsageSection, compactUsage } = core;

const SID = "11111111-2222-3333-4444-555555555555";
const roots = [];
function mkRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-usage-"));
  roots.push(root);
  const dir = path.join(root, "proj");
  fs.mkdirSync(dir, { recursive: true });
  return { root, dir };
}
after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

/** One assistant transcript row. `usage` may be a partial object; `ts` undefined omits the timestamp. */
function row({ id, model = "claude-opus-4", ts, usage = {}, requestId, uuid, role = "assistant" }) {
  const u = { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0, ...usage };
  const o = { type: "assistant", message: { id, role, model, usage: u } };
  if (ts !== undefined) o.timestamp = ts;
  if (requestId !== undefined) o.requestId = requestId;
  if (uuid !== undefined) o.uuid = uuid;
  return JSON.stringify(o);
}
const U = (i, cw, cr, o) => ({ input_tokens: i, cache_creation_input_tokens: cw, cache_read_input_tokens: cr, output_tokens: o });
function writeLines(file, lines) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join("\n") + "\n");
}
const mainFile = (dir) => path.join(dir, `${SID}.jsonl`);
const subDir = (dir) => path.join(dir, SID, "subagents");
const run = (root, dir, sessionId = SID) => sessionUsageReport({ transcriptDir: dir, sessionId, allowedRoot: root });

/** The hand-computed two-model fixture (see the expectations in the "exact figures" test). */
function twoModelFixture() {
  const { root, dir } = mkRoot();
  writeLines(mainFile(dir), [
    row({ id: "m1", model: "claude-opus-4", ts: "2026-11-01T10:00:00Z", usage: U(10, 100, 1000, 50) }),
    row({ id: "m2", model: "claude-opus-4", ts: "2026-11-01T10:00:30Z", usage: U(5, 0, 2000, 20) }),
    row({ id: "m3", model: "claude-sonnet-4", ts: "2026-11-01T10:02:00Z", usage: U(1, 10, 100, 5) }),
  ]);
  writeLines(path.join(subDir(dir), "a", "agent-1.jsonl"), [
    row({ id: "s1", model: "claude-sonnet-4", ts: "2026-11-01T10:04:00Z", usage: U(2, 20, 200, 10) }),
    row({ id: "s2", model: "claude-sonnet-4", ts: "2026-11-01T10:05:00Z", usage: U(3, 30, 300, 15) }),
  ]);
  return { root, dir };
}

describe("sessionUsageReport: figures", () => {
  it("exact totals, by_model, by_role_model and cache shares for a two-model fixture", async () => {
    const { root, dir } = twoModelFixture();
    const r = await run(root, dir);
    assert.equal(r.success, true);
    assert.equal(r.session_id, SID);
    assert.deepEqual(r.totals, { requests: 5, input: 21, cache_write: 160, cache_read: 3600, output: 100, total: 3881 });
    assert.deepEqual(r.by_model, [
      { model: "claude-opus-4", requests: 2, input: 15, cache_write: 100, cache_read: 3000, output: 70, total: 3185 },
      { model: "claude-sonnet-4", requests: 3, input: 6, cache_write: 60, cache_read: 600, output: 30, total: 696 },
    ]);
    assert.deepEqual(r.by_role_model, [
      { role: "orchestrator", model: "claude-opus-4", requests: 2, input: 15, cache_write: 100, cache_read: 3000, output: 70, total: 3185 },
      { role: "sub-agent", model: "claude-sonnet-4", requests: 2, input: 5, cache_write: 50, cache_read: 500, output: 25, total: 580 },
      { role: "orchestrator", model: "claude-sonnet-4", requests: 1, input: 1, cache_write: 10, cache_read: 100, output: 5, total: 116 },
    ]);
    assert.deepEqual(r.cache, { prompt_tokens: 3781, cache_read_share: 0.9521, cache_write_share: 0.0423, uncached_share: 0.0056 });
    assert.equal(r.files_read, 2);
    assert.equal(r.responses_counted, 5);
    assert.deepEqual(r.skipped, { malformed_lines: 0, oversized_lines: 0, synthetic: 0, no_timestamp: 0, missing_files: 0, models_folded: 0, truncated: false });
  });

  it("rates: peak vs average over the overall window, per-model block uses the same window", async () => {
    const { root, dir } = twoModelFixture();
    const r = await run(root, dir);
    assert.ok(r.rates);
    assert.equal(r.rates.window_start, "2026-11-01T10:00:00.000Z");
    assert.equal(r.rates.window_end, "2026-11-01T10:05:00.000Z");
    assert.equal(r.rates.window_minutes, 5);
    assert.equal(r.rates.active_minutes, 4);
    assert.deepEqual(r.rates.overall, {
      requests_per_min: { peak: 2, average: 1 },
      input_tokens_per_min: { peak: 115, average: 36.2 },
      cache_read_tokens_per_min: { peak: 3000, average: 720 },
      output_tokens_per_min: { peak: 70, average: 20 },
    });
    assert.deepEqual(r.rates.per_model, [
      { model: "claude-opus-4",
        requests_per_min: { peak: 2, average: 0.4 }, input_tokens_per_min: { peak: 115, average: 23 },
        cache_read_tokens_per_min: { peak: 3000, average: 600 }, output_tokens_per_min: { peak: 70, average: 14 } },
      { model: "claude-sonnet-4",
        requests_per_min: { peak: 1, average: 0.6 }, input_tokens_per_min: { peak: 33, average: 13.2 },
        cache_read_tokens_per_min: { peak: 300, average: 120 }, output_tokens_per_min: { peak: 15, average: 6 } },
    ]);
  });

  it("rows without a parseable timestamp are counted in totals but excluded from rates; rates is null when none have one", async () => {
    const { root, dir } = mkRoot();
    writeLines(mainFile(dir), [
      row({ id: "a", ts: "2026-11-01T10:00:00Z", usage: U(1, 0, 0, 1) }),
      row({ id: "b", ts: "2026-11-01T10:01:00Z", usage: U(1, 0, 0, 1) }),
      row({ id: "c", usage: U(100, 0, 0, 100) }),
      row({ id: "d", ts: "not a date", usage: U(100, 0, 0, 100) }),
    ]);
    const r = await run(root, dir);
    assert.equal(r.totals.requests, 4);
    assert.equal(r.totals.input, 202);
    assert.equal(r.skipped.no_timestamp, 2);
    assert.equal(r.rates.overall.requests_per_min.peak, 1);
    assert.equal(r.rates.window_minutes, 1);

    const { root: root2, dir: dir2 } = mkRoot();
    writeLines(mainFile(dir2), [row({ id: "a", usage: U(1, 2, 3, 4) })]);
    const r2 = await run(root2, dir2);
    assert.equal(r2.rates, null);
    assert.equal(r2.skipped.no_timestamp, 1);
    assert.equal(r2.totals.total, 10);
  });

  it("a duplicate message.id is counted once and the LAST occurrence wins (also across files)", async () => {
    const { root, dir } = mkRoot();
    writeLines(mainFile(dir), [
      row({ id: "dup", ts: "2026-11-01T10:00:00Z", usage: U(1, 1, 1, 1) }),
      row({ id: "dup", ts: "2026-11-01T10:00:01Z", usage: U(7, 0, 0, 9) }),
      row({ id: "other", ts: "2026-11-01T10:00:02Z", usage: U(1, 0, 0, 0) }),
    ]);
    writeLines(path.join(subDir(dir), "x.jsonl"), [row({ id: "other", ts: "2026-11-01T10:00:03Z", usage: U(2, 0, 0, 0) })]);
    const r = await run(root, dir);
    assert.equal(r.totals.requests, 2);
    assert.equal(r.totals.input, 9); // dup: 7 (last), other: 2 (last, from the sub-agent file)
    assert.equal(r.totals.output, 9);
    assert.deepEqual(r.by_role_model.map((x) => [x.role, x.requests]), [["orchestrator", 1], ["sub-agent", 1]]);
  });

  it("falls back to requestId, then uuid, when message.id is absent", async () => {
    const { root, dir } = mkRoot();
    writeLines(mainFile(dir), [
      row({ id: "", requestId: "req_1", usage: U(1, 0, 0, 0) }),
      row({ id: "", requestId: "req_1", usage: U(5, 0, 0, 0) }),
      row({ id: "", uuid: "u-1", usage: U(2, 0, 0, 0) }),
      row({ id: "", uuid: "u-1", usage: U(3, 0, 0, 0) }),
    ]);
    const r = await run(root, dir);
    assert.equal(r.totals.requests, 2);
    assert.equal(r.totals.input, 8);
  });

  it("<synthetic> rows are excluded and counted in skipped.synthetic", async () => {
    const { root, dir } = mkRoot();
    writeLines(mainFile(dir), [
      row({ id: "real", usage: U(10, 0, 0, 10) }),
      row({ id: "syn1", model: "<synthetic>", usage: U(999, 0, 0, 999) }),
      row({ id: "syn2", model: "<synthetic>", usage: U(999, 0, 0, 999) }),
    ]);
    const r = await run(root, dir);
    assert.equal(r.totals.requests, 1);
    assert.equal(r.totals.input, 10);
    assert.equal(r.skipped.synthetic, 2);
    assert.ok(!r.by_model.some((m) => m.model === "<synthetic>"));
  });
});

describe("sessionUsageReport: input hygiene", () => {
  it("missing subagents directory is not an error: orchestrator only", async () => {
    const { root, dir } = mkRoot();
    writeLines(mainFile(dir), [row({ id: "a", usage: U(1, 2, 3, 4) })]);
    const r = await run(root, dir);
    assert.equal(r.success, true);
    assert.equal(r.files_read, 1);
    assert.deepEqual(r.by_role_model.map((x) => x.role), ["orchestrator"]);
  });

  it("sub-agent session without a main transcript is still reported (main counted as a missing file)", async () => {
    const { root, dir } = mkRoot();
    writeLines(path.join(subDir(dir), "only.jsonl"), [row({ id: "a", usage: U(1, 0, 0, 1) })]);
    const r = await run(root, dir);
    assert.equal(r.totals.requests, 1);
    assert.equal(r.skipped.missing_files, 1);
    assert.deepEqual(r.by_role_model.map((x) => x.role), ["sub-agent"]);
  });

  it("malformed JSON lines, blank lines and non-object rows are skipped; malformed + non-object are counted", async () => {
    const { root, dir } = mkRoot();
    fs.writeFileSync(mainFile(dir), [
      row({ id: "a", usage: U(1, 0, 0, 1) }),
      "",
      "   ",
      "{ this is not json",
      "42",
      "[1,2,3]",
      "null",
      '"a string"',
      JSON.stringify({ message: { role: "user", content: "hi" } }),
      JSON.stringify({ message: { id: "x", role: "assistant", model: "m" } }), // no usage object
      row({ id: "b", usage: U(2, 0, 0, 2) }),
    ].join("\r\n") + "\r\n");
    const r = await run(root, dir);
    assert.equal(r.totals.requests, 2);
    assert.equal(r.totals.input, 3);
    assert.equal(r.skipped.malformed_lines, 5); // bad json, 42, [1,2,3], null, "a string"
  });

  it("nested sub-agent directories count as sub-agent; journal.jsonl is ignored; non-jsonl files are ignored", async () => {
    const { root, dir } = mkRoot();
    writeLines(mainFile(dir), [row({ id: "o", usage: U(1, 0, 0, 0) })]);
    writeLines(path.join(subDir(dir), "a", "b", "c", "deep.jsonl"), [row({ id: "d", usage: U(10, 0, 0, 0) })]);
    writeLines(path.join(subDir(dir), "top.jsonl"), [row({ id: "t", usage: U(100, 0, 0, 0) })]);
    writeLines(path.join(subDir(dir), "journal.jsonl"), [row({ id: "j", usage: U(1000, 0, 0, 0) })]);
    writeLines(path.join(subDir(dir), "a", "journal.jsonl"), [row({ id: "j2", usage: U(1000, 0, 0, 0) })]);
    fs.writeFileSync(path.join(subDir(dir), "notes.txt"), row({ id: "n", usage: U(10000, 0, 0, 0) }));
    const r = await run(root, dir);
    assert.equal(r.files_read, 3);
    assert.equal(r.totals.input, 111);
    const sub = r.by_role_model.find((x) => x.role === "sub-agent");
    assert.equal(sub.requests, 2);
  });

  it("symlinked sub-agent files and directories are not followed", async (t) => {
    const { root, dir } = mkRoot();
    writeLines(mainFile(dir), [row({ id: "o", usage: U(1, 0, 0, 0) })]);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ar-usage-outside-"));
    roots.push(outside);
    writeLines(path.join(outside, "secret.jsonl"), [row({ id: "s", usage: U(5000, 0, 0, 0) })]);
    fs.mkdirSync(subDir(dir), { recursive: true });
    try {
      fs.symlinkSync(path.join(outside, "secret.jsonl"), path.join(subDir(dir), "link.jsonl"));
      fs.symlinkSync(outside, path.join(subDir(dir), "linkdir"), "dir");
    } catch {
      t.skip("symlinks not permitted on this platform");
      return;
    }
    const r = await run(root, dir);
    assert.equal(r.totals.input, 1);
    assert.equal(r.files_read, 1);
  });

  it("hostile model names are sanitized and capped; non-numeric / negative / non-finite token values coerce to 0", async () => {
    const { root, dir } = mkRoot();
    const hostile = 'evil"\n## Injected heading | `rm -rf` (x) ' + "A".repeat(500);
    fs.writeFileSync(mainFile(dir), [
      row({ id: "a", model: hostile, usage: U(1, 0, 0, 1) }),
      // raw line: 1e999 parses to Infinity; strings, null, negative numbers are not token counts
      '{"message":{"id":"b","role":"assistant","model":"m-ok","usage":{"input_tokens":"abc","cache_creation_input_tokens":-5,"cache_read_input_tokens":1e999,"output_tokens":null}}}',
      '{"message":{"id":"c","role":"assistant","model":42,"usage":{"input_tokens":3}}}',
    ].join("\n") + "\n");
    const r = await run(root, dir);
    const names = r.by_model.map((m) => m.model);
    for (const n of names) {
      assert.match(n, /^[A-Za-z0-9._\-[\]?]{1,80}$/, `unsafe model name: ${JSON.stringify(n)}`);
    }
    assert.ok(names.includes("?"), "non-string model becomes ?");
    const ok = r.by_model.find((m) => m.model === "m-ok");
    assert.deepEqual([ok.input, ok.cache_write, ok.cache_read, ok.output, ok.total, ok.requests], [0, 0, 0, 0, 0, 1]);
    assert.equal(r.totals.input, 1 + 3);
  });

  it("returns a plain-text table with the documented sections and thousands separators", async () => {
    const { root, dir } = twoModelFixture();
    const { table } = await run(root, dir);
    for (const s of ["By model", "By role and model", "Cache", "Rates", "claude-opus-4", "claude-sonnet-4", "ALL"]) {
      assert.ok(table.includes(s), `table lacks ${s}`);
    }
    assert.ok(table.includes("3,881"));
    assert.match(table, /files read: 2; API responses counted: 5; skipped: /);
  });
});

describe("sessionUsageReport: errors", () => {
  async function rejects(p, code) {
    await assert.rejects(p, (e) => {
      assert.ok(e instanceof SessionUsageError, `not a SessionUsageError: ${e}`);
      assert.equal(e.code, code);
      assert.equal(typeof e.agent_instruction, "string");
      assert.ok(e.agent_instruction.length > 20, "agent_instruction must be concrete");
      assert.ok(e.message.length > 0);
      return true;
    });
  }

  it("rejects a bad session id before touching the filesystem", async () => {
    const { root, dir } = mkRoot();
    for (const bad of ["../x", "", "not-a-uuid", `${SID}/..`, `${SID}\0`, undefined, 42]) {
      await rejects(sessionUsageReport({ transcriptDir: dir, sessionId: bad, allowedRoot: root }), "invalid_session_id");
    }
  });

  it("rejects a relative, empty, NUL-containing or over-long transcript dir", async () => {
    const { root } = mkRoot();
    for (const bad of ["proj", "./proj", "", "//host/share/x", "\\\\host\\share\\x", "\\\\?\\C:\\x", "\\\\.\\C:\\x",`${root}\0/proj`, path.join(root, "x".repeat(1100)), undefined, null, 7]) {
      await rejects(sessionUsageReport({ transcriptDir: bad, sessionId: SID, allowedRoot: root }), "invalid_transcript_dir");
    }
  });

  it("rejects a dir outside the allowed root, including .. traversal and a sibling with the same prefix", async () => {
    const { root, dir } = mkRoot();
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "ar-usage-other-"));
    roots.push(other);
    await rejects(run(root, other), "transcript_dir_not_allowed");
    await rejects(run(path.join(root, "proj"), root), "transcript_dir_not_allowed");
    await rejects(run(root, `${dir}${path.sep}..${path.sep}..`), "transcript_dir_not_allowed");
    const sibling = `${root}-sibling`;
    fs.mkdirSync(sibling);
    roots.push(sibling);
    await rejects(run(root, sibling), "transcript_dir_not_allowed");
  });

  it("the allowed root itself is accepted, and AGENT_RECALL_TRANSCRIPT_ROOT is honoured when allowedRoot is absent", async () => {
    const { root } = mkRoot();
    writeLines(mainFile(root), [row({ id: "a", usage: U(1, 0, 0, 1) })]);
    assert.equal((await run(root, root)).totals.requests, 1);
    const prev = process.env.AGENT_RECALL_TRANSCRIPT_ROOT;
    process.env.AGENT_RECALL_TRANSCRIPT_ROOT = root;
    try {
      assert.equal((await sessionUsageReport({ transcriptDir: root, sessionId: SID })).totals.requests, 1);
    } finally {
      if (prev === undefined) delete process.env.AGENT_RECALL_TRANSCRIPT_ROOT; else process.env.AGENT_RECALL_TRANSCRIPT_ROOT = prev;
    }
  });

  it("missing dir, unknown session, and a session with no usage rows each have their own code", async () => {
    const { root, dir } = mkRoot();
    await rejects(run(root, path.join(root, "nope")), "transcript_dir_not_found");
    await rejects(run(root, dir), "session_not_found");
    writeLines(mainFile(dir), [JSON.stringify({ message: { role: "user", content: "hi" } }), row({ id: "s", model: "<synthetic>", usage: U(1, 1, 1, 1) })]);
    await rejects(run(root, dir), "no_usage_rows");
  });

  it("errors never echo transcript contents", async () => {
    const { root, dir } = mkRoot();
    fs.writeFileSync(mainFile(dir), "SECRET-TRANSCRIPT-TEXT not json\n");
    await assert.rejects(run(root, dir), (e) => {
      assert.ok(!e.message.includes("SECRET-TRANSCRIPT-TEXT"));
      assert.ok(!e.agent_instruction.includes("SECRET-TRANSCRIPT-TEXT"));
      return e.code === "no_usage_rows";
    });
  });
});

describe("compactUsage / renderUsageSection", () => {
  it("compactUsage drops the table and paths and keeps totals, by_model, by_role_model, cache, overall rates + per-model peaks", async () => {
    const { root, dir } = twoModelFixture();
    const report = await run(root, dir);
    const c = compactUsage(report);
    assert.equal(c.session_id, SID);
    assert.deepEqual(c.totals, report.totals);
    assert.deepEqual(c.by_model, report.by_model);
    assert.deepEqual(c.by_role_model, report.by_role_model);
    assert.deepEqual(c.cache, report.cache);
    assert.deepEqual(c.rates.overall, report.rates.overall);
    assert.deepEqual(c.rates.per_model_peaks, [
      { model: "claude-opus-4", requests_per_min: 2, input_tokens_per_min: 115, output_tokens_per_min: 70 },
      { model: "claude-sonnet-4", requests_per_min: 1, input_tokens_per_min: 33, output_tokens_per_min: 15 },
    ]);
    const text = JSON.stringify(c);
    assert.ok(!("table" in c));
    assert.ok(!text.includes(dir) && !text.includes(root));
  });

  it("renderUsageSection contains the totals, the models and the cache split", async () => {
    const { root, dir } = twoModelFixture();
    const md = renderUsageSection(compactUsage(await run(root, dir)));
    for (const s of ["3,881", "3,600", "claude-opus-4", "claude-sonnet-4", "95.2%", SID]) assert.ok(md.includes(s), `section lacks ${s}\n${md}`);
    assert.ok(!/^## /m.test(md), "section body must not contain its own ## headings");
  });

  it("renderUsageSection re-sanitizes an untrusted compact object (no markdown/heading injection)", () => {
    const zero = { requests: 1, input: 1, cache_write: 0, cache_read: 0, output: 1, total: 2 };
    const md = renderUsageSection({
      session_id: "not-a-uuid\n## x",
      totals: zero,
      by_model: [{ model: "evil\n## Heading | x", ...zero }],
      by_role_model: [{ role: "sub-agent", model: "m", ...zero }],
      cache: { prompt_tokens: 1, cache_read_share: 0, cache_write_share: 0, uncached_share: 1 },
    });
    assert.ok(!/^## /m.test(md), md);
    assert.ok(!md.includes("not-a-uuid"));
  });
});
