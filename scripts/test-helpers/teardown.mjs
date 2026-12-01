/**
 * teardown.mjs — remove test temp dirs only after the background writers a test started have finished.
 *
 * Two kinds of writer outlive the call that started them:
 *   - a killed child still running its shutdown handler: the hosted server (`agent-recall-server serve`) flushes
 *     buffered activity, usage stats and queued read bookkeeping into its data dir on SIGTERM;
 *   - a detached `ar finalize <sid>` started by the SessionEnd hook (`hook-session-end`, full CLI and ar-hook).
 * An rmSync racing one of them fails with ENOTEMPTY (a file created after rmdir listed the dir) or "succeeds" and
 * the writer recreates the path afterwards (a leak). So stop or wait for the writers first, then remove.
 *
 *   stopChild(proc)       SIGTERM and await the exit (SIGKILL after timeoutMs). No-op when it already exited.
 *   waitForWriters(dirs)  wait until no other process names one of `dirs` in its argv (the detached finalizer is
 *                         always started with `--root <dir>`). Linux: /proc; macOS/BSD: ps; elsewhere: no wait.
 *                         Returns the pids still naming a dir when the timeout ran out ([] = none).
 *   removeTree(dirs)      waitForWriters, then rmSync with Node's own retry/backoff (ENOTEMPTY/EBUSY/EPERM; a
 *                         missing path is fine). Never throws: a dir that cannot be removed is reported on stderr.
 */
import * as fs from "node:fs";
import { spawnSync } from "node:child_process";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const running = (proc) => !!proc && proc.exitCode === null && proc.signalCode === null;

export async function stopChild(proc, { signal = "SIGTERM", timeoutMs = 10_000 } = {}) {
  if (!running(proc)) return;
  const exited = new Promise((r) => proc.once("exit", r));
  proc.kill(signal);
  let timer;
  const late = await Promise.race([exited.then(() => false), new Promise((r) => { timer = setTimeout(() => r(true), timeoutMs); })]);
  clearTimeout(timer);
  if (late && running(proc)) { proc.kill("SIGKILL"); await exited; }
}

/** [{pid, args}] for every visible process, or null when this platform offers no process table. */
function processTable() {
  if (fs.existsSync("/proc/self/cmdline")) {
    const out = [];
    for (const d of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const raw = fs.readFileSync(`/proc/${d}/cmdline`, "utf-8");
        if (raw) out.push({ pid: Number(d), args: raw.split("\0").filter(Boolean) });
      } catch { /* exited meanwhile */ }
    }
    return out;
  }
  if (process.platform === "win32") return null;
  const r = spawnSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf-8", timeout: 2000 });
  if (r.status !== 0 || !r.stdout) return null;
  return r.stdout.split("\n").map((l) => /^\s*(\d+)\s+(.*)$/.exec(l)).filter(Boolean).map((m) => ({ pid: Number(m[1]), args: [m[2]] }));
}

/** `arg` contains `dir` as a whole path or a path prefix ("/tmp/ar-x" names "/tmp/ar-x/a", not "/tmp/ar-xy"). */
function names(arg, dir) {
  for (let i = arg.indexOf(dir); i >= 0; i = arg.indexOf(dir, i + 1)) {
    const c = arg[i + dir.length];
    if (c === undefined || !/[A-Za-z0-9._-]/.test(c)) return true;
  }
  return false;
}

function writersOf(dirs) {
  const table = processTable();
  if (!table) return [];
  return table.filter((p) => p.pid !== process.pid && p.args.some((a) => dirs.some((d) => names(a, d)))).map((p) => p.pid);
}

export async function waitForWriters(dirs, { timeoutMs = 15_000, pollMs = 50 } = {}) {
  const list = (Array.isArray(dirs) ? dirs : [dirs]).filter(Boolean);
  if (!list.length) return [];
  const t0 = Date.now();
  let pids = writersOf(list);
  while (pids.length && Date.now() - t0 < timeoutMs) { await sleep(pollMs); pids = writersOf(list); }
  return pids;
}

export async function removeTree(dirs, opts = {}) {
  const list = (Array.isArray(dirs) ? dirs : [dirs]).filter(Boolean);
  if (!list.length) return;
  const left = await waitForWriters(list, opts);
  for (const d of list) {
    let why = "";
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch (e) { why = e?.code ?? String(e); }
    if (why || fs.existsSync(d)) process.stderr.write(`teardown: left ${d} behind (${why || "recreated"}${left.length ? `; pids still naming it: ${left.join(",")}` : ""})\n`);
  }
}
