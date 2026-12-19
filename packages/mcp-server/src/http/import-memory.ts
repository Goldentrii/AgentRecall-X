/**
 * import-memory.ts — "Import memory": bring a local AgentRecall store (a .tar) into the
 * signed-in user's hosted account. The mirror of "Download my memory".
 *
 * Why this is careful: an imported correction becomes an always-loaded HARD RULE for every
 * agent of the account, and the archive is input from outside. So:
 *  - only the owner's browser session reaches this (site.ts); an agent token never does;
 *  - the archive is parsed as a STREAM (multipart.ts → tar-import.ts) and written to a
 *    staging directory (DATA/_server/import-staging/<uid>-<random>/), never into the tenant;
 *  - only what a memory is gets staged (tar-import.ts: allowlist, path rules, limits); the
 *    size/entry/quota limits are enforced while streaming and abort at once;
 *  - nothing reaches the tenant until the whole archive has been read successfully and its
 *    end marker seen. Any error, abort or disconnect removes the staging directory (finally);
 *  - commit "add": each file is hard-linked (or copied, exclusive) into the tenant only if
 *    the destination does not exist, with every parent re-checked (lstat + realpath);
 *  - commit "replace": the current tenant directory is renamed into DATA/_server/trash/
 *    (kept 7 days, then swept) and the staging directory is renamed into its place;
 *  - every staged file is scanned for secrets once it is complete (B3, 2026-11-27): an
 *    always-follow rule file (isRuleFile) that holds a secret is REFUSED (a rule is loaded
 *    into every agent verbatim), any other file is REDACTED in staging and charged at its
 *    new size, and a file that cannot be scanned is refused (fail-closed). The result page
 *    shows counts only — never the value or the path of a secret.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { Worker } from "node:worker_threads";
import { decodeTextFile, scrubSecretsStrict, isAliasableSlug, PROJECT_ALIASES_FILE, type SecretScrubFormat } from "agent-recall-core";
import type * as http from "node:http";
import { dirSize } from "./limits.js";
import { tenantRoot } from "./tenant-paths.js";
import { UID_RE } from "./tokens.js";
import { MultipartParser, MultipartError } from "./multipart.js";
import { TarReader, TarError, classifyPath, type TarEntry } from "./tar-import.js";

export type ImportMode = "add" | "replace";

export interface ImportLimits {
  /** Largest single file taken in; a bigger one is refused (and skipped). */
  maxFileBytes: number;
  maxEntries: number;
  /** A read that gets nothing for this long ends the import. */
  idleMs: number;
  /** The whole upload must finish within this. */
  totalMs: number;
  /** Once the archive has started, it must average at least this many bytes per second over every window. */
  minBytesPerSec: number;
  windowMs: number;
}

export const DEFAULT_IMPORT_LIMITS: ImportLimits = {
  maxFileBytes: 8 * 1024 * 1024,
  maxEntries: 50_000,
  idleMs: 30_000,
  totalMs: 15 * 60_000,
  minBytesPerSec: 16 * 1024,
  windowMs: 10_000,
};
/** No import may take in more than this, even with no quota configured. */
export const HARD_IMPORT_CAP = 1024 ** 3;
/** Bytes of tar headers/padding/skipped entries allowed on top of what is accepted. */
export const RAW_SLACK = 64 * 1024 * 1024;
const DISK_BLOCK = 4096;
/** New directories an import may create (each costs a block too): bounds inode amplification. */
const MAX_DIRS = 2000;
export const TRASH_TTL_MS = 7 * 24 * 3600 * 1000;
const STAGING_MAX_AGE_MS = 3600 * 1000;
export const IMPORTS_PER_HOUR = 5;

const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

/** A refusal the user should see: status, short title and a plain sentence. */
export class ImportAbort extends Error {
  constructor(public readonly status: number, public readonly title: string, message: string, public readonly retryAfter?: number) {
    super(message);
  }
}

export interface ImportHooks {
  /** Test seams (a swap between a check and the next call): before a staged file's parent is checked / its file opened / a file is moved into the tenant. */
  beforeFile?: (abs: string) => Promise<void>;
  beforeOpen?: (abs: string) => Promise<void>;
  beforeCommitFile?: (dest: string) => Promise<void>;
  /** Before a complete staged file is scanned for secrets (a throw here = a scanner failure: the file is refused). */
  beforeScan?: (abs: string) => Promise<void>;
  /** Observes where a file was scanned: inline (small) or in the scan worker (large). */
  onScan?: (mode: "inline" | "worker", chars: number) => void;
}

export interface ImportReport {
  mode: ImportMode;
  imported: number;
  skippedExisting: number;
  /** `secret`: a rule file holding a secret, a secret-like name, or a file that could not be scanned. */
  refused: { path: number; type: number; size: number; special: number; duplicate: number; secret: number };
  /** Files imported with their secrets replaced by placeholders. */
  redacted: number;
  /** Always-follow rule files left out because "also import rules" was not ticked. */
  rulesSkipped: number;
  projects: string[];
  /** Active always-follow (p0) corrections the account has after the import. */
  alwaysFollow: number;
  bytes: number;
  /** A few refused paths, made printable, so the user can see what was left out. */
  samples: string[];
  /**
   * Local project names outside the shared slug grammar, and the slug they were imported as (printable,
   * sorted). `merged`: another project of the archive landed on the same slug (AgentRecall/ + agentrecall/).
   */
  renamed: Array<{ from: string; to: string; merged: boolean }>;
  /**
   * Entries of an imported project-aliases.json that were dropped (printable): an alias survives the import only
   * when its source has NO project folder in the resulting memory and its target has one — an imported table can
   * never redirect a project that exists, or point at nothing.
   */
  aliasesDropped: Array<{ from: string; to: string; reason: string }>;
}

const dirs = (dataDir: string) => ({
  staging: path.join(path.resolve(dataDir), "_server", "import-staging"),
  trash: path.join(path.resolve(dataDir), "_server", "trash"),
});

const inside = (real: string, rootReal: string): boolean => real === rootReal || real.startsWith(rootReal + path.sep);
const code = (e: unknown): string | undefined => (e as NodeJS.ErrnoException)?.code;
const printable = (s: string): string => s.replace(/[^\x20-\x7e]/g, "?").slice(0, 80);
/** What a file costs on disk: whole blocks, and an empty file still takes one (an inode is never free). */
const blocks = (n: number): number => Math.max(1, Math.ceil(n / DISK_BLOCK)) * DISK_BLOCK;
/**
 * Files up to this many characters are scanned inline (well under 10 ms); bigger ones go to a
 * worker thread so an 8 MB file never blocks the hosted server's event loop (fix round 1; the
 * inline 8 MB worst case was measured in the hundreds of ms — see the lane report).
 */
export const INLINE_SCAN_CHARS = 64 * 1024;
/** A worker scan that takes longer than this is treated as a scanner failure (the file is refused). */
const WORKER_SCAN_TIMEOUT_MS = 60_000;

interface ScanResult { content: string; redactedCount: number }

/**
 * One import's secret scanner: inline for small text, a lazily started worker thread for large
 * text. Any worker error, exit or timeout REJECTS (the caller refuses the file: fail-closed) and
 * the worker is replaced on the next large file. close() must be called (ImportSession.cleanup).
 */
class SecretScanner {
  private worker: Worker | null = null;
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (r: ScanResult) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

  constructor(private readonly onScan?: ImportHooks["onScan"]) {}

  async scan(text: string, format: SecretScrubFormat): Promise<ScanResult> {
    if (text.length <= INLINE_SCAN_CHARS) {
      this.onScan?.("inline", text.length);
      const r = scrubSecretsStrict(text, format);
      return { content: r.content, redactedCount: r.redactedCount };
    }
    this.onScan?.("worker", text.length);
    const w = this.ensureWorker();
    const id = ++this.seq;
    return new Promise<ScanResult>((resolve, reject) => {
      const timer = setTimeout(() => this.failAll(new Error("secret scan timed out")), WORKER_SCAN_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      w.postMessage({ id, text, format });
    });
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const w = new Worker(new URL("./secret-scan-worker.js", import.meta.url));
    w.on("message", (m: { id: number; ok: boolean; content?: string; redactedCount?: number }) => {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.ok && typeof m.content === "string" && typeof m.redactedCount === "number") p.resolve({ content: m.content, redactedCount: m.redactedCount });
      else p.reject(new Error("secret scan failed"));
    });
    // Only the CURRENT worker may fail the pending scans (fix round 2): a late error/exit from a worker
    // that failAll already terminated must not reject the scans of the worker that replaced it.
    w.on("error", (err) => { if (this.worker === w) this.failAll(err instanceof Error ? err : new Error(String(err))); });
    w.on("exit", () => { if (this.worker === w) this.failAll(new Error("secret scan worker exited")); });
    this.worker = w;
    return w;
  }

  /** Rejects every pending scan and drops the worker (a new one starts for the next large file). */
  private failAll(err: Error): void {
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(err); this.pending.delete(id); }
    const w = this.worker;
    this.worker = null;
    void w?.terminate().catch(() => undefined);
  }

  async close(): Promise<void> {
    this.failAll(new Error("import finished"));
  }
}

/** How a staged file is scrubbed: JSONL line by line, a .json document structurally, the rest as text. */
const scrubFormat = (rel: string): SecretScrubFormat => {
  const lower = rel.toLowerCase();
  return lower.endsWith(".jsonl") ? "jsonl" : lower.endsWith(".json") ? "json" : "text";
};
/** Bytes a file of n bytes takes in a tar stream: its 512-byte header plus its data padded to 512. */
const tarSpan = (n: number): number => 512 + Math.ceil(n / 512) * 512;

// ---- one import per user, a few per hour -----------------------------------------

export class ImportGate {
  private readonly active = new Set<string>();
  private readonly ips = new Set<string>();
  /** At most this many imports run at once across all accounts (each holds a staging tree and bookkeeping in memory). */
  static readonly MAX_CONCURRENT = 4;
  private readonly times = new Map<string, number[]>();
  constructor(private readonly now: () => number, private readonly perHour = IMPORTS_PER_HOUR, private readonly maxConcurrent = ImportGate.MAX_CONCURRENT) {}

  /**
   * null = granted (call release() later); otherwise why not:
   * busy = this account already has one running; rate = too many this hour; ip = another import from
   * this address is running; full = the server's global slots are all taken (not the caller's fault).
   */
  tryAcquire(uid: string, ip: string): "busy" | "rate" | "ip" | "full" | null {
    if (this.active.has(uid)) return "busy";
    const t = this.now();
    const recent = (this.times.get(uid) ?? []).filter((x) => t - x < 3600_000);
    if (recent.length >= this.perHour) { this.times.set(uid, recent); return "rate"; }
    if (this.ips.has(ip)) return "ip";
    if (this.active.size >= this.maxConcurrent) return "full";
    recent.push(t);
    if (this.times.size > 5000) {
      for (const [k, v] of this.times) if (v.every((x) => t - x >= 3600_000)) this.times.delete(k);
    }
    this.times.set(uid, recent);
    this.active.add(uid);
    this.ips.add(ip);
    return null;
  }
  release(uid: string, ip: string): void { this.active.delete(uid); this.ips.delete(ip); }
  isBusy(uid: string): boolean { return this.active.has(uid); }
}

// ---- trash and stale staging -------------------------------------------------------

const TRASH_NAME_RE = /-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z(?:-[a-z]+)?$/;
const isoName = (ms: number): string => new Date(ms).toISOString().replace(/[:.]/g, "-");

/** Deletes trash entries whose name-embedded timestamp is older than the TTL. Entries it cannot date are left alone. Returns how many were removed. */
export async function sweepTrash(dataDir: string, nowMs: number, ttlMs = TRASH_TTL_MS): Promise<number> {
  const { trash } = dirs(dataDir);
  let names: string[];
  try { names = await fs.promises.readdir(trash); } catch { return 0; }
  let removed = 0;
  for (const n of names) {
    const m = TRASH_NAME_RE.exec(n);
    if (!m) continue;
    const at = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]);
    if (!(nowMs - at > ttlMs)) continue;
    try { await fs.promises.rm(path.join(trash, n), { recursive: true, force: true }); removed++; } catch { /* retried next sweep */ }
  }
  return removed;
}

/** Removes staging directories a crashed process left behind (older than an hour). */
export async function sweepStaging(dataDir: string, nowMs: number, maxAgeMs = STAGING_MAX_AGE_MS): Promise<number> {
  const { staging } = dirs(dataDir);
  let names: string[];
  try { names = await fs.promises.readdir(staging); } catch { return 0; }
  let removed = 0;
  for (const n of names) {
    const p = path.join(staging, n);
    try {
      const st = await fs.promises.lstat(p);
      if (nowMs - st.mtimeMs <= maxAgeMs) continue;
      await fs.promises.rm(p, { recursive: true, force: true });
      removed++;
    } catch { /* next time */ }
  }
  return removed;
}

const TRASH_ENTRY_RE = /^(.+)-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z(-late)?$/;
/** A replace dies between its two renames within seconds; an older trash entry is a deliberate one (never resurrect it). */
export const ORPHAN_MAX_AGE_MS = 3600_000;

/**
 * If a replace was cut short (the process died between moving the tenant to trash and moving the new tree
 * in), the tenant is missing (or an agent request re-created it empty) while its data sits in trash. Put the
 * newest recent trash entry back. Run at server start for every account, and before an import for its account.
 */
export async function restoreOrphans(dataDir: string, nowMs: number, log: (line: string) => void, only?: string): Promise<number> {
  const { trash } = dirs(dataDir);
  let names: string[];
  try { names = await fs.promises.readdir(trash); } catch { return 0; }
  const best = new Map<string, { name: string; at: number; late: boolean }>();
  for (const n of names) {
    const m = TRASH_ENTRY_RE.exec(n);
    if (!m || !UID_RE.test(m[1]) || (only !== undefined && m[1] !== only)) continue;
    const at = Date.UTC(+m[2], +m[3] - 1, +m[4], +m[5], +m[6], +m[7], +m[8]);
    if (nowMs - at > ORPHAN_MAX_AGE_MS || at - nowMs > ORPHAN_MAX_AGE_MS) continue;
    const cur = best.get(m[1]);
    const late = m[9] !== undefined;
    if (!cur || at > cur.at || (at === cur.at && cur.late && !late)) best.set(m[1], { name: n, at, late });
  }
  let restored = 0;
  for (const [uid, b] of best) {
    const root = tenantRoot(dataDir, uid);
    try {
      let missing = false;
      try {
        const st = await fs.promises.lstat(root);
        missing = st.isDirectory() && (await fs.promises.readdir(root)).length === 0;
        if (missing) await fs.promises.rmdir(root);
      } catch (err) { if (code(err) === "ENOENT") missing = true; else throw err; }
      if (!missing) continue;
      await fs.promises.mkdir(path.dirname(root), { recursive: true, mode: 0o700 });
      await fs.promises.rename(path.join(trash, b.name), root);
      restored++;
      log(`[connect] import recovery: restored the memory of uid=${uid} from trash (${b.name}); a replace had been interrupted`);
    } catch (err) {
      log(`[connect] import recovery failed uid=${uid} code=${code(err) ?? "-"}`);
    }
  }
  return restored;
}

// ---- the staging session -------------------------------------------------------------

interface Canon { actual: string; isFile: boolean }

export interface SessionOptions {
  dataDir: string;
  uid: string;
  mode: ImportMode;
  /** Import the always-follow rule files too (isRuleFile). */
  rules: boolean;
  /** Bytes (disk-block rounded) this import may add. */
  budgetBytes: number;
  /** Most raw-stream allowance granted in total for files skipped as already present. Default HARD_IMPORT_CAP. */
  reliefCapBytes?: number;
  limits: ImportLimits;
  hooks?: ImportHooks;
  now: () => number;
}

export class ImportSession {
  readonly report: ImportReport;
  private stagingDir = "";
  private stagingReal = "";
  private readonly tar: TarReader;
  private raw = 0;
  private rawCap: number;
  /** Raw-stream allowance granted for files skipped as already present (bounded by HARD_IMPORT_CAP). */
  private relief = 0;
  private cost = 0;
  private dirCount = 0;
  private layout: "unknown" | "wrapped" | "plain" = "unknown";
  private wrapper: string | undefined;
  private readonly canon = new Map<string, Canon>();
  private readonly staged: string[] = [];
  private readonly projects = new Set<string>();
  private readonly renamed = new Map<string, string>();
  /** Every archive project name staged under each tenant slug: more than one = a merge. */
  private readonly sources = new Map<string, Set<string>>();
  private cur: { fh: fs.promises.FileHandle; size: number; left: number; dest: string; rel: string; rule: boolean; renamedFrom?: string } | null = null;
  private readonly scanner: SecretScanner;

  constructor(private readonly o: SessionOptions) {
    this.report = { mode: o.mode, imported: 0, skippedExisting: 0, refused: { path: 0, type: 0, size: 0, special: 0, duplicate: 0, secret: 0 }, redacted: 0, rulesSkipped: 0, projects: [], alwaysFollow: 0, bytes: 0, samples: [], renamed: [], aliasesDropped: [] };
    this.rawCap = o.budgetBytes + RAW_SLACK;
    this.scanner = new SecretScanner(o.hooks?.onScan);
    this.tar = new TarReader({
      entry: (e) => this.onEntry(e),
      data: (c) => this.onData(c),
      fileEnd: () => this.onFileEnd(),
    }, { maxEntries: o.limits.maxEntries });
  }

  async begin(): Promise<void> {
    const { staging } = dirs(this.o.dataDir);
    await fs.promises.mkdir(staging, { recursive: true, mode: 0o700 });
    this.stagingDir = path.join(staging, `${this.o.uid}-${randomBytes(8).toString("hex")}`);
    await fs.promises.mkdir(this.stagingDir, { mode: 0o700 });
    this.stagingReal = await fs.promises.realpath(this.stagingDir);
  }

  get stagingPath(): string { return this.stagingDir; }
  get rawBytes(): number { return this.raw; }
  /** The current raw-stream cap: budget + RAW_SLACK + the (capped) allowance for skipped existing files. */
  get rawCapBytes(): number { return this.rawCap; }

  /** Feeds archive bytes. Throws ImportAbort / TarError / fs errors; the caller must cleanup(). */
  async feed(chunk: Buffer): Promise<void> {
    this.raw += chunk.length;
    if (this.raw > this.rawCap) throw new ImportAbort(413, "Archive too large", "This archive is larger than your memory can take. Pack only the memory files with the command on the connect page, or free some space first.");
    await this.tar.write(chunk);
  }

  /** The upload is complete. */
  endOfArchive(): void {
    this.tar.end();
    if (this.cur) throw new TarError("the archive ended inside a file");
  }

  private refuse(kind: keyof ImportReport["refused"], name: string): void {
    this.report.refused[kind]++;
    // Counts only for secrets: the name of a secret-bearing file is never echoed back.
    if (kind !== "secret" && this.report.samples.length < 8) this.report.samples.push(printable(name));
  }

  private async onEntry(e: TarEntry): Promise<boolean> {
    if (e.kind === "special") { this.refuse("special", e.name); return false; }
    const v = classifyPath(e.name, e.kind === "dir", this.layout === "wrapped" ? this.wrapper : undefined);
    if (!v.ok) { this.refuse(v.why, e.name); return false; }
    // One archive, one layout: every entry wrapped in the download's top directory, or none.
    const wrapped = v.wrapperSeen !== undefined;
    if (this.layout === "unknown") { this.layout = wrapped ? "wrapped" : "plain"; this.wrapper = v.wrapperSeen; }
    else if (this.layout === "plain" && wrapped) { this.refuse("path", e.name); return false; }
    if (e.kind === "dir") return false;

    const segs = v.segs;
    if (v.rule && !this.o.rules) { this.report.rulesSkipped++; return false; }
    // Case-fold and file/directory collisions (the archive must also unpack on a case-insensitive disk).
    const folded = segs.map((s) => s.normalize("NFKC").toLowerCase());
    for (let i = 0; i < segs.length; i++) {
      const prev = this.canon.get(folded.slice(0, i + 1).join("/"));
      const last = i === segs.length - 1;
      if (prev && (prev.actual !== segs.slice(0, i + 1).join("/") || last || prev.isFile)) { this.refuse("duplicate", e.name); return false; }
    }
    // Size first: a header's claimed size must never buy raw-stream allowance (below) beyond the per-file cap.
    if (e.size > this.o.limits.maxFileBytes) { this.refuse("size", e.name); return false; }
    let newDirs = 0;
    for (let i = 0; i < segs.length - 1; i++) if (!this.canon.has(folded.slice(0, i + 1).join("/"))) newDirs++;
    // Add never overwrites, so a file already in the tenant will be skipped at commit: skip it now, unstaged and free.
    // Its cost is 0 (it adds nothing), and its bytes in the stream do not count against the raw cap either: re-importing
    // the same memory near the quota is a no-op, not "Not enough space". (Created by an agent before commit instead?
    // Then commitAdd still skips it: it was charged, never written: the safe side.)
    if (this.o.mode === "add" && await this.existsInTenant(segs)) {
      if (this.dirCount + newDirs > MAX_DIRS) throw new ImportAbort(413, "Too many folders", "This archive would create too many folders, so nothing was imported.");
      for (let i = 0; i < segs.length; i++) this.canon.set(folded.slice(0, i + 1).join("/"), { actual: segs.slice(0, i + 1).join("/"), isFile: i === segs.length - 1 });
      this.dirCount += newDirs;
      // e.size <= maxFileBytes here; the total relief is capped at HARD_IMPORT_CAP, so the stream stays bounded.
      const add = Math.min(tarSpan(e.size), (this.o.reliefCapBytes ?? HARD_IMPORT_CAP) - this.relief);
      this.relief += add;
      this.rawCap += add;
      this.report.skippedExisting++;
      this.noteProject(segs, v.renamedFrom);
      return false;
    }
    if (this.dirCount + newDirs > MAX_DIRS) throw new ImportAbort(413, "Too many folders", "This archive would create too many folders, so nothing was imported.");
    const cost = blocks(e.size) + newDirs * DISK_BLOCK;
    if (this.cost + cost > this.o.budgetBytes) {
      throw new ImportAbort(413, "Not enough space", "This memory does not fit in your storage quota, so nothing was imported. Free some space, or use \"replace\" if you want the archive to take the place of what is there.");
    }

    const dest = path.join(this.stagingDir, ...segs);
    await this.o.hooks?.beforeFile?.(dest);
    const parent = path.dirname(dest);
    await fs.promises.mkdir(parent, { recursive: true, mode: 0o700 });
    await this.checkStagingParent(parent);
    await this.o.hooks?.beforeOpen?.(dest);
    let fh: fs.promises.FileHandle;
    try {
      // O_RDWR: once complete, the file is read back and (if it holds a secret) rewritten through this same handle.
      fh = await fs.promises.open(dest, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
    } catch (err) {
      if (code(err) === "EEXIST" || code(err) === "EISDIR" || code(err) === "ENOTDIR") { this.refuse("duplicate", e.name); return false; }
      throw err;
    }
    try {
      // Opened through a parent that was swapped for a link? Then the file landed elsewhere: take it back and stop.
      const real = await fs.promises.realpath(dest);
      if (!inside(real, this.stagingReal)) {
        await fh.close().catch(() => undefined);
        await fs.promises.unlink(real).catch(() => undefined);
        throw new ImportAbort(400, "Refused", "The archive could not be unpacked safely, so nothing was imported.");
      }
    } catch (err) {
      await fh.close().catch(() => undefined);
      throw err;
    }
    for (let i = 0; i < segs.length; i++) this.canon.set(folded.slice(0, i + 1).join("/"), { actual: segs.slice(0, i + 1).join("/"), isFile: i === segs.length - 1 });
    this.cost += cost;
    this.dirCount += newDirs;
    this.cur = { fh, size: e.size, left: e.size, dest, rel: segs.join("/"), rule: v.rule === true, ...(v.renamedFrom !== undefined ? { renamedFrom: v.renamedFrom } : {}) };
    this.staged.push(segs.join("/"));
    return true;
  }

  /** Add mode: does anything (file, directory or link) already sit at this path of the tenant? Never follows the last segment. */
  private async existsInTenant(segs: string[]): Promise<boolean> {
    try {
      await fs.promises.lstat(path.join(tenantRoot(this.o.dataDir, this.o.uid), ...segs));
      return true;
    } catch {
      return false; // absent (or unreadable): it will be staged and charged, and commitAdd decides
    }
  }

  private async checkStagingParent(parent: string): Promise<void> {
    let ok = false;
    try { ok = (await fs.promises.lstat(parent)).isDirectory() && inside(await fs.promises.realpath(parent), this.stagingReal); } catch { /* not ok */ }
    if (!ok) throw new ImportAbort(400, "Refused", "The archive could not be unpacked safely, so nothing was imported.");
  }

  private async onData(chunk: Buffer): Promise<void> {
    const c = this.cur;
    if (!c) return;
    let off = 0;
    while (off < chunk.length) {
      const { bytesWritten } = await c.fh.write(chunk, off, chunk.length - off);
      off += bytesWritten;
    }
    c.left -= chunk.length;
  }

  private async onFileEnd(): Promise<void> {
    const c = this.cur;
    if (!c) return;
    let size: number;
    try {
      size = await this.screenSecrets(c);
    } finally {
      this.cur = null;
      await c.fh.close().catch(() => undefined);
    }
    if (size < 0) { await this.unstage(c); return; } // refused: counted, unstaged, removed
    this.report.imported++;
    this.report.bytes += size;
    // Counted only once the file passed the secret scan (a refused file names no project and no rename).
    this.noteProject(c.rel.split("/"), c.renamedFrom);
  }

  /** A file of projects/<slug>/ that is imported or skipped as already present: its project, and its rename (if any). */
  private noteProject(segs: string[], renamedFrom: string | undefined): void {
    if (segs[0] !== "projects") return;
    this.projects.add(segs[1]);
    const from = renamedFrom ?? segs[1];
    if (renamedFrom !== undefined) this.renamed.set(from, segs[1]);
    const set = this.sources.get(segs[1]) ?? new Set<string>();
    set.add(from);
    this.sources.set(segs[1], set);
  }

  /**
   * B3 — the secret scan of one complete staged file, through its still-open handle (no path is
   * resolved again). Returns the size it keeps in staging, or -1 when it must be refused: a
   * rule file that holds a secret, or any error while reading or scanning it (fail-closed).
   * A redaction rewrites the file in place and charges its new size; ImportAbort when that
   * pushes the import past the quota (the whole import stops, as on any quota overrun).
   */
  private async screenSecrets(c: { fh: fs.promises.FileHandle; size: number; dest: string; rel: string; rule: boolean }): Promise<number> {
    let content: string;
    let redactions: number;
    try {
      await this.o.hooks?.beforeScan?.(c.dest);
      const buf = Buffer.alloc(c.size);
      let off = 0;
      while (off < c.size) {
        const { bytesRead } = await c.fh.read(buf, off, c.size - off, off);
        if (bytesRead === 0) throw new Error("staged file shorter than declared");
        off += bytesRead;
      }
      const r = await this.scanner.scan(decodeTextFile(buf), scrubFormat(c.rel));
      content = r.content;
      redactions = r.redactedCount;
    } catch {
      return -1;
    }
    if (redactions === 0) return c.size; // clean: the staged bytes stay exactly as they arrived
    if (c.rule) return -1; // a rule is loaded verbatim into every agent: refuse it, never import a redacted guess
    const out = Buffer.from(content, "utf8");
    this.cost += blocks(out.length) - blocks(c.size);
    if (this.cost > this.o.budgetBytes) {
      throw new ImportAbort(413, "Not enough space", "This memory does not fit in your storage quota, so nothing was imported. Free some space, or use \"replace\" if you want the archive to take the place of what is there.");
    }
    await c.fh.truncate(0);
    let off = 0;
    while (off < out.length) {
      const { bytesWritten } = await c.fh.write(out, off, out.length - off, off);
      off += bytesWritten;
    }
    this.report.redacted++;
    return out.length;
  }

  /** Takes a refused staged file back out of the import. Its blocks are returned to the budget. */
  private async unstage(c: { size: number; dest: string; rel: string }): Promise<void> {
    this.report.refused.secret++;
    this.cost -= blocks(c.size);
    const i = this.staged.lastIndexOf(c.rel);
    if (i >= 0) this.staged.splice(i, 1);
    try {
      const real = await fs.promises.realpath(c.dest);
      if (!inside(real, this.stagingReal)) throw new Error("staged file moved outside staging");
      await fs.promises.unlink(real);
    } catch (err) {
      // "replace" renames the whole staging tree into the tenant: a refused file that is
      // still there would go in with it. Stop the import instead (fail-closed).
      if (code(err) !== "ENOENT") throw new ImportAbort(500, "Could not import", "A file could not be checked safely, so nothing was imported.");
    }
  }

  /** Remove the staging directory and any open file. Safe to call twice; never throws. */
  async cleanup(): Promise<void> {
    const c = this.cur;
    this.cur = null;
    await c?.fh.close().catch(() => undefined);
    await this.scanner.close();
    if (this.stagingDir) await fs.promises.rm(this.stagingDir, { recursive: true, force: true }).catch(() => undefined);
  }

  // ---- commit ------------------------------------------------------------------------

  /** Does `projects/<slug>` exist as a directory in the memory as it will be after this import? */
  private async projectDirAfterImport(slug: string): Promise<boolean> {
    const isDir = async (p: string): Promise<boolean> => {
      try { return (await fs.promises.lstat(p)).isDirectory(); } catch { return false; }
    };
    if (await isDir(path.join(this.stagingDir, "projects", slug))) return true;
    // "replace": the staging tree becomes the whole memory. "add": the current memory stays as well.
    return this.o.mode === "add" && await isDir(path.join(tenantRoot(this.o.dataDir, this.o.uid), "projects", slug));
  }

  /**
   * The import boundary for project-aliases.json: an entry survives only when its source has no project folder in the
   * resulting memory and its target has one. Otherwise an archive could carry {"main":{"to":"junk"}} and silently
   * send every read and write of an existing project somewhere else. Dropped entries are reported; an unreadable
   * table is dropped whole.
   */
  private async filterImportedAliases(): Promise<void> {
    const rel = PROJECT_ALIASES_FILE;
    if (!this.staged.includes(rel)) return;
    const file = path.join(this.stagingDir, rel);
    let table: Record<string, unknown> | null = null;
    try {
      const v = JSON.parse(decodeTextFile(await fs.promises.readFile(file)));
      const t = v && typeof v === "object" && !Array.isArray(v) ? (v as { aliases?: unknown }).aliases : null;
      table = t && typeof t === "object" && !Array.isArray(t) ? (t as Record<string, unknown>) : null;
    } catch { table = null; }
    if (table === null) {
      await fs.promises.unlink(file).catch(() => undefined);
      this.staged.splice(this.staged.indexOf(rel), 1);
      this.report.aliasesDropped.push({ from: "*", to: "*", reason: "the alias table could not be read" });
      return;
    }
    const kept = Object.create(null) as Record<string, { to: string; created: string; merge_id: string | null }>;
    for (const [from, raw] of Object.entries(table).slice(0, 10_000)) {
      const to = raw && typeof raw === "object" ? (raw as { to?: unknown }).to : undefined;
      const drop = (reason: string): void => {
        if (this.report.aliasesDropped.length < 50) this.report.aliasesDropped.push({ from: printable(from), to: printable(String(to)), reason });
      };
      if (!isAliasableSlug(from) || !isAliasableSlug(to) || from === to) { drop("not a valid alias"); continue; }
      if (await this.projectDirAfterImport(from)) { drop(`"${from}" is a project in your memory; an alias would hide it`); continue; }
      if (!(await this.projectDirAfterImport(to))) { drop(`"${to}" is not a project in your memory`); continue; }
      const r = raw as { created?: unknown; merge_id?: unknown };
      kept[from] = { to, created: typeof r.created === "string" ? r.created.slice(0, 40) : "", merge_id: typeof r.merge_id === "string" ? r.merge_id.slice(0, 40) : null };
    }
    // No truncate flag on open: on Windows, libuv turns a truncating open without the create flag into
    // TRUNCATE_EXISTING without GENERIC_WRITE, which fails with EINVAL. Truncating through the handle works on every
    // platform (as screenSecrets does).
    const fh = await fs.promises.open(file, fs.constants.O_WRONLY | NOFOLLOW);
    try {
      await fh.truncate(0);
      await fh.writeFile(JSON.stringify({ version: 1, aliases: kept }, null, 2), "utf-8");
    } finally { await fh.close(); }
  }

  async commit(): Promise<ImportReport> {
    await this.filterImportedAliases();
    if (this.staged.length === 0 && this.report.skippedExisting === 0) {
      const r = this.report.rulesSkipped;
      const x = this.report.refused;
      const other = x.size + x.path + x.duplicate + x.special + x.secret; // "type" = not a memory file at all
      if (r > 0) {
        const rules = `${r} always-follow rule ${r === 1 ? "file" : "files"}`;
        const box = `skipped because "Also import always-follow rules" was not ticked`;
        throw new ImportAbort(422, "Nothing to import", other === 0
          ? `The only memory files in this archive are ${rules}, and they were ${box}. Nothing was changed. To import them, tick that box and upload the archive again.`
          : `This archive has ${rules}, ${box}, and ${other} other ${other === 1 ? "file was" : "files were"} left out (too large, unsafe path, link, duplicate or secret). Nothing was changed. To import the rules, tick that box and upload the archive again.`);
      }
      throw new ImportAbort(422, "Nothing to import", "No file in this archive is part of an AgentRecall memory (projects/<name>/… and the awareness, identity and insight files), so nothing was changed.");
    }
    this.report.projects = [...this.projects].sort();
    this.report.renamed = [...this.renamed].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([from, to]) => ({ from: printable(from), to, merged: (this.sources.get(to)?.size ?? 0) > 1 }));
    if (this.o.mode === "replace") await this.commitReplace();
    else if (this.staged.length > 0) await this.commitAdd();
    this.report.alwaysFollow = await countAlwaysFollow(tenantRoot(this.o.dataDir, this.o.uid));
    return this.report;
  }

  private async commitReplace(): Promise<void> {
    const root = tenantRoot(this.o.dataDir, this.o.uid);
    const { trash } = dirs(this.o.dataDir);
    await fs.promises.mkdir(trash, { recursive: true, mode: 0o700 });
    await fs.promises.mkdir(path.dirname(root), { recursive: true, mode: 0o700 });
    const stamp = isoName(this.o.now());
    const old = path.join(trash, `${this.o.uid}-${stamp}`);
    let moved = false;
    try {
      await fs.promises.rename(root, old);
      moved = true;
    } catch (err) {
      if (code(err) !== "ENOENT") throw err; // no memory yet: nothing to keep
    }
    try {
      await fs.promises.rename(this.stagingDir, root);
    } catch (err) {
      // An agent request may have recreated the (empty) tenant directory in between: set it aside too and retry once.
      if (code(err) === "ENOTEMPTY" || code(err) === "EEXIST" || code(err) === "EPERM") {
        try {
          await fs.promises.rename(root, path.join(trash, `${this.o.uid}-${stamp}-late`));
          await fs.promises.rename(this.stagingDir, root);
          this.stagingDir = "";
          return;
        } catch { /* fall through to restore */ }
      }
      if (moved) {
        try {
          await fs.promises.rename(old, root);
        } catch {
          throw new ImportAbort(500, "Import failed", "The import failed and your previous memory could not be put back automatically. It is safe in the server's trash for 7 days: ask the server operator to restore it.");
        }
      }
      throw err;
    }
    this.stagingDir = ""; // it is the tenant now: cleanup() must not remove it
    // Keep only the most recent replaced memory per account in trash (the trash is not charged to the quota).
    const mine = new RegExp(`^${this.o.uid}-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z(?:-late)?$`);
    try {
      for (const n of await fs.promises.readdir(trash)) {
        if (mine.test(n) && !n.startsWith(`${this.o.uid}-${stamp}`)) await fs.promises.rm(path.join(trash, n), { recursive: true, force: true }).catch(() => undefined);
      }
    } catch { /* the sweep will get to it */ }
    await fs.promises.chmod(root, 0o700).catch(() => undefined);
  }

  private async commitAdd(): Promise<void> {
    const root = tenantRoot(this.o.dataDir, this.o.uid);
    await fs.promises.mkdir(root, { recursive: true, mode: 0o700 });
    if (!(await fs.promises.lstat(root)).isDirectory()) throw new ImportAbort(500, "Could not import", "Your memory directory could not be written. Nothing was changed.");
    const rootReal = await fs.promises.realpath(root);
    let imported = 0;
    for (const rel of [...this.staged].sort()) {
      const src = path.join(this.stagingDir, ...rel.split("/"));
      const segs = rel.split("/");
      let cur = root;
      let ok = true;
      for (const s of segs.slice(0, -1)) {
        cur = path.join(cur, s);
        try { await fs.promises.mkdir(cur, { mode: 0o700 }); } catch (err) { if (code(err) !== "EEXIST") throw err; }
        // A real directory only, and still inside the tenant (a link planted here is never followed).
        let good = false;
        try { good = (await fs.promises.lstat(cur)).isDirectory() && inside(await fs.promises.realpath(cur), rootReal); } catch { /* no */ }
        if (!good) { ok = false; break; }
      }
      if (!ok) { this.report.skippedExisting++; continue; }
      const dest = path.join(root, ...segs);
      await this.o.hooks?.beforeCommitFile?.(dest);
      let placed = false;
      try {
        await fs.promises.link(src, dest); // fails with EEXIST instead of overwriting
        placed = true;
      } catch (err) {
        if (code(err) === "EEXIST") { this.report.skippedExisting++; continue; }
        try {
          await fs.promises.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
          placed = true;
        } catch (err2) {
          if (code(err2) === "EEXIST") { this.report.skippedExisting++; continue; }
          throw err2;
        }
      }
      if (placed) {
        let real = "";
        try { real = await fs.promises.realpath(dest); } catch { /* vanished */ }
        if (real === "" || !inside(real, rootReal)) {
          if (real !== "") await fs.promises.unlink(real).catch(() => undefined);
          throw new ImportAbort(400, "Refused", "Your memory directory changed while importing, so the import was stopped. Files already added are kept; nothing was overwritten.");
        }
        imported++;
      }
    }
    this.report.imported = imported;
  }
}

/**
 * Active always-follow (p0) corrections in a tenant: projects/<slug>/corrections/*.json and the user-scope
 * user/corrections/*.json, not `_`-prefixed. Bounded.
 */
export async function countAlwaysFollow(root: string): Promise<number> {
  let n = 0;
  let scanned = 0;
  let projects: string[] = [];
  try { projects = await fs.promises.readdir(path.join(root, "projects")); } catch { /* no projects: user/ may still have some */ }
  const corrDirs = [...projects.map((p) => path.join(root, "projects", p, "corrections")), path.join(root, "user", "corrections")];
  for (const dir of corrDirs) {
    let files: string[];
    try { files = await fs.promises.readdir(dir); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith(".json") || f.startsWith("_")) continue;
      if (++scanned > 5000) return n;
      try {
        const file = path.join(dir, f);
        const st = await fs.promises.lstat(file);
        if (!st.isFile() || st.size > 1024 * 1024) continue;
        const rec = JSON.parse(decodeTextFile(await fs.promises.readFile(file))) as { severity?: unknown; active?: unknown };
        if (rec.severity === "p0" && rec.active !== false) n++;
      } catch { /* unreadable or not a record */ }
    }
  }
  return n;
}

// ---- the upload driver ------------------------------------------------------------------

export interface FieldCheck { ok: true; mode: ImportMode; rules: boolean }
export interface ReceiveOptions {
  dataDir: string;
  uid: string;
  boundary: string;
  quotaBytes: number;
  now: () => number;
  limits: ImportLimits;
  hooks?: ImportHooks;
  gate: ImportGate;
  /** Rate-limit key of the client address (one import at a time per address). */
  ip: string;
  /** Called once, when the file part starts and BEFORE anything is staged. Throw ImportAbort to refuse. */
  check(fields: Readonly<Record<string, string>>): FieldCheck;
  log: (line: string) => void;
}

const FIELDS = new Set(["csrf", "mode", "confirm", "rules_seen", "rules"]);
const MAX_FIELD = 256;

/**
 * Reads the multipart body of POST /connect/import, stages and commits it.
 * Rejects with ImportAbort (show the user) or another error (log it; say "failed").
 * Always removes its staging directory and releases the per-user lock.
 */
export async function receiveImport(req: http.IncomingMessage, o: ReceiveOptions): Promise<ImportReport> {
  const fields: Record<string, string> = {};
  let session = null as ImportSession | null;
  let acquired = false;
  let field = null as { name: string; chunks: Buffer[]; len: number } | null;
  let sawArchive = false;
  let archiveDone = false;
  let monitor: NodeJS.Timeout | undefined;

  const parser = new MultipartParser(o.boundary, {
    async start(part) {
      if (archiveDone || (sawArchive)) throw new ImportAbort(400, "Not valid", "The form had unexpected extra parts.");
      if (part.name === "archive") {
        if (part.filename === undefined) throw new ImportAbort(400, "Not valid", "The archive must be sent as a file.");
        const verdict = o.check(fields); // CSRF, mode, confirmation: before a byte is staged
        sawArchive = true;
        const denied = o.gate.tryAcquire(o.uid, o.ip);
        if (denied === "busy") throw new ImportAbort(409, "Already importing", "An import is already running for your account. Wait for it to finish, then try again.");
        if (denied === "ip") throw new ImportAbort(409, "Already importing", "Another import from your network address is running. Wait for it to finish, then try again.");
        if (denied === "full") throw new ImportAbort(503, "Server busy", "The server is busy importing for other users, try again in a minute.", 60);
        if (denied === "rate") throw new ImportAbort(429, "Slow down", `At most ${IMPORTS_PER_HOUR} imports per hour are allowed. Please try again later.`);
        acquired = true;
        await restoreOrphans(o.dataDir, o.now(), o.log, o.uid); // a replace that died between its two renames
        const root = tenantRoot(o.dataDir, o.uid);
        const used = verdict.mode === "add" && fs.existsSync(root) ? await dirSize(root) : 0;
        const quota = o.quotaBytes > 0 ? o.quotaBytes : Infinity;
        const budget = Math.min(quota - used, HARD_IMPORT_CAP);
        if (!(budget > 0)) throw new ImportAbort(413, "Storage full", "Your storage is full, so nothing was imported. Free some space first, or use \"replace\".");
        session = new ImportSession({ dataDir: o.dataDir, uid: o.uid, mode: verdict.mode, rules: verdict.rules, budgetBytes: budget, limits: o.limits, hooks: o.hooks, now: o.now });
        await session.begin();
        // From here on the archive must keep flowing: a trickle would hold a slot for everyone else.
        const s = session;
        let last = 0;
        monitor = setInterval(() => {
          const got = s.rawBytes - last;
          last = s.rawBytes;
          if (got < (o.limits.minBytesPerSec * o.limits.windowMs) / 1000) {
            req.destroy(new ImportAbort(408, "Upload too slow", "The upload is too slow (it must average at least 16 KiB per second), so nothing was imported."));
          }
        }, o.limits.windowMs);
        return;
      }
      if (!FIELDS.has(part.name) || part.filename !== undefined || part.name in fields) throw new ImportAbort(400, "Not valid", "The form had unexpected fields.");
      field = { name: part.name, chunks: [], len: 0 };
    },
    async data(chunk) {
      if (field) {
        field.len += chunk.length;
        if (field.len > MAX_FIELD) throw new ImportAbort(400, "Not valid", "A form field was too long.");
        field.chunks.push(Buffer.from(chunk));
      } else if (session) {
        await session.feed(chunk);
      }
    },
    async end() {
      if (field) { fields[field.name] = Buffer.concat(field.chunks).toString("utf8"); field = null; return; }
      if (session) { if (monitor) clearInterval(monitor); session.endOfArchive(); archiveDone = true; }
    },
  });

  let idle: NodeJS.Timeout | undefined;
  const arm = (): void => {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => req.destroy(new ImportAbort(408, "Upload stalled", "The upload stopped sending data, so nothing was imported.")), o.limits.idleMs);
  };
  const total = setTimeout(() => req.destroy(new ImportAbort(408, "Upload too slow", "The upload took too long, so nothing was imported.")), o.limits.totalMs);

  try {
    arm();
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      if (idle) clearTimeout(idle);
      await parser.write(chunk as Buffer);
      arm();
    }
    // The upload is over: the stall and total-time limits must not cut the commit short.
    if (idle) clearTimeout(idle);
    clearTimeout(total);
    parser.finish();
    if (!session || !archiveDone) throw new ImportAbort(400, "No file", "No archive was received. Choose the .tar file and try again.");
    return await session.commit();
  } catch (err) {
    if (err instanceof MultipartError || err instanceof TarError) throw new ImportAbort(400, "Not a valid archive", `${err.message}. Nothing was imported.`);
    throw err;
  } finally {
    if (idle) clearTimeout(idle);
    if (monitor) clearInterval(monitor);
    clearTimeout(total);
    try { await session?.cleanup(); } finally { if (acquired) o.gate.release(o.uid, o.ip); }
  }
}
