// agent-resume P1-1 / P1-2 (classifier half) / P1-16 — end-reason class table against the R2 runs
// (real Claude Code 2.1.332 hook payloads + transcripts, fake API, scrubbed: fixtures/agent-resume/r2-runs.json).
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { recordsForHookEvent, inferEndReason, computeOpenActions } from "agent-recall-core";

const FIX = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "agent-resume", "r2-runs.json"), "utf-8"));

/** hook payloads → action records, in order, per session id (what the CLI hooks write). */
function recordsBySid(run) {
  const by = new Map();
  let t = Date.parse("2026-11-29T10:00:00Z");
  for (const h of run.hooks) {
    const recs = recordsForHookEvent(h, { home: "/home/u" }).map((r) => ({ v: 1, ts: new Date((t += 1000)).toISOString(), pid: 1, ...r }));
    if (!by.has(h.session_id)) by.set(h.session_id, []);
    by.get(h.session_id).push(...recs);
  }
  return by;
}
const lastSid = (run) => run.hooks[run.hooks.length - 1].session_id;
function classify(name, opts = {}) {
  const run = FIX[name];
  const by = recordsBySid(run);
  const s = opts.sid ?? lastSid(run);
  const alive = "alive" in opts ? opts.alive : false;
  return inferEndReason({ records: by.get(s), transcript: s === lastSid(run) ? run.transcript : [], alive });
}

// One row per R2 §3 / §1.2 ending (≥ 10 rows) — expected per SPEC §1.8 evaluation order.
const TABLE = [
  ["E1-normal", "normal"],
  ["E6-slowmcp", "normal"],
  ["E7-toolfail", "normal"],
  ["E8-blocked", "normal"],
  ["E4-autocompact", "normal"],
  ["E2-sigKILL", "killed_mid_tool"],
  ["E2-sigTERM", "signal"],
  ["E2-sigHUP", "signal"],
  ["E2-sigINT", "user_interrupt"],
  ["E5-midapi-INT", "user_interrupt"],
  ["E5-midapi-ABRT", "crashed_mid_request"],
  ["E5-midapi-SEGV", "crashed_mid_request"],
  ["E3-rate_limit", "rate_limit"],
  ["E3-usage_limit", "rate_limit"],
  ["E3-overflow", "context_overflow"],
  ["E3-auth", "api_error:authentication_failed"],
  ["E3-overloaded", "api_error:server_error"],
  ["I0-probe", "user_exit"],
  ["I2-esc", "user_interrupt"],
  ["I3-ctrlc-tool", "user_interrupt"],
];

describe("end-reason class table (P1-1)", () => {
  for (const [run, want] of TABLE) {
    it(`${run} → ${want}`, () => {
      const got = classify(run);
      assert.equal(got.end_reason, want, `signals=${got.signals.join(",")} row=${got.row}`);
    });
  }
  it("I1-clear-exit: first sid → cleared, second sid (after /clear) → user_exit", () => {
    const run = FIX["I1-clear-exit"];
    const sids = [...new Set(run.hooks.map((h) => h.session_id))];
    assert.equal(sids.length, 2);
    assert.equal(classify("I1-clear-exit", { sid: sids[0] }).end_reason, "cleared");
    assert.equal(classify("I1-clear-exit", { sid: sids[1] }).end_reason, "user_exit");
  });
  it("row 9 before 7: a SIGKILL-shaped session whose holder is alive (or unknown) is possibly_live, never killed", () => {
    assert.equal(classify("E2-sigKILL", { alive: true }).end_reason, "possibly_live");
    assert.equal(classify("E2-sigKILL", { alive: undefined }).end_reason, "possibly_live");
  });
});

describe("open actions from real hook sequences (P1-2 classifier half)", () => {
  const open = (name) => computeOpenActions(recordsBySid(FIX[name]).get(lastSid(FIX[name])));
  it("SIGKILL leaves exactly 1 open intent, orphan_possible", () => {
    assert.equal(open("E2-sigKILL").length, 1);
    const r = classify("E2-sigKILL");
    assert.equal(r.open_actions.length, 1);
    assert.equal(r.open_actions[0].orphan_possible, true);
    assert.equal(r.open_actions[0].cls, "exec");
  });
  for (const name of ["E1-normal", "E7-toolfail", "E8-blocked", "E3-rate_limit"]) {
    it(`${name} leaves 0 open intents`, () => assert.equal(open(name).length, 0));
  }
  it("E7: the failing tool is closed by a fail record (PostToolUseFailure)", () => {
    const recs = recordsBySid(FIX["E7-toolfail"]).get(lastSid(FIX["E7-toolfail"]));
    const pre = FIX["E7-toolfail"].hooks.find((h) => h.hook_event_name === "PreToolUse");
    const fail = recs.find((r) => r.ev === "fail");
    assert.equal(fail.tool_use_id, pre.tool_use_id);
    assert.match(fail.err, /Exit code 2/);
  });
});

describe("M1 window (P1-16)", () => {
  it("Esc earlier, new prompt, then SIGKILL mid tool → killed_mid_tool, not user_interrupt", () => {
    const ts = (n) => new Date(Date.parse("2026-11-29T10:00:00Z") + n * 1000).toISOString();
    const records = [
      { v: 1, ts: ts(1), pid: 1, ev: "session_start", reason: "startup" },
      { v: 1, ts: ts(2), pid: 1, ev: "prompt", in: "do the task" },
      { v: 1, ts: ts(3), pid: 1, ev: "intent", tool: "Bash", cls: "exec", tool_use_id: "toolu_a", in: "sleep 25", in_sha: "a" },
      { v: 1, ts: ts(4), pid: 1, ev: "interrupt", tool_use_id: "toolu_a" },
      { v: 1, ts: ts(5), pid: 1, ev: "prompt", in: "try again" },
      { v: 1, ts: ts(6), pid: 1, ev: "intent", tool: "Bash", cls: "exec", tool_use_id: "toolu_b", in: "sleep 26", in_sha: "b" },
    ];
    const transcript = [
      { type: "user", message: { role: "user", content: "do the task" } },
      { type: "assistant", message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_a", name: "Bash", input: {} }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_a", is_error: true, content: "The user doesn't want to proceed with this tool use." }] } },
      { type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] } },
      { type: "cost-state" },
      { type: "user", message: { role: "user", content: "try again" } },
      { type: "assistant", message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_b", name: "Bash", input: {} }] } },
      { type: "atis-latch" },
    ];
    const r = inferEndReason({ records, transcript, alive: false });
    assert.equal(r.end_reason, "killed_mid_tool", r.signals.join(","));
    assert.deepEqual(r.open_actions.map((a) => a.tool_use_id), ["toolu_b"]);
  });
  it("an api error BEFORE the last prompt does not label a later normal turn", () => {
    const records = [
      { v: 1, ts: "2026-11-29T10:00:01Z", pid: 1, ev: "prompt", in: "a" },
      { v: 1, ts: "2026-11-29T10:00:02Z", pid: 1, ev: "api_fail", reason: "rate_limit" },
      { v: 1, ts: "2026-11-29T10:00:03Z", pid: 1, ev: "prompt", in: "b" },
      { v: 1, ts: "2026-11-29T10:00:04Z", pid: 1, ev: "turn_end" },
      { v: 1, ts: "2026-11-29T10:00:05Z", pid: 1, ev: "session_end", reason: "other" },
    ];
    assert.equal(inferEndReason({ records, transcript: [], alive: false }).end_reason, "normal");
  });
});

// P1-17 — background jobs, with the REAL payload shapes captured by lane E (CC 2.1.332; BashOutput/KillShell are gone).
describe("background jobs (P1-17, M5)", () => {
  const P = (f) => JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "agent-resume", "e-payloads", f), "utf-8")).hook_input;
  const recs = (...payloads) => payloads.flatMap((p, i) => recordsForHookEvent(p).map((r) => ({ v: 1, ts: new Date(Date.parse("2026-11-30T10:00:00Z") + i * 1000).toISOString(), pid: 1, ...r })));
  const pre = P("bash-run_in_background.pre.json"), post = P("bash-run_in_background.post.json");
  it("run_in_background Bash → bg_open with the backgroundTaskId; listed in open_actions (orphan_possible)", () => {
    const r = recs(pre, post);
    const bg = r.find((x) => x.ev === "bg_open");
    assert.equal(bg.bg.bg_id, post.tool_response.backgroundTaskId);
    const er = inferEndReason({ records: r, transcript: [], alive: false });
    assert.equal(er.open_actions.length, 1);
    assert.equal(er.open_actions[0].bg.bg_id, post.tool_response.backgroundTaskId);
    assert.equal(er.open_actions[0].orphan_possible, true);
  });
  it("closed by TaskStop on the same task id", () => {
    assert.equal(computeOpenActions(recs(pre, post, P("taskstop.pre.json"), P("taskstop.post.json"))).length, 0);
  });
  it("closed by a <task-notification> carrying the id (and that notification is not a user prompt)", () => {
    const note = P("userpromptsubmit-task-notification.json");
    const id = /<task-id>([^<]+)</.exec(note.prompt)[1];
    const post2 = { ...post, tool_response: { ...post.tool_response, backgroundTaskId: id } };
    const r = recs(pre, post2, note);
    assert.equal(computeOpenActions(r).length, 0);
    assert.ok(!r.some((x) => x.ev === "prompt"), "a task-notification never opens a new M1 window");
  });
  it("closed when a later Stop's background_tasks no longer lists it; kept while it is listed", () => {
    const stop = P("event-Stop-with-background_tasks.json");
    const listed = { ...stop, background_tasks: [{ id: post.tool_response.backgroundTaskId, type: "shell", status: "running" }] };
    assert.equal(computeOpenActions(recs(pre, post, listed)).length, 1);
    assert.equal(computeOpenActions(recs(pre, post, stop)).length, 0);
  });
  it("TaskCreated / TaskCompleted events are tolerated (no records, no throw)", () => {
    assert.deepEqual(recordsForHookEvent(P("event-TaskCreated.json")), []);
    assert.deepEqual(recordsForHookEvent(P("event-TaskCompleted.json")), []);
  });
});

describe("denied calls (lane E #2): only PostToolBatch arrives", () => {
  it("an intent closed only by a PostToolBatch entry with the same tool_use_id is not open", () => {
    const base = { session_id: "s", hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "toolu_d", tool_input: { command: "git push" } };
    const r = [
      ...recordsForHookEvent(base),
      ...recordsForHookEvent({ session_id: "s", hook_event_name: "PostToolBatch", tool_calls: [{ tool_name: "Bash", tool_use_id: "toolu_d", tool_input: { command: "git push" }, tool_response: "denied by hook" }] }),
    ].map((x, i) => ({ v: 1, ts: `2026-11-30T10:00:0${i}Z`, pid: 1, ...x }));
    assert.equal(r[0].ev, "intent");
    assert.equal(computeOpenActions(r).length, 0);
  });
});
