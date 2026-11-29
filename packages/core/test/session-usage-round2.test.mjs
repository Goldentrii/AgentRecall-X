/**
 * session-usage-round2.test.mjs — exact averaging, model folding, walk/row caps, win32 string rules,
 * root too broad, model charset, safe-integer clamping. Synthetic fixtures only.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

const core = await import(new URL("../dist/index.js", import.meta.url).href);
const { sessionUsageReport, SessionUsageError, compactUsage, usageIsConsistent, validateTranscriptDirString } = core;

const SID = "11111111-2222-3333-4444-555555555555";
const made = [];
function mkRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-usage-r2-"));
  made.push(root);
  const dir = path.join(root, "proj");
  fs.mkdirSync(dir, { recursive: true });
  return { root, dir };
}
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const row = (id, ts, input = 1, model = "claude-opus-4", extra = {}) =>
  JSON.stringify({ ...(ts ? { timestamp: ts } : {}), ...extra, message: { ...(id ? { id } : {}), role: "assistant", model, usage: { input_tokens: input, output_tokens: 0 } } });
const mainFile = (dir) => path.join(dir, `${SID}.jsonl`);
const subDir = (dir) => path.join(dir, SID, "subagents");
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const run = (root, dir, limits, sid = SID) => sessionUsageReport({ transcriptDir: dir, sessionId: sid, allowedRoot: root }, limits);
async function codeOf(p) {
  try { await p; } catch (e) { assert.ok(e instanceof SessionUsageError, String(e)); return e; }
  assert.fail("expected a SessionUsageError");
}

describe("R1 averages divide by the exact window", () => {
  it("a non-round window (7.8073 min) gives the exact average; window_minutes alone is rounded", async () => {
    const { root, dir } = mkRoot();
    const t0 = Date.parse("2026-11-01T10:00:00Z");
    const t1 = Date.parse("2026-11-01T10:07:48.438Z");
    write(mainFile(dir), [row("a", "2026-11-01T10:00:00Z", 1_000_000), row("b", "2026-11-01T10:07:48.438Z", 0)].join("\n") + "\n");
    const r = await run(root, dir);
    const exact = (t1 - t0) / 60000;
    assert.equal(r.rates.window_minutes, 7.81);
    assert.equal(r.rates.overall.input_tokens_per_min.average, Math.round((1_000_000 / exact) * 100) / 100);
    assert.notEqual(r.rates.overall.input_tokens_per_min.average, Math.round((1_000_000 / 7.81) * 100) / 100, "must not use the rounded window");
    assert.equal(r.rates.overall.requests_per_min.average, Math.round((2 / exact) * 100) / 100);
  });
});

describe("R2 many models", () => {
  it("200 distinct models: fast, <= 50 rows everywhere, totals exact, rest folded into other", async () => {
    const { root, dir } = mkRoot();
    const main = [], sub = [];
    let expectedInput = 0;
    for (let i = 0; i < 200; i++) {
      const input = i + 1;
      expectedInput += input * 2;
      const ts = `2026-11-01T10:${String(i % 60).padStart(2, "0")}:00Z`;
      main.push(row(`m${i}`, ts, input, `model-${i}`));
      sub.push(row(`s${i}`, ts, input, `model-${i}`));
    }
    write(mainFile(dir), main.join("\n") + "\n");
    write(path.join(subDir(dir), "a.jsonl"), sub.join("\n") + "\n");
    const t = Date.now();
    const r = await run(root, dir);
    assert.ok(Date.now() - t < 5000, "must not be O(models x rows)");
    assert.equal(r.by_model.length, 50);
    assert.ok(r.by_model.some((m) => m.model === "other"));
    assert.equal(r.skipped.models_folded, 151);
    assert.equal(r.totals.requests, 400);
    assert.equal(r.totals.input, expectedInput);
    assert.equal(r.by_model.reduce((a, m) => a + m.total, 0), r.totals.total);
    assert.equal(r.by_model.reduce((a, m) => a + m.requests, 0), 400);
    assert.ok(r.by_role_model.length <= 50, `by_role_model ${r.by_role_model.length}`);
    assert.equal(r.by_role_model.reduce((a, m) => a + m.total, 0), r.totals.total);
    assert.ok(r.rates.per_model.length <= 50);
    const c = compactUsage(r);
    assert.ok(c.by_model.length <= 50 && c.by_role_model.length <= 50 && c.rates.per_model_peaks.length <= 50);
    assert.equal(usageIsConsistent(c), true);
    assert.match(r.table, /folded into one "other" row/);
  });
});

describe("R3 walk caps and non-regular files", () => {
  it("the directory-visit cap truncates the walk", async () => {
    const { root, dir } = mkRoot();
    write(mainFile(dir), row("m", "2026-11-01T10:00:00Z"));
    for (const d of ["d1", "d2", "d3", "d4", "d5"]) write(path.join(subDir(dir), d, "x.jsonl"), row(`s-${d}`, "2026-11-01T10:00:00Z"));
    const r = await run(root, dir, { maxDirs: 3 });
    assert.equal(r.skipped.truncated, true);
    assert.ok(r.files_read < 6);
    assert.equal((await run(root, dir)).skipped.truncated, false);
  });

  it("the file cap stops the whole walk across directories, not just one loop", async () => {
    const { root, dir } = mkRoot();
    write(mainFile(dir), row("m", "2026-11-01T10:00:00Z"));
    for (const d of ["a", "b", "c"]) for (const f of ["1", "2"]) write(path.join(subDir(dir), d, `${f}.jsonl`), row(`s-${d}${f}`, "2026-11-01T10:00:00Z"));
    const r = await run(root, dir, { maxFiles: 3 });
    assert.equal(r.files_read, 4); // main + exactly 3
    assert.equal(r.skipped.truncated, true);
  });

  it("a FIFO where the main transcript should be is not read (no hang): session_not_found", async (t) => {
    const { root, dir } = mkRoot();
    try { execFileSync("mkfifo", [mainFile(dir)]); } catch { t.skip("mkfifo not available"); return; }
    const e = await codeOf(run(root, dir));
    assert.equal(e.code, "session_not_found");
  });
});

describe("R4 win32 / UNC string rules (pure string checks, platform injectable)", () => {
  const ok = (p, platform) => assert.equal(validateTranscriptDirString(p, platform), p);
  const bad = (p, platform) => assert.throws(() => validateTranscriptDirString(p, platform), (e) => e instanceof SessionUsageError && e.code === "invalid_transcript_dir", `${platform}: ${JSON.stringify(p)}`);

  it("win32: drive paths pass; any two leading separators fail; trailing dot/space segments and ':' after the drive fail", () => {
    ok("C:\\Users\\me\\.claude\\projects\\C--Users-me-app", "win32");
    ok("C:/Users/me/proj", "win32");
    ok("C:\\Users\\..\\x\\.\\y", "win32");
    for (const p of ["\\\\host\\share", "\\/host/share", "/\\host/share", "//host/share", "\\\\?\\C:\\x", "\\\\.\\C:\\x"]) bad(p, "win32");
    for (const p of ["C:\\Users\\me\\proj.", "C:\\Users\\me \\x", "C:\\Users\\me\\proj \\x", "C:\\Users\\me\\x:stream", "C:\\Users\\me\\x::$DATA"]) bad(p, "win32");
  });

  it("posix: legitimate names with trailing dots, spaces and colons still pass; two leading separators still fail", () => {
    ok("/home/me/proj.", "linux");
    ok("/home/me/x ", "linux");
    ok("/home/me/a:b", "linux");
    ok("/home/me/.claude/projects/-home-me-app", "linux");
    for (const p of ["//host/share", "/\\host", "\\\\host", "relative/path", "", "C:\\x"]) bad(p, "linux");
  });

  it("the default platform is the running one (no platform argument)", () => {
    const here = path.join(os.tmpdir(), "x");
    assert.equal(validateTranscriptDirString(here), here);
  });
});

describe("R5/R6 row cap and anonymous rows", () => {
  it("stops counting after maxRows distinct responses and flags truncated; existing ids may still be replaced", async () => {
    const { root, dir } = mkRoot();
    write(mainFile(dir), [row("a", null, 1), row("b", null, 2), row("c", null, 4), row("d", null, 8), row("a", null, 16)].join("\n") + "\n");
    const r = await run(root, dir, { maxRows: 3 });
    assert.equal(r.totals.requests, 3);
    assert.equal(r.skipped.truncated, true);
    assert.equal(r.totals.input, 16 + 2 + 4, "d dropped, a replaced by its last occurrence");
    assert.equal((await run(root, dir)).skipped.truncated, false);
  });

  it("rows with no id are counted individually and never collide with a transcript id that looks like the old fallback key", async () => {
    const { root, dir } = mkRoot();
    write(mainFile(dir), [row(null, null, 1), row(null, null, 2), row("anonymous:0", null, 4), row("anonymous:1", null, 8)].join("\n") + "\n");
    const r = await run(root, dir);
    assert.equal(r.totals.requests, 4);
    assert.equal(r.totals.input, 15);
  });
});

describe("R7 root too broad", () => {
  it("a filesystem root as the allowed root is refused with a user-directed instruction", async () => {
    const { dir } = mkRoot();
    const fsRoot = path.parse(os.tmpdir()).root;
    const e = await codeOf(sessionUsageReport({ transcriptDir: dir, sessionId: SID, allowedRoot: fsRoot }));
    assert.equal(e.code, "transcript_root_too_broad");
    assert.match(e.agent_instruction, /Tell the user/);
    assert.match(e.agent_instruction, /Do not retry with other paths/);
  });
});

describe("R8 model charset", () => {
  it("real ids survive; Bedrock-style ids lose ':' and path-like characters", async () => {
    const { root, dir } = mkRoot();
    const models = ["claude-opus-4-5-20251101", "claude-sonnet-4-5[1m]", "us.anthropic.claude-3-5-sonnet-20241022-v2:0", "vendor/model@x", "<synthetic>"];
    write(mainFile(dir), models.map((m, i) => row(`m${i}`, "2026-11-01T10:00:00Z", 1, m)).join("\n") + "\n");
    const r = await run(root, dir);
    assert.deepEqual(r.by_model.map((m) => m.model).sort(), ["claude-opus-4-5-20251101", "claude-sonnet-4-5[1m]", "us.anthropic.claude-3-5-sonnet-20241022-v20", "vendormodelx"].sort());
    assert.equal(r.skipped.synthetic, 1);
  });
});

describe("R10 safe-integer clamping", () => {
  it("token totals above Number.MAX_SAFE_INTEGER clamp consistently; every figure of compactUsage stays safe and consistent", async () => {
    const { root, dir } = mkRoot();
    const big = 9_000_000_000_000_000; // below MAX_SAFE_INTEGER (9_007_199_254_740_991) on its own
    write(mainFile(dir), [row("a", "2026-11-01T10:00:00Z", big), row("b", "2026-11-01T10:00:10Z", big), row("c", "2026-11-01T10:00:20Z", big, "other-model")].join("\n") + "\n");
    const r = await run(root, dir);
    assert.equal(r.totals.input, Number.MAX_SAFE_INTEGER);
    const c = compactUsage(r);
    const walk = (v, p = "") => {
      if (typeof v === "number") {
        assert.ok(Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER, `${p}=${v}`);
      } else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, `${p}.${k}`);
    };
    walk(c);
    for (const t of [c.totals, ...c.by_model, ...c.by_role_model]) {
      for (const k of ["requests", "input", "cache_write", "cache_read", "output", "total"]) assert.ok(Number.isSafeInteger(t[k]), `${k}=${t[k]}`);
    }
    assert.equal(usageIsConsistent(c), true);
  });
});
