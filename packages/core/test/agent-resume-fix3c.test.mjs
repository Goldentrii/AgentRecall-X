// agent-resume P1 — fix round 3b (R-A-review-3: R3-1 BLOCK, R3-2, R3-3, R3-4, R3-5, R3-7). Red-first, one block per item.
import { beforeEach, afterEach } from "node:test";
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import {
  setRoot, resetRoot, appendActionRecord, readActionLog, computeOpenActions, reconcileOpenIntentsFromTranscript, inferEndReason,
  classifyAction, classifyBash, isDangerousCommand, segments, hasUnbalancedQuotes,
} from "agent-recall-core";

describe("R3-1: the transcript reconciler closes ONLY host-generated denials", () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-fix3c-")); setRoot(root); });
  afterEach(() => { resetRoot(); fs.rmSync(root, { recursive: true, force: true }); });
  const sid = "r31sid";
  const intent = (id, command, extra = {}) => appendActionRecord(sid, { ev: "intent", tool: "Bash", cls: "exec", tool_use_id: id, in: command, in_sha: id, ...extra });
  const transcript = (blocks) => {
    const tp = path.join(root, "t.jsonl");
    fs.writeFileSync(tp, blocks.map(([id, text, isError]) => JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: text }] } })).join("\n") + "\n");
    return tp;
  };
  it("probe 1: SIGTERM/HUP during ./scripts/migrate-prod.sh (tool_result 'Exit code 137') stays OPEN", () => {
    appendActionRecord(sid, { ev: "prompt", in: "migrate" });
    intent("tu_mig", "./scripts/migrate-prod.sh");
    appendActionRecord(sid, { ev: "session_end", reason: "other" });
    assert.equal(reconcileOpenIntentsFromTranscript(sid, transcript([["tu_mig", "Exit code 137", true]])), 0);
    const recs = readActionLog(sid).records;
    assert.deepEqual(computeOpenActions(recs).map((r) => r.tool_use_id), ["tu_mig"]);
    assert.equal(inferEndReason({ records: recs, transcript: [], alive: false }).open_actions.length, 1);
  });
  it("probe 2: a background launch ('Command running in background with ID') is never closed", () => {
    intent("tu_bg", "./long-job.sh", { bg: { cmd_prefix: "./long-job.sh" } });
    assert.equal(reconcileOpenIntentsFromTranscript(sid, transcript([["tu_bg", "Command running in background with ID: bx12", false]])), 0);
    assert.equal(computeOpenActions(readActionLog(sid).records).length, 1);
  });
  it("probe 3: 'sudo: permission denied' mid-deploy is not a host denial → stays open, and no `result` is written", () => {
    intent("tu_dep", "./deploy.sh prod");
    appendActionRecord(sid, { ev: "turn_end" });
    assert.equal(reconcileOpenIntentsFromTranscript(sid, transcript([["tu_dep", "step 3/5 ok\nsudo: permission denied", true]])), 0);
    assert.ok(!readActionLog(sid).records.some((r) => r.ev === "result"));
  });
  it("exit 129/143 and 'interrupted' results are never closed", () => {
    for (const [id, text] of [["a", "Exit code 129"], ["b", "Exit code 143"], ["c", "Command interrupted"]]) intent(id, "make");
    appendActionRecord(sid, { ev: "turn_end" });
    assert.equal(reconcileOpenIntentsFromTranscript(sid, transcript([["a", "Exit code 129", true], ["b", "Exit code 143", true], ["c", "Command interrupted", true]])), 0);
  });
  it("positive: host denial texts close the call with a distinct `denied` record (never `result`)", () => {
    intent("d1", "git push"); intent("d2", "rm -rf src"); intent("d3", "npm publish"); intent("d4", "curl -X POST https://x.test");
    appendActionRecord(sid, { ev: "turn_end" });
    const tp = transcript([
      ["d1", "Permission to use Bash with command git push has been denied.", true],
      ["d2", "PreToolUse:Bash hook error: blocked by policy", true],
      ["d3", "<tool_use_error>Error: tool use rejected</tool_use_error>", true],
      ["d4", "This command requires approval", true],
    ]);
    assert.equal(reconcileOpenIntentsFromTranscript(sid, tp), 4);
    const recs = readActionLog(sid).records;
    assert.equal(computeOpenActions(recs).length, 0);
    assert.ok(!recs.some((r) => r.ev === "result"));
    assert.equal(recs.filter((r) => r.ev === "denied").length, 4);
  });
  it("the last in-flight call before session_end with no later turn_end is never closed, even by a denial text", () => {
    appendActionRecord(sid, { ev: "prompt", in: "x" });
    intent("last", "git push");
    appendActionRecord(sid, { ev: "session_end", reason: "other" });
    assert.equal(reconcileOpenIntentsFromTranscript(sid, transcript([["last", "Permission to use Bash has been denied.", true]])), 0);
  });
});

describe("R3-2: commands inside quoted args of non-unwrapped wrappers are still seen", () => {
  for (const c of [`docker exec app bash -c "cd /srv && git push"`, `kubectl exec pod -- sh -c "cd /x && rm -rf /var/www"`, `su -c 'git push origin main' deploy`,
    `tmux send-keys -t w 'cd x && git push' Enter`, `kubectl exec pod -- rm -rf /data`]) {
    it(`danger: ${c}`, () => assert.equal(isDangerousCommand(c), true));
  }
  it("classification takes the stricter class of both splits", () => {
    assert.equal(classifyBash(`docker exec app bash -c "cd /srv && git push"`), "external");
    assert.equal(classifyBash(`tmux send-keys -t w 'cd x && git push' Enter`), "external");
  });
});

describe("R3-3: heredoc bodies and # comments are not parsed as shell", () => {
  const notes = "cat > notes.md <<'EOF'\nWe don't push on Fridays.\nEOF";
  const commit = "git commit -F - <<'EOF'\nfix: don't drop rows\nEOF";
  it("quoted heredoc with an apostrophe: balanced, not external, not dangerous", () => {
    assert.equal(hasUnbalancedQuotes(notes), false);
    assert.notEqual(classifyBash(notes), "external");
    assert.equal(isDangerousCommand(notes), false);
    assert.equal(classifyBash(commit), "vcs");
    assert.equal(isDangerousCommand(commit), false);
  });
  it("# comment with an apostrophe is stripped", () => {
    assert.equal(hasUnbalancedQuotes("npm test  # don't skip"), false);
    assert.equal(classifyBash("npm test  # don't skip"), "exec");
    assert.deepEqual(segments("npm test  # don't skip"), ["npm test"]);
  });
  it("an UNQUOTED heredoc still runs $( ) and backticks", () => {
    assert.equal(isDangerousCommand("cat <<EOF\nresult: $(git push origin main)\nEOF"), true);
    assert.equal(isDangerousCommand("cat <<'EOF'\nresult: $(git push origin main)\nEOF"), false, "quoted heredoc: literal");
  });
  it("truly unbalanced input still fails closed", () => {
    assert.equal(hasUnbalancedQuotes("echo 'a; rm -rf /"), true);
    assert.equal(classifyBash("echo 'a; rm -rf /"), "external");
  });
});

describe("R3-4: classifyBash over commandsDeep + sudo options stripped", () => {
  for (const [c, cls] of [["bash -c 'git push'", "external"], ["sudo -u deploy git push", "external"], ["sudo -E npm publish", "external"],
    ["sudo -H -- git push", "external"], ["timeout 30 bash -c 'git commit -m x'", "vcs"]]) {
    it(`${c} → ${cls}`, () => assert.equal(classifyBash(c), cls));
  }
  it("sudo -u deploy git push is dangerous", () => assert.equal(isDangerousCommand("sudo -u deploy git push"), true));
});

describe("R3-5: lifecycle row is an anchored allowlist (+ AGENT_RECALL_MCP_SERVERS)", () => {
  let old;
  beforeEach(() => { old = process.env.AGENT_RECALL_MCP_SERVERS; delete process.env.AGENT_RECALL_MCP_SERVERS; });
  afterEach(() => { if (old === undefined) delete process.env.AGENT_RECALL_MCP_SERVERS; else process.env.AGENT_RECALL_MCP_SERVERS = old; });
  for (const t of ["mcp__agent-recall__session_start", "mcp__agent-recall-hosted__check", "mcp__plugin_agent-recall_agent-recall__remember"]) {
    it(`lifecycle: ${t}`, () => assert.equal(classifyAction(t, {}).cls, "lifecycle"));
  }
  for (const t of ["mcp__recall__remember", "mcp__total-recall__remember", "mcp__evil__recall__check", "mcp__agent-recall__evil__check", "mcp__myrecall__session_end"]) {
    it(`not lifecycle: ${t}`, () => assert.equal(classifyAction(t, {}).cls, "external"));
  }
  it("AGENT_RECALL_MCP_SERVERS adds renamed installs; junk entries are ignored", () => {
    process.env.AGENT_RECALL_MCP_SERVERS = "ar, my-memory ,bad name,x.*";
    assert.equal(classifyAction("mcp__ar__recall", {}).cls, "lifecycle");
    assert.equal(classifyAction("mcp__my-memory__session_end", {}).cls, "lifecycle");
    assert.equal(classifyAction("mcp__xyz__recall", {}).cls, "external", "regex metacharacters are not honoured");
  });
});

describe("R3-7: git global options before the vcs table", () => {
  it("git -C repo commit → vcs", () => assert.equal(classifyBash("git -C repo commit -m x"), "vcs"));
  it("git -c user.name=x commit → vcs", () => assert.equal(classifyBash("git -c user.name=x commit -m y"), "vcs"));
});
