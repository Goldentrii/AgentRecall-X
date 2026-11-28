/**
 * activity.ts — which agents actually used a user's memory, and when.
 *
 * One small file per user: <dataDir>/_server/activity/<uid>.json. It lives
 * outside tenants/<uid>/, so it does not count toward the storage quota and is
 * not part of "Download my memory". Entries are keyed by credential
 * ("grant:<id>" for OAuth, "token:<id>" for an operator token), not by
 * anything the client says, so a client cannot forge or merge rows; the
 * self-reported client name is display text only.
 *
 * Stored per agent: client name, first/last seen, when it last made a tool call
 * (last_call: initialize and tools/list do not move it), last tool NAME, count of
 * tool calls, and its derived session windows (below). No request content, IPs
 * or tokens are stored; of a tool call's arguments, only the project slug (as the
 * session-window key, and as `last_project`: the slug this credential last named
 * explicitly, one evidence step of hosted project routing in core).
 *
 * Derived sessions (v3.6): the hosted server is stateless, so each request used to
 * get a random session id. Now a request with a tool call gets a session id derived
 * per (uid, credential, project) and idle window: calls within SESSION_IDLE_MS of
 * the window's last call share it (sessionFor). Stored per window: only the project
 * slug (as the key), the window's start and last ISO times, and the derived sid
 * (first 32 hex of a sha256 over uid, credential, project and start). At most 6
 * projects and 2 windows each per credential. An agent may pass a window's sid back
 * as session_end's session_ref; it is honoured only when it names a stored window of
 * the SAME uid + credential + project younger than SESSION_REF_MAX_AGE_MS, and
 * otherwise ignored silently.
 *
 * Writes are write-behind: recorded in memory, flushed at most once per
 * flushMs (default 60 s) and on shutdown. A failed write never fails a request
 * (logged once; the entries stay dirty and are retried).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { CREDENTIAL_ID_RE } from "agent-recall-core";
import { UID_RE } from "./tokens.js";
import { PROJECT_RE } from "./tenant-paths.js";
import { writeJsonAtomic } from "./jsonfile.js";

export const CLIENT_NAME_MAX = 60;
const MAX_ENTRIES_PER_UID = 50;
const MAX_UIDS_IN_MEMORY = 10_000;
const DEFAULT_FLUSH_MS = 60_000;
/** A derived session ends after this long without a tool call on it (the next call opens a new window). */
export const SESSION_IDLE_MS = 30 * 60_000;
/** A session_ref passed back by an agent is honoured only for a window started less than this long ago. */
export const SESSION_REF_MAX_AGE_MS = 24 * 3600_000;
/** Per credential: projects with stored windows, and windows kept per project (oldest by `last` evicted). */
export const SESSION_PROJECTS_MAX = 6;
export const SESSION_WINDOWS_MAX = 2;
const SID_RE = /^[a-f0-9]{32}$/;
/** The hosted tool names (tier B, with and without --full). Anything else is not recorded. */
export const TOOL_NAMES: ReadonlySet<string> = new Set(["session_start", "session_end", "remember", "recall", "check", "check_action"]);

/** One derived session window. `sid` is derived, never client-chosen. */
export interface SessionWindow { sid: string; start: string; last: string }

export interface ActivityEntry {
  client: string;
  first_seen: string;
  last_seen: string;
  /** ISO time of the last tools/call; absent until one is made (and on entries saved before this field). */
  last_call?: string;
  last_tool?: string;
  calls: number;
  /** Derived session windows by project slug (see the file header). Absent until a tool call. */
  sessions?: Record<string, SessionWindow[]>;
  /**
   * v3.6 Wave 3: the project slug this credential last named EXPLICITLY in a tool call ("auto"/absent never moves it).
   * Fed back to core as TenantContext.lastProject, one evidence step of project routing; core uses it only when that
   * project exists in the same tenant. Absent until such a call.
   */
  last_project?: string;
}

export interface ActivityObservation {
  client?: string;
  tool?: string;
  toolCalls: number;
  /** Project slug of the first known tool call (trimmed, lowercased, PROJECT_RE; "auto" and anything else → undefined). */
  project?: string;
  /** session_end's session_ref of the first known tool call, when it has the derived-sid shape. A claim only: see sessionFor. */
  sessionRef?: string;
}

/** Zero-width, bidi, line/paragraph separator, BOM and ALM code points (built from numbers so no invisible characters live in this file). */
const INVISIBLE = new RegExp("[" + [[0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x2069], [0xfeff, 0xfeff], [0x061c, 0x061c]]
  .map(([a, b]) => String.fromCharCode(a) + "-" + String.fromCharCode(b)).join("") + "]", "g");

/** Control, bidi and zero-width characters out; whitespace collapsed; capped. */
export function sanitizeClientName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw
    .replace(INVISIBLE, "")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const capped = Array.from(s).slice(0, CLIENT_NAME_MAX).join("").trim();
  return capped === "" ? null : capped;
}

/** A tool call's project argument as a slug, or undefined ("auto", absent, or not a valid slug → the default project). */
function projectOf(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length > 200) return undefined;
  const p = raw.trim().toLowerCase();
  return p !== "auto" && PROJECT_RE.test(p) ? p : undefined;
}

/** What one parsed JSON-RPC body tells us: the client's name (initialize) and tool calls. */
export function observe(body: unknown): ActivityObservation {
  const out: ActivityObservation = { toolCalls: 0 };
  let first = true;
  for (const m of Array.isArray(body) ? body.slice(0, 100) : [body]) {
    if (m === null || typeof m !== "object") continue;
    const { method, params } = m as { method?: unknown; params?: unknown };
    const p = (params !== null && typeof params === "object" ? params : {}) as Record<string, unknown>;
    if (method === "initialize") {
      const info = p.clientInfo;
      const name = info !== null && typeof info === "object" ? sanitizeClientName((info as Record<string, unknown>).name) : null;
      if (name !== null) out.client = name;
    } else if (method === "tools/call") {
      out.toolCalls++;
      if (typeof p.name === "string" && TOOL_NAMES.has(p.name)) {
        out.tool = p.name;
        if (first) {
          // The session is decided by the first known tool call of the request.
          first = false;
          const args = (p.arguments !== null && typeof p.arguments === "object" ? p.arguments : {}) as Record<string, unknown>;
          out.project = projectOf(args.project);
          if (p.name === "session_end" && typeof args.session_ref === "string" && SID_RE.test(args.session_ref)) out.sessionRef = args.session_ref;
        }
      }
    }
  }
  return out;
}

const isIso = (v: unknown): v is string => typeof v === "string" && v.length <= 40 && Number.isFinite(Date.parse(v));
const byLast = (a: SessionWindow, b: SessionWindow): number => Date.parse(a.last) - Date.parse(b.last);
const newestLast = (ws: SessionWindow[]): number => Math.max(...ws.map((w) => Date.parse(w.last)));

/** Enforce the caps: windows per project (oldest by `last` out), then projects (the one whose newest window is oldest out). */
function capSessions(sessions: Record<string, SessionWindow[]>): void {
  for (const [p, ws] of Object.entries(sessions)) {
    ws.sort(byLast);
    if (ws.length > SESSION_WINDOWS_MAX) ws.splice(0, ws.length - SESSION_WINDOWS_MAX);
    if (ws.length === 0) delete sessions[p];
  }
  const projects = Object.keys(sessions);
  if (projects.length > SESSION_PROJECTS_MAX) {
    projects.sort((a, b) => newestLast(sessions[a]) - newestLast(sessions[b]));
    for (const p of projects.slice(0, projects.length - SESSION_PROJECTS_MAX)) delete sessions[p];
  }
}

/** Persisted session windows, keeping only well-formed ones (anything else is dropped, never trusted). */
function parseSessions(raw: unknown): Record<string, SessionWindow[]> | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, SessionWindow[]> = {};
  for (const [p, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!PROJECT_RE.test(p) || !Array.isArray(list)) continue;
    const ws: SessionWindow[] = [];
    for (const w of list.slice(0, 20)) {
      const x = w as Partial<SessionWindow> | null;
      if (x === null || typeof x !== "object" || typeof x.sid !== "string" || !SID_RE.test(x.sid) || !isIso(x.start) || !isIso(x.last)) continue;
      ws.push({ sid: x.sid, start: x.start, last: x.last });
    }
    if (ws.length > 0) out[p] = ws;
  }
  capSessions(out);
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The derived session id of a new window: first 32 hex of sha256 over the version tag, uid, credential, project and start, NUL-joined. */
export function deriveSid(uid: string, key: string, project: string, startIso: string): string {
  return createHash("sha256").update(["ar-sid-v1", uid, key, project, startIso].join("\0")).digest("hex").slice(0, 32);
}

function parseEntries(raw: unknown): Record<string, ActivityEntry> {
  const out: Record<string, ActivityEntry> = {};
  const src = (raw as { entries?: unknown } | null)?.entries;
  if (src === null || typeof src !== "object") return out;
  for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
    const e = v as Partial<ActivityEntry> | null;
    if (!CREDENTIAL_ID_RE.test(k) || !e || typeof e.first_seen !== "string" || typeof e.last_seen !== "string") continue;
    out[k] = {
      client: sanitizeClientName(e.client) ?? "Unknown client",
      first_seen: e.first_seen,
      last_seen: e.last_seen,
      last_call: typeof e.last_call === "string" ? e.last_call : undefined,
      last_tool: typeof e.last_tool === "string" && TOOL_NAMES.has(e.last_tool) ? e.last_tool : undefined,
      calls: Number.isSafeInteger(e.calls) && (e.calls as number) >= 0 ? (e.calls as number) : 0,
      sessions: parseSessions(e.sessions),
      last_project: typeof e.last_project === "string" && PROJECT_RE.test(e.last_project) ? e.last_project : undefined,
    };
  }
  return out;
}

export interface ActivityOptions {
  now?: () => number;
  log?: (line: string) => void;
  flushMs?: number;
  /** Test seam: replaces the atomic file write. */
  write?: (file: string, data: unknown) => void;
  /** Called on every failed write (the server raises a rate-limited alert). Must not throw. */
  onWriteError?: (err: unknown) => void;
}

/** onDisk: the file exists (loaded from it, or written by us); if it vanishes the operator deleted it on purpose. */
interface Slot { entries: Record<string, ActivityEntry>; dirty: boolean; onDisk: boolean }

const MAX_FILE_BYTES = 256 * 1024; // 50 entries are ~10 KB; anything bigger is not ours
const FLUSH_BATCH = 200; // uids written per timer tick
const MAX_BACKOFF_MS = 15 * 60_000;

export class ActivityStore {
  private readonly slots = new Map<string, Slot>();
  private timer: NodeJS.Timeout | null = null;
  private warned = false;
  private failures = 0;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly flushMs: number;
  private readonly write: (file: string, data: unknown) => void;
  private readonly onWriteError: (err: unknown) => void;

  constructor(private readonly dataDir: string, opts: ActivityOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
    this.flushMs = opts.flushMs ?? DEFAULT_FLUSH_MS;
    this.write = opts.write ?? writeJsonAtomic;
    this.onWriteError = opts.onWriteError ?? (() => {});
  }

  /** Where a user's activity lives. Outside the tenant directory on purpose. */
  fileFor(uid: string): string {
    if (!UID_RE.test(uid)) throw new Error("invalid uid");
    return path.join(this.dataDir, "_server", "activity", `${uid}.json`);
  }

  /** The user's slot, loaded once (one small read, size-capped). null = the file could not be read for a reason other than "absent/corrupt": do not touch it this round. */
  private slot(uid: string): Slot | null {
    let s = this.slots.get(uid);
    if (s) return s;
    if (this.slots.size >= MAX_UIDS_IN_MEMORY) {
      this.flush(true);
      for (const [k, v] of this.slots) if (!v.dirty) this.slots.delete(k);
      if (this.slots.size >= MAX_UIDS_IN_MEMORY) {
        const oldest = this.slots.keys().next().value; // Map keeps insertion order: the longest-resident slot
        if (oldest !== undefined) this.slots.delete(oldest);
      }
    }
    let entries: Record<string, ActivityEntry> = {};
    let onDisk = false;
    const file = this.fileFor(uid);
    try {
      if (fs.statSync(file).size > MAX_FILE_BYTES) throw new SyntaxError("activity file too large");
      entries = parseEntries(JSON.parse(fs.readFileSync(file, "utf-8")));
      onDisk = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== undefined && code !== "ENOENT") { this.complain(err); return null; } // EACCES, EIO, ...: leave the file alone
      // ENOENT: none yet. Parse failure (no code): corrupt, start over.
    }
    s = { entries, dirty: false, onDisk };
    this.slots.set(uid, s);
    return s;
  }

  private schedule(): void {
    if (this.timer !== null) return;
    const wait = Math.min(MAX_BACKOFF_MS, this.flushMs * 2 ** Math.min(this.failures, 10)); // back off while writes fail
    this.timer = setTimeout(() => { this.timer = null; this.flush(false); }, wait);
    this.timer.unref();
  }

  /** Record one authenticated request. Memory only; never throws. True when this credential was never seen before (a newly connected agent). */
  record(uid: string, key: string, obs: ActivityObservation): boolean {
    try {
      if (!UID_RE.test(uid) || !CREDENTIAL_ID_RE.test(key)) return false;
      const s = this.slot(uid);
      if (s === null) return false;
      const at = new Date(this.now()).toISOString();
      const prev = s.entries[key];
      s.entries[key] = {
        client: obs.client ?? prev?.client ?? "Unknown client",
        first_seen: prev?.first_seen ?? at,
        last_seen: at,
        last_call: obs.toolCalls > 0 ? at : prev?.last_call,
        last_tool: obs.tool ?? prev?.last_tool,
        calls: (prev?.calls ?? 0) + obs.toolCalls,
        sessions: prev?.sessions,
        last_project: obs.project ?? prev?.last_project,
      };
      const keys = Object.keys(s.entries);
      if (keys.length > MAX_ENTRIES_PER_UID) {
        keys.sort((a, b) => s.entries[a].last_seen.localeCompare(s.entries[b].last_seen));
        for (const k of keys.slice(0, keys.length - MAX_ENTRIES_PER_UID)) delete s.entries[k];
      }
      s.dirty = true;
      this.schedule();
      return prev === undefined;
    } catch (err) {
      this.complain(err);
      return false;
    }
  }

  /**
   * The derived session id for a tool call of credential `key` of user `uid` in `project` (see the file header).
   *  1. `ref` names a stored window of this uid + credential + project started less than SESSION_REF_MAX_AGE_MS
   *     ago → that window (its `last` is bumped);
   *  2. else the newest window whose last call is at most SESSION_IDLE_MS ago → that window;
   *  3. else a new window starting now, with a derived sid.
   * Any other `ref` is ignored silently. Call record() first (the credential's entry must exist).
   * Memory only (marks the slot dirty); null when nothing can be stored. Never throws.
   */
  sessionFor(uid: string, key: string, project: string, ref?: string): string | null {
    try {
      // typeof first: RegExp.test(undefined) tests the string "undefined", which is a valid slug.
      if (typeof uid !== "string" || typeof key !== "string" || typeof project !== "string") return null;
      if (!UID_RE.test(uid) || !CREDENTIAL_ID_RE.test(key) || !PROJECT_RE.test(project)) return null;
      const s = this.slot(uid);
      const entry = s?.entries[key];
      if (!s || !entry) return null;
      const nowMs = this.now();
      const at = new Date(nowMs).toISOString();
      const sessions: Record<string, SessionWindow[]> = entry.sessions ?? {};
      const ws: SessionWindow[] = Object.hasOwn(sessions, project) ? sessions[project] : [];
      let w: SessionWindow | undefined;
      if (typeof ref === "string" && SID_RE.test(ref)) {
        w = ws.find((x) => x.sid === ref && nowMs - Date.parse(x.start) < SESSION_REF_MAX_AGE_MS);
      }
      if (!w) {
        const newest = [...ws].sort(byLast).pop();
        if (newest && nowMs - Date.parse(newest.last) <= SESSION_IDLE_MS) w = newest;
      }
      if (w) {
        w.last = at;
      } else {
        w = { sid: deriveSid(uid, key, project, at), start: at, last: at };
        ws.push(w);
      }
      sessions[project] = ws;
      capSessions(sessions);
      entry.sessions = sessions;
      s.dirty = true;
      this.schedule();
      return w.sid;
    } catch (err) {
      this.complain(err);
      return null;
    }
  }

  /**
   * The project credential `key` of user `uid` last named explicitly (see ActivityEntry.last_project), or undefined.
   * Read from this uid's own slot only. Never throws.
   */
  lastProjectOf(uid: string, key: string): string | undefined {
    try {
      if (typeof uid !== "string" || typeof key !== "string" || !UID_RE.test(uid) || !CREDENTIAL_ID_RE.test(key)) return undefined;
      const p = this.slot(uid)?.entries[key]?.last_project;
      return typeof p === "string" && PROJECT_RE.test(p) ? p : undefined;
    } catch (err) {
      this.complain(err);
      return undefined;
    }
  }

  /** A copy of this user's entries (callers sort and filter by live credential). Never throws. */
  entriesOf(uid: string): Record<string, ActivityEntry> {
    try {
      const s = UID_RE.test(uid) ? this.slot(uid) : null;
      return s ? structuredClone(s.entries) : {};
    } catch (err) {
      this.complain(err);
      return {};
    }
  }

  /**
   * Write dirty users. The timer writes at most FLUSH_BATCH per tick (the rest follow on the next tick);
   * `all` (shutdown) writes everyone. A slot whose file an operator deleted is dropped, not recreated.
   * Never throws.
   */
  flush(all = true): void {
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    let written = 0;
    let more = false;
    let failed = false;
    for (const [uid, s] of this.slots) {
      if (!s.dirty) continue;
      if (!all && written >= FLUSH_BATCH) { more = true; break; }
      written++;
      try {
        const file = this.fileFor(uid);
        if (s.onDisk && !fs.existsSync(file)) { this.slots.delete(uid); continue; } // deleted on purpose
        this.write(file, { version: 1, entries: s.entries });
        s.dirty = false;
        s.onDisk = true;
      } catch (err) {
        failed = true;
        this.complain(err);
        try { this.onWriteError(err); } catch { /* reporting never breaks the flush */ }
      }
    }
    this.failures = failed ? this.failures + 1 : 0;
    if (failed || more) this.schedule(); // keep the data, try again (backed off when failing)
  }

  private complain(err: unknown): void {
    if (this.warned) return;
    this.warned = true;
    this.log(`[agent-recall-server] agent activity not saved (retrying quietly): ${(err as Error)?.message ?? String(err)}`);
  }
}
