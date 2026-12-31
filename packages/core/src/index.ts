/**
 * agent-recall-core — shared business logic for AgentRecall.
 *
 * All types, palace operations, storage utilities, and helper functions
 * are re-exported from this barrel.
 */

// Types & constants
export {
  VERSION,
  SECTION_HEADERS,
  DEFAULT_PALACE_ROOMS,
  setRoot,
  withRoot,
  resetRoot,
  getRoot,
  getLegacyRoot,
  withTenant,
  getTenantContext,
  isTenantScoped,
  agentCorrectionsStaged,
  ownerReviewUrl,
  requestCredential,
  requestSessionRef,
  CREDENTIAL_ID_RE,
  toCredentialRef,
  credentialKeyOf,
  type CredentialRef,
  enableStrictTenantMode,
  toDisplayPath,
  redactTenantPaths,
  HOSTED_DISPLAY_ROOT,
} from "./types.js";
export type { TenantContext } from "./types.js";
export type {
  JournalEntry,
  ProjectInfo,
  SessionState,
  RoomMeta,
  PalaceIndex,
  GraphEdge,
  PalaceGraph,
  Importance,
  Urgency,
  Confidence,
  DecayClass,
  WalkDepth,
  MemoryCategory,
  PinStatus,
} from "./types.js";

// Palace — rooms
export {
  createRoom,
  getRoomMeta,
  updateRoomMeta,
  listRooms,
  roomExists,
  ensurePalaceInitialized,
  recordAccess,
  touchRoom,
  isRoomStale,
  countRoomEntries,
} from "./palace/rooms.js";

// Palace — graph
export {
  readGraph,
  writeGraph,
  addEdge,
  removeEdgesFor,
  getConnectionCount,
  getConnectedRooms,
} from "./palace/graph.js";

// Palace — fan-out
export { fanOut } from "./palace/fan-out.js";
export type { FanOutResult } from "./palace/fan-out.js";

// Palace — awareness
export {
  readAwareness,
  writeAwareness,
  readAwarenessState,
  writeAwarenessState,
  initAwareness,
  addInsight,
  detectCompoundInsights,
  findCrystallizationCandidates,
  renderAwareness,
  readAwarenessArchive,
  writeAwarenessArchive,
  mutateAwarenessArchive,
  resurrectFromArchive,
  isRepresentedInAwareness,
  findAwarenessTwin,
  AWARENESS_TOP_INSIGHTS_CAP,
} from "./palace/awareness.js";
export type {
  Insight,
  CompoundInsight,
  AwarenessState,
  CrystallizationCandidate,
  AddInsightOutcome,
  AddInsightOptions,
  LessonRef,
} from "./palace/awareness.js";

// Palace — decay pass (Wave 3 compression tier)
export { runDecayPass } from "./palace/decay-pass.js";
export type { DecayReport, DecayCandidate, DecayOptions } from "./palace/decay-pass.js";

// Palace — salience
export {
  computeSalience,
  ARCHIVE_THRESHOLD,
  AUTO_ARCHIVE_THRESHOLD,
  CATEGORY_DECAY,
  URGENCY_WEIGHTS,
  KEYSTONE_FLOOR,
} from "./palace/salience.js";

// Palace — keystone detection
export {
  scanKeystoneMemories,
  isKeystone,
  markKeystones,
  type KeystoneMatch,
} from "./palace/keystone.js";

// Palace — compression (dream-cycle dedup)
export {
  compressTopic,
  compressRoom,
  compressProject,
  type CompressResult,
  type CompressEntry,
  type CompressCluster,
} from "./palace/compress.js";

// Palace — insights index
export {
  readInsightsIndex,
  writeInsightsIndex,
  addIndexedInsight,
  INSIGHTS_INDEX_CAP,
  recallInsights,
  findSimilarInsight,
  normalizeTitle,
  tokenOverlap,
} from "./palace/insights-index.js";
export type {
  IndexedInsight,
  InsightsIndex,
  AddIndexedInsightOptions,
} from "./palace/insights-index.js";

// Palace — identity
export { readIdentity, writeIdentity } from "./palace/identity.js";

// Palace — index manager
export { readPalaceIndex, updatePalaceIndex } from "./palace/index-manager.js";

// Palace — obsidian
export {
  extractWikilinks,
  addBackReference,
  generateFrontmatter,
  roomReadmeContent,
} from "./palace/obsidian.js";

// Palace — log
export { appendToLog } from "./palace/log.js";

// Palace — consolidate
export { consolidateJournalToPalace } from "./palace/consolidate.js";
export type { ConsolidationResult } from "./palace/consolidate.js";

// Tools-logic — login-free / LLM-free background safety consolidation (L2)
export {
  runSafetyConsolidation,
  DEFAULT_ARCHIVE_RETENTION_DAYS,
  DEFAULT_GRADUATION_MIN_CONFIRMATIONS,
} from "./tools-logic/safety-consolidation.js";
export type {
  SafetyConsolidationResult,
  SafetyConsolidationOptions,
  SafetyDecayResult,
  SafetyPruneResult,
  SafetyGraduateResult,
} from "./tools-logic/safety-consolidation.js";

// Storage — privacy classification (Wave 1, single source of truth)
export { classifyStore, classifyPath, isPersonalProject, PERSONAL_STORES } from "./storage/classification.js";
export type { Tier } from "./storage/classification.js";

// Storage
// fix5: projectSubPath exported so the CLI's few remaining raw
// `path.join(root, "projects", …)` sites can route through the ONE sanctioned
// project-path builder (case-fold reuse + path-escape guard + staging-sentinel
// routing) instead of hand-rolling the literal join.
export { journalDir, journalDirs, palaceDir, roomDir, sanitizeSlug, sanitizeProject, archiveRawDir, pickProjectDirEntry, projectSubPath, projectSubPathNoAlias, rawProjectDirExists, resolveProjectDirNameRaw } from "./storage/paths.js";
// Project slug aliases (owner-created by `ar project merge`; see storage/project-aliases.ts).
export {
  PROJECT_ALIASES_FILE, PROJECT_ALIASES_LOCK, PROJECT_ALIAS_CACHE_TTL_MS, PROJECT_ALIAS_MAX_DEPTH, PROJECT_ALIAS_CACHE_MAX, projectAliasCacheSize,
  isAliasableSlug, readProjectAliases, resetProjectAliasCache, resolveProjectAlias, aliasSourcesOf, setProjectAlias, removeProjectAlias,
} from "./storage/project-aliases.js";
export type { ProjectAliasEntry, ProjectAliasFile, ProjectAliasResolution } from "./storage/project-aliases.js";
// B1 (2026-11-27): THE project-slug grammar — hosted (tenant paths, import, trial) imports these; never copy the regex.
export { PROJECT_SLUG_RE, PROJECT_SLUG_MAX_BYTES, PROJECT_SLUG_DESCRIPTION, normalizeProjectSlug } from "./storage/sanitize.js";
export { ensureDir, todayISO, readJsonSafe, writeJsonAtomic, decodeTextFile, readTextFileTolerant } from "./storage/fs-utils.js";

// Storage — _unclaimed staging namespace (fix5, 2026-09-11): failed/zero-
// confidence resolutions stage here instead of materializing projects/ dirs.
export {
  UNCLAIMED_DIRNAME,
  UNCLAIMED_PROJECT,
  isUnclaimedProject,
  unclaimedRootDir,
  unclaimedSessionDir,
} from "./storage/paths.js";
// Storage — v3.6 user scope: rules that apply in every project of one store
// (`<root>/user/corrections/`). Addressed only through check()'s
// human_correction.scope "user" and the owner's confirm path, never a tool's
// `project` argument (resolveProject refuses the sentinel).
export {
  USER_SCOPE_PROJECT,
  isUserScopeProject,
  userSubPath,
  userScopeEnabled,
} from "./storage/paths.js";
export {
  UNCLAIMED_TTL_MS,
  recordUnclaimedProvenance,
  listUnclaimedCards,
  countUnclaimedSessions,
  findUnclaimedCardForSid,
  archiveExpiredUnclaimed,
  claimUnclaimedSession,
  undoClaimUnclaimedSession,
  readClaimsLog,
  type UnclaimedProvenance,
  type UnclaimedCardInfo,
  type ClaimResult,
} from "./storage/unclaimed.js";

// Storage — archive tier (Wave 2, lossless verbatim floor; local-only)
export { archiveSession, scrubRawArchives } from "./storage/archive-write.js";
export type { ArchiveSessionInput, ArchiveSessionResult, RawScrubOptions, RawScrubReport } from "./storage/archive-write.js";
export { pruneRawArchive } from "./storage/archive-prune.js";
export type { PruneRawArchiveOptions, PruneRawArchiveResult } from "./storage/archive-prune.js";
export { enqueueConsolidation, drainConsolidationQueue } from "./storage/consolidation-queue.js";
export type { ConsolidationJob, DrainReport } from "./storage/consolidation-queue.js";
export { writeMemoryProtocol } from "./storage/memory-protocol.js";
export {
  ensureStoreManifest,
  inspectStoreManifest,
  upgradeStoreManifest,
  MANIFEST_VERSION,
  MANIFEST_LESSON_FILES,
} from "./storage/store-manifest.js";
export type { ManifestState, ManifestInspection, ManifestUpgradeOutcome } from "./storage/store-manifest.js";
export { detectProject, resolveProject, listAllProjects, isValidProjectSlug, projectSlugProblem, slugForDetectedName, routeTenantProject, tenantProjectSlugs, significantWords } from "./storage/project.js";
export type { RoutedBy, ProjectRoute } from "./storage/project.js";
// v3.6 Wave 3 — Portfolio panorama (session_start)
export {
  buildPortfolio, buildPortfolioView, formatPortfolioSection, formatPortfolioCompact, looksLikeOneProject, findSplitSlugPairs,
  PORTFOLIO_MAX, PORTFOLIO_TAIL_NAMES_MAX, PORTFOLIO_COMPACT_MAX_BYTES, PORTFOLIO_SPLIT_PAIRS_MAX,
} from "./tools-logic/portfolio.js";
// v3.6 Wave 4 — user-scope Habits (user/habits.json) and the deterministic inducer
export {
  readHabits, habitsPath, activeHabitsFor, proposedHabits, decideHabit, normalizeHabit, boundImperative, countObservedDays,
  habitIdFor, HABITS_FILE, HABIT_DO_MAX, HABIT_MIN_CITES, HABITS_RENDER_MAX,
} from "./storage/habits.js";
export type { Habit, HabitStatus, HabitSource, HabitScope, HabitObservation, HabitDecisionResult } from "./storage/habits.js";
export {
  runHabitInduction, collectHabitSignals, mergeHabitSignals, countPendingHabits, HABIT_PROPOSE_MIN_DAYS, HABIT_REJECT_MIN,
} from "./tools-logic/habit-induction.js";
export type { HabitSignal, HabitInductionResult } from "./tools-logic/habit-induction.js";
export type { PortfolioEntry, PortfolioOverflowEntry, PortfolioView } from "./tools-logic/portfolio.js";
export { readCwdAllowlist, addCwdToAllowlist, findProjectByCwd } from "./storage/cwd-allowlist.js";
export type { CwdAllowlist } from "./storage/cwd-allowlist.js";
export { getDreamHealth } from "./storage/dream-health.js";
export type { DreamHealth, DreamHealthOptions } from "./storage/dream-health.js";
// fix10 (2026-09-12): dream admission math + per-night yield accounting
export {
  evaluateDreamCandidate,
  runDreamAdmission,
  DREAM_WINDOW_DAYS,
  DREAM_PROMOTION_THRESHOLD,
  DREAM_ADMISSION_VERSION,
  DREAM_STEP3_SOP,
} from "./tools-logic/dream-admission.js";
export type {
  DreamObservation,
  DreamCandidate,
  DreamDecision,
  DreamCandidateResult,
  DreamAdmissionReport,
  DreamAdmissionOptions,
} from "./tools-logic/dream-admission.js";
export { writeDreamYield, readDreamYield, classifyNight, dreamYieldPath } from "./storage/dream-yield.js";
export type { DreamYieldRecord, DreamYieldDecision, DreamYieldCorpus, NightYieldClass } from "./storage/dream-yield.js";
export {
  readBehaviorPolicies,
  registerBehaviorRule,
  recordPolicyLoad,
} from "./storage/behavior-policies.js";
export type {
  BehaviorRule,
  BehaviorPoliciesFile,
  RegisterRuleInput,
  RegisterRuleResult,
} from "./storage/behavior-policies.js";
export { registerRule } from "./tools-logic/register-rule.js";
export type { RegisterRuleToolInput, RegisterRuleToolResult } from "./tools-logic/register-rule.js";
export { checkAction, tokenize, overlap } from "./tools-logic/check-action.js";
export type {
  CheckActionInput,
  CheckActionResult,
  RuleMatch,
  CorrectionMatch,
  InsightMatch,
} from "./tools-logic/check-action.js";
export { getSessionId, journalFileName, captureLogFileName, resetOwnedFiles, resetSessionState } from "./storage/session.js";
export type { SaveType, SmartNameOpts } from "./storage/session.js";
// C2 (2026-07-26) — per-process lifecycle idempotency (session_start /
// session_end double-call safety). See storage/session.ts for the doctrine.
export {
  claimSessionStartOnce,
  getCachedSessionEnd,
  setCachedSessionEnd,
  resetIdempotencyState,
  idempotencyStateSize,
  TENANT_START_CLAIMS_MAX,
  TENANT_END_CACHE_MAX,
} from "./storage/session.js";
// C2 — zero-cloud lifecycle telemetry (counters only, no transcript content).
export { recordLifecycleEvent, lifecycleStats } from "./storage/lifecycle-telemetry.js";
export { bookkeep, inReadScope, withDeferredBookkeeping, flushBookkeeping, flushAllBookkeeping, bookkeepingStats } from "./storage/deferred-bookkeeping.js";
export type { BookkeepingOp, FlushResult } from "./storage/deferred-bookkeeping.js";
export type { LifecycleEvent, LifecycleTelemetryRow, LifecycleStats } from "./storage/lifecycle-telemetry.js";
// fix9 (2026-09-12): acquireLockSync/withLockSync retired — the async
// primitive is the only locking surface (see filelock.ts header).
export { acquireLock, withLock, STALE_LOCK_MS, LockContentionError } from "./storage/filelock.js";

// Host profile — 3-tier lifecycle-capability model (Tier A hooks / Tier B
// mcp-instructions / Tier C manual) + the single canonical lifecycle-
// instructions source consumed by packages/mcp-server/src/server.ts and by
// AGENTS.md's authored content.
export { resolveHostProfile, lifecycleInstructions, isHookOwnedHost } from "./host-profile.js";
export type { HostTier, Lifecycle, HostProfile } from "./host-profile.js";

// Storage — corrections
export {
  writeCorrection,
  readCorrections,
  readActiveCorrections,
  readP0Corrections,
  fullRuleOf,
  boundRule,
  displayRule,
  WHY_SEPARATOR,
  RULE_RENDER_MAX,
  retractCorrection,
  isLikelyRealCorrection,
  dropHardNoise,
  logRejectedCorrection,
  readRejectedCorrections,
  getRejectedStats,
  GATE_VERSION,
  splitSentences,
  isStaleCorrection,
  reviewNoiseCorrections,
  rankCorrections,
  // v4 W1 — computed truth-decay classification (annotate-only; never stored).
  decayClassOf,
  // v4 W2 — effective confidence (post-defaults), shared by rankCorrections
  // and getCorrectionKPIs' annotation output (annotate-only; never stored).
  effectiveConfidenceOf,
  // Fix #2 (dual-channel capture gate, 2026-09-11) — CJK-aware consolidation
  // identity + the severity classifier (shared with the pending staging path).
  distillRuleIdentity,
  detectSeverity,
  // Evolution p4 (2026-09-17) — the soft-constraint ladder's sanctioned
  // single-record write path (see tools-logic/retier.ts's tierOf/demotionOf
  // for the pure formulas that decide WHAT to write here).
  setCorrectionTier,
} from "./storage/corrections.js";

// Storage — pending-corrections staging area (Fix #2, dual-channel capture
// gate, 2026-09-11): low-trust captures await review here; the active ledger
// is reachable only through check()'s validated structured form or an
// explicit promote.
export {
  PENDING_CAP,
  PENDING_TTL_DAYS,
  pendingDir,
  stagePendingCorrection,
  listPendingCorrections,
  resolvePendingCorrection,
  validateStructuredCorrection,
  validateInsightCompleteness,
  isRealAppliesWhenToken,
  proposalDigest,
} from "./storage/pending.js";
export type {
  PendingRecord,
  PendingKind,
  PendingChannel,
  StagePendingInput,
  StagePendingResult,
  ResolvePendingResult,
  CompletenessResult,
  CompletenessFailure,
} from "./storage/pending.js";
export type {
  CorrectionRecord,
  WriteCorrectionResult,
  WriteCorrectionOptions,
  RetractCorrectionResult,
  RejectedCorrectionRecord,
  RejectedStats,
  NoiseReview,
  // v4 W1 — assertion confidence + provenance (see CorrectionRecord).
  CorrectionProvenance,
  // v4 W2 — rankCorrections' return shape (CorrectionRecord + decay_class +
  // effective confidence annotations).
  RankedCorrection,
  // Evolution p4 — the ladder tier type + setCorrectionTier's result shape.
  CorrectionTier,
  SetCorrectionTierResult,
} from "./storage/corrections.js";

// Tools-logic — P2 supersession (contradiction → supersede; suggest-default)
export { detectCorrectionConflicts, reviewSupersessions, listCorrectionConflicts } from "./tools-logic/supersession.js";
export type { SupersessionMatch, SupersessionReview, CorrectionConflict } from "./tools-logic/supersession.js";

// Storage — A/B injection experiment (C4)
export {
  computeArm,
  assignArm,
  logABResult,
  readABArms,
  isExperimentEnabled,
  getForcedArm,
  warnForcedWithoutEnabled,
} from "./storage/ab-experiment.js";
export type { Arm, ABLedgerRow, ABResultRow, ABAssignment } from "./storage/ab-experiment.js";

// Storage — durable intent (save-trigger vocabulary + arbiter)
export { DURABLE_INTENT_PATTERNS, saveTriggerKind } from "./storage/durable-intent.js";

// Storage — capture router (two-lane pivot)
export { routeCapture } from "./storage/capture-router.js";
export type { CaptureRouteInput, CaptureRouteResult, CaptureRouteKind } from "./storage/capture-router.js";

// Storage — content guard (cloud egress scrub)
export { scrubForCloud, scrubPromptInjection, scrubSecretContent, scrubJsonlSecrets, scrubSecretsStrict, scrubPii, scrubForExport, SecretScanError, fenceMemory, unfenceMemory } from "./storage/content-guard.js";
export type { SecretScanResult, SecretScrubFormat } from "./storage/content-guard.js";

// Tools-logic — corrections export (vendor-neutral, fail-closed-scrubbed egress contract)
export { exportCorrections, CORRECTION_EXPORT_SCHEMA_VERSION } from "./tools-logic/export-corrections.js";
export type { CorrectionExport, ExportCorrectionsOptions } from "./tools-logic/export-corrections.js";

// Tools-logic — v3.6.1 agent-craft outbox ingest (`ar corrections ingest-craft`)
export {
  ingestCraftOutbox,
  validateCraftOutboxLine,
  craftSemanticKey,
  CRAFT_OUTBOX_SCHEMA,
  CRAFT_INGEST_SUMMARY_SCHEMA,
  CRAFT_OUTBOX_MAX_BYTES,
  CRAFT_LESSON_MAX_CHARS,
  // Wave 4 — safe-mode automatic consumption (ar hook-end)
  resolveCraftOutboxPath,
  autoIngestCraftOutbox,
  CRAFT_AR_OUTBOX_FILENAME,
  CRAFT_AUTO_INGEST_MAX_TAIL_BYTES,
  CRAFT_AUTO_INGEST_MAX_LINES,
  CRAFT_AUTO_INGEST_MAX_NEW_WRITES,
  CRAFT_AUTO_INGEST_DEADLINE_MS,
  CRAFT_AUTO_INGEST_LOCK_MAX_WAIT_MS,
} from "./tools-logic/ingest-craft.js";
export type {
  IngestCraftSummary,
  IngestCraftOptions,
  CraftOutboxType,
  CraftEnv,
  CraftAutoIngestStatus,
  CraftAutoIngestResult,
} from "./tools-logic/ingest-craft.js";
export { craftIngestDir, craftIngestConsumedPath, CRAFT_INGEST_DIRNAME } from "./storage/paths.js";

// Helpers
export {
  listJournalFiles,
  readJournalFile,
  extractTitle,
  extractMomentum,
  countLogEntries,
  updateIndex,
} from "./helpers/journal-files.js";
export { extractSection, appendToSection } from "./helpers/sections.js";

// Helpers — rollup
export { isoWeek, weekKey, groupByWeek, synthesizeWeek } from "./helpers/rollup.js";

// Helpers — auto-naming
export { generateSlug, detectContentType, extractKeywords, generateTopicName } from "./helpers/auto-name.js";
export type { SlugResult, SlugContext } from "./helpers/auto-name.js";

// Helpers — journal sig/theme classification
export type { SignificanceTag, ThemeTag } from "./helpers/journal-sig-theme.js";
export { autoClassifySig, autoClassifyTheme } from "./helpers/journal-sig-theme.js";

// Helpers — journal name parser
export { parseJournalFileName } from "./helpers/journal-name-parser.js";
export type { ParsedJournalName } from "./helpers/journal-name-parser.js";

// Helpers — consistency
export { consistencyCheck } from "./helpers/consistency.js";
export type { ConsistencyWarning, ConsistencyResult } from "./helpers/consistency.js";

// Helpers — tag generation
export { generateTags } from "./helpers/tag-generator.js";

// Helpers — normalize (stemming + synonyms)
export { stem, getSynonyms, expandQuery } from "./helpers/normalize.js";

// Helpers — journal filter
export { isJournalFile } from "./helpers/journal-filter.js";

// Helpers — alignment patterns
export { readAlignmentLog, extractWatchPatterns, parseAlignmentLogText, appendAlignmentRecord } from "./helpers/alignment-patterns.js";
export { parseFeedbackLogText } from "./tools-logic/smart-recall.js";
export type { WatchForPattern } from "./helpers/alignment-patterns.js";

// Helpers — handoff artifact
export { generateHandoff, writeHandoff } from "./helpers/handoff.js";
export type { HandoffResult } from "./helpers/handoff.js";

// Tool logic functions (extracted from MCP tool handlers)
export { journalRead, type JournalReadInput, type JournalReadResult } from "./tools-logic/journal-read.js";
export { journalWrite, type JournalWriteInput, type JournalWriteResult } from "./tools-logic/journal-write.js";
export { journalCapture, type JournalCaptureInput, type JournalCaptureResult } from "./tools-logic/journal-capture.js";
export { journalList, QUARANTINE_TITLE, type JournalListInput, type JournalListResult } from "./tools-logic/journal-list.js";
export { journalProjects, type JournalProjectsResult } from "./tools-logic/journal-projects.js";
export { projectBoard, type ProjectBoardResult, type ProjectEntry, type ProjectStatus } from "./tools-logic/project-board.js";
export { renderBoard, renderDreamBanner, fitToWidth, displayWidth, charDisplayWidth, type DreamStatus, type RenderBoardOptions } from "./display/board-render.js";
export { journalSearch, type JournalSearchInput, type JournalSearchResult } from "./tools-logic/journal-search.js";
export { journalState, stateFilePath, readState, type JournalStateInput, type JournalStateResult } from "./tools-logic/journal-state.js";
export { journalColdStart, type JournalColdStartInput, type JournalColdStartResult } from "./tools-logic/journal-cold-start.js";
export { journalArchive, type JournalArchiveInput, type JournalArchiveResult } from "./tools-logic/journal-archive.js";
export { journalRollup, type JournalRollupInput, type JournalRollupResult } from "./tools-logic/journal-rollup.js";
export { alignmentCheck, type AlignmentCheckInput, type AlignmentCheckResult } from "./tools-logic/alignment-check.js";
export { nudge, type NudgeInput, type NudgeResult } from "./tools-logic/nudge.js";
export { contextSynthesize, type ContextSynthesizeInput, type ContextSynthesizeResult } from "./tools-logic/context-synthesize.js";
export { knowledgeWrite, type KnowledgeWriteInput, type KnowledgeWriteResult } from "./tools-logic/knowledge-write.js";
export { knowledgeRead, type KnowledgeReadInput } from "./tools-logic/knowledge-read.js";
export { palaceRead, type PalaceReadInput, type PalaceReadResult } from "./tools-logic/palace-read.js";
export { palaceWrite, type PalaceWriteInput, type PalaceWriteResult } from "./tools-logic/palace-write.js";
export { palaceWalk, roomSummary, readRoomContent, type PalaceWalkInput, type PalaceWalkResult } from "./tools-logic/palace-walk.js";
export { palaceLint, type PalaceLintInput, type PalaceLintResult, type LintIssue } from "./tools-logic/palace-lint.js";
export {
  runStoreDoctor,
  storeDoctorBanner,
  INDEX_DRIFT_TOLERANCE,
  LOCK_RED_MS,
  DREAM_NULL_MARKER_WARN_DAYS,
  type StoreDoctorResult,
  type DoctorCheck,
  type DoctorLevel,
  type DoctorStatus,
} from "./tools-logic/store-doctor.js";
export {
  runStoreRepair,
  storeRepairSummary,
  type StoreRepairResult,
  type StoreRepairOptions,
  type RepairSnapshot,
  type RepairStepProjects,
  type RepairStepLocks,
  type RepairStepManifest,
} from "./tools-logic/store-repair.js";
// hygiene — DETECTION-ONLY store trash audit (sibling to store-doctor above,
// different axis: junk/trash rather than structural integrity). CLI/core
// only — deliberately NOT wired as an MCP tool (see tool-surface-purity test).
export {
  runHygieneScan,
  applyBaseline,
  updateBaseline,
  hygieneBaselinePath,
  HYGIENE_BASELINE_FILENAME,
  type HygieneFinding,
  type HygieneScanResult,
  type HygieneBaseline,
  type ApplyBaselineResult,
  type HygieneSeverity,
  type HygieneGrade,
} from "./storage/hygiene.js";
export { palaceSearch, type PalaceSearchInput, type PalaceSearchResult } from "./tools-logic/palace-search.js";
export {
  awarenessUpdate,
  buildLessonSaveReport,
  formatLessonWarnings,
  LessonSaveError,
  type AwarenessUpdateInput,
  type AwarenessUpdateResult,
  type LessonSaveReport,
  type ProcessedInsight,
  type EvictedLesson,
} from "./tools-logic/awareness-update.js";
export { recallInsight, type RecallInsightInput, type RecallInsightResult } from "./tools-logic/recall-insight.js";

// Tool logic — journal merge
export { journalMerge, type JournalMergeInput, type MergeReceipt } from "./tools-logic/journal-merge.js";

// Tool logic — smart routing
export { smartRemember, type SmartRememberInput, type SmartRememberResult } from "./tools-logic/smart-remember.js";
export { smartRemember as remember } from "./tools-logic/smart-remember.js";
export { smartRecall, fuseRemoteWithLocal, type SmartRecallInput, type SmartRecallResult, type SmartRecallResultItem, type SmartRecallDegraded, type BridgedSource } from "./tools-logic/smart-recall.js";
export { calibratedConfidence, CONFIDENCE_FLOOR, type ConfidenceLabel, type ConfidenceScale, type CalibratedConfidence } from "./tools-logic/confidence.js";
export { fetchVerbatim, type VerbatimKey, type VerbatimSource } from "./tools-logic/drill-down.js";
export { buildPriors, type PriorCorrection } from "./tools-logic/prior-builder.js";

// Tool logic — v3.4 composite tools (5-tool surface)
export {
  sessionStart,
  isCurrentProjectContinuityEntry,
  continuityEntryMarker,
  continuityHeaderText,
  unroutedState,
  type SessionStartInput,
  type SessionStartResult,
  type SessionStartMode,
  type SlimCorrection,
} from "./tools-logic/session-start.js";
export { renderSessionStart, sessionStartSections, sessionStartMaxBytes, SESSION_START_MAX_BYTES_DEFAULT, SESSION_START_MAX_BYTES_ENV, SESSION_START_MAX_BYTES_MIN, ADVISORY_HEADER, PRINCIPLES_HEADER, HABITS_HEADER, imperativeLine, scopeMarker } from "./tools-logic/session-start-render.js";
export type { RenderSessionStartOptions, RenderedSection, SectionId } from "./tools-logic/session-start-render.js";
export {
  buildRecognition,
  PERSON_LOW_CONFIDENCE_CAVEAT,
  type RecognitionPayload,
  type RecognitionWho,
  type RecognitionCapabilities,
  type RecognitionProject,
  type RecognitionPerson,
  type BuildRecognitionOptions,
} from "./tools-logic/recognition-builder.js";
export { sessionEnd, checkInsightQuality, type SessionEndInput, type SessionEndResult, type InsightQualityWarning, type MergeSuggestion } from "./tools-logic/session-end.js";
export {
  sessionUsageReport,
  compactUsage,
  renderUsageSection,
  SessionUsageError,
  SESSION_ID_PATTERN,
  usageIsConsistent,
  validateTranscriptDirString,
  type SessionUsageLimits,
  type SessionUsageReport,
  type SessionUsageCompact,
  type SessionUsageInput,
  type UsageTokens,
  type UsageCache,
  type UsageRole,
  type RateBlock,
  type RateStat,
  type ModelRatePeaks,
} from "./tools-logic/session-usage.js";
export {
  promoteConfirmedInsights,
  titlePresentInAwareness,
  buildAutoPromotionEvidence,
  PROMOTION_CONFIRMATION_THRESHOLD,
  type PromotionResult,
} from "./tools-logic/insight-promotion.js";
export { confirmPendingCorrection, readStagedProposal, cleanProposalText, PROPOSAL_RULE_MAX, RULE_STORE_MAX, PROPOSAL_WHY_MAX, PROPOSAL_WHEN_MAX_ITEMS, PROPOSAL_WHEN_ITEM_MAX, type ConfirmPendingResult, type StagedProposal } from "./tools-logic/check.js";
export { check, type CheckInput, type CheckResult, type WatchFor, type PastDelta, type HumanCorrectionStructured } from "./tools-logic/check.js";
// Tool logic — cross-surface adapter (P4): bootstrap exports
// brief, memoryQuery, projectStatus removed 2026-07-05 (owner-approved P3b purity deletions)
export {
  bootstrapScan,
  bootstrapImport,
  isSecretMemoryPath,
  SECRET_NAME_WORDS,
  SECRET_FOLDER_WORDS,
  SECRET_DIR_NAMES,
  type BootstrapScanResult,
  type ImportableItem,
  type DiscoveredProject,
  type ImportSelection,
  type ImportResult,
} from "./tools-logic/bootstrap.js";

// Digest — context cache (v4.0)
export {
  type DigestEntry,
  type DigestIndex,
  type DigestInvalidation,
  type DigestStoreInput,
  type DigestStoreResult,
  type DigestRecallInput,
  type DigestRecallResult,
  type DigestReadInput,
  type DigestReadResult,
  type MatchedDigest,
  DEFAULT_TTL_HOURS,
  MAX_DIGESTS_PER_PROJECT,
  MIN_MATCH_THRESHOLD,
  REFRESH_OVERLAP_THRESHOLD,
  DIGEST_HALF_LIFE_DAYS,
} from "./digest/types.js";
// fix9 (2026-09-12): markStale is async-only (Promise<boolean>); the
// markStaleAsync twin is folded into it.
export { createDigest, readDigest, listDigests, markStale, checkExpiry, pruneStale, recordAccess as recordDigestAccess } from "./digest/store.js";
export { findMatchingDigests, keywordOverlap } from "./digest/match.js";
export { digestDir, digestGlobalDir } from "./storage/paths.js";

// Tool logic — digest (v4.0)
export { digestStore } from "./tools-logic/digest-store.js";
export { digestRecall } from "./tools-logic/digest-recall.js";
export { digestRead } from "./tools-logic/digest-read.js";

// (bootstrap exports moved up to cross-surface-adapter block above)

// Supabase — config
export { readSupabaseConfig, writeSupabaseConfig } from "./supabase/config.js";
export type { SupabaseConfig } from "./supabase/config.js";

// Supabase — client
export { getSupabaseClient, resetSupabaseClient } from "./supabase/client.js";

// Supabase — embedding
export { OpenAIEmbedding, VoyageEmbedding, zeroPad, createEmbeddingProvider } from "./supabase/embedding.js";
export type { EmbeddingProvider } from "./supabase/embedding.js";

// Supabase — sync
export { syncToSupabase, backfill, gatherProjectBackfillFiles, contentHash, parseMemoryFile, deriveSlug, logSyncError } from "./supabase/sync.js";
export type { ParsedMemoryFile } from "./supabase/sync.js";

// RecallBackend
export { LocalRecallBackend, getRecallBackend, resetRecallBackend, recordRemoteFailure, recordRemoteSuccess } from "./tools-logic/recall-backend.js";
export type { RecallBackend } from "./tools-logic/recall-backend.js";

// MemoryBackend — symmetric WRITE seam for external belief stores.
// DELIBERATELY NOT exported: LocalArchiveMemoryBackend / todayDateString — the
// local-archive backend is a reference implementation, not stable API. Barrel-
// exporting a concrete backend would invite adapter authors to call retain()
// with hand-constructed CorrectionExport objects, bypassing the
// exportCorrections() scrub chain. Reach it via getMemoryBackend() with
// AR_MEMORY_BACKEND=local-archive; tests import its module path directly.
export { DisabledMemoryBackend, getMemoryBackend, resetMemoryBackend } from "./tools-logic/memory-backend.js";
export type { MemoryBackend, RetainResult } from "./tools-logic/memory-backend.js";

// Supabase — recall backend
export { SupabaseRecallBackend, mapSemanticRows, mapFtsRows, buildFtsQuery } from "./supabase/recall-backend.js";
export type { RecallResultItem } from "./supabase/recall-backend.js";

// Local vector backend (no-Supabase semantic recall)
export { LocalVectorRecallBackend } from "./vector/local-vector-backend.js";
export { embed, cloudEmbeddingsEnabled } from "./vector/embedding.js";
export { upsertVector, queryVector, vectorIndexPath } from "./vector/local-vector-store.js";
export type { VectorItem } from "./vector/local-vector-store.js";

// Pipeline — project narrative spine (phases / milestones)
export {
  pipelineDir,
  milestoneFileName,
  parseMilestoneFile,
  listMilestones,
  findActiveMilestone,
  nextOrder,
  renderMilestone,
  writeMilestone,
  summarize as summarizeMilestone,
} from "./palace/pipeline.js";
export type {
  Milestone,
  MilestoneMeta,
  MilestoneSections,
  MilestoneSummary,
  PhaseStatus,
} from "./palace/pipeline.js";
export { pipelineOpen } from "./tools-logic/pipeline-open.js";
export type { PipelineOpenInput, PipelineOpenResult } from "./tools-logic/pipeline-open.js";
export { pipelineClose } from "./tools-logic/pipeline-close.js";
export type { PipelineCloseInput, PipelineCloseResult } from "./tools-logic/pipeline-close.js";
export { pipelineList } from "./tools-logic/pipeline-list.js";
export type { PipelineListInput, PipelineListResult } from "./tools-logic/pipeline-list.js";
export { pipelineCurrent } from "./tools-logic/pipeline-current.js";
export type { PipelineCurrentInput, PipelineCurrentResult } from "./tools-logic/pipeline-current.js";
export { pipelineShow } from "./tools-logic/pipeline-show.js";
export type { PipelineShowInput, PipelineShowResult, SubstrateStats } from "./tools-logic/pipeline-show.js";

// Naming system v1 — unified scope/type/topic/temporal/slug grammar
export {
  toSlug,
  canonicalPath,
  parseCanonicalName,
  validateCanonicalName,
  isValidType,
  buildIndexEntry,
  legacyToCanonicalType,
} from "./naming.js";
export type { MemoryScope, MemoryType, CanonicalName, NamingIndexEntry } from "./naming.js";

// Modern Hopfield — energy-based associative retrieval (Ramsauer 2020)
export { hopfieldRecall, hopfieldRerank } from "./palace/hopfield.js";
export type {
  HopfieldRecallInput,
  HopfieldRecallResult,
  RerankInput,
  RerankItem,
} from "./palace/hopfield.js";

// FSRS-lite — decay + reinforcement scoring
// (FSRS_ARCHIVE_THRESHOLD aliased to avoid collision with palace/salience ARCHIVE_THRESHOLD)
export {
  initFsrs,
  score as scoreFsrs,
  reinforce as reinforceFsrs,
  penalize as penalizeFsrs,
  ARCHIVE_THRESHOLD as FSRS_ARCHIVE_THRESHOLD,
  HOT_THRESHOLD as FSRS_HOT_THRESHOLD,
  DEFAULT_INITIAL_STABILITY as FSRS_DEFAULT_INITIAL_STABILITY,
} from "./palace/fsrs.js";
export type { FsrsState, FsrsScore } from "./palace/fsrs.js";

// Skills — procedural memory layer (5th type)
export {
  skillsDir,
  listSkills,
  nextSkillOrder,
  writeSkill,
  parseSkillFile,
  recallSkillsByIntent,
  reinforceSkillFsrs,
  setSkillArchived,
} from "./palace/skills.js";
export type { Skill, SkillMeta, SkillBody } from "./palace/skills.js";

export { skillWrite } from "./tools-logic/skill-write.js";
export type { SkillWriteInput, SkillWriteResult } from "./tools-logic/skill-write.js";
export { skillRecall } from "./tools-logic/skill-recall.js";
export type { SkillRecallInput, SkillRecallResult, SkillRecallHit } from "./tools-logic/skill-recall.js";
export { skillList } from "./tools-logic/skill-list.js";
export type { SkillListInput, SkillListResult, SkillListItem } from "./tools-logic/skill-list.js";

// Corrections — outcome tracking (V9 + C3 + C3b)
export {
  recordOutcome,
  getCorrectionKPIs,
  readOutcomesForToday,
  readOutcomesBefore,
  readOutcomesOnDate,
  readAllOutcomeKinds,
  listUnknownVerdicts,
  runOutcomesRebuild,
  recomputeCorrectionCounters,
  computeLedgerDivergence,
} from "./storage/corrections.js";
export type {
  CorrectionOutcome,
  CorrectionKPI,
  UnknownVerdictCandidate,
  MalformedOutcomeRow,
  RecomputedCounters,
  DivergenceEntry,
  OutcomesRebuildOptions,
  OutcomesRebuildCorrectionDiff,
  OutcomesRebuildResult,
} from "./storage/corrections.js";
export { readOutcomeEventsByCorrection } from "./storage/corrections.js";

// S0 heed-rate evidence tiers (fix12 hygiene, 2026-09-12) — canonical home of
// the ADJUDICATED/LOOSE classification authored in scripts/eval/heed-rate
// (fix11). `ar stats`, rmr-report and the eval all consume THIS implementation
// (lib.mjs re-exports it) — single source of truth, never fork.
export {
  classifyEvent,
  classifyCorrection,
  aggregate as aggregateHeedTiers,
  dayOf as heedTierDayOf,
  ADJUDICATED_HEED,
  ADJUDICATED_VIOLATION,
  LOOSE_HEED,
  LOOSE_VIOLATION,
  OWNER_RECORRECTION_PREFIX,
  isAdjudicatedEvidence,
  // v3.6.1 craft synergy — evidence-prefix tiers for agent-craft outbox ingest.
  CRAFT_DISPATCH_PREFIX,
  CRAFT_SELF_REPORT_PREFIX,
  CRAFT_INDEPENDENT_VERIFIER_PREFIX,
  isCraftWeakEvidence,
} from "./storage/heed-tiers.js";
export type {
  HeedTierEvent,
  HeedEventTier,
  HeedTierVerdict,
  HeedTierCounts,
  HeedCorrectionResult,
  HeedTierAggregate,
  HeedAggregateRow,
  HeedAggregate,
} from "./storage/heed-tiers.js";

// Transcript project resolution (F1, moved from cli/utils/transcript-reader.ts
// 2026-09-17 — evolution p1a, transcript-audit.ts needs it and core cannot
// depend on the cli package). packages/cli/src/utils/transcript-reader.ts
// re-exports resolveSessionProject from here instead of duplicating it.
export { resolveSessionProject, isSystemText, textFromContent, isBoilerplateRecord, SYSTEM_PREFIXES, cwdProjectName, cwdProjectIdentity } from "./helpers/transcript-project.js";
export type { ProjectCandidate, ResolvedSessionProject } from "./helpers/transcript-project.js";

// Evolution p1a (2026-09-17) — `ar outcomes audit`: transcript-grounded
// injection-outcome adjudication (recurred/cited/ignored), independent of the
// measured agent's own session summary.
export { runTranscriptAudit, defaultClaudeDir } from "./tools-logic/transcript-audit.js";
export type {
  TranscriptAuditOptions,
  TranscriptAuditVerdict,
  TranscriptAuditAdjudication,
  TranscriptAuditDaySummary,
  TranscriptAuditResult,
} from "./tools-logic/transcript-audit.js";
// Reusable Phase 1a machinery (evolution p1b, `ar corrections harvest-implicit`
// — see implicit-harvest.ts): the same day-bucketed/project-resolved
// transcript scan + day-range flag resolver, exported so p1b never forks a
// second walker.
export { scanTranscripts, resolveDayRange } from "./tools-logic/transcript-audit.js";
export type { ScannedTranscript } from "./tools-logic/transcript-audit.js";

// Evolution p1b (2026-09-17) — `ar corrections harvest-implicit`: high-
// precision, low-recall implicit correction-signal miner over USER turns
// (negation-opener re-instructions, again-markers + a verb, repeated
// near-identical instructions). Everything it writes is provisional (p1,
// weight 0.3, confidence "low", provenance transcript-implicit/observed).
export { runImplicitHarvest } from "./tools-logic/implicit-harvest.js";
export type {
  ImplicitHarvestOptions,
  ImplicitHarvestCandidate,
  ImplicitHarvestSignal,
  ImplicitHarvestDaySummary,
  ImplicitHarvestResult,
} from "./tools-logic/implicit-harvest.js";

// Evolution p2 (2026-09-17) — `ar assoc rebuild` / `ar assoc stats`: the
// S_ji associative-strength matrix, derived purely from Phase-1a's `cited`
// events in every project's `corrections/_outcomes.jsonl`. Strictly
// read-only over the ledger; nothing downstream consumes edges.json yet.
export {
  runAssocRebuild,
  runAssocStats,
  buildAssociationGraph,
  buildAssociationGraphFromEvents,
  readCitedEvents,
  computeAssocStats,
  computeDegenerateReason,
  readAssocEdgesFile,
  isAssocEdgesFile,
  emptyAssocEdgesFile,
  sortAssocEdges,
  assocNodeId,
  parseAssocNodeId,
  assocEdgeKey,
  parseTranscriptBasenameFromEvidence,
  labelForAssocNode,
  associationDirFor,
  defaultEdgesPathFor,
} from "./tools-logic/association.js";
export type {
  AssocGranularity,
  AssocEdge,
  AssocEdgesFile,
  AssocMalformedRow,
  AssocRebuildOptions,
  AssocRebuildResult,
  AssocStatsOptions,
  AssocStatsResult,
  AssocStatsRunResult,
  AssocStatsTopEdge,
  AssocDegreeDistribution,
  AssocGraphBuild,
  CitedEventRaw,
} from "./tools-logic/association.js";

// Evolution p3 (2026-09-17) — ACT-R declarative-memory activation
// (A_i = B_i + Σ_j W_j·S_ji), reading Phase 2's association/edges.json.
// Flag-gated (AGENT_RECALL_ACTIVATION=1, default OFF) at every call site —
// see activation.ts's own header for the degradation/flag-off contract.
export {
  ACTIVATION_FLAG_ENV,
  activationEnabled,
  S_DECAY,
  ACT_ALPHA,
  loadAssocGraph,
  adjacencyFromEdgesFile,
  assocStrength,
  activationBonus,
  activationTieBreak,
  applyActivationRerank,
  todayDayString,
} from "./retrieval/activation.js";
export type {
  AssocGraph,
  ActivationLegNote,
  ActivationTieBreakOptions,
} from "./retrieval/activation.js";

// Evolution p4 (2026-09-17) — `ar corrections retier`: the soft-constraint
// ladder (gate/nudge/watch). tierOf/demotionOf are pure, hand-tuned formulas
// over a single CorrectionRecord; runRetier is the cross-project
// orchestration (--dry-run reports, --write persists via setCorrectionTier).
export {
  GATE_MIN_PROOF_CONFIDENCE,
  GATE_RETRIEVED_WITHIN_DAYS,
  NUDGE_P1_MIN_PROOF_CONFIDENCE,
  NUDGE_RETRIEVED_WITHIN_DAYS,
  DEMOTE_NOT_VIOLATED_MIN,
  DEMOTE_RETRIEVAL_STALE_DAYS,
  ARCHIVE_STALE_DAYS,
  tierOf,
  stepDownTier,
  demotionOf,
  archiveCandidates,
  promoteToGateCandidates,
  runRetier,
} from "./tools-logic/retier.js";
export type {
  RetierOptions,
  RetierRow,
  RetierResult,
  ArchiveCandidate,
  PromoteToGateCandidate,
} from "./tools-logic/retier.js";

// Wave 5 — corrections-prediction (north-star) + compression remainder
export { deriveBlindSpots } from "./helpers/blind-spots.js";
export type { BlindSpot, BlindSpotProfile } from "./helpers/blind-spots.js";
export { writeBlindSpots, readBlindSpots, recomputeBlindSpots } from "./storage/blind-spots-store.js";
export { personalDir } from "./storage/paths.js";
// Loop 9 — The Mirror (visible, correctable self-model)
export { buildMirror, renderMirror, deriveCrossProjectPatterns } from "./tools-logic/mirror-builder.js";
export type {
  MirrorReflection,
  MirrorObservation,
  MirrorReaders,
  CrossProjectPattern,
} from "./tools-logic/mirror-builder.js";
export { predictCorrection } from "./tools-logic/predict-correction.js";
export type {
  PredictCorrectionInput,
  PredictCorrectionResult,
  PredictedRisk,
} from "./tools-logic/predict-correction.js";
export { proposeSkillsFromPhases } from "./tools-logic/skill-propose.js";
export type { ProposedSkill } from "./tools-logic/skill-propose.js";
export {
  buildConsolidationPrompt,
  CONSOLIDATION_PROMPT_TEMPLATE,
  CONSOLIDATION_PROMPT_VERSION,
} from "./prompts/consolidation-prompt.js";

// session_start lite (V6)
export { sessionStartLite } from "./tools-logic/session-start-lite.js";
export type { SessionStartLiteInput, SessionStartLiteResult } from "./tools-logic/session-start-lite.js";

// session_end reflection (V2)
export { sessionEndReflect } from "./tools-logic/session-end-reflect.js";
export type { ReflectInput, ReflectResult, ReflectInputBundle } from "./tools-logic/session-end-reflect.js";

// Dashboard export removed 2026-07-05 (owner-approved P3b purity deletions)

// Helpers — activity feed
export { buildRecentActivity } from "./helpers/activity-feed.js";
export type { ActivityEvent } from "./helpers/activity-feed.js";

// Continuity wave (2026-07-31) — F3: mechanical session-card distillation
export { buildSessionCard, writeSessionCard } from "./storage/session-card.js";
export type { SessionCardMeta, SessionCardInput, SessionCardResult, WriteSessionCardResult } from "./storage/session-card.js";

// F2 — cross-project recency index (continuity wave, 2026-07-31)
export { appendRecentSession, readRecentSessions, formatAgo } from "./storage/recency-index.js";
export type { RecentSessionEntry } from "./storage/recency-index.js";

// Continuity wave F5 — fail-loud hook health (2026-07-31)
export { recordHookFailure, readHookHealth } from "./storage/hook-health.js";
export type { HookFailureRow, HookHealthState } from "./storage/hook-health.js";

// Continuity wave F6 — `ar resurrect` core: read-only cross-slug dead-session finder (2026-07-31)
export { resurrect, renderResurrectMarkdown } from "./tools-logic/resurrect.js";
export type { ContinuityBrief, ResurrectInput } from "./tools-logic/resurrect.js";

// M8 (review fix, 2026-07-31) — shared UTF-8-safe byte-boundary truncation helpers
export { truncateUtf8Bytes, utf8SafeEndBoundary, utf8SafeStartBoundary } from "./storage/fs-utils.js";

// v3.4.42 working-memory wave (2026-08-04) — minutes-level, crash-proof capture tier
export {
  wmAppend,
  wmList,
  wmRead,
  wmDelete,
  guessSlugFromWmLines,
  rescueOrphanedWorkingMemory,
  distillSessionToCard,
  WM_LINE_CAP,
  WM_PROMPT_BYTE_CAP,
  WM_LIVE_WINDOW_MS,
  WM_ORPHAN_WINDOW_MS,
} from "./storage/working-memory.js";
export type { WorkingMemoryLine, WorkingMemoryFileInfo } from "./storage/working-memory.js";

// Wave 1 retrieval pipeline (2026-08-29, reports/2026-08-29-pipe-w1-readers-report.md,
// plywood SOP 58053587) — shared tier reader with identity-trust tagging baked in.
//
// W2 independent-review fix (2026-08-30, reports/2026-08-30-pipe-w2-fixes-report.md):
// `readTierCandidates` is now safe-by-default (drops untrusted candidates
// unless `includeUntrusted: true` is passed) — a direct caller no longer
// needs to know about `untrusted` at all to get trusted-only content.
// `filterTrusted` is the same canonical trust predicate this default
// delegates to, exported so a caller that legitimately needs
// `includeUntrusted: true` (or any other pre-fetched MemoryCandidate[]) has
// a public, correct way to filter — not a private implementation detail a
// second surface would have to reinvent.
export { readTierCandidates, filterTrusted, listCandidateStubs } from "./retrieval/candidates.js";
export type {
  MemoryCandidate,
  MemoryTier,
  CandidateSourceKind,
  ReadTierCandidatesOpts,
  CandidateStub,
} from "./retrieval/candidates.js";

// Wave 2 retrieval pipeline (2026-08-30, reports/2026-08-29-pipe-w2-query-report.md,
// plywood SOP ecbd4351) — queryMemory() as a MANDATORY pipeline (fetch ->
// trust-filter -> tokenize+score -> scope -> rank/fuse -> fence). smart_recall
// is migrated onto this this wave; journalSearch/recallInsight join it in
// Wave 3b (2026-08-30, reports/2026-08-30-pipe-w3b-migrate-report.md);
// palaceSearch/resurrect/session_start remain on their own paths.
export { queryMemory, queryArchiveFallback } from "./retrieval/query-memory.js";
export type {
  QueryMemoryTier,
  QueryMemorySource,
  QueryMemoryItem,
  QueryMemoryInput,
  QueryMemoryResult,
} from "./retrieval/query-memory.js";

// Wave 3b SCOPE stage (2026-08-30) — exported so a caller (or test) can
// apply the same per-candidate project-attribution filter directly to any
// `{projects?: string[]}[]` array without going through queryMemory() or
// recallInsight() — see retrieval/scope.ts's own doc comment.
export { applyScope } from "./retrieval/scope.js";

// perf/lexical-index (2026-10-16) — the persistent lexical journal index
// behind scoreJournalTier's fast path. Exported for tests (cache reset =
// fresh-process simulation; index path = corruption/poisoning fixtures) and
// for a future `ar` CLI doctor/rebuild surface.
export {
  loadJournalLexicalSnapshot,
  lexicalJournalIndexPath,
  lexicalIndexEnabled,
  resetLexicalIndexCaches,
  lexicalIndexCacheStats,
} from "./retrieval/lexical-index.js";
export type { LexicalJournalSnapshot, LexicalSnapshotDoc } from "./retrieval/lexical-index.js";

// Wave 5a CONTRADICTION stage (2026-08-31) — exported so a test (or a later
// caller) can exercise the pure comparator directly without going through
// queryMemory() — see retrieval/contradiction.ts's own doc comment.
export { detectContradictions } from "./retrieval/contradiction.js";
export type { ContradictionItem, ContradictionResult } from "./retrieval/contradiction.js";
// v4 pre-ship gate fix (2026-09-08) — the shared high-precision version-token
// extractor `tools-logic/supersession.ts`'s `compareForConflicts` now imports
// (see that file's own header). Exported here too, alongside its sibling
// contradiction-stage exports above, so a test can exercise it directly.
export { extractHighPrecisionVersionTokens } from "./retrieval/contradiction.js";
// 3.5.2 (2026-10-16, adversarial T5a) — the marker-less `NUMBER unit per
// unit` rate-fact extractor that joined grammarConflict as a second branch.
// Exported for direct unit-testing, the extractHighPrecisionVersionTokens
// precedent above.
export { extractRateFactTokens } from "./retrieval/contradiction.js";

// fix7 (2026-09-12, plan-v2 #7) — OPT-IN local embeddings for the semantic-
// paraphrase retrieval gap. Everything here is inert unless the
// AGENT_RECALL_EMBEDDINGS opt-in (or config.json embeddings_enabled) is set;
// the CLI's `ar embeddings setup|rebuild|status` commands consume the build/
// status APIs, and tests exercise the leg + index directly. See
// packages/core/src/embeddings/config.ts's header for the design contract
// (opt-in only, zero-cloud, model never ships in the package, silent-safe
// degrade).
export {
  embeddingsEnabled,
  resolveEmbeddingModel,
  embeddingsHome,
  embeddingsRuntimeDir,
  embeddingsModelsDir,
  embeddingsIndexPath,
  EMBEDDING_MODELS,
  DEFAULT_EMBEDDING_MODEL,
} from "./embeddings/config.js";
export type { EmbeddingModelSpec } from "./embeddings/config.js";
export {
  getEmbedder,
  resetEmbedderCache,
  runtimeInstalled,
  modelCached,
  RUNTIME_PACKAGE,
  RUNTIME_PACKAGE_RANGE,
} from "./embeddings/runtime.js";
export type { Embedder, EmbedderError } from "./embeddings/runtime.js";
export { chunkProject, chunkGlobalInsights } from "./embeddings/chunker.js";
export type { EmbeddingChunk } from "./embeddings/chunker.js";
export {
  readEmbeddingIndex,
  writeEmbeddingIndex,
  resetEmbeddingIndexCache,
} from "./embeddings/index-store.js";
export type { EmbeddingIndex, IndexReadError } from "./embeddings/index-store.js";
export { buildEmbeddingsIndex, embeddingsStatus } from "./embeddings/indexer.js";
export type { BuildEmbeddingsOptions, BuildEmbeddingsReport, EmbeddingsStatus } from "./embeddings/indexer.js";
export { runSemanticLeg } from "./retrieval/semantic-leg.js";
export type { SemanticLegNote, SemanticLegResult, SemanticLegInput } from "./retrieval/semantic-leg.js";
export { resolveHookSessionId, readHookStdin, hookLockKey } from "./storage/hook-session.js";
export { readIdentityCard, writeIdentityCard, parseIdentityCard, serializeIdentityCard, identityCardPath, formatOwnerSection, IdentityCardError, IDENTITY_BODY_CAP } from "./storage/identity-card.js";
export type { IdentityCard } from "./storage/identity-card.js";
export { readStateCard, writeStateCard, mergeStateCard, parseStateCard, serializeStateCard, capStateCard, backupUnreadableStateCard, stateCardPath, formatStateSection, stateCardHasContent, STATE_CARD_FILE_CAP, STATE_CARD_STALE_DAYS } from "./storage/state-card.js";
export type { StateCard, StateCardInput, StateCardBody, MergeStateCardArgs } from "./storage/state-card.js";
export { parseFrontmatter, normalizeCardText } from "./storage/frontmatter.js";
export type { Frontmatter } from "./storage/frontmatter.js";
export {
  computeLearningCurve,
  wilsonInterval,
  LEARNING_CURVE_BUCKET_SIZE,
  MIN_SURFACED_SESSIONS,
} from "./tools-logic/learning-curve.js";
export type {
  LearningCurveBucket,
  LearningCurveResult,
  ComputeLearningCurveOptions,
} from "./tools-logic/learning-curve.js";
export {
  diagnosePhantomRules,
  SILENT_RETRIEVAL_FLOOR,
  ruleQualityFlag,
  RULE_QUALITY_FLAGS,
} from "./tools-logic/phantom-rules.js";
export type {
  FlagKind,
  QualityFlagRow,
  PhantomKind,
  PhantomFinding,
  RuleHealthSummary,
  PhantomDiagnosticsReport,
} from "./tools-logic/phantom-rules.js";

// ── agent-resume P1 (2026-11-30): action log, side-effect classes, end reason, liveness ──
export {
  classifyAction, classifyBash, isExternalReadCommand, isSecretPath, privatizePath, privatizeCommandPaths, inputSha, fileSha,
  isDangerousCommand, pretoolTriggers, PRETOOL_DANGER_RE_361, sideEffectToolMatcher, nonSideEffectToolMatcher, MCP_READ_VERBS, MCP_WRITE_VERBS,
  segments, headAndRest, innerCommands, commandsDeep, hasUnbalancedQuotes, DEPLOY_SCRIPT_RES, isLifecycleTool, isHttpClientTool, naiveSegments,
  isLifecycleSessionTool, lifecycleSessionToolSource, toolClassOf,
  analyzeCommand, analyzeBash,
} from "./storage/action-class.js";
export type { ActionClass, ActionClassification } from "./storage/action-class.js";
export {
  appendActionRecord, readActionLog, readActionMeta, updateActionMeta, listActionLogSids, serializeActionRecord, safeSid, isRotatedCopy, actionHashKey, resumeSupported,
  actionLogDir, actionLogPath, actionMetaPath, acquireSidLock, pruneActionLogs, resolveActionLogRetentionDays,
  _setActionLogScrubbersForTests, ACTION_LINE_MAX_BYTES, ACTION_ROTATE_BYTES, DEFAULT_ACTION_LOG_RETENTION_DAYS,
} from "./storage/action-log.js";
export type { ActionRecord, ActionRecordInput, ActionLogMeta, ActionEvent, ActionHost, WorkspaceFingerprint } from "./storage/action-log.js";
export { recordsForHookEvent, summarizeToolInput, summarizeToolResponse, SUPPORTED_HOOK_EVENTS } from "./storage/action-hooks.js";
export { inferEndReason, computeOpenActions, actedIntents, hasActed, parseTranscriptText, TRANSCRIPT_TAIL_BYTES } from "./storage/end-reason.js";
export type { EndReason, EndReasonResult, OpenAction } from "./storage/end-reason.js";
export {
  holderAlive, findHostProcess, readProcessStart, pidState, defaultLivenessDeps, TIME_ONLY_WINDOW_MS, CROSS_HOST_TTL_MS, HOST_SIGNATURES,
} from "./storage/liveness.js";
export type { Holder, LivenessDeps, LivenessVerdict, HostProcess } from "./storage/liveness.js";
export {
  ingestHookEvent, lastLifecycleIsEnd, lastLifecycleRecord, sidHasEnded, lastActivityIso, sidLiveness, readFileTail, recordInterruptsFromTranscript,
  reconcileOpenIntentsFromTranscript,
} from "./storage/action-ingest.js";
export { captureWorkspaceFingerprint, gitRootsOf, fsGitRoots } from "./storage/workspace-fingerprint.js";
export { parseShell, SHELL_PARSE_MAX_BYTES } from "./storage/shell-lite.js";
export type { ShParse, ShCmd, ShWord, ShHeredoc } from "./storage/shell-lite.js";
export { pretoolAdvisory } from "./tools-logic/pretool-advisory.js";

// ── agent-resume P2 (2026-11-30): resume briefing, handoff protocol, claim / lease ──
export {
  TASK_ID_RE, CLAIM_NONCE_RE, LEASE_TIMING, SESSION_TOOL_RE, taskIdForSid, validTaskId, taskDir, leasePath, taskRecordPath,
  readTaskRecord, ensureTaskRecord, readLease, holderForSid, leaseHolderVerdict, claimLease, releaseLease, bindSidToTask,
  renewLeaseForEvent, refreshLeaseHolderPid, resumeLeaseForSid, leaseOnFinalize, transferLeaseOnClear, findClearPredecessor,
  markerPathFor, readWorktreeMarker, writeWorktreeMarker, claimsDir, writeClaimNonce, toolResponseText, bindClaimFromHook, consumePendingNonces,
  leaseBeforeIngest, leaseAfterIngest, hookContextJson, readTaskLineage, LINEAGE_TRANSITIONS,
} from "./storage/task-lease.js";
export type {
  Lease, LeaseHolder, LeaseState, LeaseHistoryEntry, TaskRecord, ClaimResult as LeaseClaimResult, ClaimOutcome, ClaimOpts, ReleaseOutcome, RenewOutcome,
  HolderVerdict, WorktreeMarker, ClaimNonce, BindResult, TaskLineage, ResumeLeaseOutcome,
} from "./storage/task-lease.js";
export {
  RESUME_MAX_CHARS, RESUME_SECTION_CAPS, RESUME_PROTOCOL_TEXT, resumeProtocolText, RESUMABLE_MAX_AGE_MS, NOT_RESUMABLE_END_REASONS, CONDITIONAL_END_REASONS, RESUME_SID_RE,
  listResumableTasks, buildResumeData, renderResumeBriefing, verifyLines, pathOfWriteSummary, selectResumeTask, sessionStartResume,
  resumablePointerLines, candidateLine, claimLabel, claimantOf, sidIsResumable, isOwnHolder, hooksSeenForHost, candidateForInterruptedSid, resolveOwnHost, _resetOwnHostCacheForTests,
} from "./tools-logic/resume.js";
export type { ResumeCandidate, ResumeData, ResumeInput, ResumeOutput, RenderedResume, ResumeStep, ResumeWrite, OwnHost } from "./tools-logic/resume.js";
export {
  runRedoGuard, renderPreToolUseStdout, isIdempotentCommand, readProcessTable, parseLstart, GUARD_RULES, GUARD_SCOPE_DAYS, NORMAL_END_REASONS, isUnattendedRun,
} from "./storage/redo-guard.js";
export type { GuardHit, GuardRuleId, GuardDecision, RedoGuardDeps, RedoGuardResult, LeaseView, ProcRow, PreToolUseDecisionOutput } from "./storage/redo-guard.js";
export { effectKey, readHeadSha, strengthOf, EFFECT_ROWS, EFFECT_STRENGTH } from "./storage/effect-key.js";
export type { EffectKey, EffectKeyOptions, EffectRow, EffectStrength } from "./storage/effect-key.js";
export { shellWords } from "./storage/shell-words.js";
export { readLineageAt, leaseDirForGuard, confirmTentativeClaim, claimDecision, isOwnClaimant, sameHostProcess } from "./storage/lease-core.js";
export type { ClaimDecision, ClaimDecisionInput, ClaimantIdentity, ClaimGrant, OwnRow } from "./storage/lease-core.js";
// Project merge (owner-only; dry-run by default) — tools-logic/project-merge.ts
export {
  planProjectMerge, applyProjectMerge, undoProjectMerge, listProjectMerges, formatProjectMergePlan, palaceEntryBlocks,
  ProjectMergeError, MERGE_BACKUP_DIRNAME, MERGED_FROM_DIRNAME, MERGE_ID_RE, MERGE_PHASES, createProjectAlias, removeManualProjectAlias,
} from "./tools-logic/project-merge.js";
export type {
  ProjectMergePlan, ProjectMergeResult, ConcurrentWrite, UndoProjectMergeResult, ProjectMergeSummary, MergeOp, MergeOpKind, MergePhase,
  MergeFinalCheck, StateCardChoice, ProjectMergeInput, ApplyProjectMergeInput, MergeFaultHook, ProjectAliasChange,
} from "./tools-logic/project-merge.js";
