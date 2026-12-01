/**
 * verify-lines.ts — the VERIFY list generator (agent-resume SPEC §2.4), lane C's, in a light module (no lease, no
 * resume selection) so the redo guard's G3 reuses the SAME commands on the PreToolUse hook path (seam review 1 LOW 11).
 * resume.ts re-exports verifyLines / pathOfWriteSummary / ResumeWrite.
 */
import * as os from "node:os";
import * as path from "node:path";
import { fileSha } from "./action-class.js";
import type { OpenAction } from "./end-reason.js";

export interface ResumeWrite { tool: string; cls: string; in: string; pre_sha?: string; post_sha?: string }

/** One line, control characters and runs of whitespace collapsed, cut to `n` with an ellipsis. */
export const oneLine = (s: string, n: number): string => {
  const t = s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
};

// ── VERIFY list (§2.4) ──────────────────────────────────────────────────────
const shq = (s: string): string => `'${s.replace(/'/g, "'\\''")}'`;
const reEsc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** File path of a file_write `in` summary ("<path> bytes=N edits=M"). */
export function pathOfWriteSummary(inSummary: string): string {
  return inSummary.replace(/\s+(bytes|edits)=\d+/g, "").trim();
}
const CTL_RE = /[\u0000-\u001f\u007f]/g;
/** sha256 prefix of a file, portable: GNU coreutils `sha256sum`, else macOS `shasum -a 256` (no extra install). */
const hashOf = (arg: string): string => `{ sha256sum ${arg} 2>/dev/null || shasum -a 256 ${arg}; } | cut -c1-16`;
const isSha = (s?: string): s is string => typeof s === "string" && /^[0-9a-f]{16}$/.test(s);

/**
 * MED-3: how a recorded (privatized) path is checked. `~/rest` → `"$HOME"/'rest'` (a quoted ~ never expands);
 * `dir/file` → repo-relative: `cd '<recorded repo>' &&` first; a bare name is ambiguous (repo-root file, or an absolute
 * path outside repo and home that was reduced to its basename) → only trusted when the live check finds it at the repo root.
 */
interface ShellPath { kind: "home" | "repo" | "bare"; arg: string; prefix: string; abs: string | null }
function shellPath(raw: string, repoRoot?: string | null, cwd?: string): ShellPath {
  const p = raw.replace(CTL_RE, "");
  if (p.startsWith("~/")) return { kind: "home", arg: `"$HOME"/${shq(p.slice(2))}`, prefix: "", abs: path.join(os.homedir(), p.slice(2)) };
  const base = repoRoot ?? cwd ?? null;
  if (p.includes("/")) return { kind: "repo", arg: shq(p), prefix: repoRoot ? `cd ${shq(repoRoot)} && ` : "", abs: base ? path.join(base, p) : null };
  return { kind: "bare", arg: shq(p), prefix: repoRoot ? `cd ${shq(repoRoot)} && ` : "", abs: base ? path.join(base, p) : null };
}

const NOT_RECORDED = "path not recorded (the file may be outside the repo) — check git diff, or ask";

function shaState(sp: ShellPath, live: boolean, pre?: string, post?: string): string {
  if (!live || !sp.abs) return "";
  const cur = fileSha(sp.abs);
  if (cur === "absent" && sp.kind === "bare") return ` (now: not found at the repo root — ${NOT_RECORDED})`;
  const st = cur === pre ? "== pre → NOT applied" : post && cur === post ? "== post → applied" : cur === "absent" ? "absent" : "differs from both → look at git diff";
  return ` (now: ${st})`;
}

/** The hash line of a file_write path, or the "not recorded" line for an unresolvable bare name. */
/** `( cd '<repo>' && cmd )` — a subshell, so the agent's persistent Bash cwd is not moved (review 2 LOW). */
const inRepo = (sp: ShellPath, cmd: string): string => (sp.prefix ? `( ${sp.prefix}${cmd} )` : cmd);

function hashLine(sp: ShellPath, live: boolean, comment: string, pre?: string, post?: string): string {
  if (sp.kind === "bare" && !(live && sp.abs && fileSha(sp.abs) !== "absent")) {
    return `${inRepo(sp, `ls -la ${sp.arg}`)}  # ${NOT_RECORDED}${shaState(sp, live, pre, post)}`;
  }
  return `${inRepo(sp, hashOf(sp.arg))}  # ${comment}${shaState(sp, live, pre, post)}`;
}

/** Executable VERIFY lines for open actions (≤ 3) and the last ≤ 3 completed file_write / vcs actions. */
export function verifyLines(open: OpenAction[], writes: ResumeWrite[], opts: { cwd?: string; live?: boolean; unknown?: OpenAction[]; repoRoot?: string | null } = {}): string[] {
  const out: string[] = [];
  const live = Boolean(opts.live);
  // in-flight actions of the last turn first; then earlier-turn intents whose result is unknown (≤ 3 in total)
  const items: Array<[OpenAction, boolean]> = [...open.map((a): [OpenAction, boolean] => [a, false]), ...(opts.unknown ?? []).map((a): [OpenAction, boolean] => [a, true])].slice(0, 3);
  for (const [a, earlier] of items) {
    const cmd = (a.in ?? "").replace(CTL_RE, " ");
    out.push(`- ${a.tool} · ${a.cls} · ${oneLine(cmd, 80)} · started ${a.started.slice(11, 16)}${a.orphan_possible ? " · orphan_possible" : ""}${earlier ? " · earlier turn, result unknown" : ""}`);
    if (a.cls === "file_write") {
      const p = pathOfWriteSummary(cmd);
      if (p === "<secret-path>" || a.pre_sha === "skipped-secret-path") out.push("  git diff --stat  # secret path: no hash recorded; if you cannot tell, ask");
      else out.push(`  ${hashLine(shellPath(p, opts.repoRoot, opts.cwd), live, `== pre ${a.pre_sha ?? "?"} → NOT applied; anything else → applied or changed, check git diff`, a.pre_sha)}`);
    } else if (a.bg) {
      const c40 = (a.bg.cmd_prefix ?? cmd).replace(CTL_RE, " ").slice(0, 40);
      out.push(`  bg: ${oneLine(c40, 40)} (run_in_background) — pgrep -af ${shq(reEsc(c40))}; is it still serving?`);
    } else if (a.cls === "exec") {
      out.push(`  pgrep -af ${shq(reEsc(cmd.slice(0, 40)))}  # orphan from the killed session? then check its output/artifacts`);
    } else if (a.cls === "vcs") {
      out.push("  git log -3 --oneline; git status --short; git stash list");
    } else {
      out.push(`  external: ${a.tool === "Bash" ? "" : `${a.tool} `}${oneLine(cmd, 80)} — check remote state; if impossible, ask`);
    }
  }
  for (const w of writes.slice(-3)) {
    const win = w.in.replace(CTL_RE, " ");
    if (w.cls === "vcs") { out.push(`- done ${w.tool} ${oneLine(win, 60)} → git log -3 --oneline`); continue; }
    const p = pathOfWriteSummary(win);
    if (p === "<secret-path>" || !isSha(w.post_sha)) { out.push(`- done ${w.tool} ${oneLine(p, 60)} → git diff --stat (no hash)`); continue; }
    out.push(`- done ${w.tool} → ${hashLine(shellPath(p, opts.repoRoot, opts.cwd), live, `== post ${w.post_sha} → still applied; == pre ${w.pre_sha ?? "?"} → reverted`, w.pre_sha, w.post_sha)}`);
  }
  return out;
}
