// agent-resume P1-10 (b,c,d,f) — holderAlive table rows 0-6 with injected clock / ps / proc, plus real child processes.
import { it, describe } from "../../../scripts/test-helpers/posix-only.mjs"; // decision #80: resume is POSIX-only (skipped on Windows)
import assert from "node:assert/strict";
import * as os from "node:os";
import { spawn } from "node:child_process";
import { holderAlive, pidState, readProcessStart, findHostProcess, defaultLivenessDeps } from "agent-recall-core";

const T0 = Date.parse("2026-11-30T12:00:00Z");
const err = (code) => Object.assign(new Error(code), { code });
function deps(over = {}) {
  return {
    platform: "linux", hostname: () => "h1", now: () => T0,
    kill0: () => {}, readFile: (p) => (p.endsWith("boot_id") ? "boot-A\n" : `123 (claude) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 5555 0 0`),
    readlink: () => "/usr/bin/node", ps: () => "", ...over,
  };
}
const holder = (over = {}) => ({ host_session_id: "s", hostname: "h1", host_pid: 123, host_pid_start: "boot-A:5555", heartbeat: new Date(T0 - 2 * 3600e3).toISOString(), ...over });

describe("holderAlive rows (§2.5)", () => {
  it("row 0: session_end last → dead regardless of a live pid", () => assert.deepEqual([holderAlive(holder(), true, deps()).alive, holderAlive(holder(), true, deps()).row], [false, 0]));
  it("row 1: ESRCH → dead", () => assert.equal(holderAlive(holder(), false, deps({ kill0: () => { throw err("ESRCH"); } })).row, 1));
  it("(b) row 4: same host, pid alive, same start, idle 2 h → alive (no time-based takeover)", () => {
    const v = holderAlive(holder(), false, deps());
    assert.deepEqual([v.alive, v.row], [true, 4]);
  });
  it("(c) row 2: pid reused (readable, different start) → dead", () => {
    const v = holderAlive(holder({ host_pid_start: "boot-A:1111" }), false, deps());
    assert.deepEqual([v.alive, v.row], [false, 2]);
  });
  it("(f) Linux boot_id changed → dead", () => assert.equal(holderAlive(holder({ host_pid_start: "boot-OLD:5555" }), false, deps()).alive, false));
  it("(f) unreadable /proc stat, ps failing or empty, EPERM → alive (row 3), never dead", () => {
    assert.deepEqual(holderAlive(holder(), false, deps({ readFile: () => { throw err("EACCES"); } })).row, 3);
    const mac = { platform: "darwin" };
    assert.equal(holderAlive(holder({ host_pid_start: "Mon Nov 30 10:00:00 2026" }), false, deps({ ...mac, ps: () => { throw err("EPERM"); } })).alive, true);
    assert.equal(holderAlive(holder({ host_pid_start: "Mon Nov 30 10:00:00 2026" }), false, deps({ ...mac, ps: () => "" })).alive, true);
    assert.equal(holderAlive(holder(), false, deps({ kill0: () => { throw err("EPERM"); } })).alive, true);
    assert.equal(holderAlive(holder(), false, deps({ kill0: () => { throw err("EINVAL"); } })).alive, true);
  });
  it("(d) row 5: no pid → 5 h 59 m alive, 6 h 01 m dead (injected clock)", () => {
    const h = (ms) => holder({ host_pid: null, host_pid_start: null, heartbeat: new Date(T0 - ms).toISOString() });
    assert.equal(holderAlive(h((5 * 60 + 59) * 60e3), false, deps()).alive, true);
    assert.equal(holderAlive(h((6 * 60 + 1) * 60e3), false, deps()).alive, false);
  });
  it("row 6: other host (its pid is not a live local process with the same start) → 30 min TTL", () => {
    const gone = deps({ kill0: () => { throw err("ESRCH"); } }); // fix round 1 M7: same pid + start = alive on any hostname
    // a REMOTE holder carries another machine's boot_id (fix round 3 N6: the same boot_id means the same machine)
    const remote = (ms) => holder({ hostname: "h2", host_pid_start: "boot-REMOTE:5555", heartbeat: new Date(T0 - ms).toISOString() });
    assert.equal(holderAlive(remote(29 * 60e3), false, gone).alive, true);
    assert.equal(holderAlive(remote(31 * 60e3), false, gone).alive, false);
  });
});

describe("real processes", () => {
  it("(a) a SIGKILLed child is gone (ESRCH) → dead; a live child with the recorded start time → alive", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    await new Promise((r) => setTimeout(r, 150));
    const start = readProcessStart(child.pid);
    const h = { host_session_id: "s", hostname: os.hostname(), host_pid: child.pid, host_pid_start: start, heartbeat: new Date(Date.now() - 2 * 3600e3).toISOString() };
    if (start != null) assert.equal(holderAlive(h, false).alive, true);
    child.kill("SIGKILL");
    await new Promise((r) => child.on("exit", r));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(pidState(child.pid), "gone");
    const v = holderAlive(h, false);
    assert.equal(v.alive, false);
    assert.equal(v.row, 1);
  });
  it("findHostProcess matches comm / args / exe within 8 levels (stubbed chain)", () => {
    const chain = { 10: [9, "sh", "sh -c ar hook-pretool", "/bin/sh"], 9: [8, "node", "node /usr/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe", "/usr/bin/node"], 8: [1, "init", "", ""] };
    const d = deps({
      readFile: (p) => {
        if (p.endsWith("boot_id")) return "boot-A";
        const pid = Number(p.split("/")[2]);
        const [pp, comm, args] = chain[pid];
        if (p.endsWith("/cmdline")) return args.split(" ").join("\0");
        return `${pid} (${comm}) S ${pp} 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 777 0 0`;
      },
      readlink: (p) => chain[Number(p.split("/")[2])][3],
    });
    const hp = findHostProcess(10, d);
    assert.equal(hp.pid, 9);
    assert.equal(hp.host, "claude-code");
    assert.equal(hp.matchedBy, "args");
    assert.equal(hp.start, "boot-A:777");
    assert.equal(findHostProcess(10, deps({ readFile: () => { throw err("ENOENT"); } })), null);
  });
  it("this test process has no host CLI in its chain unless run under one (no throw either way)", () => {
    const r = findHostProcess(process.ppid, defaultLivenessDeps);
    assert.ok(r === null || typeof r.pid === "number");
  });
});
