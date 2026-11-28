/**
 * session_start — single corrections-directory scan (perf refactor, 2026-07-27).
 *
 * BEFORE this fix, one session_start request independently called
 * readCorrections() (a full fs.readdirSync + per-file readFileSync/JSON.parse
 * over corrections/*.json) up to 4 times for the CURRENT project:
 *   1. readP0Corrections(slug)                                — always
 *   2. getCorrectionKPIs(slug)                                — when the A/B
 *                                                                experiment is
 *                                                                not forcing OFF
 *   3. predictCorrection(...) -> readActiveCorrections(slug)  — when a plan
 *                                                                text (pipeline
 *                                                                goal or resume
 *                                                                trajectory)
 *                                                                exists
 *   4. buildRecognition(...) -> readCapabilities -> readActiveCorrections(slug)
 *                                                              — always
 * The original ask named 3 of these; tracing the full call graph found a 4th
 * (buildRecognition's readCapabilities) that the "3x" estimate had not
 * isolated. Measured on real dist code at 50k correction files:
 * readCorrections() ≈1030ms/scan; session_start's end-to-end time was ≈3649ms.
 *
 * AFTER this fix: session_start reads the corrections directory ONCE up
 * front and threads the in-memory array through call sites 1, 3, and 4.
 * Call site 2 (getCorrectionKPIs) deliberately does its OWN fresh scan:
 * the P0-B loop WRITES retrieved_count to disk after the snapshot is taken,
 * and the alignment KPI must include those same-call increments (integration
 * review 2026-07-27 caught a null-alignment regression when the snapshot was
 * threaded there too — see session-start-alignment-freshness.test.mjs).
 * Net: exactly 2 scans per session_start, down from 4.
 *
 * v3.6 Wave 2A: session_start also reads the USER scope (USER_SCOPE_PROJECT)
 * when userScopeEnabled() — exactly once, never when the user scope is off —
 * and surfaces active P1 rules (advisory_rules) as well as P0s. The project
 * count above is unchanged; the user-scope count is pinned by its own cases.
 *
 * OUT OF SCOPE (deliberately untouched, see session-start.ts comments):
 * store-doctor's checkOutcomesDivergence also calls readCorrections(), but it
 * is a SEPARATE, cross-PROJECT, read-only integrity scan (iterates every
 * project in the whole store via listAllProjects()) — a different problem
 * class from "one project's corrections dir scanned 3x in one request", and
 * explicitly documented as safe/intended for the session_start hot path. It
 * only fires for a project once that project has a journal/ entry (its
 * discovery mechanism), so this test's project deliberately has NONE (uses
 * pipelineOpen for plan text instead of journalWrite) to keep the assertion
 * isolated to the derivation call sites this fix actually changed.
 * recordOutcome() (the "retrieved"/"predicted" outcome-instrumentation
 * writer) is likewise untouched (P0 data-loss-fix locked critical section,
 * hardened 2026-07-25) — the derivation cases neutralize both of its trigger
 * conditions (see setup comments below), and the first-exposure case states
 * its cost explicitly instead of hiding it.
 *
 * INSTRUMENTATION NOTE: monkeypatching fs.readdirSync was tried and confirmed
 * infeasible in this ESM environment — `import * as fs from "node:fs"`
 * produces a module-namespace object whose bindings genuinely cannot be
 * reassigned at runtime (throws even though the property descriptor reports
 * `writable: true` — a documented Node/ESM spec quirk for builtin modules).
 * Instead this test uses `readCorrectionsScanLog`, a test-only per-project scan
 * log appended to exactly once per actual directory enumeration inside
 * readCorrections() itself (see storage/corrections.ts) — the SOP's "or counts
 * via a wrapper" option. It is NOT part of the public index.ts barrel; same
 * convention as the file's other test-only exports (splitSentences,
 * dropHardNoise).
 */

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

const TEST_ROOT = path.join(os.tmpdir(), "ar-session-start-scan-" + Date.now());

function writeRawCorrection(root, project, record) {
  const dir = path.join(root, "projects", project, "corrections");
  fs.mkdirSync(dir, { recursive: true });
  const slug = record.id.replace(/[^a-zA-Z0-9_-]/g, "-");
  fs.writeFileSync(path.join(dir, `${record.date}--${slug}.json`), JSON.stringify(record, null, 2));
}

/** v3.6 Wave 2A — a user-scope rule on disk (<root>/user/corrections), as writeCorrection stores it. */
function writeRawUserCorrection(root, project, record) {
  const dir = path.join(root, "user", "corrections");
  fs.mkdirSync(dir, { recursive: true });
  const slug = record.id.replace(/[^a-zA-Z0-9_-]/g, "-");
  fs.writeFileSync(path.join(dir, `${record.date}--${slug}.json`), JSON.stringify({ ...record, project, scope: "user" }, null, 2));
}

/** Count of scans logged against a specific project slug since the last reset. */
function scansFor(scanLog, project) {
  return scanLog.filter((p) => p === project).length;
}

/** Run `fn` with AGENT_RECALL_USER_RULES set to `value` (undefined = unset), restoring the previous value. */
async function withUserRules(value, fn) {
  const prev = process.env.AGENT_RECALL_USER_RULES;
  if (value === undefined) delete process.env.AGENT_RECALL_USER_RULES;
  else process.env.AGENT_RECALL_USER_RULES = value;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.AGENT_RECALL_USER_RULES;
    else process.env.AGENT_RECALL_USER_RULES = prev;
  }
}

describe("session_start — single corrections-directory scan", () => {
  let core;
  let correctionsModule;
  let savedAbEnabled;
  let savedAbForce;
  let savedUserRules;

  before(async () => {
    process.env.AGENT_RECALL_ROOT = TEST_ROOT;
    // Hermeticity: force the A/B experiment off regardless of ambient env, so
    // getCorrectionKPIs/predictCorrection's `abArm !== "off"` branches reliably run.
    savedAbEnabled = process.env.AR_AB_ENABLED;
    savedAbForce = process.env.AR_AB_FORCE;
    delete process.env.AR_AB_ENABLED;
    delete process.env.AR_AB_FORCE;
    // Hermeticity: the local user scope is opt-in; only the user-scope cases turn it on.
    savedUserRules = process.env.AGENT_RECALL_USER_RULES;
    delete process.env.AGENT_RECALL_USER_RULES;
    core = await import("../dist/index.js");
    correctionsModule = await import("../dist/storage/corrections.js");
    core.setRoot(TEST_ROOT);
  });

  after(() => {
    core.resetRoot?.();
    delete process.env.AGENT_RECALL_ROOT;
    if (savedAbEnabled !== undefined) process.env.AR_AB_ENABLED = savedAbEnabled;
    if (savedAbForce !== undefined) process.env.AR_AB_FORCE = savedAbForce;
    if (savedUserRules !== undefined) process.env.AGENT_RECALL_USER_RULES = savedUserRules;
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  });

  it("scans corrections/*.json exactly once per call, even with a cold (unpersisted) blind-spots profile", async () => {
    const proj = "scan-count-proj";
    const todayISO = new Date().toISOString();

    // One P0 (severity alone seeds a blind-spot cluster — see helpers/blind-spots.ts)
    // with last_retrieved already stamped TODAY, so the P0-B "auto-record retrieved"
    // loop's 1/day guard skips it (neutralizing recordOutcome's own internal scan —
    // out of scope for this fix, see file header).
    writeRawCorrection(TEST_ROOT, proj, {
      id: "2026-01-01-p0-code-review",
      date: "2026-01-01",
      severity: "p0",
      project: proj,
      rule: "Never skip code review — always run code-reviewer after writing code",
      context: "Never skip code review — always run code-reviewer after writing code",
      tags: ["process"],
      active: true,
      retrieved_count: 2,
      heeded_count: 1,
      last_retrieved: todayISO,
    });

    // A handful of P1s, some retracted, so getCorrectionKPIs/readActiveCorrections
    // have varied, realistic data to chew on (not just the single P0).
    // Since v3.6 Wave 2A the active P1s are SURFACED too (advisory_rules), so the
    // P0-B loop records a "retrieved" outcome for each shown P1 as well, and every
    // first recordOutcome costs its own scans (the locked target lookup plus
    // regenerateCorrectionsIndex: 5 shown P1s x 2 = the 10 extra scans this case
    // reported before the P1s were stamped). The same neutralisation as the P0
    // above applies: last_retrieved stamped TODAY makes the 1/day guard skip them.
    // That first-exposure cost is real; it is pinned by its own case below.
    for (let i = 0; i < 8; i++) {
      writeRawCorrection(TEST_ROOT, proj, {
        id: `2026-01-1${i}-p1-filler-${i}`,
        date: `2026-01-1${i}`,
        severity: "p1",
        project: proj,
        rule: `Filler correction number ${i} about formatting preferences in unrelated files`,
        context: `Filler correction number ${i} about formatting preferences in unrelated files`,
        tags: [],
        active: i % 3 !== 0,
        last_retrieved: todayISO,
      });
    }

    // Non-empty plan text (via pipeline.active_phase_goal) so predictCorrection's
    // branch actually executes this call. Uses pipelineOpen (NOT journalWrite) so
    // this project has no journal/ entry — keeps it outside store-doctor's
    // cross-project scan (see file header) and isolates the assertion to the 4
    // call sites this fix targets. Deliberately keyword-disjoint from the seeded
    // corrections' rule text so matchesBlindSpot does not fire a risk (which
    // would otherwise trigger predictCorrection's own "predicted" recordOutcome
    // call — the same out-of-scope mechanism).
    const opened = await core.pipelineOpen({
      project: proj,
      phase_name: "scan-count-fix",
      goal: "Reorganize the holiday photo album by location and date",
    });
    assert.equal(opened.success, true, "pipelineOpen setup must succeed");

    const bsPath = path.join(TEST_ROOT, "projects", proj, "personal", "blind-spots.json");
    assert.equal(
      fs.existsSync(bsPath),
      false,
      "test setup assumption: no pre-existing blind-spots profile (forces the cold-start recomputeBlindSpots fallback)",
    );

    correctionsModule.resetReadCorrectionsScanLog();
    const result = await core.sessionStart({ project: proj });
    const scanCount = scansFor(correctionsModule.readCorrectionsScanLog, proj);

    // 2, not 1: the shared up-front snapshot + getCorrectionKPIs' deliberate
    // post-write fresh read (see file header). Anything above 2 means a
    // derivation call site regressed to scanning on its own again.
    assert.equal(scanCount, 2, `expected exactly 2 corrections-dir scans per session_start call (snapshot + post-write KPI refresh), got ${scanCount}`);

    // The fix must not starve any of the 4 call sites of data.
    assert.ok(result.corrections.length >= 1, "P0 correction should still surface in the payload");
    assert.equal(result.corrections[0].id, "2026-01-01-p0-code-review");
    assert.ok(result.alignment, "alignment KPI should still be computed (retrieved_count seeded > 0)");
    assert.equal(result.alignment.retrieved, 2);
    assert.equal(result.alignment.heeded, 1);
    assert.equal(result.pipeline?.active_phase, "scan-count-fix");
  });

  it("still scans exactly once on a SECOND session_start call in the same process (idempotency path)", async () => {
    const proj = "scan-count-proj-2";
    writeRawCorrection(TEST_ROOT, proj, {
      id: "2026-02-01-p0-only",
      date: "2026-02-01",
      severity: "p0",
      project: proj,
      rule: "Never publish without explicit approval from the owner",
      context: "Never publish without explicit approval from the owner",
      tags: [],
      active: true,
    });

    await core.sessionStart({ project: proj }); // first call — warms idempotency state

    correctionsModule.resetReadCorrectionsScanLog();
    await core.sessionStart({ project: proj }); // second call — isFirstCallThisSession is now false
    const scanCount = scansFor(correctionsModule.readCorrectionsScanLog, proj);

    assert.equal(scanCount, 2, `expected exactly 2 corrections-dir scans on the repeat call too (snapshot + post-write KPI refresh), got ${scanCount}`);
  });

  it("with AGENT_RECALL_USER_RULES=1: the project is scanned 2 times and the user scope exactly once", async () => {
    const proj = "scan-count-user-on";
    const USER = core.USER_SCOPE_PROJECT;
    const todayISO = new Date().toISOString();

    // Every rule (both scopes) already retrieved TODAY, so the P0-B loop's 1/day
    // guard skips them all and this case counts derivation scans only.
    writeRawCorrection(TEST_ROOT, proj, {
      id: "2026-03-01-p0-project", date: "2026-03-01", severity: "p0", project: proj,
      rule: "Never rotate the staging database password during business hours",
      context: "Never rotate the staging database password during business hours",
      tags: [], active: true, last_retrieved: todayISO,
    });
    writeRawCorrection(TEST_ROOT, proj, {
      id: "2026-03-02-p1-project", date: "2026-03-02", severity: "p1", project: proj,
      rule: "Prefer descriptive branch names for feature work",
      context: "Prefer descriptive branch names for feature work",
      tags: [], active: true, last_retrieved: todayISO,
    });
    writeRawUserCorrection(TEST_ROOT, USER, {
      id: "2026-03-03-p0-user", date: "2026-03-03", severity: "p0",
      rule: "Never send an invoice without the owner reading it first",
      context: "Never send an invoice without the owner reading it first",
      tags: [], active: true, last_retrieved: todayISO,
    });
    writeRawUserCorrection(TEST_ROOT, USER, {
      id: "2026-03-04-p1-user", date: "2026-03-04", severity: "p1",
      rule: "Prefer plain English in customer-facing emails",
      context: "Prefer plain English in customer-facing emails",
      tags: [], active: true, last_retrieved: todayISO,
    });

    await withUserRules("1", async () => {
      assert.equal(core.userScopeEnabled(), true, "setup: user scope must be on for this case");
      correctionsModule.resetReadCorrectionsScanLog();
      const result = await core.sessionStart({ project: proj });
      const log = correctionsModule.readCorrectionsScanLog;
      const projectScans = scansFor(log, proj);
      const userScans = scansFor(log, USER);

      assert.equal(projectScans, 2, `expected exactly 2 project scans (snapshot + post-write KPI refresh), got ${projectScans}`);
      assert.equal(userScans, 1, `expected exactly 1 user-scope scan (one snapshot, threaded), got ${userScans}`);

      // The single user snapshot really fed the payload (P0 and P1 of the user scope both surface).
      assert.ok(result.corrections.some((c) => c.id === "2026-03-03-p0-user" && c.scope === "user"), JSON.stringify(result.corrections));
      assert.ok(result.corrections.some((c) => c.id === "2026-03-01-p0-project"));
      assert.ok(result.advisory_rules?.some((r) => r.id === "2026-03-04-p1-user" && r.scope === "user"), JSON.stringify(result.advisory_rules));
    });
  });

  it("without AGENT_RECALL_USER_RULES: an existing user/ directory is scanned 0 times", async () => {
    const proj = "scan-count-user-off";
    const USER = core.USER_SCOPE_PROJECT;
    const todayISO = new Date().toISOString();

    writeRawCorrection(TEST_ROOT, proj, {
      id: "2026-04-01-p0-project", date: "2026-04-01", severity: "p0", project: proj,
      rule: "Never merge a migration without a rollback script",
      context: "Never merge a migration without a rollback script",
      tags: [], active: true, last_retrieved: todayISO,
    });
    // A user/ directory with rules on disk, deliberately NOT stamped: if the user
    // scope were read at all, these would also surface and record outcomes.
    writeRawUserCorrection(TEST_ROOT, USER, {
      id: "2026-04-02-p0-user-hidden", date: "2026-04-02", severity: "p0",
      rule: "Never approve a refund above the limit without the owner",
      context: "Never approve a refund above the limit without the owner",
      tags: [], active: true,
    });
    assert.ok(fs.existsSync(path.join(TEST_ROOT, "user", "corrections")), "setup: user/ exists on disk");

    await withUserRules(undefined, async () => {
      assert.equal(core.userScopeEnabled(), false, "setup: user scope must be off for this case");
      correctionsModule.resetReadCorrectionsScanLog();
      const result = await core.sessionStart({ project: proj });
      const log = correctionsModule.readCorrectionsScanLog;
      const userScans = scansFor(log, USER);
      const projectScans = scansFor(log, proj);

      assert.equal(userScans, 0, `expected 0 user-scope scans with the user scope off, got ${userScans}`);
      assert.equal(projectScans, 2, `expected exactly 2 project scans, got ${projectScans}`);
      assert.ok(!result.corrections.some((c) => c.scope === "user"), "no user rule surfaces with the scope off");
    });
  });

  it("first exposure today costs exactly recordOutcome's own scans for K outcomes; a second call that day is back to baseline", async () => {
    const proj = "scan-count-first-exposure";
    const control = "scan-count-outcome-cost";

    // K rules shown for the FIRST time (no last_retrieved): 1 P0 + 3 active P1s,
    // all shown (well under the 10-rule advisory cap), none deduplicated away.
    const rules = [
      { id: "2026-05-01-p0-first", severity: "p0", rule: "Never delete a customer backup without written approval" },
      { id: "2026-05-02-p1-first-a", severity: "p1", rule: "Prefer tabs for indentation in makefiles" },
      { id: "2026-05-03-p1-first-b", severity: "p1", rule: "Prefer explicit return types on exported functions" },
      { id: "2026-05-04-p1-first-c", severity: "p1", rule: "Prefer one assertion message per test expectation" },
    ];
    const K = rules.length;
    for (const r of rules) {
      writeRawCorrection(TEST_ROOT, proj, { ...r, date: r.id.slice(0, 10), project: proj, context: r.rule, tags: [], active: true });
    }

    // What ONE recordOutcome("retrieved") costs in scans, measured on a control
    // project rather than assumed — recordOutcome's locked section is out of scope
    // here and may legitimately change; this case must follow it, not hardcode it.
    writeRawCorrection(TEST_ROOT, control, {
      id: "2026-05-05-control", date: "2026-05-05", severity: "p1", project: control,
      rule: "Control rule for measuring outcome cost", context: "Control rule for measuring outcome cost",
      tags: [], active: true,
    });
    correctionsModule.resetReadCorrectionsScanLog();
    await core.recordOutcome({ correction_id: "2026-05-05-control", project: control, kind: "retrieved", at: new Date().toISOString(), evidence: "scan-cost probe" });
    const perOutcome = scansFor(correctionsModule.readCorrectionsScanLog, control);
    assert.ok(perOutcome >= 1, `recordOutcome is expected to scan at least once (locked target lookup), got ${perOutcome}`);

    correctionsModule.resetReadCorrectionsScanLog();
    const first = await core.sessionStart({ project: proj });
    const firstScans = scansFor(correctionsModule.readCorrectionsScanLog, proj);
    const shown = [...first.corrections, ...(first.advisory_rules ?? [])].map((c) => c.id).sort();
    assert.deepEqual(shown, rules.map((r) => r.id).sort(), "setup: all K rules are shown on the first call");
    assert.equal(
      firstScans,
      2 + K * perOutcome,
      `first exposure: expected baseline 2 + K(${K}) x recordOutcome's ${perOutcome} scans = ${2 + K * perOutcome}, got ${firstScans}`,
    );

    // Same day, same process: the once-per-session guard (and the per-day guard
    // behind it) records nothing more, so the count is back to the baseline.
    correctionsModule.resetReadCorrectionsScanLog();
    await core.sessionStart({ project: proj });
    const secondScans = scansFor(correctionsModule.readCorrectionsScanLog, proj);
    assert.equal(secondScans, 2, `second call the same day: expected the baseline 2 scans, got ${secondScans}`);
  });
});
