/**
 * action-class.ts — side-effect class table for the action log (agent-resume SPEC §1.2).
 *
 * Class-not-instance: every rule is a ROW in a table below; extending = adding a row, never a branch.
 * Ambiguity fails closed: anything not recognised is treated as having a side effect.
 * Bash order: external (prefix table + URL/DSN heuristics) → vcs → read → exec, so `curl … | grep`
 * can never be swallowed by the read whitelist.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseShell, SHELL_PARSE_MAX_BYTES, type ShCmd, type ShParse, type ShWord } from "./shell-lite.js";
// ONE definition of "remote but read-only" (lane G): effect-key's strength column. Only called at run time (no
// module-evaluation use), so the import cycle effect-key → action-class is safe.
import { effectKey } from "./effect-key.js";
import { resumeSupported } from "./action-log.js";

/** `lifecycle` (修订 #26): AgentRecall's own MCP tools — READ-EQUIVALENT (no intent; G2/G5/verify ignore them). */
export type ActionClass = "read" | "file_write" | "vcs" | "exec" | "external" | "plan" | "lifecycle" | "unknown";

export interface ActionClassification {
  cls: ActionClass;
  /** external_read sub-table hit (SPEC §1.2 N4): remote, but read-only. */
  externalRead: boolean;
  /** run_in_background Bash (M5): `{cmd_prefix}`. */
  bg?: { cmd_prefix: string };
  /** Round 3d: why the command is outside the accepted grammar G0 (then cls = external). */
  unsure?: string;
}

// ── tool-name tables ────────────────────────────────────────────────────────
const TOOL_CLASS: ReadonlyArray<readonly [RegExp, ActionClass]> = [
  [/^(Read|Grep|Glob|LS|WebSearch|BashOutput|TaskOutput|NotebookRead|CronList)$/, "read"],
  [/^(Write|Edit|MultiEdit|NotebookEdit)$/, "file_write"],
  [/^(TodoWrite|TaskCreate|TaskUpdate|TaskList|TaskGet|ExitPlanMode)$/, "plan"],
  [/^(Task|Agent|TaskStop|KillShell|KillBash)$/, "exec"], // KillShell/KillBash are aliases of TaskStop (lane E, CC 2.1.332)
  // seam review 2 LOW-3: known Claude Code tools that act only on this machine / this session (scheduled prompts,
  // worktrees, workflows) — local exec, not the unknown → block default (CronList, a read, is in the read row)
  [/^(CronCreate|CronDelete|EnterWorktree|ExitWorktree|Workflow)$/, "exec"],
  // AgentRecall's own lifecycle tools (MED-6 + 修订 #26): READ-EQUIVALENT — they touch only AR's store, so no intent,
  // and G2/G5/verify ignore them (not `plan`: plan results mirror the plan, §3.3). The server name must contain
  // "recall" (agent-recall, agent-recall-hosted, plugin forms) so a FOREIGN server's check/remember stays external
  // (fail closed). Must precede the generic mcp__ → external row.
  [/^mcp__/, "external"],
];

// ── publish / push rows (fix round 3 N1: ONE table, used by the external class AND the danger table).
// Sub-patterns tolerate leading options (`pnpm -r publish`); git's global options are stripped first (gitRest).
const PUBLISH_ROWS: ReadonlyArray<readonly [string, RegExp]> = [
  ["git", /^\s*push\b/],
  ["npm", /^\s*(?:--?[\w-]+(?:=\S+)?\s+)*publish\b/], ["pnpm", /^\s*(?:(?:--filter|-F)\s+\S+\s+|--?[\w-]+(?:=\S+)?\s+)*publish\b/],
  ["yarn", /^\s*(?:--?[\w-]+(?:=\S+)?\s+)*(?:npm\s+)?publish\b/],
  ["cargo", /^\s*publish\b/], ["twine", /^\s*upload\b/], ["gem", /^\s*push\b/], ["docker", /^\s*push\b/],
];

// ── Bash: external prefix table (H4). Each row: head word (after sudo/env/npx) + optional sub-pattern on the rest.
const EXTERNAL_PREFIXES: ReadonlyArray<readonly [string, RegExp | null]> = [
  ...PUBLISH_ROWS,
  // network transfer
  ["curl", null], ["wget", null], ["http", null], ["httpie", null], ["xh", null], ["nc", null], ["ssh", null],
  ["scp", null], ["sftp", null], ["ftp", null], ["rsync", /\S+:/],
  // databases (sqlite3 is local → absent on purpose)
  ["psql", null], ["mysql", null], ["mariadb", null], ["mongo", null], ["mongosh", null], ["redis-cli", null],
  ["cqlsh", null], ["clickhouse-client", null], ["bq", null], ["sqlcmd", null],
  // cloud / infra
  ["aws", null], ["gcloud", null], ["gsutil", null], ["az", null], ["kubectl", null], ["helm", null], ["terraform", null],
  ["pulumi", null], ["doctl", null], ["flyctl", null], ["fly", null], ["heroku", null], ["vercel", null], ["netlify", null],
  ["wrangler", null], ["railway", null], ["supabase", /^(?!\s*(start|status)\b)/], ["firebase", null],
  // publish / push
  ["git", /^\s*(fetch|pull|ls-remote|clone)\b/], ["docker", /^\s*login\b/], // (+ PUBLISH_ROWS above)
  ["gh", /^\s*(pr|issue|release|api|repo|workflow|run)\b/], ["glab", null],
  // messaging
  ["mail", null], ["sendmail", null], ["mutt", null], ["himalaya", null], ["slack", null], ["dws", null], ["twilio", null],
  ["stripe", null], ["opencli", /\b(post|send|publish|tweet|reply|message|comment)\b/],
  // registry reads (also external_read below)
  ["npm", /^\s*(view|info)\b/], ["pip", /^\s*index\s+versions\b/], ["cargo", /^\s*search\b/],
];

/** Deploy-style scripts: `./deploy.sh`, `make release`, `npm run publish` … */
const DEPLOY_WORD = "(deploy|release|publish|migrate|upload|notify|send)";
export const DEPLOY_SCRIPT_RES: ReadonlyArray<RegExp> = [
  new RegExp(`^(\\./|\\S*/)?[\\w.-]*${DEPLOY_WORD}[\\w.-]*\\.sh\\b`, "i"),
  new RegExp(`^make\\s+[\\w.-]*${DEPLOY_WORD}`, "i"),
  new RegExp(`^(npm|pnpm|yarn)\\s+(run\\s+)?[\\w:.-]*${DEPLOY_WORD}`, "i"),
];

const DASH_H_HOST = /(^|\s)-h\s+(?!localhost\b|127\.0\.0\.1\b|::1\b)\S+/;
/** URL / remote / DSN heuristics: any hit ⇒ external even when the prefix is unknown. */
const REMOTE_HEURISTICS: ReadonlyArray<RegExp> = [
  /https?:\/\//i,
  /(^|\s)[\w.-]+@[\w.-]+:/,
  /(^|\s)--host(\s|=)/,
  DASH_H_HOST,
  /\b(postgres(ql)?|mysql|mongodb(\+srv)?|redis|rediss|amqp|clickhouse):\/\//i,
];

// external_read is no longer a regex table here: it is effect-key's `read` strength (one curl-write definition;
// bundled/attached flags like `-sX POST`, `-d@f` used to slip through the old write regex as external_read).

const VCS_RE = /^git\s+(commit|merge|rebase|reset|checkout|switch|tag|cherry-pick|stash|branch\s+-[dDmM]|am|apply|restore|revert|clean|rm|mv|add|worktree)\b/;
const READ_RE = /^(ls|cat|head|tail|wc|grep|rg|pwd|echo|which|stat|file|du|df|git\s+(status|diff|log|show|rev-parse)|git\s+branch(\s+--list)?\s*$)(\s|$)/;
/** L2: any of these disqualifies the read class. */
const NOT_READ_RE = /[>|;&`\n\r]|\$\(|\btee\b|(^|\s)--output(=|\s)|(^|\s)(-f|--follow)(\s|$)/;

/**
 * Quote-aware split into simple commands (fix round 3): `|`, `||`, `&&`, `;`, `&`, newlines separate commands only
 * OUTSIDE quotes; `$(` and backticks start a new command even inside double quotes (they execute there), never
 * inside single quotes; `2>&1` / `&>` are redirections, not separators; a backslash escapes the next char.
 * Returns null when a quote is left open.
 */
/**
 * The old quote-IGNORING splitter, kept ONLY for naiveSegments() — a second opinion applied inside EXECUTOR
 * segments (fix round 3c). Segmentation proper is parseShell() (shell-lite.ts, checked against mvdan/sh).
 */
function splitTopLevel(cmd: string, naive = false): string[] | null {
  // naive (R3-2): also split on | ; & newlines INSIDE quotes (catches `tmux send-keys '… && git push'`);
  // `$(` / backticks still only outside single quotes. Heredoc bodies and # comments are skipped in both modes (R3-3).
  const out: string[] = [];
  let cur = "";
  let q: "'" | '"' | null = null;
  const pending: Array<{ delim: string; quoted: boolean; dash: boolean }> = [];
  const cut = (): void => { out.push(cur); cur = ""; };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (q === "'" && !naive) { cur += ch; if (ch === "'") q = null; continue; }
    if (q === "'" && naive) {
      if (ch === "'") { q = null; cur += ch; continue; }
      if (ch === "|" || ch === ";" || ch === "&" || ch === "\n") { cut(); if ((ch === "|" || ch === "&") && cmd[i + 1] === ch) i++; continue; }
      cur += ch; continue;
    }
    if (ch === "\\" && i + 1 < cmd.length) { cur += ch + cmd[i + 1]; i++; continue; }
    if (ch === "`" || (ch === "$" && cmd[i + 1] === "(")) { cut(); if (ch === "$") i++; continue; }
    if (q === '"') {
      if (ch === '"') { q = null; cur += ch; continue; }
      if (naive && (ch === "|" || ch === ";" || ch === "&" || ch === "\n")) { cut(); if ((ch === "|" || ch === "&") && cmd[i + 1] === ch) i++; continue; }
      cur += ch; continue;
    }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
    // # comment at word start (outside quotes): skip to end of line
    if (ch === "#" && (cur === "" || /\s$/.test(cur))) { while (i + 1 < cmd.length && cmd[i + 1] !== "\n") i++; continue; }
    // heredoc operator: <<WORD, <<-WORD, <<'WORD', <<"WORD" (not <<< here-string)
    if (ch === "<" && cmd[i + 1] === "<" && cmd[i + 2] !== "<") {
      const m = /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|([^\s;&|<>()'"]+))/.exec(cmd.slice(i));
      if (m) {
        pending.push({ delim: m[2] ?? m[3] ?? m[4], quoted: m[2] !== undefined || m[3] !== undefined, dash: m[1] === "-" });
        cur += m[0]; i += m[0].length - 1; continue;
      }
    }
    if (ch === "&" && (cur.endsWith(">") || cur.endsWith("<") || cmd[i + 1] === ">")) { cur += ch; continue; }
    if (ch === "\n" && pending.length > 0) {
      cut();
      let pos = i + 1;
      for (const h of pending.splice(0)) {
        const body: string[] = [];
        while (pos <= cmd.length) {
          const nl = cmd.indexOf("\n", pos);
          const line = cmd.slice(pos, nl < 0 ? cmd.length : nl);
          pos = nl < 0 ? cmd.length + 1 : nl + 1;
          if ((h.dash ? line.replace(/^\t+/, "") : line) === h.delim) break;
          body.push(line);
        }
        if (!h.quoted) {
          // an unquoted heredoc still runs command substitutions
          const text = body.join("\n");
          for (const m of text.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)) out.push(m[1] ?? m[2] ?? "");
        }
      }
      i = pos - 1;
      continue;
    }
    if (ch === "|" || ch === ";" || ch === "&" || ch === "\n" || ch === "\r") {
      cut();
      if ((ch === "|" || ch === "&") && cmd[i + 1] === ch) i++;
      continue;
    }
    cur += ch;
  }
  if (q && !naive) return null;
  cut();
  return out;
}

/** An open quote / substitution: the command cannot be parsed safely → fail closed (strictest class, danger check). */
export function hasUnbalancedQuotes(cmd: string): boolean {
  return parseShell(cmd).unbalanced;
}

/**
 * Simple commands of a Bash line, as written (stable export for lane G's effect-key): top-level ones and the
 * ones inside $( ) / backticks / <( ), in source order; heredoc bodies and comments are not commands.
 * Unbalanced or unsupported input → the whole line as one segment.
 */
export function segments(cmd: string): string[] {
  const p = parseShell(cmd);
  if (p.unbalanced || p.unsure) return [afterWrappers(cmd, p)].filter(Boolean);
  return p.cmds.map((c) => commandText(cmd, c)).filter(Boolean);
}

/** The quote-IGNORING split (R3-2): used only as a second opinion (danger union, stricter class). */
export function naiveSegments(cmd: string): string[] {
  return (splitTopLevel(cmd, true) ?? [cmd]).map((s) => afterWrappers(s)).filter(Boolean);
}

/**
 * One definition of wrapper stripping (2026-12-01): the text AS WRITTEN from the first word that remains after
 * stripWrappers (WRAPPERS table) — shell assignments, leading redirections and wrappers dropped, the rest kept
 * (redirections, quoting). A bare wrapper (`sudo -s`) or a split-string wrapper (`env -S '…'`) keeps its text.
 */
function commandText(src: string, c: ShCmd): string {
  const w = stripWrappers(c.words);
  return (w.length ? src.slice(w[0].start, c.end) : c.text).trim();
}

/** A whole line that is not segmented (unparseable, or a naive fragment): the rest of it after the leading wrappers
 *  of its first command (first in SOURCE order: inner $( ) commands are listed before the outer one). */
function afterWrappers(text: string, parsed?: ShParse): string {
  let first: ShCmd | undefined;
  for (const c of (parsed ?? parseShell(text)).cmds) if (c.words.length && (!first || c.words[0].start < first.words[0].start)) first = c;
  if (!first) return text.trim();
  const w = stripWrappers(first.words);
  return text.slice((w[0] ?? first.words[0]).start).trim();
}

/** `[basename(first word), rest]` of a simple command (stable export). */
export function headAndRest(seg: string): [string, string] {
  const m = /^(\S+)(.*)$/s.exec(seg);
  if (!m) return ["", ""];
  return [path.basename(m[1]), m[2]];
}

/** True when the bash command (or any of its segments) is an external_read row and none is an external write. */
export function isExternalReadCommand(cmd: string): boolean {
  if (typeof cmd !== "string" || !cmd.trim() || hasUnbalancedQuotes(cmd)) return false;
  return effectKey("Bash", { command: cmd }).g2 === "read";
}

/** `git -C dir -c k=v --git-dir=x push` → ` push` (global options stripped; fix round 3 N1). */
function gitRest(rest: string): string {
  return rest.replace(/^(\s*(?:-C\s+\S+|-c\s+\S+|--git-dir(?:=|\s+)\S+|--work-tree(?:=|\s+)\S+|--no-pager|--bare|-P))+/, "");
}

function isExternalSegment(seg: string): boolean {
  const [head, raw] = headAndRest(seg);
  const rest = head === "git" ? gitRest(raw) : raw;
  for (const [prefix, sub] of EXTERNAL_PREFIXES) {
    if (head !== prefix) continue;
    if (!sub || sub.test(rest)) return true;
  }
  return DEPLOY_SCRIPT_RES.some((re) => re.test(seg));
}

export function classifyBash(cmd: string): ActionClass {
  return analyzeBash(cmd).cls;
}

// ── AgentRecall lifecycle tools (修订 #26 + R3-5): an ANCHORED server allowlist, never a substring. The server part
// may not contain "__". AGENT_RECALL_MCP_SERVERS (comma list, [A-Za-z0-9_-] names) adds renamed installs.
const LIFECYCLE_TOOLS = "(?:session_start|session_end|remember|recall|check)";
const SERVER_CH = "(?:[A-Za-z0-9-]|_(?!_))";
const sessionSource = (servers: string): string => `mcp__(?:${servers})__session_(?:start|end)`;
let lifecycleCache: { env: string; servers: string; re: RegExp; session: RegExp } | null = null;
function lifecycle(): { servers: string; re: RegExp; session: RegExp } {
  const env = process.env["AGENT_RECALL_MCP_SERVERS"] ?? "";
  if (lifecycleCache?.env === env) return lifecycleCache;
  const extra = env.split(",").map((x) => x.trim()).filter((x) => x.length <= 64 && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(x) && !x.includes("__"));
  const servers = ["agent-recall", "agent-recall-hosted", `plugin_${SERVER_CH}*agent-recall${SERVER_CH}*`, ...extra].join("|");
  lifecycleCache = { env, servers, re: new RegExp(`^mcp__(?:${servers})__${LIFECYCLE_TOOLS}$`), session: new RegExp(`^${sessionSource(servers)}$`) };
  return lifecycleCache;
}
export function isLifecycleTool(toolName: string): boolean { return lifecycle().re.test(toolName); }
/**
 * AgentRecall's session tools (the PostToolUse that binds claim nonces) — the lifecycle allowlist's session_start /
 * session_end, ONE definition for action-hooks' SESSION_TOOL_RE and `ar hook-settings` (seam review 1 LOW 8).
 */
export function isLifecycleSessionTool(toolName: string): boolean { return lifecycle().session.test(toolName); }
/** Unanchored regex source of the session tools (for the hook matcher printed by `ar hook-settings`). */
export function lifecycleSessionToolSource(): string { return sessionSource(lifecycle().servers); }

/** The 3.6.1 PreToolUse advisory trigger, kept for Windows (decision #80: resume is POSIX-only, Windows stays 3.6.1). */
export const PRETOOL_DANGER_RE_361 = /\b(npm\s+publish|git\s+push|rm\s+-rf|--force|DROP\s+TABLE|deploy)\b/i;
/**
 * ONE advisory trigger for both PreToolUse entries: the narrowed danger table (fix round 2) on POSIX; on Windows the
 * exact 3.6.1 regex, so the legacy `ar hook-pretool` output is 3.6.1's there.
 */
export function pretoolTriggers(cmd: string): boolean {
  if (!cmd) return false;
  return resumeSupported() ? isDangerousCommand(cmd) : PRETOOL_DANGER_RE_361.test(cmd);
}

/**
 * The TOOL_CLASS row of a non-Bash, non-lifecycle tool name, or `unknown` — never derives externalRead, so lane G's
 * effect key can read it without recursing into classifyAction (seam review 1 LOW 6).
 */
export function toolClassOf(toolName: string): ActionClass {
  for (const [re, cls] of TOOL_CLASS) if (re.test(toolName)) return cls;
  return "unknown";
}

export function classifyAction(toolName: string, toolInput: unknown): ActionClassification {
  const tool = typeof toolName === "string" ? toolName : "";
  if (isLifecycleTool(tool)) return { cls: "lifecycle", externalRead: false };
  const input = (toolInput && typeof toolInput === "object" ? toolInput : {}) as Record<string, unknown>;
  if (tool === "Bash" || tool === "PowerShell") {
    const cmd = typeof input["command"] === "string" ? (input["command"] as string) : "";
    const verdict = analyzeBash(cmd);
    let cls = verdict.cls;
    const out: ActionClassification = { cls, externalRead: cls === "external" && !verdict.unsure && isExternalReadCommand(cmd) };
    if (verdict.unsure) out.unsure = verdict.unsure;
    if (input["run_in_background"] === true) {
      if (cls === "read") cls = "exec"; // M5: a background job is at least exec
      out.cls = cls;
      out.bg = { cmd_prefix: cmd.slice(0, 40) };
    }
    return out;
  }
  if (tool === "WebFetch") {
    const method = typeof input["method"] === "string" ? (input["method"] as string).toUpperCase() : "GET";
    return { cls: "external", externalRead: method === "GET" || method === "HEAD" };
  }
  // MCP: remote-read-only is decided by effect-key (name + input), the same definition the redo guard uses
  for (const [re, cls] of TOOL_CLASS) if (re.test(tool)) return { cls, externalRead: cls === "external" && effectKey(tool, toolInput).g2 === "read" };
  return { cls: "unknown", externalRead: false };
}

// ── secret paths (L5) + path privacy (M8) ──────────────────────────────────
const SECRET_BASENAME_RES: ReadonlyArray<RegExp> = [
  /^\.env/i, /\.pem$/i, /\.key$/i, /^id_rsa/i, /^id_ed25519/i, /credentials/i, /secret/i, /^\.npmrc$/i, /^\.netrc$/i, /\.p12$/i,
];
const SECRET_DIRS = [".secrets", ".ssh", ".aws"];

export function isSecretPath(p: string, home: string = os.homedir()): boolean {
  if (typeof p !== "string" || !p) return false;
  const base = path.basename(p);
  if (SECRET_BASENAME_RES.some((re) => re.test(base))) return true;
  const expanded = p.startsWith("~/") ? path.join(home, p.slice(2)) : p;
  // any directory component named .secrets/.ssh/.aws (covers ~/.ssh/… and repo-local copies) — fail closed
  return expanded.split(/[\\/]/).slice(0, -1).some((seg) => SECRET_DIRS.includes(seg));
}

/** One path-privacy rule for local log, briefing and sync (SPEC §1.4). */
export function privatizePath(p: string, opts: { repoRoot?: string | null; home?: string } = {}): string {
  if (typeof p !== "string" || !p) return "";
  const home = opts.home ?? os.homedir();
  if (isSecretPath(p, home)) return "<secret-path>";
  const abs = path.isAbsolute(p);
  if (!abs) return p;
  const root = opts.repoRoot ? path.resolve(opts.repoRoot) : null;
  if (root && (p === root || p.startsWith(root + path.sep))) return path.relative(root, p) || ".";
  if (home && (p === home || p.startsWith(home + path.sep))) return "~/" + path.relative(home, p);
  return path.basename(p);
}

/** Rewrite every absolute path-looking token of a command through privatizePath. */
export function privatizeCommandPaths(cmd: string, opts: { repoRoot?: string | null; home?: string } = {}): string {
  return cmd.replace(/(?<![\w:])(~\/|\/)[^\s'"`;|&<>()]+/g, (tok) => {
    if (/^\/\//.test(tok)) return tok; // URL tail like //host
    const home = opts.home ?? os.homedir();
    const expanded = tok.startsWith("~/") ? path.join(home, tok.slice(2)) : tok;
    return privatizePath(expanded, opts);
  });
}

// ── hashes ────────────────────────────────────────────────────────────────
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return Object.fromEntries(Object.keys(o).sort().map((k) => [k, canonical(o[k])]));
  }
  return v;
}

/** sha256 prefix (16 hex) of the canonical JSON of a tool_input — "is this the same action again?". */
/**
 * Cosmetic tool_input keys per tool: the model rewrites them freely for the SAME action (Bash `description`
 * "deploy" vs "retry"), so they are left out of in_sha — otherwise the redo guard (§2.6) never sees a repeat.
 * Extend = add a row. Keys that carry meaning (MCP `description` of a created issue) stay in.
 * (Same table as lane G db94dd0, plus Bash `run_in_background`: the command's effect is the same either way.)
 */
const COSMETIC_INPUT_KEYS: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/^(Bash|PowerShell)$/, ["description", "timeout", "run_in_background"]],
  [/^(Task|Agent)$/, ["description"]],
];

/**
 * 16-hex prefix of the canonical JSON of a tool_input — "is this the same action again?". With `key` it is an
 * HMAC-SHA256 under the per-install key (fix round 1 M5: a bare hash of a short command is brute-forceable).
 */
export function inputSha(toolInput: unknown, toolName?: string, key?: Buffer): string {
  let s: string;
  let v = toolInput ?? null;
  const drop = toolName ? COSMETIC_INPUT_KEYS.find(([re]) => re.test(toolName))?.[1] : undefined;
  if (drop && v && typeof v === "object" && !Array.isArray(v)) {
    v = Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => !drop.includes(k)));
  }
  try { s = JSON.stringify(canonical(v)) ?? "null"; } catch { s = String(toolInput); }
  const h = key ? crypto.createHmac("sha256", key) : crypto.createHash("sha256");
  return h.update(s).digest("hex").slice(0, 16);
}

export const FILE_SHA_MAX_BYTES = 5 * 1024 * 1024;
export type FileShaValue = string; // 16 hex | "absent" | "skipped-secret-path" | "too-large" | "unreadable"

/** File content hash for file_write pre/post (SPEC §1.1); secret-pattern paths are never hashed (L5). */
export function fileSha(p: string, home: string = os.homedir()): FileShaValue {
  if (isSecretPath(p, home)) return "skipped-secret-path";
  try {
    const st = fs.statSync(p);
    if (!st.isFile()) return "unreadable";
    if (st.size > FILE_SHA_MAX_BYTES) return "too-large";
    return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex").slice(0, 16);
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "ENOENT" ? "absent" : "unreadable";
  }
}

// ── PreToolUse danger table (fix round 2): the advisory pre-action check (rules/corrections lookup) only runs
// for these. Narrowed from the old /\b(npm publish|git push|rm -rf|--force|DROP TABLE|deploy)\b/ which fired on
// `cat deploy.log`, `rm -rf node_modules`, `npm install --force`. Rows per segment; extend = add a row.
const RM_SAFE_TARGET = /^(\.\/)?(node_modules|dist|build|out|\.next|\.nuxt|\.turbo|\.cache|\.parcel-cache|coverage|target|__pycache__|\.pytest_cache|\.mypy_cache|tmp|\.tmp)(\/.*)?$|^\/tmp\/.+|^[^/]*\.log$/;
const READ_HEADS = new Set(["cat", "less", "more", "head", "tail", "grep", "rg", "ag", "echo", "printf", "ls", "find", "wc", "diff", "git"]);
const DEPLOY_CLIS = new Set(["vercel", "netlify", "fly", "flyctl", "firebase", "gcloud", "wrangler", "heroku", "railway", "serverless", "sls", "cdk", "amplify", "eb"]);
const DB_CLIENTS = new Set(["psql", "mysql", "mariadb", "sqlite3", "mongo", "mongosh", "sqlcmd", "cqlsh", "clickhouse-client", "bq", "duckdb"]);
const SQL_DESTRUCTIVE = /\b(drop\s+(table|database|schema)|truncate\s+table)\b/i;

function rmIsDangerous(rest: string): boolean {
  const toks = rest.trim().split(/\s+/).filter(Boolean);
  const flags = toks.filter((t) => t.startsWith("-"));
  const recursive = flags.some((f) => /^-[a-zA-Z]*[rR]/.test(f) || f === "--recursive");
  const force = flags.some((f) => /^-[a-zA-Z]*f/.test(f) || f === "--force");
  if (!recursive || !force) return false;
  const targets = toks.filter((t) => !t.startsWith("-")).map((t) => t.replace(/^['"]|['"]$/g, ""));
  // `..` anywhere escapes the safe directory (node_modules/../src, /tmp/../x) — never safe (fix round 3 N1)
  return targets.length === 0 || targets.some((t) => t.split("/").includes("..") || !RM_SAFE_TARGET.test(t));
}

const DANGER_ROWS: ReadonlyArray<(seg: string, head: string, rest: string) => boolean> = [
  (_s, h, r) => PUBLISH_ROWS.some(([ph, re]) => ph === h && re.test(h === "git" ? gitRest(r) : r)),
  (_s, h, r) => h === "rm" && rmIsDangerous(r),
  (s, h) => !READ_HEADS.has(h) && !DATA_HEADS.has(h) && SQL_DESTRUCTIVE.test(s), // DB clients' bodies: analyzeCommand().bodies
  (s) => DEPLOY_SCRIPT_RES.some((re) => re.test(s.replace(/^(?:bash|sh|zsh|source|\.)\s+/, ""))),
  (_s, h, r) => DEPLOY_CLIS.has(h) && (/(^|\s)deploy\b/.test(r) || /(^|\s)--prod\b/.test(r) || (h === "railway" && /^\s*up\b/.test(r))),
  (_s, h, r) => h === "kubectl" && /^\s*(?:(?:-n|--namespace|--context)\s+\S+\s+|--?[\w-]+(?:=\S+)?\s+)*(apply|delete|replace)\b/.test(r),
  (_s, h) => h === "ansible-playbook",
  (_s, h, r) => h === "aws" && /^\s*deploy\b/.test(r),
];

/**
 * Wrapped commands (fix round 3 N1): `bash|sh|zsh -c '…'`, `ssh host '…'`, `xargs …`, `timeout N …`, `nice …`,
 * `find … -exec … {} \;` — the inner command is classified too. Returns the inner command strings (may be empty).
 */
// ── The discriminator (round 3c) inside the accepted grammar G0 (round 3d) ──────────────────────────────────────
// Question per command: does the consuming command EXECUTE its input or treat it as DATA? Three tables
// (class-not-instance): EXECUTORS (their payload is commands), INTERPRETERS (their body is code, scanned but never
// split as shell), and DATA (everything else; quoted args and heredoc bodies are never commands).
// G0 = what we can judge. OUTSIDE G0 we refuse instead of modelling more syntax: the verdict is external + dangerous
// with a reason code — parse-level (shell-lite.ts UnsureReason) or semantic here:
//   stdin-to-executor — heredoc / here-string / pipe into a head that is neither DATA nor INTERPRETER (M1); an
//                       executor running text we cannot see: `bash|source|. <( )|/dev/stdin|-`, xargs/parallel
//                       input spliced into `sh -c` / interpreter code, parallel with no command (round 3f, A1);
//   dynamic-payload   — `eval "$CMD"`, `bash -c "$X"`, `ssh h "$X"`, a `$TOOL` head (L-b);
//   awk-sed-exec      — awk `system(` / pipes to commands, sed `e` (L-c).
// Executors are followed ≤ 8 levels; deeper → unsure.
export type AnalysisUnsure = import("./shell-lite.js").UnsureReason | "stdin-to-executor" | "dynamic-payload" | "awk-sed-exec" | "too-deep"
  | "unattributable-script"; // round 3i: a script run after a write in the line that C2 cannot attribute

const SSH_OPTS_WITH_ARG = new Set(["-p", "-i", "-l", "-o", "-F", "-J", "-L", "-R", "-D", "-W", "-b", "-c", "-E", "-m", "-O", "-Q", "-S", "-w", "-B", "-e"]);
const XARGS_OPTS_WITH_ARG = new Set(["-n", "-I", "-J", "-P", "-d", "-L", "-s", "-E", "-a", "--max-args", "--max-procs", "--delimiter", "--arg-file", "--max-chars"]);
const PARALLEL_OPTS_WITH_ARG = new Set(["-j", "-S", "-I", "-a", "-d", "-n", "-N", "--sshlogin", "--jobs", "--arg-file", "--delimiter", "--max-args", "--joblog", "--results"]);
/** Shell options taking an argument: `bash -o pipefail -c '…'` (the -c is still found). */
const SHELL_OPTS_WITH_ARG = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "mksh", "fish"]);
const MAX_EXEC_DEPTH = 8;

/**
 * WRAPPERS (class table): prefix commands that run the rest of their argv as a command. Each row says how to read
 * the wrapper's OWN option region, which ends at the first word that is neither an option nor (where allowed) a
 * NAME=value assignment, or right after `--`; everything from the command word on belongs to the command (lane G:
 * `env X=1 curl -s -S …` must not read curl's -S as `env -S`). Short options cluster getopt-style (`-iu NAME`,
 * `-uNAME`, `-s9`); `--long=value` is one word. Options not in `arg` take no separate argument (sudo -h, watch -d:
 * optional arguments are attached only).
 *   arg        options taking a separate argument
 *   positional words after the options before the command (timeout DURATION)
 *   assigns    NAME=value words allowed in the region (env, sudo); interleaving is accepted (fail-closed superset)
 *   loneDash   `-` is an option (env: same as -i)
 *   split      options whose argument is a shell STRING the wrapper runs (env -S, npx -c): then the line is an
 *              executor (see EXECUTORS), never stripped — but only when the option is in the region
 */
interface WrapperSpec { arg: ReadonlySet<string>; positional?: number; assigns?: boolean; loneDash?: boolean; split?: ReadonlySet<string> }
const WRAPPERS: ReadonlyMap<string, WrapperSpec> = new Map<string, WrapperSpec>([
  ["sudo", { arg: new Set(["-u", "-g", "-C", "-D", "-p", "-R", "-r", "-t", "-T", "-U", "-a", "-c", "--user", "--group", "--close-from", "--chdir",
    "--prompt", "--chroot", "--role", "--type", "--command-timeout", "--other-user", "--auth-type", "--login-class"]), assigns: true }],
  ["doas", { arg: new Set(["-u", "-C", "-a"]) }],
  ["env", { arg: new Set(["-u", "-C", "-P", "-L", "-U", "-a", "--unset", "--chdir", "--argv0"]), assigns: true, loneDash: true, split: new Set(["-S", "--split-string"]) }],
  ["timeout", { arg: new Set(["-s", "-k", "--signal", "--kill-after"]), positional: 1 }],
  ["nice", { arg: new Set(["-n", "--adjustment"]) }],
  ["ionice", { arg: new Set(["-c", "-n", "-p", "-P", "-u", "--class", "--classdata", "--pid", "--pgid", "--uid"]) }],
  ["stdbuf", { arg: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]) }],
  ["time", { arg: new Set(["-f", "-o", "--format", "--output"]) }], // GNU time (the bash keyword `time [-p]` is the parser's)
  ["nohup", { arg: new Set() }], ["command", { arg: new Set() }], ["builtin", { arg: new Set() }], ["chronic", { arg: new Set() }],
  ["exec", { arg: new Set(["-a"]) }],
  ["npx", { arg: new Set(["-p", "--package"]), split: new Set(["-c", "--call"]) }],
]);

const ASSIGN_WORD_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Read one wrapper's option region. → index of the command word, or the split-string payload (executor). */
function wrapperRegion(w: ShWord[], spec: WrapperSpec): { cmdAt: number } | { split: Payload[] } {
  let i = 1;
  let opts = true;
  while (i < w.length) {
    const t = w[i].value;
    if (spec.assigns && ASSIGN_WORD_RE.test(t)) { i++; continue; }
    if (!opts) break;
    if (t === "--") { opts = false; i++; continue; }
    if (t === "-") { if (spec.loneDash) { i++; continue; } break; }
    if (!t.startsWith("-")) break;
    if (t.startsWith("--")) {
      const eq = t.indexOf("=");
      const name = eq > 0 ? t.slice(0, eq) : t;
      if (spec.split?.has(name)) return { split: eq > 0 ? [{ kind: "string", text: t.slice(eq + 1), dynamic: w[i].dynamic }] : strP(w[i + 1]) };
      i += eq < 0 && spec.arg.has(name) ? 2 : 1;
      continue;
    }
    let take = 1; // a short cluster: the first letter taking an argument ends it (rest attached, or the next word)
    for (let k = 1; k < t.length; k++) {
      const o = "-" + t[k];
      const rest = t.slice(k + 1);
      if (spec.split?.has(o)) return { split: rest ? [{ kind: "string", text: rest, dynamic: w[i].dynamic }] : strP(w[i + 1]) };
      if (spec.arg.has(o)) { take = rest ? 1 : 2; break; }
    }
    i += take;
  }
  return { cmdAt: i + (spec.positional ?? 0) };
}

/** Strip prefix wrappers; a wrapper whose region holds a split-string option is an executor, never stripped. */
function stripWrappers(words: ShWord[]): ShWord[] {
  let w = words;
  for (let guard = 0; guard < 8 && w.length > 0; guard++) {
    const spec = WRAPPERS.get(path.basename(w[0].value));
    if (!spec) break;
    const r = wrapperRegion(w, spec);
    if ("split" in r) break;
    w = w.slice(r.cmdAt);
  }
  return w;
}

/** The split-string payload of a wrapper line (env -S, npx -c), or none. */
function splitPayload(w: ShWord[]): Payload[] {
  const spec = WRAPPERS.get(path.basename(w[0]?.value ?? ""));
  if (!spec?.split) return [];
  const r = wrapperRegion(w, spec);
  return "split" in r ? r.split : [];
}

/** Index-based option skipping (L2: `--` is a token, never a regex hit inside a quoted arg). */
function afterOptions(w: ShWord[], from: number, withArg: ReadonlySet<string>): number {
  let i = from;
  while (i < w.length && w[i].value.startsWith("-") && w[i].value !== "-") {
    if (w[i].value === "--") return i + 1;
    i += withArg.has(w[i].value) ? 2 : 1;
  }
  return i;
}

/** xargs replace token: -I R / -J R / -iR / -i ({}) / --replace[=R]; null when input is appended as arguments. */
function xargsToken(opts: ShWord[]): string | RegExp | null {
  for (let i = 0; i < opts.length; i++) {
    const t = opts[i].value;
    if (t === "-I" || t === "-J") return opts[i + 1]?.value || null;
    if (/^-[IJ]./.test(t)) return t.slice(2);
    if (t === "-i" || t === "--replace") return "{}";
    if (/^-i./.test(t)) return t.slice(2);
    if (t.startsWith("--replace=")) return t.slice(10) || "{}";
  }
  return null;
}
/** GNU parallel replacement strings: {}, {.}, {/}, {//}, {/.}, {#}, {%}, {1}, {=perl=}. */
const PARALLEL_TOKEN = /\{(?:[\d.\/#%]*|=.*=)\}/;

/** Executors whose payload slot the input fills when it is empty (B2): ssh HOST, docker/kubectl exec, su/runuser/script. */
const SLOT_EXECUTORS: ReadonlyMap<string, (w: ShWord[]) => boolean> = new Map<string, (w: ShWord[]) => boolean>([
  ["ssh", () => true],
  ...["docker", "podman", "nerdctl", "kubectl", "oc"].map((h) => [h, (w: ShWord[]) => w.some((x) => x.value === "exec")] as const),
  ...["su", "runuser", "script"].map((h) => [h, () => true] as const),
]);

/**
 * xargs / parallel (round 3f, A1; round 3g, B2): their input becomes CODE when
 *   - the command is empty after the wrappers (`xargs env|sudo -n|nohup|command|timeout 5`): the input IS the command;
 *   - its head is the replace token (`xargs -I{} {}`);
 *   - it is a shell or interpreter whose code option (`sh -c`, `python -c`, `node -e`, …) is missing (the first input
 *     item becomes the code) or contains the replace token (the item is spliced into the code);
 *   - it is an executor whose payload slot is empty (ssh HOST, docker/kubectl exec, su/runuser/script without -c)
 *     or contains the replace token.
 * Otherwise input items are arguments (data). No command at all (`xargs`) runs echo: data.
 */
function inputAsCode(cmdWords: ShWord[], token: string | RegExp | null): boolean {
  if (cmdWords.length === 0) return false;
  const w = stripWrappers(cmdWords);
  if (w.length === 0) return true;
  const head = path.basename(w[0].value);
  const tokenIn = (t: string): boolean => token !== null && (typeof token === "string" ? t.includes(token) : token.test(t));
  const has = (x: ShWord | undefined): boolean => !x || tokenIn(x.value);
  if (tokenIn(w[0].value)) return true;
  if (SHELLS.has(head)) {
    const c = w.findIndex((x, i) => i > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(x.value));
    return c > 0 && has(w[c + 1]);
  }
  const interp = INTERPRETERS.find(([re]) => re.test(head));
  if (interp) {
    const c = w.findIndex((x, i) => i > 0 && interp[1].has(x.value));
    return c > 0 && has(w[c + 1]);
  }
  const ex = EXECUTORS.get(head);
  if (ex) {
    const pl = ex(w).filter((x) => x.kind !== "unseen");
    if (pl.length === 0 && SLOT_EXECUTORS.get(head)?.(w)) return true;
    if (pl.some((x) => tokenIn(x.text))) return true;
  }
  return false;
}

/** A payload: shell STRING (parsed as a command line; the naive split applies) or ARGV (the words are a command). */
/** `unseen` (round 3f, A1): the executor runs text we cannot see (stdin, a process substitution, xargs/parallel input
 *  spliced into code) → the line is outside G0 as stdin-to-executor. */
interface Payload { kind: "string" | "argv" | "unseen"; text: string; dynamic: boolean }
const UNSEEN: Payload[] = [{ kind: "unseen", text: "", dynamic: false }];
/** A script operand whose text we cannot see: a process substitution or stdin (`bash <(…)`, `source /dev/stdin`). */
const STDIN_SCRIPT = new Set(["-", "/dev/stdin", "/dev/fd/0", "/proc/self/fd/0"]);
const unseenScript = (x: ShWord | undefined): boolean => !!x && (/^[<>]\(/.test(x.raw) || STDIN_SCRIPT.has(x.value));
const strP = (w: ShWord | undefined): Payload[] => (w ? [{ kind: "string", text: w.value, dynamic: w.dynamic }] : []);
const argvP = (ws: ShWord[]): Payload[] => (ws.length ? [{ kind: "argv", text: ws.map((x) => x.raw).join(" "), dynamic: ws[0].dynamic }] : []);
const joinStr = (ws: ShWord[]): Payload[] => (ws.length ? [{ kind: "string", text: ws.map((x) => x.value).join(" "), dynamic: ws.some((x) => x.dynamic) }] : []);

/** EXECUTORS: head → the commands it executes. (Their stdin is never accepted: see stdin-to-executor.) */
const EXECUTORS: ReadonlyMap<string, (w: ShWord[]) => Payload[]> = new Map<string, (w: ShWord[]) => Payload[]>([
  ...[...SHELLS].map((h) => [h, (w: ShWord[]) => {
    for (let i = 1; i < w.length; i++) {
      const t = w[i].value;
      if (t === "--") return unseenScript(w[i + 1]) ? UNSEEN : [];
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(t)) return strP(w[i + 1]);
      if (unseenScript(w[i])) return UNSEEN; // `bash <(curl …)`, `sh /dev/stdin`, `bash -` (A1)
      if (SHELL_OPTS_WITH_ARG.has(t)) { i++; continue; }
      if (!t.startsWith("-") && !t.startsWith("+")) return []; // a script file
    }
    return [];
  }] as const),
  // `source` / `.` run a script in this shell: from a process substitution or stdin we cannot see it (A1)
  ...["source", "."].map((h) => [h, (w: ShWord[]) => unseenScript(w[w[1]?.value === "--" ? 2 : 1]) ? UNSEEN : []] as const),
  // `trap 'CMD' SIG…`: CMD is a command string (A1). One operand = a signal to reset; `-` resets; -l/-p print.
  ["trap", (w: ShWord[]) => {
    let i = 1;
    while (i < w.length && /^-[lp]+$/.test(w[i].value)) i++;
    if (w[i]?.value === "--") i++;
    const ops = w.slice(i);
    return ops.length >= 2 && ops[0].value !== "-" ? strP(ops[0]) : [];
  }],
  ["eval", (w: ShWord[]) => joinStr(w.slice(1))],
  ["env", splitPayload], ["npx", splitPayload], // only a split option IN the wrapper's region (WRAPPERS)
  ["xargs", (w: ShWord[]) => {
    const i = afterOptions(w, 1, XARGS_OPTS_WITH_ARG);
    const cmd = w.slice(i);
    return inputAsCode(cmd, xargsToken(w.slice(1, i))) ? [...argvP(cmd), ...UNSEEN] : argvP(cmd);
  }],
  ["parallel", (w: ShWord[]) => {
    const j = afterOptions(w, 1, PARALLEL_OPTS_WITH_ARG);
    const ii = w.slice(1, j).findIndex((x) => x.value === "-I");
    const token = ii >= 0 && w[ii + 2] ? w[ii + 2].value : PARALLEL_TOKEN; // -I R replaces {}
    const r = w.slice(j);
    const k = r.findIndex((x) => /^::::?\+?$/.test(x.value));
    const cmd = k >= 0 ? r.slice(0, k) : r;
    if (cmd.length === 0) {
      // no command: every input is a command line — `::: a b` args are visible strings, stdin / `::::` files are not
      if (k >= 0 && r[k].value === ":::") return r.slice(k + 1).filter((x) => !/^::::?\+?$/.test(x.value)).flatMap((x) => strP(x));
      return UNSEEN;
    }
    return inputAsCode(cmd, token) ? [...argvP(cmd), ...UNSEEN] : argvP(cmd);
  }],
  ["watch", (w: ShWord[]) => joinStr(w.slice(afterOptions(w, 1, new Set(["-n", "--interval"]))))], // -d[=permanent]: attached only
  ["script", (w: ShWord[]) => { const i = w.findIndex((x) => x.value === "-c"); return i > 0 ? strP(w[i + 1]) : []; }],
  ["su", (w: ShWord[]) => { const i = w.findIndex((x) => x.value === "-c" || x.value === "--command"); return i > 0 ? strP(w[i + 1]) : []; }],
  ["runuser", (w: ShWord[]) => {
    // After `--` the words are the command's: its own -c is not runuser's. Without `--` util-linux permutes
    // options, so a -c anywhere is runuser's (fail-closed).
    const dd = w.findIndex((x) => x.value === "--");
    const region = dd > 0 ? w.slice(0, dd) : w;
    const c = region.findIndex((x) => x.value === "-c" || x.value === "--command");
    if (c > 0) return strP(w[c + 1]);
    return dd > 0 ? argvP(w.slice(dd + 1)) : [];
  }],
  ...["docker", "podman", "nerdctl"].map((h) => [h, (w: ShWord[]) => {
    let i = w[1]?.value === "container" ? 2 : 1;
    if (w[i]?.value !== "exec") return [];
    i = afterOptions(w, i + 1, new Set(["-u", "--user", "-w", "--workdir", "-e", "--env", "--env-file", "--detach-keys"]));
    return argvP(w.slice(i + 1));
  }] as const),
  ...["kubectl", "oc"].map((h) => [h, (w: ShWord[]) => {
    if (!w.some((x) => x.value === "exec")) return [];
    const dd = w.findIndex((x) => x.value === "--"); // L2: by token
    return dd > 0 ? argvP(w.slice(dd + 1)) : [];
  }] as const),
  ["ssh", (w: ShWord[]) => joinStr(w.slice(afterOptions(w, 1, SSH_OPTS_WITH_ARG) + 1))], // remote command = a shell string
  ["tmux", (w: ShWord[]) => {
    const k = w.findIndex((x) => x.value === "send-keys" || x.value === "send");
    if (k < 0) return [];
    return joinStr(w.slice(afterOptions(w, k + 1, new Set(["-t", "-N"]))).filter((x) => !/^(Enter|C-m|KPEnter)$/.test(x.value)));
  }],
  ["screen", (w: ShWord[]) => { const k = w.findIndex((x) => x.value === "stuff"); const p = w[k + 1]; return k > 0 && p ? [{ kind: "string", text: p.value.replace(/(\\n|\^M|\r|\n)+$/, ""), dynamic: p.dynamic }] : []; }],
  ["find", (w: ShWord[]) => {
    const out: Payload[] = [];
    for (let i = 0; i < w.length; i++) {
      if (!/^-(exec|execdir|ok|okdir)$/.test(w[i].value)) continue;
      let j = i + 1;
      while (j < w.length && w[j].value !== ";" && w[j].value !== "+") j++;
      out.push(...argvP(w.slice(i + 1, j)));
      i = j;
    }
    return out;
  }],
  // executors hidden behind the (DATA) git head (L-c)
  ["git", (w: ShWord[]) => {
    const v = w.map((x) => x.value);
    const sub = v.findIndex((x, i) => i > 0 && !x.startsWith("-") && !(i > 1 && ["-C", "-c", "--git-dir", "--work-tree"].includes(v[i - 1])));
    if (sub < 0) return [];
    if (v[sub] === "submodule" && v[sub + 1] === "foreach") return joinStr(w.slice(afterOptions(w, sub + 2, new Set())));
    if (v[sub] === "bisect" && v[sub + 1] === "run") return argvP(w.slice(sub + 2));
    if (v[sub] === "rebase") { const i = v.findIndex((x) => x === "-x" || x === "--exec"); if (i > 0) return strP(w[i + 1]); const j = v.findIndex((x) => x.startsWith("--exec=")); if (j > 0) return [{ kind: "string", text: v[j].slice(7), dynamic: w[j].dynamic }]; }
    return [];
  }],
]);

/** INTERPRETERS: head → the code-carrying options. Body = those args, heredoc / here-string bodies, piped stdin. */
const INTERPRETERS: ReadonlyArray<readonly [RegExp, ReadonlySet<string>]> = [
  [/^python[\d.]*$|^pypy3?$/, new Set(["-c"])],
  [/^(node|nodejs|bun|deno)$/, new Set(["-e", "--eval", "-p", "--print"])],
  [/^(ruby|perl)$/, new Set(["-e", "-E"])],
  [/^php$/, new Set(["-r"])],
  [/^(psql)$/, new Set(["-c", "--command"])],
  [/^(mysql|mariadb)$/, new Set(["-e", "--execute"])],
  [/^(sqlite3|duckdb)$/, new Set(["-cmd"])],
  [/^(mongosh|mongo)$/, new Set(["--eval"])],
  [/^(redis-cli)$/, new Set()],
  [/^(clickhouse-client)$/, new Set(["-q", "--query"])],
];

/**
 * round 3k (E1): interpreters that run a script FILE — `python3 [opts] FILE [args]`, `node [opts] FILE`, `deno run FILE`.
 * Row: head → how to find FILE: `arg` options take a separate argument (skipped), `noFile` options mean there is no script
 * file (python -m MODULE), `file` options' argument IS the file (php -f), `sub` a leading subcommand to skip (deno/bun run).
 * A code option of INTERPRETERS (`-c`, `-e`, …) means no script file either; `-` / /dev/stdin is stdin (executesStdin).
 * Extend = add a row; a misread FILE only loses evidence (opaque exec, the pre-3k verdict).
 */
interface ScriptFileSpec { arg: ReadonlySet<string>; noFile?: ReadonlySet<string>; file?: ReadonlySet<string>; sub?: ReadonlySet<string> }
const SCRIPT_RUNNERS: ReadonlyArray<readonly [RegExp, ScriptFileSpec]> = [
  [/^python[\d.]*$|^pypy3?$/, { arg: new Set(["-W", "-X", "-Q"]), noFile: new Set(["-m"]) }],
  [/^(node|nodejs)$/, { arg: new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--input-type", "--title"]) }],
  [/^bun$/, { arg: new Set(["-r", "--preload", "--cwd", "--config", "--env-file"]), sub: new Set(["run"]) }],
  [/^deno$/, { arg: new Set(["--config", "--import-map", "--location", "--seed", "--cert", "--lock"]), sub: new Set(["run"]) }],
  [/^ruby$/, { arg: new Set(["-I", "-r", "-C", "-F"]) }],
  [/^perl$/, { arg: new Set(["-I"]) }],
  [/^php$/, { arg: new Set(["-c", "-d", "-z"]), file: new Set(["-f", "--file"]) }],
];
/** The interpreter a literal shebang names (`#!/usr/bin/env python3`, `#!/usr/bin/node`), when it is a SCRIPT_RUNNERS row. */
function shebangRunner(content: string): boolean {
  const m = /^#!\s*(\S+)(?:[ \t]+(?:-\S+[ \t]+)*(\S+))?/.exec(content);
  if (!m) return false;
  const name = path.posix.basename(m[1]) === "env" ? m[2] ?? "" : path.posix.basename(m[1]);
  return SCRIPT_RUNNERS.some(([re]) => re.test(name));
}

/** Pagers / formatters (round 3f, A3): they display or reflow their stdin (`git diff | delta`). */
const PAGERS = ["delta", "less", "more", "bat", "diff-so-fancy", "column", "fmt", "fold", "pr"];
/** Digest / encoding filters (round 3h): they hash or encode their stdin. Not openssl (`s_client` reaches the network). */
const DIGESTS = ["sha1sum", "sha256sum", "sha512sum", "shasum", "md5sum", "md5", "cksum", "b2sum", "base64", "base32", "xxd", "od", "hexdump"];
/** DATA consumers: their quoted args never make them external (no URL heuristic); their stdin is data. */
const DATA_HEADS = new Set(["echo", "printf", "grep", "egrep", "fgrep", "rg", "ag", "ack", "awk", "gawk", "mawk", "sed", "jq", "yq", "cat", "tee",
  "head", "tail", "wc", "sort", "uniq", "cut", "tr", "diff", "comm", ...DIGESTS, ...PAGERS,
  "touch", "mkdir", "cp", "mv", "ls", "test", "[", "true", "false", ":", "git", "read", "basename", "dirname", "realpath", "date", "sleep"]);
/** Heads whose stdin is DATA though they are not DATA consumers (G0 widening rows; extend = add a row). */
const STDIN_DATA_HEADS = new Set(["xargs", "parallel", "patch", "tar", "gzip", "gunzip", "zcat", "xz", "unxz", "bzip2", "sponge", "pbcopy", "xclip", "wl-copy",
  "nl", "paste", "join", "split", "csplit", "rev", "tac", "strings", "file", "cmp", "iconv", "dos2unix"]);
/** Builtins that never read stdin (round 3h, C3): stdin reaching them through a pipe or a compound is harmless. */
const NO_STDIN = new Set(["cd", "pushd", "popd", "export", "local", "declare", "readonly", "set", "unset", "shopt", "umask", "alias", ":", "true", "false"]);
const AWK = new Set(["awk", "gawk", "mawk", "nawk"]);
const AWK_EXEC_RE = /\bsystem\s*\(|\|\s*getline|\|&|print[^;}]*\|\s*"/;
/**
 * sed `e` command (also after an address or range: `1e cmd`, `$e cmd`, `/re/e cmd`, `1,3!e`) or the s///e flag —
 * both ANCHORED at a command position (start, `;`, newline, `{`, `}`, after an address), s///e with a non-alphanumeric
 * delimiter. Tested only on sed SCRIPT arguments (sedScripts), never on file operands (round 3h: the unanchored s///e
 * alternative matched paths like `a/s/b/c/e…` — 2,722 false refusals in the real-command measurement).
 */
const SED_ADDR = String.raw`(?:\d+(?:~\d+)?|\$|\/(?:\\.|[^\/\\\n])*\/[IM]*)`;
const SED_PRE = String.raw`(?:^|[;\n{}])\s*(?:${SED_ADDR}(?:\s*,\s*(?:${SED_ADDR}|[+~]\d+))?\s*!?\s*)?`;
const SED_EXEC_RE = new RegExp(String.raw`${SED_PRE}e(?:\s|;|$)|${SED_PRE}s([^\w\s\\])(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1[gpiImM0-9]*e`);

/**
 * The sed SCRIPT arguments: `-e X` / `--expression[=]X` (also in clusters: `-ne X`, `-eX`), else the first non-option
 * operand. `-f FILE` scripts are not read. BSD `-i SUFFIX` vs GNU `-i[SUFFIX]` is ambiguous, so after a bare `-i` the
 * next operand is a candidate too (fail closed).
 */
function sedScripts(v: string[]): string[] {
  const out: string[] = [];
  const operands: string[] = [];
  let explicit = false, bareI = false;
  for (let i = 1; i < v.length; i++) {
    const t = v[i];
    if (t === "--") { operands.push(...v.slice(i + 1)); break; }
    if (t === "--expression" || t === "--file") { if (t === "--expression") out.push(v[i + 1] ?? ""); explicit = true; i++; continue; }
    if (t.startsWith("--expression=")) { out.push(t.slice(13)); explicit = true; continue; }
    if (t.startsWith("--file=")) { explicit = true; continue; }
    if (t === "--in-place" ) { bareI = true; continue; }
    if (t.startsWith("--")) { if (t === "--line-length") i++; continue; }
    if (t.startsWith("-") && t.length > 1) {
      for (let k = 1; k < t.length; k++) {
        const c = t[k], rest = t.slice(k + 1);
        if (c === "e" || c === "f") { if (c === "e") out.push(rest || (v[i + 1] ?? "")); explicit = true; if (!rest) i++; break; }
        if (c === "l") { if (!rest) i++; break; }
        if (c === "i" || c === "I") { if (!rest) bareI = true; break; } // GNU: suffix attached; BSD: next word
      }
      continue;
    }
    operands.push(t);
  }
  if (!explicit) out.push(...operands.slice(0, bareI ? 2 : 1));
  return out;
}

export interface AnalyzedCmd { text: string; head: string; data: boolean; /** writes a file through a redirection */ writes: boolean }
export interface Analysis {
  cmds: AnalyzedCmd[]; bodies: string[]; unsure: AnalysisUnsure | null;
  /** round 3h: every reason (first = unsure) */ reasons: AnalysisUnsure[];
  /** round 3i: the line runs a script file — never classified below `exec` (floor) */ runsScript?: boolean;
}

const quoteJoin = (words: string[]): string => words.map((w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`)).join(" ");

const isSudoShell = (words: ShWord[]): boolean =>
  ["sudo", "doas"].includes(path.basename(words[0]?.value ?? "")) && words.some((x, i) => i > 0 && (/^-[A-Za-z]*[si][A-Za-z]*$/.test(x.value) || x.value === "--shell" || x.value === "--login"));

/**
 * round 3h discriminator for keyword-compound stdin: does this command EXECUTE what it reads on stdin?
 *   a shell with no script and no -c, or with `-s`, `-` or /dev/stdin as the script; an interpreter with no code option
 *   and no script (or `-` / /dev/stdin); a DB client with no code option; `ssh HOST` with no command;
 *   su / runuser with no command; `sudo -s` / `sudo -i` with no command; docker / podman / kubectl `exec -i … sh|bash`.
 */
function executesStdin(words: ShWord[]): boolean {
  const w = stripWrappers(words);
  if (w.length === 0) return isSudoShell(words);
  const v = w.map((x) => x.value);
  const head = path.basename(v[0]);
  if (SHELLS.has(head)) {
    if (v.slice(1).some((x) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(x))) return false;
    if (v.slice(1).some((x) => /^-[a-zA-Z]*s[a-zA-Z]*$/.test(x))) return true;
    for (let i = 1; i < v.length; i++) {
      if (v[i] === "--") return v[i + 1] === undefined || STDIN_SCRIPT.has(v[i + 1]);
      if (SHELL_OPTS_WITH_ARG.has(v[i])) { i++; continue; }
      if (STDIN_SCRIPT.has(v[i])) return true;
      if (!v[i].startsWith("-") && !v[i].startsWith("+")) return false; // a script file
    }
    return true; // no script: reads stdin
  }
  if (DB_CLIENTS.has(head) || head === "redis-cli") { // they run SQL / commands from stdin unless given them by option
    const interp = INTERPRETERS.find(([re]) => re.test(head));
    return !v.slice(1).some((x) => interp?.[1].has(x) || /^(-f|--file)$/.test(x));
  }
  const interp = INTERPRETERS.find(([re]) => re.test(head));
  if (interp) {
    if (v.slice(1).some((x) => interp[1].has(x))) return false;
    const operand = v.slice(1).find((x) => !x.startsWith("-") || x === "-");
    return operand === undefined || STDIN_SCRIPT.has(operand);
  }
  if (head === "ssh" || head === "su" || head === "runuser") return (EXECUTORS.get(head)?.(w) ?? []).length === 0;
  if (["docker", "podman", "nerdctl", "kubectl", "oc"].includes(head)) {
    if (!v.includes("exec") || !v.some((x) => /^-[A-Za-z]*i[A-Za-z]*$/.test(x) || x === "--interactive" || x === "--stdin")) return false;
    const pl = (EXECUTORS.get(head)?.(w) ?? []).filter((x) => x.kind === "argv");
    return pl.some((x) => { const c = parseShell(x.text).cmds[0]; return !!c && executesStdin(c.words); });
  }
  return false;
}

// ── C2 (round 3h, made fail-closed in round 3i: D1/D2): a script written earlier in the SAME line and run in it ─────
// Content is used ONLY when the whole line is attributable: every write is a tracked literal write (`> p`, `>> p`,
// `&> p` on a simple command, `cat > p <<'X'`, `tee [-a] p`) to a literal path, no untracked writer (cp, mv, ln,
// install, dd, tar, unzip, patch, rsync, wget, curl -o, sed -i, …), no redirect on a compound, no `exec N>`, no cwd
// change between the first write and the run (#88 X1, below), the executed path is literal, and the content has no
// escape outside \n \t \r \\.
// Otherwise a script run (`bash`/`sh p`, `sh < p`, `source`/`. p`, `./p`) after a write is refused as
// `unattributable-script` ONLY on positive evidence that THIS file was produced in the line (round 3j, the
// discriminator): its literal basename (or the literal last segment of `$PWD/…`, `"$(pwd)"/…`, `~/…`) equals the
// basename of an earlier write target — redirects (also on compounds and `exec N>`), tee, cp/mv/ln/install/rsync
// operands, curl -o, wget, sed/perl -i and truncate operands, dd of=, gunzip. Without evidence the script is opaque
// `exec`, like any script not written in the line (tar / unzip / patch extract unknown names). Floor: never `read`.
// Round 3k: E1 — an interpreter running a script FILE (SCRIPT_RUNNERS rows; `./p` with an interpreter shebang) is a
// script run too, its attributed content goes to the interpreter-body heuristics instead of the shell parser; E2 — `$NAME`
// path words resolve to the sole earlier `NAME=…` binding (varResolver), and a write to a fully dynamic target is
// evidence for a fully dynamic script path; E5 — a cp/install copy of a checked-in template is not evidence for
// `source` / `.`.
// PRINCIPLE (decision #88): a coverage improvement may add refusals only where it adds risk evidence; where it cannot
// attribute, it falls back to the shipped verdict. So for INTERPRETER scripts (E1, new coverage) an unattributable
// script is opaque `exec` (the pre-3k verdict), never `unattributable-script`; attributable content is still classified.
// A tracked write whose content is not literal (`npm run gen > g.js; node g.js`, a python file written by an unquoted
// heredoc with `$`) cannot be attributed either → opaque exec for interpreter scripts (measured: keeping 3j's
// `stdin-to-executor` there would add 43 real-command refusals over the shipped verdict); the SHELL forms keep it
// (`npm run gen > g.sh; bash g.sh`). Shell scripts keep the #71 evidence rule unchanged. X1 (#88): cwd changes are judged
// per run — before the first write they are harmless; between the first write and the run they break attribution
// unless the run path is an absolute literal write target; a basename written under two spellings is ambiguous (with
// or without a cwd change: review-1 F1).
const normPath = (p: string): string => path.posix.normalize(p).replace(/^\.\//, "");
const ESC_OK = (t: string): boolean => !/\\(?![ntr\\])/.test(t.replace(/\\\\/g, ""));
const unescape1 = (t: string): string => t.replace(/\\([ntr\\])/g, (_m, ch: string) => (ch === "n" ? "\n" : ch === "t" ? "\t" : ch === "r" ? "\r" : "\\"));
const heredocLiteral = (c: ShCmd): string | null => {
  const h = c.heredocs[0];
  return h && c.heredocs.length === 1 && (h.quoted || !/[$`\\]/.test(h.body)) ? h.body + "\n" : null;
};
/** printf FORMAT ARGS… with only %s / %b / %% directives and handled escapes (bash reuses the format), or null. */
function printfLiteral(fmt: string, args: string[]): string | null {
  if (/%/.test(fmt.replace(/%%|%[sb]/g, "")) || !ESC_OK(fmt)) return null;
  const parts = fmt.split(/(%%|%[sb])/);
  const directives = parts.some((t) => t === "%s" || t === "%b");
  let out = "", k = 0;
  do {
    for (const t of parts) {
      if (t === "%%") out += "%";
      else if (t === "%s") out += args[k++] ?? ""; // %s arguments are not escape-processed
      else if (t === "%b") { const a = args[k++] ?? ""; if (!ESC_OK(a)) return null; out += unescape1(a); }
      else out += unescape1(t);
    }
  } while (directives && k < args.length);
  return out;
}
/** The literal stdout of echo / printf / `cat <<EOF`, or null (not literal, an unhandled escape, or another program). */
function literalOutput(c: ShCmd): string | null {
  const w = stripWrappers(c.words);
  if (w.length === 0 || w.some((x) => x.dynamic)) return null;
  const v = w.map((x) => x.value), head = path.basename(v[0]);
  if (head === "cat" && v.length === 1) return heredocLiteral(c);
  if (head === "printf") return v.length >= 2 ? printfLiteral(v[1], v.slice(2)) : null;
  if (head === "echo") {
    let i = 1, nl = true;
    while (/^-[neE]+$/.test(v[i] ?? "")) { if (v[i].includes("n")) nl = false; if (v[i].includes("e")) return null; i++; }
    if (v.slice(i).some((x) => x.includes("\\"))) return null; // sh's echo interprets backslashes
    return v.slice(i).join(" ") + (nl ? "\n" : "");
  }
  return null;
}
const DEV_SINK = /^\/dev\/(null|stdout|stderr|tty|fd\/[12])$/;
type Redir = ShCmd["redirTargets"][number];
const isFileWrite = (r: Redir): boolean =>
  (/^(>|>>|>\||&>|&>>)$/.test(r.op) || (r.op === ">&" && !/^(\d+-?|-)$/.test(r.word.value))) && !(!r.word.dynamic && DEV_SINK.test(r.word.value));
/** Programs that write files C2 does not track (round 3i, D2). */
const UNTRACKED_WRITERS = new Set(["cp", "mv", "ln", "install", "dd", "tar", "unzip", "gunzip", "patch", "rsync", "wget", "truncate"]);
function untrackedWriter(w: ShWord[]): boolean {
  const v = w.map((x) => x.value), head = path.basename(v[0] ?? "");
  if (UNTRACKED_WRITERS.has(head)) return true;
  if (head === "curl") return v.some((x) => (/^-[A-Za-z]*[oO]/.test(x) && !x.startsWith("--")) || /^--(output|remote-name)/.test(x));
  if (head === "sed" || head === "perl") return v.some((x) => /^-[A-Za-z]*i/.test(x) || x.startsWith("--in-place"));
  return false;
}
/**
 * E2 (round 3k): a path word that is exactly `$NAME` / `${NAME}` (quoted or not) stands for the value of `NAME=value` /
 * `export|declare|local|readonly|typeset NAME=value` made EARLIER in the line at top level — only when that assignment is
 * the SOLE binding of NAME: NAME occurs nowhere else in the line except as `$NAME` / `${NAME…}` (no second assignment, no
 * `for NAME`, `read NAME`, prefix `NAME=x cmd`, …), and the value is not empty. Otherwise the word stays as written. A
 * value with expansions stays dynamic (`t=$(mktemp)`). Used for C2's write targets, executed paths and basenames only —
 * never for classifying command words.
 */
type Resolve = (x: ShWord) => ShWord;
const DECLARE_HEADS = new Set(["export", "declare", "typeset", "local", "readonly"]);
function varResolver(src: string, p: ShParse): Resolve {
  const binds = new Map<string, ShWord>();
  /** Occurrences of NAME as a bare word in the line (every binding form), outside `$NAME` / `${NAME…}`. */
  const bare = (name: string): number => (src.match(new RegExp(`(?<![\\w$])(?<!\\$\\{)${name}(?!\\w)`, "g")) ?? []).length;
  const bind = (w: ShWord): void => {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(w.raw);
    if (!m || w.raw.length === m[0].length) return; // `NAME+=…`, `NAME[i]=…`, `NAME=` / `NAME=( … )`: not resolved
    if (bare(m[1]) === 1) binds.set(m[1], { raw: w.raw.slice(m[0].length), value: w.value.slice(m[0].length), dynamic: w.dynamic, start: w.start, end: w.end });
  };
  for (const a of p.assignments ?? []) if (a.depth === 0) bind(a.word);
  for (const c of p.cmds) {
    if (c.depth !== 0 || !DECLARE_HEADS.has(c.words[0]?.value ?? "")) continue;
    // review-1 F4: `declare|local|typeset -n NAME=ref` makes NAME a nameref (`$NAME` is ref's VALUE, not "ref"): no binding
    if (c.words.slice(1).some((x) => /^-[A-Za-z]*n/.test(x.value))) continue;
    for (const x of c.words.slice(1)) bind(x);
  }
  return (x) => {
    const m = /^("?)\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))\1$/.exec(x.raw);
    if (m) {
      const b = binds.get(m[2] ?? m[3]);
      return b && b.start < x.start ? { ...b, start: x.start, end: x.end } : x;
    }
    // review-1 F3: `${NAME:-lit}` / `${NAME-lit}` — the sole earlier binding of NAME (never empty), else, when NAME is bound
    // nowhere in the line, the literal default
    const d = /^("?)\$\{([A-Za-z_][A-Za-z0-9_]*):?-([^$`"'\\{}\s]+)\}\1$/.exec(x.raw);
    if (!d) return x;
    const b = binds.get(d[2]);
    if (b && b.start < x.start) return { ...b, start: x.start, end: x.end };
    return bare(d[2]) === 0 ? { raw: d[3], value: d[3], dynamic: false, start: x.start, end: x.end } : x;
  };
}
/**
 * Whole-line facts: where the first write is, whether every write is attributable, and where the cwd changes (#88 X1:
 * a cwd change is judged per script run — see analyzeCommand — not for the whole line).
 */
function lineWrites(p: ShParse, R: Resolve): { firstAt: number | null; attributable: boolean; cds: number[] } {
  let firstAt: number | null = null, attributable = true;
  const cds: number[] = [];
  const at = (pos: number): void => { firstAt = firstAt === null ? pos : Math.min(firstAt, pos); };
  for (const x of p.wordlessWrites ?? []) { at(x.at); attributable = false; } // `{ …; } > f`, `( … ) > f`, `> f`
  for (const c of p.cmds) {
    const w = stripWrappers(c.words);
    const head = path.basename(w[0]?.value ?? "");
    if (head === "cd" || head === "pushd" || head === "popd") cds.push(c.start);
    const writes = c.redirTargets.filter(isFileWrite);
    if (writes.length) {
      at(c.start);
      if (w.length === 0 || writes.some((r) => R(r.word).dynamic)) attributable = false; // `exec 3> f`, `exec > f`, `>> "$PWD/s"`
    }
    if (w.length && untrackedWriter(w)) { at(c.start); attributable = false; }
    if (head === "tee") { at(c.start); if (w.slice(1).some((x) => !x.value.startsWith("-") && R(x).dynamic)) attributable = false; }
  }
  return { firstAt, attributable, cds };
}
/** Record what this command writes (tracked writes only): path → literal content, or null when not literal. */
function recordWrites(p: ShParse, c: ShCmd, w: ShWord[], written: Map<string, string | null>, R: Resolve): void {
  const put = (word: ShWord, content: string | null, append: boolean): void => {
    const target = R(word);
    if (target.dynamic) return; // makes the line unattributable (lineWrites)
    const key = normPath(target.value), prev = written.get(key);
    written.set(key, append && prev !== undefined ? (prev === null || content === null ? null : prev + content) : content);
  };
  for (const r of c.redirTargets) {
    if (!isFileWrite(r)) continue;
    put(r.word, r.fd === "" || r.fd === "1" || r.op.startsWith("&") ? literalOutput(c) : null, r.op === ">>" || r.op === "&>>");
  }
  if (w.length && path.basename(w[0].value) === "tee") {
    const up = c.pipeIn && c.upstream !== null ? p.cmds[c.upstream] : undefined;
    const content = c.heredocs.length ? heredocLiteral(c) : up ? literalOutput(up) : null;
    const append = w.slice(1).some((x) => /^-[A-Za-z]*a[A-Za-z]*$/.test(x.value) || x.value === "--append");
    for (const x of w.slice(1)) if (!x.value.startsWith("-")) put(x, content, append);
  }
}
/**
 * A script execution (`bash p`, `sh < p`, `source p`, `. p`, `./p`, and round 3k E1: `python3 [opts] p`, `node p`, …):
 * its path word, literal path (null = not literal) and kind — `shell` (bash/sh/source/.: the content is shell), `direct`
 * (`./p`: the kernel honours a shebang), `interp` (an interpreter: the content is its code) — or null when the command runs
 * no script file.
 */
type ScriptKind = "shell" | "source" | "direct" | "interp"; // `source` = source / `.` (shell content, E5 template rule)
interface ScriptExec { path: string | null; word: ShWord; kind: ScriptKind }
function scriptExecOf(w: ShWord[], c: ShCmd, R: Resolve): ScriptExec | null {
  if (w.length === 0 || w[0].dynamic) return null;
  const v = w.map((x) => x.value), head = path.basename(v[0]);
  const of = (word: ShWord, kind: ScriptKind = "shell"): ScriptExec => { const x = R(word); return { path: x.dynamic ? null : x.value, word: x, kind }; };
  const stdinFile = (): ScriptExec | null => {
    const r = c.redirTargets.find((x) => x.op === "<" && (x.fd === "" || x.fd === "0") && !/^[<>]\(/.test(x.word.raw));
    return r ? of(r.word) : null;
  };
  if (SHELLS.has(head)) {
    for (let i = 1; i < v.length; i++) {
      if (v[i] === "--") return w[i + 1] ? of(w[i + 1]) : stdinFile();
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(v[i])) return null;
      if (SHELL_OPTS_WITH_ARG.has(v[i])) { i++; continue; }
      if (!v[i].startsWith("-") && !v[i].startsWith("+")) return of(w[i]);
    }
    return stdinFile();
  }
  if (head === "source" || head === ".") { const x = w[w[1]?.value === "--" ? 2 : 1]; return x ? of(x, "source") : null; }
  const runner = SCRIPT_RUNNERS.find(([re]) => re.test(head))?.[1];
  if (runner) { // E1: the first operand after the interpreter's own options is the script FILE
    const code = INTERPRETERS.find(([re]) => re.test(head))?.[1];
    for (let i = runner.sub?.has(v[1]) ? 2 : 1; i < v.length; i++) {
      const t = v[i];
      if (t === "--") return w[i + 1] && !STDIN_SCRIPT.has(v[i + 1]) ? of(w[i + 1], "interp") : null;
      if (code?.has(t) || runner.noFile?.has(t) || STDIN_SCRIPT.has(t)) return null;
      if (runner.file?.has(t)) return w[i + 1] ? of(w[i + 1], "interp") : null;
      if (runner.arg.has(t)) { i++; continue; }
      if (t.startsWith("-")) continue;
      return of(w[i], "interp");
    }
    return null;
  }
  return v[0].includes("/") ? of(w[0], "direct") : null;
}

/** The literal basename of a path word: its value when literal, else the literal last segment of `$PWD/s`,
 *  `"$(pwd)"/s`, `$(dirname "$0")/s`, … (raw text after the last `/`, quotes removed, no expansion left), or null. */
function literalBase(x: ShWord): string | null {
  if (!x.dynamic) return path.posix.basename(x.value) || null;
  const i = x.raw.lastIndexOf("/");
  const seg = i < 0 ? "" : x.raw.slice(i + 1).replace(/["']/g, "");
  return seg && !/[$`\\*?[\]{}()]/.test(seg) ? seg : null;
}
const strBase = (t: string): string | null => (t && !/[$`]/.test(t) ? path.posix.basename(t.replace(/[?#].*$/, "")) || null : null);
/**
 * round 3j: every write target's basename in the line, with its position (the evidence for `unattributable-script`).
 * round 3k (E2): `$NAME` words are resolved first (R); a target with no literal basename at all is recorded as `base: null`
 * (a write to a fully dynamic target — it matches only a fully dynamic script path).
 */
interface WriteEvidence { at: number; base: string | null; /** E5: written by cp/install from a checked-in template */ template?: boolean }
/**
 * E5 (round 3k): checked-in template names. `cp|install TEMPLATE DST` — TEMPLATE not itself written earlier in the line —
 * gives DST the template's pre-existing content: sourcing DST (`source` / `.`) is an opaque script run, not evidence.
 */
const TEMPLATE_SRC = /\.(example|sample|template|dist|default)$/i;
function writeEvidence(p: ShParse, R: Resolve): WriteEvidence[] {
  const ev: WriteEvidence[] = [];
  const add = (at: number, b: string | null, dynamic = false, template = false): void => {
    if (b || dynamic) ev.push({ at, base: b || null, ...(template ? { template } : {}) });
  };
  const addW = (at: number, word: ShWord, template = false): void => { const x = R(word); add(at, literalBase(x), x.dynamic, template); };
  const addS = (at: number, t: string): void => add(at, strBase(t), /[$`]/.test(t));
  for (const x of p.wordlessWrites ?? []) addW(x.at, x.target);
  for (const c of p.cmds) {
    for (const r of c.redirTargets) if (isFileWrite(r)) addW(c.start, r.word);
    const w = stripWrappers(c.words);
    if (w.length === 0) continue;
    const v = w.map((x) => x.value), head = path.basename(v[0]);
    const operands = (): ShWord[] => w.slice(1).filter((x) => !x.value.startsWith("-"));
    if (["tee", "cp", "mv", "ln", "install", "rsync", "truncate"].includes(head)) {
      const template = (head === "cp" || head === "install") && operands().some((x) => {
        const b = literalBase(R(x));
        return b !== null && TEMPLATE_SRC.test(b) && !ev.some((e) => e.at < c.start && e.base === b);
      });
      for (const x of operands()) addW(c.start, x, template);
    }
    if (head === "dd") for (const t of v) if (t.startsWith("of=")) addS(c.start, t.slice(3));
    if (head === "gunzip") for (const x of operands()) addS(c.start, x.value.replace(/\.gz$/, ""));
    if (head === "curl" || head === "wget") {
      let named = false;
      for (let k = 1; k < v.length; k++) {
        const t = v[k];
        if (t === "--output" || t === "--output-document" || (head === "curl" && /^-[A-Za-z]*o$/.test(t)) || (head === "wget" && /^-[A-Za-z]*O$/.test(t))) { if (w[k + 1]) addW(c.start, w[k + 1]); named = true; k++; }
        else if (/^--(output|output-document)=/.test(t)) { addS(c.start, t.slice(t.indexOf("=") + 1)); named = true; }
      }
      const remoteName = head === "wget" ? !named : v.some((t) => /^-[A-Za-z]*O/.test(t) || t.startsWith("--remote-name"));
      if (remoteName) for (const t of v.slice(1)) if (/^[a-z]+:\/\//i.test(t)) addS(c.start, t.replace(/^[a-z]+:\/\/[^/]*/i, ""));
    }
    if ((head === "sed" || head === "perl") && v.some((t) => /^-[A-Za-z]*i/.test(t) || t.startsWith("--in-place"))) {
      // the edited files: operands minus the code (sed: -e scripts, else only the FIRST operand; perl: -e arguments)
      const explicit = v.some((t, k) => k > 0 && (/^-[A-Za-z]*[ef]$/.test(t) || /^--(expression|file)/.test(t)));
      const code = new Set(head === "sed" ? (explicit ? sedScripts(v) : sedScripts(v).slice(0, 1)) : v.filter((_t, k) => k > 0 && /^-[A-Za-z]*e$/.test(v[k - 1])));
      for (const x of operands()) if (!code.has(x.value)) addW(c.start, x);
    }
  }
  return ev;
}
/** D3 (round 3i): executors whose payload inherits their stdin (docker / kubectl only with -i). */
const STDIN_PASSING = new Set(["eval", ...SHELLS, "env", "su", "runuser", "script", "ssh", "find", "git"]);
function passesStdin(head: string, w: ShWord[]): boolean {
  if (["docker", "podman", "nerdctl", "kubectl", "oc"].includes(head)) return w.some((x) => /^-[A-Za-z]*i[A-Za-z]*$/.test(x.value) || x.value === "--interactive" || x.value === "--stdin");
  return STDIN_PASSING.has(head);
}

/** What actually runs: executed simple commands (wrappers stripped, executors unwrapped) + interpreter bodies. */
export function analyzeCommand(src: string, depth = 0, inherit: { shared?: boolean } = {}): Analysis {
  const res: Analysis = { cmds: [], bodies: [], unsure: null, reasons: [] };
  const flag = (r: AnalysisUnsure): void => { res.unsure ??= r; if (!res.reasons.includes(r)) res.reasons.push(r); };
  const p = parseShell(src);
  if (p.unsure) flag(p.unsure);
  for (const r of p.reasons) flag(r);
  if (inherit.shared) for (const c of p.cmds) c.sharedStdin = true; // D3: an executor's payload inherits shared stdin
  const written = new Map<string, string | null>(); // C2: paths written earlier in this line (tracked writes)
  const R = varResolver(src, p); // E2: `$NAME` path words → the literal assigned earlier in the line
  const facts = lineWrites(p, R);
  const evidence = facts.firstAt === null ? [] : writeEvidence(p, R);
  for (const c of p.cmds) {
    const w = stripWrappers(c.words);
    const hasStdin = c.heredocs.length > 0 || c.pipeIn || c.redirs.includes("<<<") || c.compoundStdin === true;
    if (w.length === 0) { // e.g. `sudo -s <<EOF`, or `sudo -s` inside a piped while loop (round 3h)
      if ((hasStdin && c.words.length > 0) || (c.sharedStdin && executesStdin(c.words))) flag("stdin-to-executor");
      continue;
    }
    if (w[0].dynamic) flag("dynamic-payload"); // `$TOOL args` — the program is not known
    const v = w.map((x) => x.value);
    const head = path.basename(v[0]);
    res.cmds.push({ text: quoteJoin(v), head, data: DATA_HEADS.has(head), writes: c.redirs.some((r) => /^(>|>>|&>|&>>|>\|)$/.test(r)) });
    if (AWK.has(head) && v.slice(1).some((x) => AWK_EXEC_RE.test(x))) flag("awk-sed-exec");
    if (head === "sed" && sedScripts(v).some((x) => SED_EXEC_RE.test(x))) flag("awk-sed-exec");
    // C2 (fail-closed, round 3i): a script run after a write in this line
    const se = scriptExecOf(w, c, R);
    if (se) {
      res.runsScript = true;
      if (facts.firstAt !== null && c.start > facts.firstAt) {
        // round 3j: the executed basename was a write target earlier in the line; round 3k (E2): a fully dynamic script
        // path (base null) matches a write to a fully dynamic target
        const base = literalBase(se.word);
        // E5: a template copy is not evidence for source / `.`
        const evidenced = evidence.some((e) => e.at < c.start && e.base === base && !(e.template && se.kind === "source"));
        // #88 X1: a cwd change BEFORE the first write moves the write and this run together; one between the first write
        // and this run breaks attribution, unless the run path is absolute and was itself a literal write target (cwd-
        // independent). A run basename written under two spellings (`s` and `../s` after a subshell cd; `/tmp/x.sh` and
        // `x.sh`; review-1 F1: `s` and `<cwd>/s` with NO cd) is ambiguous → not attributed (basename, not file identity).
        const key = se.path !== null ? normPath(se.path) : null;
        const cdBetween = facts.cds.some((at) => at > (facts.firstAt ?? 0) && at < c.start);
        const absSelf = key !== null && key.startsWith("/") && written.has(key);
        const twoSpellings = key !== null && [...written.keys()].some((k) => k !== key && path.posix.basename(k) === path.posix.basename(key));
        const attributable = facts.attributable && (!cdBetween || absSelf) && !twoSpellings;
        const content = attributable && key !== null ? written.get(key) : undefined;
        if (content === null) { if (se.kind !== "interp") flag("stdin-to-executor"); } // #88 (A): interpreter → shipped exec
        else if (content !== undefined && (se.kind === "interp" || (se.kind === "direct" && shebangRunner(content)))) {
          res.bodies.push(content); // E1: interpreter code — scanned by the interpreter-body heuristics (bodyIsExternal, danger)
        } else if (content !== undefined) {
          if (depth >= MAX_EXEC_DEPTH) flag("too-deep");
          else {
            const sub = analyzeCommand(content, depth + 1, c.sharedStdin ? { shared: true } : {});
            res.cmds.push(...sub.cmds); res.bodies.push(...sub.bodies);
            for (const r of sub.reasons) flag(r);
            for (const seg of naiveSegments(content)) { const [h] = headAndRest(seg); res.cmds.push({ text: seg, head: h, data: DATA_HEADS.has(h), writes: false }); }
          }
        } else if (evidenced && se.kind !== "interp") flag("unattributable-script"); // produced in this line, content not attributable
        // no evidence: an opaque script (exec), like any script not written in the line. #88 (A): an INTERPRETER script
        // that is not attributable keeps the shipped verdict (opaque exec) even with evidence — see the C2 overview.
      }
    }
    recordWrites(p, c, w, written, R);
    const interp = INTERPRETERS.find(([re]) => re.test(head));
    // M1; B1 (round 3g): stdin reaching a command through a compound is refused for interpreters too — their body
    // would be the compound's input, which stdinText() does not see
    if (hasStdin && !DATA_HEADS.has(head) && !STDIN_DATA_HEADS.has(head) && !NO_STDIN.has(head) && (!interp || c.compoundStdin)) flag("stdin-to-executor");
    // round 3h: stdin shared with a keyword compound (`… | while read …; done`) or by `exec <…` (C1) — refused only for
    // a command that EXECUTES it
    if (c.sharedStdin && executesStdin(c.words)) flag("stdin-to-executor");
    const ex = EXECUTORS.get(head);
    if (ex) {
      const payloads = ex(w);
      if (payloads.length && depth >= MAX_EXEC_DEPTH) { flag("too-deep"); continue; }
      for (const pl of payloads) {
        if (pl.kind === "unseen") { flag("stdin-to-executor"); continue; } // A1: runs text we cannot see
        if (pl.kind === "string" && pl.dynamic) { flag("dynamic-payload"); continue; } // L-b
        const sub = analyzeCommand(pl.text, depth + 1, c.sharedStdin && passesStdin(head, w) ? { shared: true } : {});
        res.cmds.push(...sub.cmds); res.bodies.push(...sub.bodies);
        for (const r of sub.reasons) flag(r);
        if (sub.runsScript) res.runsScript = true;
        if (pl.kind === "string") {
          // L-a: the naive (quote-ignoring) split is a second opinion for shell STRINGS only, never for argv payloads
          for (const seg of naiveSegments(pl.text)) {
            const [h] = headAndRest(seg);
            res.cmds.push({ text: seg, head: h, data: DATA_HEADS.has(h), writes: false });
          }
        }
      }
      continue;
    }
    if (interp) {
      const [, codeOpts] = interp;
      for (let i = 1; i < v.length; i++) if (codeOpts.has(v[i]) && v[i + 1] !== undefined) res.bodies.push(v[i + 1]);
      res.bodies.push(...stdinText(p, c));
    }
  }
  return res;
}

function stdinText(p: ShParse, c: ShCmd): string[] {
  const out = c.heredocs.map((h) => h.body);
  if (c.pipeIn && c.upstream !== null) {
    const up = p.cmds[c.upstream];
    if (up) out.push(up.words.slice(1).map((w) => w.value).join(" "));
  }
  return out;
}

/** The (stable) unwrapping view for lane G: executor payload strings of the first command of `seg`. */
export function innerCommands(seg: string): string[] {
  const p = parseShell(seg);
  const c = p.cmds.find((x) => x.depth === 0);
  if (!c) return [];
  const w = stripWrappers(c.words);
  const ex = w.length ? EXECUTORS.get(path.basename(w[0].value)) : undefined;
  return ex ? [...new Set(ex(w).filter((pl) => pl.kind !== "unseen").map((pl) => pl.text))] : [];
}

/** Every command that runs (wrappers stripped, executors unwrapped ≤ 8 levels). Stable export for lane G. */
export function commandsDeep(cmd: string, _depth = 0, _naive = false): string[] {
  return analyzeCommand(cmd).cmds.map((c) => c.text);
}

/** URL / DSN / remote-host hints count for unknown commands only — never for DATA consumers (D2). */
function remoteHint(c: AnalyzedCmd): boolean {
  if (c.data) return false;
  const readLike = READ_RE.test(c.text) || /^(du|df|ls|free|sort)\b/.test(c.text);
  return REMOTE_HEURISTICS.some((re) => re.test(c.text) && !(readLike && re === DASH_H_HOST));
}

/** Quoted string literals inside interpreter code (os.system("git push"), subprocess…). */
function bodyStrings(body: string): string[] {
  return [...body.matchAll(/'([^'\n]{1,400})'|"([^"\n]{1,400})"/g)].map((m) => m[1] ?? m[2] ?? "");
}
function bodyIsExternal(body: string): boolean {
  if (REMOTE_HEURISTICS.some((re) => re !== DASH_H_HOST && re.test(body))) return true;
  return bodyStrings(body).some((s) => { const p = parseShell(s); return !p.unsure && p.cmds.some((c) => isExternalSegment(c.text)); });
}

function isReadOnlyLine(a: Analysis): boolean {
  if (a.cmds.length !== 1 || a.bodies.length > 0 || a.cmds[0].writes) return false;
  const [h, r] = headAndRest(a.cmds[0].text);
  const norm = h === "git" ? `git${gitRest(r)}` : a.cmds[0].text;
  if (!READ_RE.test(norm) || /^find\b/.test(norm)) return false;
  return !/(^|\s)--output(=|\s)|(^|\s)(-f|--follow)(\s|$)/.test(norm);
}

export interface BashVerdict { cls: ActionClass; danger: boolean; /** reason the line is outside G0 (then cls = external, danger = true) */ unsure: AnalysisUnsure | null }

/** One analysis → class, danger, and the G0 reason code (round 3d). Outside G0 → external + dangerous. */
export function analyzeBash(cmd: string): BashVerdict {
  const c = (cmd ?? "").trim();
  if (!c) return { cls: "exec", danger: false, unsure: null };
  const a = analyzeCommand(c);
  if (a.unsure) return { cls: "external", danger: true, unsure: a.unsure };
  let danger = false;
  for (const b of a.bodies) {
    if (SQL_DESTRUCTIVE.test(b)) danger = true;
    if (bodyStrings(b).some((s) => DANGER_ROWS.some((row) => { const [h, r] = headAndRest(s); return row(s, h, r); }))) danger = true;
  }
  for (const x of a.cmds) {
    const [head, rest] = headAndRest(x.text);
    if (DANGER_ROWS.some((row) => row(x.text, head, rest))) danger = true;
  }
  let cls: ActionClass;
  if (a.cmds.some((x) => isExternalSegment(x.text) || remoteHint(x)) || a.bodies.some((b) => bodyIsExternal(b))) cls = "external";
  else if (a.cmds.some((x) => { const [h, r] = headAndRest(x.text); return VCS_RE.test(h === "git" ? `git${gitRest(r)}` : x.text); })) cls = "vcs";
  else cls = isReadOnlyLine(a) && !a.runsScript ? "read" : "exec"; // round 3i floor: a script execution is never `read`
  return { cls, danger, unsure: null };
}

/** Does this Bash command deserve the (slower) rules/corrections pre-action check? */
export function isDangerousCommand(cmd: string): boolean {
  if (typeof cmd !== "string" || !cmd.trim()) return false;
  return analyzeBash(cmd).danger;
}

// ── hook registration helpers (fix round 2): one list drives the PreToolUse matcher, the sync PostToolUse
// matcher and its async complement. Read-only MCP tools (read verbs) are left out.
// `query` is NOT a read verb: `mcp__postgres__query({sql:"INSERT…"})` writes, and the guard can only act on tools the
// PreToolUse matcher includes (lane G, input-aware MCP rows; effect-key decides read vs write from the input).
export const MCP_READ_VERBS: readonly string[] = ["get", "list", "search", "read", "fetch", "recall", "check", "view", "describe", "find", "lookup", "status", "show", "count", "inspect", "stats", "info"];
/** Any of these as a name token makes an MCP tool a side effect, whatever else it says (fix round 3 N2: fail closed). */
export const MCP_WRITE_VERBS: readonly string[] = ["create", "update", "delete", "set", "send", "post", "put", "patch", "remove", "add", "write",
  "replace", "reset", "mark", "move", "merge", "close", "apply", "execute", "exec", "run", "insert", "upsert", "drop", "publish", "store",
  "save", "edit", "rename", "archive", "assign", "approve", "comment", "push", "deploy", "submit", "invite", "upload", "import", "sync",
  "enable", "disable", "start", "stop", "cancel", "kill", "trigger", "revoke", "grant", "lock", "unlock", "append", "clear", "purge",
  "restore", "transfer", "fork", "reply", "schedule", "commit", "install", "uninstall", "register", "destroy", "modify", "change", "toggle",
  "charge", "pay", "refund", "order", "purchase", "notify", "email", "sms", "message", "tweet", "invoice"];
const SIDE_EFFECT_TOOL_NAMES: readonly string[] = ["Bash", "PowerShell", "Write", "Edit", "MultiEdit", "NotebookEdit", "Task", "Agent", "TaskStop",
  "KillShell", "KillBash", "WebFetch", "SendMessage", "Cron[A-Za-z]*", "[A-Za-z]*Worktree", "Workflow"];
/**
 * HTTP-client MCP tools, matched after `mcp__`: the segment after a `__` starts with fetch / http(s) / request, or has a
 * `*_request` token — except `pull_request` / `merge_request` (GitHub/GitLab objects, not HTTP calls; review-5 LOW-1).
 * One definition for the side-effect matcher and lane G's effect key (`isHttpClientTool`).
 */
const HTTP_CLIENT_SRC = `.*__(?:fetch|https?|request)|.*__.*[-_](?<!pull[-_])(?<!merge[-_])request(?:[-_]|$)`;
function sideEffectAlternation(): string {
  // An MCP tool is read-only ONLY when the segment after its last `__` STARTS with a read verb (list_issues,
  // get_file) AND no write verb appears as a token anywhere in the name (get_or_create_issue, search_replace,
  // fetch_and_store stay side effects). No "ends with a read verb" rule (fix round 3 N2).
  const r = `(?:${MCP_READ_VERBS.join("|")})`;
  const w = `(?:${MCP_WRITE_VERBS.join("|")})`;
  // HTTP clients are never read-only by name: their method/body input decides (lane G review-4 MED-1 — input-aware
  // rows only run where the PreToolUse hook fires).
  return `${SIDE_EFFECT_TOOL_NAMES.join("|")}|mcp__(?!(?!(?:.*[-_])?${w}(?:[-_]|$))(?!${HTTP_CLIENT_SRC})(?:.*__)?${r}(?:[-_][A-Za-z0-9]+)*$).*`;
}
let httpClientRe: RegExp | undefined;
export function isHttpClientTool(tool: string): boolean {
  httpClientRe ??= new RegExp(`^mcp__(?:${HTTP_CLIENT_SRC})`);
  return httpClientRe.test(tool);
}
/** Anchored regex source for the side-effect tools (PreToolUse + synchronous PostToolUse/PostToolUseFailure). */
export function sideEffectToolMatcher(): string { return `^(?:${sideEffectAlternation()})$`; }
/** Anchored regex source for every OTHER tool (async PostToolUse). */
export function nonSideEffectToolMatcher(): string { return `^(?!(?:${sideEffectAlternation()})$).*$`; }
