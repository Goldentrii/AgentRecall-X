// agent-resume P2-3 (lease rules, H1/M4/N2/review 3 #2) + P2-6 core part (nonce binding, N3 2b) — SPEC §2.5.
import { beforeEach, afterEach } from "node:test";
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  setRoot, resetRoot, appendActionRecord, updateActionMeta, readActionMeta, ingestHookEvent, readProcessStart,
  taskIdForSid, ensureTaskRecord, readTaskRecord, readLease, claimLease, releaseLease, holderForSid, renewLeaseForEvent,
  leaseOnFinalize, transferLeaseOnClear, findClearPredecessor, writeClaimNonce, bindClaimFromHook, consumePendingNonces,
  leasePath, claimsDir, LEASE_TIMING, TASK_ID_RE, defaultLivenessDeps, acquireSidLock, readTaskRecord as readTask, renewLeaseForEvent as renew, readTaskLineage, refreshLeaseHolderPid, resumeLeaseForSid,
} from "agent-recall-core";

const CORE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const SLUG = "lease-proj";
let root, TASK;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-lease-"));
  setRoot(root);
  TASK = taskIdForSid("root-sid-1", "2026-11-30T09:00:00Z");
  ensureTaskRecord(SLUG, { task_id: TASK, root_sid: "root-sid-1", title: "fix the cache keys" });
});
afterEach(() => { resetRoot(); fs.rmSync(root, { recursive: true, force: true }); });

/** A session with a meta (no host pid unless given) and one prompt record. */
function session(sid, over = {}) {
  updateActionMeta(sid, () => ({
    sid, host: "claude-code", host_session_id: sid, hostname: os.hostname(), host_pid: null, host_pid_start: null, transcript_path: null,
    cwd0: "/home/u/w/repo", git_root: null, worktree: null, project_slug: SLUG, task_id: null, started: new Date().toISOString(),
    last_event: new Date().toISOString(), finalized_at: null, end_reason: null, end_signals: [], revision: 0, ...over,
  }));
  appendActionRecord(sid, { ev: "session_start", reason: "startup" });
  appendActionRecord(sid, { ev: "prompt", in: "do the thing" });
  return holderForSid(sid);
}
const at = (ms) => ({ now: () => ms });

describe("task id + record", () => {
  it("derived id matches the SPEC grammar and is deterministic", () => {
    assert.match(TASK, TASK_ID_RE);
    assert.equal(taskIdForSid("root-sid-1", "2026-11-30T09:00:00Z"), TASK);
    assert.notEqual(taskIdForSid("root-sid-2", "2026-11-30T09:00:00Z"), TASK);
    assert.equal(readTaskRecord(SLUG, TASK).root_sid, "root-sid-1");
  });
});

describe("claim table (§2.5)", () => {
  it("no lease → claimed; same sid again → self; lease file is 0600", () => {
    const a = session("sid-a");
    const r = claimLease(SLUG, TASK, a);
    assert.deepEqual([r.ok, r.outcome], [true, "claimed"]);
    assert.equal(claimLease(SLUG, TASK, a).outcome, "self");
    assert.equal(fs.statSync(leasePath(SLUG, TASK)).mode & 0o777, 0o600);
    assert.equal(readActionMeta("sid-a").task_id, TASK);
  });
  it("live holder → refused with its sid8; force without reason → refused; force + reason → stolen (history)", () => {
    claimLease(SLUG, TASK, session("sid-live-holder"));
    const b = session("sid-b");
    const r = claimLease(SLUG, TASK, b);
    assert.deepEqual([r.ok, r.outcome, r.holder.sid8], [false, "refused", "sid-live"]);
    assert.equal(claimLease(SLUG, TASK, b, { force: true }).outcome, "refused");
    const s = claimLease(SLUG, TASK, b, { force: true, reason: "owner said take it" });
    assert.deepEqual([s.ok, s.outcome], [true, "stolen"]);
    assert.equal(readLease(SLUG, TASK).history.at(-1).ev, "stolen");
  });
  it("N2 (a): holder's last lifecycle event is session_end while its pid is ALIVE → dead, claimable", () => {
    const a = session("sid-cleared", { host_pid: process.pid, host_pid_start: readProcessStart(process.pid) });
    claimLease(SLUG, TASK, a);
    appendActionRecord("sid-cleared", { ev: "session_end", reason: "prompt_input_exit" });
    const r = claimLease(SLUG, TASK, session("sid-next"));
    assert.deepEqual([r.ok, r.outcome], [true, "took-over-dead"]);
  });
  it("holder with a live pid and the same start time → refused (no time-based takeover)", () => {
    claimLease(SLUG, TASK, session("sid-pid", { host_pid: process.pid, host_pid_start: readProcessStart(process.pid) }));
    assert.equal(claimLease(SLUG, TASK, session("sid-x")).outcome, "refused");
  });
  it("no pid, heartbeat ≥ 6 h old → dead (time-only row)", () => {
    const t0 = Date.parse("2026-11-30T00:00:00Z");
    claimLease(SLUG, TASK, session("sid-old"), at(t0));
    // its own records are 'now' (newer than t0): put the clock 6 h past the newest record
    const r = claimLease(SLUG, TASK, session("sid-new"), at(Date.now() + 6 * 3600e3 + 60e3));
    assert.equal(r.outcome, "took-over-dead");
  });
  it("yieldable (rate_limit) → claim succeeds without force ('yielded'); a later turn_end puts a holder back to held", () => {
    claimLease(SLUG, TASK, session("sid-y"));
    assert.equal(renewLeaseForEvent("sid-y", [{ ev: "api_fail", reason: "rate_limit" }]), "yieldable");
    assert.deepEqual([readLease(SLUG, TASK).state, readLease(SLUG, TASK).yield_reason], ["yieldable", "rate_limit"]);
    assert.equal(renewLeaseForEvent("sid-y", [{ ev: "turn_end" }]), "held");
    assert.equal(readLease(SLUG, TASK).state, "held");
    renewLeaseForEvent("sid-y", [{ ev: "api_fail", reason: "invalid_request", err: "Prompt is too long: 210000 tokens" }]);
    assert.deepEqual([readLease(SLUG, TASK).state, readLease(SLUG, TASK).yield_reason], ["yieldable", "context_overflow"]);
    const r = claimLease(SLUG, TASK, session("sid-z"));
    assert.deepEqual([r.ok, r.outcome], [true, "yielded"]);
  });
  it("tentative: refused before 10 min; 'tentative-expired' after 10 min without a side effect; a side effect keeps it", () => {
    const t0 = Date.now();
    claimLease(SLUG, TASK, session("sid-t"), { mode: "tentative", ...at(t0) });
    assert.equal(readLease(SLUG, TASK).state, "tentative");
    assert.equal(claimLease(SLUG, TASK, session("sid-u"), at(t0 + 5 * 60e3)).outcome, "refused");
    assert.equal(claimLease(SLUG, TASK, session("sid-u"), at(t0 + LEASE_TIMING.TENTATIVE_WEAK_MS + 1000)).outcome, "tentative-expired");
    // a tentative holder that acted is not weak
    const t1 = Date.now();
    claimLease(SLUG, TASK, session("sid-t2"), { mode: "tentative", force: true, reason: "test reset", ...at(t1) });
    appendActionRecord("sid-t2", { ev: "intent", tool: "Edit", cls: "file_write", tool_use_id: "tu1", in: "a.ts" });
    assert.equal(claimLease(SLUG, TASK, session("sid-v"), at(t1 + LEASE_TIMING.TENTATIVE_WEAK_MS + 1000)).outcome, "refused");
  });
  it("seam MED-3: a bare intent does not confirm (the guard has not decided); a result of a side effect, or the post-guard step, does", () => {
    claimLease(SLUG, TASK, session("sid-tc"), { mode: "tentative" });
    assert.notEqual(renewLeaseForEvent("sid-tc", [{ ev: "intent", cls: "file_write", tool_use_id: "i1" }]), "confirmed");
    assert.equal(readLease(SLUG, TASK).state, "tentative");
    assert.notEqual(renewLeaseForEvent("sid-tc", [{ ev: "result", cls: "read", tool_use_id: "r0" }]), "confirmed", "a read result is no side effect");
    assert.equal(renewLeaseForEvent("sid-tc", [{ ev: "result", cls: "file_write", tool_use_id: "i1" }]), "confirmed", "the side effect ran (e.g. an approved ask)");
    assert.equal(readLease(SLUG, TASK).state, "held");
  });
});

describe("renewal (M4): UserPromptSubmit and Stop renew, throttled to 60 s", () => {
  for (const [name, payload] of [["UserPromptSubmit", { prompt: "go on" }], ["Stop", { last_assistant_message: "done" }]]) {
    it(`${name} refreshes an old heartbeat; a second event within 60 s does not rewrite it`, () => {
      claimLease(SLUG, TASK, session("sid-r"));
      const l = readLease(SLUG, TASK);
      const old = new Date(Date.now() - 5 * 60e3).toISOString();
      fs.writeFileSync(leasePath(SLUG, TASK), JSON.stringify({ ...l, heartbeat: old }));
      const res = ingestHookEvent({ session_id: "sid-r", hook_event_name: name, cwd: "/home/u/w/repo", ...payload }, { noHostLookup: true });
      assert.equal(res.lease, "renewed");
      const hb = readLease(SLUG, TASK).heartbeat;
      assert.ok(Date.parse(hb) > Date.parse(old));
      assert.equal(ingestHookEvent({ session_id: "sid-r", hook_event_name: name, cwd: "/home/u/w/repo", ...payload }, { noHostLookup: true }).lease, "none");
      assert.equal(readLease(SLUG, TASK).heartbeat, hb);
    });
  }
  it("a sid whose lease is now someone else's gets 'lost'", () => {
    claimLease(SLUG, TASK, session("sid-l1"));
    claimLease(SLUG, TASK, session("sid-l2"), { force: true, reason: "test" });
    assert.equal(ingestHookEvent({ session_id: "sid-l1", hook_event_name: "PreToolUse", cwd: "/home/u/w/repo", tool_name: "Bash", tool_use_id: "x1", tool_input: { command: "make" } }, { noHostLookup: true }).lease, "lost");
  });
});

/** Run `n` child processes executing `body` (ESM; `core` = the built core; argv[1] = root, argv[2] = i). */
function children(n, body) {
  const script = `import * as core from ${JSON.stringify(CORE)}; core.setRoot(process.argv[1]); const i = Number(process.argv[2]);\n${body}`;
  return Promise.all(Array.from({ length: n }, (_, i) => new Promise((res, rej) => {
    let out = "";
    const c = spawn(process.execPath, ["--input-type=module", "-e", script, root, String(i)], { stdio: ["ignore", "pipe", "inherit"] });
    c.stdout.on("data", (d) => { out += d; });
    c.on("exit", (code) => (code === 0 ? res(out.trim()) : rej(new Error(`child ${i} exit ${code}`))));
  })));
}

describe("concurrency", () => {
  it("100 concurrent claims on a free task → exactly 1 succeeds", async () => {
    const outs = await children(100, `
      const sid = "racer-" + i;
      const r = core.claimLease(${JSON.stringify(SLUG)}, ${JSON.stringify(TASK)}, { host: "claude-code", host_session_id: sid, hostname: "h", host_pid: null, host_pid_start: null });
      process.stdout.write(JSON.stringify({ sid, ok: r.ok, outcome: r.outcome }));`);
    const res = outs.map((o) => JSON.parse(o));
    const winners = res.filter((r) => r.ok);
    assert.equal(winners.length, 1, JSON.stringify(res.reduce((m, r) => ({ ...m, [r.outcome]: (m[r.outcome] ?? 0) + 1 }), {})));
    assert.equal(readLease(SLUG, TASK).holder.host_session_id, winners[0].sid);
  });
  it("N2 (b): /clear hand-over while 50 outsiders race for the lease → the new sid holds it, 0 outsiders win", async () => {
    claimLease(SLUG, TASK, session("sid-before-clear", { host_pid: process.pid, host_pid_start: readProcessStart(process.pid) }));
    appendActionRecord("sid-before-clear", { ev: "session_end", reason: "clear" });
    session("sid-after-clear");
    const outs = await children(51, `
      if (i === 0) { const t = core.transferLeaseOnClear(${JSON.stringify(SLUG)}, ${JSON.stringify(TASK)}, "sid-before-clear", "sid-after-clear"); process.stdout.write(JSON.stringify({ transfer: t.ok })); }
      else { const r = core.claimLease(${JSON.stringify(SLUG)}, ${JSON.stringify(TASK)}, { host: "claude-code", host_session_id: "outsider-" + i, hostname: "h", host_pid: null, host_pid_start: null }); process.stdout.write(JSON.stringify({ ok: r.ok, outcome: r.outcome })); }`);
    const res = outs.map((o) => JSON.parse(o));
    assert.equal(res[0].transfer, true);
    assert.equal(res.slice(1).filter((r) => r.ok).length, 0);
    const l = readLease(SLUG, TASK);
    assert.equal(l.holder.host_session_id, "sid-after-clear");
    assert.equal(l.holder.host_pid, process.pid, "/clear keeps the process: pid + start unchanged");
    assert.equal(l.history.at(-1).ev, "clear-handover");
    assert.equal(readActionMeta("sid-after-clear").task_id, TASK);
  });
});

describe("review 3 #2: /clear vs finalizer race", () => {
  it("finalizer first (reason=clear) keeps the lease (clear_pending_since) → hand-over succeeds; outsiders need force meanwhile", () => {
    claimLease(SLUG, TASK, session("sid-c1", { host_pid: 4242, host_pid_start: "boot:77" }));
    appendActionRecord("sid-c1", { ev: "session_end", reason: "clear" });
    assert.equal(leaseOnFinalize("sid-c1"), "clear-pending");
    const l = readLease(SLUG, TASK);
    assert.equal(l.holder.host_session_id, "sid-c1");
    assert.ok(l.clear_pending_since);
    assert.equal(claimLease(SLUG, TASK, session("sid-out")).outcome, "refused");
    session("sid-c2", { host_pid: 4242, host_pid_start: "boot:77" });
    assert.equal(findClearPredecessor("sid-c2")?.sid, "sid-c1");
    assert.equal(transferLeaseOnClear(SLUG, TASK, "sid-c1", "sid-c2").ok, true);
    assert.equal(readLease(SLUG, TASK).clear_pending_since, undefined);
  });
  it("old finalizer already freed the lease: hand-over at +5 s succeeds, at +6 s fails (injected clock)", () => {
    const t0 = Date.parse("2026-11-30T10:00:00Z");
    const freed = (ts) => fs.writeFileSync(leasePath(SLUG, TASK), JSON.stringify({ v: 1, task_id: TASK, slug: SLUG, state: "free", holder: null, acquired: ts, heartbeat: ts,
      history: [{ ts, ev: "released-by-clear-finalize", sid: "sid-o1" }] }));
    freed(new Date(t0).toISOString());
    assert.equal(transferLeaseOnClear(SLUG, TASK, "sid-o1", "sid-o2", at(t0 + 5000)).ok, true);
    freed(new Date(t0).toISOString());
    assert.equal(transferLeaseOnClear(SLUG, TASK, "sid-o1", "sid-o2", at(t0 + 6000)).ok, false);
  });
  it("clear-pending window passed (≥ 5 min) → the old holder counts as dead", () => {
    const t0 = Date.now();
    claimLease(SLUG, TASK, session("sid-p1"));
    appendActionRecord("sid-p1", { ev: "session_end", reason: "clear" });
    assert.equal(claimLease(SLUG, TASK, session("sid-p2"), at(t0 + 60e3)).outcome, "refused");
    assert.equal(claimLease(SLUG, TASK, session("sid-p2"), at(t0 + LEASE_TIMING.CLEAR_PENDING_MS + 60e3)).outcome, "took-over-dead");
  });
  it("MED-2: the /clear predecessor is matched by host pid + start time, not by cwd", () => {
    claimLease(SLUG, TASK, session("w1-old", { host_pid: 5001, host_pid_start: "boot:1", cwd0: "/home/u/w/a" }));
    appendActionRecord("w1-old", { ev: "session_end", reason: "clear" });
    session("w2-new", { host_pid: 5002, host_pid_start: "boot:2", cwd0: "/home/u/w/a" }); // other window, same cwd
    assert.equal(findClearPredecessor("w2-new"), null, "another window in the same cwd never inherits");
    session("w1-new", { host_pid: 5001, host_pid_start: "boot:1", cwd0: "/home/u/w/elsewhere" }); // same process after a cd
    assert.equal(findClearPredecessor("w1-new")?.sid, "w1-old");
    session("w1-reused", { host_pid: 5001, host_pid_start: "boot:9" }); // pid reused by another process
    assert.equal(findClearPredecessor("w1-reused"), null);
    session("nopid", {});
    assert.equal(findClearPredecessor("nopid"), null, "unknown host pid → no inheritance (fail closed)");
  });
  it("HIGH-2: a tentative-only holder that ends is unbound and removed from task.sids by the finalizer", () => {
    claimLease(SLUG, TASK, session("tent-only"), { mode: "tentative" });
    ensureTaskRecord(SLUG, { task_id: TASK, root_sid: "root-sid-1", addSids: ["tent-only"] });
    appendActionRecord("tent-only", { ev: "session_end", reason: "prompt_input_exit" });
    assert.equal(leaseOnFinalize("tent-only"), "released");
    assert.equal(readActionMeta("tent-only").task_id, null);
    assert.ok(!readTask(SLUG, TASK).sids.includes("tent-only"));
    // a holder that acted stays a member (D5)
    claimLease(SLUG, TASK, session("acted"), { mode: "tentative" });
    appendActionRecord("acted", { ev: "intent", tool: "Edit", cls: "file_write", tool_use_id: "a1", in: "a.ts" });
    appendActionRecord("acted", { ev: "session_end", reason: "prompt_input_exit" });
    leaseOnFinalize("acted");
    assert.equal(readActionMeta("acted").task_id, TASK);
  });
  it("finalize of a normally ended holder releases the lease and pauses the task", () => {
    claimLease(SLUG, TASK, session("sid-f"));
    appendActionRecord("sid-f", { ev: "session_end", reason: "prompt_input_exit" });
    assert.equal(leaseOnFinalize("sid-f"), "released");
    assert.deepEqual([readLease(SLUG, TASK).state, readLease(SLUG, TASK).holder], ["free", null]);
    assert.equal(readTaskRecord(SLUG, TASK).status, "paused");
    assert.equal(readActionMeta("sid-f").task_id, TASK, "a finalizer release keeps the sid a member of the task");
  });
  it("release by a non-holder does nothing", () => {
    claimLease(SLUG, TASK, session("sid-h"));
    assert.equal(releaseLease(SLUG, TASK, "sid-other"), "not-holder");
    assert.equal(releaseLease(SLUG, TASK, "sid-h"), "released");
  });
});

describe("P1-14 (SPEC review 3 #1): `claude --resume` of a finalized sid", () => {
  /** S held the task, ended (/exit) and was finalized — the finalizer released the lease (§1.6-2) but kept S bound. */
  function finalizedHolder(sid) {
    claimLease(SLUG, TASK, session(sid, { host_pid: 2147483000, host_pid_start: "boot:old" }));
    appendActionRecord(sid, { ev: "intent", tool: "Edit", cls: "file_write", tool_use_id: "e1", in: "a.ts" });
    appendActionRecord(sid, { ev: "session_end", reason: "prompt_input_exit" });
    assert.equal(leaseOnFinalize(sid), "released");
    updateActionMeta(sid, (m) => ({ ...m, finalized_at: new Date().toISOString(), end_reason: "user_exit" }));
    assert.equal(readLease(SLUG, TASK).holder, null);
  }
  /** `claude --resume <sid>`: a new process — SessionStart(resume) record + meta pid/start refreshed (lane A ingest). */
  function resumed(sid) {
    appendActionRecord(sid, { ev: "session_start", reason: "resume" });
    updateActionMeta(sid, (m) => ({ ...m, host_pid: process.pid, host_pid_start: readProcessStart(process.pid), last_event: new Date().toISOString() }));
  }
  it("the resumed sid re-acquires its free lease as held with the NEW host pid; an outsider claim without force is refused", () => {
    finalizedHolder("res-s");
    resumed("res-s");
    assert.equal(resumeLeaseForSid("res-s"), "resumed");
    const l = readLease(SLUG, TASK);
    assert.deepEqual([l.state, l.holder.host_session_id, l.holder.host_pid, l.holder.host_pid_start], ["held", "res-s", process.pid, readProcessStart(process.pid)]);
    assert.equal(l.history.at(-1).ev, "resumed");
    const out = claimLease(SLUG, TASK, session("outsider-1"));
    assert.deepEqual([out.ok, out.outcome], [false, "refused"]);
  });
  it("mirror: an outsider claimed the free lease after the finalize → the resume does NOT take it back", () => {
    finalizedHolder("res-m");
    assert.equal(claimLease(SLUG, TASK, session("outsider-2")).outcome, "claimed");
    resumed("res-m");
    assert.equal(resumeLeaseForSid("res-m"), "held-by-other");
    assert.equal(readLease(SLUG, TASK).holder.host_session_id, "outsider-2");
  });
  it("review MED: a LATE finalize of the previous instance does not free the lease the resumed instance (live pid) holds", () => {
    finalizedHolder("res-late");
    resumed("res-late");
    assert.equal(resumeLeaseForSid("res-late"), "resumed");
    // the detached `ar finalize` of the old instance reaches leaseOnFinalize only now
    assert.equal(leaseOnFinalize("res-late"), "none");
    const l = readLease(SLUG, TASK);
    assert.deepEqual([l.state, l.holder?.host_session_id, l.holder?.host_pid], ["held", "res-late", process.pid]);
  });
  it("review MED mirror: a normal finalize (session_end last) still releases even while the host pid is alive", () => {
    claimLease(SLUG, TASK, session("exit-alive", { host_pid: process.pid, host_pid_start: readProcessStart(process.pid) }));
    appendActionRecord("exit-alive", { ev: "intent", tool: "Edit", cls: "file_write", tool_use_id: "e2", in: "a.ts" });
    appendActionRecord("exit-alive", { ev: "session_end", reason: "prompt_input_exit" });
    assert.equal(leaseOnFinalize("exit-alive"), "released");
  });
  it("review: a tentative-only session that was finalized (unbound) and then resumed takes nothing", () => {
    claimLease(SLUG, TASK, session("tent-res"), { mode: "tentative" });
    appendActionRecord("tent-res", { ev: "session_end", reason: "prompt_input_exit" });
    assert.equal(leaseOnFinalize("tent-res"), "released");
    const before = JSON.stringify(readLease(SLUG, TASK));
    resumed("tent-res");
    assert.equal(resumeLeaseForSid("tent-res"), "none");
    assert.equal(JSON.stringify(readLease(SLUG, TASK)), before);
  });
  it("review LOW: the 'refreshed' branch drops clear_pending_since and turns yieldable back into held", () => {
    claimLease(SLUG, TASK, session("ref-y", { host_pid: 2147483002, host_pid_start: "boot:y" }));
    fs.writeFileSync(leasePath(SLUG, TASK), JSON.stringify({ ...readLease(SLUG, TASK), state: "yieldable", yield_reason: "rate_limit", clear_pending_since: new Date().toISOString() }));
    resumed("ref-y");
    assert.equal(resumeLeaseForSid("ref-y"), "refreshed");
    const l = readLease(SLUG, TASK);
    assert.deepEqual([l.state, l.yield_reason, l.clear_pending_since, l.holder.host_pid], ["held", undefined, undefined, process.pid]);
  });
  it("refreshLeaseHolderPid: the holder's pid + start follow its meta; a non-holder changes nothing", () => {
    claimLease(SLUG, TASK, session("ref-h", { host_pid: 2147483001, host_pid_start: "boot:a" }));
    updateActionMeta("ref-h", (m) => ({ ...m, host_pid: process.pid, host_pid_start: readProcessStart(process.pid) }));
    assert.equal(refreshLeaseHolderPid("ref-h"), true);
    assert.deepEqual([readLease(SLUG, TASK).holder.host_pid, readLease(SLUG, TASK).holder.host_pid_start], [process.pid, readProcessStart(process.pid)]);
    session("ref-other", { host_pid: 4242, host_pid_start: "boot:x" });
    updateActionMeta("ref-other", (m) => ({ ...m, task_id: TASK, task_slug: SLUG }));
    assert.equal(refreshLeaseHolderPid("ref-other"), false);
    assert.equal(readLease(SLUG, TASK).holder.host_session_id, "ref-h");
  });
});

describe("lineage read API (redo guard, SPEC §2.6 #26)", () => {
  it("readTaskLineage(taskId) finds the task without a slug: task.sids ∪ took-over-dead / stolen / clear-handover holders", () => {
    const a = session("lin-a");
    claimLease(SLUG, TASK, a);
    ensureTaskRecord(SLUG, { task_id: TASK, root_sid: "root-sid-1", addSids: ["lin-a"] });
    claimLease(SLUG, TASK, session("lin-b"), { force: true, reason: "owner" }); // stolen: lin-b (prev lin-a)
    const l = readTaskLineage(TASK);
    assert.equal(l.slug, SLUG);
    assert.deepEqual(l.sids.sort(), ["lin-a", "root-sid-1"]);
    assert.ok(l.history.some((h) => h.ev === "stolen" && h.sid === "lin-b" && h.prev === "lin-a" && h.ts));
    assert.deepEqual(l.lineage.sort(), ["lin-a", "lin-b", "root-sid-1"]);
    assert.equal(readTaskLineage("t_20200101_aaaaaa"), null);
    assert.equal(readTaskLineage("../x"), null);
  });
});

describe("claim nonce binding (H2 / N3)", () => {
  const post = (sid, text, over = {}) => ({ session_id: sid, hook_event_name: "PostToolUse", tool_name: "mcp__agent-recall__session_start",
    tool_use_id: "toolu_1", tool_input: { mode: "resume", claim: true }, tool_response: [{ type: "text", text }], ...over });
  it("PostToolUse of the claiming call binds the nonce to the HOOK session_id; the nonce file is consumed", () => {
    session("hook-sid-1");
    const n = writeClaimNonce({ action: "claim", task_id: TASK, slug: SLUG, root_sid: "root-sid-1", tool_use_id: "toolu_1" });
    const r = bindClaimFromHook(post("hook-sid-1", `AgentRecall RESUME …\nclaim_nonce: ${n.nonce} (pending — bound by your next hook event)`));
    assert.equal(r.bound, true);
    assert.equal(r.claim.ok, true);
    assert.equal(readLease(SLUG, TASK).holder.host_session_id, "hook-sid-1");
    assert.equal(fs.existsSync(path.join(claimsDir(), `${n.nonce}.json`)), false);
    assert.ok(readTaskRecord(SLUG, TASK).sids.includes("hook-sid-1"));
  });
  it("structuredContent shape (JSON string) also binds; release nonce frees the lease", () => {
    session("hook-sid-2");
    const n = writeClaimNonce({ action: "claim", task_id: TASK, slug: SLUG, root_sid: "root-sid-1" });
    assert.equal(bindClaimFromHook(post("hook-sid-2", "", { tool_response: JSON.stringify({ text: `claim_nonce: ${n.nonce}` }) })).claim.ok, true);
    const rel = writeClaimNonce({ action: "release", task_id: TASK, slug: SLUG, root_sid: "root-sid-1" });
    assert.equal(bindClaimFromHook(post("hook-sid-2", `claim_nonce: ${rel.nonce}`)).release, "released");
    assert.equal(readLease(SLUG, TASK).holder, null);
  });
  it("forged, expired, and mismatched-tool_use_id nonces are ignored", () => {
    session("hook-sid-3");
    assert.equal(bindClaimFromHook(post("hook-sid-3", "claim_nonce: abcdefghijklmnop")).bound, false);
    const old = writeClaimNonce({ action: "claim", task_id: TASK, slug: SLUG, root_sid: "root-sid-1", now: Date.now() - 121_000 });
    const r = bindClaimFromHook(post("hook-sid-3", `claim_nonce: ${old.nonce}`));
    assert.deepEqual([r.bound, r.why], [false, "expired"]);
    const n = writeClaimNonce({ action: "claim", task_id: TASK, slug: SLUG, root_sid: "root-sid-1", tool_use_id: "toolu_other" });
    assert.equal(bindClaimFromHook(post("hook-sid-3", `claim_nonce: ${n.nonce}`)).why, "tool_use_id mismatch");
    assert.equal(readLease(SLUG, TASK), null);
    assert.equal(bindClaimFromHook(post("hook-sid-3", `claim_nonce: ${n.nonce}`, { tool_name: "Bash" })).bound, false);
  });
  it("a refused claim never makes the sid a task member; a busy lease lock keeps the nonce for a retry", () => {
    claimLease(SLUG, TASK, session("holder-live"));
    session("hook-sid-4");
    const n = writeClaimNonce({ action: "claim", task_id: TASK, slug: SLUG, root_sid: "root-sid-1" });
    const r = bindClaimFromHook(post("hook-sid-4", `claim_nonce: ${n.nonce}`));
    assert.equal(r.claim.outcome, "refused");
    assert.ok(!readTaskRecord(SLUG, TASK).sids.includes("hook-sid-4"));
    const n2 = writeClaimNonce({ action: "claim", task_id: TASK, slug: SLUG, root_sid: "root-sid-1" });
    const unlock = acquireSidLock(TASK, "lease");
    try { assert.equal(bindClaimFromHook(post("hook-sid-4", `claim_nonce: ${n2.nonce}`)).bound, false); } finally { unlock(); }
    assert.ok(fs.existsSync(path.join(claimsDir(), `${n2.nonce}.json`)), "nonce kept for the PreToolUse retry");
  });
  it("LOW: only a claim_nonce at the START of a line binds (a title quoting one cannot block or forge it)", () => {
    session("hook-sid-5");
    const n = writeClaimNonce({ action: "claim", task_id: TASK, slug: SLUG, root_sid: "root-sid-1" });
    const r = bindClaimFromHook(post("hook-sid-5", `AgentRecall RESUME — task x · "see claim_nonce: abcdefghijklmnop" · …\nclaim_nonce: ${n.nonce} (pending)`));
    assert.equal(r.nonce, n.nonce);
    assert.equal(r.claim.ok, true);
  });
  it("LOW: a force reason is scrubbed in the nonce file and the lease history", () => {
    claimLease(SLUG, TASK, session("holder-x"));
    session("hook-sid-6");
    const secret = "sk-" + "ant-" + "api03-" + "A".repeat(40);
    const n = writeClaimNonce({ action: "claim", task_id: TASK, slug: SLUG, root_sid: "root-sid-1", force: true, reason: `owner ok ${secret}` });
    assert.ok(!fs.readFileSync(path.join(claimsDir(), `${n.nonce}.json`), "utf-8").includes(secret));
    bindClaimFromHook(post("hook-sid-6", `claim_nonce: ${n.nonce}`));
    const l = readLease(SLUG, TASK);
    assert.equal(l.history.at(-1).ev, "stolen");
    assert.ok(!JSON.stringify(l).includes(secret));
  });
  it("MED-1: a refused claim is recorded in meta, answered with REFUSED context, and makes the next PreToolUse 'lost'", () => {
    claimLease(SLUG, TASK, session("holder-y"));
    session("hook-sid-7");
    const n = writeClaimNonce({ action: "claim", task_id: TASK, slug: SLUG, root_sid: "root-sid-1" });
    const r = bindClaimFromHook(post("hook-sid-7", `claim_nonce: ${n.nonce}`));
    assert.match(r.context, /claim REFUSED — task t_\d{8}_[a-z2-7]{6} is held by live claude-code holder-y; STOP/);
    assert.equal(readActionMeta("hook-sid-7").claim_refused?.task_id, TASK);
    const res = ingestHookEvent({ session_id: "hook-sid-7", hook_event_name: "PreToolUse", cwd: "/home/u/w/repo", tool_name: "Bash", tool_use_id: "z1", tool_input: { command: "make" } }, { noHostLookup: true });
    assert.equal(res.lease, "lost");
    // and a successful bind says so
    session("hook-sid-8");
    releaseLease(SLUG, TASK, "holder-y");
    const n2 = writeClaimNonce({ action: "claim", task_id: TASK, slug: SLUG, root_sid: "root-sid-1" });
    assert.match(bindClaimFromHook(post("hook-sid-8", `claim_nonce: ${n2.nonce}`)).context, /claim bound — you hold task t_/);
  });
  it("N-MED-1: after a REFUSED claim, release:true clears the refusal — the next PreToolUse reads 'none', not 'lost'", () => {
    claimLease(SLUG, TASK, session("holder-z"));
    session("hook-sid-9");
    const n = writeClaimNonce({ action: "claim", task_id: TASK, slug: SLUG, root_sid: "root-sid-1" });
    assert.equal(bindClaimFromHook(post("hook-sid-9", `claim_nonce: ${n.nonce}`)).claim.outcome, "refused");
    const rel = writeClaimNonce({ action: "release", task_id: TASK, slug: SLUG, root_sid: "root-sid-1" });
    bindClaimFromHook(post("hook-sid-9", `claim_nonce: ${rel.nonce}`)); // not the holder → "not-holder", still clears the mark
    assert.equal(readActionMeta("hook-sid-9").claim_refused ?? null, null);
    const res = ingestHookEvent({ session_id: "hook-sid-9", hook_event_name: "PreToolUse", cwd: "/home/u/w/repo", tool_name: "Bash", tool_use_id: "z9", tool_input: { command: "make other" } }, { noHostLookup: true });
    assert.equal(res.lease, "none");
  });
  it("LOW: during clear-pending, a claimant of the SAME host process (pid + start) takes the lease as clear-handover; others are refused", () => {
    claimLease(SLUG, TASK, session("pre-clear", { host_pid: 6100, host_pid_start: "boot:61" }));
    appendActionRecord("pre-clear", { ev: "session_end", reason: "clear" });
    assert.equal(claimLease(SLUG, TASK, session("other-proc", { host_pid: 6200, host_pid_start: "boot:62" })).outcome, "refused");
    const r = claimLease(SLUG, TASK, session("post-clear", { host_pid: 6100, host_pid_start: "boot:61" }));
    assert.deepEqual([r.ok, r.outcome], [true, "clear-handover"]);
    assert.equal(readLease(SLUG, TASK).holder.host_session_id, "post-clear");
  });
  it("LOW: a task_dir outside the store root is never used for renewal", () => {
    claimLease(SLUG, TASK, session("dir-sid"));
    const outside = path.join(os.tmpdir(), "elsewhere", TASK);
    updateActionMeta("dir-sid", (m) => ({ ...m, task_dir: outside }));
    const old = new Date(Date.now() - 600e3).toISOString();
    const l = { ...readLease(SLUG, TASK), heartbeat: old };
    fs.writeFileSync(leasePath(SLUG, TASK), JSON.stringify(l));
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, "lease.json"), JSON.stringify(l));
    renew("dir-sid", [{ ev: "prompt" }]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(outside, "lease.json"), "utf-8")).heartbeat, old, "the foreign dir is not touched");
    assert.notEqual(readLease(SLUG, TASK).heartbeat, old, "the real lease (resolved under the root) is renewed");
    fs.rmSync(path.join(os.tmpdir(), "elsewhere"), { recursive: true, force: true });
  });
  it("N3 2b: a side-effect PreToolUse consumes a nonce whose MCP pid descends from THIS session's host pid only", () => {
    // process tree (stubbed /proc): 900 claude → 901 mcp server; 800 other claude → 801 its mcp server
    const tree = { 901: 900, 900: 1, 801: 800, 800: 1 };
    const deps = { ...defaultLivenessDeps, platform: "linux", readFile: (p) => {
      const pid = Number(/\/proc\/(\d+)\/stat/.exec(p)?.[1]);
      if (!(pid in tree)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return `${pid} (node) S ${tree[pid]} 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 5555 0 0`;
    }, readlink: () => "/usr/bin/node" };
    session("mine", { host_pid: 900 });
    const theirs = writeClaimNonce({ action: "claim", task_id: TASK, slug: SLUG, root_sid: "root-sid-1", mcp_pid: 801 });
    assert.equal(consumePendingNonces("mine", { deps }).length, 0, "another session's nonce is not consumed");
    assert.ok(fs.existsSync(path.join(claimsDir(), `${theirs.nonce}.json`)));
    const own = writeClaimNonce({ action: "claim", task_id: TASK, slug: SLUG, root_sid: "root-sid-1", mcp_pid: 901 });
    const r = consumePendingNonces("mine", { deps });
    assert.equal(r.length, 1);
    assert.equal(r[0].nonce, own.nonce);
    assert.equal(readLease(SLUG, TASK).holder.host_session_id, "mine");
    assert.ok(readActionLogHas("mine", (x) => x.ev === "claim" && x.x?.via === "pretool"));
  });
});

function readActionLogHas(sid, pred) {
  const text = fs.readFileSync(path.join(root, "action-log", `${sid}.jsonl`), "utf-8");
  return text.split("\n").filter(Boolean).map((l) => JSON.parse(l)).some(pred);
}

describe("seam-2 LOW-5: one 'lease lost' notion — a provably dead other holder is not 'lost'", () => {
  it("the other holder's pid is gone → renewal reports none (G5 gives the claim hint); mirror: a holder of unknown liveness → lost", () => {
    claimLease(SLUG, TASK, session("dead-holder", { host_pid: 2147483000, host_pid_start: "boot:old" }));
    session("bound-me", { task_id: TASK, task_slug: SLUG });
    assert.equal(renewLeaseForEvent("bound-me", [{ ev: "intent", cls: "exec", tool_use_id: "x1" }]), "none");
    claimLease(SLUG, TASK, session("live-holder"), { force: true, reason: "test" });
    assert.equal(renewLeaseForEvent("bound-me", [{ ev: "intent", cls: "exec", tool_use_id: "x2" }]), "lost");
  });
});

describe("seam-3 LOW-2 / LOW-3 (lease side)", () => {
  it("LOW-2: an approved ask still running at SIGKILL counts as acted → the session stays a member; mirror: a declined ask (interrupt) is tentative-only → unbound, removed", () => {
    claimLease(SLUG, TASK, session("ask-run"), { mode: "tentative" });
    ensureTaskRecord(SLUG, { task_id: TASK, root_sid: "root-sid-1", addSids: ["ask-run"] });
    appendActionRecord("ask-run", { ev: "intent", tool: "Bash", cls: "external", tool_use_id: "k1", in: "./deploy.sh" });
    appendActionRecord("ask-run", { ev: "guard", tool_use_id: "k1", x: { rule: "G2", decision: "ask" } });
    assert.equal(leaseOnFinalize("ask-run"), "released");
    assert.equal(readActionMeta("ask-run").task_id, TASK, "still bound");
    assert.ok(readTaskRecord(SLUG, TASK).sids.includes("ask-run"));
    claimLease(SLUG, TASK, session("ask-no"), { mode: "tentative" });
    ensureTaskRecord(SLUG, { task_id: TASK, root_sid: "root-sid-1", addSids: ["ask-no"] });
    appendActionRecord("ask-no", { ev: "intent", tool: "Bash", cls: "external", tool_use_id: "k2", in: "./deploy.sh" });
    appendActionRecord("ask-no", { ev: "guard", tool_use_id: "k2", x: { rule: "G2", decision: "ask" } });
    appendActionRecord("ask-no", { ev: "interrupt", tool_use_id: "k2" });
    assert.equal(leaseOnFinalize("ask-no"), "released");
    assert.ok(!readActionMeta("ask-no").task_id, "tentative-only → unbound");
    assert.ok(!readTaskRecord(SLUG, TASK).sids.includes("ask-no"));
  });
  it("LOW-3 (b): after session_end, before finalize, pid alive → renewal is not 'lost' (a claim takes it over); mirror: no session_end → lost", () => {
    claimLease(SLUG, TASK, session("ended-h", { host_pid: process.pid, host_pid_start: readProcessStart(process.pid) }));
    appendActionRecord("ended-h", { ev: "session_end", reason: "prompt_input_exit" });
    session("bound-2", { task_id: TASK, task_slug: SLUG });
    assert.equal(renewLeaseForEvent("bound-2", [{ ev: "intent", cls: "exec", tool_use_id: "y1" }]), "none");
    assert.equal(claimLease(SLUG, TASK, session("taker-1")).outcome, "took-over-dead", "the claim table agrees");
    claimLease(SLUG, TASK, session("live-h2", { host_pid: process.pid, host_pid_start: readProcessStart(process.pid) }), { force: true, reason: "test" });
    assert.equal(renewLeaseForEvent("bound-2", [{ ev: "intent", cls: "exec", tool_use_id: "y2" }]), "lost");
  });
});

