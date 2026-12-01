/**
 * archive-write.ts — the lossless, mechanical, judgment-free transcript tier
 * (Wave 2). Written on EVERY session end, BEFORE any capture/summary logic, so
 * a session can never be "lost" just because nothing was captured.
 *
 * Hard invariants (privacy + safety):
 *  - LOCAL-ONLY. This module MUST NOT import journal-write or syncToSupabase.
 *    The raw tier never leaves the machine. (Verified by a structural test.)
 *  - SECRET-SCRUBBED AT WRITE (B2, owner decision 2026-11-27 — reverses the
 *    P0-a 2026-08-18 "byte-identical on disk" decision for SECRETS ONLY).
 *    The transcript is written verbatim EXCEPT that secrets (content-guard's
 *    local secret tables: key prefixes, KV/URL/bearer values, JWT, AWS
 *    AKIA/ASIA, base64-embedded keys, prose passwords) are replaced by
 *    placeholders via scrubSecretsStrict(…, "jsonl") — JSONL-aware, so every record that
 *    parsed still parses. Nothing else is touched at write time: prompt-
 *    injection tags, PII and high-entropy identifiers stay (the read
 *    boundary still scrubs injection and is kept as defence in depth). A
 *    transcript with no secret is written byte-identical. The frontmatter
 *    records `secretsRedacted: <n>`. Raw dumps written before B2 can be
 *    backfilled with scrubRawArchives (`ar hygiene --scrub-raw`).
 *  - NEVER throws to the caller. Any failure returns { path:"", bytes:0 } so a
 *    crash here can never break the Stop turn. A scrubber failure keeps the
 *    dump (the "never lost" floor) but NEVER writes unscanned text: the
 *    transcript is re-scanned line by line, each line on its own, and a line
 *    that still cannot be scanned is replaced by a fixed stub (fix round 1).
 *    The dump is marked `secretsRedacted: scan-failed` and the failure is
 *    recorded in hook-health.
 *  - sessionId is UNTRUSTED (arrives from hook stdin) → MUST pass through
 *    sanitizeSlug before any path.join (MCP-security rule).
 *  - Idempotent on the session UUID: a second call for the same session is a
 *    no-op (returns bytes:0) and never overwrites the original dump.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { archiveRawDir, sanitizeSlug, unclaimedSessionDir, PROJECTS_DIRNAME, UNCLAIMED_DIRNAME } from "./paths.js";
import { isValidProjectSlug } from "./project.js";
import { ensureDir, todayISO, writeJsonAtomic, writeTextAtomicPrivate } from "./fs-utils.js";
import { writeMemoryProtocol } from "./memory-protocol.js";
import { ensureStoreManifest } from "./store-manifest.js";
import { getRoot } from "../types.js";
import { recordHookFailure } from "./hook-health.js";
import { scrubSecretsStrict, type SecretScanResult, type SecretScrubFormat } from "./content-guard.js";

export interface ArchiveSessionInput {
  project: string;
  /** UNTRUSTED — sanitized before use. The dedup key (session UUID). */
  sessionId: string;
  /** The transcript file path, recorded in frontmatter for provenance only. */
  transcriptPath?: string;
  /** The transcript bytes (head+tail). Written in full (no truncation), secrets scrubbed (B2). */
  rawTranscript: string;
  /** Optional one-line human summary (first user message), for the index line. */
  summary?: string;
  /** agent-resume §1.8: inferred end reason → frontmatter `endReason`. */
  endReason?: string;
  /** agent-resume §1.6: archive revision of this sid; > 1 writes `<date>--<sid>--r<rev>.md` (never overwrites). */
  revision?: number;
}

export interface ArchiveSessionResult {
  /** Absolute path of the written (or pre-existing) raw file; "" on failure. */
  path: string;
  /** Length of the (secret-scrubbed) transcript body written; 0 if idempotent no-op or on failure. */
  bytes: number;
}

type Scrubber = (content: string, format: SecretScrubFormat) => SecretScanResult;
let scrubberOverride: Scrubber | null = null;

/** TEST SEAM ONLY: replace the scrubber archiveSession uses (null restores the real one). */
export function __setArchiveScrubberForTests(fn: Scrubber | null): void {
  scrubberOverride = fn;
}

const scrubber = (): Scrubber => scrubberOverride ?? scrubSecretsStrict;

/** Stands in for a transcript line that could not be secret-scanned (never written raw). */
const UNSCANNED_LINE_STUB = "[AgentRecall: line removed — it could not be secret-scanned]";

/** Does this line hold one complete JSON record? */
function isJsonLine(line: string): boolean {
  const t = line.trim();
  if (t === "" || (t[0] !== "{" && t[0] !== "[")) return false;
  try {
    JSON.parse(t);
    return true;
  } catch {
    return false;
  }
}

/**
 * Fallback when the whole-transcript scan throws: every JSON record is scanned
 * on its own, and every run of consecutive non-JSON lines (cut lines, the
 * head/tail separator, a pasted multi-line PEM) is scanned as ONE text block,
 * so a secret spread over several lines is still seen whole (fix round 2).
 * A record or block that still throws is replaced by UNSCANNED_LINE_STUB.
 * Never returns unscanned text.
 */
function scrubLineByLine(raw: string): string {
  const scrub = scrubber();
  const out: string[] = [];
  let block: string[] = [];
  const safe = (text: string, format: SecretScrubFormat): string => {
    try {
      return scrub(text, format).content;
    } catch {
      return UNSCANNED_LINE_STUB;
    }
  };
  const flush = (): void => {
    if (block.length === 0) return;
    out.push(safe(block.join("\n"), "text"));
    block = [];
  };
  for (const line of raw.split("\n")) {
    if (isJsonLine(line)) {
      flush();
      out.push(safe(line, "jsonl"));
    } else {
      block.push(line);
    }
  }
  flush();
  return out.join("\n");
}

function buildFrontmatter(meta: {
  project: string;
  sessionId: string;
  savedAt: string;
  source: string;
  transcriptPath?: string;
  /** Count of secrets replaced at write time, or "scan-failed" (written unscrubbed). */
  secretsRedacted: number | "scan-failed";
  endReason?: string;
}): string {
  const lines = [
    "---",
    `project: ${meta.project}`,
    `sessionId: ${meta.sessionId}`,
    `savedAt: ${meta.savedAt}`,
    `source: ${meta.source}`,
    `secretsRedacted: ${meta.secretsRedacted}`,
  ];
  if (meta.endReason && /^[a-z_:]{1,60}$/.test(meta.endReason)) lines.push(`endReason: ${meta.endReason}`);
  if (meta.transcriptPath) {
    // JSON-encode to neutralize any newline/colon in the untrusted path.
    lines.push(`transcriptPath: ${JSON.stringify(meta.transcriptPath)}`);
  }
  lines.push("---", "");
  return lines.join("\n");
}

/**
 * Append a single line to journal/archive/index.md. Best-effort; swallows errors.
 */
function appendIndexLine(rawDir: string, line: string): void {
  try {
    // rawDir = .../journal/archive/raw ; index.md lives one level up.
    // fix5 (2026-09-11): takes the ALREADY-RESOLVED raw dir (normal or
    // staged) instead of re-deriving it from the slug, so the index line
    // always lands next to the dump it describes.
    const indexPath = path.join(path.dirname(rawDir), "index.md");
    ensureDir(path.dirname(indexPath));
    fs.appendFileSync(indexPath, line + "\n", "utf-8");
  } catch (err) {
    // index is a convenience; failure must not abort the archive write.
    // F5 depth (2026-08-12, followups wave): this catch used to swallow with
    // zero trace — recordHookFailure is never-throws, so reporting it changes
    // nothing about the swallow itself, only its visibility.
    recordHookFailure("archive-session-index", err);
  }
}

/**
 * Write a verbatim, lossless dump of a session under journal/archive/raw/.
 * Mechanical and judgment-free: no min-length gate, no summarization, no sync.
 */
export function archiveSession(input: ArchiveSessionInput): ArchiveSessionResult {
  try {
    if (typeof input.rawTranscript !== "string") {
      // Defensive: a non-string body would throw on .length / write below.
      return { path: "", bytes: 0 };
    }

    const slug = sanitizeSlug(input.project); // also hardens the project name
    const sid = sanitizeSlug(input.sessionId); // UNTRUSTED → sanitize first

    // fix5 (2026-09-11) — creation-invariant gate for the lossless tier. An
    // invalid project slug (the hook-end literal-"auto" class: F1 guess
    // failed at confidence 0) must never materialize
    // projects/<garbage>/journal/archive/raw — the verbatim dump routes to
    // the SAME relative shape under `_unclaimed/<sessionId>/` instead, so
    // the lossless "never lost" floor is fully preserved and a later claim
    // can move the whole staged session wholesale. Keyed on the ARCHIVED
    // session's own id (this function has it), matching the staging
    // convention every other _unclaimed writer uses.
    const staged = !isValidProjectSlug(input.project);
    const dir = staged
      ? path.join(unclaimedSessionDir(input.sessionId), "journal", "archive", "raw")
      : archiveRawDir(slug);
    ensureDir(dir);

    const rev = typeof input.revision === "number" && input.revision > 1 ? `--r${Math.floor(input.revision)}` : "";
    const dest = path.join(dir, `${todayISO()}--${sid}${rev}.md`);

    // Idempotent on the session UUID: never overwrite an existing dump.
    if (fs.existsSync(dest)) {
      return { path: dest, bytes: 0 };
    }

    // B2: secrets out BEFORE the bytes touch disk. scrubSecretsStrict throws
    // on an internal error; then the dump is still written (see the header)
    // but scanned line by line, unscannable lines stubbed — never raw.
    let body: string;
    let secretsRedacted: number | "scan-failed";
    try {
      const scrubbed = scrubber()(input.rawTranscript, "jsonl");
      body = scrubbed.content;
      secretsRedacted = scrubbed.redactedCount;
    } catch (err) {
      recordHookFailure("archive-session-scrub", err);
      body = scrubLineByLine(input.rawTranscript);
      secretsRedacted = "scan-failed";
    }

    const savedAt = new Date().toISOString();
    const frontmatter = buildFrontmatter({
      project: slug,
      sessionId: sid,
      savedAt,
      source: "hook-archive",
      transcriptPath: input.transcriptPath,
      secretsRedacted,
      endReason: input.endReason,
    });

    // Atomic write: tmp + rename so a partial dump never appears as complete.
    const tmp = dest + ".tmp." + process.pid;
    fs.writeFileSync(tmp, frontmatter + body, "utf-8");
    fs.renameSync(tmp, dest);

    // One append-only index line (lands next to the dump — normal or staged).
    const summary = (input.summary ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
    appendIndexLine(dir, `${todayISO()} ${sid} ${summary}`.trimEnd());

    // Seed the consume marker if absent (the dreaming loop advances it).
    const consumed = path.join(dir, ".consumed.json");
    if (!fs.existsSync(consumed)) {
      writeJsonAtomic(consumed, { lastConsumedOffset: 0, lastConsumedAt: null });
    }

    // Write the self-describing protocol docs once each: the per-project
    // MEMORY-PROTOCOL.md and its store-root sibling MANIFEST.md. Same
    // lifecycle point, same write-once/best-effort contract — a cold agent
    // dropped into a bare copy of the store needs both to orient itself.
    // fix5: SKIPPED for a staged dump — writeMemoryProtocol(slug) writes
    // projects/<slug>/MEMORY-PROTOCOL.md, which would re-materialize exactly
    // the junk dir this gate just refused to create. The root MANIFEST.md is
    // project-agnostic and still written.
    if (!staged) writeMemoryProtocol(slug);
    ensureStoreManifest(getRoot());

    return { path: dest, bytes: body.length };
  } catch (err) {
    // NEVER throw into the Stop turn.
    // F5 depth (2026-08-12, followups wave): this was a complete silent
    // swallow — the lossless archive tier could fail on every session with
    // zero trace anywhere. recordHookFailure never throws, so this changes
    // nothing about the return-value contract (still {path:"",bytes:0}),
    // only whether the failure is now visible in hook-health.
    recordHookFailure("archive-session", err);
    return { path: "", bytes: 0 };
  }
}

// ---------------------------------------------------------------------------
// B2b — backfill: scrub raw dumps written before write-time scrubbing existed
// ---------------------------------------------------------------------------

export interface RawScrubOptions {
  /** Store root (explicit, like hygiene.ts — never the process-global root implicitly). */
  root: string;
  /** false (default) = dry-run: count only, write nothing. */
  apply?: boolean;
  /** Limit to one project directory (matched against directory NAMES, never joined into a path). */
  project?: string;
}

/** Counts only — never a path, a label or a value of a secret. */
export interface RawScrubReport {
  apply: boolean;
  /** Raw dump files read. */
  scanned: number;
  /** Files that still hold at least one secret. */
  withSecrets: number;
  /** Secrets found across those files. */
  redactions: number;
  /** Files rewritten in place (apply only). */
  rewritten: number;
  /** Files that could not be read, scanned or written (left untouched). */
  errors: number;
}

const RAW_DUMP_RE = /^\d{4}-\d{2}-\d{2}--[A-Za-z0-9._-]+\.md$/;

function safeDirNames(dir: string): string[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

/** Every journal/archive/raw dir in the store: projects/<slug>/… and the staged _unclaimed/<sid>/…. */
function rawDirsUnder(root: string, project?: string): string[] {
  const dirs: string[] = [];
  const projectsDir = path.join(root, PROJECTS_DIRNAME);
  for (const name of safeDirNames(projectsDir)) {
    if (project !== undefined && name.toLowerCase() !== project.toLowerCase()) continue;
    dirs.push(path.join(projectsDir, name, "journal", "archive", "raw"));
  }
  if (project === undefined) {
    const unclaimed = path.join(root, UNCLAIMED_DIRNAME);
    for (const name of safeDirNames(unclaimed)) dirs.push(path.join(unclaimed, name, "journal", "archive", "raw"));
  }
  return dirs;
}

/** Split `---\n…\n---\n` frontmatter from the body; no frontmatter → "" + whole text. */
function splitFrontmatter(text: string): { fm: string; body: string } {
  if (!text.startsWith("---\n")) return { fm: "", body: text };
  const end = text.indexOf("\n---\n", 3);
  if (end < 0) return { fm: "", body: text };
  return { fm: text.slice(0, end + 5), body: text.slice(end + 5) };
}

/** Add `n` to the frontmatter's secretsRedacted count (insert the line when absent). */
function bumpSecretsRedacted(fm: string, n: number): string {
  if (!fm) return fm;
  const re = /^secretsRedacted: (\d+|scan-failed)$/m;
  const m = re.exec(fm);
  if (m) {
    const prev = m[1] === "scan-failed" ? 0 : Number(m[1]);
    return fm.replace(re, `secretsRedacted: ${prev + n}`);
  }
  return fm.replace(/\n---\n$/, `\nsecretsRedacted: ${n}\n---\n`);
}

/**
 * scrubRawArchives — the `ar hygiene --scrub-raw` backfill. DRY-RUN unless
 * `apply`: reads every raw dump, counts the secrets the write-time scrub
 * would have removed, and (apply only) rewrites dirty files in place —
 * atomic tmp + rename, frontmatter kept, `secretsRedacted` bumped. Clean
 * files are never rewritten. Fail-closed per file: a file that cannot be
 * scanned is counted as an error and left untouched. Never throws; the
 * report holds counts only.
 */
export function scrubRawArchives(opts: RawScrubOptions): RawScrubReport {
  const report: RawScrubReport = { apply: opts.apply === true, scanned: 0, withSecrets: 0, redactions: 0, rewritten: 0, errors: 0 };
  for (const dir of rawDirsUnder(opts.root, opts.project)) {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue; // no raw dir for this project
    }
    for (const name of names) {
      if (!RAW_DUMP_RE.test(name)) continue;
      const file = path.join(dir, name);
      try {
        if (!fs.lstatSync(file).isFile()) continue; // never follow a link
        const text = fs.readFileSync(file, "utf-8");
        report.scanned++;
        const { fm, body } = splitFrontmatter(text);
        const r = scrubSecretsStrict(body, "jsonl");
        if (r.redactedCount === 0) continue;
        report.withSecrets++;
        report.redactions += r.redactedCount;
        if (!report.apply) continue;
        // Unique tmp + retried rename + tmp removed on failure (shared helper).
        writeTextAtomicPrivate(file, bumpSecretsRedacted(fm, r.redactedCount) + r.content);
        report.rewritten++;
      } catch {
        report.errors++;
      }
    }
  }
  return report;
}
