/**
 * legacy-hooks-361.ts — the 3.6.1 `ar hook-start` and `ar hook-end` bodies, VERBATIM from the 3.6.1 release
 * (f29bb56, packages/cli/src/index.ts), re-indented into functions (decision #80, owner-delegated scope): the
 * agent-resume features are POSIX-only in this release, so on Windows the CLI keeps the exact 3.6.1 hook behaviour —
 * the global `.hook-start-lock` / `.hook-end-lock`, archive + session card + recency + WM delete at the first Stop, no
 * action log, no finalizer, no resume briefing or RESUMABLE pointer. Only the wiring changed (`core` and `project` are
 * parameters). Do not edit the bodies; delete this file once resume ships on Windows.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

type Core = typeof import("agent-recall-core");

/** 3.6.1 `ar hook-start` (Windows). */
export async function hookStart361(core: Core, project: string | undefined): Promise<void> {
  // Fires once per session via SessionStart hook.
  // Loads context and surfaces watch_for warnings for the agent.
  // Uses a per-session lock file to avoid double-firing.
  // Root-fix (2026-08-12, followups wave): was os.homedir()+".agent-recall"
  // literal — same bypass class as supabase/sync.ts's logSyncError fix
  // (2026-07-31). core.getRoot() honors AGENT_RECALL_ROOT/setRoot()/--root
  // and falls back to the identical os.homedir()/.agent-recall default, so
  // this is a pure superset fix.
  const lockDir = core.getRoot();
  const lockFile = path.join(lockDir, ".hook-start-lock");
  // Cards v1 (G1): stdin session_id → CLAUDE_CODE_SESSION_ID → CLAUDE_SESSION_ID → SESSION_ID.
  const startPayload = await core.readHookStdin();
  const sessionId = core.resolveHookSessionId(startPayload);
  const lockKey = core.hookLockKey(sessionId); // nosid-<UTC hour> only without any id
  // Claude Code re-fires SessionStart with the SAME session_id after compaction/clear
  // (source "compact"/"clear"): the context window was emptied, so re-inject (the lock is still rewritten).
  const reinject = startPayload["source"] === "compact" || startPayload["source"] === "clear";

  try {
    if (!reinject && fs.existsSync(lockFile) && fs.readFileSync(lockFile, "utf-8").trim() === lockKey) {
      // Already ran this session — silent exit
      process.exit(0);
    }
    fs.writeFileSync(lockFile, lockKey, "utf-8");
  } catch { /* non-blocking */ }

  try {
    // v3.4.42 working-memory wave: `sessionId` (resolved above via
    // core.resolveHookSessionId — stdin `session_id`, then the env vars)
    // is this session's own Claude Code session id, passed so
    // session-start.ts's WM "live" line can exclude THIS session's own
    // working-memory file from the cross-window signal (see
    // SessionStartInput.sid's doc comment for the graceful-degradation
    // contract when it's undefined).
    // Cards v2 (G6): hook-start injects the cards payload (owner card, HARD RULES, state card) by default;
    // AGENT_RECALL_SESSION_START_MODE=full restores every section. Anything else falls back to cards, loudly.
    const modeEnv = (process.env["AGENT_RECALL_SESSION_START_MODE"] ?? "").trim().toLowerCase() || "cards"; // blank = default, no warning
    const mode: "cards" | "full" = modeEnv === "full" ? "full" : "cards";
    if (modeEnv !== "cards" && modeEnv !== "full") process.stderr.write(`[AgentRecall hook-start] AGENT_RECALL_SESSION_START_MODE=${modeEnv} is not cards|full — using cards\n`);
    const result = await core.sessionStart({ project, sid: sessionId, mode });
    // Cards v2 (G6): the text is the shared core renderer — the same sections, cap, fence and order as the
    // MCP terse payload and the SDK's fencedText, so the three surfaces cannot drift again. The F5 hook-health
    // banner is a COMPUTED diagnostic, not memory: it is the renderer's `preamble`, printed before the fence
    // (its pre-existing contract: literal FIRST line of stdout, continuity-wave.test.mjs). The semantic-prefetch
    // block is this host's own extra and rides inside the fence as `extraLines` (full mode only).
    const preamble: string[] = [];
    try {
      const health = core.readHookHealth();
      if (health.failures_24h > 0) {
        preamble.push(`⚠️ AgentRecall: ${health.failures_24h} hook failure${health.failures_24h === 1 ? "" : "s"} (24h) — memory may not be persisted → run 'ar health'`);
      }
    } catch { /* non-blocking — health line is best-effort */ }

    const extraLines: string[] = [];
    if (mode === "full") try { // the renderer shows extras in full mode only — skip the read in cards mode
      // Semantic prefetch from last session — routed through projectSubPath so the READ resolves the same
      // case-fold-reused path the WRITE (hook-end prefetch) uses (fix5, 2026-09-11); honors getRoot().
      const prefetchFile = core.projectSubPath(project ?? "auto", "semantic-prefetch.json");
      if (fs.existsSync(prefetchFile)) {
        const prefetchData = JSON.parse(fs.readFileSync(prefetchFile, "utf-8")) as {
          generated: string;
          results?: Array<{ source: string; title: string }>;
        };
        const age = Date.now() - new Date(prefetchData.generated).getTime();
        // Only show if < 24 hours old
        if (age < 86400000 && prefetchData.results && prefetchData.results.length > 0) {
          extraLines.push("🔍 Pre-loaded semantic context:");
          for (const r of prefetchData.results.slice(0, 3)) {
            extraLines.push(`   [${r.source}] ${r.title.slice(0, 70)}`);
          }
        }
      }
    } catch { /* non-blocking */ }

    // P1 fence (TOW2-388): everything retrieved/stored (cards, corrections, insights, journal excerpts, room
    // topics, cross-project titles, prefetch titles) is fenced as ONE block by the renderer; `preamble`
    // stays outside and first.
    process.stdout.write(core.renderSessionStart(result, { preamble, extraLines, abTag: false }) + "\n\n"); // abTag: hook-start never printed the A/B arm
  } catch (e) {
    // Never block the session — fail silently
    core.recordHookFailure("hook-start", e);
    process.stderr.write(`[AgentRecall hook-start] ${String(e)}\n`);
  }

  // ---- Working-memory orphan rescue (v3.4.42 working-memory wave) ----
  // AFTER the render above, best-effort: a session that crashed/was
  // `kill -9`'d with no hook-end ever firing leaves a WM file behind
  // forever otherwise. Run on EVERY hook-start (not just this session's
  // own) so a crashed OTHER window's data gets rescued into a searchable
  // card the next time ANY session starts.
  //
  // Train C (C-2, 2026-08-12 wave): the sweep itself now lives in core
  // (`rescueOrphanedWorkingMemory`, storage/working-memory.ts) so BOTH
  // this CLI hook AND core's own `sessionStart()` (called by the MCP
  // `session_start` tool, reached by hook-less hosts too) invoke the
  // SAME implementation — single source, no duplicate sweep logic.
  // Defensive try/catch kept here even though the callee's own contract
  // is never-throw, matching this file's established convention for
  // best-effort core calls (see the hook-ambient `wmAppend` call site).
  try {
    core.rescueOrphanedWorkingMemory();
  } catch (e) {
    core.recordHookFailure("wm-orphan-rescue", e);
    process.stderr.write(`[AgentRecall hook-start wm-rescue] ${String(e)}\n`);
  }

}

/** 3.6.1 `ar hook-end` (Windows). */
export async function hookEnd361(core: Core, project: string | undefined): Promise<void> {
  // Fires at session Stop via Stop hook.
  //
  // Wave 2 (two-tier memory): FIRST do a mechanical, lossless, judgment-free
  // verbatim archive of the session — UNCONDITIONALLY, before any capture/
  // summary short-circuit, so a session can never be "lost" just because
  // nothing was captured. THEN run the existing capture→summary path, but
  // defer palace consolidation to the async dreaming queue.
  //
  // Per-session lock (mirrors hook-start) prevents double-fire within the
  // same session. Every failure path exits 0 — never crash into the Stop turn.

  // ---- read stdin first (mirror hook-correction / hook-ambient / hook-pretool)
  const stop = await core.readHookStdin();
  const transcriptPath = typeof stop.transcript_path === "string" ? stop.transcript_path : undefined;
  const resolvedSid = core.resolveHookSessionId(stop);
  const endToday = new Date().toISOString().slice(0, 10);
  // Dedup key = transcript filename UUID (collision-free), else the resolved
  // session id (stdin session_id → CLAUDE_CODE_SESSION_ID → CLAUDE_SESSION_ID
  // → SESSION_ID; Cards v1 G1), else date (last resort — may collide same-day).
  const sid = (transcriptPath ? path.basename(transcriptPath, ".jsonl") : "") || resolvedSid || endToday;

  const endLockKey = `${sid}-end`;
  // Root-fix (2026-08-12, followups wave): flagged by review as the same
  // bypass class as logSyncError (2026-07-31) — see hook-start's lockDir
  // above for the full rationale.
  const endLockFile = path.join(core.getRoot(), ".hook-end-lock");

  // Continuity wave (2026-07-31) — F1 unified naming: ONE resolution shared
  // by BOTH the raw-archive path (below) and the journal-summary path
  // further down. Set inside the archive try-block once resolveSessionProject
  // runs; the journal-summary path falls back to `project ?? "auto"` when
  // this is still undefined (e.g. the archive block bailed out early —
  // ambiguous multi-session skip, unreadable transcript, etc.) so that
  // path never silently uses a DIFFERENT guess than the archive did.
  let unifiedProjectSlug: string | undefined;

  try {
    if (fs.existsSync(endLockFile) && fs.readFileSync(endLockFile, "utf-8").trim() === endLockKey) {
      process.exit(0);
    }
    fs.writeFileSync(endLockFile, endLockKey, "utf-8");
  } catch { /* non-blocking */ }

  // ---- MECHANICAL ARCHIVE — unconditional, zero dependence on captures ----
  try {
    const { readTranscriptByPath, readTodaySessions, resolveSessionProject } = await import("./utils/transcript-reader.js");
    // Resolve the transcript for THIS session. Prefer the explicit path.
    // Without it, identify the session by id — NEVER blindly take the newest:
    // with multiple windows open that would archive another session's bytes
    // under this key and corrupt the archive. Only use "newest" when it is
    // unambiguous (exactly one session today); otherwise skip + log.
    let resolvedPath: string | undefined = transcriptPath;
    let skippedAmbiguous = false;
    if (!resolvedPath) {
      const today = readTodaySessions();
      const wantId = resolvedSid ?? "";
      const byId = wantId ? today.find((s) => s.sessionId === wantId) : undefined;
      if (byId) {
        resolvedPath = byId.file;
      } else if (today.length === 1) {
        resolvedPath = today[0].file; // unambiguous
      } else if (today.length > 1) {
        process.stderr.write(
          `[AgentRecall hook-end] no transcript_path and ${today.length} sessions today with no id match — skipping archive to avoid archiving the wrong session\n`,
        );
        skippedAmbiguous = true;
      }
    }

    // ---- P3: agent-intent backstop scan ----
    // Best-effort, bounded, try/catch — MUST NOT throw into the Stop hook.
    // If the agent's last few assistant messages express a durable save intent
    // (saveTriggerKind === 'explicit-save'), force the archive even when the
    // normal resolution would skip (ambiguous multi-session, no explicit path).
    // Uses the stdin transcript_path as a last-resort fallback in the skip case.
    try {
      const scanPath = resolvedPath ?? (skippedAmbiguous ? transcriptPath : undefined);
      if (scanPath) {
        const { saveTriggerKind } = await import("agent-recall-core");
        const scanSrc = readTranscriptByPath(scanPath);
        if (scanSrc && typeof scanSrc.rawTail === "string") {
          // Extract the last 3 assistant messages from the tail (bounded).
          const SCAN_LIMIT = 3;
          const tailLines: unknown[] = [];
          for (const line of scanSrc.rawTail.split("\n").filter(Boolean)) {
            try { tailLines.push(JSON.parse(line)); } catch { /* skip malformed */ }
          }
          const assistantTexts: string[] = [];
          for (let i = tailLines.length - 1; i >= 0 && assistantTexts.length < SCAN_LIMIT; i--) {
            const rec = tailLines[i] as Record<string, unknown> | null;
            if (!rec || rec.type !== "assistant") continue;
            const msg = rec.message as Record<string, unknown> | undefined;
            const content = msg?.content;
            if (!Array.isArray(content)) continue;
            const prose = content
              .filter((c) => (c as Record<string, unknown>).type === "text")
              .map((c) => String((c as Record<string, unknown>).text ?? ""))
              .join(" ")
              .trim();
            if (prose) assistantTexts.push(prose);
          }
          const agentIntentDetected = assistantTexts.some(
            (t) => saveTriggerKind(t) === "explicit-save",
          );
          if (agentIntentDetected) {
            process.stderr.write("[AgentRecall hook-end] agent save-intent detected — ensuring archive fires\n");
            // Force the resolved path when we were in the skip-due-to-ambiguity case.
            if (!resolvedPath && scanPath) {
              resolvedPath = scanPath;
            }
          }
        }
      }
    } catch { /* intent scan is best-effort — never surface into Stop turn */ }

    // Read the actual transcript file (gives a verbatim rawTail). Key the
    // archive on the file's own UUID so content and key always agree.
    const src = resolvedPath ? readTranscriptByPath(resolvedPath) : null;
    if (src && resolvedPath && typeof src.rawTail === "string") {
      // resolvedPath is narrowed to string here; its basename IS the session UUID.
      const archiveSid = path.basename(resolvedPath, ".jsonl");

      // ---- Continuity wave (2026-07-31): ONE unified project resolution ----
      // F1's resolveSessionProject() replaces the old split-brain guess
      // (raw-archive path used src.projectGuess; the journal-summary path
      // below used to re-derive its own value from `project ?? "auto"`
      // independently — the exact split-brain bug this wave fixes). Computed
      // ONCE here and reused by archiveSession, enqueueConsolidation, the
      // session card, the recency-index append, AND the journal-summary
      // path further down (`resolvedProj`) — a single source of truth for
      // "what project does this session belong to". An explicit `--project`
      // override always wins over the guess (never overridden by it).
      const resolved = resolveSessionProject(src.headText ?? "", src.tailText ?? "");
      const proj = project ?? resolved.slug;
      // Confidence is only meaningful for a GUESS — an explicit --project
      // override is maximal certainty (human-specified), not a guess.
      const projConfidence = project ? 1 : resolved.confidence;
      // Shared with the journal-summary path below — the single-namer fix.
      unifiedProjectSlug = proj;

      core.archiveSession({
        // fix5 (2026-09-11): archiveSession self-gates — an invalid slug
        // (F1 guess failed at confidence 0 ⇒ the literal "auto", now
        // deny-listed) routes the verbatim dump to _unclaimed/<sid>/
        // instead of materializing projects/auto/journal/archive/raw.
        project: proj,
        sessionId: archiveSid,
        transcriptPath: resolvedPath,
        rawTranscript: src.rawTail,
        summary: src.firstUserMessage ?? undefined,
      });
      // fix5: never enqueue a consolidation job for an unresolved slug —
      // the drain step (consolidate-async below) scaffolds a palace for
      // job.project, which for "auto"-class slugs re-materializes exactly
      // the junk dir the archive gate above just refused to create.
      // (consolidate-async also skips invalid slugs defensively, for
      // jobs enqueued before this fix.)
      if (core.isValidProjectSlug(proj)) {
        await core.enqueueConsolidation({ project: proj, sessionId: archiveSid, reason: "hook-end archive" });
      }

      // ---- F3 unconditional session card + F2 recency append ----
      // The raw archive above has ALREADY succeeded by this point — it is
      // the last-resort, must-never-be-lost layer. Everything below is an
      // additive, best-effort distillation on top of it: any failure here
      // must never look like the archive itself failed, and must never
      // throw into the outer catch/Stop turn (own try/catch + fail-loud
      // recording via recordHookFailure, F5).
      try {
        const card = core.buildSessionCard({
          rawHead: src.headText ?? "",
          // Use the F1b-fixed, tail-biased dump (not the narrower default
          // tail sample) — this is exactly the sample engineered to
          // preserve the session's true ending, where decisions/next-steps
          // live, so the card's "last exchange"/decisions/nextStep
          // extraction gets the highest-fidelity tail available.
          rawTail: src.rawTail,
          meta: {
            sid: archiveSid,
            slug: proj,
            slugConfidence: projConfidence,
            slugCandidates: resolved.candidates,
            date: endToday,
          },
        });
        // fix5 (2026-09-11): writeSessionCard self-gates — an invalid
        // slug or a zero-confidence resolution stages the card into
        // _unclaimed/<sid>/ and returns slug "_unclaimed". The recency
        // ledger must record where the card ACTUALLY lives (the same
        // ledger-vs-disk parity rule Train C fixed for the rescue path),
        // so the append below keys off the write result, falling back to
        // `proj` only when the write failed outright (empty slug).
        const written = core.writeSessionCard(card);
        core.appendRecentSession({
          ts: new Date().toISOString(),
          sid: archiveSid,
          slug: written.slug || proj,
          slug_confidence: projConfidence,
          title: card.title,
          next_step: card.nextStep[0],
          artifact_count: card.artifacts.length,
        });
        // v3.4.42 working-memory wave — "sleep consolidation": the session
        // reached a normal, successful hook-end (card + recency both
        // written above), so its minutes-level working-memory file is no
        // longer needed — natural forgetting by design, not an archive.
        // Deliberately INSIDE this try block: if the card/recency write
        // above threw, we must NOT delete the only remaining record of
        // this session — leaving WM intact lets orphan rescue recover it
        // later instead.
        core.wmDelete(archiveSid);
      } catch (e) {
        core.recordHookFailure("hook-end-card", e);
        process.stderr.write(`[AgentRecall hook-end card] ${String(e)}\n`);
      }
    }
  } catch (e) {
    // Archive must never break the Stop turn.
    core.recordHookFailure("hook-end-archive", e);
    process.stderr.write(`[AgentRecall hook-end archive] ${String(e)}\n`);
  }

  // ---- Wave 4: agent-craft outbox auto-consumption (safe mode, Windows) ----
  try {
    const craft = await core.autoIngestCraftOutbox(process.env);
    if (craft.status === "ingested" && craft.summary) {
      const s = craft.summary;
      const newWrites = s.delivered + s.violated_weak + s.violated_adjudicated + s.pending_proposals;
      if (newWrites > 0 || s.independent_downgraded > 0 || s.deferred_budget > 0) {
        process.stderr.write(
          `[AgentRecall hook-end craft-ingest] delivered=${s.delivered} weak=${s.violated_weak} ` +
          `pending=${s.pending_proposals} downgraded=${s.independent_downgraded} deferred=${s.deferred_budget} ` +
          `duplicates=${s.duplicates} invalid=${s.invalid}\n`,
        );
      }
    } else if (craft.status === "busy") {
      process.stderr.write(`[AgentRecall hook-end craft-ingest] busy: craft-ingest lock held by another process — retried next session\n`);
    } else if (craft.status === "error") {
      core.recordHookFailure("hook-end-craft-ingest", new Error(craft.error ?? "unknown error"));
      process.stderr.write(`[AgentRecall hook-end craft-ingest] error: ${craft.error ?? "unknown error"}\n`);
    }
  } catch (e) {
    core.recordHookFailure("hook-end-craft-ingest", e);
    try { process.stderr.write(`[AgentRecall hook-end craft-ingest] ${String(e)}\n`); } catch { /* never surface */ }
  }

  // ---- existing capture→summary path (now deferred + stub dropped) ----
  try {
    const today = endToday;

    // Only write a journal summary if there's actual capture data from this
    // session. The 60-char "Auto-saved:" stub is DROPPED (Wave 2) — the
    // verbatim archive above is the floor; the summary is additive.
    //
    // Continuity wave (2026-07-31) — F1 unified naming: this used to
    // independently fall back to bare `project ?? "auto"`, ignoring
    // whatever the raw-archive path above resolved via
    // resolveSessionProject() — the exact split-brain bug where one
    // session's data landed in two different project directories.
    // `unifiedProjectSlug` (set above, if the archive block ran and
    // resolved a slug) is now the SAME resolution the archive used;
    // `project ?? "auto"` remains the fallback only when the archive
    // block never ran/resolved (e.g. ambiguous-session skip).
    // Root-fix (2026-08-12, followups wave): was a hand-rolled os.homedir()
    // join — bypassed BOTH getRoot() (AGENT_RECALL_ROOT/--root) AND the
    // case-fold-safe EXISTING-DIR resolution that core.journalDir() applies
    // (resolveProjectDirName + assertInsideRoot). Using the canonical
    // helper fixes both at once.
    const resolvedJournalDir = core.journalDir(project ?? unifiedProjectSlug ?? "auto");
    const logFile = path.join(resolvedJournalDir, `${today}-log.md`);

    let summary = "";
    if (fs.existsSync(logFile)) {
      const logContent = fs.readFileSync(logFile, "utf-8");
      const answers = logContent.match(/\*\*A:\*\*\s*(.+)/g) ?? [];
      if (answers.length > 0) {
        summary = answers
          .slice(0, 2)
          .map((a) => a.replace("**A:** ", "").slice(0, 60))
          .join("; ");
      }
    }

    // Also check if any smart-named journal was already written today (by /arsave).
    const existingToday = fs.existsSync(resolvedJournalDir)
      ? fs.readdirSync(resolvedJournalDir).some(f => f.startsWith(today) && f.endsWith(".md") && f !== "index.md")
      : false;

    // Guards now run AFTER the archive block: the lossless dump already
    // happened, so skipping the summary here loses nothing.
    if (!summary && existingToday) {
      process.exit(0); // /arsave already ran today — no summary needed
    }
    if (!summary) {
      process.exit(0); // no captures, no journal — verbatim archive is enough
    }

    // Defer palace consolidation to the async queue (Decision #3).
    await core.sessionEnd({ summary, project, saveType: "hook-end", deferConsolidation: true });
    process.stderr.write(`[AgentRecall] Session auto-saved\n`);

    // ---- everything below DEPENDS on `summary` — guard it. ----
    if (summary) {
      // Write summary for arstatus cache script (async, non-blocking)
      try {
        // Root-fix (2026-08-12, followups wave): same bypass class as logSyncError.
        const summaryFile = path.join(core.getRoot(), ".last-session-summary.txt");
        fs.writeFileSync(summaryFile, summary, "utf-8");
        // Spawn cache generation in background — never await
        const { spawn } = await import("node:child_process");
        spawn("python3", [
          path.join(os.homedir(), ".claude", "scripts", "ar-arstatus-cache.py"),
        ], { detached: true, stdio: "ignore" }).unref();
      } catch { /* non-blocking */ }

      // Semantic prefetch — pre-warm next session's context
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const coremod = await import("agent-recall-core") as any;
        const backend = await coremod.getRecallBackend();
        const prefetchProject = project ?? "auto";
        // fix5 (2026-09-11): never write the prefetch cache for an
        // unresolved/invalid project — with "auto" now deny-listed this
        // used to land a new write inside the legacy projects/auto/
        // dumping ground on every hook-end. A prefetch is a regenerable
        // convenience cache; skipping it for an unresolvable session
        // loses nothing.
        if (backend.available() && core.isValidProjectSlug(prefetchProject)) {
          const prefetchResults = await backend.search(summary.slice(0, 200), prefetchProject, 5);
          if (prefetchResults.length > 0) {
            // Root-fix (2026-08-12, followups wave): same bypass class as
            // logSyncError — mirrors hook-start's read of this same file
            // above (both now resolve via getRoot()).
            // fix5: routed through projectSubPath (the sanctioned
            // project-path builder) instead of a raw "projects" join —
            // the raw join bypassed the case-fold EXISTING-DIR reuse
            // rule and was one of the cli literal-join bypass sites.
            const prefetchFile = core.projectSubPath(prefetchProject, "semantic-prefetch.json");
            fs.writeFileSync(prefetchFile, JSON.stringify({
              generated: new Date().toISOString(),
              query: summary.slice(0, 100),
              results: prefetchResults.map((r: { title: string; excerpt?: string; score: number; source: string }) => ({
                title: r.title,
                excerpt: r.excerpt?.slice(0, 200) ?? "",
                score: r.score,
                source: r.source,
              }))
            }, null, 2), "utf-8");
          }
        }
      } catch { /* non-blocking — prefetch is best-effort */ }
    }
  } catch (e) {
    core.recordHookFailure("hook-end-summary", e);
    process.stderr.write(`[AgentRecall hook-end] ${String(e)}\n`);
  }
}
