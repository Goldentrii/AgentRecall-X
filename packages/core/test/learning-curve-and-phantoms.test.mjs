import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import {
  withRoot,
  writeCorrection,
  recordOutcome,
  USER_SCOPE_PROJECT,
  OWNER_RECORRECTION_PREFIX,
  computeLearningCurve,
  wilsonInterval,
  diagnosePhantomRules,
} from "../dist/index.js";

describe("learning-curve & phantom-rules (v3.6 Wave 5)", () => {
  it("wilsonInterval obeys [0,1] bounds and exact edge properties", () => {
    assert.deepEqual(wilsonInterval(0, 0), [0, 0]);
    const [lo0, hi0] = wilsonInterval(0, 10);
    assert.equal(lo0, 0);
    assert.ok(hi0 > 0 && hi0 < 0.35);
    const [loAll, hiAll] = wilsonInterval(10, 10);
    assert.equal(hiAll, 1);
    assert.ok(loAll > 0.65 && loAll < 1);
  });

  it("reports sufficient=false and fabricates zero points below MIN_SURFACED_SESSIONS", async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "ar-lc-thin-"));
    try {
      await withRoot(dir, async () => {
        await writeCorrection("alpha", {
          id: "2026-11-01-ask-deploy",
          date: "2026-11-01",
          severity: "p0",
          project: "alpha",
          rule: "Ask before deploying to production.",
          context: "Ask before deploying to production. Why: prod safety.",
          tags: ["deploy"],
        });
        await recordOutcome({
          correction_id: "2026-11-01-ask-deploy",
          project: "alpha",
          kind: "retrieved",
          at: "2026-11-02T10:00:00Z",
          session_id: "s1",
        });
        const res = computeLearningCurve();
        assert.equal(res.sufficient, false);
        assert.equal(res.total_surfaced_sessions, 1);
        assert.equal(res.sessions_needed, 4);
        assert.deepEqual(res.buckets, []);
        assert.equal(res.converging, null);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("computes bucketed R(n), Wilson intervals, N(n), convergence, and 3-column rule health", async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "ar-lc-conv-"));
    try {
      await withRoot(dir, async () => {
        // User-scope rule that recurs in early sessions then holds in later sessions
        await writeCorrection(USER_SCOPE_PROJECT, {
          id: "2026-11-01-use-pnpm",
          date: "2026-11-01",
          severity: "p0",
          project: USER_SCOPE_PROJECT,
          rule: "Use pnpm instead of npm in every workspace.",
          context: "Use pnpm instead of npm in every workspace. Why: workspace lockfiles.",
          tags: ["pnpm"],
        });
        // Project rule that holds cleanly
        await writeCorrection("alpha", {
          id: "2026-11-01-no-push",
          date: "2026-11-01",
          severity: "p0",
          project: "alpha",
          rule: "Never git push without asking the owner.",
          context: "Never git push without asking the owner. Why: review gate.",
          tags: ["git"],
        });
        // Undelivered rule (0 retrievals)
        await writeCorrection("alpha", {
          id: "2026-11-02-p1-style",
          date: "2026-11-02",
          severity: "p1",
          project: "alpha",
          rule: "Prefer single-line commit summaries.",
          context: "Prefer single-line commit summaries. Why: clean git log.",
          tags: ["git"],
        });

        // 10 sessions: bucket 1 (s01..s05) has 3 E3 re-corrections; bucket 2 (s06..s10) has 0.
        for (let i = 1; i <= 10; i++) {
          const day = `2026-11-${String(i + 1).padStart(2, "0")}`;
          const sid = `sess-${String(i).padStart(2, "0")}`;
          await recordOutcome({
            correction_id: "2026-11-01-use-pnpm",
            project: USER_SCOPE_PROJECT,
            kind: "retrieved",
            at: `${day}T09:00:00Z`,
            session_id: sid,
          });
          await recordOutcome({
            correction_id: "2026-11-01-no-push",
            project: "alpha",
            kind: "retrieved",
            at: `${day}T09:00:01Z`,
            session_id: sid,
          });
          if (i <= 3) {
            await recordOutcome({
              correction_id: "2026-11-01-use-pnpm",
              project: USER_SCOPE_PROJECT,
              kind: "recurred",
              at: `${day}T09:15:00Z`,
              session_id: sid,
              evidence: `${OWNER_RECORRECTION_PREFIX} owner restated pnpm rule`,
            });
          }
        }

        const curve = computeLearningCurve({ bucketSize: 5, minSessions: 5 });
        assert.equal(curve.sufficient, true);
        assert.equal(curve.total_surfaced_sessions, 10);
        assert.equal(curve.buckets.length, 2);
        assert.equal(curve.buckets[0].recorrected_sessions, 3);
        assert.equal(curve.buckets[0].recorrection_rate, 0.6);
        assert.equal(curve.buckets[1].recorrected_sessions, 0);
        assert.equal(curve.buckets[1].recorrection_rate, 0);
        assert.equal(curve.converging, true);

        const diag = diagnosePhantomRules(Date.parse("2026-11-15T00:00:00Z"));
        assert.equal(diag.health.total_active, 3);
        assert.equal(diag.health.holding, 1);     // 2026-11-01-no-push
        assert.equal(diag.health.failing, 1);     // 2026-11-01-use-pnpm
        assert.equal(diag.health.undelivered, 1); // 2026-11-02-p1-style

        const failing = diag.phantoms.find((p) => p.id === "2026-11-01-use-pnpm");
        assert.ok(failing);
        assert.equal(failing.kind, "failing");
        assert.equal(failing.scope, "user");
        assert.ok(failing.rewrite_hint && failing.rewrite_hint.length > 10);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
