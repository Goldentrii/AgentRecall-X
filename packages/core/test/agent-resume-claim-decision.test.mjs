// decision #96 (rel362 RI): ONE claim decision. The MCP pre-check of session_start({mode:"resume", claim:true}) refused
// every claim on a task whose holder is alive, while the claim table that the binding hook runs (claimLease) grants a
// live holder's `yieldable` lease as `yielded` (and a weak tentative one as `tentative-expired`). A rate-limited agent's
// task could therefore not be taken over without force. These tests pin the two paths to one verdict.
import { beforeEach, afterEach } from "node:test";
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  setRoot, resetRoot, appendActionRecord, updateActionMeta, readProcessStart, listResumableTasks, sessionStartResume, claimLease, readLease,
  leasePath, renewLeaseForEvent, holderForSid, claimsDir, bindClaimFromHook, readActionLog, LEASE_TIMING, claimDecision, claimLabel, isOwnHolder,
  leaseHolderVerdict,
} from "agent-recall-core";

const SLUG = "claim-dec";
const ME = { pid: process.pid, start: readProcessStart(process.pid) };
/** A host process that is not the holder's (the MCP path found its host, and it is another process). */
const OTHER = { pid: 777002, start: "boot:OTHER" };
let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-claimdec-")); setRoot(root); });
afterEach(() => { resetRoot(); fs.rmSync(root, { recursive: true, force: true }); });

/** The interrupted root session that makes the task resumable; returns the task id. */
function resumableTask() {
  const ended = new Date(Date.now() - 3600e3).toISOString();
  updateActionMeta("root-k", () => ({ sid: "root-k", host: "claude-code", host_session_id: "root-k", hostname: os.hostname(), host_pid: null, host_pid_start: null,
    transcript_path: null, cwd0: "/home/u/w/repo", git_root: null, worktree: null, project_slug: SLUG, task_id: null, started: new Date(Date.now() - 4000e3).toISOString(),
    last_event: ended, finalized_at: ended, end_reason: "killed_mid_tool", end_signals: ["open-intent"], revision: 1 }));
  appendActionRecord("root-k", { ev: "prompt", in: "migrate the cache table" });
  appendActionRecord("root-k", { ev: "intent", tool: "Bash", cls: "exec", tool_use_id: "tu-k", in: "npm run migrate", in_sha: "abababababababab" });
  return listResumableTasks({ slug: SLUG })[0].task_id;
}
/** A session meta (+ session_start, prompt); `proc` = this test process as its host (alive), else no pid. */
function session(sid, proc = false) {
  updateActionMeta(sid, () => ({ sid, host: "claude-code", host_session_id: sid, hostname: os.hostname(), host_pid: proc ? ME.pid : null, host_pid_start: proc ? ME.start : null,
    transcript_path: null, cwd0: "/home/u/w/repo", git_root: null, worktree: null, project_slug: SLUG, task_id: null, started: new Date().toISOString(),
    last_event: new Date().toISOString(), finalized_at: null, end_reason: null, end_signals: [], revision: 0 }));
  appendActionRecord(sid, { ev: "session_start", reason: "startup" });
  appendActionRecord(sid, { ev: "prompt", in: "working" });
  return holderForSid(sid);
}
const nonceOf = (text) => /claim_nonce: ([a-z2-7]{16})/.exec(text)?.[1] ?? null;
const post = (sid, text) => ({ session_id: sid, hook_event_name: "PostToolUse", tool_name: "mcp__agent-recall__session_start",
  tool_use_id: "toolu_cd", tool_input: { mode: "resume", claim: true }, tool_response: [{ type: "text", text }] });
const preRefused = (r) => r.kind === "error" && /held by live|being handed over by \/clear/.test(r.text);
const nonces = () => (fs.existsSync(claimsDir()) ? fs.readdirSync(claimsDir()).length : 0);

describe("decision #96: a live holder's YIELDABLE lease is claimable through session_start (pre-check == claim table)", () => {
  for (const [label, ev, reason] of [
    ["rate_limit", { ev: "api_fail", reason: "rate_limit" }, "rate_limit"],
    ["context overflow", { ev: "api_fail", reason: "invalid_request", err: "Prompt is too long: 210000 tokens > 200000 maximum" }, "context_overflow"],
  ]) {
    it(`live holder, lease yieldable (${label}) → NOT pre-refused, a nonce is written, the hook binds with outcome 'yielded'`, () => {
      const id = resumableTask();
      claimLease(SLUG, id, session("holder-live", true));
      assert.equal(renewLeaseForEvent("holder-live", [ev]), "yieldable");
      assert.deepEqual([readLease(SLUG, id).state, readLease(SLUG, id).yield_reason], ["yieldable", reason]);
      const r = sessionStartResume({ slug: SLUG, task_id: id, claim: true, hooksActive: true });
      assert.notEqual(r.kind, "error", r.text);
      const n = nonceOf(r.text);
      assert.ok(n, "a claim nonce is in the briefing");
      assert.equal(nonces(), 1);
      session("hook-x");
      const b = bindClaimFromHook(post("hook-x", r.text));
      assert.equal(b.bound, true);
      assert.equal(b.claim.outcome, "yielded");
      assert.equal(readLease(SLUG, id).holder.host_session_id, "hook-x");
      assert.equal(readLease(SLUG, id).state, "held");
      const rec = readActionLog("hook-x").records.find((x) => x.ev === "claim");
      assert.deepEqual([rec.x.outcome, rec.x.via], ["yielded", "hook"]);
      assert.equal(nonces(), 0);
    });
  }
  it("mirror: a live HELD holder is still pre-refused with the STOP instruction, and no nonce is written", () => {
    const id = resumableTask();
    claimLease(SLUG, id, session("holder-held", true));
    const r = sessionStartResume({ slug: SLUG, task_id: id, claim: true, hooksActive: true, ownHost: OTHER });
    assert.equal(r.kind, "error");
    assert.match(r.text, /held by live claude-code holder-h/);
    assert.match(r.text, /STOP and report to the human; do not work on this task/);
    assert.equal(nonces(), 0);
    assert.equal(claimLease(SLUG, id, session("other")).outcome, "refused", "and the claim table agrees");
  });
  it("mirror: a clear-pending lease of ANOTHER process is still refused (pre-check and claim table); force + reason still steals", () => {
    const id = resumableTask();
    claimLease(SLUG, id, session("holder-clr", true));
    appendActionRecord("holder-clr", { ev: "session_end", reason: "clear" });
    const r = sessionStartResume({ slug: SLUG, task_id: id, claim: true, hooksActive: true, ownHost: OTHER });
    assert.equal(r.kind, "error");
    assert.match(r.text, /being handed over by \/clear in claude-code holder-c/);
    assert.equal(nonces(), 0);
    const other = session("other-proc"); // no pid: another process
    assert.equal(claimLease(SLUG, id, other).outcome, "refused");
    assert.equal(claimLease(SLUG, id, other, { force: true, reason: "owner said so" }).outcome, "stolen");
  });
  for (const mode of ["held", "tentative"]) {
    it(`review MED: own host unknown (no sid, no host) — the caller's OWN live ${mode} lease is NOT pre-refused; the hook binds it as 'self'`, () => {
      const id = resumableTask();
      claimLease(SLUG, id, session("hook-own", true), { mode, record: false }); // e.g. its H3 tentative claim, or a re-claim
      const r = sessionStartResume({ slug: SLUG, task_id: id, claim: true, hooksActive: true, ownHost: null });
      assert.notEqual(r.kind, "error", r.text);
      assert.ok(nonceOf(r.text));
      const b = bindClaimFromHook(post("hook-own", r.text));
      assert.equal(b.claim.outcome, "self");
      assert.equal(readLease(SLUG, id).holder.host_session_id, "hook-own");
    });
  }
  it("review MED mirror: own host unknown, someone else's live HELD lease — not pre-refused, and the hook refuses LOUDLY (REFUSED … STOP)", () => {
    const id = resumableTask();
    claimLease(SLUG, id, session("holder-else", true), { record: false });
    const r = sessionStartResume({ slug: SLUG, task_id: id, claim: true, hooksActive: true, ownHost: null });
    assert.notEqual(r.kind, "error", r.text);
    session("hook-y");
    const b = bindClaimFromHook(post("hook-y", r.text));
    assert.equal(b.claim.outcome, "refused");
    assert.match(b.context, /claim REFUSED — task t_\d{8}_[a-z2-7]{6} is held by live claude-code holder-e; STOP and report to the human/);
    assert.equal(readLease(SLUG, id).holder.host_session_id, "holder-else");
  });
});

describe("decision #96 property: for every lease state × holder liveness × claimant, pre-check verdict == claimLease verdict", () => {
  const STATES = ["free", "held", "tentative-fresh", "tentative-weak", "tentative-weak-acted", "yieldable-rate_limit", "yieldable-context_overflow"];
  const LIVENESS = ["alive", "dead", "clear-pending"];
  const CLAIMANTS = ["same-sid", "other-sid-other-process", "other-sid-same-process"];
  const NOW = Date.now();
  /** Build one combination in a fresh root; returns { id, claimant, own }. */
  function build(state, liveness, claimant) {
    const id = resumableTask();
    const h = session("holder", true);
    claimLease(SLUG, id, h, { record: false });
    const l = readLease(SLUG, id);
    const acquired = state.startsWith("tentative-weak") ? new Date(NOW - LEASE_TIMING.TENTATIVE_WEAK_MS - 60e3).toISOString() : new Date(NOW - 1000).toISOString();
    const next = state === "free" ? { ...l, state: "free", holder: null }
      : { ...l, acquired, state: state.startsWith("tentative") ? "tentative" : state.startsWith("yieldable") ? "yieldable" : "held",
          ...(state.startsWith("yieldable") ? { yield_reason: state.slice("yieldable-".length) } : {}) };
    fs.writeFileSync(leasePath(SLUG, id), JSON.stringify(next));
    if (state === "tentative-weak-acted") appendActionRecord("holder", { ev: "intent", tool: "Edit", cls: "file_write", tool_use_id: "e1", in: "a.ts" });
    if (liveness === "dead") appendActionRecord("holder", { ev: "session_end", reason: "prompt_input_exit" });
    if (liveness === "clear-pending") appendActionRecord("holder", { ev: "session_end", reason: "clear" });
    const sid = claimant === "same-sid" ? "holder" : "claimant";
    const c = claimant === "same-sid" ? holderForSid("holder")
      : claimant === "other-sid-same-process" ? session("claimant", true)
      : { ...session("claimant", false), host_pid: OTHER.pid, host_pid_start: OTHER.start }; // another (known) host process
    return { id, sid, claimant: c, own: c.host_pid != null ? { pid: c.host_pid, start: c.host_pid_start } : null };
  }
  const rows = [];
  for (const state of STATES) for (const liveness of (state === "free" ? ["alive"] : LIVENESS)) for (const claimant of CLAIMANTS) for (const forced of [false, true]) rows.push([state, liveness, claimant, forced]);
  const fresh = () => { resetRoot(); fs.rmSync(root, { recursive: true, force: true }); root = fs.mkdtempSync(path.join(os.tmpdir(), "ar-claimdec-")); setRoot(root); };
  /** What the pre-check knows of the caller: hook = sid + host; mcp = host only; none = nothing (no host found / start unreadable). */
  const IDENTITY = {
    hook: (b) => ({ ownSid: b.sid, ownHost: b.own }),
    mcp: (b) => ({ ownHost: b.own }),
    none: () => ({ ownHost: null }),
  };
  for (const [ident, rule] of [["hook", "pre-check refused ⇔ claimLease refused"], ["mcp", "never stricter than claimLease; equal for a claimant in another process"], ["none", "never stricter than claimLease (incl. the caller's own lease)"]]) {
    it(`identity '${ident}' × forced: ${rows.length} combinations — ${rule}`, () => {
      const diff = [];
      for (const [state, liveness, claimant, forced] of rows) {
        if (ident === "mcp" && claimant === "same-sid") continue; // the MCP path cannot name a sid ("none" keeps it: the caller's own lease, identity unknown)
        fresh();
        const b = build(state, liveness, claimant);
        const force = forced ? { force: true, reason: "owner agreed" } : {};
        const pre = sessionStartResume({ slug: SLUG, task_id: b.id, claim: true, hooksActive: true, now: NOW, ...IDENTITY[ident](b), ...force });
        assert.ok(pre.kind !== "error" || preRefused(pre), `${state}/${liveness}/${claimant}/${forced}: unexpected error ${pre.text}`);
        const tab = claimLease(SLUG, b.id, b.claimant, { now: () => NOW, record: false, ...force });
        const key = `${state}/${liveness}/${claimant}/forced=${forced}`;
        const p = preRefused(pre), t = tab.outcome === "refused";
        if (ident === "hook" && p !== t) diff.push(`${key}: pre-check ${p ? "refused" : "allowed"}, claimLease ${tab.outcome}`);
        if (ident !== "hook" && p && !t) diff.push(`${key}: pre-check refused but claimLease ${tab.outcome}`);
        if (ident === "mcp" && claimant === "other-sid-other-process" && p !== t) diff.push(`${key}: pre-check ${p} vs claimLease ${t}`);
      }
      assert.deepEqual(diff, []);
    });
  }
  it("review LOW: claimLabel / isOwnHolder own-rows agree with claimDecision ('yours' ⇔ self, 'clear pending — yours' ⇔ clear-handover)", () => {
    const diff = [];
    for (const [state, liveness, claimant, forced] of rows) {
      if (forced || state === "free") continue;
      for (const ident of ["hook", "mcp"]) {
        if (ident === "mcp" && claimant === "same-sid") continue;
        fresh();
        const b = build(state, liveness, claimant);
        const { ownSid = null, ownHost = null } = IDENTITY[ident](b);
        const c = listResumableTasks({ slug: SLUG, includeAll: true, taskId: b.id })[0];
        const label = claimLabel(c, ownSid, undefined, ownHost);
        const own = ownHost?.start ? ownHost : null;
        const d = claimDecision({ lease: c.lease, now: Date.now(), forced: false, holderActedSince: () => false,
          claimant: { host_session_id: ownSid ?? null, host_pid: own?.pid ?? null, host_pid_start: own?.start ?? null },
          verdict: () => leaseHolderVerdict(c.lease) });
        const self = d.kind === "granted" && d.outcome === "self", handover = d.kind === "granted" && d.outcome === "clear-handover";
        const key = `${ident}:${state}/${liveness}/${claimant}`;
        if (/^(held by you|tentative)$/.test(label) !== self) diff.push(`${key}: label '${label}' vs decision ${JSON.stringify(d)}`);
        if ((label === "clear pending — yours: claim:true to inherit") !== handover) diff.push(`${key}: label '${label}' vs decision ${JSON.stringify(d)}`);
        if (liveness !== "clear-pending" && isOwnHolder(c.lease.holder, ownSid, ownHost) !== self) diff.push(`${key}: isOwnHolder vs decision ${JSON.stringify(d)}`);
      }
    }
    assert.deepEqual(diff, []);
  });
  it("the table itself (claimLease, sid known): the expected grant/refuse map is unchanged by the refactor", () => {
    const got = {};
    for (const [state, liveness, claimant, forced] of rows) {
      if (forced) continue;
      fresh();
      const b = build(state, liveness, claimant);
      got[`${state}/${liveness}/${claimant}`] = claimLease(SLUG, b.id, b.claimant, { now: () => NOW, record: false }).outcome;
    }
    const want = (state, liveness, claimant) => {
      if (state === "free") return "claimed";
      if (claimant === "same-sid") return "self";
      if (liveness === "clear-pending") return claimant === "other-sid-same-process" ? "clear-handover" : "refused";
      if (liveness === "dead") return "took-over-dead";
      if (state.startsWith("yieldable")) return "yielded";
      if (state === "tentative-weak") return "tentative-expired";
      return "refused";
    };
    const diff = rows.filter(([s, l, c, f]) => !f && got[`${s}/${l}/${c}`] !== want(s, l, c)).map(([s, l, c]) => `${s}/${l}/${c}: ${got[`${s}/${l}/${c}`]} (want ${want(s, l, c)})`);
    assert.deepEqual(diff, []);
  });
});
