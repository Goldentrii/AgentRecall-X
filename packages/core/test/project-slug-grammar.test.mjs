/**
 * project-slug-grammar.test.mjs — ONE project-slug grammar for local and hosted (B1, 2026-11-27).
 *
 * Before: the local validator (`isValidProjectSlug`) had no charset or length limit, the local
 * sanitizer capped at 100 and kept `.md`, and the hosted grammar `[a-z0-9][a-z0-9_-]{0,63}` was
 * copy-pasted three times. Effects seen on a real store: space-separated list strings became
 * 95-char project dirs and cwd-allowlist entries; `…-notes.md` was unreadable (resolve vs sanitize
 * mismatch); hosted import silently dropped AgentRecall / Novada / APQC-Process-Automation.
 *
 * What must hold now:
 *  1. `PROJECT_SLUG_RE` is defined once (drift guard below) and every `normalizeProjectSlug` output
 *     matches it — for ANY input, including CJK (property test).
 *  2. `isValidProjectSlug` rejects list strings and >64-byte names, and an explicit write with one
 *     creates no directory and no cwd-allowlist entry.
 *  3. Existing non-conforming directories stay readable and are never renamed (read-compat).
 */
import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as url from "node:url";

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "../../..");
const TEST_ROOT = path.join(os.tmpdir(), "ar-slug-grammar-" + process.pid + "-" + Date.now());
const WORK = path.join(os.tmpdir(), "ar-slug-grammar-work-" + process.pid + "-" + Date.now());

const LIST_96 = "agentrecall-auto-tchin-talk-novada-mcp-novada-test-engineering-pareto-loop-plywood-prismma-vault";
const LIST_95 = "auto-novada-mcp-agentrecall-plywood-tchin-talk-novada-mcp-funnel-novada-test-engineering-novada";

let core;
let sanitize;

before(async () => {
  process.env.AGENT_RECALL_ROOT = TEST_ROOT;
  core = await import("../dist/index.js");
  sanitize = await import("../dist/storage/sanitize.js");
  core.setRoot(TEST_ROOT);
});

after(() => {
  core.resetRoot?.();
  delete process.env.AGENT_RECALL_ROOT;
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  fs.rmSync(WORK, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
describe("normalizeProjectSlug — the table (real store names included)", () => {
  const TABLE = [
    ["AgentRecall", "agentrecall"],
    ["Novada", "novada"],
    ["APQC-Process-Automation", "apqc-process-automation"],
    ["acme-quarterly-notes.md", "acme-quarterly-notes"],
    ["foo.MD", "foo"],
    [LIST_96, "agentrecall-auto-tchin-talk-novada-mcp-novada-test-engineering"],
    [LIST_95, "auto-novada-mcp-agentrecall-plywood-tchin-talk-novada-mcp"],
    ["agentrecall auto tchin-talk novada-mcp", "agentrecall-auto-tchin-talk-novada-mcp"],
    ["Bad Slug", "bad-slug"],
    ["-x", "x"],
    ["my_proj", "my-proj"],
    ["already-ok", "already-ok"],
    ["", "unnamed"],
  ];
  for (const [input, want] of TABLE) {
    it(`${JSON.stringify(input).slice(0, 40)} → ${want}`, () => {
      const got = sanitize.normalizeProjectSlug(input);
      assert.equal(got, want);
      assert.ok(sanitize.PROJECT_SLUG_RE.test(got), `${got} must match PROJECT_SLUG_RE`);
    });
  }

  it("a pure-CJK name gets a content-hashed, grammar-conforming fallback", () => {
    const got = sanitize.normalizeProjectSlug("项目");
    assert.match(got, /^unnamed-[0-9a-f]{8}$/);
    assert.notEqual(got, sanitize.normalizeProjectSlug("记忆"), "distinct inputs never collide");
  });

  it("sanitizeProject (the dir-name sanitizer) IS normalizeProjectSlug: 64-byte cap, .md stripped", () => {
    for (const [input] of TABLE) assert.equal(core.sanitizeProject(input), sanitize.normalizeProjectSlug(input), input);
    assert.ok(Buffer.byteLength(core.sanitizeProject("a".repeat(300))) <= 64);
  });

  it("canonicalPath's project segment uses the same grammar (no second 100-byte cap)", () => {
    for (const project of ["AgentRecall", "foo.md", LIST_96]) {
      const p = core.canonicalPath({ scope: "project", project, type: "semantic", temporal: "2026-11-27", slug: "x" });
      assert.equal(p.split("/")[1], core.sanitizeProject(project), project);
    }
  });

  it("PROJECT_SLUG_RE boundaries: 64 chars ok, 65 not; must start [a-z0-9]; no uppercase", () => {
    const re = sanitize.PROJECT_SLUG_RE;
    assert.equal(sanitize.PROJECT_SLUG_MAX_BYTES, 64);
    assert.ok(re.test("a".repeat(64)));
    assert.ok(!re.test("a".repeat(65)));
    assert.ok(re.test("my_proj-1"));
    for (const bad of ["_x", "-x", "AgentRecall", "a.b", "a b", "", "项目"]) assert.ok(!re.test(bad), bad);
    assert.equal(core.PROJECT_SLUG_RE, re, "core re-exports the same object");
  });
});

// ---------------------------------------------------------------------------
describe("isValidProjectSlug — charset + byte cap on top of the old rules", () => {
  it("rejects list strings, >64-byte names, non-ASCII, and anything whose NORMALIZED form is reserved", () => {
    for (const bad of [
      "agentrecall auto tchin-talk novada-mcp", // space-separated list string
      "agentrecall\nnovada-mcp", // newline-separated list
      "a".repeat(65), // 65 bytes
      LIST_96, // already-dashed, but over the cap
      "my项目", // non-ASCII
      "auto-", // normalizes to the "auto" sentinel
      "phase_1", // normalizes to deny-listed "phase-1"
      "foo.MD", // .md suffix, any case
      "0123abcd_0123_0123_0123_0123456789ab", // normalizes to a UUID
      "_archived_Downloads", ".hidden", "../x", "a/b", "1234", "", "auto", "default",
    ]) {
      assert.equal(core.isValidProjectSlug(bad), false, JSON.stringify(bad));
    }
  });

  it("still accepts what it accepted before for real projects (case is preserved; dirs normalize on write)", () => {
    for (const good of ["AgentRecall", "Novada", "APQC-Process-Automation", "novada-mcp", "my_proj", "a.b", "a".repeat(64), "prismma-web"]) {
      assert.equal(core.isValidProjectSlug(good), true, good);
    }
  });

  it("projectSlugProblem names the rule that failed (null for a valid slug)", () => {
    assert.equal(core.projectSlugProblem("AgentRecall"), null);
    assert.match(core.projectSlugProblem("a b"), /charset/);
    assert.match(core.projectSlugProblem("a".repeat(65)), /64 bytes/);
    assert.match(core.projectSlugProblem("x.md"), /\.md/);
  });

  // Seeded PRNG so a failure is reproducible.
  function prng(seed) {
    let s = seed >>> 0;
    return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
  }
  const ALPHABET = [
    ..."abcxyzABCXYZ0123456789", "-", "_", ".", " ", "\t", "/", "\\", "..", ".md", ".MD",
    "项", "目", "记", "忆", "é", "é", "İ", "ß", "🙂", "\u0000", "auto", "test", "default",
  ];

  const SAFE = [..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_."];

  it("property (1000 random inputs incl. CJK): normalize always conforms and is idempotent; valid ⇒ normalize(x) conforms AND is valid", () => {
    const rnd = prng(20261127);
    let validSeen = 0;
    for (let i = 0; i < 1000; i++) {
      const len = Math.floor(rnd() * 40);
      const alpha = rnd() < 0.5 ? SAFE : ALPHABET; // half slug-shaped, half hostile (CJK, emoji, separators…)
      let x = "";
      for (let k = 0; k < len; k++) x += alpha[Math.floor(rnd() * alpha.length)];
      if (rnd() < 0.1) x = x.repeat(1 + Math.floor(rnd() * 5)); // push some over 64 bytes
      const n = sanitize.normalizeProjectSlug(x);
      assert.ok(sanitize.PROJECT_SLUG_RE.test(n), `normalize(${JSON.stringify(x)}) = ${JSON.stringify(n)} does not conform`);
      assert.equal(sanitize.normalizeProjectSlug(n), n, `not idempotent on ${JSON.stringify(x)}`);
      if (core.isValidProjectSlug(x)) {
        validSeen++;
        assert.ok(core.isValidProjectSlug(n), `valid ${JSON.stringify(x)} normalized to invalid ${JSON.stringify(n)}`);
      }
    }
    assert.ok(validSeen > 50, `the generator must exercise the valid branch (saw ${validSeen})`);
  });
});

// ---------------------------------------------------------------------------
describe("resolveProject — a rejected slug creates no directory and no cwd-allowlist entry", () => {
  let originalCwd;
  const projectsDir = () => path.join(TEST_ROOT, "projects");
  const allowlists = () => {
    const out = [];
    const walk = (d) => {
      if (!fs.existsSync(d)) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name === "cwd-allowlist.json") out.push(path.relative(TEST_ROOT, p));
      }
    };
    walk(TEST_ROOT);
    return out;
  };

  before(() => { originalCwd = process.cwd(); });
  after(() => { process.chdir(originalCwd); });
  beforeEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(projectsDir(), { recursive: true, force: true });
    fs.rmSync(WORK, { recursive: true, force: true });
    // A recognizable project root, so a VALID explicit slug would register this cwd.
    fs.mkdirSync(WORK, { recursive: true });
    fs.writeFileSync(path.join(WORK, "package.json"), "{}");
  });

  for (const [label, slug] of [
    ["space-separated list string", "agentrecall auto tchin-talk novada-mcp novada-test-engineering"],
    ["65-byte slug", "b".repeat(65)],
  ]) {
    it(`${label}: throws, no dir, no allowlist`, async () => {
      process.chdir(WORK);
      await assert.rejects(core.resolveProject(slug), /Invalid project slug/);
      await core.flushAllBookkeeping?.();
      const entries = fs.existsSync(projectsDir()) ? fs.readdirSync(projectsDir()) : [];
      assert.deepEqual(entries, [], `no project dir may be created, got ${entries.join(", ")}`);
      assert.deepEqual(allowlists(), []);
    });
  }

  it("an auto-DETECTED name that only breaks the shape rules normalizes (old dir kept); a non-project name still stages", async () => {
    const prev = process.env.AGENT_RECALL_PROJECT;
    try {
      process.env.AGENT_RECALL_PROJECT = "My Project";
      assert.equal(await core.resolveProject("auto"), "my-project", "same directory the pre-B1 sanitizer produced");
      process.env.AGENT_RECALL_PROJECT = "项目"; // no ASCII letter: not a project name
      assert.equal(await core.resolveProject("auto"), "_unclaimed");
      process.env.AGENT_RECALL_PROJECT = "_hidden thing"; // identity rule: stays staged
      assert.equal(await core.resolveProject("auto"), "_unclaimed");
    } finally {
      if (prev === undefined) delete process.env.AGENT_RECALL_PROJECT; else process.env.AGENT_RECALL_PROJECT = prev;
    }
    await core.flushAllBookkeeping();
    assert.deepEqual(allowlists(), [], "auto resolution never registers a cwd");
  });

  it("mirror: a valid explicit slug from the same cwd DOES register it (the probe can see a registration)", async () => {
    process.chdir(WORK);
    assert.equal(await core.resolveProject("valid-proj"), "valid-proj");
    await core.flushAllBookkeeping?.();
    assert.deepEqual(allowlists(), [path.join("projects", "valid-proj", "palace", "cwd-allowlist.json")]);
  });
});

// ---------------------------------------------------------------------------
describe("read-compat — existing non-conforming dirs stay readable, nothing is renamed", () => {
  const projectsDir = () => path.join(TEST_ROOT, "projects");
  const seed = (name) => {
    const j = path.join(projectsDir(), name, "journal");
    fs.mkdirSync(j, { recursive: true });
    fs.writeFileSync(path.join(j, "2026-11-01--note.md"), `# ${name}\n`);
  };

  beforeEach(() => { fs.rmSync(projectsDir(), { recursive: true, force: true }); });

  it("an existing 'foo.md' dir resolves by its own exact name; a VALID name never routes into it (review MEDIUM-1)", async () => {
    seed("foo.md");
    assert.equal(await core.resolveProject("foo.md"), "foo.md", "explicit legacy name still resolves (existing dir)");
    const want = path.join(projectsDir(), "foo.md", "journal");
    assert.equal(core.journalDir("foo.md"), want);
    assert.ok(core.journalDirs("foo.md").includes(want));
    assert.equal(core.journalDir("foo"), path.join(projectsDir(), "foo", "journal"), "valid 'foo' gets its own dir, never the invalid foo.md one");
    assert.deepEqual(fs.readdirSync(projectsDir()), ["foo.md"], "never renamed; path builders create nothing");
  });

  it("mirror (review MEDIUM-1): a valid explicit write beside a foo.md dir registers the cwd under foo, and auto-detection round-trips to foo", async () => {
    seed("foo.md");
    const work = WORK + "-md";
    fs.rmSync(work, { recursive: true, force: true });
    fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(path.join(work, "package.json"), "{}");
    const prevCwd = process.cwd();
    const prevEnv = process.env.AGENT_RECALL_PROJECT;
    delete process.env.AGENT_RECALL_PROJECT;
    try {
      process.chdir(work);
      assert.equal(await core.resolveProject("foo"), "foo");
      await core.flushAllBookkeeping();
      assert.ok(!fs.existsSync(path.join(projectsDir(), "foo.md", "palace", "cwd-allowlist.json")), "never registered under the invalid foo.md dir");
      assert.equal(await core.resolveProject("auto"), "foo", "auto resolves back to foo, not _unclaimed");
    } finally {
      process.chdir(prevCwd);
      if (prevEnv !== undefined) process.env.AGENT_RECALL_PROJECT = prevEnv;
      fs.rmSync(work, { recursive: true, force: true });
    }
  });

  it("mirror (re-review LOW): the HIGH class over 64 bytes — a stale pre-v2 'My_Long_…' fork never beats the v2 'my-long-…' dir", () => {
    const V2 = "my-long-project-name-that-goes-well-beyond-the-sixty-four-byte-cap-x";
    const OLD = "My_Long_Project_Name_That_Goes_Well_Beyond_The_Sixty_Four_Byte_Cap_X";
    assert.ok(Buffer.byteLength(V2) > 64 && Buffer.byteLength(V2) <= 100);
    const pick = (raw) => core.pickProjectDirEntry(core.sanitizeProject(raw), [OLD, V2], raw)?.picked ?? null;
    assert.equal(pick(OLD), V2, "raw stale fork name → the v2 dir");
    assert.equal(pick(core.sanitizeProject(V2)), V2, "normalized slug → the v2 dir, not the lexicographically-first stale fork");
    assert.equal(pick(V2), V2, "the v2 name reaches its own dir");
    seed(OLD);
    seed(V2);
    assert.equal(core.journalDir(OLD), path.join(projectsDir(), V2, "journal"));
    assert.equal(core.journalDir(core.sanitizeProject(V2)), path.join(projectsDir(), V2, "journal"));
  });

  it("mirror (review HIGH): a stale pre-v2 'my_proj' dir never steals reads/writes from the live 'my-proj' dir", () => {
    seed("my-proj");
    seed("my_proj");
    seed("My_Proj2");
    seed("my-proj2");
    assert.equal(core.journalDir("my_proj"), path.join(projectsDir(), "my-proj", "journal"));
    assert.equal(core.journalDir("my-proj"), path.join(projectsDir(), "my-proj", "journal"));
    assert.equal(core.journalDir("My_Proj2"), path.join(projectsDir(), "my-proj2", "journal"));
  });

  it("a .md dir and its -md twin: each name reaches its own dir", () => {
    seed("acme-quarterly-notes.md");
    seed("acme-quarterly-notes-md");
    assert.equal(core.journalDir("acme-quarterly-notes.md"), path.join(projectsDir(), "acme-quarterly-notes.md", "journal"));
    assert.equal(core.journalDir("acme-quarterly-notes-md"), path.join(projectsDir(), "acme-quarterly-notes-md", "journal"));
  });

  it("a legacy >64-char dir and a mixed-case dir stay readable; explicit legacy names skip allowlist registration", async () => {
    seed(LIST_96);
    seed("AgentRecall");
    assert.equal(await core.resolveProject(LIST_96), LIST_96);
    await core.flushAllBookkeeping();
    assert.ok(!fs.existsSync(path.join(projectsDir(), LIST_96, "palace", "cwd-allowlist.json")), "a legacy invalid name is never registered");
    assert.equal(core.journalDir(LIST_96), path.join(projectsDir(), LIST_96, "journal"));
    assert.equal(core.journalDir("agentrecall"), path.join(projectsDir(), "AgentRecall", "journal"));
    assert.deepEqual(fs.readdirSync(projectsDir()).sort(), ["AgentRecall", LIST_96].sort());
  });

  it("pickProjectDirEntry: legacy raw name wins only when it is not a mere case variant (F1 convergence kept)", () => {
    const pick = (sanitized, entries, raw) => core.pickProjectDirEntry(sanitized, entries, raw)?.picked ?? null;
    assert.equal(pick("foo", ["foo", "foo.md"], "foo.md"), "foo.md");
    assert.equal(pick("foo", ["foo", "foo.md"], "foo"), "foo");
    assert.equal(pick("foo", ["foo.md"], "FOO"), null, "a valid name never lands in a .md dir (MEDIUM-1)");
    assert.equal(pick("my-proj", ["my_proj"], "my_proj"), "my_proj", "an underscore legacy dir is reachable when it is the only one");
    // review HIGH: the raw-name tier is ONLY for names B1 made invalid (.md, >64 B); a valid raw
    // name keeps exact-slug-first, so a stale pre-v2 spelling never beats the live dir.
    assert.equal(pick("my-proj", ["my-proj", "my_proj"], "my_proj"), "my-proj");
    assert.equal(pick("my-proj", ["my-proj", "My_Proj"], "My_Proj"), "my-proj");
    assert.equal(pick(core.sanitizeProject(LIST_96), [LIST_96, core.sanitizeProject(LIST_96)], LIST_96), LIST_96, ">64 B raw name still reaches its own dir");
    // F1: on a case-sensitive fs with BOTH variants, every caller converges on the exact lowercase dir.
    assert.equal(pick("agentrecall", ["AgentRecall", "agentrecall"], "AgentRecall"), "agentrecall");
    // Reserved namespace is never matched through normalization.
    assert.equal(pick("archived-downloads", ["_archived_Downloads"], "archived-downloads"), null);
    assert.equal(pick("x", [".x"], ".x"), null);
  });
});

// ---------------------------------------------------------------------------
describe("drift guard — the slug grammar is defined in exactly one source place", () => {
  const LITERAL = "[a-z0-9][a-z0-9_-]{0,63}";
  function files(dir, exts) {
    const out = [];
    if (!fs.existsSync(dir)) return out;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== "node_modules" && e.name !== "dist") out.push(...files(p, exts)); }
      else if (exts.some((x) => e.name.endsWith(x))) out.push(p);
    }
    return out;
  }
  const scanned = () => [
    ...fs.readdirSync(path.join(REPO, "packages")).flatMap((pkg) => files(path.join(REPO, "packages", pkg, "src"), [".ts", ".mts", ".js", ".mjs"])),
    ...files(path.join(REPO, "meta", "scripts"), [".mjs", ".js", ".ts"]),
  ];

  it(`the literal ${LITERAL} appears once, in core/src/storage/sanitize.ts`, () => {
    const hits = [];
    for (const f of scanned()) {
      const n = fs.readFileSync(f, "utf8").split(LITERAL).length - 1;
      if (n > 0) hits.push(`${path.relative(REPO, f)} ×${n}`);
    }
    assert.deepEqual(hits, [path.join("packages", "core", "src", "storage", "sanitize.ts") + " ×1"]);
  });

  // review LOW: a byte-for-byte literal check misses a reworded copy ([-a-z0-9_]{0,63}, {1,64}).
  // Every {0,63} / {1,64} quantifier outside sanitize.ts must be a known NON-slug use (a row here).
  const NON_SLUG_QUANTIFIERS = [
    ["packages/core/src/storage/content-guard.ts", "([^/\\s:@\"\\\\]{1,64})", "URL userinfo (credential scrubber; L2 keeps it inside a JSON string)"],
    ["packages/core/src/storage/content-guard.ts", "-----BEGIN\\s{1,64}", "whitespace run in a PEM header (L2: every scrub quantifier bounded)"],
    ["packages/core/src/storage/content-guard.ts", "bearer[ \\t]{1,64}", "whitespace run after 'bearer' (L2: every scrub quantifier bounded)"],
    ["packages/core/src/storage/content-guard.ts", "([A-Za-z0-9._%+-]{1,64})@", "e-mail local part (RFC 5321 limit)"],
    ["packages/mcp-server/src/http/legal.ts", "[A-Za-z0-9._%+-]{1,64}@", "e-mail local part (RFC 5321 limit)"],
    ["packages/mcp-server/src/http/tar-import.ts", "WRAPPER_RE = /^agentrecall-[A-Za-z0-9_-]{1,64}$/", "download wrapper dir agentrecall-<uid>"],
    ["packages/core/src/tools-logic/ingest-craft.ts", "SOP_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;", "agent-craft SOP id (not a project slug)"],
  ];
  it("every {0,63} / {1,64} quantifier outside sanitize.ts is an allowlisted non-slug use", () => {
    const unknown = [];
    for (const f of scanned()) {
      const rel = path.relative(REPO, f).split(path.sep).join("/");
      if (rel === "packages/core/src/storage/sanitize.ts") continue;
      fs.readFileSync(f, "utf8").split("\n").forEach((line, i) => {
        if (!/\{0,63\}|\{1,64\}/.test(line)) return;
        if (NON_SLUG_QUANTIFIERS.some(([file, needle]) => file === rel && line.includes(needle))) return;
        unknown.push(`${rel}:${i + 1}: ${line.trim().slice(0, 120)}`);
      });
    }
    assert.deepEqual(unknown, [], "a new slug-length regex? import PROJECT_SLUG_RE from core instead (or add a NON_SLUG row with the reason)");
  });

  // L1 (round 2, v3.6.0): 3.6.0 added a fourth copy (project.ts TENANT_SLUG_RE). A copy is a regex that
  // BEHAVES like PROJECT_SLUG_RE, however it is spelled — so compile every anchored regex literal in src and
  // compare it with the shared one on a probe battery (boundaries + seeded random slug-shaped strings).
  const SLUG_PROBES = (() => {
    const fixed = ["", "a", "0", "a".repeat(63), "a".repeat(64), "a".repeat(65), "my_proj", "my-proj", "x-1", "0abc",
      "-a", "_a", ".a", "A", "aB", "a.b", "a b", "a/b", "a\nb", "ab-", "a__", "9-9", "z".repeat(40), "abc", "ab"];
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const CH = "abcxyz019_-.A ";
    for (let i = 0; i < 400; i++) {
      const len = Math.floor(rnd() * 70);
      let t = "";
      for (let j = 0; j < len; j++) t += CH[Math.floor(rnd() * CH.length)];
      fixed.push(t);
    }
    return fixed;
  })();
  const REGEX_LITERAL = /\/\^((?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+)\$\/([dgimsuy]*)/g;
  it("no regex in src outside sanitize.ts behaves like PROJECT_SLUG_RE (a reworded copy counts)", () => {
    const shared = sanitize.PROJECT_SLUG_RE;
    const copies = [];
    const seen = new Set();
    for (const f of scanned()) {
      const rel = path.relative(REPO, f).split(path.sep).join("/");
      seen.add(rel);
      if (rel === "packages/core/src/storage/sanitize.ts") continue;
      for (const m of fs.readFileSync(f, "utf8").matchAll(REGEX_LITERAL)) {
        let re;
        try { re = new RegExp("^" + m[1] + "$", m[2].replace(/[gy]/g, "")); } catch { continue; }
        if (SLUG_PROBES.every((p) => re.test(p) === shared.test(p))) copies.push(`${rel}: ${m[0]}`);
      }
    }
    // The scanner itself must reach the files that held copies (a guard that scans nothing is green forever).
    for (const must of ["packages/core/src/storage/project.ts", "packages/core/src/types.ts",
      "packages/mcp-server/src/http/tenant-paths.ts", "packages/mcp-server/src/http/trial.ts"]) assert.ok(seen.has(must), `drift guard does not scan ${must}`);
    assert.deepEqual(copies, [], "import PROJECT_SLUG_RE from core instead of re-declaring the slug grammar");
  });

  it("the behavioural guard does catch a reworded copy (the probe can see one)", () => {
    const shared = sanitize.PROJECT_SLUG_RE;
    for (const copy of [/^[a-z0-9][a-z0-9_-]{0,63}$/, /^[0-9a-z][-_0-9a-z]{0,63}$/, /^(?=[a-z0-9])[a-z0-9_-]{1,64}$/]) {
      assert.ok(SLUG_PROBES.every((p) => copy.test(p) === shared.test(p)), String(copy));
    }
    for (const notCopy of [/^[a-z0-9][a-z0-9-]{2,39}$/, /^[a-z0-9][a-z0-9_-]{0,62}$/, /^[a-z0-9][a-z0-9._-]{0,63}$/]) {
      assert.ok(!SLUG_PROBES.every((p) => notCopy.test(p) === shared.test(p)), String(notCopy));
    }
  });

  it("no second implementation of isValidProjectSlug (the meta cleanup script imports core's)", () => {
    const defs = scanned().filter((f) => /function\s+isValidProjectSlug\b/.test(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(REPO, f));
    assert.deepEqual(defs, [path.join("packages", "core", "src", "storage", "project.ts")]);
  });
});

// ---------------------------------------------------------------------------
describe("review MEDIUM-2 — every detector maps a detected name through ONE helper (slugForDetectedName)", () => {
  const LONG = "long-detected-project-name-that-is-well-over-sixty-four-bytes-in-total-x";
  // [detected name, expected slug or null, on-disk dir an old store would have for it (null = none)]
  const TABLE = [
    ["AgentRecall", "AgentRecall", "AgentRecall"],
    ["My App", "my-app", "my-app"],
    [LONG, null, LONG], // expected filled below: the 64-byte normalized form
    ["foo.md", null, null],
    ["项目", null, null],
    ["test", null, null],
  ];
  const expectOf = (name, want) => (name === LONG ? core.normalizeProjectSlug(LONG) : want);
  const projectsDir = () => path.join(TEST_ROOT, "projects");
  let wm;

  before(async () => { wm = await import("../dist/storage/working-memory.js"); });
  beforeEach(() => { fs.rmSync(projectsDir(), { recursive: true, force: true }); });

  it("slugForDetectedName: valid → itself; shape-only → normalized; anything else → null", () => {
    assert.ok(Buffer.byteLength(LONG) > 64);
    for (const [name, want] of TABLE) assert.equal(core.slugForDetectedName(name), expectOf(name, want), name);
  });

  for (const [name, want, dir] of TABLE) {
    it(`all detectors agree on ${JSON.stringify(name).slice(0, 30)}`, async () => {
      const expected = expectOf(name, want);
      if (dir) fs.mkdirSync(path.join(projectsDir(), dir, "journal"), { recursive: true });

      // 1. resolveProject("auto") via the env override (MCP / CLI path)
      const prev = process.env.AGENT_RECALL_PROJECT;
      process.env.AGENT_RECALL_PROJECT = name;
      try {
        assert.equal(await core.resolveProject("auto"), expected ?? "_unclaimed", "resolveProject");
      } finally {
        if (prev === undefined) delete process.env.AGENT_RECALL_PROJECT; else process.env.AGENT_RECALL_PROJECT = prev;
      }

      // 2. working-memory cwd guess (orphan rescue, live continuity line)
      assert.equal(wm.guessSlugFromWmLines([{ cwd: `/Users/u/Projects/${name}`, prompt: "x" }]), expected, "guessSlugFromWmLines");

      // 3. hook-end transcript resolution (claim-not-generate: an existing dir is required to claim)
      const head = [1, 2, 3].map(() => JSON.stringify({ type: "user", cwd: `/Users/u/Projects/${name}`, message: { content: "hi" } })).join("\n");
      const got = core.resolveSessionProject(head, "");
      assert.equal(got.slug, expected && dir ? expected : "auto", "resolveSessionProject");
    });
  }

  it("session-start's live-line cwd fallback uses the same helper (no private isValidProjectSlug gate)", () => {
    const src = fs.readFileSync(path.join(REPO, "packages", "core", "src", "tools-logic", "session-start.ts"), "utf8");
    assert.match(src, /slugForDetectedName\(cwdBase\)/);
    assert.doesNotMatch(src, /isValidProjectSlug\(cwdBase\)/);
  });
});

// ---------------------------------------------------------------------------
describe("review LOW — an explicit shape-only slug says which slug to use", () => {
  const projectsDir = () => path.join(TEST_ROOT, "projects");
  beforeEach(() => { fs.rmSync(projectsDir(), { recursive: true, force: true }); });

  it('"My Project" with projects/my-project on disk: still throws, and names "my-project"', async () => {
    fs.mkdirSync(path.join(projectsDir(), "my-project"), { recursive: true });
    await assert.rejects(core.resolveProject("My Project"), (e) => /Invalid project slug/.test(e.message) && /Use "my-project"\./.test(e.message));
  });

  it("mirror (re-review MEDIUM): the nightly list string beside the 96-char junk dir is rejected with NO hint", async () => {
    fs.mkdirSync(path.join(projectsDir(), LIST_96, "palace"), { recursive: true });
    const listString = "agentrecall auto tchin-talk novada-mcp novada-test-engineering pareto-loop plywood prismma-vault";
    assert.equal(core.normalizeProjectSlug(listString), core.sanitizeProject(LIST_96), "it normalizes onto the junk dir's slug");
    await assert.rejects(core.resolveProject(listString), (e) => /Invalid project slug/.test(e.message) && !/Use "/.test(e.message));
    assert.deepEqual(fs.readdirSync(projectsDir()), [LIST_96], "nothing created");
  });

  it("no hint when the normalized dir does not exist, or when an identity rule fails", async () => {
    await assert.rejects(core.resolveProject("My Project"), (e) => !/Use "/.test(e.message));
    fs.mkdirSync(path.join(projectsDir(), "foo"), { recursive: true });
    await assert.rejects(core.resolveProject("_foo bar"), (e) => !/Use "/.test(e.message));
  });
});

// ---------------------------------------------------------------------------
describe("L1 — hosted project routing still resolves projects on the one shared grammar (v3.6.0 routeTenantProject)", () => {
  const TENANT = path.join(TEST_ROOT, "tenants", "t1");
  const tp = () => path.join(TENANT, "projects");
  const ctx = (extra = {}) => ({ root: TENANT, sid: "abc123", defaultProject: "main", ...extra });
  const seed = (names) => {
    fs.rmSync(TENANT, { recursive: true, force: true });
    for (const n of names) fs.mkdirSync(path.join(tp(), n, "journal"), { recursive: true });
  };
  const LONG65 = "a".repeat(65);
  // Valid hosted slugs: novada-mcp, agent_recall. Never routing targets: legacy local names the hosted grammar
  // rejects (upper case, *.md, >64 bytes, dot), the _ namespace.
  const ON_DISK = ["novada-mcp", "agent_recall", "AgentRecall", "foo.md", LONG65, "a.b", "_unclaimed", "_archived_x"];

  it("tenantProjectSlugs lists exactly the PROJECT_SLUG_RE-conforming, valid project dirs", async () => {
    seed(ON_DISK);
    const slugs = await core.withTenant(ctx(), async () => core.tenantProjectSlugs());
    assert.deepEqual(slugs, ["agent_recall", "novada-mcp"]);
    for (const s of slugs) assert.ok(sanitize.PROJECT_SLUG_RE.test(s), s);
  });

  it("context / last_project / explicit / default / none still route as in 3.6.0", async () => {
    seed(ON_DISK);
    const route = (project, context, extra) => core.withTenant(ctx(extra), async () => core.routeTenantProject(project, context));
    assert.deepEqual(await route("auto", "continue the novada mcp release"), { slug: "novada-mcp", routed_by: "context" });
    assert.deepEqual(await route(undefined, undefined, { lastProject: "agent_recall" }), { slug: "agent_recall", routed_by: "last_project" });
    // A last_project with no dir in THIS tenant is no evidence.
    assert.deepEqual(await route(undefined, undefined, { lastProject: "agentrecall" }), { slug: "_unclaimed", routed_by: "none" });
    assert.deepEqual(await route("novada-mcp"), { slug: "novada-mcp", routed_by: "explicit" });
    // A legacy dir name is never chosen by context, even when the words match it exactly.
    assert.deepEqual(await route("auto", "AgentRecall"), { slug: "_unclaimed", routed_by: "none" });
    seed(["solo-proj", "AgentRecall"]);
    assert.deepEqual(await route("auto"), { slug: "solo-proj", routed_by: "default" });
    seed([]);
    assert.deepEqual(await route("auto"), { slug: "main", routed_by: "default" });
  });
});
