/**
 * tar-import.ts — the reading half of "Import memory": a STREAMING ustar reader and the
 * rules that decide which archive entries may become part of a memory.
 *
 * The archive is hostile input. So:
 *  - only POSIX ustar (as export-tar.ts writes it, long names via the `prefix` field) is
 *    understood. pax ('x', 'g') and GNU ('L', 'K', 'S', …) extension entries, base-256
 *    sizes, old v7/GNU magic and any unknown type flag abort the import: guessing what
 *    such an entry means is how path-confusion bugs happen;
 *  - every header checksum is verified; a name must be valid UTF-8;
 *  - sizes are only a promise: the reader hands out exactly the bytes that arrive and
 *    fails if the stream ends before the promised bytes (or before an end marker);
 *  - memory use is one chunk plus a 512-byte header, whatever the archive says.
 *
 * `classifyPath` is the policy: relative, forward slashes, no empty/./.. segments, no
 * control characters, no Windows-reserved names, bounded length and depth, then an
 * allowlist of what a memory is (projects/<slug>/** and a fixed list of root files, with
 * extensions .md .json .jsonl .txt, plus the user scope: user/habits.json and the files
 * directly in user/corrections/ or user/corrections/_pending/ ending in .json, .jsonl or .md,
 * lower case only, which is what core writes there: records, _index.md, _outcomes.jsonl,
 * _rejected.jsonl, _pending rows, _pending/_rejected.jsonl and _pending/_resolved.jsonl).
 * Everything else is skipped and counted.
 * A local project name outside the grammar (AgentRecall, foo.md, a >64-char dir) is
 * renamed to core's normalizeProjectSlug form and the verdict says so (`renamedFrom`).
 * Two refusals inside projects/<slug>/ (B3, 2026-11-27): the raw transcript tier
 * (journal/archive/raw/** — "never leaves the machine", archive-write.ts) is not part of
 * a memory, and a secret-named folder or file (core's isSecretMemoryPath: a folder whose
 * name contains secrets/credentials, a known secret folder, or a file whose name STARTS
 * with credentials/secrets/tokens — e.g. local-only-secrets/, tokens.json) is refused as
 * "secret". A file that only mentions the word is imported; its content is scanned.
 */
import { isSecretMemoryPath, normalizeProjectSlug } from "agent-recall-core";
import { PROJECT_RE } from "./tenant-paths.js";

/** A structural problem with the archive: the whole import is abandoned. */
export class TarError extends Error {}

export const BLOCK = 512;

export type EntryKind = "file" | "dir" | "special";

export interface TarEntry {
  /** The path exactly as stored (prefix + name), not yet validated. */
  name: string;
  kind: EntryKind;
  size: number;
}

export interface TarHandlers {
  /** Called per header. For a file, return true to receive its bytes through data()/fileEnd(); false skips them. */
  entry(e: TarEntry): Promise<boolean> | boolean;
  data(chunk: Buffer): Promise<void> | void;
  fileEnd(): Promise<void> | void;
}

export interface TarReaderOptions { maxEntries: number }

type St = "header" | "body" | "pad" | "end";

const decoder = new TextDecoder("utf-8", { fatal: true });

function cString(b: Buffer): Buffer {
  const z = b.indexOf(0);
  return z < 0 ? b : b.subarray(0, z);
}

export class TarReader {
  private buf: Buffer = Buffer.alloc(0);
  private st: St = "header";
  private left = 0;
  private deliver = false;
  private entries = 0;

  constructor(private readonly h: TarHandlers, private readonly opts: TarReaderOptions) {}

  async write(chunk: Buffer): Promise<void> {
    if (this.st === "end") return; // anything after the end marker is ignored
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    for (;;) {
      if ((this.st as St) === "end") { this.buf = Buffer.alloc(0); return; }
      if (this.st === "header") {
        if (this.buf.length < BLOCK) return;
        const hdr = this.buf.subarray(0, BLOCK);
        this.buf = this.buf.subarray(BLOCK);
        await this.onHeader(hdr);
        continue;
      }
      if (this.st === "body") {
        if (this.left === 0) { this.afterBody(); if (this.deliver) { this.deliver = false; await this.h.fileEnd(); } continue; }
        if (this.buf.length === 0) return;
        const n = Math.min(this.left, this.buf.length);
        const part = this.buf.subarray(0, n);
        this.buf = this.buf.subarray(n);
        this.left -= n;
        if (this.deliver) await this.h.data(part);
        continue;
      }
      // pad
      if (this.left === 0) { this.st = "header"; continue; }
      if (this.buf.length === 0) return;
      const n = Math.min(this.left, this.buf.length);
      this.buf = this.buf.subarray(n);
      this.left -= n;
    }
  }

  /** The stream is over: it must have ended with an end-of-archive marker. */
  end(): void {
    if (this.st !== "end") throw new TarError("the archive ended early (no end-of-archive marker): it is cut off or damaged");
  }

  private afterBody(): void {
    // `left` is 0 here: skip the padding up to the next block boundary.
    this.st = "pad";
    this.left = this.padFor;
  }
  private padFor = 0;

  private async onHeader(h: Buffer): Promise<void> {
    if (h.every((x) => x === 0)) { this.st = "end"; return; }
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    const chkTxt = cString(h.subarray(148, 156)).toString("ascii").trim();
    if (!/^[0-7]{1,8}$/.test(chkTxt) || parseInt(chkTxt, 8) !== sum) throw new TarError("bad header checksum: not a tar archive, or damaged");
    if (h.subarray(257, 263).toString("latin1") !== "ustar\0" || h.subarray(263, 265).toString("latin1") !== "00") {
      throw new TarError("unsupported tar format: pack with `tar --format=ustar` (see the command on the connect page)");
    }
    if (++this.entries > this.opts.maxEntries) throw new TarError(`too many entries (more than ${this.opts.maxEntries})`);

    const sizeField = h.subarray(124, 136);
    if (sizeField[0] & 0x80) throw new TarError("unsupported size encoding");
    const sizeTxt = cString(sizeField).toString("ascii").trim();
    if (!/^[0-7]{0,11}$/.test(sizeTxt)) throw new TarError("malformed size field");
    const size = sizeTxt === "" ? 0 : parseInt(sizeTxt, 8);

    let name: string;
    try {
      const n = decoder.decode(cString(h.subarray(0, 100)));
      const p = decoder.decode(cString(h.subarray(345, 500)));
      name = p ? `${p}/${n}` : n;
    } catch {
      throw new TarError("an entry name is not valid UTF-8");
    }

    const t = String.fromCharCode(h[156]);
    let kind: EntryKind;
    if (t === "0" || t === "\0") kind = "file";
    else if (t === "5") kind = "dir";
    else if (t === "1" || t === "2" || t === "3" || t === "4" || t === "6") kind = "special";
    else throw new TarError(`unsupported entry type '${/[\x21-\x7e]/.test(t) ? t : "?"}' (pax or GNU extension?): pack with \`tar --format=ustar\``);
    if (kind !== "file" && size !== 0) throw new TarError("a non-file entry claims data");

    const want = await this.h.entry({ name, kind, size });
    this.deliver = kind === "file" && want;
    this.left = size;
    this.padFor = (BLOCK - (size % BLOCK)) % BLOCK;
    this.st = "body";
  }
}

// ---- path policy ---------------------------------------------------------------

export type PathVerdict =
  | {
    ok: true; rel: string; segs: string[]; wrapper?: string;
    /** Loaded by agents as an always-follow instruction (see isRuleFile). */ rule?: boolean;
    /** The project name as it was in the archive, when segs[1] is its normalized slug instead. */ renamedFrom?: string;
  }
  | { ok: false; why: "path" | "type" | "secret" };

export const ROOT_FILES: readonly string[] = [
  "identity-card.md", "awareness.md", "awareness-state.json", "awareness-archive.json",
  "insights-index.json", "feedback-log.json", "MANIFEST.md", "project-aliases.json",
];
/**
 * `ar project merge` keeps colliding items of a merged project aside under projects/<into>/_merged-from/<from>/<path>,
 * where <path> is the item's path inside its old project. Every per-project rule below (rule files, digests, raw
 * transcripts) is applied to that inner path, so a kept-aside file is judged exactly like the original.
 */
export const MERGED_FROM_SEGMENT = "_merged-from";
/**
 * Does segment `s` name the gated folder or file `name` (given in lower case)? Every gate that REFUSES a path or puts it
 * behind the rules opt-in compares this way: on a case-insensitive file system "Digest" or "_Merged-From" is the same
 * folder as its lower-case form. Allowlists (the projects/ and user/ roots, ROOT_FILES, the user-scope names) stay
 * exact, so a case variant of an allowed name is refused. The path itself is never changed.
 */
const segIs = (s: string | undefined, name: string): boolean => typeof s === "string" && s.toLowerCase() === name;
const isMergedFromSeg = (s: string | undefined): boolean => segIs(s, MERGED_FROM_SEGMENT);
/** projects/<slug>/... with a keep-aside prefix removed: projects/<slug>/_merged-from/<from>/<p...> → projects/<slug>/<p...>. */
function effectiveProjectSegs(segs: readonly string[]): readonly string[] {
  if (segs[0] === "projects" && isMergedFromSeg(segs[2])) return [segs[0], segs[1], ...segs.slice(4)];
  return segs;
}
export const ALLOWED_EXTENSIONS: readonly string[] = [".md", ".json", ".jsonl", ".txt"];

const MAX_SEGMENT = 255;
const MAX_TOTAL = 512;
const MAX_DEPTH = 16;
const WRAPPER_RE = /^agentrecall-[A-Za-z0-9_-]{1,64}$/;
const RESERVED_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
// eslint-disable-next-line no-control-regex
const BAD_CHARS_RE = /[\u0000-\u001f\u007f\\<>:"|?*]/;

/**
 * Files an agent loads as standing instructions at session start. They only come in when the user
 * ticks "also import always-follow rules":
 *  - projects/<slug>/corrections/**   active corrections (p0 = HARD RULES) and the _pending staging area
 *  - projects/<slug>/palace/behavior-policies.json   IF-THEN behaviour policies, loaded as rules
 *  - projects/<slug>/personal/**      the corrections-derived behavioural profile
 *  - identity-card.md                 the owner identity card, loaded first at every session_start
 *  - user/**                          user-scope rules for every project: user/habits.json and everything
 *                                     isUserFile admits in user/corrections/ and user/corrections/_pending/
 *                                     (records and their ledgers: .json, .jsonl, .md). Every user/ file is a
 *                                     rule file, the ledgers included, so the box decides the whole user scope.
 */
export function isRuleFile(segsIn: readonly string[]): boolean {
  const segs = effectiveProjectSegs(segsIn);
  // Case-insensitive (segIs): a gate never gets weaker for a case variant. user/ and identity-card.md are also
  // allowlisted exactly in classifyPath, so their variants never get this far there.
  if (segIs(segs[0], "user")) return true;
  if (segs.length === 1) return segIs(segs[0], "identity-card.md");
  if (segs[0] !== "projects") return false;
  return segIs(segs[2], "corrections") || segIs(segs[2], "personal")
    || (segIs(segs[2], "palace") && segs.length === 4 && segIs(segs[3], "behavior-policies.json"));
}

/** The user-scope directories an import may pass through, and nothing under user/ beyond them. */
const USER_DIRS: readonly string[] = ["user", "user/corrections", "user/corrections/_pending"];
/**
 * A file name core writes in the two user-scope corrections directories: records and pending rows (.json),
 * the ledgers _outcomes.jsonl, _rejected.jsonl, _pending/_rejected.jsonl, _pending/_resolved.jsonl (.jsonl)
 * and the generated _index.md (.md). Case-sensitive, lower case only; a dotfile never reaches here
 * (classifyPath refuses any segment starting with "."), and segmentOk already refused separators,
 * control characters, reserved names and a trailing dot or space.
 */
const USER_CORRECTIONS_FILE_RE = /^[^/]+\.(?:json|jsonl|md)$/;

/**
 * The user-scope files a memory has: user/habits.json, and a single-level file directly in
 * user/corrections/ or user/corrections/_pending/ ending in .json, .jsonl or .md (USER_CORRECTIONS_FILE_RE).
 * No deeper paths, no other names directly in user/, no other extensions. Anything else under user/ is not memory.
 */
function isUserFile(segs: readonly string[]): boolean {
  if (segs[0] !== "user") return false;
  if (segs.length === 2) return segs[1] === "habits.json";
  if (segs[1] !== "corrections") return false;
  if (segs.length === 3) return USER_CORRECTIONS_FILE_RE.test(segs[2]);
  return segs.length === 4 && segs[2] === "_pending" && USER_CORRECTIONS_FILE_RE.test(segs[3]);
}

/** Does a path segment stay safe on every common file system? */
function segmentOk(s: string): boolean {
  return s.length > 0 && s !== "." && s !== ".." && Buffer.byteLength(s) <= MAX_SEGMENT
    && !BAD_CHARS_RE.test(s) && !/[. ]$/.test(s) && !RESERVED_RE.test(s);
}

/**
 * Judges one archive path. `wrapper` is the top-level directory a download from this
 * server has (`agentrecall-<id>/`): it is stripped when present, and every entry of one
 * archive must agree on it.
 *  - `path`: unsafe or malformed (traversal, absolute, backslash, control character, too long/deep…);
 *  - `type`: a safe path that is not part of a memory (config.json, telemetry/, a dotfile, .bin…,
 *    the raw transcript tier projects/<slug>/journal/archive/raw/**);
 *  - `secret`: a file below projects/<slug>/ in a secret-named folder or with a secret-named
 *    file name (isSecretMemoryPath).
 * `isDir`: a directory entry is judged by its path syntax and only needs to lie on the way to an allowed path.
 */
export function classifyPath(raw: string, isDir: boolean, wrapper: string | undefined): PathVerdict & { wrapperSeen?: string } {
  let p = raw;
  if (p.endsWith("/")) {
    if (!isDir) return { ok: false, why: "path" };
    p = p.slice(0, -1);
  }
  if (p.length === 0 || Buffer.byteLength(p) > MAX_TOTAL || p.startsWith("/")) return { ok: false, why: "path" };
  let segs = p.split("/");
  if (segs.length > MAX_DEPTH + 1 || !segs.every(segmentOk)) return { ok: false, why: "path" };
  let w: string | undefined;
  if (WRAPPER_RE.test(segs[0]) && (segs.length > 1 || isDir)) {
    if (wrapper !== undefined && wrapper !== segs[0]) return { ok: false, why: "path" };
    w = segs[0];
    segs = segs.slice(1);
    if (segs.length === 0) return { ok: true, rel: "", segs: [], wrapper: w, wrapperSeen: w }; // the wrapper directory itself
  } else if (wrapper !== undefined) {
    return { ok: false, why: "path" }; // some entries wrapped, some not
  }
  if (segs.length > MAX_DEPTH) return { ok: false, why: "path" };
  if (segs.some((s) => s.startsWith("."))) return { ok: false, why: "type" };
  // A local project name outside the grammar is renamed, not dropped: AgentRecall → agentrecall,
  // foo.md → foo, a 96-char list-derived dir → its 64-byte prefix. `_`-prefixed dirs are store
  // infrastructure (_archived_*, _quarantine) and stay out. A rename that would land on an unsafe
  // segment is refused (it was safe before, it must be after).
  let renamedFrom: string | undefined;
  if (segs[0] === "projects" && segs.length > 1 && !PROJECT_RE.test(segs[1]) && !segs[1].startsWith("_")) {
    const slug = normalizeProjectSlug(segs[1]);
    if (!PROJECT_RE.test(slug) || !segmentOk(slug)) return { ok: false, why: "type" };
    renamedFrom = segs[1];
    segs = ["projects", slug, ...segs.slice(2)];
  }
  const rel = segs.join("/");
  const out = (ok: boolean): PathVerdict & { wrapperSeen?: string } =>
    ok ? { ok: true, rel, segs, wrapper: w, wrapperSeen: w, rule: isRuleFile(segs), ...(renamedFrom !== undefined ? { renamedFrom } : {}) } : { ok: false, why: "type" };
  if (isDir) return out(segs[0] === "projects" && (segs.length === 1 || PROJECT_RE.test(segs[1])) || segs.length === 0 || USER_DIRS.includes(rel));
  if (segs[0] === "user") return out(isUserFile(segs));
  if (segs.length === 1) return out(ROOT_FILES.includes(segs[0]));
  if (segs[0] !== "projects" || segs.length < 3 || !PROJECT_RE.test(segs[1])) return out(false);
  // A kept-aside file (projects/<slug>/_merged-from/<from>/<inner>) needs a slug-shaped <from> and an inner path,
  // and is judged on that inner path below.
  if (isMergedFromSeg(segs[2]) && (segs.length < 5 || !PROJECT_RE.test(segs[3]))) return out(false);
  const eff = effectiveProjectSegs(segs);
  // Exactly ONE keep-aside prefix is stripped. A nested one (…/_merged-from/a/_merged-from/b/…) would hide the inner
  // path from the digest, raw-transcript and rule-file gates below: refused (a merge never produces it).
  if (eff.some(isMergedFromSeg)) return out(false);
  if (segIs(eff[2], "digest")) return out(false); // digests carry ids that are joined into paths when read: never imported
  if (segIs(eff[2], "journal") && segIs(eff[3], "archive") && segIs(eff[4], "raw")) return out(false); // raw transcripts stay local
  const leaf = segs[segs.length - 1];
  const dot = leaf.lastIndexOf(".");
  if (!(dot > 0 && ALLOWED_EXTENSIONS.includes(leaf.slice(dot).toLowerCase()))) return out(false);
  // Below the project folder only: a project SLUG is a name the user chose, not a file of secrets.
  if (isSecretMemoryPath(segs.slice(2)) || isSecretMemoryPath(eff.slice(2))) return { ok: false, why: "secret" };
  return out(true);
}
