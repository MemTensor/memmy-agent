import type { AgentSkillInventoryItem, SourceSkillResult } from "@memmy/agent-source-core";
import { isBusy } from "../storage/fts-maintenance.js";
import { createConnectionCompensation, type ConnectionAction, type ConnectionEvent } from "@memmy/agent-source-core";
import type { AgentSkillReconcileResult, AgentSkillReconcileSkill } from "../service/import/agent-skill-library.js";
import { nextScanGeneration } from "./scan-version.js";
import { matchesScanExecution, compareScanVersions, type ScanVersion, type ScanLifecycle, type ScanControlInput } from "@memmy/agent-source-core/scan-state";
import { readLegacyScanState } from "./legacy-state.js";
import { openSourceCheckpoints, publishSourceCheckpoints, type SourceCheckpoints } from "./source-checkpoints.js";
import { setImmediate as yieldEventLoop } from "node:timers/promises";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, readdirSync, rmSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { homedir } from "node:os";
import { performance } from "node:perf_hooks";
import { basename, dirname, isAbsolute, join } from "node:path";
import Database from "better-sqlite3";
import { loadMemmyConfig } from "../config/index.js";
import { createMemoryLogger, memoryErrorFields } from "../logging/logger.js";
import type { MemoryService } from "../service/memory-service.js";
import { MemoryServiceError } from "../utils/error.js";
import {
  resolveClaudeCodeHomeDirectory,
  resolveCodexHomeDirectory,
  resolveDeepseekHarnessHomeDirectory,
  resolveHermesHomeDirectory,
  resolveOpenclawStateDirectory,
  resolveOpencodeConfigDirectory,
  resolvePiAgentDirectory,
  resolveQwenworkHomeDirectory,
  resolveWorkbuddyHomeDirectory
} from "./agent-paths.js";
import { createAntigravitySourceAdapter } from "./adapters/antigravity/index.js";
import { createClaudeCodeSourceAdapter } from "./adapters/claude-code/index.js";
import { createCodexSourceAdapter } from "./adapters/codex/index.js";
import { createCursorSourceAdapter } from "./adapters/cursor/index.js";
import { createDeepseekHarnessSourceAdapter } from "./adapters/deepseek-harness/index.js";
import { createHermesSourceAdapter } from "./adapters/hermes/index.js";
import { createOpenclawSourceAdapter } from "./adapters/openclaw/index.js";
import { createOpencodeSourceAdapter } from "./adapters/opencode/index.js";
import { createPiSourceAdapter } from "./adapters/pi/index.js";
import { createQwenworkSourceAdapter } from "./adapters/qwenwork/index.js";
import { withSessionFileStaging } from "./adapters/session-file-io.js";
import { createSourceRegistry, type SourceRegistry } from "./adapters/source-registry.js";
import type { ConversationMessage, ScanProgress, SourceAdapter } from "./adapters/types.js";
import {
  antigravityConfigDirectory,
  hasStagedSourceTurn,
  isCompleteTurn,
  orderedTurns,
  sourceTurnFromMessages,
  sourceTurnFailureReason,
  sourceTurnSkipBlocksWatermark,
  sourceTurnSkipWatermarkEffect,
  buildSourceTurnRequest,
  renderTurnClipped,
  stableTurnIdentity,
  legacyTurnId,
  legacyImportTurnIdFromMessages,
  legacyTurnRequestId,
  readAgentSkillInventory,
  readClaudeCodePluginSkills,
  readCodexPluginSkills,
  sharedSkillRootsForAgent,
  type PreparedConversation,
  type PreparedTurn,
  type ScanStore,
  type AgentSkillInventory
} from "@memmy/agent-source-core";
import { openMemoryAgentSourceScanStore, readScanRequestedMode, type MemoryAgentSourceScanStore } from "./scan-store.js";
import { createWorkbuddySourceAdapter } from "./adapters/workbuddy/index.js";
import { createAntigravitySkillTarget } from "./integration/antigravity/target.js";
import { createClaudeCodeSkillTarget } from "./integration/claude-code/index.js";
import { createCodexSkillTarget } from "./integration/codex/index.js";
import { createCursorSkillTarget } from "./integration/cursor/index.js";
import { createDeepseekHarnessSkillTarget } from "./integration/deepseek-harness/index.js";
import { createHermesSkillTarget } from "./integration/hermes/index.js";
import { createOpenclawSkillTarget } from "./integration/openclaw/index.js";
import { createOpencodeSkillTarget } from "./integration/opencode/index.js";
import { createPiSkillTarget } from "./integration/pi/index.js";
import { createQwenworkSkillTarget } from "./integration/qwenwork/index.js";
import {
  createSkillTargetRegistry,
  type SkillTargetRegistry
} from "./integration/target-registry.js";
import { readSkillInstallationState, rollbackSkillInstallation } from "./integration/skill-directory.js";
import { renderMemmyDefaultSkillManifest } from "./integration/templates/memmy-default.js";
import { createWorkbuddySkillTarget } from "./integration/workbuddy/index.js";
import type {
  MemoryDesktopAddAnalytics,
  MemoryDesktopAddScanMode
} from "../server/memory-add-analytics.js";

const logger = createMemoryLogger("agent-source");
const INITIAL_SCAN_DELAY_MS = 5 * 60 * 1000;
const SCHEDULED_SCAN_INTERVAL_MS = 60 * 60 * 1000;
const INITIAL_SCAN_MESSAGE_LIMIT = 1_000;
const COMPLETED_DETAILS_RETENTION_MS = 60 * 60 * 1000;
const SCAN_EVENT_LOOP_BUDGET_MS = 8;
const SCAN_CHECKPOINT_ITEM_LIMIT = 500;

export type AgentConnectionStatus = "not_connected" | "skill_installed" | "plugin_installed";

export interface AgentSourceView {
  sourceId: string;
  displayName: string;
  dataPath: string;
  builtin: boolean;
  available: boolean;
  status: AgentConnectionStatus;
  messageCount: number;
  lastScannedAt: string | null;
}

export interface AgentSourceScanState {
  version?: ScanVersion;
  status?: ScanLifecycle;
  running: boolean;
  jobId: string | null;
  attemptId?: string;
  sourceId: string | null;
  mode: "initial_subset" | "incremental" | "full" | null;
  progress: ScanProgress | null;
  startedAt: string | null;
  completedAt: string | null;
  error: string | null;
  results?: Array<{ sourceId: string; skills?: SourceSkillResult; conversationErrorCount?: number; discoveredConversations: number; emittedMessages: number; skipped: number; memoryIds?: string[]; memoryIdCount?: number; errorCount?: number; detailsTruncated?: boolean; errors: Array<{ conversationId: string; reason: string }> }>;
}

export interface ScanControlResult { ok: true; outcome: "applied" | "already_terminal" | "conflict"; snapshot: AgentSourceScanState }

export interface AgentSourceExecutor {
  connectionState(sourceId: string): Promise<{ connectionState: "connected" | "disconnected" | null; connectionEvent?: ConnectionEvent }>;
  list(): Promise<{ executorAvailable: true; sources: AgentSourceView[] }>;
  clearAllData(): Promise<ReturnType<MemoryService["clearAllData"]>>;
  startScan(input: unknown): Promise<{ accepted: true; jobId: string; attemptId?: string; attemptStartedAt?: string; version?: ScanVersion }>;
  scanStatus(): AgentSourceScanState;
  scanIdentity?(): Pick<AgentSourceScanState, "jobId" | "attemptId" | "progress">;
  pauseScan(input?: ScanControlInput): Promise<ScanControlResult>;
  cancelScan(input?: ScanControlInput): Promise<ScanControlResult>;
  scanResults?(jobId: string, cursor?: string, limit?: number): Promise<{ items: Array<{ sourceId: string; conversationId: string; memoryId?: string; error?: string }>; nextCursor: string | null; attemptId?: string }>;
  mutateConnection(
    sourceId: string,
    kind: "plugin" | "skill",
    method: "POST" | "DELETE",
    installType?: "manual" | "auto_inject"
  ): Promise<unknown>;
  startAutomation(): void;
  reconcileScanPermission?(): Promise<void>;
  dispose(): void | Promise<void>;
}

interface PersistedSourceState {
  status: AgentConnectionStatus;
  autoInjectSuppressed?: boolean;
  suppressedRevision?: number;
  messageCount: number;
  lastScannedAt: string | null;
  latestSeenAt: string | null;
  contentHash?: string;
  recoveryPending?: boolean;
  syncBoundaryAt?: string | null;
}

interface PersistedState {
  version: 2;
  legacyRecoveryChecked?: boolean;
  sources: Record<string, PersistedSourceState>;
}

export interface CreateAgentSourceExecutorOptions {
  service: MemoryService;
  configPath?: string;
  sourceRegistry?: SourceRegistry;
  statePath?: string;
  initialScanDelayMs?: number;
  scheduledScanIntervalMs?: number;
  scheduleWorker?: () => void;
  integrationRegistry?: SkillTargetRegistry;
  /** Resolves the Agent root used for optional cross-Agent Skill ingestion. */
  resolveAgentSkillRoot?: (sourceId: string) => string | null;
  scanStoreDirectory?: string;
  legacyDatabasePath?: string;
  memoryAddAnalytics?: Pick<
    MemoryDesktopAddAnalytics,
    "trackAddStarted" | "trackAddSucceeded" | "trackAddFailed"
  >;
}

export function createAgentSourceExecutor(options: CreateAgentSourceExecutorOptions): AgentSourceExecutor {
  const registry = options.sourceRegistry ?? createBuiltinSourceRegistry();
  const resolveAgentSkillRoot = options.resolveAgentSkillRoot ?? agentRootDirectory;
  const configPath = options.configPath ?? join(
    process.env.MEMMY_HOME?.trim() || join(homedir(), ".memmy"),
    "config.yaml"
  );
  const integrationRegistry = options.integrationRegistry ?? createBuiltinIntegrationRegistry(configPath);
  const statePath = options.statePath ?? join(dirname(configPath), "memory-service", "agent-sources.json");
  const scanStoreDirectory = options.scanStoreDirectory ?? join(dirname(statePath), "agent-source-scans");
  const compensation = createConnectionCompensation(async sourceId => options.service.agentSkillConnectionEvent?.(sourceId));
  let statePromise: Promise<PersistedState> | undefined;
  const generation = nextScanGeneration(scanStoreDirectory);
  let sequence = 0;
  let scan: AgentSourceScanState = { ...restoredScanState(scanStoreDirectory), version: { generation, sequence } };
  scan.status = scan.running ? "running" : scan.completedAt ? (scan.error ? "failed" : "completed") : scan.progress?.phase === "stopped" ? "paused" : "idle";
  function setScan(next: AgentSourceScanState): void {
    scan = { ...next, version: { generation, sequence: ++sequence },
      status: next.running ? "running" : next.completedAt ? (next.error ? "failed" : "completed") : next.progress?.phase === "stopped" ? "paused" : next.status === "cancelled" ? "cancelled" : "idle" };
  }
  const snapshot = () => structuredClone(scan);
  const controlResult = (outcome: ScanControlResult["outcome"]): ScanControlResult => ({ ok: true, outcome, snapshot: snapshot() });
  let scanTimer: ReturnType<typeof setTimeout> | undefined;
  let scanAbortController: AbortController | undefined;
  let activeScanRequest: ReturnType<typeof normalizeScanInput> | undefined;
  let scanPaused = false;
  let pauseCount = 0;
  let progressBeforePause: ScanProgress | null = null;
  let resumePausedScan: (() => void) | undefined;
  let disposed = false;
  let cancellationCompletion: Promise<ScanControlResult> | undefined;
  let lastPermissionCheck = 0;
  let automationGeneration = 0;
  let canceling = false;
  let clearing = false;
  let automationStarted = false;
  const activeScans = new Set<Promise<void>>();
  const canceledScanJobs = new Set<string>();
  let activeAutomation: Promise<void> | undefined;

  const readState = () => statePromise ??= loadState(statePath).then(async (state) => {
    if (!state.legacyRecoveryChecked && options.legacyDatabasePath) {
      const legacy = readLegacyScanState(options.legacyDatabasePath);
      const unfinishedAll = legacy.some((source) => source.sourceId === "all");
      for (const adapter of registry.list()) {
        const sourceId = adapter.descriptor.sourceId;
        const previous = legacy.find((source) => source.sourceId === sourceId);
        const existing = state.sources[sourceId];
        if ((!existing && previous) || unfinishedAll || previous?.unfinished) {
          state.sources[sourceId] = {
            ...(existing ?? emptySourceState()),
            ...(!existing && previous ? { messageCount: previous.messageCount, lastScannedAt: previous.lastScannedAt } : {}),
            recoveryPending: true
          };
        }
      }
      state.legacyRecoveryChecked = true;
      await writeState(statePath, state);
    }
    return state;
  });
  const persist = async (state: PersistedState) => writeState(statePath, state);

  async function list(): Promise<{ executorAvailable: true; sources: AgentSourceView[] }> {
    const state = await readState();
    const sources = await Promise.all(registry.list().map(async (adapter) => {
      const stored = state.sources[adapter.descriptor.sourceId];
      const available = await adapter.detect();
      const target = integrationRegistry.get(adapter.descriptor.sourceId);
      const reportStatusError = (error: unknown) => logger.warn("connection.status_read_failed", {
        sourceId: adapter.descriptor.sourceId,
        ...memoryErrorFields(error)
      });
      const installation = target
        ? await readSkillInstallationState(target, adapter.descriptor.sourceId, reportStatusError).catch((error) => {
            reportStatusError(error);
            return undefined;
          })
        : undefined;
      const event = options.service.agentSkillConnectionEvent?.(adapter.descriptor.sourceId);
      const cleanupPending = stored?.autoInjectSuppressed === true
        && stored.status !== "not_connected"
        && !isSuppressionSuperseded(stored.suppressedRevision, event);
      const status = cleanupPending || installation?.pluginInstalled || installation?.skillInstalled
        ? connectionStatus(adapter.descriptor.sourceId)
        : "not_connected";
      return {
        ...adapter.descriptor,
        available,
        status,
        messageCount: stored?.messageCount ?? 0,
        lastScannedAt: stored?.lastScannedAt ?? null,
        syncBoundaryAt: stored?.syncBoundaryAt ?? null
      };
    }));
    return { executorAvailable: true, sources };
  }

  function canScan(): boolean {
    const permission = loadMemmyConfig(configPath).config.agentAccess.scanPermission;
    return permission === undefined || permission === "scan_only" || permission === "scan_and_write_skill";
  }

  async function reconcileScanPermission(): Promise<void> {
    if (canScan()) return;
    automationGeneration += 1;
    const automation = activeAutomation;
    await cancelScan();
    // Already-started installation must settle before acknowledging revocation.
    await automation;
  }

  async function startScan(input: unknown): Promise<{ accepted: true; jobId: string; attemptId?: string; attemptStartedAt?: string; version?: ScanVersion }> {
    if (!canScan()) throw new MemoryServiceError("forbidden", "Agent source scanning is not authorized");
    if (clearing) throw new MemoryServiceError("conflict", "Clearing Memory data; try again after it completes");
    if (canceling) throw new MemoryServiceError("conflict", "Canceling the previous scan");
    if (disposed) throw new MemoryServiceError("conflict", "Agent source executor is shutting down");
    const expected = (input ?? {}) as ScanControlInput;
    if (!matchesScanExecution(scan, expected.expectedExecution) || (expected.expectedVersion && (!scan.version || compareScanVersions(scan.version, expected.expectedVersion) !== 0))) {
      throw new MemoryServiceError("conflict", "Scan state changed; refresh before starting or resuming");
    }
    const request = normalizeScanInput(input);
    if (request.sourceId !== "all" && !registry.get(request.sourceId)) throw new MemoryServiceError("invalid_argument", "Unknown Agent source");
    if (!scanAbortController && scan.progress?.phase === "stopped" && !scan.completedAt && scan.sourceId !== request.sourceId) {
      throw new MemoryServiceError("conflict", "Resume or cancel the recovered scan first");
    }
    if (scan.running) throw new MemoryServiceError("conflict", "An Agent source scan is already running");
    if (scanPaused && scanAbortController && activeScanRequest && scan.jobId) {
      if (!sameScanRequest(activeScanRequest, request)) {
        throw new MemoryServiceError("conflict", "Resume or stop the paused Agent source scan first");
      }
      const jobId = scan.jobId;
      scanPaused = false;
      setScan({
        ...scan,
        running: true,
        progress: progressBeforePause ?? {
          sourceId: request.sourceId,
          phase: "scan",
          current: 0,
          total: 0,
          message: "Scanning Agent history"
        },
        error: null
      });
      resumePausedScan?.();
      resumePausedScan = undefined;
      logger.info("scan.resumed", { jobId, sourceId: request.sourceId });
      return { accepted: true, jobId, attemptId: scan.attemptId, attemptStartedAt: scan.startedAt ?? undefined, version: scan.version };
    }
    if (scanPaused) {
      throw new MemoryServiceError("conflict", "Stop the paused Agent source scan before starting another scan");
    }
    const jobId = findReusableScanJob(scanStoreDirectory, request.sourceId, request.mode, canceledScanJobs)
      ?? `agent-scan-${randomUUID()}`;
    const recovering = scan.jobId === jobId && scan.progress?.phase === "stopped" && !scan.completedAt;
    const attemptId = recovering ? scan.attemptId ?? `${jobId}:legacy` : randomUUID();
    const startedAt = recovering ? scan.startedAt : new Date().toISOString();
    setScan({
      running: true,
      jobId,
      attemptId,
      sourceId: request.sourceId,
      mode: request.mode ?? null,
      progress: null,
      startedAt,
      completedAt: null,
      error: null
    });
    activeScanRequest = request;
    progressBeforePause = null;
    const controller = new AbortController();
    scanAbortController = controller;
    const sourceIds = request.sourceId === "all"
      ? registry.list().map(adapter => adapter.descriptor.sourceId) : [request.sourceId];
    const activeScan = options.service.withAgentSourceScanPermit(sourceIds, controller.signal,
      () => runScan(request, controller.signal, jobId)).then(() => {
      if (scan.jobId !== jobId || controller.signal.aborted) return;
      setScan({ ...scan, running: false, completedAt: scan.completedAt ?? new Date().toISOString() });
      logger.info("scan.completed", { jobId, sourceId: request.sourceId });
    }).catch((error) => {
      if (scan.jobId !== jobId || controller.signal.aborted) return;
      setScan({
        ...scan,
        running: false,
        completedAt: scan.completedAt ?? new Date().toISOString(),
        error: scan.error ?? (error instanceof Error ? error.message || "Agent source import failed" : String(error))
      });
      logger.error("scan.failed", { jobId, attemptId:scan.attemptId, sourceId:request.sourceId, phase:scan.progress?.phase,
        reason:isBusy(error) ? "busy" : "import", failed:scan.results?.reduce((total,r)=>total+(r.errorCount??r.errors.length),0) });
    }).finally(() => {
      activeScans.delete(activeScan);
      if (scanAbortController === controller) {
        scanAbortController = undefined;
        activeScanRequest = undefined;
        scanPaused = false;
        progressBeforePause = null;
        resumePausedScan = undefined;
      }
    });
    activeScans.add(activeScan);
    logger.info("scan.started", { jobId, sourceId: request.sourceId, mode: request.mode });
    return { accepted: true, jobId, attemptId: scan.attemptId, attemptStartedAt: scan.startedAt ?? undefined, version: scan.version };
  }

  async function runScan(
    request: ReturnType<typeof normalizeScanInput>,
    signal: AbortSignal,
    jobId: string
  ): Promise<void> {
    const failures: string[] = [];
    setScan({ ...scan, results: [] });
    let failureCount = 0;
    const adapters = request.sourceId === "all"
      ? registry.list()
      : [registry.require(request.sourceId)];
    const state = await readState();
    let store: MemoryAgentSourceScanStore | undefined;
    let checkpoints: SourceCheckpoints | undefined;
    const preparedContentHashes = new Map<string, string>();
    const checkpoint = createScanCheckpoint(signal, () => waitWhilePaused(signal));
    const persistCompletion = (error: string | null) => {
      if (!store) return;
      const savingStarted=Date.now();
      const completedAt = new Date().toISOString();
      const completion = { ...scan, running: false, completedAt, error };
      store.saveMeta({ jobId, sourceId: request.sourceId, mode: request.mode ?? "incremental",
        phase: error ? "failed" : "done", createdAt: store.getMeta()?.createdAt ?? completedAt,
        updatedAt: completedAt, ...(error ? { error } : {}), completion: JSON.stringify(completion) });
      setScan({ ...scan, running: false, completedAt, error });
      logger.info("scan.save_result",{jobId,attemptId:scan.attemptId,sourceId:request.sourceId,durationMs:Date.now()-savingStarted});
    };
    try {
      checkpoints = openSourceCheckpoints(`${statePath}.checkpoints.sqlite`);
      store = await openMemoryAgentSourceScanStore(join(scanStoreDirectory, `${jobId}.sqlite`), {
        jobId, sourceId: request.sourceId, mode: request.mode ?? "incremental", phase: "stage",
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
      });
      // A failed job's modes describe the failed attempt, not where each source should resume.
      const reusedFailedJob = store.getMeta()?.phase === "failed";
      const requestedMode = reusedFailedJob ? undefined : store.requestedMode();
      if (request.mode === undefined && requestedMode !== undefined) request.mode = requestedMode ?? undefined;
      if (requestedMode === undefined) store.saveRequestedMode(request.mode ?? null);
      setScan({ ...scan, mode: request.mode ?? null });
      store.beginAttempt(scan.attemptId!, scan.startedAt ?? undefined);
      // Legacy waitForProcessing requests/options no longer change scan completion.
      // Processing belongs to durable background jobs, independently of this scan.
      const jobStore = store;
      const showProgress = (progress: ScanProgress) => {
        if (scan.jobId !== jobId || signal.aborted || scanPaused) return;
        if (
          progressBeforePause?.phase !== progress.phase ||
          progressBeforePause.sourceId !== progress.sourceId ||
          progress.phase === "skills" ||
          progress.current % 100 === 0
        )
          jobStore.saveProgress(JSON.stringify(progress));
        progressBeforePause = progress;
        setScan({ ...scan, progress });
      };
      const syncSkills = async (sourceId: string, mode: MemoryDesktopAddScanMode | undefined) => {
        const started = Date.now();
        // A resumed scan must not grant access using the pre-pause snapshot.
        for (;;) {
          const generation = pauseCount;
          const validate = () => {
            if (generation !== pauseCount || scan.jobId !== jobId) throw new ScanInventoryChanged();
          };
          const check = async () => {
            await checkpoint();
            validate();
          };
          try {
            const outcome = await ingestAgentSkills(
              options.service,
              sourceId,
              jobStore,
              check,
              options.resolveAgentSkillRoot,
              options.scheduleWorker,
              options.memoryAddAnalytics,
              mode,
              () => skillsDisconnected(sourceId, state.sources[sourceId]),
              signal,
              check,
              showProgress,
              jobId,
              scan.attemptId,
              validate
            );
            await check();
            logger.info("scan.skills", {
              jobId,
              attemptId: scan.attemptId,
              sourceId,
              durationMs: Date.now() - started,
              ...outcome.skills
            });
            return outcome;
          } catch (error) {
            signal.throwIfAborted();
            if (error instanceof ScanInventoryChanged) {
              await checkpoint();
              continue;
            }
            const reason = isBusy(error) ? "busy" : "write";
            jobStore.saveResult({ sourceId, conversationId: "skills", error: reason });
            return {
              rootStatus: "unknown" as const,
              written: 0,
              errorCount: 1,
              memoryIdCount: 0,
              errors: [reason],
              skills: { ...emptySkills(), failed: 1, reason } as SourceSkillResult
            };
          }
        }
      };
      const failedSources = new Map<string, unknown>();
      const isolateSourceFailure = (sourceId: string, phase: string, error: unknown) => {
        if (signal.aborted || (error instanceof MemoryServiceError && error.code === "conflict")) throw error;
        failedSources.set(sourceId, error);
        const reason = error instanceof Error ? error.message : String(error);
        jobStore.saveResult({ sourceId, conversationId: "scan", itemKey: phase, error: reason });
        const current = jobStore.getSourceState(sourceId);
        if (current) jobStore.saveSourceState({
          ...current, phase: "failed", errorCount: jobStore.resultSummary(sourceId).errors,
          resultCount: jobStore.resultCount(sourceId), updatedAt: new Date().toISOString()
        });
      };
      const available: SourceAdapter[] = [];
      // detect() looks for conversation data; an Agent can have skills before it
      // has any conversations, so its skills are still imported.
      const skillOnly: SourceAdapter[] = [];
      for (const adapter of adapters) {
        await waitWhilePaused(signal);
        signal.throwIfAborted();
        let detected: boolean;
        try {
          detected = await adapter.detect();
        } catch (error) {
          isolateSourceFailure(adapter.descriptor.sourceId, "detect", error);
          continue;
        }
        store.resolveItem(adapter.descriptor.sourceId, "scan", "detect");
        if (detected) available.push(adapter);
        else if (resolveAgentSkillRoot(adapter.descriptor.sourceId)) skillOnly.push(adapter);
        else if (request.sourceId !== "all") throw new MemoryServiceError("not_found", `${adapter.descriptor.displayName} is not installed`);
      }
      for (const adapter of available) {
        const sourceId = adapter.descriptor.sourceId;
        if (checkpoints.hasSource(sourceId)) continue;
        const previous = state.sources[sourceId];
        if (previous && (previous.lastScannedAt || previous.latestSeenAt || previous.messageCount > 0)) {
          // Older states have no durable per-message identities. Reconcile once
          // using the same safe replay policy as legacy desktop tasks.
          state.sources[sourceId] = { ...previous, recoveryPending: true };
          await persist(state);
        }
        checkpoints.initializeSource(sourceId);
      }
      const preservedModes = new Map<string, "initial_subset" | "incremental" | "full">();
      if (!request.mode && !reusedFailedJob) {
        for (const adapter of available) {
          const existing = store.getSourceState(adapter.descriptor.sourceId);
          if (existing && existing.phase !== "done" && (existing.mode === "initial_subset" || existing.mode === "incremental" || existing.mode === "full")) {
            preservedModes.set(adapter.descriptor.sourceId, existing.mode);
          }
        }
      }
      const globalInitial = request.sourceId === "all" && available.length > 0 && !available.some((adapter) => state.sources[adapter.descriptor.sourceId]?.recoveryPending) &&
        (request.mode === "initial_subset" || (request.mode === undefined && preservedModes.size === 0 && available.every((adapter) => !state.sources[adapter.descriptor.sourceId]?.lastScannedAt)));
      const stages: StandaloneSourceStage[] = [];
      for (const adapter of available) {
        const stored = state.sources[adapter.descriptor.sourceId] ?? emptySourceState();
        const mode = stored.recoveryPending ? "full" : request.mode ?? preservedModes.get(adapter.descriptor.sourceId) ?? (stored.lastScannedAt ? "incremental" : "initial_subset");
        store.saveMeta({ jobId, sourceId: store.getMeta()?.sourceId ?? request.sourceId, mode, phase: "stage", createdAt: store.getMeta()?.createdAt ?? new Date().toISOString(), updatedAt: new Date().toISOString() });
        stages.push(await stageStandaloneSource(adapter, stored, mode, store, signal, checkpoint, showProgress));
      }
      for (const stage of stages) {
        await waitWhilePaused(signal);
        signal.throwIfAborted();
        const { sourceId, mode } = stage;
        store.saveMeta({ jobId, sourceId: store.getMeta()?.sourceId ?? request.sourceId, mode, phase: "prepare", createdAt: store.getMeta()?.createdAt ?? new Date().toISOString(), updatedAt: new Date().toISOString() });
        const sourceState = store.getSourceState(sourceId);
        store.saveSourceState({ ...(sourceState ?? { sourceId, mode, messageCount: store.count(sourceId), resultCount: store.resultCount(sourceId), errorCount: stage.scanErrorCount, updatedAt: new Date().toISOString() }), phase: "prepare", updatedAt: new Date().toISOString() });
        try {
          preparedContentHashes.set(sourceId, await prepareStandaloneSource(store, checkpoints, stage, checkpoint, showProgress));
          store.resolveItem(sourceId, "scan", "prepare");
        } catch (error) {
          isolateSourceFailure(sourceId, "prepare", error);
        }
      }
      const readyStages = stages.filter(stage => !failedSources.has(stage.sourceId));
      if (globalInitial && readyStages.length > 0) store.selectInitialTurns(readyStages.map((stage) => stage.sourceId), INITIAL_SCAN_MESSAGE_LIMIT, 200);
      for (const stage of readyStages) {
        await waitWhilePaused(signal);
        signal.throwIfAborted();
        const { stored, mode, sourceId } = stage;
        if (mode === "initial_subset" && !globalInitial) store.selectInitialTurns([sourceId], INITIAL_SCAN_MESSAGE_LIMIT, 0);
        store.saveMeta({ jobId, sourceId: store.getMeta()?.sourceId ?? request.sourceId, mode, phase: "ingest", createdAt: store.getMeta()?.createdAt ?? new Date().toISOString(), updatedAt: new Date().toISOString() });
        const preparedState = store.getSourceState(sourceId);
        store.saveSourceState({ ...(preparedState ?? { sourceId, mode, messageCount: store.count(sourceId), resultCount: store.resultCount(sourceId), errorCount: stage.scanErrorCount, updatedAt: new Date().toISOString() }), phase: "ingest", updatedAt: new Date().toISOString() });
        let result: Awaited<ReturnType<typeof ingestStagedMessages>>;
        let skillResult: Awaited<ReturnType<typeof ingestAgentSkills>>;
        try {
          result = await ingestStagedMessages(options.service, store, checkpoints, stage, signal, checkpoint, showProgress, options.scheduleWorker, options.memoryAddAnalytics, persistentScanMode(mode));
          skillResult = await syncSkills(sourceId,persistentScanMode(mode));
          if (stage===readyStages.at(-1) && !skillOnly.length)
            showProgress({sourceId:request.sourceId,phase:"finalizing",current:0,total:0});
          await checkpoint();
          store.resolveItem(sourceId, "scan", "ingest");
        } catch (error) {
          isolateSourceFailure(sourceId, "ingest", error);
          continue;
        }
        const sourceErrorCount = store.resultSummary(sourceId).errors;
        const sourceErrors = store.errorDetails(sourceId);
        // Skill import errors are reported with the source, but a skill that keeps
        // failing must not hold back the conversation watermark.
        // Only skips that need an automatic retry hold back the source watermark.
        const hasUncommittedSkips = stage.fileRetry === "automatic" || result.hasUncommittedSkips;
        const canPublishCheckpoints = store.conversationErrorCount(sourceId) === 0 && !result.hasUncommittedSkips;
        const conversationScanSucceeded = canPublishCheckpoints && stage.fileRetry !== "automatic";
        failureCount += sourceErrorCount;
        for (const detail of sourceErrors.map((item) => `${item.conversationId}: ${item.reason}`)) {
          if (failures.length >= 1000) break;
          failures.push(detail);
        }
        const now = new Date().toISOString();
        signal.throwIfAborted();
        if (canPublishCheckpoints) {
          // Raw records and required jobs are durable now; model outcomes cannot invalidate this checkpoint.
          // Cancellation may retain committed batches. Keep source-wide completion below
          // publication so an interrupted scan can safely replay the remaining conversations.
          await publishSourceCheckpoints(store, checkpoints, sourceId, () => waitWhilePaused(signal));
        }
        const nextSourceState: PersistedSourceState = {
          ...stored,
          ...(conversationScanSucceeded ? { recoveryPending: false, syncBoundaryAt: stored.syncBoundaryAt ?? result.latestSeenAt } : {}),
          messageCount: checkpoints.messageCount(sourceId),
          ...(conversationScanSucceeded
            ? { lastScannedAt: now }
            : stored.lastScannedAt ? { lastScannedAt: stored.lastScannedAt } : {}),
          ...(conversationScanSucceeded && preparedContentHashes.has(sourceId)
            ? { contentHash: preparedContentHashes.get(sourceId) }
            : stored.contentHash ? { contentHash: stored.contentHash } : {}),
          // An unfinished recent turn keeps the watermark at its latest activity,
          // so the next incremental scan re-reads its conversation and captures it.
          latestSeenAt: conversationScanSucceeded
            ? (result.retryFrom ?? result.latestSeenAt ?? stored.latestSeenAt)
            : stored.latestSeenAt
        };
        await writeState(statePath, { ...state, sources: { ...state.sources, [sourceId]: nextSourceState } }, signal);
        // A pause can arrive while the source state is being published. Keep
        // its stopped progress until resumed, before publishing source-done.
        await checkpoint();
        if (scan.jobId !== jobId) throw new MemoryServiceError("conflict", "Agent source scan was replaced");
        state.sources[sourceId] = nextSourceState;
        const details = [...store.results(sourceId, "0", 500)];
        const summary = store.resultSummary(sourceId);
        setScan({ ...scan, results: [...(scan.results ?? []), {
          sourceId, discoveredConversations: summary.conversations,
          emittedMessages: store.count(sourceId), skipped: result.skipped,
          skills:skillResult.skills,conversationErrorCount:store.conversationErrorCount(sourceId),
          memoryIds: details.flatMap((row) => row.memoryId ? [row.memoryId] : []),
          memoryIdCount: summary.memories, errorCount: Math.max(sourceErrorCount, summary.errors),
          detailsTruncated: store.resultCount(sourceId) > 500,
          errors: sourceErrors
        }] });
        store.saveSourceState({
          sourceId,
          mode,
          phase: sourceErrorCount > 0 || hasUncommittedSkips ? "failed" : "done",
          messageCount: result.messageCount,
          resultCount: store.resultCount(sourceId),
          errorCount: sourceErrorCount,
          updatedAt: now
        });
      }
      for (const adapter of skillOnly) {
        await waitWhilePaused(signal);
        signal.throwIfAborted();
        const sourceId = adapter.descriptor.sourceId;
        const skillResult = await syncSkills(sourceId, persistentScanMode(request.mode));
        if (adapter === skillOnly.at(-1))
          showProgress({ sourceId: request.sourceId, phase: "finalizing", current: 0, total: 0 });
        // The full registry includes Agents with neither a root nor any data. Reconcile
        // their missing installations as before, but do not count them as synced Agents.
        if (request.sourceId === "all" && skillResult.rootStatus !== "present" && !skillResult.errorCount) {
          if (reusedFailedJob && skillResult.rootStatus === "missing" && adapter.scanDirectories?.length) {
            let directories = adapter.scanDirectories;
            if (adapter.getRetirableScanDirectories) {
              // Probe outside the transaction and discard observations made across a pause.
              let generation: number;
              do {
                generation = pauseCount;
                directories = await adapter.getRetirableScanDirectories();
                await checkpoint();
              } while (generation !== pauseCount);
            }
            if (directories.length) store.retireMissingSource(sourceId, directories);
          }
          continue;
        }
        const summary = store.resultSummary(sourceId);
        setScan({
          ...scan,
          results: [
            ...(scan.results ?? []),
            {
              sourceId,
              discoveredConversations: 0,
              emittedMessages: 0,
              skipped: 0,
              memoryIdCount: skillResult.memoryIdCount,
              skills: skillResult.skills,
              conversationErrorCount: store.conversationErrorCount(sourceId),
              errorCount: summary.errors,
              errors: store.errorDetails(sourceId),
              detailsTruncated: summary.errors > 500
            }
          ]
        });
        failureCount += summary.errors;
        for (const detail of skillResult.errors) {
          if (failures.length >= 1000) break;
          failures.push(detail);
        }
      }
      // A source disappearing between attempts must not erase its unresolved failures.
      for (const sourceId of store.unresolvedSourceIds()) {
        if (scan.results?.some((result) => result.sourceId === sourceId)) continue;
        // A failed job may still have unreported errors even without a saved source phase.
        if (!reusedFailedJob && skillOnly.some((adapter) => adapter.descriptor.sourceId === sourceId)) continue;
        const summary = store.resultSummary(sourceId);
        const errors = store.errorDetails(sourceId);
        failureCount += summary.errors;
        failures.push(...errors.slice(0, 3).map((item) => `${sourceId}: ${item.reason}`));
        setScan({ ...scan, results: [...(scan.results ?? []), { sourceId, discoveredConversations: summary.conversations, emittedMessages: store.count(sourceId),
          skipped: 0, memoryIdCount: summary.memories, errorCount: summary.errors, errors }] });
      }
      await checkpoint();
      // A recovered job can contain staged work for a source whose path is
      // temporarily unavailable (or no longer registered). Keep the job
      // retryable rather than publishing success for only the visible sources.
      const unavailableSources = store.unfinishedSourceIds().filter(sourceId => !available.some(adapter => adapter.descriptor.sourceId === sourceId));
      if (unavailableSources.length > 0) {
        throw new Error(`Agent source scan has unfinished unavailable sources: ${unavailableSources.join(", ")}`);
      }
      if (failureCount > 0) {
        if (failedSources.has(request.sourceId)) throw failedSources.get(request.sourceId);
        throw new Error(`Agent source scan completed with ${failureCount} import failure${failureCount === 1 ? "" : "s"}: ${failures.slice(0, 3).join("; ")}`);
      }
      if (scan.progress) setScan({ ...scan, progress:{ ...scan.progress,phase:"done" } });
      persistCompletion(null);
    } catch (error) {
      if (signal.aborted) {
        const meta = store?.getMeta();
        if (meta) store!.saveMeta({ ...meta, phase: "stopped", updatedAt: new Date().toISOString() });
      } else {
        persistCompletion(error instanceof Error ? error.message || "Agent source import failed" : String(error));
      }
      throw error;
    } finally {
      store?.close();
      checkpoints?.close();
      if (canceledScanJobs.has(jobId)) {
        // Windows cannot unlink SQLite while its handle is open. Explicit
        // cancellation clears this job; shutdown still preserves retry state.
        const path = join(scanStoreDirectory, `${jobId}.sqlite`);
        try {
          await Promise.all([rm(path, { force: true }), rm(`${path}-wal`, { force: true }), rm(`${path}-shm`, { force: true })]);
        } finally {
          canceledScanJobs.delete(jobId);
        }
      }
    }
  }

  async function pauseScan(input: ScanControlInput = {}): Promise<ScanControlResult> {
    if (clearing) return controlResult("conflict");
    if (!matchesScanExecution(scan, input.expectedExecution) || (input.expectedVersion && (!scan.version || compareScanVersions(scan.version, input.expectedVersion) !== 0))) return controlResult("conflict");
    if (canceling) return controlResult("conflict");
    if (scan.completedAt) return controlResult("already_terminal");
    if (scanPaused || scan.progress?.phase === "stopped") return controlResult("applied");
    if (!scan.running || !scanAbortController || !activeScanRequest) {
      return controlResult("already_terminal");
    }
    progressBeforePause = scan.progress;
    scanPaused = true;
    pauseCount++;
    setScan({
      ...scan,
      running: false,
      progress: {
        sourceId: scan.progress?.sourceId ?? activeScanRequest.sourceId,
        phase: "stopped",
        pausedPhase: scan.progress?.phase,
        current: scan.progress?.current ?? 0,
        total: scan.progress?.total ?? 0,
        message: "Agent source scan paused"
      }
    });
    logger.info("scan.paused", { jobId: scan.jobId, attemptId:scan.attemptId, sourceId: progressBeforePause?.sourceId ?? activeScanRequest.sourceId, phase:progressBeforePause?.phase, current:progressBeforePause?.current });
    return controlResult("applied");
  }

  async function cancelScan(input: ScanControlInput = {}): Promise<ScanControlResult> {
    if (!matchesScanExecution(scan, input.expectedExecution) || (input.expectedVersion && (!scan.version || compareScanVersions(scan.version, input.expectedVersion) !== 0))) return controlResult("conflict");
    if (cancellationCompletion) return cancellationCompletion;
    if (scan.completedAt) return controlResult("already_terminal");
    const controller = scanAbortController;
    if (!controller && !scanPaused && scan.progress?.phase !== "stopped") return controlResult("already_terminal");
    if (canceling) return controlResult("conflict");
    const jobId = scan.jobId;
    const sourceId = activeScanRequest?.sourceId;
    canceling = true;
    scanPaused = false;
    controller?.abort();
    if (jobId) canceledScanJobs.add(jobId);
    resumePausedScan?.();
    resumePausedScan = undefined;
    const completion = (async (): Promise<ScanControlResult> => {
      await Promise.all([...activeScans]);
      if (jobId) {
        const path = join(scanStoreDirectory, `${jobId}.sqlite`);
        await Promise.all([rm(path, { force: true }), rm(`${path}-wal`, { force: true }), rm(`${path}-shm`, { force: true })]);
      }
      setScan({ ...emptyScanState(), jobId: scan.jobId, attemptId: scan.attemptId, startedAt: scan.startedAt, sourceId: scan.sourceId, status: "cancelled" });
      activeScanRequest = undefined;
      progressBeforePause = null;
      logger.info("scan.canceled", { jobId, sourceId });
      return controlResult("applied");
    })();
    cancellationCompletion = completion;
    try {
      return await completion;
    } finally {
      if (cancellationCompletion === completion) cancellationCompletion = undefined;
      canceling = false;
    }
  }

  async function scanResults(jobId: string, cursor = "0", limit = 100): Promise<{ items: Array<{ sourceId: string; conversationId: string; memoryId?: string; error?: string }>; nextCursor: string | null; attemptId?: string }> {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(jobId)) throw new MemoryServiceError("invalid_argument", "Invalid scan job id");
    const path = join(scanStoreDirectory, `${jobId}.sqlite`);
    if (!existsSync(path)) return { items: [], nextCursor: null };
    const store = await openMemoryAgentSourceScanStore(path, { jobId, sourceId: "all", mode: "incremental", phase: "ingest", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    try {
      const attemptId = store.getMeta()?.attemptId;
      const separator = cursor.lastIndexOf("/");
      if (separator >= 0) {
        if (cursor.slice(0, separator) !== attemptId) throw new MemoryServiceError("conflict", "Scan attempt changed; reload results from the first page");
        cursor = cursor.slice(separator + 1);
      }
      const safeLimit = Math.min(500, Math.max(1, limit));
      const safeCursor = Number.isFinite(Number(cursor)) && Number(cursor) >= 0 ? String(Math.floor(Number(cursor))) : "0";
      const rows = [...store.results(undefined, safeCursor, safeLimit)];
      const items = rows.map(({ cursor: _cursor, ...item }) => item);
      const nextCursor = rows.length < safeLimit ? null : `${attemptId}/${rows.at(-1)!.cursor}`;
      return { items, nextCursor, attemptId };
    } finally {
      store.close();

    }
  }

  let unitsSinceYield = 0;
  let lastYieldAt = performance.now();
  async function waitWhilePaused(signal: AbortSignal): Promise<void> {
    if (performance.now() - lastPermissionCheck >= 16) {
      lastPermissionCheck = performance.now();
      if (!canScan()) {
        // Abort synchronously, but never await our own active writer.
        void cancelScan().catch(error => logger.warn("scan.cancel_failed", memoryErrorFields(error)));
      }
    }
    if (++unitsSinceYield >= 100 || performance.now() - lastYieldAt >= 16) {
      await yieldEventLoop();
      unitsSinceYield = 0;
      lastYieldAt = performance.now();
    }
    signal.throwIfAborted();
    while (scanPaused) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          resumePausedScan = undefined;
          reject(signal.reason ?? new Error("Agent source scan canceled"));
        };
        resumePausedScan = () => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
    signal.throwIfAborted();
  }

  /** Explicit connection events take precedence over legacy local state. */
  async function skillsDisconnected(sourceId: string, stored: PersistedSourceState | undefined): Promise<boolean> {
    const connectionState = options.service.agentSkillConnectionState?.(sourceId);
    if (connectionState) return connectionState === "disconnected";
    return isUserDisconnected(stored) || options.service.agentSkillsDisconnected(sourceId);
  }

  async function connectionState(sourceId: string): Promise<{ connectionState: "connected" | "disconnected" | null; connectionEvent?: ConnectionEvent }> {
    registry.require(sourceId);
    const state = await readState();
    const explicit = options.service.agentSkillConnectionState?.(sourceId);
    const event = options.service.agentSkillConnectionEvent?.(sourceId);
    const connectionEvent = event ? { connectionEvent: event } : {};
    const stored = state.sources[sourceId];
    // A pending local removal can outlive a failed notification, leaving stale
    // connected KV. Only a completed removal or a strictly newer committed
    // reconnect revision may supersede the pending local removal.
    const pendingRemoval = Boolean(
      stored?.autoInjectSuppressed
      && stored.status !== "not_connected"
      && !(event?.state === "connected" && isSuppressionSuperseded(stored.suppressedRevision, event))
    );
    if (pendingRemoval || (stored?.autoInjectSuppressed && !explicit)) {
      return { connectionState: "disconnected", ...connectionEvent };
    }
    return { connectionState: explicit ?? (await options.service.agentSkillsDisconnected?.(sourceId) ? "disconnected" : null), ...connectionEvent };
  }

  async function automaticConnectionAllowed(sourceId: string): Promise<boolean> {
    return (await connectionState(sourceId)).connectionState !== "disconnected";
  }

  async function reconcileInstallationRemoval(sourceId: string, kind: "skill" | "plugin", action?: ConnectionAction): Promise<void> {
    const baseline = action ? compensation.after(action) : await compensation.baseline(sourceId);
    const target = integrationRegistry.get(sourceId)!;
    const state = await readState();
    const stored = state.sources[sourceId];
    const pendingLocalRemoval = !action && stored?.autoInjectSuppressed && stored.status !== "not_connected";
    const baselineRevision = action
      ? (typeof action.event?.revision === "number"
        ? action.event.revision
        : action.startedEventKnown ? (action.startedEvent?.revision ?? 0) : stored?.suppressedRevision)
      : (baseline.event?.revision ?? 0);
    let owned: PersistedSourceState = {
      ...(stored ?? emptySourceState()),
      status: kind === "plugin" ? "plugin_installed" : "skill_installed",
      autoInjectSuppressed: true,
      ...(typeof baselineRevision === "number" ? { suppressedRevision: baselineRevision } : {})
    };
    state.sources[sourceId] = owned;
    const save = async (snapshot: PersistedState) => {
      try { await persist(snapshot); }
      catch (error) {
        if (action) throw new Error(`Skill sharing is stopped. Cleanup state could not be saved. Retry removal. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        throw error;
      }
    };
    const saveLatest = async () => {
      let latest: PersistedSourceState | undefined;
      do { latest = state.sources[sourceId]; await save(state); }
      while (state.sources[sourceId] !== latest);
    };
    const remove = kind === "plugin" && target.uninstallPlugin
      ? [() => target.uninstallPlugin!(sourceId), ...(!target.pluginUninstallIncludesSkills ? [() => target.uninstall(sourceId)] : [])]
      : [() => target.uninstall(sourceId)];
    try {
      if (!action || owned.suppressedRevision !== stored?.suppressedRevision) await save(state);
      await compensation.compensate(sourceId, baseline, {
        remove,
        install: async desiredKind => {
          if (desiredKind === "plugin") {
            if (!target.installPlugin) throw new Error("Cannot restore explicitly connected plugin");
            await target.installPlugin(sourceId);
          } else await target.install(renderMemmyDefaultSkillManifest(sourceId));
        },
        commit: async decision => {
          const current = state.sources[sourceId];
          if (current === owned || decision.kind || decision.event?.state === "disconnected") {
            const next = { ...(current ?? owned) };
            if (decision.kind) {
              next.status = decision.kind === "plugin" ? "plugin_installed" : "skill_installed";
              delete next.autoInjectSuppressed;
              delete next.suppressedRevision;
            } else if (!pendingLocalRemoval || decision.event?.state === "disconnected") {
              next.status = "not_connected";
              next.autoInjectSuppressed = true;
              const settledRevision = decision.event?.revision ?? owned.suppressedRevision;
              if (typeof settledRevision === "number") next.suppressedRevision = settledRevision;
            }
            await save({ ...state, sources: { ...state.sources, [sourceId]: next } });
            if (state.sources[sourceId] === current) state.sources[sourceId] = owned = next;
          }
          if (state.sources[sourceId] !== owned) await saveLatest();
        }
      }, action);
    } finally {
      if (state.sources[sourceId] !== owned) await saveLatest();
    }
  }

  function hasSupersedingDecision(decision: {
    kind?: "skill" | "plugin";
    event?: ConnectionEvent;
    pendingLocalDisconnect?: boolean;
  }): boolean {
    return Boolean(decision.kind || decision.event || decision.pendingLocalDisconnect);
  }

  async function reconcileSupersededConnect(
    sourceId: string,
    attemptedKind: "skill" | "plugin",
    before: Awaited<ReturnType<typeof readSkillInstallationState>> | undefined,
    action: ConnectionAction,
    fallbackEvent?: ConnectionEvent
  ): Promise<void> {
    const target = integrationRegistry.get(sourceId)!;
    const state = await readState();
    let owned = state.sources[sourceId];
    const saveLatest = async () => {
      let latest: PersistedSourceState | undefined;
      do { latest = state.sources[sourceId]; await persist(state); }
      while (state.sources[sourceId] !== latest);
    };
    const installDesired = async (desiredKind: "skill" | "plugin") => {
      if (desiredKind === "plugin") {
        if (!target.installPlugin) throw new Error("Cannot restore explicitly connected plugin");
        await target.installPlugin(sourceId);
      } else {
        await target.install(renderMemmyDefaultSkillManifest(sourceId));
      }
    };
    const remove = [async () => {
      const current = await readSkillInstallationState(target, sourceId, () => undefined);
      const shouldRemovePlugin = Boolean(target.uninstallPlugin)
        && (attemptedKind === "plugin" || before?.pluginInstalled === true || current.pluginInstalled === true);
      if (shouldRemovePlugin) {
        await target.uninstallPlugin!(sourceId);
        if (!target.pluginUninstallIncludesSkills) await target.uninstall(sourceId);
      } else {
        await target.uninstall(sourceId);
      }
    }];
    try {
      await compensation.compensate(sourceId, compensation.afterConnectAttempt(action, fallbackEvent), {
        remove,
        install: installDesired,
        ensureInstalled: async desiredKind => {
          const current = await readSkillInstallationState(target, sourceId, () => undefined);
          if (desiredKind === "plugin") {
            if (current.pluginInstalled !== true || !current.skillInstalled) {
              await installDesired("plugin");
            }
            return;
          }
          if (before?.pluginInstalled === false && current.pluginInstalled === true && target.uninstallPlugin) {
            await target.uninstallPlugin(sourceId);
            if (!target.pluginUninstallIncludesSkills) await target.uninstall(sourceId);
            await installDesired("skill");
            return;
          }
          if (!current.skillInstalled) await installDesired("skill");
        },
        commit: async decision => {
          const current = state.sources[sourceId];
          if (decision.kind || decision.event?.state === "disconnected") {
            const next: PersistedSourceState = { ...(current ?? emptySourceState()) };
            if (decision.kind) {
              next.status = decision.kind === "plugin" ? "plugin_installed" : "skill_installed";
              delete next.autoInjectSuppressed;
              delete next.suppressedRevision;
            } else {
              next.status = "not_connected";
              next.autoInjectSuppressed = true;
              if (typeof decision.event?.revision === "number") {
                next.suppressedRevision = decision.event.revision;
              }
            }
            await persist({ ...state, sources: { ...state.sources, [sourceId]: next } });
            if (state.sources[sourceId] === current) state.sources[sourceId] = owned = next;
          }
          if (state.sources[sourceId] !== owned) await saveLatest();
        }
      }, action);
    } finally {
      if (state.sources[sourceId] !== owned) await saveLatest();
    }
  }

  async function mutateConnection(
    sourceId: string, kind: "plugin" | "skill", method: "POST" | "DELETE",
    installType: "manual" | "auto_inject" = "manual", isAutomaticInstallAllowed?: () => boolean
  ): Promise<unknown> {
    const action = installType === "manual" ? await compensation.begin(sourceId, method === "POST" ? "connected" : "disconnected", kind) : undefined;
    let successful = false;
    try {
      if (installType === "auto_inject" && method === "POST") await compensation.capture(sourceId);
      const result = await mutateConnectionOperation(sourceId, kind, method, installType, isAutomaticInstallAllowed, action);
      successful = true;
      return result;
    } finally { await compensation.settle(action, successful); }
  }

  async function mutateConnectionOperation(
    sourceId: string,
    kind: "plugin" | "skill",
    method: "POST" | "DELETE",
    installType: "manual" | "auto_inject" = "manual",
    isAutomaticInstallAllowed?: () => boolean,
    action?: ConnectionAction
  ): Promise<unknown> {
    const guard = async () => {
      if (isAutomaticInstallAllowed && !isAutomaticInstallAllowed()) throw new Error("Automatic integration permission revoked");
      if (!(await automaticConnectionAllowed(sourceId))) throw new Error("Automatic integration blocked by disconnection or pending cleanup");
      if (isAutomaticInstallAllowed && !isAutomaticInstallAllowed()) throw new Error("Automatic integration permission revoked");
    };
    if (installType === "auto_inject" && method === "POST") await guard();
    if (installType === "auto_inject" && method === "DELETE") return reconcileInstallationRemoval(sourceId, kind);
    if (isAutomaticInstallAllowed && !isAutomaticInstallAllowed()) return;
    const adapter = registry.require(sourceId);
    if (method === "POST" && !(await adapter.detect())) {
      throw new MemoryServiceError("not_found", `${adapter.descriptor.displayName} is not installed`);
    }
    if (isAutomaticInstallAllowed && !isAutomaticInstallAllowed()) return;
    const target = integrationRegistry.get(sourceId);
    if (!target) throw new MemoryServiceError("invalid_argument", `Agent source ${sourceId} cannot be connected automatically`);
    const notifyConnection = (
      connectionState: "connected" | "disconnected",
      connectionKind: "skill" | "plugin" = kind,
      connectionEventId?: string
    ) => options.service.reconcileAgentSkills({
      sourceAgentId: sourceId,
      complete: false,
      connectionState,
      connectionKind,
      ...(connectionEventId ? { connectionEventId } : {}),
      disconnected: connectionState === "disconnected",
      skills: []
    });
    if (method === "POST") {
      if (!(await target.resolveRootDirectory())) {
        throw new MemoryServiceError("not_found", `${adapter.descriptor.displayName} is not installed`);
      }
      if (isAutomaticInstallAllowed && !isAutomaticInstallAllowed()) return;
      const installationBefore = installType === "auto_inject"
        ? undefined
        : await readSkillInstallationState(target, sourceId);
      if (installType === "auto_inject") await guard();
      let installError: unknown;
      try {
        if (kind === "plugin") {
          if (!target.installPlugin) {
            throw new MemoryServiceError("invalid_argument", `${adapter.descriptor.displayName} does not support automatic Hook or plugin installation`);
          }
          await target.installPlugin(sourceId);
        } else {
          await target.install(renderMemmyDefaultSkillManifest(sourceId));
        }
      } catch (error) { installError = error; }
      if (installType === "auto_inject") {
        try { await guard(); } catch (authorizationError) {
          try { await reconcileInstallationRemoval(sourceId, kind); }
          catch (cleanupError) { throw new AggregateError([installError, authorizationError, cleanupError].filter(Boolean), "Automatic integration could not be confirmed. Cleanup failed. Retry removal."); }
          throw new AggregateError([installError, authorizationError].filter(Boolean), "Automatic integration canceled; installed files removed.");
        }
      }
      if (installError) {
        if (action && hasSupersedingDecision(await compensation.inspectConnectAttempt(action))) {
          await reconcileSupersededConnect(sourceId, kind, installationBefore, action);
        }
        throw installError;
      }
      if (
        action
        && (
          compensation.currentAction(sourceId) !== action
          || hasSupersedingDecision(await compensation.inspectConnectAttempt(action))
        )
      ) {
        await reconcileSupersededConnect(sourceId, kind, installationBefore, action);
        throw new Error("Agent connection was superseded by a newer connection action.");
      }
      if (installationBefore && action) {
        let notification: Awaited<ReturnType<typeof notifyConnection>>;
        try {
          notification = await notifyConnection("connected", kind, action.attemptEventId);
        } catch (error) {
          let fallbackEvent = action.startedEvent;
          const initialDecision = await compensation.inspectConnectAttempt(action, fallbackEvent);
          if (hasSupersedingDecision(initialDecision)) {
            await reconcileSupersededConnect(sourceId, kind, installationBefore, action, fallbackEvent);
            throw error;
          }
          const freshInstall = !installationBefore.skillInstalled && installationBefore.pluginInstalled === false;
          const ownEvent = initialDecision.ownCommittedEvent;
          const shouldCompensateDisconnect = (freshInstall && action.startedEvent?.state !== "connected")
            || Boolean(ownEvent && action.startedEvent?.state === "disconnected");
          if (shouldCompensateDisconnect) {
            try {
              const notification = await notifyConnection("disconnected", kind);
              compensation.record(action, notification.connectionEvent);
              if (notification.connectionEvent) fallbackEvent = notification.connectionEvent;
            } catch (compensationError) {
              if (hasSupersedingDecision(await compensation.inspectConnectAttempt(action, fallbackEvent))) {
                await reconcileSupersededConnect(sourceId, kind, installationBefore, action, fallbackEvent);
                throw error;
              }
              const state = await readState();
              state.sources[sourceId] = {
                ...(state.sources[sourceId] ?? emptySourceState()),
                status: kind === "plugin" ? "plugin_installed" : connectionStatus(sourceId)
              };
              await persist(state);
              throw new AggregateError([error, compensationError],
                "Agent connection result is uncertain. Integration retained so disconnection can be retried.");
            }
          } else if (ownEvent && action.startedEvent?.state === "connected" && action.startedEvent.kind && action.startedEvent.kind !== kind) {
            try {
              const restored = await notifyConnection("connected", action.startedEvent.kind);
              compensation.record(action, restored.connectionEvent);
              if (restored.connectionEvent) fallbackEvent = restored.connectionEvent;
            } catch {
              // Keep the existing connected authorization if restoring prior kind fails.
            }
          }
          if (hasSupersedingDecision(await compensation.inspectConnectAttempt(action, fallbackEvent))) {
            await reconcileSupersededConnect(sourceId, kind, installationBefore, action, fallbackEvent);
            throw error;
          }
          await rollbackSkillInstallation(target, sourceId, kind, installationBefore);
          if (hasSupersedingDecision(await compensation.inspectConnectAttempt(action, fallbackEvent))) {
            await reconcileSupersededConnect(sourceId, kind, installationBefore, action, fallbackEvent);
          }
          throw error;
        }
        if (notification.connectionEvent && notification.connectionEvent.id !== action.attemptEventId) {
          if (hasSupersedingDecision(await compensation.inspectConnectAttempt(action))) {
            await reconcileSupersededConnect(sourceId, kind, installationBefore, action);
          }
          throw new Error("Agent connection was superseded by a newer connection action.");
        }
        compensation.record(action, notification.connectionEvent);
      }
    } else {
      let preparationError: Error | undefined;
      try {
        const state = await readState();
        const previous = state.sources[sourceId];
        const startedRevision = action?.startedEventKnown
          ? (action.startedEvent?.revision ?? 0)
          : previous?.suppressedRevision;
        const prepared: PersistedSourceState = {
          ...(previous ?? emptySourceState()),
          status: kind === "plugin" ? "plugin_installed" : connectionStatus(sourceId),
          autoInjectSuppressed: true,
          ...(typeof startedRevision === "number" ? { suppressedRevision: startedRevision } : {})
        };
        if (typeof startedRevision !== "number") delete prepared.suppressedRevision;
        state.sources[sourceId] = prepared;
        await persist(state);
      } catch (error) {
        preparationError = error instanceof Error ? error : new Error(String(error));
      }
      try {
        const notification = await notifyConnection("disconnected");
        compensation.record(action, notification.connectionEvent);
      } catch (error) {
        if (preparationError) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new AggregateError([preparationError, error],
            `Agent disconnection could not be confirmed. Cleanup state could not be saved. Retry removal. ${preparationError.message} ${reason}`);
        }
        throw error;
      }
      if (preparationError) {
        throw new Error(`Skill sharing is stopped. Cleanup state could not be saved. Retry removal. ${preparationError.message}`,
          { cause: preparationError });
      }
      try {
        await reconcileInstallationRemoval(sourceId, kind, action);
        const state = await readState();
        const status = state.sources[sourceId]?.status ?? "not_connected";
        logger.info(status === "not_connected" ? "connection.removed" : "connection.installed", { sourceId, kind });
        return { ok: true, sourceId, status };
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("Skill sharing is stopped. Cleanup state")) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`Skill sharing is stopped. Integration cleanup failed. Retry removal. ${reason}`, { cause: error });
      }
    }
    try {
      const state = await readState();
      const expectedStatus = kind === "plugin" ? "plugin_installed" : "skill_installed";
      if (action && compensation.currentAction(sourceId) !== action) {
        return { ok: true, sourceId, status: state.sources[sourceId]?.status ?? expectedStatus };
      }
      const stored = state.sources[sourceId] ?? emptySourceState();
      const nextState: PersistedSourceState = {
        ...stored,
        status: expectedStatus
      };
      delete nextState.autoInjectSuppressed;
      delete nextState.suppressedRevision;
      const next = { ...state, sources: { ...state.sources, [sourceId]: nextState } };
      await persist(next);
      // Check before replacing the cached source: another local removal may
      // have published retryable suppression while this durable write waited.
      if (installType === "auto_inject") await guard();
      if (action && compensation.currentAction(sourceId) !== action) {
        await persist(state);
        return { ok: true, sourceId, status: state.sources[sourceId]?.status ?? expectedStatus };
      }
      state.sources[sourceId] = nextState;
      logger.info("connection.installed", { sourceId, kind });
      return { ok: true, sourceId, status: state.sources[sourceId].status };
    } catch (error) {
      if (installType === "auto_inject") {
        try { await guard(); } catch (authorizationError) {
          try { await reconcileInstallationRemoval(sourceId, kind); }
          catch (cleanupError) { throw new AggregateError([error, authorizationError, cleanupError], "Automatic integration could not be confirmed. Cleanup failed. Retry removal."); }
          throw new AggregateError([error, authorizationError], "Automatic integration canceled; installed files removed.");
        }
      }
      throw error;
    }
  }

  function scheduleAutomation(delay: number, startup: boolean): void {
    if (disposed || clearing) return;
    scanTimer = setTimeout(() => {
      scanTimer = undefined;
      activeAutomation = runAutomation(startup)
        .catch((error) => logger.warn("automation.failed", memoryErrorFields(error)))
        .finally(() => scheduleAutomation(
          options.scheduledScanIntervalMs ?? SCHEDULED_SCAN_INTERVAL_MS,
          false
        ));
    }, delay);
    scanTimer.unref?.();
  }

  async function runAutomation(startup: boolean): Promise<void> {
    if (disposed || clearing || canceling || scan.running || scanPaused || scan.progress?.phase === "stopped") return;

    const config = loadMemmyConfig(configPath).config.agentAccess;
    if (!canScan()) return;
    const generation = automationGeneration;
    const isCurrent = () => !disposed && !clearing && generation === automationGeneration && canScan();
    const canInstall = () => isCurrent() && loadMemmyConfig(configPath).config.agentAccess.autoInjectSkill;
    // Refresh an existing connection even when automatic *new* connections are
    // disabled. Explicit removal remains authoritative.
    const refreshTarget = integrationRegistry.get("opencode");
    if (registry.get("opencode") && refreshTarget?.isInstalledHookCurrent) {
      const stateBeforeRefresh = await readState();
      const opencodeStored = stateBeforeRefresh.sources.opencode;
      const opencodeEvent = options.service.agentSkillConnectionEvent?.("opencode");
      const opencodePendingRemoval = Boolean(
        opencodeStored?.autoInjectSuppressed
        && opencodeStored.status !== "not_connected"
        && !(opencodeEvent?.state === "connected" && isSuppressionSuperseded(opencodeStored.suppressedRevision, opencodeEvent))
      );
      if (!opencodePendingRemoval
        && (opencodeStored?.status === "plugin_installed" || await refreshTarget.isInstalled("opencode"))) {
        try {
          if (!(await refreshTarget.isInstalledHookCurrent())) {
            if (isCurrent() && await automaticConnectionAllowed("opencode")) {
              await mutateConnection("opencode", "plugin", "POST", "auto_inject", isCurrent);
            }
          }
        } catch (error) {
          logger.warn("connection.auto_update_failed", { sourceId: "opencode", ...memoryErrorFields(error) });
        }
      }
    }

    if (config.autoInjectSkill) {
      const discovered = await list();
      for (const source of discovered.sources) {
        if (!canInstall()) return;
        if (!source.available || !await automaticConnectionAllowed(source.sourceId)) continue;
        const checkDshUpdate = source.sourceId === "deepseek_harness" && source.status === "plugin_installed";
        if (source.status !== "not_connected" && !checkDshUpdate) continue;
        try {
          if (checkDshUpdate) {
            const target = integrationRegistry.get(source.sourceId);
            if (await target?.isInstalledHookCurrent?.() !== false) continue;
            if (!canInstall() || !await automaticConnectionAllowed(source.sourceId)) continue;
          }
          const kind = agentConnectionKind(source.sourceId);
          await mutateConnection(source.sourceId, kind, "POST", "auto_inject", canInstall);
        } catch (error) {
          logger.warn("connection.auto_install_failed", { sourceId: source.sourceId, ...memoryErrorFields(error) });
        }
      }
    }
    const current = loadMemmyConfig(configPath).config.agentAccess;
    const enabled = startup ? current.autoScanKnownAgents : current.watchFileChanges;
    if (enabled && isCurrent()) await startScan({ sourceId: "all" });
  }

  async function clearAllData(): Promise<ReturnType<MemoryService["clearAllData"]>> {
    if (disposed) throw new MemoryServiceError("conflict", "Agent source executor is shutting down");
    if (clearing) throw new MemoryServiceError("conflict", "Memory data is already being cleared");
    clearing = true;
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = undefined;
    try {
      if (scan.running || scanPaused || scan.progress?.phase === "stopped") {
        const cancelled = await cancelScan({ expectedVersion: scan.version });
        if (cancelled.outcome === "conflict") {
          throw new MemoryServiceError("conflict", "Could not stop the Agent source scan before clearing Memory data");
        }
      }
      if (activeAutomation) await activeAutomation;
      await Promise.all([...activeScans]);

      const current = await readState();
      const sources = Object.fromEntries(Object.entries(current.sources).map(([sourceId, source]) => [sourceId, {
        status: source.status,
        ...(source.autoInjectSuppressed === true ? {
          autoInjectSuppressed: true,
          ...(typeof source.suppressedRevision === "number" ? { suppressedRevision: source.suppressedRevision } : {})
        } : {}),
        messageCount: 0,
        lastScannedAt: null,
        latestSeenAt: null
      } satisfies PersistedSourceState]));
      const resetState: PersistedState = { version: 2, legacyRecoveryChecked: true, sources };
      await persist(resetState);
      statePromise = Promise.resolve(resetState);

      await removeScanDatabases(scanStoreDirectory);
      await removeSQLiteDatabase(`${statePath}.checkpoints.sqlite`);
      scanPaused = false;
      activeScanRequest = undefined;
      progressBeforePause = null;
      resumePausedScan = undefined;
      setScan(emptyScanState());

      return await options.service.clearAllData();
    } finally {
      clearing = false;
      if (!disposed && automationStarted) {
        const config = loadMemmyConfig(configPath).config.agentAccess;
        scheduleAutomation(
          config.autoScanKnownAgents
            ? options.initialScanDelayMs ?? INITIAL_SCAN_DELAY_MS
            : options.scheduledScanIntervalMs ?? SCHEDULED_SCAN_INTERVAL_MS,
          config.autoScanKnownAgents
        );
      }
    }

  }

  return {
    list,
    connectionState,
    clearAllData,
    startScan,
    scanStatus: snapshot,
    scanIdentity: () => ({ jobId:scan.jobId,attemptId:scan.attemptId,progress:scan.progress }),
    pauseScan,
    cancelScan,
    scanResults,
    mutateConnection,
    reconcileScanPermission,
    startAutomation() {
      automationStarted = true;
      if (scanTimer || disposed) return;
      const config = loadMemmyConfig(configPath).config.agentAccess;
      scheduleAutomation(
        config.autoScanKnownAgents
          ? options.initialScanDelayMs ?? INITIAL_SCAN_DELAY_MS
          : options.scheduledScanIntervalMs ?? SCHEDULED_SCAN_INTERVAL_MS,
        config.autoScanKnownAgents
      );
    },
    async dispose() {
      disposed = true;
      if (scanTimer) clearTimeout(scanTimer);
      scanTimer = undefined;
      scanPaused = false;
      scanAbortController?.abort();
      resumePausedScan?.();
      resumePausedScan = undefined;
      await activeAutomation;
      await Promise.all(activeScans);
    }
  };
}

async function removeScanDatabases(directory: string): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return;
    throw error;
  }
  const databases = entries.filter((entry) => /\.sqlite(?:-(?:wal|shm))?$/.test(entry));
  await Promise.all(databases.map((entry) => rm(join(directory, entry), { force: true })));
}

async function removeSQLiteDatabase(path: string): Promise<void> {
  await Promise.all([path, `${path}-wal`, `${path}-shm`].map((file) => rm(file, { force: true })));
}

function findReusableScanJob(directory: string, sourceId: string, mode?: string, excludedJobs: ReadonlySet<string> = new Set()): string | null {
  if (!existsSync(directory)) return null;
  let selected: { jobId: string; updatedAt: number } | null = null;
  for (const name of readdirSync(directory).filter((value) => value.endsWith(".sqlite"))) {
    const path = join(directory, name);
    let db: InstanceType<typeof Database> | undefined;
    try {
      db = new Database(path, { readonly: true });
      const row = db.prepare("SELECT job_id AS jobId, source_id AS sourceId, mode, phase, updated_at AS updatedAt FROM scan_meta WHERE id=1").get() as { jobId: string; sourceId: string; mode?: string; phase: string; updatedAt: string } | undefined;
      const requestedMode = readScanRequestedMode(db);
      db.close();
      db = undefined;
      if (row && excludedJobs.has(row.jobId)) continue;
      if (row?.phase === "done") {
        const updatedAt = Date.parse(row.updatedAt);
        if (Number.isFinite(updatedAt) && Date.now() - updatedAt > COMPLETED_DETAILS_RETENTION_MS) {
          rmSync(path, { force: true });
          rmSync(`${path}-wal`, { force: true });
          rmSync(`${path}-shm`, { force: true });
        }
        continue;
      }
      if (row && row.sourceId === sourceId && (!mode || (requestedMode === undefined ? !row.mode || row.mode === mode : requestedMode === mode))) {
        const updatedAt = Date.parse(row.updatedAt);
        if (!selected || updatedAt > selected.updatedAt) selected = { jobId: row.jobId, updatedAt };
      }
    } catch { /* leave corrupt stores for explicit diagnostics */ }
    finally { db?.close(); }
  }
  return selected?.jobId ?? null;
}

function sameScanRequest(
  left: ReturnType<typeof normalizeScanInput>,
  right: ReturnType<typeof normalizeScanInput>
): boolean {
  return left.sourceId === right.sourceId && (right.mode === undefined || left.mode === right.mode);
}

export function createBuiltinSourceRegistry(): SourceRegistry {
  return createSourceRegistry([
    createCursorSourceAdapter(),
    createClaudeCodeSourceAdapter(),
    createCodexSourceAdapter(),
    createAntigravitySourceAdapter(),
    createOpencodeSourceAdapter(),
    createOpenclawSourceAdapter(),
    createHermesSourceAdapter(),
    createDeepseekHarnessSourceAdapter(),
    createWorkbuddySourceAdapter(),
    createPiSourceAdapter(),
    createQwenworkSourceAdapter()
  ]);
}

export function createBuiltinIntegrationRegistry(configPath: string): SkillTargetRegistry {
  return createSkillTargetRegistry([
    createCursorSkillTarget({ memmyConfigPath: configPath }),
    createClaudeCodeSkillTarget({ memmyConfigPath: configPath }),
    createCodexSkillTarget({ memmyConfigPath: configPath }),
    createAntigravitySkillTarget({ memmyConfigPath: configPath }),
    createOpencodeSkillTarget({ memmyConfigPath: configPath }),
    createOpenclawSkillTarget({ memmyConfigPath: configPath }),
    createHermesSkillTarget({ memmyConfigPath: configPath }),
    createDeepseekHarnessSkillTarget({ memmyConfigPath: configPath }),
    createWorkbuddySkillTarget(),
    createPiSkillTarget(),
    createQwenworkSkillTarget()
  ]);
}

interface StandaloneSourceStage {
  adapter: SourceAdapter;
  stored: PersistedSourceState;
  sourceId: string;
  mode: "initial_subset" | "incremental" | "full";
  staged: number;
  discovered: number;
  scanErrorCount: number;
  fileRetry: "automatic" | "manual" | null;
  resumingInitialScan: boolean;
  errors: string[];
}

async function stageStandaloneSource(
  adapter: SourceAdapter,
  stored: PersistedSourceState,
  mode: "initial_subset" | "incremental" | "full",
  store: MemoryAgentSourceScanStore,
  signal: AbortSignal,
  checkpoint: () => Promise<void>,
  onProgress: (progress: ScanProgress) => void
): Promise<StandaloneSourceStage> {
  const sourceId = adapter.descriptor.sourceId;
  const errors: string[] = [];
  let scanErrorCount = 0;
  const batch: ConversationMessage[] = [];
  let batchBytes = 0;
  let staged = 0;
  let emittedOrdinal = 0;
  const conversations = new Set<string>();
  let discovered = 0;
  const publishDiscovery = (current: number) => {
    if (current && current <= discovered) return;
    discovered = current;
    onProgress({ sourceId, phase:"scan", current, total:0 });
  };
  publishDiscovery(0);
  store.saveSourceState({
    sourceId,
    mode,
    phase: "stage",
    messageCount: store.count(sourceId),
    resultCount: store.resultCount(sourceId),
    errorCount: 0,
    updatedAt: new Date().toISOString(),
    ...(stored.latestSeenAt ? { watermarkedSince: stored.latestSeenAt } : {})
  });
  // Small complete files share the usual batch. Open a savepoint only when an
  // unfinished file would write to SQLite; a rollback restores the valid prefix.
  let file: {
    batchLength: number;
    batchBytes: number;
    staged: number;
    ordinal: number;
    savedPrefix?: ConversationMessage[];
  } | undefined;
  const beforeWrite = () => {
    if (file && !file.savedPrefix) {
      store.beginSessionFile();
      file.savedPrefix = batch.slice(0, file.batchLength);
    }
  };
  const flushBatch = () => {
    const last = batch.at(-1);
    if (!last) return;
    beforeWrite();
    staged += store.stageBatch(batch);
    for (const message of batch) store.resolveItem(sourceId, message.conversationId, `read:${message.messageId}`);
    store.saveScanCursor(sourceId, { conversationId: last.conversationId, createdAt: last.createdAt, messageId: last.messageId, ordinal: last.ordinal ?? 0 });
    batch.length = 0;
    batchBytes = 0;
  };
  const rollBackFile = (start: NonNullable<typeof file>) => {
    if (start.savedPrefix) {
      store.finishSessionFile(false);
      batch.length = 0;
      batch.push(...start.savedPrefix);
    } else {
      batch.length = start.batchLength;
    }
    batchBytes = start.batchBytes;
    staged = start.staged;
    emittedOrdinal = start.ordinal;
  };
  let fileRetry: StandaloneSourceStage["fileRetry"] = null;
  const sessionStaging = {
    unavailable(error: NodeJS.ErrnoException) {
      // The reader already verified root access. A denied file can wait for a
      // manual full scan, but never override a missing file or directory failure.
      if ((error.code === "EACCES" || error.code === "EPERM") && error.syscall !== "scandir") {
        fileRetry ??= "manual";
      } else {
        fileRetry = "automatic";
      }
      logger.warn("source.read_skipped", { sourceId, file: basename(error.path!), errorCode: error.code });
    },
    begin() {
      if (file) throw new Error("A session file is already being staged");
      file = { batchLength: batch.length, batchBytes, staged, ordinal: emittedOrdinal };
    },
    finish(keep: boolean) {
      if (!file) return;
      try {
        if (!keep) rollBackFile(file);
        else if (file.savedPrefix) {
          try {
            flushBatch();
            store.finishSessionFile(true);
          } catch (error) {
            rollBackFile(file);
            throw error;
          }
        }
      } finally {
        file = undefined;
      }
    }
  };
  try {
    await withSessionFileStaging(sessionStaging, async () => {
      for await (const message of adapter.scan({
        ...(mode === "incremental" && stored.latestSeenAt ? { since: stored.latestSeenAt } : {}),
        order: mode === "initial_subset" ? "recent_first" : "source_default",
        // Incremental scans must honor the persisted boundary. Initial and full
        // scans read every historical message; initial scans still select only
        // the recent memory subset before capture.
        fullHistory: mode === "initial_subset" || mode === "full",
        signal,
        // Readers also emit per-message counts and a local "done". Neither represents
        // completion of a source, or the number of conversations discovered.
        onProgress(progress) {
          if (progress.phase==="scan") {
            discovered = Math.max(discovered, progress.current);
            onProgress(progress);
          } else if (progress.phase==="discover" && progress.current) publishDiscovery(progress.current);
        }
      })) {
        await checkpoint();
        conversations.add(message.conversationId);
        publishDiscovery(conversations.size);
        const normalizedMessage = message.sourceId === sourceId ? message : { ...message, sourceId };
        const bytes = Buffer.byteLength(JSON.stringify(normalizedMessage));
        if (bytes > 64 * 1024 * 1024) {
          beforeWrite();
          recordScanItemSkip(store, sourceId, message.conversationId, "record exceeds 64 MiB", `read:${message.messageId}`);
          continue;
        }
        if (batch.length && batchBytes + bytes > 8 * 1024 * 1024) flushBatch();
        batch.push({ ...normalizedMessage, ordinal: emittedOrdinal++ });
        batchBytes += bytes;
        if (batch.length >= 100 || batchBytes >= 8 * 1024 * 1024) flushBatch();
      }
      flushBatch();
    });
    store.resolveItem(sourceId, "scan", "reader");
    if (!store.getConversationMeta(sourceId, "scan")) store.resolveItem(sourceId, "scan", "legacy");
  } catch (error) {
    if (signal.aborted) throw error;
    scanErrorCount += 1;
    const reason = error instanceof Error ? error.message : "Agent source scan failed";
    if (errors.length < 1000) errors.push(`${sourceId}: ${reason}`);
    store.saveResult({ sourceId, conversationId: "scan", itemKey: "reader", error: reason });
  }
  store.saveSourceState({
    sourceId,
    mode,
    phase: scanErrorCount > 0 ? "failed" : "stage",
    messageCount: store.count(sourceId),
    resultCount: store.resultCount(sourceId),
    errorCount: scanErrorCount,
    updatedAt: new Date().toISOString(),
    ...(stored.latestSeenAt ? { watermarkedSince: stored.latestSeenAt } : {})
  });
  const resumingInitialScan = mode === "initial_subset" && !stored.lastScannedAt &&
    stored.messageCount > 0 && store.requestedMode() === null;
  return { adapter, stored, sourceId, mode, staged, discovered, scanErrorCount, fileRetry, resumingInitialScan, errors };
}

/** Ingests a source's staged turns; the Sessions it touched go to L3 even when the pass stops early. */
async function ingestStagedMessages(
  service: MemoryService,
  store: MemoryAgentSourceScanStore,
  checkpoints: SourceCheckpoints,
  stage: StandaloneSourceStage,
  signal: AbortSignal,
  checkpoint: () => Promise<void>,
  onProgress: (progress: ScanProgress) => void,
  scheduleWorker?: () => void,
  memoryAddAnalytics?: Pick<
    MemoryDesktopAddAnalytics,
    "trackAddStarted" | "trackAddSucceeded" | "trackAddFailed"
  >,
  scanMode?: MemoryDesktopAddScanMode
): ReturnType<typeof ingestStagedTurns> {
  const scannedSessionIds: string[] = [];
  try {
    return await ingestStagedTurns(
      service, store, checkpoints, stage, signal, checkpoint, onProgress, scannedSessionIds, scheduleWorker, memoryAddAnalytics, scanMode
    );
  } finally {
    if (!signal.aborted) {
      const count = store.count(stage.sourceId);
      if (count) onProgress({sourceId:stage.sourceId,phase:"saving_messages",current:count,total:count});
    }
    const savingStarted=Date.now();
    // Frozen batches are new queued jobs; wake the worker in case its drain already finished.
    try {
      if ((service.freezeScannedL3Sessions?.(scannedSessionIds) ?? 0) > 0) scheduleWorker?.();
    } catch {
      // A failed freeze must not hide the scan's own result; the idle sweep hands these Sessions over later.
    }
    logger.info("scan.save_jobs",{sourceId:stage.sourceId,jobId:store.getMeta()?.jobId,attemptId:store.getMeta()?.attemptId,durationMs:Date.now()-savingStarted});
  }
}

async function ingestStagedTurns(
  service: MemoryService,
  store: MemoryAgentSourceScanStore,
  checkpoints: SourceCheckpoints,
  stage: StandaloneSourceStage,
  signal: AbortSignal,
  checkpoint: () => Promise<void>,
  onProgress: (progress: ScanProgress) => void,
  /** Sessions this pass added turns to; the caller freezes them into L3 when the pass ends. */
  scannedSessionIds: string[],
  scheduleWorker?: () => void,
  memoryAddAnalytics?: Pick<
    MemoryDesktopAddAnalytics,
    "trackAddStarted" | "trackAddSucceeded" | "trackAddFailed"
  >,
  scanMode?: MemoryDesktopAddScanMode
): Promise<{ written: number; skipped: number; messageCount: number; errors: string[]; errorCount: number; latestSeenAt: string | null; retryFrom: string | null; hasUncommittedSkips: boolean }> {
  const { sourceId } = stage;
  const resolvedScanMode = persistentScanMode(store.getSourceState(sourceId)?.mode ?? scanMode);
  // Missing turns still need history access. Replayed turns must not restart failed summaries.
  const recovery = stage.resumingInitialScan ? { retryFailedSummaries: false } : {};
  // Memmy retains errors across attempts. A failed full scan can include turns
  // outside this automatic retry's incremental boundary or initial subset.
  const hasPriorErrors = store.requestedMode() === null && store.conversationErrorCount(sourceId) > 0;
  let written = 0;
  let messageCount = 0;
  let skipped = 0;
  let itemKey = "legacy";
  let processed = 0;
  // Staging is finished, so this total stays fixed throughout ingestion.
  const totalMessages = store.count(sourceId);
  let latestSeenAt: string | null = null;
  let retryFrom: string | null = null;
  const errors: string[] = [];
  let errorCount = 0;
  let hasUncommittedSkips = false;
  let activeConversationId: string | null = null;
  let activeConversationFailed = false;
  let wholeConversationAttempted = true;
  const noteUncommittedSkip = (reason: string, latestActivityAt: string | null) => {
    if (!sourceTurnSkipBlocksWatermark(reason)) return;
    activeConversationFailed = true;
    const effect = sourceTurnSkipWatermarkEffect(reason, latestActivityAt);
    if (effect === "rescan") hasUncommittedSkips = true;
    else if (effect === "retry" && latestActivityAt && (!retryFrom || Date.parse(latestActivityAt) < Date.parse(retryFrom))) {
      retryFrom = latestActivityAt;
    }
  };
  const noteCaptureFailure = () => {
    activeConversationFailed = true;
    hasUncommittedSkips = true;
  };
  const commitConversation = () => {
    if (!activeConversationId || activeConversationFailed || (stage.fileRetry && !wholeConversationAttempted)) return;
    if (wholeConversationAttempted) store.resolveItem(sourceId, activeConversationId, "legacy");
    const meta = store.getConversationMeta(sourceId, activeConversationId);
    if (!meta) return;
    const checkpoint = {
      sourceId,
      conversationId: activeConversationId,
      lastMessageId: meta.lastMessageId,
      lastCreatedAt: meta.lastCreatedAt,
      contentHash: meta.contentHash,
      updatedAt: new Date().toISOString()
    };
    store.saveCheckpoint(checkpoint);
  };
  const memoryIds: string[] = [];
  const flush = (force = false) => {
    if (memoryIds.length === 0 || (!force && memoryIds.length < 100)) return;
    service.enqueuePendingImportSummaries(INITIAL_SCAN_MESSAGE_LIMIT, memoryIds.splice(0));
    scheduleWorker?.();
  };
  const pages = (async function*() {
    let cursor: Parameters<ScanStore["messages"]>[1];
    while (true) {
      const page = readScanPage(store, sourceId, cursor);
      if (page.length === 0) break;
      for (const message of page) {
        // orderedTurns can consume pages without emitting a turn (unfinished
        // history or one very long turn), so checkpoint before grouping too.
        await checkpoint();
        yield message;
      }
      const last = page[page.length - 1]!;
      cursor = { conversationId: last.conversationId, createdAt: last.createdAt, messageId: last.messageId, ordinal: last.ordinal ?? 0 };
    }
  })();
  for await (const turn of orderedTurns(pages)) {
    await checkpoint();
    signal.throwIfAborted();
    // Staged message identity survives enrichment of previously missing native turn metadata.
    itemKey = `turn:${turn.messages[0]!.messageId}`;
    const turnLatest = turn.messages[turn.messages.length - 1]?.createdAt ?? null;
    if (turnLatest && (latestSeenAt === null || Date.parse(turnLatest) > Date.parse(latestSeenAt))) latestSeenAt = turnLatest;
    if (turn.conversationId !== activeConversationId) {
      commitConversation();
      activeConversationId = turn.conversationId;
      activeConversationFailed = false;
      wholeConversationAttempted = true;
    }
    const conversationMeta = store.getConversationMeta(sourceId, turn.conversationId);
    if (conversationMeta?.selected === false) {
      if (hasPriorErrors) store.resolveItem(sourceId, turn.conversationId, itemKey);
      wholeConversationAttempted = false;
      processed += turn.messages.length;
      onProgress({ sourceId, phase: "add", current: processed, total: totalMessages, message: "Capturing conversation turns" });
      continue;
    }
    const selectedTurn = store.getTurnMeta(sourceId, turn.conversationId, stableTurnIdentity(turn));
    if (selectedTurn && !selectedTurn.selected) {
      if (hasPriorErrors) store.resolveItem(sourceId, turn.conversationId, itemKey);
      wholeConversationAttempted = false;
      processed += turn.messages.length;
      onProgress({ sourceId, phase: "add", current: processed, total: totalMessages, message: "Capturing conversation turns" });
      continue;
    }
    if (hasStagedSourceTurn(turn.messages[0])) {
      let addAnalyticsBase: {
        adapterId: string;
        conversationId: string;
        turnId: string;
        scanMode?: MemoryDesktopAddScanMode;
      } | undefined;
      let addStartedAt = 0;
      let reportedAdd = false;
      try {
        const sourceTurn = sourceTurnFromMessages(turn.messages);
        if (!sourceTurn) {
          const reason = sourceTurnFailureReason(turn.messages);
          recordScanItemSkip(store, sourceId, turn.conversationId, reason, itemKey, turnLatest);
          noteUncommittedSkip(reason, turnLatest);
          processed += turn.messages.length;
          onProgress({ sourceId, phase: "add", current: processed, total: totalMessages, message: "Capturing conversation turns" });
          continue;
        }
        const legacyImportTurnId = legacyImportTurnIdFromMessages(sourceId, turn.conversationId, turn.messages);
        addAnalyticsBase = {
          adapterId: `agent-source:${sourceId}`,
          conversationId: turn.conversationId,
          turnId: sourceTurn.turnId,
          ...(resolvedScanMode ? { scanMode: resolvedScanMode } : {})
        };
        addStartedAt = Date.now();
        let recoveredEvolutionScheduled = false;
        const result = await service.completeSourceTurn({
          ...buildSourceTurnRequest(sourceTurn, "agent_source_scan"),
          ...(legacyImportTurnId ? { legacyImportTurnId } : {}),
          ...(scanMode === "initial_subset" || scanMode === "full" ? { captureLegacyHistory: true } : {}),
          ...recovery
        }, () => { recoveredEvolutionScheduled = true; });
        // Recovery can enqueue committed work even when this turn remains pending.
        if (result.status === "stored" || recoveredEvolutionScheduled || result.result?.scheduledEvolution === true) scheduleWorker?.();
        if (result.status === "rejected" && result.reason === "legacy_before_activation" && (scanMode === "initial_subset" || scanMode === "full")) {
          recordScanItemSkip(store, sourceId, turn.conversationId, result.reason, itemKey, turnLatest);
          noteUncommittedSkip(result.reason, turnLatest);
          processed += turn.messages.length;
          onProgress({ sourceId, phase: "add", current: processed, total: totalMessages, message: "Capturing conversation turns" });
          continue;
        }
        if (result.status === "pending" || result.status === "conflict") {
          const reason = result.reason ?? result.status;
          recordScanItemSkip(store, sourceId, turn.conversationId, reason, itemKey, turnLatest);
          noteUncommittedSkip(reason, turnLatest);
          processed += turn.messages.length;
          onProgress({ sourceId, phase: "add", current: processed, total: totalMessages, message: "Capturing conversation turns" });
          continue;
        }
        const ids = result.result?.l1MemoryIds ?? [];
        if (result.status !== "stored") skipped += turn.messages.length;
        if (result.status === "stored") {
          written += ids.length;
          memoryAddAnalytics?.trackAddStarted(addAnalyticsBase);
          memoryAddAnalytics?.trackAddSucceeded({
            ...addAnalyticsBase,
            durationMs: Date.now() - addStartedAt,
            storedCount: Math.max(ids.length, 1)
          });
          reportedAdd = true;
        }
        if (result.result?.sessionId) scannedSessionIds.push(result.result.sessionId);
        if (ids.length === 0) store.saveResult({ sourceId, itemKey, conversationId: turn.conversationId });
        for (const memoryId of ids) store.saveResult({ sourceId, itemKey, conversationId: turn.conversationId, memoryId });
        checkpoints.markMessages(turn.messages);
        messageCount += turn.messages.length;
      } catch (error) {
        const reason = error instanceof Error ? error.message : "native turn ingestion failed";
        activeConversationFailed = true;
        hasUncommittedSkips = true;
        errorCount += 1;
        if (errors.length < 1000) errors.push(`${turn.conversationId}: ${reason}`);
        recordScanItemSkip(store, sourceId, turn.conversationId, reason, itemKey);
        noteCaptureFailure();
        if (addAnalyticsBase && !reportedAdd) {
          memoryAddAnalytics?.trackAddStarted(addAnalyticsBase);
          memoryAddAnalytics?.trackAddFailed({
            ...addAnalyticsBase,
            durationMs: Date.now() - addStartedAt,
            error
          });
        }
      }
      processed += turn.messages.length;
      onProgress({ sourceId, phase: "add", current: processed, total: totalMessages, message: "Capturing conversation turns" });
      continue;
    }
    let succeeded = true;
    const addAnalyticsBase = {
      adapterId: `agent-source:${sourceId}`,
      conversationId: turn.conversationId,
      turnId: legacyTurnId(turn),
      ...(resolvedScanMode ? { scanMode: resolvedScanMode } : {})
    };
    const addStartedAt = Date.now();
    // One turn is one memory. Splitting an agentic turn fans a single exchange
    // out into hundreds of near-empty tool-call fragments, so an oversized turn
    // is clipped to the wire budget instead of being fanned out.
    try {
      const added = service.addMemory({
        requestId: legacyTurnRequestId(turn), adapterId: `agent-source:${sourceId}`,
        content: renderTurnClipped(turn.messages), layer: "L1",
        title: titleForTurn(sourceId, turn.messages), tags: ["agent-source", sourceId], source: sourceId,
        turnId: addAnalyticsBase.turnId, createdAt: turn.messages[0]!.createdAt, deferProcessing: true
      });
      // Recovery belongs to an explicit history scan, not ordinary duplicate
      // imports or incremental synchronization with unchanged configuration.
      if (added.duplicate && (scanMode === "initial_subset" || scanMode === "full")) {
        service.retryFailedMemoryProcessingOnScan(added.id, { source: sourceId, namespace: { source: sourceId, profileId: "default" }, ...recovery });
      }
      if (!added.duplicate) {
        memoryAddAnalytics?.trackAddStarted(addAnalyticsBase);
        memoryAddAnalytics?.trackAddSucceeded({
          ...addAnalyticsBase,
          durationMs: Date.now() - addStartedAt,
          storedCount: 1
        });
      }
      store.saveResult({ sourceId, itemKey, conversationId: turn.conversationId, memoryId: added.id });
      store.saveImportMemory(sourceId, added.id);
      memoryIds.push(added.id);
      if (!added.duplicate) written += 1;
      else skipped += turn.messages.length;
      checkpoints.markMessages(turn.messages);
    } catch (error) {
      succeeded = false;
      activeConversationFailed = true;
      const reason = error instanceof Error ? error.message : String(error);
      errorCount += 1;
      if (errors.length < 1000) errors.push(`${turn.conversationId}: ${reason}`);
      hasUncommittedSkips = true;
      recordScanItemSkip(store, sourceId, turn.conversationId, reason, itemKey);
      memoryAddAnalytics?.trackAddStarted(addAnalyticsBase);
      memoryAddAnalytics?.trackAddFailed({
        ...addAnalyticsBase,
        durationMs: Date.now() - addStartedAt,
        error
      });
    }
    if (succeeded) {
      messageCount += turn.messages.length;
      flush();
    }
    processed += turn.messages.length;
    onProgress({ sourceId, phase: "add", current: processed, total: totalMessages, message: "Adding raw memories" });
  }
  flush(true);
  commitConversation();
  return { written, skipped, messageCount, errors, errorCount, latestSeenAt, retryFrom, hasUncommittedSkips };
}

async function prepareStandaloneSource(
  store: MemoryAgentSourceScanStore,
  checkpoints: SourceCheckpoints,
  stage: StandaloneSourceStage,
  checkpoint: () => Promise<void>,
  onProgress: (progress: ScanProgress) => void
): Promise<string> {
  const { sourceId, mode, stored: { latestSeenAt } } = stage;
  const useCheckpoints = mode === "incremental" || stage.resumingInitialScan;
  let cursor: Parameters<ScanStore["messages"]>[1];
  onProgress({ sourceId, phase: "prepare", current: stage.discovered, total:0 });
  let currentConversation: string | null = null;
  let currentTurn: ConversationMessage[] = [];
  let hash = createHash("sha256");
  let first = true;
  let latest: ConversationMessage | null = null;
  const sourceHash = createHash("sha256");
  sourceHash.update("[");
  let firstSourceMessage = true;
  // These derived rows are consumed only after preparation finishes. Commit
  // small batches without holding a SQLite transaction across an async yield.
  const turns: PreparedTurn[] = [];
  const conversations: PreparedConversation[] = [];
  const persistPrepared = () => {
    if (turns.length || conversations.length) {
      store.savePreparedBatch(turns, conversations);
      turns.length = 0;
      conversations.length = 0;
    }
  };
  const flushTurn = () => {
    if (!currentTurn.length || (!hasStagedSourceTurn(currentTurn[0]) && !isCompleteTurn(currentTurn))) return;
    const firstMessage = currentTurn[0]!;
    const lastMessage = currentTurn[currentTurn.length - 1]!;
    const turn = { sourceId, conversationId: firstMessage.conversationId, turnIndex: 0, messages: currentTurn };
    turns.push({
      sourceId,
      conversationId: firstMessage.conversationId,
      turnId: stableTurnIdentity(turn),
      firstMessageId: firstMessage.messageId,
      firstCreatedAt: firstMessage.createdAt,
      lastMessageId: lastMessage.messageId,
      lastCreatedAt: lastMessage.createdAt,
      // A conversation may contain years of history but only one new turn.
      // Select turns at the watermark, not every turn in that conversation.
      selected: mode !== "incremental" || !latestSeenAt ||
        isAtOrAfter(lastMessage.createdAt, latestSeenAt)
    });
  };
  const flushConversation = () => {
    if (!currentConversation || !latest) return;
    hash.update("]");
    const contentHash = hash.digest("hex");
    const previous = useCheckpoints ? checkpoints.getCheckpoint(sourceId, currentConversation) : null;
    const selected = !previous
      || previous.contentHash !== contentHash
      || previous.lastCreatedAt !== latest.createdAt
      || previous.lastMessageId !== latest.messageId;
    conversations.push({
      sourceId,
      conversationId: currentConversation,
      lastMessageId: latest.messageId,
      lastCreatedAt: latest.createdAt,
      contentHash,
      selected
    });
  };
  while (true) {
    const page = readScanPage(store, sourceId, cursor);
    if (page.length === 0) break;
    for (const message of page) {
      await checkpoint();
      if (message.conversationId !== currentConversation) {
        flushTurn();
        flushConversation();
        currentConversation = message.conversationId;
        currentTurn = [];
        hash = createHash("sha256");
        hash.update("[");
        first = true;
      }
      if (currentTurn.length > 0 && (hasStagedSourceTurn(message) ? message.rawMeta.sourceTurnId !== currentTurn[0]?.rawMeta.sourceTurnId : message.role === "user")) {
        flushTurn();
        currentTurn = [];
      }
      if (turns.length + conversations.length >= 100) persistPrepared();
      currentTurn.push(message);
      if (!first) hash.update(",");
      first = false;
      const hashable = {
        messageId: message.messageId,
        role: message.role,
        content: message.content,
        createdAt: message.createdAt,
        toolName: hashMeta(message, "toolName") ?? hashMeta(message, "hermesToolName"),
        toolCallId: hashMeta(message, "toolCallId") ?? hashMeta(message, "hermesToolCallId"),
        ...(hasStagedSourceTurn(message) ? { sourceTurn: message.rawMeta } : {})
      };
      const serialized = JSON.stringify(hashable);
      if (!firstSourceMessage) sourceHash.update(",");
      firstSourceMessage = false;
      sourceHash.update(serialized);
      hash.update(serialized);
      latest = message;
    }
    const last = page[page.length - 1]!;
    cursor = { conversationId: last.conversationId, createdAt: last.createdAt, messageId: last.messageId, ordinal: last.ordinal ?? 0 };
  }
  flushTurn();
  flushConversation();
  persistPrepared();
  sourceHash.update("]");
  const contentHash = sourceHash.digest("hex");
  return contentHash;
}

/** Promise-only iteration can monopolize Node's microtask queue; release HTTP I/O regularly. */
function createScanCheckpoint(signal: AbortSignal, waitIfPaused: () => Promise<void>): () => Promise<void> {
  let yieldAt = performance.now() + SCAN_EVENT_LOOP_BUDGET_MS;
  let items = 0;
  return async () => {
    signal.throwIfAborted();
    await waitIfPaused();
    if (++items < SCAN_CHECKPOINT_ITEM_LIMIT && performance.now() < yieldAt) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    signal.throwIfAborted();
    await waitIfPaused();
    items = 0;
    yieldAt = performance.now() + SCAN_EVENT_LOOP_BUDGET_MS;
  };
}

function isAtOrAfter(value: string, boundary: string): boolean {
  const valueAt = Date.parse(value);
  const boundaryAt = Date.parse(boundary);
  return !Number.isFinite(valueAt) || !Number.isFinite(boundaryAt) || valueAt >= boundaryAt;
}

function hashMeta(message: ConversationMessage, key: string): string | undefined {
  const value = message.rawMeta[key];
  return typeof value === "string" ? value : undefined;
}

function recordScanItemSkip(
  store: MemoryAgentSourceScanStore,
  sourceId: string,
  conversationId: string,
  reason: string,
  itemKey = "legacy",
  latestActivityAt?: string | null
): void {
  logger.warn("scan.item_skipped", { sourceId, conversationId, reason });
  // Preserve v1.2.6: unfinished turns are held/revisited by the watermark,
  // not failed imports. Unavailable capture and actual write failures still fail.
  if (reason === "turn_cancelled" || (latestActivityAt !== undefined && sourceTurnSkipBlocksWatermark(reason) &&
    sourceTurnSkipWatermarkEffect(reason, latestActivityAt) !== "rescan")) {
    store.resolveItem(sourceId, conversationId, itemKey);
    return;
  }
  store.saveResult({ sourceId, conversationId, itemKey, error: reason });
}

function readScanPage(store: MemoryAgentSourceScanStore, sourceId: string, cursor?: { conversationId: string; createdAt: string; messageId: string; ordinal: number }): ConversationMessage[] {
  const page: ConversationMessage[] = [];
  let bytes = 0;
  for (const message of store.messages(sourceId, cursor, 500)) {
    page.push(message);
    bytes += Buffer.byteLength(JSON.stringify(message));
    if (page.length >= 500 || bytes >= 8 * 1024 * 1024) break;
  }
  return page;
}

class ScanInventoryChanged extends Error {}

function emptySkills(): SourceSkillResult {
  return {
    checked: 0,
    imported: 0,
    created: 0,
    updated: 0,
    unchanged: 0,
    skipped: 0,
    format: 0,
    restricted: 0,
    unknown: 0,
    failed: 0
  };
}

async function ingestAgentSkills(
  service: MemoryService,
  sourceId: string,
  store: MemoryAgentSourceScanStore,
  checkpoint: () => Promise<void>,
  resolveAgentSkillRoot: (sourceId: string) => string | null = agentRootDirectory,
  scheduleWorker?: () => void,
  memoryAddAnalytics?: Pick<MemoryDesktopAddAnalytics, "trackAddStarted" | "trackAddSucceeded" | "trackAddFailed">,
  scanMode?: MemoryDesktopAddScanMode,
  isDisconnected: () => Promise<boolean> = async () => false,
  signal?: AbortSignal,
  waitIfPaused: () => Promise<void> = async () => undefined,
  onProgress?: (progress: ScanProgress) => void,
  jobId?: string,
  attemptId?: string,
  validate?: () => void
) {
  const stats = emptySkills();
  const failure = (reason: NonNullable<SourceSkillResult["reason"]>, count = 1) => {
    stats.failed += count;
    stats.reason ??= reason;
    stats.failures ??= {};
    stats.failures[reason] = (stats.failures[reason] ?? 0) + count;
  };
  // Each scan reads every skill again; errors of an earlier attempt no longer apply.
  store.resolveSkillErrors(sourceId);
  const root = resolveAgentSkillRoot(sourceId);
  if (!root)
    return { rootStatus: "unknown" as const, written: 0, memoryIdCount: 0, errorCount: 0, errors: [] as string[], skills: stats };
  // An empty inventory can still wait on reconciliation of previously installed skills.
  onProgress?.({ sourceId, phase: "finding_skills", current: 0, total: 0 });
  const errors: string[] = [];
  let written = 0;
  let memoryIdCount = 0;
  let errorCount = 0;
  const reportScanErrors = (scanErrors: ReadonlyArray<{ path: string; reason: string }>) => {
    for (const skillError of scanErrors) {
      errorCount += 1;
      failure("read");
      const reason = skillError.reason.match(/\bE[A-Z]{2,}\b/)?.[0] ?? "skill read failed";
      errors.push(reason);
      store.saveResult({ sourceId, conversationId: "skills", itemKey: "read:" + errorCount, error: reason });
    }
  };

  let rootStatus: "present" | "missing" | "unknown" = "unknown";
  let rootComplete = true;
  try {
    if ((await stat(root)).isDirectory()) rootStatus = "present";
  } catch (error) {
    const code = isNodeError(error) ? error.code : undefined;
    if (code === "ENOENT") {
      if (isAbsolute(root)) rootStatus = "missing";
    } else if (code !== "ENOTDIR") {
      rootComplete = false;
      reportScanErrors([{ path: root, reason: error instanceof Error ? error.message : String(error) }]);
    }
  }
  let discovered = 0;
  const discoveryStarted = Date.now();
  const restrict = service.skillRestrictionObserver?.(sourceId);
  const observe = (prefix: string) => (item: AgentSkillInventoryItem) => {
    const sourceSkillId = prefix + item.sourceSkillId;
    restrict?.({ ...item, sourceSkillId, title: item.name ?? basename(item.sourceSkillId) });
    discovered++;
    if (discovered === 1 || discovered % 10 === 0)
      onProgress?.({ sourceId, phase: "finding_skills", current: discovered, total: 0 });
  };
  const inventories: Array<{ prefix: string; inventory: AgentSkillInventory }> = [];
  if (rootStatus === "present") {
    inventories.push({
      prefix: "",
      inventory: await readAgentSkillInventory(join(root, "skills"), { checkpoint, onItem: observe("") })
    });
    // An absent Agent cannot load skills from the shared directory.
    for (const shared of sharedSkillRootsForAgent(sourceId, homedir())) {
      inventories.push({
        prefix: `shared:${shared.id}/`,
        inventory: await readAgentSkillInventory(shared.root, {
          checkpoint,
          onItem: observe("shared:" + shared.id + "/")
        })
      });
    }
  }
  const skills: AgentSkillReconcileSkill[] = [];
  for (const { prefix, inventory } of inventories) {
    const metadata = new Set(
      inventory.items.flatMap((item) => [
        ...(item.frontmatterError ? [item.sourceSkillPath] : []),
        ...(item.policyError ? [join(dirname(item.sourceSkillPath), "agents", "openai.yaml")] : [])
      ])
    );
    reportScanErrors(inventory.errors.filter((issue) => !metadata.has(issue.path)));
    for (const skill of inventory.items) {
      if (skill.frontmatterError || skill.policyError) {
        logger.warn("skill.metadata_unreadable", {
          jobId,
          attemptId,
          sourceId,
          reason: skill.frontmatterError ? "format" : "policy"
        });
      }
      skills.push({
        sourceSkillId: `${prefix}${skill.sourceSkillId}`,
        sourceSkillPath: skill.sourceSkillPath,
        title: skill.name ?? basename(skill.sourceSkillId),
        content: skill.content,
        contentHash: skill.contentHash,
        modifiedAt: skill.modifiedAt,
        ...(skill.version ? { version: skill.version } : {}),
        ...(skill.description ? { description: skill.description } : {}),
        disableModelInvocation: skill.disableModelInvocation,
        ...(skill.allowImplicitInvocation === undefined
          ? {}
          : { allowImplicitInvocation: skill.allowImplicitInvocation }),
        ...(skill.policyError ? { policyError: skill.policyError } : {}),
        ...(skill.frontmatterError ? { frontmatterError: skill.frontmatterError } : {}),
        hasSupportingFiles: skill.hasSupportingFiles
      });
    }
  }
  const plugins = rootStatus !== "present"
    ? { complete: rootComplete, items: [], errors: [] }
    : sourceId === "claude_code"
      ? await readClaudeCodePluginSkills(root, { checkpoint })
      : sourceId === "codex"
        ? await readCodexPluginSkills(root, { checkpoint })
        : undefined;
  if (plugins) reportScanErrors(plugins.errors);
  logger.info("scan.skill_inventory", {
    jobId,
    attemptId,
    sourceId,
    discovered,
    durationMs: Date.now() - discoveryStarted
  });
  if (discovered) onProgress?.({ sourceId, phase: "finding_skills", current: discovered, total: 0 });

  await checkpoint();
  await waitIfPaused();
  signal?.throwIfAborted();
  const startedAt = Date.now();
  let result;
  const partial: AgentSkillReconcileResult["skills"] = [];
  let failedPhase = "";
  try {
    const disconnected = await isDisconnected();
    result = await service.reconcileAgentSkills({
      scanControl: {
        signal,
        checkpoint: waitIfPaused,
        jobId,
        attemptId,
        validate,
        committed(items) {
          partial.push(...items);
        },
        failedPhase(phase) {
          failedPhase = phase;
        },
        progress(current, total) {
          stats.checked = current;
          const progress: ScanProgress = { sourceId, phase: "skills", current, total };
          onProgress?.(progress);
        }
      },
      sourceAgentId: sourceId,
      complete: rootComplete && inventories.every(({ inventory }) => inventory.complete),
      disconnected,
      skills,
      ...(plugins
        ? {
            registrations: plugins.items.map((plugin) => ({
              sourceSkillId: plugin.sourceSkillId,
              sourceSkillPath: plugin.sourceSkillPath,
              name: plugin.name,
              pluginId: plugin.pluginId
            })),
            registrationsComplete: plugins.complete
          }
        : {})
    });
  } catch (error) {
    if (error instanceof ScanInventoryChanged || signal?.aborted) throw error;
    const kind =
      failedPhase === "history" ? "history" : failedPhase === "catalog" ? "catalog" : isBusy(error) ? "busy" : "write";
    const reason = kind === "busy" ? "database busy" : "skill import failed";
    // A failed cleanup or projection is one maintenance operation, not a missing skill.
    const failed = kind === "history" || kind === "catalog" ? 1 : Math.max(1, skills.length - stats.checked);
    failure(kind, failed);
    for (let n = 0; n < failed; n++) {
      if (n % 50 === 0) await checkpoint();
      store.saveResult({ sourceId, conversationId: "skills", itemKey: "write:" + n, error: reason });
    }
    errorCount = stats.failed;
    errors.push(reason);
    result = { skills: partial };
  }
  const observed = new Map(skills.map((skill) => [skill.sourceSkillId, skill]));
  const contentHashes = new Map(skills.map((skill) => [skill.sourceSkillId, skill.contentHash]));
  stats.checked = result.skills.length;
  const disconnected = await isDisconnected();
  let processed = 0;
  for (const item of result.skills) {
    if (++processed % 50 === 0) await checkpoint();
    const file = observed.get(item.sourceSkillId);
    const analyticsBase = {
      adapterId: `agent-source:${sourceId}`,
      conversationId: `skill:${item.sourceSkillId}`,
      turnId: `skill:${item.sourceSkillId}:${contentHashes.get(item.sourceSkillId) ?? ""}`,
      layer: "Skill" as const,
      ...(scanMode ? { scanMode } : {})
    };
    if (item.outcome === "failed") {
      errorCount += 1;
      failure("write");
      // Only bounded failure categories can leave the importer. An exception may include file paths or source text.
      const reason = /\bqueue (?:rejected|failed)\b/i.test(item.error ?? "")
        ? "skill import failed (queue rejected)"
        : "skill import failed (skill storage failed)";
      errors.push(reason);
      store.saveResult({ sourceId, conversationId: "skill:" + item.sourceSkillId, error: reason });
      memoryAddAnalytics?.trackAddStarted(analyticsBase);
      memoryAddAnalytics?.trackAddFailed({
        ...analyticsBase,
        durationMs: Date.now() - startedAt,
        error: new Error(reason)
      });
      continue;
    }
    if (file?.frontmatterError || file?.policyError || !file?.content.trim()) {
      const reason = file?.frontmatterError ? "format" : "policy_unknown";
      if (file?.frontmatterError) stats.format++;
      else stats.unknown++;
      errorCount++;
      errors.push(reason);
      store.saveResult({ sourceId, conversationId: "skill:" + item.sourceSkillId, error: reason });
      continue;
    }
    if (disconnected || file.disableModelInvocation || file.allowImplicitInvocation === false) {
      stats.restricted++;
      continue;
    }
    if (!item.memoryId || item.outcome === "deleted_by_user") {
      stats.skipped++;
      continue;
    }
    stats[item.outcome]++;
    stats.imported++;
    written += 1;
    memoryIdCount += 1;
    store.saveResult({ sourceId, conversationId: `skill:${item.sourceSkillId}`, memoryId: item.memoryId });
    if (item.outcome === "created" || item.outcome === "updated") {
      memoryAddAnalytics?.trackAddStarted(analyticsBase);
      memoryAddAnalytics?.trackAddSucceeded({ ...analyticsBase, durationMs: Date.now() - startedAt, storedCount: 1 });
    }
  }
  if (result.skills.some((item) => item.outcome === "created" || item.outcome === "updated")) scheduleWorker?.();
  return { rootStatus, written, memoryIdCount, errorCount, errors, skills: stats };
}

/** The user removed this Agent's connection; its skills stop being shared. */
function isUserDisconnected(source: PersistedSourceState | undefined): boolean {
  return source?.autoInjectSuppressed === true;
}

function agentRootDirectory(sourceId: string): string | null {
  switch (sourceId) {
    case "cursor": return join(homedir(), ".cursor");
    case "claude_code": return resolveClaudeCodeHomeDirectory();
    case "codex": return resolveCodexHomeDirectory();
    case "antigravity": return antigravityConfigDirectory();
    case "opencode": return resolveOpencodeConfigDirectory();
    case "openclaw": return resolveOpenclawStateDirectory();
    case "hermes": return resolveHermesHomeDirectory();
    case "deepseek_harness": return resolveDeepseekHarnessHomeDirectory();
    case "workbuddy": return resolveWorkbuddyHomeDirectory();
    case "pi": return resolvePiAgentDirectory();
    case "qwenwork": return resolveQwenworkHomeDirectory();
    default: return null;
  }
}

function persistentScanMode(value: string | undefined): MemoryDesktopAddScanMode | undefined {
  return value === "initial_subset" || value === "incremental" || value === "full" ? value : undefined;
}

function titleForTurn(sourceId: string, messages: readonly ConversationMessage[]): string {
  const firstLine = messages[0]?.content.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  const title = firstLine || `${sourceId} conversation`;
  return title.length <= 120 ? title : `${title.slice(0, 117)}...`;
}

function normalizeScanInput(value: unknown): {
  sourceId: string;
  mode?: "initial_subset" | "incremental" | "full";
  waitForProcessing?: boolean;
} {
  const input = record(value);
  if (input.mode !== undefined && !["initial_subset", "incremental", "full"].includes(String(input.mode))) throw new MemoryServiceError("invalid_argument", "Invalid scan mode");
  const sourceId = typeof input.sourceId === "string" && input.sourceId.trim() ? input.sourceId.trim() : "all";
  const mode = input.mode === "initial_subset" || input.mode === "incremental" || input.mode === "full"
    ? input.mode
    : undefined;
  return { sourceId, ...(mode ? { mode } : {}), ...(input.waitForProcessing === true ? { waitForProcessing: true } : {}) };
}

function emptyScanState(): AgentSourceScanState {
  return {
    running: false,
    jobId: null,
    sourceId: null,
    mode: null,
    progress: null,
    startedAt: null,
    completedAt: null,
    error: null
  };
}

function emptySourceState(): PersistedSourceState {
  return {
    status: "not_connected",
    messageCount: 0,
    lastScannedAt: null,
    latestSeenAt: null
  };
}

async function loadState(path: string): Promise<PersistedState> {
  try {
    const parsed = JSON.parse(await readStateWithoutLegacyIds(path)) as unknown;
    const value = record(parsed);
    const sourceValues = record(value.sources);
    const hasLegacyIds = Object.values(sourceValues).some((raw) => Object.hasOwn(record(raw), "importedRequestIds"));
    const sources = Object.fromEntries(Object.entries(sourceValues).map(([sourceId, raw]) => {
      const source = record(raw);
      const status = source.status === "skill_installed" || source.status === "plugin_installed" ? source.status : "not_connected";
      return [sourceId, {
        status,
        ...(source.autoInjectSuppressed === true ? {
          autoInjectSuppressed: true,
          ...(typeof source.suppressedRevision === "number" && Number.isSafeInteger(source.suppressedRevision) && source.suppressedRevision >= 0
            ? { suppressedRevision: source.suppressedRevision }
            : {})
        } : {}),
        messageCount: typeof source.messageCount === "number" && Number.isFinite(source.messageCount) ? Math.max(0, Math.floor(source.messageCount)) : 0,
        lastScannedAt: typeof source.lastScannedAt === "string" ? source.lastScannedAt : null,
        latestSeenAt: typeof source.latestSeenAt === "string" ? source.latestSeenAt : null,
        ...(source.recoveryPending === true ? { recoveryPending: true } : {}),
        ...(typeof source.syncBoundaryAt === "string" ? { syncBoundaryAt: source.syncBoundaryAt } : {}),
        ...(typeof source.contentHash === "string" ? { contentHash: source.contentHash } : {})
      } satisfies PersistedSourceState];
    }));
    const state: PersistedState = {
      version: 2,
      legacyRecoveryChecked: value.legacyRecoveryChecked === true,
      sources
    };
    if (value.version !== 2 || hasLegacyIds) await writeState(path, state);
    return state;
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return { version: 2, sources: {} };
    throw error;
  }
}

/** Streams legacy state while replacing the unbounded ID arrays with empty arrays. */
async function readStateWithoutLegacyIds(path: string): Promise<string> {
  const temporaryPath = `${path}.v2-migration-${process.pid}-${Date.now()}-${randomUUID()}`;
  const input = createReadStream(path, { encoding: "utf8" });
  await new Promise<void>((resolve, reject) => {
    input.once("open", () => resolve());
    input.once("error", reject);
  });
  const output = createWriteStream(temporaryPath, { encoding: "utf8" });
  let inString = false;
  let escaped = false;
  let pendingLegacyArray = false;
  let skipDepth = 0;
  let skipString = false;
  let skipEscaped = false;
  let keyBuffer = "";
  try {
    for await (const chunk of input) {
      const text = String(chunk);
      let emitted = "";
      for (let index = 0; index < text.length; index += 1) {
        const char = text[index]!;
        if (skipDepth > 0) {
          if (skipString) {
            if (skipEscaped) skipEscaped = false;
            else if (char === "\\") skipEscaped = true;
            else if (char === '"') skipString = false;
          } else if (char === '"') skipString = true;
          else if (char === "[") skipDepth += 1;
          else if (char === "]") skipDepth -= 1;
          continue;
        }
        if (inString) {
          emitted += char;
          if (escaped) escaped = false;
          else if (char === "\\") escaped = true;
          else if (char === '"') { inString = false; keyBuffer += char; }
          else if (keyBuffer.length < 32) keyBuffer += char;
          continue;
        }
        if (char === '"') {
          inString = true;
          keyBuffer = '"';
          emitted += char;
          continue;
        }
        if (pendingLegacyArray) {
          emitted += char;
          if (/\s/u.test(char)) continue;
          if (char === "[") {
            emitted = emitted.slice(0, -1) + "[]";
            pendingLegacyArray = false;
            skipDepth = 1;
            skipString = false;
            skipEscaped = false;
          } else {
            pendingLegacyArray = false;
          }
          continue;
        }
        emitted += char;
        if (char === ":" && keyBuffer === '"importedRequestIds"') pendingLegacyArray = true;
        if (!/\s/u.test(char)) keyBuffer = "";
      }
      if (emitted && !output.write(emitted)) await once(output, "drain");
    }
    output.end();
    await once(output, "close");
    return await readFile(temporaryPath, "utf8");
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

async function writeState(path: string, state: PersistedState, signal?: AbortSignal): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  signal?.throwIfAborted();
  const temporary = `${path}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600, signal });
    signal?.throwIfAborted();
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

function isSuppressionSuperseded(suppressedRevision: number | undefined, event: ConnectionEvent | undefined): boolean {
  return typeof suppressedRevision === "number"
    && typeof event?.revision === "number"
    && event.revision > suppressedRevision;
}

function connectionStatus(sourceId: string): AgentConnectionStatus {
  return agentConnectionKind(sourceId) === "plugin" ? "plugin_installed" : "skill_installed";
}

function agentConnectionKind(sourceId: string): "plugin" | "skill" {
  return ["cursor", "claude_code", "codex", "antigravity", "opencode", "openclaw", "hermes", "deepseek_harness"].includes(sourceId)
    ? "plugin"
    : "skill";
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

/** Surface an interrupted Memory job as paused so every UI can resume or cancel it. */
function restoredScanState(directory: string): AgentSourceScanState {
  if (!existsSync(directory)) return emptyScanState();
  let latest: AgentSourceScanState = emptyScanState();
  let latestAt = 0;
  for (const name of readdirSync(directory).filter((name) => name.endsWith(".sqlite"))) {
    let db: InstanceType<typeof Database> | undefined;
    try {
      db = new Database(join(directory, name), { readonly: true, fileMustExist: true });
      const row = db.prepare("SELECT * FROM scan_meta WHERE id=1").get() as { attempt_id?: string; attempt_started_at?: string; completion?: string; error?: string; job_id: string; source_id: string; mode: AgentSourceScanState["mode"]; phase: string; created_at: string; updated_at: string } | undefined;
      if (!row || !/^[a-zA-Z0-9_-]{1,128}$/.test(row.job_id)) continue;
      if (Date.parse(row.updated_at) < latestAt) continue;
      latestAt = Date.parse(row.updated_at);
      if (row.completion) { latest = JSON.parse(row.completion) as AgentSourceScanState; continue; }
      if (row.phase === "done") { latest = emptyScanState(); continue; }
      // scan_meta.mode describes the last source, not the global request.
      // Legacy global jobs have no reliable request mode; retain their per-source
      // recovery behavior instead of forcing one source's mode on all others.
      const requestedMode = readScanRequestedMode(db);
      const saved = requestedMode===undefined ? undefined : db.prepare("SELECT value FROM scan_options WHERE key='progress'").pluck().get();
      const progress = typeof saved==="string" ? JSON.parse(saved) as ScanProgress : undefined;
      latest = { ...emptyScanState(), attemptId: row.attempt_id ?? `${row.job_id}:legacy`,
        ...(row.phase === "failed" ? { completedAt: row.updated_at, error: row.error ?? "Agent source import failed" } : {}), jobId: row.job_id, sourceId: row.source_id, mode: requestedMode === undefined ? (row.source_id === "all" ? null : row.mode) : requestedMode,
        startedAt: row.attempt_started_at ?? row.created_at,
        progress: row.phase === "failed" ? null : { sourceId:progress?.sourceId??row.source_id,phase:"stopped",pausedPhase:progress?.phase==="stopped"?undefined:progress?.phase,current:progress?.current??0,total:progress?.total??0,message: "Interrupted scan is ready to resume" }
      };
    } catch (error) {
      logger.warn("scan.restore_failed", { file: name, ...memoryErrorFields(error) });
    } finally { db?.close(); }
  }
  return latest;
}
