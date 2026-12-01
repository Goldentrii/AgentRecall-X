/**
 * effect-key.ts — "what does this action do to the remote?" (agent-resume SPEC §2.6 修订 #26; ADV-G2-redesign
 * fix item 3).
 *
 *   effectKey(tool, input, {cwd, key}) → { ek, row, g2, target, needle }
 *
 * - `ek`     `<row>:<16 hex>` — HMAC (per-install key) of the effect identity. Wrappers (`cd … &&`, env, sudo,
 *            `bash -c`, timeout, ssh's inner command), flag order/bundling, quoting and headers do not change it.
 *            The redo guard matches G2/G3/G4 on it; G1 keeps `in_sha`.
 * - `row`    the effect row (one entry of EFFECT_ROWS).
 * - `g2`     the row's strength from its OWN table EFFECT_STRENGTH, keyed by row:
 *              block   — a repeat would double a non-idempotent remote effect (interactive ask / unattended deny)
 *              context — the remote makes a repeat a no-op (push of the same sha, publish of the same version,
 *                        declarative apply) or the tool only reads-like → advice only
 *              read    — external_read: never a G2 subject, counts as a verification of its `target`
 *              none    — local / test / AgentRecall lifecycle: not a G2 subject
 *            Rows not in the table, unknown external Bash and unparseable commands → block (fail closed when
 *            recording, relax only on positive evidence).
 * - `target` HMAC of the remote a verification must hit: URL origin (curl/wget/http/WebFetch), git remote, MCP
 *            server, DB host, cloud CLI. null when no target is derivable (deploy scripts, unknown Bash — the
 *            documented weak case: any non-AgentRecall external_read counts there).
 * - `needle` the normalized inner command (≤ 80 chars, never recorded) for the G4 process-table match.
 *
 * Normalizer: lane A's `commandsDeep` decides what is unwrapped (one implementation, so the class and the key cannot
 * drift); a segment is a leaf when its inner commands are not expanded further. The curl / http / wget / SQL
 * argument parsers use `shellWords` (argv of ONE segment: quotes removed, escapes applied, balanced/dynamic flags).
 *
 * Record side (fix items 4, 9, 11): `noteEffects` keeps `meta.effects` — every SUCCESSFUL result of a block/context
 * row and every outcome-unknown failure (P6) — plus `resumed_at` / `compacted_at`, so G2 reads metas, never logs.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
// Import cycle (review-4 LOW): action-class.ts imports effectKey (one external-read definition), and this module imports
// lane A's grammar from action-class.ts. It is safe only because NEITHER module uses the other's bindings at load time —
// keep every cross-module use inside function bodies; a top-level constant built from an imported binding would throw
// TDZ depending on which module is imported first (agent-resume-import-order.test.mjs imports each one first).
import {
  analyzeBash, classifyBash, commandsDeep, headAndRest, innerCommands, inputSha, isHttpClientTool, isLifecycleTool, naiveSegments, segments, sideEffectToolMatcher,
  toolClassOf,
  DEPLOY_SCRIPT_RES, MCP_WRITE_VERBS,
} from "./action-class.js";
import { updateActionMeta, type ActionRecordInput, type EffectEntry } from "./action-log.js";
import { recordHookFailure } from "./hook-health.js";

/** Read-only MCP tool = what lane A's side-effect hook matcher leaves out (ONE definition, A's). */
let sideEffectRe: RegExp | null = null;
/** Does the side-effect matcher (PreToolUse + sync PostToolUse) cover this tool? One regex, built once. */
function isSideEffectTool(tool: string): boolean {
  sideEffectRe ??= new RegExp(sideEffectToolMatcher());
  return sideEffectRe.test(tool);
}
function isMcpReadOnly(tool: string): boolean {
  sideEffectRe ??= new RegExp(sideEffectToolMatcher());
  return tool.startsWith("mcp__") && !sideEffectRe.test(tool);
}
import { shellWords, stripRedirections } from "./shell-words.js";

export type EffectStrength = "block" | "context" | "read" | "none";

/** Every effect row. Extend = add a row here AND in EFFECT_STRENGTH (a missing strength reads as block). */
export const EFFECT_ROWS = [
  "curl-write", "curl-read", "curl-unparsed", "wget-write", "wget-read", "http-write", "http-read",
  "webfetch-write", "webfetch-read",
  "gh-write", "gh-read", "git-push", "git-read", "publish", "image-push",
  "kubectl-read", "kubectl-declarative", "kubectl-mutate", "helm-read", "helm-declarative", "helm-mutate",
  "iac-apply", "iac-read", "iac-mutate", "cloud-read", "cloud-mutate",
  "sql-read", "sql-write", "kv-read", "kv-write", "messaging", "messaging-read", "payment", "payment-read", "copy-remote", "deploy", "remote-unknown", "remote-build", "unsure", "registry-read",
  "mcp-lifecycle", "mcp-read", "mcp-readlike", "mcp-write", "mcp-unknown",
  "test", "local", "file-write", "subagent", "tool-other", "tool-unknown",
] as const;
export type EffectRow = (typeof EFFECT_ROWS)[number];

/** The strength column, keyed by row (ADV P3: remote idempotency, NOT key precision). Default = block. */
export const EFFECT_STRENGTH: Readonly<Record<EffectRow, EffectStrength>> = {
  "curl-write": "block", "curl-read": "read", "curl-unparsed": "block",
  "wget-write": "block", "wget-read": "read", "http-write": "block", "http-read": "read",
  "webfetch-write": "block", "webfetch-read": "read",
  "gh-write": "block", "gh-read": "read",
  "git-push": "context", "git-read": "read", "publish": "context", "image-push": "context",
  "kubectl-read": "read", "kubectl-declarative": "context", "kubectl-mutate": "block",
  "helm-read": "read", "helm-declarative": "context", "helm-mutate": "block",
  "iac-apply": "context", "iac-read": "read", "iac-mutate": "block",
  "cloud-read": "read", "cloud-mutate": "block",
  "sql-read": "read", "sql-write": "block", "kv-read": "read", "kv-write": "block",
  "messaging": "block", "messaging-read": "read", "payment": "block", "payment-read": "read", "copy-remote": "context", "deploy": "block", "remote-unknown": "block", "remote-build": "context", "unsure": "block", "registry-read": "read",
  "mcp-lifecycle": "none", "mcp-read": "read", "mcp-readlike": "context", "mcp-write": "block", "mcp-unknown": "block",
  "test": "none", "local": "none", "file-write": "none", "subagent": "none", "tool-other": "none",
  // seam review 1 LOW 6: lane A's `unknown` class (SendMessage, Cron*, *Worktree, Workflow, future tools) is treated as
  // external (SPEC §1.2) → block (修订 #26 default)
  "tool-unknown": "block",
};
export const strengthOf = (row: string): EffectStrength => EFFECT_STRENGTH[row as EffectRow] ?? "block";

export interface EffectKey { ek: string; row: EffectRow; g2: EffectStrength; target: string | null; needle: string }
/**
 * `key`: the per-install HMAC key. `null` = the key is unusable → `<row>:no-key` sentinel and no target (never a bare,
 * dictionary-recoverable hash — lane A N4). Omitted = pure/test use → plain sha256.
 */
export interface EffectKeyOptions { cwd?: string; key?: Buffer | null }
export const NO_KEY_SUFFIX = ":no-key";
export const isNoKeyEk = (ek: string | undefined | null): boolean => typeof ek === "string" && ek.endsWith(NO_KEY_SUFFIX);

const RANK: Record<EffectStrength, number> = { block: 3, context: 2, read: 1, none: 0 };
const NEEDLE_MAX = 80;

function hash16(s: string, key?: Buffer): string {
  const h = key ? crypto.createHmac("sha256", key) : crypto.createHash("sha256");
  return h.update(s).digest("hex").slice(0, 16);
}

/** One analysed leaf command. `id` is the plaintext identity (hashed into ek), `tgt` the plaintext target. */
interface Leaf { row: EffectRow; id: string; tgt: string | null; text: string }

// ── git HEAD from .git files (no spawn) ─────────────────────────────────────
function readText(p: string): string | null { try { return fs.readFileSync(p, "utf-8"); } catch { return null; } }
/** HEAD sha of the repo containing `cwd`, read from .git (worktree `.git` files and packed-refs included). */
export function readHeadSha(cwd: string | undefined): string | null {
  if (!cwd) return null;
  let dir = path.resolve(cwd);
  for (let i = 0; i < 40; i++) {
    const dotgit = path.join(dir, ".git");
    let gitdir: string | null = null;
    try {
      const st = fs.statSync(dotgit);
      if (st.isDirectory()) gitdir = dotgit;
      else { const m = /^gitdir:\s*(.+)$/m.exec(readText(dotgit) ?? ""); if (m) gitdir = path.resolve(dir, m[1].trim()); }
    } catch { /* not here */ }
    if (gitdir) {
      const head = (readText(path.join(gitdir, "HEAD")) ?? "").trim();
      if (/^[0-9a-f]{40,64}$/.test(head)) return head;
      const ref = /^ref:\s*(\S+)$/.exec(head)?.[1];
      if (!ref) return null;
      const cd = readText(path.join(gitdir, "commondir"));
      const common = cd ? path.resolve(gitdir, cd.trim()) : gitdir;
      for (const base of [gitdir, common]) {
        const v = (readText(path.join(base, ref)) ?? "").trim();
        if (/^[0-9a-f]{40,64}$/.test(v)) return v;
      }
      const packed = readText(path.join(common, "packed-refs")) ?? "";
      const m = new RegExp(`^([0-9a-f]{40,64}) ${ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m").exec(packed);
      return m ? m[1] : null;
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

// ── URL helpers ─────────────────────────────────────────────────────────────
function parseUrl(raw: string): URL | null {
  const s = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  try { return new URL(s); } catch { return null; }
}
const sortedQuery = (u: URL): string => [...u.searchParams.entries()].map(([k, v]) => `${k}=${v}`).sort().join("&");

// ── curl ────────────────────────────────────────────────────────────────────
/** Short options that take an argument (curl manual). Every other known short option is a flag. */
const CURL_SHORT_ARG = new Set([..."AbcCdDeEFHKmoPQrtTuUwxXyYz"]); // -A user-agent takes a value (LOW b)
const CURL_SHORT_FLAG = new Set([..."aBfgGhiIjJkLlMnNOpqRsSvV0123456#Z"]);
const CURL_LONG_ARG = new Set(["data", "data-raw", "data-binary", "data-urlencode", "data-ascii", "json", "form", "form-string",
  "upload-file", "request", "header", "output", "user", "user-agent", "cookie", "cookie-jar", "referer", "max-time",
  "connect-timeout", "retry", "retry-delay", "retry-max-time", "write-out", "proxy", "cacert", "capath", "cert", "key",
  "url", "resolve", "limit-rate", "range", "output-dir", "config", "oauth2-bearer", "max-filesize", "interface",
  "dns-servers", "connect-to", "time-cond", "speed-limit", "speed-time", "trace", "trace-ascii", "stderr", "variable", "expect100-timeout"]);
const CURL_LONG_FLAG = new Set(["silent", "show-error", "fail", "fail-with-body", "location", "location-trusted", "insecure",
  "compressed", "include", "head", "get", "verbose", "http1.0", "http1.1", "http2", "http2-prior-knowledge", "http3", "globoff",
  "no-progress-meter", "ipv4", "ipv6", "remote-name", "remote-name-all", "remote-header-name", "create-dirs", "raw",
  "no-buffer", "tcp-nodelay", "anyauth", "basic", "digest", "ntlm", "negotiate", "path-as-is", "progress-bar", "no-keepalive",
  "compressed-ssh", "disable", "fail-early", "ssl", "ssl-reqd", "tlsv1.2", "tlsv1.3", "styled-output", "no-styled-output"]);
const CURL_DATA = new Set(["d", "data", "data-raw", "data-binary", "data-urlencode", "data-ascii", "json", "F", "form", "form-string"]);
/** Body flag aliases hash the same: `-d` = `--data` = `--data-ascii` = `--data-raw` = `--data-binary`, `-F` = `--form` (LOW b). */
const CURL_DATA_CANON: Readonly<Record<string, string>> = { d: "data", "data-ascii": "data", "data-raw": "data", "data-binary": "data", F: "form" };

function curlLeaf(seg: string): Leaf {
  const unparsed: Leaf = { row: "curl-unparsed", id: `curl!${seg}`, tgt: null, text: seg };
  const w = shellWords(seg);
  if (!w.balanced || w.dynamic) return unparsed;
  let method: string | null = null;
  let upload = false, data = false, head = false, get = false, write = false;
  const bodies: string[] = [];
  const urls: string[] = [];
  const take = (name: string, val: string): void => {
    if (name === "X" || name === "request") method = val.toUpperCase();
    else if (name === "T" || name === "upload-file") { upload = true; bodies.push(`T:${val}`); }
    else if (CURL_DATA.has(name)) { data = true; bodies.push(`${CURL_DATA_CANON[name] ?? name}:${val}`); }
    else if (name === "url") urls.push(val);
    else if (name === "K" || name === "config") write = true; // a config file can carry data → fail closed
  };
  const args = stripRedirections(w).slice(1);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--") && a.length > 2) {
      const eq = a.indexOf("=");
      const name = eq > 0 ? a.slice(2, eq) : a.slice(2);
      if (CURL_LONG_ARG.has(name)) {
        const val = eq > 0 ? a.slice(eq + 1) : args[++i];
        if (val === undefined) return unparsed;
        take(name, val);
      } else if (CURL_LONG_FLAG.has(name)) {
        if (name === "head") head = true;
        if (name === "get") get = true;
      } else return unparsed; // unknown long option → fail closed
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const c = a[j];
        if (CURL_SHORT_ARG.has(c)) {
          const rest = a.slice(j + 1);
          const val = rest !== "" ? rest : args[++i];
          if (val === undefined) return unparsed;
          take(c, val);
          break;
        }
        if (!CURL_SHORT_FLAG.has(c)) return unparsed; // unknown short flag → fail closed
        if (c === "I") head = true;
        if (c === "G") get = true;
      }
      continue;
    }
    urls.push(a);
  }
  if (urls.length === 0) return unparsed;
  const parsed = urls.map(parseUrl);
  if (parsed.some((u) => u === null)) return unparsed;
  const effMethod: string = method ?? (upload ? "PUT" : data && !get ? "POST" : head ? "HEAD" : "GET");
  const isRead = !write && (effMethod === "GET" || effMethod === "HEAD") && !upload && !(data && !get);
  const origins = [...new Set((parsed as URL[]).map((u) => u.origin))].sort();
  const queryExtra = get && data ? bodies.join("&") : "";
  const id = `curl ${effMethod} ${(parsed as URL[]).map((u) => `${u.origin}${u.pathname}?${sortedQuery(u)}`).sort().join(" ")}`
    + (isRead ? (queryExtra ? ` q:${queryExtra}` : "") : ` body:${hash16(bodies.join("\u0000"))}`);
  return { row: isRead ? "curl-read" : "curl-write", id, tgt: `url:${origins.join(",")}`, text: seg };
}

function wgetLeaf(seg: string): Leaf {
  const w = shellWords(seg);
  if (!w.balanced || w.dynamic) return { row: "wget-write", id: `wget!${seg}`, tgt: null, text: seg };
  const words = stripRedirections(w);
  const write = words.some((t) => /^--(post-(data|file)|method|body-(data|file))(=|$)/.test(t) && !/^--method=(GET|HEAD)$/i.test(t));
  const urls = words.slice(1).filter((t) => !t.startsWith("-") && /[./:]/.test(t)).map(parseUrl).filter((u): u is URL => u !== null);
  const origins = [...new Set(urls.map((u) => u.origin))].sort();
  return { row: write ? "wget-write" : "wget-read", id: `wget ${write ? "W" : "R"} ${urls.map((u) => u.href).sort().join(" ")} ${write ? hash16(words.join(" ")) : ""}`, tgt: origins.length ? `url:${origins.join(",")}` : null, text: seg };
}

const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
function httpieLeaf(seg: string): Leaf {
  const w = shellWords(seg);
  if (!w.balanced || w.dynamic) return { row: "http-write", id: `http!${seg}`, tgt: null, text: seg };
  const args = stripRedirections(w).slice(1).filter((t) => !t.startsWith("-"));
  let method: string | null = null;
  if (args[0] && HTTP_METHODS.has(args[0].toUpperCase())) method = args.shift()!.toUpperCase();
  const u = args[0] ? parseUrl(args[0]) : null;
  const items = args.slice(1);
  const eff = method ?? (items.some((t) => /[=@]/.test(t) && !/^[\w-]+==/.test(t)) ? "POST" : "GET");
  const read = eff === "GET" || eff === "HEAD";
  return { row: read ? "http-read" : "http-write", id: `http ${eff} ${u ? `${u.origin}${u.pathname}?${sortedQuery(u)}` : args[0] ?? ""} ${read ? "" : hash16(items.join("\u0000"))}`, tgt: u ? `url:${u.origin}` : null, text: seg };
}

// ── SQL / KV clients ────────────────────────────────────────────────────────
const SQL_CLIENTS: Readonly<Record<string, ReadonlyArray<string>>> = {
  psql: ["-c", "--command"], mysql: ["-e", "--execute"], mariadb: ["-e", "--execute"], sqlcmd: ["-Q", "-q"],
  "clickhouse-client": ["-q", "--query"], cqlsh: ["-e", "--execute"], bq: [],
};
const SQL_READ_STMT = /^\s*(select|show|explain|describe|desc|with\s[\s\S]*\bselect\b|values|table)\b/i;
const SQL_WRITE_WORD = /\b(insert|update|delete|merge|upsert|create|alter|drop|truncate|grant|revoke|copy|call|do|vacuum|refresh|lock|set\s+role)\b/i;
const DB_HOST_FLAGS = new Set(["-h", "--host", "-H", "-S", "--server"]);
/**
 * Functions a read-only SELECT may call (review-2 MED). Anything else — `nextval`, `setval`, `pg_notify`,
 * `cron.schedule`, user functions — may have side effects, so the statement is a write. Extend = add a name.
 */
const PURE_SQL_FUNCS = new Set(["count", "sum", "avg", "min", "max", "now", "current_date", "current_timestamp", "current_time", "localtime",
  "localtimestamp", "coalesce", "nullif", "greatest", "least", "lower", "upper", "length", "char_length", "octet_length", "substr", "substring",
  "trim", "ltrim", "rtrim", "btrim", "concat", "concat_ws", "replace", "left", "right", "lpad", "rpad", "position", "strpos", "split_part",
  "initcap", "reverse", "md5", "abs", "round", "floor", "ceil", "ceiling", "trunc", "mod", "power", "sqrt", "exp", "ln", "log", "sign",
  "date_trunc", "date_part", "extract", "age", "to_char", "to_date", "to_timestamp", "to_number", "cast", "format", "array_agg", "string_agg",
  "json_agg", "jsonb_agg", "json_build_object", "jsonb_build_object", "row_number", "rank", "dense_rank", "lag", "lead", "first_value",
  "last_value", "ntile", "percentile_cont", "bool_and", "bool_or", "every", "version", "pg_size_pretty", "pg_database_size", "pg_relation_size",
  "pg_total_relation_size", "current_user", "current_database", "current_schema", "has_table_privilege", "array_length", "unnest",
  "generate_series", "json_extract", "json_extract_path", "jsonb_extract_path", "date", "datetime", "strftime", "ifnull", "if", "isnull", "nvl"]);
/** Words followed by `(` that are syntax, not function calls. */
const SQL_PAREN_KEYWORDS = new Set(["in", "exists", "any", "all", "some", "values", "over", "filter", "within", "case", "when", "then", "else",
  "and", "or", "not", "on", "using", "from", "select", "where", "as", "is", "join", "lateral", "with", "by", "between", "like", "table", "explain"]);
function sqlStatementIsRead(stmt: string): boolean {
  const unq = stmt.replace(/'(?:[^']|'')*'/g, "''"); // string literals are data
  if (!SQL_READ_STMT.test(unq) || SQL_WRITE_WORD.test(unq) || /\binto\b/i.test(unq)) return false;
  for (const m of unq.matchAll(/([A-Za-z_][\w.$]*)\s*\(/g)) {
    const name = m[1].toLowerCase().replace(/^pg_catalog\./, "");
    if (SQL_PAREN_KEYWORDS.has(name)) continue;
    if (!PURE_SQL_FUNCS.has(name)) return false;
  }
  return true;
}
function sqlLeaf(head: string, seg: string): Leaf {
  const w = shellWords(seg);
  const fail: Leaf = { row: "sql-write", id: `sql!${seg}`, tgt: null, text: seg };
  if (!w.balanced || w.dynamic) return fail;
  const flags = SQL_CLIENTS[head] ?? [];
  const args = w.words.slice(1);
  let sql: string | null = null;
  let host = "";
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const eq = a.indexOf("=");
    const name = a.startsWith("--") && eq > 0 ? a.slice(0, eq) : a;
    const inline = a.startsWith("--") && eq > 0 ? a.slice(eq + 1) : null;
    if (flags.includes(name)) sql = inline ?? args[++i] ?? null;
    else if (DB_HOST_FLAGS.has(name)) host = inline ?? args[++i] ?? "";
    else if (/^postgres(ql)?:\/\/|^mysql:\/\//.test(a)) host = parseUrl(a)?.host ?? host;
  }
  if (head === "bq" && args[0] === "query") sql = args.filter((t) => !t.startsWith("-")).slice(1).join(" ") || null;
  if (sql === null) return fail; // SQL not visible (file, stdin, pipe) → fail closed
  const stmts = sql.split(";").map((s) => s.trim()).filter(Boolean);
  const read = stmts.length > 0 && stmts.every(sqlStatementIsRead);
  return { row: read ? "sql-read" : "sql-write", id: `sql ${head} ${host} ${read ? "" : hash16(normalizeSql(sql))}`, tgt: `db:${head}:${host}`, text: seg };
}
const REDIS_READ = /^(get|mget|keys|scan|exists|ttl|pttl|type|hget|hgetall|hmget|hkeys|hlen|lrange|llen|smembers|scard|sismember|zrange|zscore|zcard|info|ping|dbsize|strlen|getrange|xrange|xlen)$/i;
function redisLeaf(seg: string): Leaf {
  const w = shellWords(seg);
  const args = w.words.slice(1);
  let host = "";
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (["-h", "-p", "-a", "-n", "--user", "--pass", "-u"].includes(args[i])) { if (args[i] === "-h") host = args[i + 1] ?? ""; i++; continue; }
    if (args[i].startsWith("-")) continue;
    pos.push(args[i]);
  }
  const read = w.balanced && !w.dynamic && pos.length > 0 && REDIS_READ.test(pos[0]);
  return { row: read ? "kv-read" : "kv-write", id: `redis ${host} ${read ? "" : hash16(pos.join(" "))}`, tgt: `db:redis:${host}`, text: seg };
}

// ── argv keys (review-2 H3) ──────────────────────────────────────────────────
/**
 * Short-flag → long-flag aliases, per head or per `head sub [sub]` (most specific wins; review-3 LOW: `gh api -f` is
 * `--raw-field`, `gh repo create -d` is `--description`). Extend = add an entry.
 */
const FLAG_ALIASES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  gh: { "-t": "--title", "-b": "--body", "-F": "--body-file", "-R": "--repo", "-l": "--label", "-a": "--assignee", "-m": "--milestone",
    "-B": "--base", "-H": "--head", "-r": "--reviewer", "-p": "--project", "-d": "--draft", "-w": "--web", "-f": "--fill", "-y": "--yes" },
  "gh api": { "-f": "--raw-field", "-F": "--field", "-X": "--method", "-H": "--header", "-i": "--include", "-q": "--jq", "-t": "--template", "-p": "--preview" },
  "gh repo create": { "-d": "--description", "-h": "--homepage", "-t": "--team", "-p": "--template", "-c": "--clone", "-r": "--remote", "-s": "--source", "-g": "--gitignore", "-l": "--license" },
  "gh pr merge": { "-d": "--delete-branch", "-s": "--squash", "-m": "--merge", "-r": "--rebase", "-b": "--body", "-t": "--subject", "-A": "--author-email" },
  "gh release create": { "-n": "--notes", "-F": "--notes-file", "-t": "--title", "-d": "--draft", "-p": "--prerelease" },
  kubectl: { "-n": "--namespace", "-f": "--filename", "-l": "--selector", "-c": "--container", "-o": "--output", "-R": "--recursive" },
  helm: { "-n": "--namespace", "-f": "--values", "-i": "--install" },
  himalaya: { "-a": "--account", "-f": "--folder" },
  mutt: { "-s": "--subject" },
  mail: { "-s": "--subject" },
};
/** Boolean long flags per head (after alias mapping): they never take the next word as a value (review-3 LOW). */
const BOOL_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  gh: new Set(["--draft", "--squash", "--merge", "--rebase", "--delete-branch", "--generate-notes", "--prerelease", "--latest", "--web", "--fill",
    "--fill-first", "--fill-verbose", "--admin", "--auto", "--public", "--private", "--internal", "--clone", "--confirm", "--yes", "--include",
    "--paginate", "--silent", "--verbose", "--disable-issues", "--disable-wiki", "--push", "--no-maintainer-edit", "--dry-run"]),
  helm: new Set(["--wait", "--atomic", "--install", "--force", "--dry-run", "--debug", "--create-namespace", "--reuse-values", "--reset-values",
    "--reset-then-reuse-values", "--wait-for-jobs", "--cleanup-on-fail", "--no-hooks", "--devel", "--skip-crds", "--dependency-update",
    "--render-subchart-notes", "--disable-openapi-validation", "--recreate-pods", "--keep-history"]),
};
/**
 * Key of a command line from its argv (H3): positionals in order, `--flag value` / `--flag=value` / `-f value` pairs
 * sorted, aliases mapped to the long form, boolean flags never paired. Quoting, spacing and flag order do not change
 * it; any value does.
 */
function argvKey(words: string[]): string {
  const head = words[0] ? path.basename(words[0]) : "";
  const subs = words.slice(1).filter((w) => !w.startsWith("-")).slice(0, 2);
  const aliases = FLAG_ALIASES[`${head} ${subs.join(" ")}`] ?? FLAG_ALIASES[`${head} ${subs[0] ?? ""}`] ?? FLAG_ALIASES[head] ?? {};
  const bools = BOOL_FLAGS[head] ?? new Set<string>();
  const pos: string[] = [];
  const pairs: string[] = [];
  for (let i = 1; i < words.length; i++) {
    const t = words[i];
    if (t.startsWith("-") && t.length > 1 && t !== "--") {
      const eq = t.startsWith("--") ? t.indexOf("=") : -1;
      const raw = eq > 0 ? t.slice(0, eq) : t;
      const name = aliases[raw] ?? raw;
      let val: string | null = eq > 0 ? t.slice(eq + 1) : null;
      if (val === null && !bools.has(name) && i + 1 < words.length && !words[i + 1].startsWith("-")) val = words[++i];
      pairs.push(val === null ? name : `${name}=${val}`);
    } else pos.push(t);
  }
  return `${words[0] ?? ""} ${pos.join(" ")} | ${pairs.sort().join(" ")}`;
}
/** argv key of a segment, shell redirections dropped first (review-3 HIGH-1: `./deploy.sh 2>&1` = `./deploy.sh`). */
const argvOf = (seg: string): string => argvKey(stripRedirections(shellWords(seg)));
/** Global options that take a value, per cloud CLI (H4, LOW a). */
const CLOUD_GLOBAL_ARG: Readonly<Record<string, ReadonlySet<string>>> = {
  aws: new Set(["--profile", "--region", "--output", "--endpoint-url", "--query", "--color", "--ca-bundle", "--cli-connect-timeout", "--cli-read-timeout", "--cli-binary-format"]),
  gcloud: new Set(["--project", "--account", "--configuration", "--format", "--verbosity", "--region", "--zone", "--impersonate-service-account", "--billing-project"]),
  az: new Set(["--subscription", "--output", "-o", "--query", "--only-show-errors"]),
  gsutil: new Set(["-o", "-h", "-u"]),
};
/**
 * The command path of a cloud CLI: leading global options (with their values) skipped, then the run of positional
 * words up to the first option. `gcloud pubsub topics publish t --message list` → [pubsub, topics, publish, t]:
 * a flag VALUE never reads as a subcommand (LOW a).
 */
function cloudCommandPath(head: string, words: string[]): string[] {
  const withArg = CLOUD_GLOBAL_ARG[head] ?? new Set<string>();
  let i = 0;
  while (i < words.length && words[i].startsWith("-")) i += words[i].includes("=") || !withArg.has(words[i]) ? 1 : 2;
  const out: string[] = [];
  for (; i < words.length && !words[i].startsWith("-"); i++) out.push(words[i]);
  return out;
}
/**
 * SQL identity (H3): case and whitespace outside quoted regions, and a trailing `;`, do not matter. Single-quoted
 * literals, double-quoted identifiers and `$tag$…$tag$` bodies are kept byte for byte (review-3 LOW).
 */
export function normalizeSql(sql: string): string {
  let out = "", buf = "";
  const flush = (): void => { out += buf.toLowerCase().replace(/\s+/g, " "); buf = ""; };
  const closeQuote = (i: number, q: string): number => {
    let j = i + 1;
    while (j < sql.length) { if (sql[j] === q) { if (sql[j + 1] === q) { j += 2; continue; } return j + 1; } j++; }
    return sql.length;
  };
  for (let i = 0; i < sql.length;) {
    const ch = sql[i];
    if (ch === "'" || ch === '"') { flush(); const j = closeQuote(i, ch); out += sql.slice(i, j); i = j; continue; }
    if (ch === "$") {
      const tag = /^\$(?:[A-Za-z_]\w*)?\$/.exec(sql.slice(i))?.[0];
      if (tag) { flush(); const end = sql.indexOf(tag, i + tag.length); const j = end < 0 ? sql.length : end + tag.length; out += sql.slice(i, j); i = j; continue; }
    }
    buf += ch; i++;
  }
  flush();
  return out.trim().replace(/(\s*;)+$/, "").trim();
}

// ── leaf rows (first match wins; extend = add a row) ────────────────────────
const TEST_HEADS: ReadonlyArray<RegExp> = [
  /^(npm|pnpm|yarn|bun)\s+(run\s+)?test(\s|$|:)/, /^npx\s+(vitest|jest|mocha|playwright\s+test)\b/, /^(pytest|vitest|jest|mocha|tox|rspec)(\s|$)/,
  /^python3?\s+-m\s+(pytest|unittest)\b/, /^go\s+test(\s|$)/, /^cargo\s+test(\s|$)/, /^node\s+--test(\s|$)/, /^deno\s+test(\s|$)/, /^make\s+(test|check)(\s|$)/,
];
/** Leaf commands with no effect of their own (they only change the shell's state). */
const NO_EFFECT_HEADS = new Set(["cd", "pushd", "popd", "export", "unset", "set", "true", ":", "echo", "printf", "sleep", "wait"]);
const MESSAGING_HEADS = new Set(["mail", "mailx", "sendmail", "mutt", "himalaya", "slack", "dws", "twilio", "msmtp", "swaks"]);
const DEPLOY_CLI_HEADS = new Set(["vercel", "netlify", "fly", "flyctl", "firebase", "wrangler", "heroku", "railway", "serverless", "sls", "cdk", "amplify", "eb", "doctl"]);
const READ_SUBCMD = /^(list|ls|get|describe|show|view|status|info|logs?|top|explain|version|inspect|search|whoami|config\s+(view|current-context|get-contexts|get-clusters|get-users)\b|rollout\s+(status|history)\b|cluster-info|api-resources|api-versions|auth\s+(can-i|whoami)|wait\b)/;
const KUBECTL_FLAG_ARGS = /^\s*(?:(?:-n|--namespace|--context|--kubeconfig|-l|--selector)\s+\S+\s+|--?[\w-]+(?:=\S+)?\s+)*/;

function gitLeaf(rest: string, cwd: string | undefined, seg: string): Leaf | null {
  // strip `-C dir`, `-c k=v` and other global options
  const toks = shellWords(rest).words;
  let i = 0;
  while (i < toks.length && toks[i].startsWith("-")) i += /^-(C|c)$/.test(toks[i]) || /^--(git-dir|work-tree|namespace)$/.test(toks[i]) ? 2 : 1;
  const sub = toks[i];
  const args = toks.slice(i + 1).filter((t) => !t.startsWith("-"));
  const remote = args[0] ?? "origin";
  if (sub === "push") return { row: "git-push", id: `git push ${remote} ${args.slice(1).join(" ")} ${readHeadSha(cwd) ?? ""}`, tgt: `git:${remote}`, text: seg };
  if (sub === "fetch" || sub === "pull" || sub === "ls-remote" || sub === "clone") return { row: "git-read", id: `git ${sub} ${remote}`, tgt: `git:${remote}`, text: seg };
  return null;
}

function publishId(head: string, rest: string, cwd: string | undefined): string {
  const args = shellWords(rest).words.filter((t) => !t.startsWith("-"));
  const dir = path.resolve(cwd ?? ".", args.find((a) => a !== "publish" && a !== "npm" && !/\.(tgz|tar\.gz|gem|whl)$/.test(a)) ?? ".");
  if (head === "npm" || head === "pnpm" || head === "yarn") {
    try { const p = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf-8")) as { name?: string; version?: string }; if (p.name && p.version) return `npm:${p.name}@${p.version}`; } catch { /* fall through */ }
  }
  if (head === "cargo") {
    const t = readText(path.join(dir, "Cargo.toml")) ?? "";
    const n = /^\s*name\s*=\s*"([^"]+)"/m.exec(t)?.[1], v = /^\s*version\s*=\s*"([^"]+)"/m.exec(t)?.[1];
    if (n && v) return `cargo:${n}@${v}`;
  }
  return `${head} publish ${args.join(" ")}`;
}

function leafFor(seg: string, cwd: string | undefined): Leaf {
  const [head, rest] = headAndRest(seg);
  const text = seg;
  if (TEST_HEADS.some((re) => re.test(seg))) return { row: "test", id: `test ${seg}`, tgt: null, text };
  if (head === "curl") return curlLeaf(seg);
  if (head === "wget") return wgetLeaf(seg);
  if (head === "http" || head === "https" || head === "httpie" || head === "xh") return httpieLeaf(seg);
  if (head === "git") { const g = gitLeaf(rest, cwd, seg); if (g) return g; }
  if (head === "gh") {
    const read = /^\s*(status|version|auth\s+status|auth\s+token|config\s+(get|list))\b/.test(rest)
      || /^\s*(pr|issue|release|run|repo|workflow|gist|label|secret|variable|cache|ruleset|search)\s+(list|view|status|diff|checks|watch|download)\b/.test(rest)
      || /^\s*search\s+(issues|prs|repos|code|commits)\b/.test(rest)
      || (/^\s*api\b/.test(rest) && !/(^|\s)(-X\s*(?!GET\b)\S+|--method[=\s]+(?!GET\b)\S+|-f\s|-F\s|--field\b|--raw-field\b|--input\b)/.test(rest));
    return { row: read ? "gh-read" : "gh-write", id: `gh ${read ? "" : hash16(argvOf(seg))}`, tgt: "github", text };
  }
  // package-registry reads (lane A's external_read rows, kept read when A's view is derived from this key)
  if (((head === "npm" || head === "pnpm" || head === "yarn") && /^\s*(view|info|show|search|outdated)\b/.test(rest))
    || (/^pip3?$/.test(head) && /^\s*(index\s+versions|search)\b/.test(rest)) || (head === "cargo" && /^\s*search\b/.test(rest))) {
    return { row: "registry-read", id: "registry", tgt: `pkg:${head === "pnpm" || head === "yarn" ? "npm" : head.replace(/3$/, "")}`, text };
  }
  if (/^\s*publish\b/.test(rest) && (head === "npm" || head === "pnpm" || head === "cargo")) return { row: "publish", id: publishId(head, rest, cwd), tgt: `pkg:${head}`, text };
  if (head === "yarn" && /^\s*(npm\s+)?publish\b/.test(rest)) return { row: "publish", id: publishId("yarn", rest, cwd), tgt: "pkg:npm", text };
  if ((head === "twine" && /^\s*upload\b/.test(rest)) || (head === "gem" && /^\s*push\b/.test(rest))) return { row: "publish", id: `${head} ${rest.trim()}`, tgt: `pkg:${head}`, text };
  if (head === "docker" && /^\s*(login|logout)\b/.test(rest)) return { row: "local", id: `local docker ${rest.trim().split(/\s+/)[0]}`, tgt: null, text: "" }; // idempotent, local credentials (H4)
  if (head === "docker" && /^\s*push\b/.test(rest)) return { row: "image-push", id: `docker push ${rest.trim()}`, tgt: "registry", text };
  if (head === "kubectl") {
    const sub = rest.replace(KUBECTL_FLAG_ARGS, "").trim();
    // other `config` subcommands only edit the local kubeconfig: local, NO target — never a verify (review-3 MED-1)
    if (/^config\b/.test(sub) && !READ_SUBCMD.test(sub)) return { row: "local", id: `local kubectl ${argvOf(seg)}`, tgt: null, text: "" };
    // `create job` runs a new job every time (LOW d) → mutate; other create/apply/delete are declarative
    const row: EffectRow = READ_SUBCMD.test(sub) ? "kubectl-read" : /^create\s+(job|token)\b/.test(sub) ? "kubectl-mutate" : /^(apply|create|delete)\b/.test(sub) ? "kubectl-declarative" : "kubectl-mutate";
    return { row, id: `kubectl ${row === "kubectl-read" ? "" : argvOf(seg)}`, tgt: "kube", text };
  }
  if (head === "helm") {
    const sub = rest.trim();
    const row: EffectRow = /^(list|ls|status|get|history|show|search|template|lint)\b/.test(sub) ? "helm-read" : /^upgrade\b[\s\S]*--install\b|^install\b/.test(sub) ? "helm-declarative" : "helm-mutate";
    return { row, id: `helm ${row === "helm-read" ? "" : argvOf(seg)}`, tgt: "kube", text };
  }
  if (head === "terraform" || head === "pulumi" || head === "tofu") {
    const sub = rest.trim();
    // `apply -replace=…` / `up --replace` recreate a resource (LOW d) → mutate
    // `init -migrate-state / -force-copy` copies remote state (review-3 LOW) → mutate; plain init stays read
    const row: EffectRow = /^init\b/.test(sub) && /(^|\s)--?(migrate-state|force-copy)\b/.test(sub) ? "iac-mutate"
      : /^(apply|up)\b/.test(sub) && /(^|\s)--?replace([=\s]|$)/.test(sub) ? "iac-mutate" : /^(apply|up)\b/.test(sub) ? "iac-apply" : /^(init|plan|show|output|preview|validate|fmt|providers|version|graph|workspace\s+(show|list|select)|state\s+(list|show)|stack\s+(ls|select))\b/.test(sub) ? "iac-read" : "iac-mutate";
    return { row, id: `${argvOf(seg)} ${row === "iac-apply" ? readHeadSha(cwd) ?? "" : ""}`, tgt: `iac:${head}`, text };
  }
  if (head === "aws" || head === "gcloud" || head === "az" || head === "gsutil") {
    const path0 = cloudCommandPath(head, shellWords(rest).words);
    if (head === "aws" && path0[0] === "configure") return { row: "local", id: `local aws configure`, tgt: null, text: "" };
    const read = head === "aws"
      ? /^(list-|describe-|get-|head-)/.test(path0[1] ?? "") || (path0[0] === "s3" && path0[1] === "ls") || path0[1] === "wait"
      : head === "gsutil" ? /^(ls|cat|stat|du|hash|version)$/.test(path0[0] ?? "") : path0.some((t) => /^(list|describe|show|ls|get-value|get-iam-policy|info|version)$/.test(t));
    return { row: read ? "cloud-read" : "cloud-mutate", id: `${head} ${read ? "" : argvOf(seg)}`, tgt: `cloud:${head}`, text };
  }
  if (head in SQL_CLIENTS) return sqlLeaf(head, seg);
  if (head === "redis-cli") return redisLeaf(seg);
  if (head === "stripe") {
    if (/^\s*(login|logout|config|completion)\b/.test(rest)) return { row: "local", id: `local stripe ${rest.trim().split(/\s+/)[0]}`, tgt: null, text: "" };
    const read = /^\s*(get|status|version|logs|listen|open|samples\s+list)\b/.test(rest) || /^\s*[\w_-]+\s+(list|retrieve)\b/.test(rest);
    return { row: read ? "payment-read" : "payment", id: read ? "stripe" : argvOf(seg), tgt: "stripe", text };
  }
  if (head === "himalaya" && !/\b(send|write|reply|forward|delete|remove|move|copy|flag|save|create|purge|expunge)\b/.test(rest)
    && (rest.trim() === "" || /\b(list|read|search|get|show|export|download|thread)\b/.test(rest))) return { row: "messaging-read", id: "himalaya", tgt: null, text };
  if (MESSAGING_HEADS.has(head) || (head === "opencli" && /\b(post|send|publish|tweet|reply|message|comment)\b/.test(rest))) return { row: "messaging", id: `${head} ${hash16(argvOf(seg))}`, tgt: null, text };
  if ((head === "scp" || head === "rsync") && /\S+:/.test(rest)) return { row: "copy-remote", id: argvOf(seg), tgt: null, text };
  const scriptish = seg.replace(/^(?:bash|sh|zsh|source|\.)\s+/, "");
  if (DEPLOY_SCRIPT_RES.some((re) => re.test(scriptish)) || (DEPLOY_CLI_HEADS.has(head) && /(^|\s)(deploy|--prod|up|release)\b/.test(rest))) {
    return { row: "deploy", id: `deploy ${argvOf(scriptish)} ${readHeadSha(cwd) ?? ""}`, tgt: null, text };
  }
  if (NO_EFFECT_HEADS.has(head)) return { row: "local", id: "", tgt: null, text: "" };
  if (classifyBash(seg) === "external") return { row: "remote-unknown", id: `remote ${argvOf(seg)}`, tgt: null, text };
  return { row: "local", id: `local ${seg}`, tgt: null, text };
}

/**
 * Under ssh (review-3 HIGH-2, mirror of H1): lane A's read definition (`classifyBash` = read) is consulted first; this
 * table only ADDS remote diagnostics A's local read list does not hold. Extend = add a row; every row needs a mirror test.
 */
const REMOTE_READ: ReadonlyArray<RegExp> = [
  /^docker\s+(ps|logs|images|inspect|version|info|top|port|stats\s+--no-stream)\b/,
  /^docker(\s+compose|-compose)\s+(ps|logs|config|images|top|ls|version)\b/,
  /^systemctl\s+(--\S+\s+)*(status|is-active|is-enabled|is-failed|show|list-units|list-unit-files|list-timers|cat)\b/,
  /^journalctl\b(?!.*--(vacuum-\S+|rotate|flush|sync|relinquish-var|smart-relinquish-var|setup-keys))/, // review-4 MED-2: maintenance flags write
  /^(uptime|free|ps|w|who|uname|hostname|id|whoami|date|nproc|lscpu|lsblk|vmstat|iostat|nvidia-smi)(\s|$)/,
  /^top\s+(\S+\s+)*-\S*b/, // batch mode only (interactive top never ends)
  /^(ss|netstat)\s+-\S*[lt]/,
  /^(cat|tail|head|ls|grep|rg|wc|du|df|stat)(\s|$)/,
  /^git\s+(-C\s+\S+\s+)?(status|log|diff|show|rev-parse|remote\s+-v)\b/,
  /^git\s+(-C\s+\S+\s+)?branch(\s+(--list|-a|-r|-v|-vv|--all|--remotes|--show-current|--merged|--no-merged))*\s*$/, // listing only; -D/-m write
];
/** Idempotent build / install heads under ssh → context (advice), never block (review-3 HIGH-2). */
const REMOTE_BUILD: ReadonlyArray<RegExp> = [
  /^(npm|pnpm|yarn|bun)\s+(run\s+)?(build|ci|install|i)(\s|$|:)/, /^make(\s|$)/, /^cargo\s+build(\s|$)/, /^go\s+(build|mod\s+download)(\s|$)/,
  /^pip3?\s+install\s+(-r|--requirement)\b/, /^python3?\s+-m\s+pip\s+install\s+(-r|--requirement)\b/,
  /^(mvn|\.\/mvnw)\s+(-\S+\s+)*(compile|package|install|verify)\b/, /^(gradle|\.\/gradlew)\s+(\S+\s+)*build\b/, /^tsc(\s|$)/,
];

/**
 * Does a shell line write a FILE through an unquoted output redirection (`>`, `>>`, `&>`, `>|`)? A redirect to
 * /dev/null or an fd dup (`2>&1`) is not a write (review-4 MED-2: `ssh vm 'echo x >> ~/.bashrc'` is an effect).
 */
function writesThroughRedirect(cmd: string): boolean {
  const w = shellWords(cmd);
  for (let i = 0; i < w.words.length; i++) {
    if (w.quoted[i]) continue;
    const m = /^(\d*|&)?(>>|&>>|&>|>\||>)(.*)$/.exec(w.words[i]);
    if (!m) continue;
    const target = m[3] !== "" ? m[3] : (w.words[i + 1] ?? "");
    if (!target || target.startsWith("&") || /^\/dev\/(null|stdout|stderr)$/.test(target)) continue;
    return true;
  }
  return false;
}

const SSH_OPTS_WITH_ARG = new Set(["-p", "-i", "-l", "-o", "-F", "-J", "-L", "-R", "-D", "-W", "-b", "-c", "-E", "-m", "-O", "-Q", "-S", "-w"]);
function sshHost(rest: string): string {
  const toks = rest.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < toks.length && toks[i].startsWith("-")) i += SSH_OPTS_WITH_ARG.has(toks[i]) ? 2 : 1;
  return toks[i] ?? "";
}

/**
 * Leaves of a Bash command. WHICH wrappers are unwrapped is lane A's `commandsDeep` (no second unwrapper): a segment
 * is a wrapper when `commandsDeep` expanded its inner commands, otherwise it is a leaf. Leaves under `ssh host '…'`
 * carry the host into their key and have no local cwd (the remote HEAD is unknown).
 */
/**
 * Heads whose inner command IS the effect (the head only runs it). Every other head whose `-c '…'` lane A also
 * unwraps for its strictest-class view (`psql -c 'select 1'`, `python -c '…'`) is itself the effect: its payload
 * is SQL / code, not a shell command, so it stays one leaf and its "inner commands" are not leaves.
 */
const WRAPPER_HEADS = new Set(["bash", "sh", "zsh", "dash", "ksh", "ssh", "xargs", "timeout", "nice", "find", "exec", "nohup", "stdbuf"]);

function bashLeaves(cmd: string, cwd: string | undefined): Leaf[] {
  const all = commandsDeep(cmd);
  const present = new Set(all);
  const expanded = (seg: string): string[] => {
    if (!WRAPPER_HEADS.has(headAndRest(seg)[0])) return [];
    const kids = innerCommands(seg).flatMap((c) => segments(c));
    return kids.length > 0 && kids.every((k) => present.has(k)) ? innerCommands(seg) : [];
  };
  // payloads of non-wrapper heads (SQL after psql -c …) are not leaves
  const payload = new Set<string>();
  for (const seg of all) if (!WRAPPER_HEADS.has(headAndRest(seg)[0])) for (const c of innerCommands(seg)) for (const x of commandsDeep(c)) payload.add(x);
  const hostOf = new Map<string, string>();
  const out: Leaf[] = [];
  for (const seg of all) {
    const [head, rest] = headAndRest(seg);
    if (head !== "ssh") continue;
    const host = sshHost(rest);
    for (const inner of expanded(seg)) {
      for (const leaf of commandsDeep(inner)) if (!hostOf.has(leaf)) hostOf.set(leaf, host);
      // review-4 MED-2: an output redirection to a real file on the remote is an effect, whatever the head reads
      if (writesThroughRedirect(inner)) out.push({ row: "remote-unknown", id: `@${host} redirect ${argvKey(shellWords(inner).words)}`, tgt: `ssh:${host}`, text: inner });
    }
  }
  for (const seg of all) {
    if (expanded(seg).length > 0) continue; // a wrapper: its inner commands are leaves of their own
    if (payload.has(seg)) continue;
    const [head, rest] = headAndRest(seg);
    if (head === "ssh") { const h = sshHost(rest); out.push({ row: "remote-unknown", id: `ssh ${h}`, tgt: `ssh:${h}`, text: seg }); continue; }
    const host = hostOf.get(seg) ?? "";
    const leaf = leafFor(seg, host ? undefined : cwd);
    if (host && leaf.row === "local" && leaf.id && classifyBash(seg) !== "read" && !REMOTE_READ.some((re) => re.test(seg))) {
      if (REMOTE_BUILD.some((re) => re.test(seg))) { out.push({ row: "remote-build", id: `@${host} build ${argvOf(seg)}`, tgt: `ssh:${host}`, text: seg }); continue; }
      // review-2 H1: under ssh an unknown command runs ON the remote → remote-unknown (block), keyed on its argv
      out.push({ row: "remote-unknown", id: `@${host} remote ${argvOf(seg)}`, tgt: `ssh:${host}`, text: seg });
      continue;
    }
    out.push(host ? { ...leaf, id: leaf.id ? `@${host} ${leaf.id}` : "", tgt: leaf.tgt ? `@${host} ${leaf.tgt}` : null } : leaf);
  }
  return out;
}

/**
 * G-D27: a line OUTSIDE lane A's grammar G0 (`analyzeBash().unsure`) cannot be split reliably, so its effect is
 * unknown: block row `unsure`, keyed on the normalized line text (+ the reason). Exception: when every naive leaf is
 * a read (lane A's read class is not usable on fragments, so the local/remote read tables, no-effect heads, `[`/
 * `test` and test commands decide) → none. Mirror tests cover both directions.
 */
const UNSURE_OK_HEADS = new Set(["[", "[[", "test", "false", ...NO_EFFECT_HEADS]);
function unsureKey(cmd: string, reason: string, key: Buffer | undefined): EffectKey {
  const line = cmd.trim().replace(/\s+/g, " ");
  const needle = line.slice(0, NEEDLE_MAX);
  const leaves = naiveSegments(cmd).map((l) => l.replace(/^[\s({!]+/, "").trim()).filter(Boolean);
  const readOnly = leaves.length > 0 && leaves.every((l) => UNSURE_OK_HEADS.has(headAndRest(l)[0])
    || REMOTE_READ.some((re) => re.test(l)) || TEST_HEADS.some((re) => re.test(l)));
  if (readOnly) return { ek: `local:${hash16(`unsure-read ${line}`, key)}`, row: "local", g2: "none", target: null, needle };
  return { ek: `unsure:${hash16(`unsure ${reason} ${line}`, key)}`, row: "unsure", g2: "block", target: null, needle };
}

function pick(leaves: Leaf[], key: Buffer | undefined): EffectKey {
  // identical leaves count once: lane A's commandsDeep (round 3d) lists the inner command of `bash -c '…'` twice
  const seen = new Set<string>();
  const real = leaves.filter((l) => l.id && !seen.has(`${l.row}|${l.id}`) && (seen.add(`${l.row}|${l.id}`), true));
  if (real.length === 0) return { ek: `local:${hash16("", key)}`, row: "local", g2: "none", target: null, needle: "" };
  const top = Math.max(...real.map((l) => RANK[strengthOf(l.row)]));
  const chosen = real.filter((l) => RANK[strengthOf(l.row)] === top);
  const row = chosen[0].row;
  const tgts = [...new Set(chosen.map((l) => l.tgt).filter((t): t is string => Boolean(t)))].sort();
  return {
    ek: `${row}:${hash16(chosen.map((l) => `${l.row}|${l.id}`).sort().join("\n"), key)}`,
    row, g2: strengthOf(row),
    target: tgts.length ? hash16(tgts.join("\n"), key) : null,
    needle: (chosen.find((l) => l.text)?.text ?? "").slice(0, NEEDLE_MAX),
  };
}

// ── MCP ─────────────────────────────────────────────────────────────────────
/** Read-like name tokens: the tool fetches or searches, a repeat cannot double a remote effect (ADV P3). */
const MCP_READLIKE_TOKENS = new Set(["search", "fetch", "scrape", "crawl", "extract", "map", "research", "lookup", "query", "browse", "read", "get", "list"]);
/** Write verbs that only RUN what the input says: the input may decide read vs write for them (review-4 HIGH). */
const GENERIC_EXECUTORS: ReadonlySet<string> = new Set(["execute", "exec", "run", "query"]);
/** Input keys that may carry SQL for an MCP tool (input-aware rows). */
const MCP_SQL_KEYS = ["sql", "statement", "sql_query"];
/** Generic keys that carry SQL only for a SQL-named tool or server (review-4 LOW: search text is not SQL). */
const MCP_SQL_IF_NAMED_KEYS = ["query", "command"];
const SQL_NAME_RE = /sql|(^|[-_])(db|postgres|postgresql|mysql|mariadb|bigquery|clickhouse|sqlite|snowflake|duckdb|redshift|athena|motherduck|turso|neon|cockroach|cockroachdb|timescale|timescaledb|trino|databricks)([-_]|$)/i;

/** Input keys that carry a request URL / a request payload (HTTP-client tools, review-5 LOW-1). */
const HTTP_URL_KEYS = ["url", "uri", "endpoint", "href"];
const HTTP_PAYLOAD_KEYS = ["body", "data", "json", "form", "payload", "files", "content"];
/** A plain read request: a URL, method absent / GET / HEAD, and no payload of any kind. */
function httpReadInput(input: unknown): boolean {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  if (!HTTP_URL_KEYS.some((k) => typeof i[k] === "string" && (i[k] as string).trim() !== "")) return false;
  const m = i["method"];
  if (m !== undefined && m !== null && !(typeof m === "string" && /^(get|head)$/i.test(m.trim()))) return false;
  return !HTTP_PAYLOAD_KEYS.some((k) => i[k] !== undefined && i[k] !== null && i[k] !== "");
}
/** SQL by SHAPE, not by a leading verb: "delete old posts" in a search query is not SQL; "delete from t" is. */
const SQL_SHAPE = /^\s*(select\b|with\b[\s\S]*\bselect\b|insert\s+into\b|update\s+\S+\s+set\b|delete\s+from\b|merge\s+into\b|upsert\b|truncate\b|(create|alter|drop)\s+(table|index|view|schema|database|function|trigger|sequence|extension|role|user|materialized)\b|grant\b|revoke\b|call\s+\w|copy\s+\w|explain\b|show\b|describe\b|do\s+\$)/i;
/**
 * Input-aware MCP row (post lane-A item): SQL-shaped input decides read vs write through the same SELECT purity test
 * as the CLI clients; a non-GET `method` or a `body` makes it a write. null = the input says nothing.
 */
function mcpInputRow(input: unknown, sqlNamed = false): EffectRow | null {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const method = typeof i["method"] === "string" ? (i["method"] as string).toUpperCase() : null;
  if ((method && method !== "GET" && method !== "HEAD") || (i["body"] !== undefined && i["body"] !== null && i["body"] !== "")) return "mcp-write";
  const keys = sqlNamed ? [...MCP_SQL_KEYS, ...MCP_SQL_IF_NAMED_KEYS] : MCP_SQL_KEYS;
  const sql = keys.map((k) => i[k]).find((v): v is string => typeof v === "string" && SQL_SHAPE.test(v));
  if (sql === undefined) return null;
  const stmts = sql.split(";").map((x) => x.trim()).filter(Boolean);
  return stmts.length > 0 && stmts.every(sqlStatementIsRead) ? "mcp-read" : "mcp-write";
}

function mcpKey(tool: string, input: unknown, key: Buffer | undefined): EffectKey {
  const m = /^mcp__(.+?)__(.+)$/.exec(tool);
  const server = m?.[1] ?? tool, name = m?.[2] ?? "";
  const tokens = name.toLowerCase().split(/[-_]+/).filter(Boolean);
  let row: EffectRow;
  // lane A's lifecycle allowlist directly — NOT classifyAction, which derives MCP externalRead from this function
  if (isLifecycleTool(tool)) row = "mcp-lifecycle";
  else if (tokens.some((t) => MCP_WRITE_VERBS.includes(t))) row = "mcp-write";
  else if (isMcpReadOnly(tool)) row = "mcp-read";
  else if (tokens.some((t) => MCP_READLIKE_TOKENS.has(t))) row = "mcp-readlike";
  else row = "mcp-unknown";
  if (row !== "mcp-lifecycle") {
    // review-4 HIGH: the input may always ESCALATE to write, but DOWNGRADE to read only when every write token of the
    // name is a generic executor (`execute_sql` + SELECT → read; `create_report` / `schedule_query` + SELECT → write)
    const inputRow = mcpInputRow(input, SQL_NAME_RE.test(`${server}__${name}`));
    const downgradable = tokens.filter((t) => MCP_WRITE_VERBS.includes(t)).every((t) => GENERIC_EXECUTORS.has(t));
    // review-5 LOW-1: an HTTP client's plain GET / HEAD (url, no payload) is a read — and so a verify of its server
    const httpRead = inputRow === null && isHttpClientTool(tool) && httpReadInput(input);
    if (inputRow === "mcp-write") row = "mcp-write";
    else if ((inputRow === "mcp-read" || httpRead) && downgradable) row = "mcp-read";
  }
  return { ek: `${row}:${hash16(`mcp ${server} ${name} ${inputSha(input, tool)}`, key)}`, row, g2: strengthOf(row), target: hash16(`mcp:${server}`, key), needle: "" };
}

/** The effect key of one tool call. Never throws (any internal error → a block row keyed on the raw input). */
export function effectKey(tool: string, input: unknown, opts: EffectKeyOptions = {}): EffectKey {
  const r = effectKeyInner(tool, input, { cwd: opts.cwd, key: opts.key ?? undefined });
  return opts.key === null ? { ...r, ek: `${r.row}${NO_KEY_SUFFIX}`, target: null } : r;
}

function effectKeyInner(tool: string, input: unknown, opts: { cwd?: string; key?: Buffer }): EffectKey {
  const key = opts.key;
  try {
    const t = typeof tool === "string" ? tool : "";
    const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
    if (t === "Bash" || t === "PowerShell") {
      const cmd = typeof i["command"] === "string" ? (i["command"] as string) : "";
      const v = analyzeBash(cmd);
      if (v.unsure) return unsureKey(cmd, v.unsure, key); // G-D27
      return pick(bashLeaves(cmd, opts.cwd), key);
    }
    if (t.startsWith("mcp__")) return mcpKey(t, input, key);
    if (t === "WebFetch") {
      const u = typeof i["url"] === "string" ? parseUrl(i["url"] as string) : null;
      const method = typeof i["method"] === "string" ? (i["method"] as string).toUpperCase() : "GET";
      const row: EffectRow = method === "GET" || method === "HEAD" ? "webfetch-read" : "webfetch-write";
      return { ek: `${row}:${hash16(`webfetch ${method} ${u ? `${u.origin}${u.pathname}?${sortedQuery(u)}` : String(i["url"])}`, key)}`, row, g2: strengthOf(row), target: u ? hash16(`url:${u.origin}`, key) : null, needle: "" };
    }
    const row: EffectRow = /^(Write|Edit|MultiEdit|NotebookEdit)$/.test(t) ? "file-write" : /^(Task|Agent)$/.test(t) ? "subagent"
      : toolClassOf(t) === "unknown" ? "tool-unknown" : "tool-other";
    return { ek: `${row}:${hash16(`${t} ${inputSha(input, t)}`, key)}`, row, g2: strengthOf(row), target: null, needle: "" };
  } catch {
    return { ek: `curl-unparsed:${hash16(`${tool} ${inputSha(input, tool)}`, key)}`, row: "curl-unparsed", g2: "block", target: null, needle: "" };
  }
}

// ── record side: meta.effects (items 4, 9, 11) ──────────────────────────────
export const EFFECTS_CAP = 200;
/**
 * Merge new effect entries (review-2 MED): ONE entry per ek — a success is never replaced by a later unknown
 * outcome (it stays the prior; a running job's bg id is carried over), otherwise the newer entry wins. Past the cap,
 * context-row and unknown entries are evicted before block entries, oldest first, so 200 searches cannot push out
 * an early deploy.
 */
export function mergeEffects(cur: ReadonlyArray<EffectEntry>, add: ReadonlyArray<EffectEntry>, cap: number = EFFECTS_CAP): EffectEntry[] {
  const byEk = new Map<string, EffectEntry>(); // insertion order = recency
  for (const e of [...cur, ...add]) {
    const x = byEk.get(e.ek);
    byEk.delete(e.ek);
    // the kept entry carries the LATEST ts of the ek (review-3 LOW: a recent unknown attempt keeps the window open)
    const ts = x && x.ts > e.ts ? x.ts : e.ts;
    if (x && !x.u && e.u) byEk.set(e.ek, { ...x, ts, ...(e.bg ? { bg: e.bg } : {}) });
    else byEk.set(e.ek, { ...e, ts, ...(!e.bg && x?.bg ? { bg: x.bg } : {}) });
  }
  const list = [...byEk.values()];
  let excess = list.length - cap;
  if (excess <= 0) return list;
  const weak = (e: EffectEntry): boolean => e.u === 1 || strengthOf(e.row) !== "block";
  const drop = new Set<number>();
  for (const pass of [true, false]) {
    for (let i = 0; i < list.length && excess > 0; i++) if (!drop.has(i) && weak(list[i]) === pass) { drop.add(i); excess--; }
  }
  return list.filter((_, i) => !drop.has(i));
}

/** Row of an `ek` (`<row>:<hash>`). */
export const rowOfEk = (ek: string): string => ek.slice(0, Math.max(0, ek.lastIndexOf(":")));
const OK_STATUS = /^(completed|complete|ok|success|succeeded|done)$/i;

/**
 * A `result` counts as a SUCCESS only when nothing says otherwise: not `is_error`, exit code 0 or absent, and any
 * `status` field present must be completed/ok (a `status:"denied"` / `"cancelled"` response is never a prior).
 */
export function isEffectSuccess(r: { ev?: string; out?: string }): boolean {
  if (r.ev !== "result") return false;
  const out = typeof r.out === "string" ? r.out : "";
  if (/^is_error\b/.test(out) || /"is_?[eE]rror"\s*:\s*true/.test(out)) return false;
  const m = /(^|\s)exit=(-?\d+)/.exec(out);
  if (m && m[2] !== "0") return false;
  const st = /"status"\s*:\s*"([^"]*)"/.exec(out) ?? /(^|\s)status=(\S+)/.exec(out);
  const status = st ? st[st.length - 1] : null;
  return status === null || OK_STATUS.test(status);
}

/** P6 (修订 #26): curl exit codes after which the request may have reached the remote — outcome UNKNOWN. */
const CURL_UNKNOWN_EXIT = new Set([18, 28, 52, 55, 56, 92]);
const UNKNOWN_TEXT = /\b(signal|SIG[A-Z]+|interrupted|killed|connection reset|reset by peer|broken pipe|ECONNRESET|EPIPE)\b/i;
/** "unknown" = the effect may have happened (G3 context for anyone repeating it); "none" = it did not. */
export function failOutcome(r: { err?: string; is_interrupt?: boolean }, row: string): "unknown" | "none" {
  if (r.is_interrupt === true) return "unknown";
  const err = typeof r.err === "string" ? r.err : "";
  const code = Number(/exit code[:= ]+(\d+)/i.exec(err)?.[1] ?? /(^|\s)exit=(\d+)/.exec(err)?.[2] ?? NaN);
  if (Number.isFinite(code) && code > 128) return "unknown"; // killed by a signal (128 + n)
  if (/^(curl|http|wget|webfetch)/.test(row) && CURL_UNKNOWN_EXIT.has(code)) return "unknown";
  return UNKNOWN_TEXT.test(err) ? "unknown" : "none"; // 6/7/35/60 (never sent), 22 (HTTP error), others → none
}

/**
 * After a hook event's records are written: append effect entries to the sid's meta (rare — only external
 * writes) and note resume / compaction boundaries. One meta update at most. Never throws.
 */
export function noteEffects(sid: string, recs: ReadonlyArray<ActionRecordInput>, now: number = Date.now()): void {
  try {
    const ts = new Date(now).toISOString();
    const entries: EffectEntry[] = [];
    const closers: Array<{ id: string; ok: boolean }> = []; // bg ids whose job ended (review-2 H5)
    let resumed = false, compacted = false;
    for (const r of recs) {
      if (r.ev === "session_start" && r.reason === "resume") resumed = true;
      if (r.ev === "compact") compacted = true;
      const cb = r.x && typeof r.x["closes_bg"] === "string" ? (r.x["closes_bg"] as string) : null;
      // only a COMPLETED task-notification is a success; a TaskStop/KillShell or a failed/killed notification
      // leaves the outcome unknown (SPEC P6; review-3 LOW)
      if (cb && r.ev === "result") closers.push({ id: cb, ok: r.tool === "task-notification" && /^completed\b/i.test(r.out ?? "") });
      if (r.ev === "bg_open" && r.ek && !isNoKeyEk(r.ek)) {
        const row = rowOfEk(r.ek), s = strengthOf(row);
        if (s === "block" || s === "context") entries.push({ ek: r.ek, ts, row, u: 1, ...(r.bg?.bg_id ? { bg: r.bg.bg_id } : {}) });
        continue;
      }
      if (!r.ek || isNoKeyEk(r.ek) || (r.ev !== "result" && r.ev !== "fail")) continue;
      // seam review 1 LOW 7: a tool outside the PreToolUse matcher never gets an intent or a guard run, so an effect
      // recorded for it (e.g. a read-named MCP tool whose input escalated it to mcp-write) could never be matched
      if (typeof r.tool === "string" && !isSideEffectTool(r.tool)) continue;
      const row = rowOfEk(r.ek);
      const s = strengthOf(row);
      if (s !== "block" && s !== "context") continue;
      if (r.ev === "result" && isEffectSuccess(r)) entries.push({ ek: r.ek, ts, row });
      else if (r.ev === "fail" && failOutcome(r, row) === "unknown") entries.push({ ek: r.ek, ts, row, u: 1 });
    }
    if (entries.length === 0 && closers.length === 0 && !resumed && !compacted) return;
    updateActionMeta(sid, (cur) => {
      if (!cur) return null;
      const done: EffectEntry[] = [];
      for (const c of closers) {
        const e = (cur.effects ?? []).find((x) => x.bg === c.id);
        if (e) done.push(c.ok ? { ek: e.ek, ts, row: e.row } : { ek: e.ek, ts, row: e.row, u: 1 });
      }
      const add = [...entries, ...done];
      return {
      ...cur,
      ...(add.length ? { effects: mergeEffects(cur.effects ?? [], add) } : {}),
      ...(resumed ? { resumed_at: ts } : {}),
      ...(compacted ? { compacted_at: ts } : {}),
      };
    });
  } catch (err) {
    recordHookFailure("effect-meta", err);
  }
}
