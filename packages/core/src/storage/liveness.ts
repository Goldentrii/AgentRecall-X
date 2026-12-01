/**
 * liveness.ts — holder liveness (agent-resume SPEC §2.5 rows 0-6, §1.1 host_pid, N1/N2/N6).
 *
 * Same host: hostname + host CLI pid + process start time. Only ESRCH means "pid gone"; an unreadable start time
 * or a failing `ps` means ALIVE (never pre-empt on a tool error). Cross host: 30 min TTL. Time only: 6 h.
 * All OS access goes through `LivenessDeps` so every row is testable with injected clocks and stubs.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import { execFileSync } from "node:child_process";

export const TIME_ONLY_WINDOW_MS = 6 * 60 * 60 * 1000;
export const CROSS_HOST_TTL_MS = 30 * 60 * 1000;
export const HOST_CHAIN_MAX_DEPTH = 8;

/** Host CLI signatures, matched against comm, full args or exe path (N6). Extend = add a row. */
export const HOST_SIGNATURES: ReadonlyArray<readonly [RegExp, "claude-code" | "codex"]> = [
  [/(^|\/)claude(\.exe)?$/, "claude-code"],
  [/@anthropic-ai\/claude-code/, "claude-code"],
  [/\/\.local\/share\/claude\/versions\//, "claude-code"],
  [/(^|\/)codex$/, "codex"],
  [/@openai\/codex/, "codex"],
];

export interface ProcInfo { pid: number; ppid: number; comm: string; args: string; exe: string }

export interface LivenessDeps {
  platform: NodeJS.Platform;
  hostname: () => string;
  now: () => number;
  /** process.kill(pid, 0) semantics: throws with code ESRCH / EPERM. */
  kill0: (pid: number) => void;
  readFile: (p: string) => string;
  readlink: (p: string) => string;
  /** `ps` runner (macOS); returns stdout or throws. */
  ps: (args: string[]) => string;
}

export const defaultLivenessDeps: LivenessDeps = {
  platform: process.platform,
  hostname: () => os.hostname(),
  now: () => Date.now(),
  kill0: (pid) => { process.kill(pid, 0); },
  readFile: (p) => fs.readFileSync(p, "utf-8"),
  readlink: (p) => fs.readlinkSync(p),
  ps: (args) => execFileSync("ps", args, { encoding: "utf-8", timeout: 1000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, stdio: ["ignore", "pipe", "ignore"] }),
};

/** "exists" | "gone" | "unknown". Only ESRCH is "gone" (N1); EPERM = exists but not ours. */
export function pidState(pid: number, deps: LivenessDeps = defaultLivenessDeps): "exists" | "gone" | "unknown" {
  if (!Number.isInteger(pid) || pid <= 0) return "unknown";
  try { deps.kill0(pid); return "exists"; } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === "ESRCH") return "gone";
    if (code === "EPERM") return "exists";
    return "unknown";
  }
}

/**
 * Process start time in the SAME format used for write and compare (N1):
 * Linux `<boot_id>:<starttime>` (field 22 of /proc/<pid>/stat, split after the last ')'); macOS `ps -o lstart=`.
 * Any failure → null ("unreadable", never "different").
 */
export function readProcessStart(pid: number, deps: LivenessDeps = defaultLivenessDeps): string | null {
  try {
    if (deps.platform === "linux") {
      const stat = deps.readFile(`/proc/${pid}/stat`);
      const after = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
      const start = after[19]; // fields 3.. → index 0 is field 3, field 22 is index 19
      const boot = deps.readFile("/proc/sys/kernel/random/boot_id").trim();
      return start && /^\d+$/.test(start) && boot ? `${boot}:${start}` : null;
    }
    const out = deps.ps(["-o", "lstart=", "-p", String(pid)]).trim();
    return out || null;
  } catch { return null; }
}

export function readProcInfo(pid: number, deps: LivenessDeps = defaultLivenessDeps): ProcInfo | null {
  try {
    if (deps.platform === "linux") {
      const stat = deps.readFile(`/proc/${pid}/stat`);
      const comm = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
      const after = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
      const ppid = Number(after[1]);
      let args = "";
      try { args = deps.readFile(`/proc/${pid}/cmdline`).split("\0").join(" ").trim(); } catch { /* hidden */ }
      let exe = "";
      try { exe = deps.readlink(`/proc/${pid}/exe`); } catch { /* not ours */ }
      return { pid, ppid, comm, args, exe };
    }
    const line = deps.ps(["-o", "pid=,ppid=,comm=,args=", "-p", String(pid)]).trim();
    const m = /^(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
    if (!m) return null;
    return { pid: Number(m[1]), ppid: Number(m[2]), comm: m[3], args: m[4], exe: m[3] };
  } catch { return null; }
}

export interface HostProcess { host: "claude-code" | "codex"; pid: number; start: string | null; depth: number; matchedBy: "comm" | "args" | "exe" }

/** Walk the parent chain (≤ 8 levels, N6) from `startPid` (default: this hook's parent) to the host CLI. */
export function findHostProcess(startPid: number = process.ppid, deps: LivenessDeps = defaultLivenessDeps): HostProcess | null {
  let pid = startPid;
  for (let depth = 1; depth <= HOST_CHAIN_MAX_DEPTH && pid > 1; depth++) {
    const info = readProcInfo(pid, deps);
    if (!info) return null;
    const firstArg = info.args.split(/\s+/)[0] ?? "";
    for (const [re, host] of HOST_SIGNATURES) {
      const by: HostProcess["matchedBy"] | null = re.test(info.comm) ? "comm" : re.test(info.exe) ? "exe" : (re.test(firstArg) || re.test(info.args)) ? "args" : null;
      if (by) return { host, pid, start: readProcessStart(pid, deps), depth, matchedBy: by };
    }
    if (info.ppid === pid) return null;
    pid = info.ppid;
  }
  return null;
}

export interface Holder {
  host_session_id: string;
  hostname: string;
  host_pid: number | null;
  host_pid_start: string | null;
  /** ISO time of the holder's last event (time-only and cross-host rows). */
  heartbeat: string;
}

export interface LivenessVerdict { alive: boolean; row: 0 | 1 | 2 | 3 | 4 | 5 | 6; why: string }

/**
 * holderAlive (SPEC §2.5). `endedLast` = row 0 input: the holder sid's latest lifecycle event is session_end
 * (or it is finalized) with no session_start/prompt after it.
 */
export function holderAlive(holder: Holder, endedLast: boolean, deps: LivenessDeps = defaultLivenessDeps): LivenessVerdict {
  if (endedLast) return { alive: false, row: 0, why: "session_end is the last lifecycle event" };
  const now = deps.now();
  const hb = Date.parse(holder.heartbeat);
  const age = Number.isFinite(hb) ? now - hb : Infinity;
  // Fix round 1 M7: hostnames are not stable (macOS renames on network change). A pid that exists AND carries the
  // recorded start time is the same process — alive on any hostname (Linux start = boot_id + ticks: unique).
  // Fix round 3 N6: on Linux the recorded start carries the boot_id; the same boot_id IS the same machine, so the
  // same-host rows apply (ESRCH = dead at once) whatever the hostname says now.
  let sameBoot = false;
  if (deps.platform === "linux" && holder.host_pid_start && holder.host_pid_start.includes(":")) {
    try { sameBoot = deps.readFile("/proc/sys/kernel/random/boot_id").trim() === holder.host_pid_start.slice(0, holder.host_pid_start.lastIndexOf(":")); } catch { sameBoot = false; }
  }
  if (!sameBoot && holder.hostname && holder.hostname !== deps.hostname() && holder.host_pid != null && holder.host_pid_start != null
      && pidState(holder.host_pid, deps) === "exists" && readProcessStart(holder.host_pid, deps) === holder.host_pid_start) {
    return { alive: true, row: 4, why: "host pid alive with the recorded start time (hostname changed)" };
  }
  if (!sameBoot && holder.hostname && holder.hostname !== deps.hostname()) {
    return age < CROSS_HOST_TTL_MS ? { alive: true, row: 6, why: "other host, heartbeat < 30 min" } : { alive: false, row: 6, why: "other host, heartbeat >= 30 min" };
  }
  if (holder.host_pid == null) {
    return age < TIME_ONLY_WINDOW_MS ? { alive: true, row: 5, why: "no pid, heartbeat < 6 h" } : { alive: false, row: 5, why: "no pid, heartbeat >= 6 h" };
  }
  const st = pidState(holder.host_pid, deps);
  if (st === "gone") return { alive: false, row: 1, why: "host pid gone (ESRCH)" };
  if (st === "unknown") return { alive: true, row: 3, why: "kill(0) inconclusive — treated alive" };
  const start = readProcessStart(holder.host_pid, deps);
  if (start == null) return { alive: true, row: 3, why: "start time unreadable — treated alive" };
  if (holder.host_pid_start == null) return { alive: true, row: 3, why: "no recorded start time — treated alive" };
  if (start !== holder.host_pid_start) {
    // Linux: a different boot_id also lands here (machine rebooted ⇒ the old pid is necessarily dead).
    return { alive: false, row: 2, why: "pid reused (start time differs)" };
  }
  return { alive: true, row: 4, why: "host pid alive, same start time" };
}
