// agent-resume P1 — fix round 3c (R-A-review-4: D1, D2, L1–L4). The discriminator: does the consuming command
// EXECUTE its input (executor / interpreter) or treat it as DATA? Red-first; seeded property tests in both directions.
import { beforeEach, afterEach } from "node:test";
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import {
  setRoot, resetRoot, appendActionRecord, readActionLog, reconcileOpenIntentsFromTranscript, inferEndReason,
  classifyBash, isDangerousCommand,
} from "agent-recall-core";
import { dataCorpus, executorCorpus } from "./helpers/shell-corpus.mjs";

describe("D1: heredoc / stdin bodies fed to an executor or interpreter are seen", () => {
  for (const [c, cls, danger] of [
    ["bash <<'EOF'\ngit push\nEOF", "external", true],
    ["sh <<EOF\nnpm publish\nEOF", "external", true],
    ["ssh prod 'bash -s' <<EOF\nrm -rf /srv/app\nEOF", "external", true],
    ["echo 'git push origin main' | bash", "external", true],
    ["python3 - <<'PY'\nimport requests\nrequests.post('https://x.test/hook')\nPY", "external", false],
    ["node -e \"fetch('https://x.test/a', {method: 'POST'})\"", "external", false],
    ["psql <<'SQL'\nDROP TABLE users;\nSQL", "external", true],
    ["echo 'DROP TABLE users;' | psql", "external", true],
  ]) {
    it(`${JSON.stringify(c)} → ${cls}${danger ? ", dangerous" : ""}`, () => {
      assert.equal(classifyBash(c), cls);
      if (danger) assert.equal(isDangerousCommand(c), true);
    });
  }
});

describe("D2: quoted data never looks external or dangerous", () => {
  for (const [c, cls] of [
    [`git commit -m "release: npm publish later"`, "vcs"], ["grep -c 'git push' log", "read"], ["rg 'npm publish|cargo publish'", "read"],
    [`echo "step 1; git push"`, "read"], [`echo "see https://x.test/docs"`, "read"], [`printf '%s\\n' 'curl -X POST https://x.test'`, "exec"],
  ]) {
    it(`${c} → ${cls}, not dangerous`, () => {
      assert.equal(classifyBash(c), cls);
      assert.equal(isDangerousCommand(c), false);
    });
  }
  it("an unknown command with a quoted URL still fails closed (external)", () => assert.equal(classifyBash(`mytool "https://x.test"`), "external"));
});

describe("property (seeded, pendulum mirrors)", () => {
  const data = dataCorpus(150);
  it(`DATA consumers × dangerous text (${data.length}): never external, never dangerous`, () => {
    const bad = data.filter((c) => classifyBash(c) === "external" || isDangerousCommand(c));
    assert.deepEqual(bad, [], `${bad.length} misclassified`);
  });
  const exe = executorCorpus(150);
  it(`EXECUTOR-wrapped external writes, nesting 1–3 (${exe.length}): always external; dangerous when the payload is`, () => {
    const notExt = exe.filter((e) => classifyBash(e.cmd) !== "external");
    const notDanger = exe.filter((e) => e.danger && !isDangerousCommand(e.cmd));
    assert.deepEqual(notExt.map((e) => e.cmd), [], `${notExt.length} not external`);
    assert.deepEqual(notDanger.map((e) => e.cmd), [], `${notDanger.length} not dangerous`);
  });
});

describe("L2: input over 32 KB fails closed", () => {
  it("33 KB of echo → external + dangerous", () => {
    const c = "echo " + "a".repeat(33 * 1024);
    assert.equal(classifyBash(c), "external");
    assert.equal(isDangerousCommand(c), true);
  });
  it("`--` is found by token, not by a regex over the text", () => {
    assert.equal(classifyBash("runuser -u deploy -- git push"), "external");
    assert.notEqual(classifyBash("runuser -u deploy -- echo 'a -- git push'"), "external");
    assert.equal(isDangerousCommand("runuser -u deploy -- echo 'a -- git push'"), false);
  });
});

describe("L1 / L3 (reconciler and open actions)", () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-fix3d-")); setRoot(root); });
  afterEach(() => { resetRoot(); fs.rmSync(root, { recursive: true, force: true }); });
  const tr = (rows) => {
    const tp = path.join(root, "t.jsonl");
    fs.writeFileSync(tp, rows.map(([id, text]) => JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: text }] } })).join("\n") + "\n");
    return tp;
  };
  it("L1: a denial text naming ANOTHER tool does not close the intent; the intent's own tool does", () => {
    appendActionRecord("s", { ev: "intent", tool: "Bash", cls: "exec", tool_use_id: "a", in: "make", in_sha: "a" });
    appendActionRecord("s", { ev: "intent", tool: "Bash", cls: "exec", tool_use_id: "b", in: "make", in_sha: "b" });
    appendActionRecord("s", { ev: "turn_end" });
    assert.equal(reconcileOpenIntentsFromTranscript("s", tr([["a", "Permission to use Write has been denied."], ["b", "PreToolUse:Bash hook error: blocked"]])), 1);
    assert.deepEqual(readActionLog("s").records.filter((r) => r.ev === "denied").map((r) => r.tool_use_id), ["b"]);
  });
  it("L1: <tool_use_error> and approval rows apply to built-in tools only (not mcp__*)", () => {
    appendActionRecord("s", { ev: "intent", tool: "mcp__x__send", cls: "external", tool_use_id: "m", in: "{}", in_sha: "m" });
    appendActionRecord("s", { ev: "intent", tool: "Bash", cls: "exec", tool_use_id: "t", in: "touch x", in_sha: "t" });
    appendActionRecord("s", { ev: "turn_end" });
    assert.equal(reconcileOpenIntentsFromTranscript("s", tr([["m", "<tool_use_error>bad input</tool_use_error>"], ["t", "touch in '/w/x' needs approval. The path is inside"]])), 1);
    assert.deepEqual(readActionLog("s").records.filter((r) => r.ev === "denied").map((r) => r.tool_use_id), ["t"]);
  });
  it("L3: a background launch from an earlier turn stays in open_actions with orphan_possible", () => {
    const recs = [
      { v: 1, ts: "2026-11-30T10:00:00Z", pid: 1, ev: "prompt", in: "a" },
      { v: 1, ts: "2026-11-30T10:00:01Z", pid: 1, ev: "intent", tool: "Bash", cls: "exec", tool_use_id: "bg1", in: "./job.sh", in_sha: "x", bg: { cmd_prefix: "./job.sh" } },
      { v: 1, ts: "2026-11-30T10:00:02Z", pid: 1, ev: "turn_end" },
      { v: 1, ts: "2026-11-30T10:00:03Z", pid: 1, ev: "session_end", reason: "other" },
    ];
    const r = inferEndReason({ records: recs, transcript: [], alive: false });
    assert.deepEqual(r.open_actions.map((a) => [a.tool_use_id, a.orphan_possible]), [["bg1", true]]);
    assert.equal(r.unknown_actions.length, 0);
  });
});

describe("L4: git global options before the read table", () => {
  it("git -C repo status → read", () => assert.equal(classifyBash("git -C repo status"), "read"));
  it("git -C repo log --oneline -3 → read", () => assert.equal(classifyBash("git -C repo log --oneline -3"), "read"));
});
