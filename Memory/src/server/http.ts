import { skillHttpTiming } from "../service/panel/skill-timing.js";
import { INTERACTIVE_RETRIEVAL_TIMEOUT_MS, RETRIEVAL_BUDGET_HEADER, RetrievalDeadlineError, withDirectInference, withInteractiveModelRequest } from "../model/request-scope.js";
import { DesktopProjectMemory, EvaluationProjectMemoryWriter, awaitLocalRecall, hasProjectRecall, mixProjectRecall, prepareProjectRecall } from "./project-memory.js";
import { isLocalMemoryId, isStructuredProjectMemoryId } from "@memmy/agent-source-core/project-memory-id";
import { prepareTurnQuery } from "@memmy/agent-source-core/project-attachments";
import { normalizeProjectImageUrl, PROJECT_MEMORY_MAX_REQUEST_BYTES } from "@memmy/agent-source-core/project-image";
import type { ProjectRecallSnapshot } from "../service/retrieval/retrieval-service.js";
import { isAgentSourceImportMemoryAdd, isImportedSkillObservation } from "../service/import/memory-import-pipeline.js";
import type { AgentSkillReconcileRequest } from "../service/import/agent-skill-library.js";
import {localPanelRequest} from "../service/panel/local-read.js";
import { assertLocalAgentSourceRequest, isAgentSourceScanPath, routeAgentSourceScan } from "./agent-source-api.js";
import { SkillLearningInputSchema, PanelLogsInputSchema, type PanelLogDetailOutput } from "../contracts/memory-runtime.js";
import { FieldPanelInputSchema, PanelBrowseInputSchema } from "../contracts/memory-runtime.js";
import { PanelTaskDetailInputSchema, PanelTaskFieldInputSchema } from "../contracts/memory-runtime.js";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import {
  createAgentSourceExecutor,
  type AgentSourceExecutor
} from "../agent-source/runtime.js";
import {
  EmbeddingInferenceInputSchema,
  L3UserProjectsReplaceRequestSchema,
  L3FailedBatchesRetryRequestSchema,
  L3ScanSessionsFreezeRequestSchema,
  L3WorldModelBoundaryRequestSchema,
  L3WorldModelRequestEnvelopeSchema,
  ProjectReplayChecksSchema,
  OpenSessionInputSchema
} from "../contracts/index.js";
import { createMemoryLogger, memoryErrorFields } from "../logging/logger.js";
import { isMemoryViewerPath, memoryViewerAsset } from "../viewer/static.js";
import type {
  MemoryAddRequest,
  ExternalEvidenceSyncRequest,
  ExternalEvidenceStatusRequest,
  ExternalEvidenceSkillSuggestionRequest,
  InjectedContext,
  MemoryGovernanceRequest,
  MemoryLayer,
  MemoryReloadConfigRequest,
  MemorySearchRequest,
  RecallHit,
  RequestEnvelope,
  RuntimeNamespace,
  SessionOpenRequest,
  TurnCompleteRequest,
  SourceTurnCompleteRequest,
  TurnStartRequest
} from "../types.js";
import { DEFAULT_NAMESPACE_SOURCE } from "../types.js";
import { MemoryService } from "../service/memory-service.js";
import { withoutWorkerSchedulerContext } from "../service/worker/worker-scheduler.js";
import { MemoryServiceError, statusForCode } from "../utils/error.js";
import { newId, stableHash } from "../utils/id.js";
import { parseJson } from "../utils/json.js";
import { sanitizeMemmyProtocolText } from "../utils/memmy-context-tags.js";
import { resolveTimeZone } from "../utils/time.js";
import { readDesktopAnalyticsIdentity } from "./desktop-analytics-identity.js";
import {
  createMemoryDesktopAddAnalytics,
  type MemoryDesktopAddAnalytics,
} from "./memory-add-analytics.js";
import {
  createPluginRuntimeAnalytics,
  hitCountFromGetResponse,
  hitCountFromSearchResponse,
  trackExternalHookCapture,
  trackExternalHookRecall,
  trackStoredExternalMemoryAdd,
  trackStoredExternalSourceTurnCapture,
  trackExternalToolCall,
  type PluginRuntimeAnalytics,
} from "./plugin-runtime-analytics.js";
import type { ViewerCliOptions } from "./viewer-cli.js";
import {
  VIEWER_API_ROUTES,
  assertLocalViewerRequest,
  isViewerApiRequest,
  routeViewerRequest,
  streamViewerEvents
} from "./viewer-api.js";

const logger = createMemoryLogger("http");
const workerLogger = createMemoryLogger("worker");

export const API_ROUTES = [
  "GET /health",
  "GET /api/v1/health",
  "GET /api/v1/auth/check",
  "POST /api/v1/admin/reload-config",
  "GET /api/v1/admin/memory-token-budget",
  "POST /api/v1/admin/shutdown",
  "GET /api/v1/admin/export",
  "DELETE /api/v1/admin/data",
  "POST /api/v1/sessions/open",
  "POST /api/v1/sessions/:sessionId/close",
  "GET /api/v1/sessions/:sessionId/l3-world-model-trace-head",
  "POST /api/v1/sessions/:sessionId/l3-world-model-boundary",
  "GET /api/v1/l3-world-model/sessions/:sessionId/context",
  "POST /api/v1/l3/user-projects",
  "POST /api/v1/l3/failed-batches/retry",
  "POST /api/v1/l3/scan-sessions/freeze",
  "POST /api/v1/turns/start",
  "POST /api/v1/turns/:turnId/complete",
  "POST /api/v1/source-turns/complete",
  "POST /api/v1/source-turns/codex-stop",
  "POST /api/v1/memory/search",
  "POST /api/v1/project-memory/validate",
  "POST /api/v1/project-memory/item",
  "POST /api/v1/project-memory/task-id",
  "POST /api/v1/project-memory/compacted",
  "POST /api/v1/models/embedding/infer",
  "GET /api/v1/memory/recalls/:queryId",
  "POST /api/v1/memory/add",
  "POST /api/v1/agent-skills/reconcile",
  "POST /api/v1/evidence/sync",
  "POST /api/v1/evidence/status",
  "POST /api/v1/evidence/skills/suggest",
  "POST /api/v1/evidence/skills/:id/approve",
  "PATCH /api/v1/evidence/skills/:id",
  "POST /api/v1/memory/processing/status",
  "POST /api/v1/memory/:id/processing/retry",
  "POST /api/v1/skills/learning/retry",
  "GET /api/v1/memory/:id",
  "DELETE /api/v1/memory/:id",
  "POST /api/v1/worker/run",
  "POST /api/v1/worker/import-summaries/enqueue",
  "GET /api/v1/memory/logs",
  "GET /api/v1/panel/memory/:id",
  "GET /api/v1/panel/overview",
  "GET /api/v1/panel/overview-stats",
  "GET /api/v1/panel/analysis",
  "GET /api/v1/panel/items",
  "GET /api/v1/panel/tasks",
  "POST /api/v1/panel/logs",
  "GET /api/v1/panel/logs/:id",
  "GET /api/v1/panel/stats",
  "POST /api/v1/panel/fields",
  "POST /api/v1/panel/browse",
  "GET /api/v1/panel/task-summaries",
  "GET /api/v1/panel/task-details/:id",
  "GET /api/v1/panel/task-details/:id/check",
  "GET /api/v1/panel/task-details/:id/turns/:turnId/field",
  "DELETE /api/v1/panel/tasks/:id",
  ...VIEWER_API_ROUTES
] as const;

export interface MemoryHttpServerOptions {
  service: MemoryService;
  projectMemory?: DesktopProjectMemory;
  /** Configured agent timezone. Request headers are used only when this is absent. */
  timeZone?: string;
  apiKey?: string;
  auth?: MemoryHttpAuthOptions;
  workerStartupFallbackMs?: number;
  workerPostHealthDelayMs?: number;
  /** Maximum delay before an idle worker checks for orphaned or overdue work. */
  workerIdlePollMs?: number;
  onShutdownRequested?: () => void;
  pluginRuntimeAnalytics?: PluginRuntimeAnalytics;
  memoryAddAnalytics?: Pick<
    MemoryDesktopAddAnalytics,
    "trackAddStarted" | "trackAddSucceeded" | "trackAddFailed"
  >;
  configPath?: string;
  viewerCli?: ViewerCliOptions;
  onRestartRequested?: () => void | Promise<void>;
  agentSourceExecutor?: AgentSourceExecutor;
  startAgentSourceAutomation?: boolean;
  codexSessionsDirectory?: string;
}

export interface MemoryHttpAuthOptions {
  mode?: "local" | "cloud" | "dev";
  localServiceToken?: string;
  cloudAccessTokens?: Record<string, RuntimeNamespace>;
  scopedApiKeys?: Record<string, {
    namespace: RuntimeNamespace;
    scopes?: string[];
  }>;
  allowAnonymous?: boolean;
}

interface AuthPrincipal {
  kind: "anonymous" | "local" | "cloud" | "scoped" | "viewer";
  tokenId?: string;
  namespace?: RuntimeNamespace;
  authenticatedNamespace?: RuntimeNamespace;
  scopes: string[];
  timeZone?: string;
}

interface AutoWorkerDrain {
  start(): void;
  afterHealthCheck(): void;
  schedule(): void;
  dispose(): Promise<void>;
}

const DEFAULT_WORKER_STARTUP_FALLBACK_MS = 5_000;
const DEFAULT_WORKER_POST_HEALTH_DELAY_MS = 250;
const DEFAULT_WORKER_IDLE_POLL_MS = 30_000;
const serverCleanup = new WeakMap<Server, () => Promise<void>>();

export function createMemoryHttpServer(options: MemoryHttpServerOptions): Server {
  const autoWorker = createAutoWorkerDrain(options.service, {
    startupFallbackMs: options.workerStartupFallbackMs ?? DEFAULT_WORKER_STARTUP_FALLBACK_MS,
    postHealthDelayMs: options.workerPostHealthDelayMs ?? DEFAULT_WORKER_POST_HEALTH_DELAY_MS,
    idlePollMs: Math.max(10, options.workerIdlePollMs ?? DEFAULT_WORKER_IDLE_POLL_MS)
  });
  const projectMemory = options.projectMemory ?? new DesktopProjectMemory();
  const desktopIdentity = () => readDesktopAnalyticsIdentity(options.configPath);
  const pluginRuntimeAnalytics = options.pluginRuntimeAnalytics ?? createPluginRuntimeAnalytics({
    getUserId: () => desktopIdentity().userId,
    getUserMode: () => desktopIdentity().userMode,
  });
  const memoryAddAnalytics = options.memoryAddAnalytics ?? createMemoryDesktopAddAnalytics({
    getUserId: () => desktopIdentity().userId,
    getUserMode: () => desktopIdentity().userMode,
  });
  const agentSources = options.agentSourceExecutor ?? createAgentSourceExecutor({
    service: options.service,
    configPath: options.configPath,
    legacyDatabasePath: process.env.MEMMY_APP_DATABASE,
    scheduleWorker: autoWorker.schedule,
    memoryAddAnalytics
  });
  const codexStops = options.service.createCodexStopQueue({
    sessionsRoot: options.codexSessionsDirectory,
    async local(request) {
      if (!options.service.memoryAddEnabled()) return "rejected";
      const result = await trackStoredExternalSourceTurnCapture(pluginRuntimeAnalytics, {
        source: "codex", adapterId: request.adapterId, namespace: request.namespace, turnId: request.sourceTurn.turnId
      }, request, () => options.service.completeSourceTurn(request, undefined, autoWorker.schedule));
      if (result.result) scheduleAutoWorkerForEvolution(result.result, autoWorker);
      if (result.status === "pending") return "pending";
      if (!result.result || (result.status !== "stored" && result.status !== "existing")) return "rejected";
      return { rawTurnId: result.result.rawTurnId };
    },
    async project({ request, rawTurnId }) {
      if (!options.service.memoryAddEnabled()) return true;
      const evaluation = options.service.projectMemoryEvaluationConfig();
      if (evaluation) {
        await new EvaluationProjectMemoryWriter(evaluation).captureTurn(
          options.service.storedTurnForProjectMemory(rawTurnId));
        return true;
      }
      if (!request.sessionId) return true;
      const project = await projectMemory.capture({ ...request, sessionId: request.sessionId },
        request.recallTurnId || request.sourceTurn.turnId, request.sourceTurn);
      return !project.degraded;
    }
  });
  const activeRequests = new Set<Promise<void>>();
  const server = createServer((request, response) => {
    const handling = handleRequest(request, response);
    activeRequests.add(handling);
    void handling.finally(() => activeRequests.delete(handling));
  });
  // Correlate only local scan controls. No request bodies, user paths or model payloads.
  let measuredAttempt: string | undefined;
  let maxima: Record<string,number> = {};
  async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const startedAt = Date.now();
    const startedAtMonotonic = performance.now();
    const controller = new AbortController();
    response.once("close",()=>controller.abort());
    const requestId = requestIdFromHeaders(request) ?? randomUUID();
    const requestPath = request.url?.split("?", 1)[0] ?? "<missing>";
    if (/^\/(?:health|api\/v1\/(?:health|agent-sources\/scan(?:\/(?:status|stop|cancel))?))$/.test(requestPath)) {
      response.once("finish", () => {
        const scan = agentSources.scanIdentity?.();
        if (!scan?.jobId) return;
        if (scan.attemptId !== measuredAttempt) {
          measuredAttempt = scan.attemptId;
          maxima = {};
        }
        const op = requestPath.split("/").at(-1)!;
        const durationMs = Date.now() - startedAt;
        if ((maxima[op] ?? -1) >= durationMs) return;
        maxima[op] = durationMs;
        logger.info("scan.request_max", {
          jobId: scan.jobId,
          attemptId: scan.attemptId,
          sourceId: scan.progress?.sourceId,
          phase: scan.progress?.phase,
          operation: op,
          durationMs
        });
      });
    }
    setSecurityHeaders(response);

    try {
      if (!request.url || !request.method) {
        throw new MemoryServiceError("invalid_argument", "missing request url or method");
      }
      const url = new URL(request.url, "http://127.0.0.1");
      if (request.method === "GET" && (url.pathname === "/health" || url.pathname === "/api/v1/health")) {
        response.once("finish", () => autoWorker.afterHealthCheck());
      }
      if (request.method === "GET" && isMemoryViewerPath(url.pathname)) {
        assertLocalViewerRequest(request, url);
        const asset = memoryViewerAsset(url.pathname);
        if (!asset) throw new MemoryServiceError("not_found", `Viewer asset not found: ${url.pathname}`);
        writeViewerAsset(response, asset);
        return;
      }
      const viewerRequest = isViewerApiRequest(request, url);
      // Node fetch also sends Sec-Fetch-Mode: cors. That header alone does not
      // identify a browser or require a loopback Host for authenticated clients.
      const browserLogRead = request.method === "GET" && url.pathname === "/api/v1/memory/logs" &&
        (request.headers.origin !== undefined || request.headers["sec-fetch-site"] !== undefined ||
          request.headers["sec-fetch-dest"] !== undefined);
      if (viewerRequest || browserLogRead) assertLocalViewerRequest(request, url);
      if (viewerRequest && request.method === "GET" && url.pathname === "/api/v1/events") {
        streamViewerEvents({
          service: options.service,
          configPath: options.configPath,
          routes: API_ROUTES,
          scheduleWorker: autoWorker.schedule,
          timeZone: requestTimeZone(request, options.timeZone),
          agentSources
        }, request, response, url);
        return;
      }
      const timeZone = requestTimeZone(request, options.timeZone);
      const authenticated = viewerRequest ? undefined : authenticate(request, url, options);
      if (request.method === "GET" && url.pathname === "/api/v1/auth/check") {
        if (authenticated?.kind !== "local") throw new MemoryServiceError("unauthorized", "local service token required");
        writeJson(response, 200, { authenticated: true, authVersion: 1 });
        return;
      }
      const projectCompletion = authenticated?.kind === "local" && request.method === "POST"
        && /^\/api\/v1\/(?:turns\/[^/]+|source-turns)\/complete$/.test(url.pathname);
      const body = await readJson(request, projectCompletion ? PROJECT_MEMORY_MAX_REQUEST_BYTES : undefined);
      if (viewerRequest) {
        const viewerResult = await routeViewerRequest({
          service: options.service,
          configPath: options.configPath,
          routes: API_ROUTES,
          scheduleWorker: autoWorker.schedule,
          timeZone,
          viewerCli: options.viewerCli,
          restartService: options.onRestartRequested,
          agentSources
        }, request.method, url, body);
        if (viewerResult) {
          if (viewerResult.afterResponse) {
            response.once("finish", () => {
              void Promise.resolve()
                .then(() => viewerResult.afterResponse?.())
                .catch((error) => logger.error("service.restart.failed", {
                  requestId,
                  ...memoryErrorFields(error)
                }));
            });
          }
          writeJson(response, viewerResult.status ?? 200, viewerResult.body, viewerResult.headers);
          return;
        }
      }
      // Viewer-only routes returned above. Shared UI operations are explicit;
      // all other service routes must authenticate the request's credentials.
      const principal = {
        ...(authenticated ?? (isSharedViewerRoute(request.method, url.pathname)
          ? viewerPrincipal() : authenticate(request, url, options))),
        timeZone
      };
      if (request.method === "POST" && url.pathname === "/api/v1/source-turns/codex-stop") {
        assertLocalAgentSourceRequest(request, principal.kind);
        requireMemoryWrite(principal);
        if (!options.service.memoryAddEnabled()) throw new MemoryServiceError("forbidden", "Memory writes disabled");
        writeJson(response, 200, await codexStops.enqueue(body));
        return;
      }
      const closing = request.method === "POST" && principal.kind === "local" &&
        match(url.pathname, /^\/api\/v1\/sessions\/([^/]+)\/close$/);
      if (closing) await codexStops.waitForLocal(decodeMatchSegment(closing, 1));
      if (isAgentSourceScanPath(url.pathname)) {
        assertLocalAgentSourceRequest(request, principal.kind);
        const scanResult = await routeAgentSourceScan(agentSources, request.method, url, body);
        if (!scanResult) throw new MemoryServiceError("not_found", "Unknown Agent source operation");
        writeJson(response, scanResult.status ?? 200, scanResult.body);
        return;
      }
      const method = request.method;
      const route = () => routeRequest(
        options.service,
        autoWorker,
        method,
        url,
        body,
        principal,
        Boolean(options.onShutdownRequested),
        pluginRuntimeAnalytics,
        agentSources,
        requestId,
        controller.signal,
        principal.kind === "local" ? projectMemory : undefined,
        principal.kind === "local" || (principal.kind === "anonymous" &&
          /^(?:127\.[\d.]+|::1|::ffff:127\.[\d.]+)$/u.test(request.socket.remoteAddress ?? ""))
      );
      const timing = method === "POST" && url.pathname === "/api/v1/panel/browse"
        ? skillHttpTiming(request.headers["x-memmy-skill-trace"], body, startedAtMonotonic) : undefined;
      if (timing) response.once("close", () => timing.finish(response.writableFinished ? response.statusCode : "cancelled"));
      const recall = method === "POST" &&
        (url.pathname === "/api/v1/turns/start" || url.pathname === "/api/v1/memory/search");
      const budgetHeader = request.headers[RETRIEVAL_BUDGET_HEADER];
      const callerBudget = typeof budgetHeader === "string" && /^\d{1,10}$/.test(budgetHeader)
        ? Number(budgetHeader) : INTERACTIVE_RETRIEVAL_TIMEOUT_MS;
      const result = await (recall ? withInteractiveModelRequest(route, {
        signal: controller.signal,
        timeoutMs: Math.min(callerBudget, INTERACTIVE_RETRIEVAL_TIMEOUT_MS) - (performance.now() - startedAtMonotonic)
      }) : timing ? timing.run(route) : route());
      if (timing) response.setHeader("x-memmy-panel-ms", (performance.now() - startedAtMonotonic).toFixed(2));
      if (request.method === "POST" && url.pathname === "/api/v1/admin/shutdown") {
        response.once("finish", () => options.onShutdownRequested?.());
      }
      writeJson(response, 200, result);
      logger.debug("request.succeeded", {
        requestId,
        method: request.method,
        path: requestPath,
        status: 200,
        durationMs: Date.now() - startedAt
      });
    } catch (error) {
      if (response.destroyed) return;
      if (error instanceof RetrievalDeadlineError) {
        error = new MemoryServiceError("memory_retrieval_deadline_exceeded", error.message);
      }
      const status = error instanceof MemoryServiceError ? error.status : 500;
      const fields = {
        requestId,
        method: request.method,
        path: requestPath,
        status,
        durationMs: Date.now() - startedAt,
        ...(error instanceof MemoryServiceError ? { errorCode: error.code } : {}),
        ...memoryErrorFields(error)
      };
      if (status >= 500) {
        logger.error("request.failed", fields);
      } else {
        logger.warn("request.rejected", fields);
      }
      writeError(response, error, requestId);
    }
  }
  server.once("listening", () => {
    codexStops.start();
    autoWorker.start();
    if (options.startAgentSourceAutomation) agentSources.startAutomation();
  });
  let cleanup: Promise<void> | undefined;
  const dispose = () => cleanup ??= Promise.all([
    codexStops.dispose(),
    autoWorker.dispose(),
    agentSources.dispose(),
    ...activeRequests,
  ]).then(() => undefined);
  serverCleanup.set(server, dispose);
  server.on("close", () => {
    void dispose().catch((error) => logger.error("service.cleanup.failed", memoryErrorFields(error)));
  });
  return server;
}

export async function closeMemoryHttpServer(server: Server): Promise<void> {
  // Closing sockets alone does not settle workers, scans or async request handlers.
  const cleanup = serverCleanup.get(server)?.();
  await Promise.all([
    cleanup,
    new Promise<void>((resolveClose, rejectClose) => {
      if (!server.listening) { resolveClose(); return; }
      server.close((error) => error ? rejectClose(error) : resolveClose());
      server.closeAllConnections();
    }),
  ]);
}

export async function listenMemoryHttpServer(options: MemoryHttpServerOptions & {
  host?: string;
  port?: number;
}): Promise<{
  server: Server;
  url: string;
}> {
  const server = createMemoryHttpServer(options);
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 18960;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return {
    server,
    url: `http://${address.address}:${address.port}`
  };
}

function createAutoWorkerDrain(
  service: MemoryService,
  options: {
    startupFallbackMs: number;
    postHealthDelayMs: number;
    idlePollMs: number;
  }
): AutoWorkerDrain {
  let running = false;
  let requested = false;
  let scheduled = false;
  let disposed = false;
  let startupReleased = false;
  let startup: Promise<void> | undefined;
  let startupFailed = false;
  let workerStarted = false;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let delayedTimer: ReturnType<typeof setTimeout> | undefined;
  let scheduledTimer: ReturnType<typeof setTimeout> | undefined;
  let drainStopped: (() => void) | undefined;
  let activeDrain: Promise<void> | undefined;
  const maxCycles = 40;
  const workerBatchSize = 4;
  const admissionAbort = new AbortController();

  // Manual runs, scan handoffs and the automatic worker must all see the same
  // recovery result before any of them can claim a lease from this database.
  function prepareWorker(): Promise<void> {
    return startup ??= service.reconcileWorkerStartupInBackground(admissionAbort.signal).then(
      () => undefined,
      (error: unknown) => {
        startupFailed = true;
        throw error;
      }
    );
  }

  service.setWorkerStartupBarrier(prepareWorker);

  function drain(): Promise<void> {
    // A wake-up can originate from a running job's async descendants. It queues
    // independent work rather than awaiting that job's own execution boundary.
    return withoutWorkerSchedulerContext(drainUnscoped);
  }

  async function drainUnscoped(): Promise<void> {
    if (disposed) {
      return;
    }
    workerStarted = true;
    if (running) {
      requested = true;
      return;
    }
    running = true;
    activeDrain = new Promise<void>((done) => { drainStopped = done; });
    let continueSoon = false;
    try {
      await prepareWorker();
      do {
        requested = false;
        for (let cycle = 0; cycle < maxCycles && !disposed; cycle += 1) {
          const result = await service.runWorkerOnce(workerBatchSize, {
            priorityCohortOnly: true
          }, { continuous: true, signal: admissionAbort.signal, onYieldToPendingRequests: () => {
            // Keep an automatic continuation behind the accepted manual work.
            // Awaiting the shared scheduler provides the wake-up; polling zero
            // results would either lose the tail or spin while manual work runs.
            requested = true;
          } });
          if (result.leased === 0 && result.embeddingRetries.leased === 0) {
            break;
          }
          if (cycle === maxCycles - 1) {
            continueSoon = true;
          }
          await yieldToEventLoop();
        }
      } while (requested && !continueSoon && !disposed);
    } catch (error) {
      if (!disposed) workerLogger.error("drain.failed", memoryErrorFields(error));
    } finally {
      running = false;
      drainStopped?.();
      if (disposed || startupFailed) {
        return;
      }
      if (requested || continueSoon) {
        scheduledTimer = setTimeout(() => {
          scheduledTimer = undefined;
          requested = true;
          void drain();
        }, 0);
      } else {
        scheduleNextDueJob();
      }
    }
  }

  function scheduleNextDueJob(): void {
    if (disposed || startupFailed) {
      return;
    }
    if (delayedTimer) {
      return;
    }
    const delayMs = nextWorkerRunAfterDelayMs(service);
    // Recheck even with no known due job: a legacy writer or another process
    // may leave an orphan after the worker has already become idle.
    const wakeAfterMs = Math.min(delayMs ?? options.idlePollMs, options.idlePollMs);
    delayedTimer = setTimeout(() => {
      delayedTimer = undefined;
      requested = true;
      void drain();
    }, wakeAfterMs);
  }

  function schedule(): void {
    if (disposed || startupFailed) {
      return;
    }
    service.notifyWorkerWorkAvailable();
    startupReleased = true;
    requested = true;
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = undefined;
    }
    if (delayedTimer) {
      clearTimeout(delayedTimer);
      delayedTimer = undefined;
    }
    if (scheduled) {
      return;
    }
    scheduled = true;
    scheduledTimer = setTimeout(() => {
      scheduledTimer = undefined;
      scheduled = false;
      void drain();
    }, 0);
  }

  service.setAppBudgetReconcileListener(() => {
    if (disposed || !workerStarted) {
      return;
    }
    if (delayedTimer) {
      clearTimeout(delayedTimer);
      delayedTimer = undefined;
    }
    service.notifyWorkerWorkAvailable();
    if (!running) scheduleNextDueJob();
  });

  // Capture recovery and committed Skill batches share this wake-up, including non-HTTP producers.
  service.setCapturePendingListener(schedule);

  service.setPersistRecoveredListener(() => {
    if (disposed || !workerStarted) {
      return;
    }
    schedule();
  });

  return {
    start(): void {
      if (disposed || startupReleased || startupTimer) {
        return;
      }
      startupTimer = setTimeout(() => {
        startupTimer = undefined;
        schedule();
      }, Math.max(0, options.startupFallbackMs));
    },
    afterHealthCheck(): void {
      if (disposed || startupReleased) {
        return;
      }
      startupReleased = true;
      if (startupTimer) {
        clearTimeout(startupTimer);
      }
      startupTimer = setTimeout(() => {
        startupTimer = undefined;
        schedule();
      }, Math.max(0, options.postHealthDelayMs));
    },
    schedule,
    async dispose(): Promise<void> {
      disposed = true;
      admissionAbort.abort();
      service.setAppBudgetReconcileListener(undefined);
      service.setPersistRecoveredListener(undefined);
      service.setCapturePendingListener(undefined);
      requested = false;
      if (startupTimer) {
        clearTimeout(startupTimer);
        startupTimer = undefined;
      }
      if (delayedTimer) {
        clearTimeout(delayedTimer);
        delayedTimer = undefined;
      }
      if (scheduledTimer) {
        clearTimeout(scheduledTimer);
        scheduledTimer = undefined;
      }
      await Promise.allSettled([activeDrain, startup]);
      service.setWorkerStartupBarrier(undefined);
    }
  };
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function nextWorkerRunAfterDelayMs(service: MemoryService): number | undefined {
  const now = Date.now();
  const runAt = service.nextWorkerRunAt();
  return runAt === undefined ? undefined : Math.max(1, runAt - now);
}

async function routeRequest(
  service: MemoryService,
  autoWorker: AutoWorkerDrain,
  method: string,
  url: URL,
  body: unknown,
  principal: AuthPrincipal,
  canShutdown: boolean,
  pluginRuntimeAnalytics: PluginRuntimeAnalytics,
  agentSources: AgentSourceExecutor,
  requestId: string,
  signal?: AbortSignal,
  projects?: DesktopProjectMemory,
  allowProjectEvaluation = false
): Promise<unknown> {
  const localPanel=principal.kind==="local"||principal.kind==="anonymous"||principal.kind==="viewer";
  const panelEnvelope=localPanelRequest({namespace:principal.namespace,timeZone:principal.timeZone},localPanel);
  const readPanel = (method:string,args:unknown[]) => service.readPanel(method,args,signal);
  const path = url.pathname;
  const evaluationConfig = allowProjectEvaluation ? service.projectMemoryEvaluationConfig() : undefined;

  if (method === "GET" && (path === "/health" || path === "/api/v1/health")) {
    // Local cache preparation starts with the ready service, without a login or
    // health request. Cloud statistics still require an authenticated scope.
    if (principal.kind === "cloud" && principal.timeZone && principal.namespace?.userId) {
      const input = { namespace: principal.namespace, timeZone: principal.timeZone };
      service.panelStatsSnapshot(input,localPanel);
    }
    return service.health([...API_ROUTES]);
  }
  if (method === "GET" && path === "/api/v1/admin/memory-token-budget") {
    requireMemoryRead(principal);
    return service.memoryTokenBudget();
  }
  if (method === "POST" && path === "/api/v1/admin/reload-config") {
    requireAdminWrite(principal);
    const request = asObject(body, "admin.reload-config") as MemoryReloadConfigRequest;
    await agentSources.reconcileScanPermission?.();
    const result = await service.withForegroundWrite(async () => service.reloadConfig({
      requestId: typeof request.requestId === "string" ? request.requestId : undefined,
      adapterId: typeof request.adapterId === "string" ? request.adapterId : undefined,
      reason: typeof request.reason === "string" ? request.reason : undefined,
      timeZone: request.timeZone,
      restartFailedProcessing: typeof request.restartFailedProcessing === "boolean"
        ? request.restartFailedProcessing
        : undefined
    }), signal);
    autoWorker.schedule();
    return result;
  }
  if (method === "POST" && path === "/api/v1/admin/shutdown") {
    requireAdminWrite(principal);
    if (!canShutdown) {
      throw new MemoryServiceError("conflict", "memory service restart is not managed by this server");
    }
    return {
      accepted: true,
      serverTime: new Date().toISOString()
    };
  }
  if (method === "POST" && path === "/api/v1/sessions/open") {
    requireMemoryWrite(principal);
    const rawRequest = asObject(body, "sessions.create");
    const request = rawRequest.l3WorldModelProtocolVersion === 2
      ? parseV2OpenSessionRequest(strictEnvelopeWithPrincipal(rawRequest, principal))
      : envelopeWithPrincipal(rawRequest, principal) as SessionOpenRequest;
    const publicRequest: SessionOpenRequest = request.l3WorldModelProtocolVersion === 2
      ? request
      : {
          requestId: request.requestId,
          adapterId: request.adapterId,
          namespace: request.namespace,
          timeZone: request.timeZone,
          sessionId: request.sessionId,
          workspacePath: request.workspacePath,
          meta: request.meta
        };
    const result = await service.withForegroundWrite(() => service.idempotent(
      "sessions.create",
      publicRequest,
      publicRequest,
      () => service.openSession(publicRequest)
    ), signal);
    if (request.l3WorldModelProtocolVersion === 2 && result.projectId) autoWorker.schedule();
    await projects?.open(request, result.sessionId);
    return publicOpenSessionResponse(result);
  }

  const sessionClose = match(path, /^\/api\/v1\/sessions\/([^/]+)\/close$/);
  if (method === "POST" && sessionClose) {
    requireMemoryWrite(principal);
    const request = envelopeWithPrincipal(asObject(body, "sessions.close"), principal) as RequestEnvelope;
    const sessionId = decodeMatchSegment(sessionClose, 1);
    const result = await service.withForegroundWrite(() => service.idempotent("sessions.close", request, { sessionId, request }, () =>
      service.closeSession(sessionId, request)
    ), signal);
    // Close can queue L3 batches even when no episode closes, so always wake the worker.
    autoWorker.schedule();
    return publicCloseSessionResponse(result);
  }

  const l3TraceHead = match(path, /^\/api\/v1\/sessions\/([^/]+)\/l3-world-model-trace-head$/);
  if (method === "GET" && l3TraceHead) {
    requireMemoryRead(principal);
    const sessionId = decodeMatchSegment(l3TraceHead, 1);
    const request = L3WorldModelRequestEnvelopeSchema.parse(strictEnvelopeWithPrincipal({
      requestId,
      adapterId: url.searchParams.get("adapterId"),
      source: url.searchParams.get("source") ?? undefined,
      namespace: principal.namespace
    }, principal));
    return service.l3WorldModelTraceHead(sessionId, request);
  }

  const l3Boundary = match(path, /^\/api\/v1\/sessions\/([^/]+)\/l3-world-model-boundary$/);
  if (method === "POST" && l3Boundary) {
    requireMemoryWrite(principal);
    const sessionId = decodeMatchSegment(l3Boundary, 1);
    const request = L3WorldModelBoundaryRequestSchema.parse(
      strictEnvelopeWithPrincipal(asObject(body, "l3-world-model.boundary"), principal)
    );
    const result = await service.idempotent(
      "l3-world-model.boundary",
      request,
      { sessionId, request },
      () => service.l3WorldModelBoundary(sessionId, request)
    );
    scheduleAutoWorkerForEvolution(result, autoWorker);
    if (request.trigger === "token_compaction") {
      autoWorker.schedule();
      await projects?.call("sessions/compacted", projects.session(request, sessionId));
    }
    return result;
  }

  if (method === "POST" && path === "/api/v1/l3/user-projects") {
    requireMemoryWrite(principal);
    const parsed = L3UserProjectsReplaceRequestSchema.safeParse(
      strictEnvelopeWithPrincipal(asObject(body, "l3.user-projects"), principal)
    );
    if (!parsed.success) {
      throw new MemoryServiceError(
        "invalid_argument",
        parsed.error.issues.map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ")
      );
    }
    return service.replaceL3UserProjects(parsed.data);
  }

  if (method === "POST" && path === "/api/v1/l3/failed-batches/retry") {
    requireMemoryWrite(principal);
    const parsed = L3FailedBatchesRetryRequestSchema.safeParse(
      strictEnvelopeWithPrincipal(asObject(body, "l3.failed-batches.retry"), principal)
    );
    if (!parsed.success) {
      throw new MemoryServiceError(
        "invalid_argument",
        parsed.error.issues.map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ")
      );
    }
    const retried = service.retryFailedL3Batches(parsed.data);
    if (retried.requeued > 0) autoWorker.schedule();
    return retried;
  }

  if (method === "POST" && path === "/api/v1/l3/scan-sessions/freeze") {
    requireMemoryWrite(principal);
    const parsed = L3ScanSessionsFreezeRequestSchema.safeParse(
      strictEnvelopeWithPrincipal(asObject(body, "l3.scan-sessions.freeze"), principal)
    );
    if (!parsed.success) {
      throw new MemoryServiceError(
        "invalid_argument",
        parsed.error.issues.map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ")
      );
    }
    const frozen = service.freezeScanSessions(parsed.data);
    if (frozen.batches > 0) autoWorker.schedule();
    return frozen;
  }

  const l3Context = match(path, /^\/api\/v1\/l3-world-model\/sessions\/([^/]+)\/context$/);
  if (method === "GET" && l3Context) {
    requireMemoryRead(principal);
    const sessionId = decodeMatchSegment(l3Context, 1);
    const request = L3WorldModelRequestEnvelopeSchema.parse(strictEnvelopeWithPrincipal({
      requestId,
      adapterId: url.searchParams.get("adapterId"),
      source: url.searchParams.get("source") ?? undefined,
      namespace: principal.namespace
    }, principal));
    return service.l3WorldModelContext(sessionId, request);
  }

  if (method === "POST" && path === "/api/v1/turns/start") {
    requireMemoryRead(principal);
    const request = requestWithPrincipal<TurnStartRequest>(body, "turn.start", principal);
    requireStringField(request, "sessionId", "turn.start");
    requireStringField(request, "query", "turn.start");
    // Retrieval only needs the text. The completion carries the actual images.
    if (projects || evaluationConfig) request.query = prepareTurnQuery(request.query).text;
    const publicRequest: TurnStartRequest = {
      requestId: request.requestId,
      adapterId: request.adapterId,
      namespace: request.namespace,
      timeZone: request.timeZone,
      sessionId: request.sessionId,
      query: request.query,
      turnId: request.turnId,
      limit: recallRequestLimit(request.limit),
      layers: normalizeLayerSelection(request.layers),
      contextHints: request.contextHints,
      contextBudget: request.contextBudget
    };
    return trackExternalHookRecall(pluginRuntimeAnalytics, request, async () => {
      const startedAt = Date.now();
      const limit = projectRecallLimit(publicRequest.limit ?? service.recallLimit("turn_start"));
      const recall = (turnId: string) => projects?.searchTurn(request, turnId, limit);
      const turnId = request.turnId ?? (projects ? newId("turn") : undefined);
      const parallel: { cloud?: ReturnType<typeof recall>; prepared?: ReturnType<typeof prepareProjectRecall> } = {};
      const local = service.idempotent("turn.start", publicRequest, { request: publicRequest }, () => {
        // Fresh turns start both recalls here. Replays reuse the recorded turn ID below.
        if (turnId) parallel.cloud = recall(turnId);
        if (parallel.cloud) parallel.prepared = prepareProjectRecall(parallel.cloud);
        return service.startTurn({ ...publicRequest, turnId, prepareProjectRecall: parallel.prepared });
      });
      const { local: result, found } = await awaitLocalRecall(local, parallel.cloud);
      // A newly bound project can have an empty recall. Use the turn scope, not the number of hits.
      const acceptsImages = (scope?: Record<string, unknown>) => typeof scope?.recall_scope === "string"
        && !evaluationConfig && service.memoryAddEnabled();
      if (!result) {
        const eventId = `project:${stableHash([request.sessionId, turnId])}`;
        const fallback = { injectedContext: { markdown: "", sections: [] }, sourceMemoryIds: [], hits: [],
          projectRecallSnapshot: [], turnId, sessionId: request.sessionId, status: ["local_unavailable"],
          contextPacketId: eventId, searchEventId: eventId, serverTime: new Date().toISOString(),
        };
        return publicStartTurnResponse(await finishProjectRecall(service, fallback, found, { ...request, turnId },
          { limit, budget: request.contextBudget, mode: "turn_start", startedAt }), acceptsImages(found));
      }
      scheduleAutoWorkerForEvolution(result, autoWorker);
      const projectResult = found ?? await recall(result.turnId);
      const ranked = await finishProjectRecall(service, result, projectResult, { ...request, turnId: result.turnId }, {
        limit, budget: request.contextBudget, mode: "turn_start", startedAt,
        refresh: available => service.startTurn({
          ...publicRequest, turnId: result.turnId, recordEvent: false, prepareProjectRecall: { available: Promise.resolve(available) }
        })
      });
      return publicStartTurnResponse(ranked, acceptsImages(projectResult));
    });
  }

  if (method === "POST" && path === "/api/v1/source-turns/complete") {
    requireMemoryWrite(principal);
    const input = asObject(body, "source-turn.complete");
    const sourceIdentity = isRecord(input.sourceTurn) ? input.sourceTurn : {};
    const requestedScope = isRecord(input.namespace) ? input.namespace : {};
    const namespace = {
      source: sourceIdentity.source,
      profileId: sourceIdentity.profileId,
      sessionKey: sourceIdentity.conversationId,
      ...requestedScope
    };
    // Local headers may carry the generic default source; it is not a source restriction.
    let scopedPrincipal = principal;
    if ((principal.kind === "local" || principal.kind === "anonymous") &&
        principal.namespace?.source === DEFAULT_NAMESPACE_SOURCE && typeof namespace.source === "string") {
      scopedPrincipal = { ...principal, namespace: { ...principal.namespace, source: namespace.source } };
    }
    const request = strictEnvelopeWithPrincipal({ ...input, namespace }, scopedPrincipal) as unknown as SourceTurnCompleteRequest;
    requireStringField(request, "query", "source-turn.complete");
    requireStringField(request, "answer", "source-turn.complete");
    validateProjectImages(request.projectImages);
    const evaluation = evaluationConfig && request.channel === "hook" && request.status !== "cancelled"
      ? new EvaluationProjectMemoryWriter(evaluationConfig) : undefined;
    const embeddedImages = (projects || evaluation) && request.channel === "hook" ? separateQueryImages(request) : undefined;
    const completeSourceTurn = () => service.completeSourceTurn({
      namespace: request.namespace, timeZone: request.timeZone, source: request.source,
      sourceTurn: request.sourceTurn, channel: request.channel, workspacePath: request.workspacePath,
      ...(request.captureLegacyHistory === true ? { captureLegacyHistory: true } : {}),
      ...(typeof request.legacyImportTurnId === "string" && request.legacyImportTurnId.trim()
        ? { legacyImportTurnId: request.legacyImportTurnId.trim() }
        : {}),
      sessionId: request.sessionId, episodeId: request.episodeId,
      query: request.query, answer: request.answer, reasoningSummary: request.reasoningSummary,
      toolCalls: request.toolCalls, toolResults: request.toolResults, artifacts: request.artifacts,
      sourceMemoryIds: request.sourceMemoryIds, usage: request.usage, status: request.status,
      tags: request.tags, userMemoryCorrection: request.userMemoryCorrection
    }, signal, autoWorker.schedule);
    const result = request.channel === "hook"
      ? await trackStoredExternalSourceTurnCapture(
        pluginRuntimeAnalytics,
        {
          source: request.source ?? request.sourceTurn?.source,
          adapterId: request.adapterId,
          namespace: request.namespace,
          turnId: request.sourceTurn?.turnId,
        },
        request,
        completeSourceTurn,
      )
      : await completeSourceTurn();
    if (result.result) scheduleAutoWorkerForEvolution(result.result, autoWorker);
    if (evaluation && result.result && (result.status === "stored" || result.status === "existing")) {
      return { ...result, projectMemory: await evaluation.captureTurn(service.storedTurnForProjectMemory(result.result.rawTurnId), embeddedImages) };
    }
    if (!evaluation && projects && service.memoryAddEnabled() && request.channel === "hook" && request.sessionId && request.status !== "cancelled"
        && (result.status === "stored" || result.status === "existing")) {
      const startId = typeof input.recallTurnId === "string" ? input.recallTurnId : request.sourceTurn.turnId;
      const project = await projects.capture({ ...request, sessionId: request.sessionId }, startId, request.sourceTurn);
      if (project.submissions || project.degraded) return { ...result, projectMemory: project };
    }
    return result;
  }

  const turnComplete = match(path, /^\/api\/v1\/turns\/([^/]+)\/complete$/);
  if (method === "POST" && turnComplete) {
    requireMemoryWrite(principal);
    const request = requestWithPrincipal<TurnCompleteRequest>(body, "turn.complete", principal);
    requireStringField(request, "sessionId", "turn.complete");
    requireStringField(request, "query", "turn.complete");
    requireStringField(request, "answer", "turn.complete");
    validateProjectImages(request.projectImages);
    const turnId = decodeMatchSegment(turnComplete, 1);
    const evaluation = evaluationConfig && request.status !== "cancelled"
      ? new EvaluationProjectMemoryWriter(evaluationConfig) : undefined;
    const embeddedImages = projects || evaluation ? separateQueryImages(request) : undefined;
    const publicRequest: TurnCompleteRequest = {
      ...(typeof request.recallApplied === "boolean" ? { recallApplied: request.recallApplied } : {}),
      requestId: request.requestId,
      adapterId: request.adapterId,
      namespace: request.namespace,
      timeZone: request.timeZone,
      sessionId: request.sessionId,
      episodeId: request.episodeId,
      query: request.query,
      answer: request.answer,
      reasoningSummary: request.reasoningSummary,
      tags: request.tags,
      toolCalls: request.toolCalls,
      toolResults: request.toolResults,
      artifacts: request.artifacts,
      sourceMemoryIds: request.sourceMemoryIds,
      usage: request.usage,
      status: request.status,
      userMemoryCorrection: request.userMemoryCorrection
    };
    const result = await trackExternalHookCapture(
      pluginRuntimeAnalytics,
      { ...request, turnId },
      request,
      () =>
        service.completeTurn(
          turnId,
          publicRequest as TurnCompleteRequest & Record<string, unknown>,
          signal
        )
    );
    if (projects && request.recallApplied === false) await service.clearUnappliedProjectRecall(request.sessionId, turnId);
    scheduleAutoWorkerForEvolution(result, autoWorker);
    const response = publicCompleteTurnResponse(result);
    if (evaluation) {
      if (!result.l1MemoryIds.length) {
        throw new MemoryServiceError("conflict", "The turn did not produce a local L1 memory for evaluation dual write");
      }
      return { ...response, projectMemory: await evaluation.captureTurn(service.storedTurnForProjectMemory(result.rawTurnId), embeddedImages) };
    }
    if (projects && request.status !== "cancelled" && service.memoryAddEnabled()) {
      const added = await projects.capture(request, turnId);
      if (added.submissions || added.degraded) return { ...response, projectMemory: added };
    }
    return response;
  }

  if (method === "POST" && path === "/api/v1/memory/search") {
    requireMemoryRead(principal);
    const request = requestWithPrincipal<MemorySearchRequest & ProjectCliScope>(body, "memory.search", principal);
    requireStringField(request, "query", "memory.search");
    if (request.recordEvent !== undefined && typeof request.recordEvent !== "boolean") {
      throw new MemoryServiceError("invalid_argument", "memory.search recordEvent must be a boolean");
    }
    const publicRequest: MemorySearchRequest = {
      requestId: request.requestId,
      adapterId: request.adapterId,
      namespace: request.namespace,
      timeZone: request.timeZone,
      query: request.query,
      sessionId: request.sessionId,
      episodeId: request.episodeId,
      turnId: request.turnId,
      layers: normalizeLayers(request.layers),
      tags: Array.isArray(request.tags) ? request.tags.filter((tag): tag is string => typeof tag === "string") : undefined,
      limit: recallRequestLimit(request.limit),
      contextBudget: typeof request.contextBudget === "number" && Number.isFinite(request.contextBudget)
        ? Math.max(0, Math.trunc(request.contextBudget))
        : undefined,
      includeInjectedContext: typeof request.includeInjectedContext === "boolean" ? request.includeInjectedContext : undefined,
      recordEvent: request.recordEvent,
      verbose: request.verbose === true
    };
    const mixed = await trackExternalToolCall(
      pluginRuntimeAnalytics,
      { ...request, toolName: "memmy_memory_search" },
      async () => {
        const startedAt = Date.now();
        const limit = projectRecallLimit(publicRequest.limit ?? service.recallLimit("search"));
        service.assertMemorySearchEnabled();
        const session = projects && request.workspacePath && request.sessionId
          ? service.storedSessionForProjectMemory(request.sessionId) : undefined;
        const cloud = projects?.search(session ? {
          ...request, source: session.source, workspacePath: session.workspacePath || request.workspacePath
        } : { ...request, ...codexProjectSession(request) }, limit);
        const prepared = cloud && prepareProjectRecall(cloud);
        const search = service.idempotent("memory.search", publicRequest, { path, request: publicRequest }, () =>
          service.search({ ...publicRequest, prepareProjectRecall: prepared })
        );
        const { local: retrieved, found } = await awaitLocalRecall(search, cloud);
        const local = retrieved ?? { searchEventId: newId("recall"), serverTime: new Date().toISOString(),
          hits: [], sourceMemoryIds: [], injectedContext: { markdown: "", sections: [] }, projectRecallSnapshot: [],
          verbose: publicRequest.verbose, status: ["local_unavailable"] };
        return finishProjectRecall(service, local, found, request, {
          limit, budget: publicRequest.contextBudget, mode: "search", startedAt, recordEvent: publicRequest.recordEvent,
          refresh: available => service.search({
            ...publicRequest, recordEvent: false, prepareProjectRecall: { available: Promise.resolve(available) }
          })
        });
      },
      (result) => ({ hit_count: hitCountFromSearchResponse(result) }),
    );
    return publicSearchResponse(mixed);
  }

  if (method === "POST" && path === "/api/v1/project-memory/task-id") {
    requireMemoryRead(principal);
    if (!projects) throw new MemoryServiceError("forbidden", "Local session required");
    const input = asObject(body, "project-memory.task-id");
    requireStringField(input, "sessionId", "project-memory.task-id");
    return { taskId: service.desktopTaskId(input.sessionId as string) };
  }

  if (method === "POST" && path === "/api/v1/project-memory/validate") {
    requireMemoryRead(principal);
    if (!projects) throw new MemoryServiceError("forbidden", "Local session required");
    const req = requestWithPrincipal<TurnStartRequest>(body, "project-memory.validate", principal);
    requireStringField(req, "sessionId", "project-memory.validate");
    const checks = ProjectReplayChecksSchema.safeParse(asObject(body, "project-memory.validate").checks);
    if (!checks.success) throw new MemoryServiceError("invalid_argument", "Invalid recall checks");
    const result = await projects.call("validate", {
      ...projects.session(req, req.sessionId), turn_ids: checks.data.map(check => check.turnId)
    }, true);
    const scopes = new Set(Array.isArray(result.scopes) ? result.scopes : []);
    const ids = [...new Set(checks.data.flatMap(check => check.local.map(([id]) => id)))];
    const access = new Map(service.projectReplayAccess(ids, req));
    return { valid: checks.data.filter(check => scopes.has(check.scope) &&
      check.local.every(([id, key]) => access.get(id) === key)
    ).map(check => check.scope) };
  }

  if (method === "POST" && path === "/api/v1/project-memory/compacted") {
    requireMemoryWrite(principal);
    if (!projects) throw new MemoryServiceError("forbidden", "Local session required");
    const req = requestWithPrincipal<TurnStartRequest>(body, "compacted", principal);
    requireStringField(req, "sessionId", "compacted");
    return projects.call("sessions/compacted", projects.session(req, req.sessionId));
  }
  if (method === "POST" && path === "/api/v1/project-memory/item") {
    requireMemoryRead(principal);
    if (!projects) throw new MemoryServiceError("forbidden", "Local session required");
    const req = requestWithPrincipal<MemorySearchRequest>(body, "project-memory", principal);
    requireStringField(req, "sessionId", "project-memory");
    requireStringField(req, "turnId", "project-memory");
    const session = { ...projects.session(req, req.sessionId!), turn_id: req.turnId };
    const input = asObject(body, "project-memory.item");
    return projects.call("read", { ...session, project_id: input.project_id, memory_id: input.memory_id, source_read: input.source_read }, true);
  }

  if (method === "POST" && path === "/api/v1/models/embedding/infer") {
    requireMemoryRead(principal);
    const request = EmbeddingInferenceInputSchema.parse(body);
    return withDirectInference(() => service.embedTexts(request.texts, request.role));
  }

  const recallEvidence = match(path, /^\/api\/v1\/memory\/recalls\/([^/]+)$/);
  if (method === "GET" && recallEvidence) {
    requireMemoryRead(principal);
    const queryId = decodeMatchSegment(recallEvidence, 1);
    const request = ownerBoundRequest(envelopeWithPrincipal({}, principal), principal) as RequestEnvelope;
    if (projects) {
      return service.localRecallEvidence(queryId, request, async (turn, scope) => {
        const result = await projects.call("validate", {
          source: turn.source, conversation_id: turn.sessionId, turn_ids: [turn.turnId]
        });
        return Array.isArray(result.scopes) && result.scopes.includes(scope);
      });
    }
    return service.recallEvidence(queryId, request, localPanel);
  }

  if (method === "POST" && path === "/api/v1/memory/add") {
    requireMemoryWrite(principal);
    const request = requestWithPrincipal<MemoryAddRequest & ProjectCliScope>(body, "memory.add", principal);
    requireStringField(request, "content", "memory.add");
    const publicRequest: MemoryAddRequest = {
      requestId: request.requestId,
      adapterId: request.adapterId,
      namespace: request.namespace,
      timeZone: request.timeZone,
      content: request.content,
      layer: parseLayerValue(request.layer),
      title: request.title,
      tags: Array.isArray(request.tags) ? request.tags.filter((tag): tag is string => typeof tag === "string") : undefined,
      source: request.source,
      sessionId: request.sessionId,
      turnId: request.turnId,
      createdAt: typeof request.createdAt === "string" ? request.createdAt : undefined,
      deferProcessing: request.deferProcessing === true,
      sourceAgentId: typeof request.sourceAgentId === "string" ? request.sourceAgentId : undefined,
      sourceSkillId: typeof request.sourceSkillId === "string" ? request.sourceSkillId : undefined,
      sourceSkillPath: typeof request.sourceSkillPath === "string" ? request.sourceSkillPath : undefined,
      sourceSkillVersion: typeof request.sourceSkillVersion === "string" ? request.sourceSkillVersion : undefined,
      sourceContentHash: typeof request.sourceContentHash === "string" ? request.sourceContentHash : undefined
    };
    const evaluation = evaluationConfig && (publicRequest.layer ?? "L1") === "L1"
      ? new EvaluationProjectMemoryWriter(evaluationConfig) : undefined;
    const persist = () => service.idempotent("memory.add", publicRequest, { path, request: publicRequest }, () =>
      service.addMemory(publicRequest));
    const result = await trackStoredExternalMemoryAdd(
      pluginRuntimeAnalytics,
      { ...request, layer: publicRequest.layer },
      () => isImportedSkillObservation(publicRequest)
        ? service.addMemory(publicRequest)
        : publicRequest.deferProcessing || isAgentSourceImportMemoryAdd(publicRequest) ? persist()
          : service.withForegroundWrite(persist, signal),
    );
    if (!publicRequest.deferProcessing) {
      autoWorker.schedule();
    }
    if (evaluation) {
      const source = publicRequest.source?.trim() || publicRequest.namespace?.source?.trim() || "memmy-agent";
      const sessionId = publicRequest.sessionId || publicRequest.namespace?.sessionKey || result.id;
      return { ...result, projectMemory: await evaluation.submit(source, sessionId, result.id, result.createdAt,
        [{ role: "user", content: publicRequest.content }]) };
    }
    if (projects && typeof request.workspacePath === "string" && !isImportedSkillObservation(publicRequest)) {
      const session = service.storedSessionForProjectMemory(publicRequest.sessionId);
      const added = await projects.captureManual({ ...publicRequest, source: session?.source ?? publicRequest.source,
        ...codexProjectSession(request) },
        result, session?.workspacePath || request.workspacePath);
      if (added.degraded || (Array.isArray(added.submissions) && added.submissions.length)) {
        return { ...result, projectMemory: added };
      }
    }
    return result;
  }

  if (method === "POST" && path === "/api/v1/agent-skills/reconcile") {
    requireMemoryWrite(principal);
    const request = agentSkillReconcileRequest(requestWithPrincipal<RequestEnvelope & Record<string, unknown>>(body, "agent-skills.reconcile", principal));
    const result = await service.reconcileAgentSkills({ ...request,scanControl:{} });
    autoWorker.schedule();
    return result;
  }

  if (method === "POST" && path === "/api/v1/evidence/sync") {
    requireMemoryWrite(principal);
    const request = evidenceEnvelopeWithPrincipal(asObject(body, "evidence.sync"), principal) as unknown as ExternalEvidenceSyncRequest;
    const result = service.syncExternalEvidence(request);
    if (request.action === "upsert") autoWorker.schedule();
    return result;
  }

  if (method === "POST" && path === "/api/v1/evidence/status") {
    requireMemoryRead(principal);
    const request = evidenceEnvelopeWithPrincipal(asObject(body, "evidence.status"), principal) as unknown as ExternalEvidenceStatusRequest;
    return service.externalEvidenceStatus(request);
  }

  if (method === "POST" && path === "/api/v1/evidence/skills/suggest") {
    requireMemoryWrite(principal);
    const request = evidenceEnvelopeWithPrincipal(asObject(body, "evidence.skills.suggest"), principal) as unknown as ExternalEvidenceSkillSuggestionRequest;
    const result = await service.suggestExternalEvidenceSkill(request);
    if (result.status === "active") autoWorker.schedule();
    return result;
  }
  const evidenceSkillEdit = path.match(/^\/api\/v1\/evidence\/skills\/([^/]+)$/u);
  if (method === "PATCH" && evidenceSkillEdit) {
    requireMemoryWrite(principal);
    const scopedPrincipal = { ...principal, namespace: principal.authenticatedNamespace ?? principal.namespace };
    const input = asObject(body, "evidence.skills.edit");
    const request = scopedPrincipal.namespace ? strictEnvelopeWithPrincipal(input, scopedPrincipal)
      : envelopeWithPrincipal(input, scopedPrincipal);
    const result = service.updateExternalEvidenceSkill(decodeURIComponent(evidenceSkillEdit[1]!),
      { body: input.body as string, expectedVersion: input.expectedVersion as number }, request);
    autoWorker.schedule();
    return result;
  }
  const evidenceSkillApprove = path.match(/^\/api\/v1\/evidence\/skills\/([^/]+)\/approve$/u);
  if (method === "POST" && evidenceSkillApprove) {
    requireMemoryWrite(principal);
    const scopedPrincipal = { ...principal, namespace: principal.authenticatedNamespace ?? principal.namespace };
    const input = asObject(body, "evidence.skills.approve");
    const request = scopedPrincipal.namespace
      ? strictEnvelopeWithPrincipal(input, scopedPrincipal)
      : envelopeWithPrincipal(input, scopedPrincipal);
    const result = service.approveExternalEvidenceSkill(decodeURIComponent(evidenceSkillApprove[1]!), request);
    autoWorker.schedule();
    return result;
  }

  if (method === "POST" && path === "/api/v1/worker/import-summaries/enqueue") {
    requireMemoryWrite(principal);
    const request = asObject(body, "worker.import-summaries.enqueue") as { memoryIds?: unknown };
    const memoryIds = parseOptionalStringArray(
      request.memoryIds,
      "worker.import-summaries.enqueue.memoryIds"
    );
    const result = service.enqueuePendingImportSummaries(10_000, memoryIds);
    // An existing queued task also needs a wake-up. Producers enqueue and
    // observe status instead of starting their own targeted worker execution.
    autoWorker.schedule();
    return result;
  }

  if (method === "POST" && path === "/api/v1/worker/run") {
    requireMemoryWrite(principal);
    const request = envelopeWithPrincipal(asObject(body, "worker.run"), principal) as RequestEnvelope & {
      limit?: unknown;
      targetMemoryIds?: unknown;
      priorityCohortOnly?: unknown;
    };
    return service.runWorkerOnce(
      parseNumberValue(request.limit) ?? parseNumber(url.searchParams.get("limit")) ?? 20,
      {
        ...request,
        targetMemoryIds: parseOptionalStringArray(request.targetMemoryIds, "worker.run.targetMemoryIds"),
        priorityCohortOnly: request.priorityCohortOnly === true
      }
    );
  }

  if (method === "GET" && path === "/api/v1/panel/overview") {
    requirePanelRead(principal);
    return (await readPanel("overview", [{
      namespace: panelEnvelope.namespace,
      timeZone: principal.timeZone
    }])).data;
  }

  if (method === "GET" && path === "/api/v1/admin/export") {
    requirePanelRead(principal);
    return service.exportBundle({
      namespace: principal.namespace,
      timeZone: principal.timeZone,
      includeRawText: url.searchParams.get("includeRawText") === "true",
      includeAudit: url.searchParams.get("includeAudit") === "true"
    }, { includeApiLogs: canReadRawLogs(principal) });
  }

  if (method === "DELETE" && path === "/api/v1/admin/data") {
    requireMemoryWrite(principal);
    if (!localPanel) throw new MemoryServiceError("forbidden", "Clearing device memory requires local access");
    return agentSources.clearAllData();
  }

  const panelMemory=path.match(/^\/api\/v1\/panel\/memory\/([^/]+)$/u);
  if(method==="GET"&&panelMemory){
    requirePanelRead(principal);
    const id = decodeURIComponent(panelMemory[1]!);
    const scope = localPanel && id.startsWith("skill-view:") ? panelEnvelope :
      ownerBoundRequest({namespace:principal.namespace,timeZone:principal.timeZone},principal);
    return service.getPanelMemory(id, scope, localPanel);
  }

  if (method === "GET" && path === "/api/v1/panel/analysis") {
    requirePanelRead(principal);
    return (await readPanel("analysis", [{
      namespace: panelEnvelope.namespace,
      timeZone: principal.timeZone
    }])).data;
  }

  if (method === "GET" && path === "/api/v1/panel/items") {
    requirePanelRead(principal);
    return publicPanelItemsResponse((await readPanel("items", [{
      userSummary: url.searchParams.get("userSummary") === "true",
      namespace: panelEnvelope.namespace,
      timeZone: principal.timeZone,
      layer: parseRecallLayer(url.searchParams.get("layer")),
      status: parseStatus(url.searchParams.get("status")),
      q: url.searchParams.get("q") ?? undefined,
      sourceAgent: url.searchParams.get("sourceAgent") ?? undefined,
      excludedSourceAgents: url.searchParams.getAll("excludedSourceAgents"),
      page: parseNumber(url.searchParams.get("page"))
    }])).data);
  }

  if (method === "POST" && path === "/api/v1/panel/logs") {
    requirePanelRead(principal);
    const input=PanelLogsInputSchema.safeParse(body);
    if(!input.success) throw new MemoryServiceError("invalid_argument","Invalid log query");
    return (await readPanel("logs",[input.data,{namespace:panelEnvelope.namespace}])).data;
  }
  const logDetail = path.match(/^\/api\/v1\/panel\/logs\/(\d+)$/u);
  if (method === "GET" && logDetail) {
    requirePanelRead(principal);
    const { data } = await service.readPanel<PanelLogDetailOutput>("logDetail",
      [Number(logDetail[1]), { namespace: panelEnvelope.namespace }], signal);
    if (!localPanel || data.log.toolName !== "memory_search") return data;
    const input = parseJson<unknown>(data.log.inputJson, undefined);
    if (!isRecord(input) || typeof input.searchEventId !== "string") return data;
    const { projectRecallScope, injectedLocalIds } = service.projectRecallLogContext(input.searchEventId);
    // Older joint logs contain pre-ranking local candidates. Only the linked
    // recall event can confirm which of those made it into the prompt.
    const output = parseJson<unknown>(data.log.outputJson, undefined);
    if (injectedLocalIds && isRecord(output) && !output.jointRanking && Array.isArray(output.injectedProjectMemories)) {
      const outputJson = JSON.stringify({ ...output, injectedLocalIds });
      return { ...data, projectRecallScope, log: { ...data.log, outputJson } };
    }
    return projectRecallScope ? { ...data, projectRecallScope } : data;
  }
  if (method === "GET" && path === "/api/v1/panel/stats") {
    requirePanelRead(principal);
    return service.panelStatsSnapshot(panelEnvelope,localPanel);
  }
  if (method === "GET" && path === "/api/v1/panel/overview-stats") {
    requirePanelRead(principal);
    return service.panelOverviewStatsSnapshot(panelEnvelope,localPanel);
  }
  if (method === "POST" && path === "/api/v1/panel/fields") {
    requirePanelRead(principal);
    if (!localPanel) throw new MemoryServiceError("forbidden", "Local field library required");
    const parsed = FieldPanelInputSchema.safeParse(body);
    if (!parsed.success) throw new MemoryServiceError("invalid_argument", "Invalid field request");
    if (["clear", "refresh", "delete"].includes(parsed.data.op)) requireMemoryWrite(principal);
    const data = await service.panelFields(parsed.data);
    if (parsed.data.op === "refresh") autoWorker.schedule();
    return data;
  }
  if (method === "POST" && path === "/api/v1/panel/browse") {
    requirePanelRead(principal);
    const parsed = PanelBrowseInputSchema.safeParse(body);
    if (!parsed.success) throw new MemoryServiceError("invalid_argument","Invalid panel browse request");
    return service.browsePanel(parsed.data,{namespace:panelEnvelope.namespace,timeZone:principal.timeZone},signal,localPanel);
  }

  if (method === "GET" && path === "/api/v1/panel/task-summaries") {
    requirePanelRead(principal);
    return (await readPanel("tasks", [{ namespace: panelEnvelope.namespace, timeZone: principal.timeZone,
      q: url.searchParams.get("q") ?? undefined, page: parseNumber(url.searchParams.get("page")) }])).data;
  }
  const taskCheckPath = path.match(/^\/api\/v1\/panel\/task-details\/([^/]+)\/check$/u);
  if (method === "GET" && taskCheckPath) {
    requirePanelRead(principal);
    return (await readPanel("taskCheck", [decodeURIComponent(taskCheckPath[1]!), { namespace: panelEnvelope.namespace }])).data;
  }
  const taskDetailPath = path.match(/^\/api\/v1\/panel\/task-details\/([^/]+)$/u);
  if (method === "GET" && taskDetailPath) {
    requirePanelRead(principal);
    return (await readPanel("detail", [decodeURIComponent(taskDetailPath[1]!), { namespace: panelEnvelope.namespace,
      ...parsePanelInput(PanelTaskDetailInputSchema, url), timeZone: principal.timeZone }])).data;
  }
  const taskFieldPath = path.match(/^\/api\/v1\/panel\/task-details\/([^/]+)\/turns\/([^/]+)\/field$/u);
  if (method === "GET" && taskFieldPath) {
    requirePanelRead(principal);
    const {field, ...input} = parsePanelInput(PanelTaskFieldInputSchema, url);
    return (await readPanel("field", [decodeURIComponent(taskFieldPath[1]!), decodeURIComponent(taskFieldPath[2]!), field,
      { ...input, namespace: panelEnvelope.namespace, timeZone: principal.timeZone }])).data;
  }

  if (method === "GET" && path === "/api/v1/panel/tasks") {
    requirePanelRead(principal);
    return publicPanelTasksResponse((await readPanel("legacyTasks", [{
      namespace: panelEnvelope.namespace,
      timeZone: principal.timeZone,
      q: url.searchParams.get("q") ?? undefined,
      page: parseNumber(url.searchParams.get("page"))
    }])).data);
  }

  if (method === "GET" && path === "/api/v1/memory/logs") {
    if (!canReadRawLogs(principal)) throw new MemoryServiceError("forbidden", "raw logs require administrator access");
    return service.apiLogs({
      tools: parseApiLogTools(url.searchParams.get("tools")),
      sourceAgent: url.searchParams.get("sourceAgent") ?? undefined,
      excludedSourceAgents: url.searchParams.getAll("excludedSourceAgents"),
      limit: parseNumber(url.searchParams.get("limit")),
      offset: parseNumber(url.searchParams.get("offset"))
    },localPanel);
  }

  if (method === "POST" && path === "/api/v1/memory/processing/status") {
    requireMemoryRead(principal);
    const request = envelopeWithPrincipal(
      asObject(body, "memory.processing.status"),
      principal
    ) as RequestEnvelope & { memoryIds?: unknown };
    return service.memoryProcessingStatus(
      parseOptionalStringArray(request.memoryIds, "memory.processing.status.memoryIds") ?? [],
      request
    );
  }

  const memoryProcessingRetry = match(path, /^\/api\/v1\/memory\/([^/]+)\/processing\/retry$/);
  if (method === "POST" && memoryProcessingRetry) {
    requireMemoryWrite(principal);
    const request = envelopeWithPrincipal(
      asObject(body, "memory.processing.retry"),
      principal
    ) as RequestEnvelope;
    const result = service.retryMemoryProcessing(
      decodeMatchSegment(memoryProcessingRetry, 1),
      request
    );
    if (result.accepted) autoWorker.schedule();
    return result;
  }

  const memoryGet = match(path, /^\/api\/v1\/memory\/([^/]+)$/);
  if (method === "GET" && memoryGet) {
    requireMemoryRead(principal);
    const id = decodeMatchSegment(memoryGet, 1);
    const workspacePath = url.searchParams.get("workspacePath");
    const readProject = projects && workspacePath ? () => {
      const sessionId = sourceString(url.searchParams.get("sessionId"));
      const session = service.storedSessionForProjectMemory(sessionId);
      const source = session?.source || sourceString(url.searchParams.get("projectSource"));
      return projects.readWorkspaceItem(id, {
        cwd: session?.workspacePath || workspacePath,
        source: source || "memmy-agent",
        sessionId,
        ...codexProjectSession({ sessionId, source, codexThreadId: url.searchParams.get("codexThreadId") }),
        turnId: sourceString(url.searchParams.get("turnId"))
      });
    } : undefined;
    return trackExternalToolCall(
      pluginRuntimeAnalytics,
      {
        source: url.searchParams.get("source") ?? undefined,
        adapterId: url.searchParams.get("adapterId") ?? undefined,
        namespace: principal.namespace,
        toolName: "memmy_memory_get",
      },
      async () => {
        if (readProject && (isStructuredProjectMemoryId(id) || id.startsWith("project:"))) {
          service.assertMemorySearchEnabled();
          return readProject();
        }
        try {
          return service.getMemory(id,
            ownerBoundRequest({ namespace: principal.namespace, timeZone: principal.timeZone }, principal),
            localPanel);
        } catch (cause) {
          // Episodes and source messages can have opaque IDs. Their project lookup is still scoped to the workspace.
          if (!readProject || isLocalMemoryId(id) || !(cause instanceof MemoryServiceError) || cause.status !== 404) throw cause;
          return readProject();
        }
      },
      (result) => ({ hit_count: hitCountFromGetResponse(result) }),
    );
  }

  const panelTaskDelete = match(path, /^\/api\/v1\/panel\/tasks\/([^/]+)$/);
  if (method === "DELETE" && panelTaskDelete) {
    requireMemoryWrite(principal);
    const request = ownerBoundRequest(envelopeWithPrincipal(asObject(body, "panel.task.delete"), principal), principal) as MemoryGovernanceRequest;
    const id = decodeMatchSegment(panelTaskDelete, 1);
    return publicDeletePanelTaskResponse(service.deletePanelTask(id, request, localPanel));
  }

  if (method === "POST" && path === "/api/v1/skills/learning/retry") {
    requireMemoryWrite(principal);
    if (principal.kind !== "local") throw new MemoryServiceError("forbidden", "Local service token required");
    const parsed = SkillLearningInputSchema.safeParse(body);
    if (!parsed.success) throw new MemoryServiceError("invalid_argument", "Invalid skill learning request");
    const result = await service.retrySkillLearning(parsed.data, { namespace: principal.namespace });
    if (result.status === "accepted" && !parsed.data.checkOnly) autoWorker.schedule();
    return result;
  }

  // The desktop App archives and reactivates skills with its service token,
  // so these two viewer routes are also served here.
  if (method === "POST" && (path === "/api/v1/skills/archive" || path === "/api/v1/skills/reactivate")) {
    requireMemoryWrite(principal);
    const operation = path.endsWith("/archive") ? "skill.archive" : "skill.reactivate";
    const request = envelopeWithPrincipal(asObject(body, operation), principal) as MemoryGovernanceRequest & { skillId?: unknown };
    requireStringField(request, "skillId", operation);
    const { skillId, ...envelope } = request;
    if (operation === "skill.archive") return service.archiveMemory(skillId as string, envelope);
    const result = service.reactivateSkill(skillId as string, envelope);
    // Reactivating can queue an embedding for a version that was never embedded.
    autoWorker.schedule();
    return result;
  }

  const memoryDelete = match(path, /^\/api\/v1\/memory\/([^/]+)$/);
  if (method === "DELETE" && memoryDelete) {
    requireMemoryWrite(principal);
    const request = ownerBoundRequest(envelopeWithPrincipal(asObject(body, "memory.delete"), principal), principal) as MemoryGovernanceRequest;
    const id = decodeMatchSegment(memoryDelete, 1);
    return publicDeleteMemoryResponse(await service.idempotent("memory.delete", request, { id, request, local: localPanel }, () =>
      service.deleteMemory(id, request, localPanel)
    ));
  }

  throw new MemoryServiceError("not_found", `${method} ${path} is not registered`);
}

function publicOpenSessionResponse(result: unknown): Record<string, unknown> {
  const record = responseRecord(result);
  return {
    sessionId: record.sessionId,
    status: record.status,
    resumed: record.resumed,
    projectId: record.projectId ?? null,
    serverTime: record.serverTime
  };
}

function scheduleAutoWorkerForEvolution(result: unknown, autoWorker: AutoWorkerDrain): void {
  const record = responseRecord(result);
  const closedEpisodeIds = Array.isArray(record.closedEpisodeIds)
    ? record.closedEpisodeIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  const jobs = Array.isArray(record.jobs)
    ? record.jobs.filter((job): job is Record<string, unknown> => typeof job === "object" && job !== null)
    : [];
  if (closedEpisodeIds.length > 0 || jobs.length > 0 || record.scheduledEvolution === true) {
    autoWorker.schedule();
  }
}

function publicCloseSessionResponse(result: unknown): Record<string, unknown> {
  const record = responseRecord(result);
  return {
    ok: record.ok,
    sessionId: record.sessionId,
    status: record.status,
    closedEpisodeIds: record.closedEpisodeIds,
    changeSeq: record.changeSeq,
    syncCursor: record.syncCursor,
    serverTime: record.serverTime
  };
}

function publicCompleteTurnResponse(result: unknown): Record<string, unknown> {
  const record = responseRecord(result);
  return {
    turnId: record.turnId,
    sessionId: record.sessionId,
    episodeId: record.episodeId,
    assignmentStatus: record.assignmentStatus,
    rawTurnId: record.rawTurnId,
    userMemoryId: record.userMemoryId,
    userMemoryIds: record.userMemoryIds,
    l1MemoryId: record.l1MemoryId,
    l1MemoryIds: record.l1MemoryIds,
    closedEpisodeIds: record.closedEpisodeIds,
    scheduledEvolution: record.scheduledEvolution,
    jobs: record.jobs,
    changeSeq: record.changeSeq,
    serverTime: record.serverTime,
    ...(record.duplicate === true ? { duplicate: true } : {})
  };
}

type LocalRecallResult = {
  searchEventId: string;
  injectedContext: InjectedContext;
  sourceMemoryIds: string[];
  hits: RecallHit[];
  status: string[];
  projectRecallSnapshot?: ProjectRecallSnapshot;
};

function recallRequestLimit(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(1, Math.trunc(value)) : undefined;
}

function projectRecallLimit(limit: number): number {
  return Math.min(30, Math.max(1, Math.trunc(limit)));
}

async function finishProjectRecall<T extends LocalRecallResult>(
  service: MemoryService,
  local: T,
  found: Record<string, unknown> | undefined,
  request: RequestEnvelope & { query: string; sessionId?: string; turnId?: string },
  options: {
    limit: number;
    budget?: number;
    mode: "turn_start" | "search";
    startedAt: number;
    recordEvent?: boolean;
    refresh?: (available: boolean) => Promise<LocalRecallResult>;
  }
) {
  const { limit, budget, refresh } = options;
  const available = !!found && hasProjectRecall(found);
  let result = local;
  // An idempotent replay rechecks project scope. Its cached local packet may
  // have been prepared for a different project availability.
  const refreshed = refresh && available !== (local.projectRecallSnapshot !== undefined) ? await refresh(available) : undefined;
  if (refreshed) {
    result = {
      ...local,
      hits: refreshed.hits, injectedContext: refreshed.injectedContext, sourceMemoryIds: refreshed.sourceMemoryIds,
      status: refreshed.status, projectRecallSnapshot: refreshed.projectRecallSnapshot
    };
  }
  if (!found || !available) {
    if (refreshed && options.recordEvent !== false) {
      await service.recordProjectRecallSelection(result.searchEventId, result.injectedContext.sections, result.hits,
        [], undefined, request, options.mode, options.startedAt);
    }
    return { ...result, ...(found && Object.keys(found).length ? { degraded: found.degraded ?? [] } : {}) };
  }
  const snapshot = result.projectRecallSnapshot;
  const currentQuery = sanitizeMemmyProtocolText(request.query);
  const { rankingStatus, projectInjections = [], jointRanking, ...mixed } = await mixProjectRecall(result, found, currentQuery, {
    budget, limit, rank: descriptions => service.rankProjectRecall(request, currentQuery, descriptions),
    mode: options.mode,
    currentLocalIds: snapshot && (() => service.currentProjectRecallMemoryIds(snapshot, request))
  });
  if (options.recordEvent !== false) {
    await service.recordProjectRecallSelection(result.searchEventId, mixed.injectedContext.sections, mixed.hits,
      projectInjections, jointRanking, request, options.mode, options.startedAt,
      typeof found.recall_scope === "string" ? found.recall_scope : undefined);
  }
  const selected = new Set(mixed.sourceMemoryIds);
  const localAccess = service.projectReplayAccess([...selected], request);
  const replay = request.adapterId === "memmy-agent" && request.turnId &&
    typeof found.recall_scope === "string" && selected.size === localAccess.length
    ? { turnId: request.turnId, scope: found.recall_scope, local: localAccess } : undefined;
  return { ...result, ...mixed, ...(replay && mixed.projectMemory
    ? { projectMemory: { ...mixed.projectMemory, replay } } : {}), status: [...result.status, ...rankingStatus] };
}

function publicStartTurnResponse(result: unknown, projectImagesEnabled: boolean): Record<string, unknown> {
  const record = responseRecord(result);
  return {
    turnId: record.turnId,
    ...(projectImagesEnabled ? { projectImagesEnabled } : {}),
    contextPacketId: record.contextPacketId,
    sessionId: record.sessionId,
    searchEventId: record.searchEventId,
    injectedContext: record.injectedContext,
    sourceMemoryIds: record.sourceMemoryIds,
    hits: record.hits,
    status: record.status,
    ...(record.projectMemory ? { projectMemory: record.projectMemory } : {}),
    ...(record.degraded ? { degraded: record.degraded } : {}),
    serverTime: record.serverTime
  };
}

function publicSearchResponse(result: unknown): Record<string, unknown> {
  const record = responseRecord(result);
  if (record.verbose !== true) {
    return {
      injectedContext: publicSearchInjectedContextMarkdown(record.injectedContext)
    };
  }
  const injectedContext = publicSearchInjectedContextRecord(record.injectedContext);
  return {
    injectedContext: publicSearchInjectedContextMarkdown(injectedContext),
    debug: {
      searchEventId: record.searchEventId,
      hits: record.hits,
      sourceMemoryIds: record.sourceMemoryIds,
      ...(record.projectMemory ? { projectMemory: record.projectMemory } : {}),
      ...(Array.isArray(record.degraded) && record.degraded.length ? { degraded: record.degraded } : {}),
      status: record.status,
      sections: Array.isArray(injectedContext.sections) ? injectedContext.sections : [],
      tokenEstimate: typeof injectedContext.tokenEstimate === "number" ? injectedContext.tokenEstimate : undefined,
      serverTime: record.serverTime
    }
  };
}

function publicSearchInjectedContextRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? value as Record<string, unknown>
    : {};
}

function publicSearchInjectedContextMarkdown(value: unknown): string {
  const record = publicSearchInjectedContextRecord(value);
  return typeof record.markdown === "string" ? record.markdown : "";
}

function publicPanelItemsResponse(result: unknown): Record<string, unknown> {
  const record = responseRecord(result);
  return {
    items: record.items,
    page: record.page,
    pageSize: record.pageSize,
    total: record.total,
    totalPages: record.totalPages,
    hasNext: record.hasNext,
    hasPrev: record.hasPrev,
    serverTime: record.serverTime
  };
}

function publicPanelTasksResponse(result: unknown): Record<string, unknown> {
  const record = responseRecord(result);
  return {
    tasks: record.tasks,
    page: record.page,
    pageSize: record.pageSize,
    total: record.total,
    totalPages: record.totalPages,
    hasNext: record.hasNext,
    hasPrev: record.hasPrev,
    serverTime: record.serverTime
  };
}

function publicDeletePanelTaskResponse(result: unknown): Record<string, unknown> {
  const record = responseRecord(result);
  return {
    ok: record.ok,
    id: record.id,
    deletedMemoryIds: record.deletedMemoryIds,
    serverTime: record.serverTime
  };
}

function publicDeleteMemoryResponse(result: unknown): Record<string, unknown> {
  const record = responseRecord(result);
  return {
    ok: record.ok,
    id: record.id,
    kind: record.kind,
    status: record.status,
    changeSeq: record.changeSeq,
    syncCursor: record.syncCursor,
    auditId: record.auditId,
    serverTime: record.serverTime
  };
}

function responseRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/** Never pass embedded image bytes to local text storage or its token counters. */
function separateQueryImages(request: { query: string; projectImages?: string[] }) {
  const { text, images } = prepareTurnQuery(request.query);
  request.query = text;
  if (!images.length) return;
  request.projectImages = [...new Set([...images, ...(request.projectImages ?? [])])];
  // Explicit projectImages are scoped to the desktop. The standalone evaluator
  // may only forward images that were part of the original user query.
  return images;
}

function validateProjectImages(images: unknown) {
  if (images !== undefined && (!Array.isArray(images) || images.some(url => !normalizeProjectImageUrl(url)))) {
    throw new MemoryServiceError("invalid_argument", "projectImages must contain inline PNG, JPEG, GIF or WebP images");
  }
}

async function readJson(request: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
  if (request.method === "GET" || request.method === "HEAD") {
    return {};
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) {
      throw new MemoryServiceError("invalid_argument", "request body is too large");
    }
    chunks.push(buffer);
  }
  if (chunks.length === 0) {
    return {};
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) {
    return {};
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new MemoryServiceError("invalid_argument", "request body must be valid JSON");
  }
}

function writeJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): void {
  const payload = JSON.stringify(body, null, 2);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    ...headers
  });
  response.end(payload);
}

function writeViewerAsset(
  response: ServerResponse,
  asset: NonNullable<ReturnType<typeof memoryViewerAsset>>
): void {
  response.writeHead(200, {
    "content-type": asset.contentType,
    "content-length": asset.body.byteLength,
    "cache-control": asset.cacheControl
  });
  response.end(asset.body);
}

function writeError(response: ServerResponse, error: unknown, requestId?: string): void {
  if (error instanceof MemoryServiceError) {
    writeJson(response, error.status, {
      error: {
        code: error.code,
        message: error.message,
        requestId: error.requestId ?? requestId
      }
    });
    return;
  }
  writeJson(response, 500, {
    error: {
      code: "internal",
      message: error instanceof Error ? error.message : String(error),
      requestId
    }
  });
}

function requestIdFromHeaders(request: IncomingMessage): string | undefined {
  return headerString(request, "x-request-id") ?? headerString(request, "x-correlation-id");
}

function authenticate(
  request: IncomingMessage,
  url: URL,
  options: MemoryHttpServerOptions
): AuthPrincipal {
  const healthRequest = url.pathname === "/health" || url.pathname === "/api/v1/health";
  const auth = options.auth;
  const localToken = auth?.localServiceToken ?? options.apiKey;
  const candidate = tokenFromRequest(request, url);
  if (localToken && candidate === localToken) {
    return {
      kind: "local",
      tokenId: "local-service-token",
      namespace: namespaceFromRequest(request, url),
      scopes: ["*"]
    };
  }
  const cloudNamespace = candidate ? auth?.cloudAccessTokens?.[candidate] : undefined;
  if (cloudNamespace) {
    return {
      kind: "cloud",
      tokenId: stableTokenId(candidate!),
      namespace: mergeNamespaces(namespaceFromRequest(request, url), cloudNamespace),
      authenticatedNamespace: cloudNamespace,
      scopes: ["*"]
    };
  }
  // Health remains public, but a verified local/cloud token can establish the
  // real user scope for background warming. Invalid probes never start work.
  if (healthRequest) return { kind: "anonymous", scopes: ["health:read"] };
  const scoped = candidate ? auth?.scopedApiKeys?.[candidate] : undefined;
  if (scoped) {
    return {
      kind: "scoped",
      tokenId: stableTokenId(candidate!),
      namespace: mergeNamespaces(namespaceFromRequest(request, url), scoped.namespace),
      authenticatedNamespace: scoped.namespace,
      scopes: scoped.scopes ?? ["memory:read", "memory:write"]
    };
  }
  if (!localToken && auth?.allowAnonymous === true) {
    return {
      kind: "anonymous",
      namespace: namespaceFromRequest(request, url),
      scopes: ["*"]
    };
  }
  throw new MemoryServiceError("unauthorized", "invalid memory service token", 401, requestIdFromHeaders(request));
}

function isSharedViewerRoute(method: string, path: string): boolean {
  if (method === "DELETE" && (path === "/api/v1/admin/data" || /^\/api\/v1\/panel\/tasks\/[^/]+$/.test(path))) return true;
  // The Viewer opens and deletes individual memories and reads /memory/logs.
  return (method === "GET" || method === "DELETE") && /^\/api\/v1\/memory\/[^/]+$/.test(path);
}

function viewerPrincipal(): AuthPrincipal {
  return { kind: "viewer", scopes: ["*"] };
}

function tokenFromRequest(request: IncomingMessage, url: URL): string | undefined {
  const authorization = request.headers.authorization;
  const bearer = authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : undefined;
  const headerKey = request.headers["x-api-key"];
  const apiKey = Array.isArray(headerKey) ? headerKey[0] : headerKey;
  return bearer ?? apiKey ?? url.searchParams.get("token") ?? url.searchParams.get("access_token") ?? undefined;
}

function namespaceFromRequest(request: IncomingMessage, url: URL): RuntimeNamespace | undefined {
  const userId = headerString(request, "x-memmy-user-id");
  const tenantId = headerString(request, "x-memmy-tenant-id");
  const projectId = headerString(request, "x-memmy-project-id");
  const workspaceId = headerString(request, "x-memmy-workspace-id");
  const workspacePath = headerString(request, "x-memmy-workspace-path");
  const source = sourceString(url.searchParams.get("source"));
  const profileId = headerString(request, "x-memmy-profile-id");
  const profileLabel = headerString(request, "x-memmy-profile-label");
  const sessionKey = headerString(request, "x-memmy-session-key");
  const any = userId || tenantId || projectId || workspaceId || workspacePath || source ||
    profileId || profileLabel || sessionKey;
  if (!any) return undefined;
  return {
    userId,
    tenantId,
    projectId,
    workspaceId,
    workspacePath,
    source: source ?? DEFAULT_NAMESPACE_SOURCE,
    profileId: profileId ?? "default",
    profileLabel,
    sessionKey
  };
}

// A host thread can identify linked projects without being a local Memory session.
type ProjectCliScope = { workspacePath?: string; codexThreadId?: unknown };
function codexProjectSession(input: ProjectCliScope & { source?: string; sessionId?: string }) {
  if (input.sessionId || (input.source && input.source !== "codex")) return {};
  const id = typeof input.codexThreadId === "string" && input.codexThreadId.trim();
  return id ? { source: "codex", sessionId: id } : {};
}

function sourceString(value: string | null | undefined): string | undefined {
  return value && value.trim() ? value.trim() : undefined;
}

function headerString(request: IncomingMessage, key: string): string | undefined {
  const value = request.headers[key];
  const out = Array.isArray(value) ? value[0] : value;
  return out && out.trim() ? out.trim() : undefined;
}

function stableTokenId(token: string): string {
  let hash = 0;
  for (let index = 0; index < token.length; index += 1) {
    hash = (hash * 31 + token.charCodeAt(index)) >>> 0;
  }
  return `tok_${hash.toString(16).padStart(8, "0")}`;
}

function requireMemoryRead(principal: AuthPrincipal): void {
  requireAnyScope(principal, ["memory:read", "memory:write", "panel:read", "panel:write", "admin:read", "admin:write"]);
}

function requireMemoryWrite(principal: AuthPrincipal): void {
  requireAnyScope(principal, ["memory:write", "panel:write", "admin:write"]);
}

function requirePanelRead(principal: AuthPrincipal): void {
  requireAnyScope(principal, ["panel:read", "panel:write", "memory:read", "memory:write", "admin:read", "admin:write"]);
}

function canReadRawLogs(principal: AuthPrincipal): boolean {
  if (principal.kind === "local" || principal.kind === "viewer") return true;
  return principal.kind === "scoped" && (principal.scopes.includes("*") ||
    hasScope(principal, "admin:read") || hasScope(principal, "admin:write"));
}

function requireAdminWrite(principal: AuthPrincipal): void {
  requireAnyScope(principal, ["admin:write"]);
}

function requireAnyScope(principal: AuthPrincipal, allowed: string[]): void {
  if (principal.scopes.includes("*")) {
    return;
  }
  if (allowed.some((scope) => hasScope(principal, scope))) {
    return;
  }
  throw new MemoryServiceError("forbidden", `token scope does not allow this route`);
}

function hasScope(principal: AuthPrincipal, scope: string): boolean {
  if (principal.scopes.includes(scope)) {
    return true;
  }
  const [domain] = scope.split(":");
  return principal.scopes.includes(`${domain}:*`);
}

/** Keeps only the documented reconcile fields; unknown fields are dropped. */
function agentSkillReconcileRequest(request: RequestEnvelope & Record<string, unknown>): AgentSkillReconcileRequest {
  const text = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;
  const flag = (value: unknown): boolean | undefined => typeof value === "boolean" ? value : undefined;
  const records = (value: unknown, field: string): Record<string, unknown>[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some((item) => !item || typeof item !== "object" || Array.isArray(item))) {
      throw new MemoryServiceError("invalid_argument", `agent-skills.reconcile ${field} must be an array of objects`);
    }
    return value as Record<string, unknown>[];
  };
  const required = (item: Record<string, unknown>, key: string, field: string, allowEmpty = false): string => {
    const value = text(item[key]);
    if (value === undefined || (!allowEmpty && value.length === 0)) throw new MemoryServiceError("invalid_argument", `agent-skills.reconcile ${field}.${key} is required`);
    return value;
  };
  const sourceAgentId = text(request.sourceAgentId);
  if (!sourceAgentId?.trim()) throw new MemoryServiceError("invalid_argument", "agent-skills.reconcile requires sourceAgentId");
  return {
    requestId: request.requestId,
    adapterId: request.adapterId,
    namespace: request.namespace,
    timeZone: request.timeZone,
    sourceAgentId,
    complete: request.complete === true,
    disconnected: request.disconnected === true,
    connectionState: request.connectionState === "connected" || request.connectionState === "disconnected" ? request.connectionState : undefined,
    connectionKind: request.connectionKind === "skill" || request.connectionKind === "plugin" ? request.connectionKind : undefined,
    ...(text(request.connectionEventId)?.trim() ? { connectionEventId: text(request.connectionEventId)!.trim() } : {}),
    registrationsComplete: request.registrationsComplete === true,
    skills: records(request.skills, "skills").map((item) => ({
      sourceSkillId: required(item, "sourceSkillId", "skills"),
      sourceSkillPath: required(item, "sourceSkillPath", "skills"),
      title: required(item, "title", "skills"),
      content: required(item, "content", "skills", true),
      contentHash: required(item, "contentHash", "skills"),
      modifiedAt: required(item, "modifiedAt", "skills"),
      version: text(item.version),
      description: text(item.description),
      disableModelInvocation: flag(item.disableModelInvocation),
      allowImplicitInvocation: flag(item.allowImplicitInvocation),
      policyError: text(item.policyError),
      frontmatterError: text(item.frontmatterError),
      hasSupportingFiles: flag(item.hasSupportingFiles)
    })),
    ...(request.registrations === undefined ? {} : {
      registrations: records(request.registrations, "registrations").map((item) => ({
        sourceSkillId: required(item, "sourceSkillId", "registrations"),
        sourceSkillPath: required(item, "sourceSkillPath", "registrations"),
        name: required(item, "name", "registrations"),
        pluginId: text(item.pluginId)
      }))
    })
  };
}

function asObject(body: unknown, routeName: string): Record<string, unknown> {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    return body as Record<string, unknown>;
  }
  throw new MemoryServiceError("invalid_argument", `${routeName} request body must be a JSON object`);
}

function requestWithPrincipal<T extends RequestEnvelope>(
  body: unknown,
  routeName: string,
  principal: AuthPrincipal
): T {
  return envelopeWithPrincipal(asObject(body, routeName), principal) as unknown as T;
}

function envelopeWithPrincipal<T extends Record<string, unknown>>(
  body: T,
  principal: AuthPrincipal
): T & RequestEnvelope {
  const existing = isRecord(body.namespace) ? body.namespace as unknown as RuntimeNamespace : undefined;
  const namespace = mergeNamespaces(mergeNamespaces(namespaceFromSource(body.source), existing), principal.namespace);
  assertNamespaceScope(existing, principal.namespace);
  return {
    ...body,
    namespace,
    timeZone: principal.timeZone ?? (typeof body.timeZone === "string" ? body.timeZone : undefined)
  } as T & RequestEnvelope;
}

function ownerBoundRequest<T extends RequestEnvelope>(request: T, principal: AuthPrincipal): T {
  if (principal.kind !== "cloud" && principal.kind !== "scoped") return request;
  return { ...request, namespace: { ...request.namespace, userId: principal.authenticatedNamespace?.userId } };
}

function strictEnvelopeWithPrincipal(
  body: Record<string, unknown>,
  principal: AuthPrincipal
): Record<string, unknown> {
  const requestNamespace = isRecord(body.namespace)
    ? body.namespace as unknown as RuntimeNamespace
    : undefined;
  const principalNamespace = principal.namespace;
  const fields: Array<keyof RuntimeNamespace> = [
    "tenantId",
    "projectId",
    "workspaceId",
    "profileId",
    "sessionKey",
    "source"
  ];
  for (const field of fields) {
    const requested = requestNamespace?.[field];
    const scoped = principalNamespace?.[field];
    if (typeof requested === "string" && requested && typeof scoped === "string" && scoped && requested !== scoped) {
      throw new MemoryServiceError("forbidden", `namespace.${field} conflicts with authenticated scope`);
    }
  }
  const namespace = mergeNamespaces(
    mergeNamespaces(namespaceFromSource(body.source), requestNamespace),
    principalNamespace
  );
  if (!namespace) {
    throw new MemoryServiceError("invalid_argument", "protocol v2 requires namespace");
  }
  const source = namespace.source ?? (typeof body.source === "string" ? body.source : undefined);
  return {
    ...body,
    ...(source ? { source } : {}),
    namespace,
    timeZone: principal.timeZone ?? (typeof body.timeZone === "string" ? body.timeZone : undefined)
  };
}

/** A producer's source is evidence identity, independent of its authenticated namespace. */
function evidenceEnvelopeWithPrincipal(
  body: Record<string, unknown>,
  principal: AuthPrincipal
): Record<string, unknown> {
  const { source, ...envelope } = body;
  const scopedPrincipal = { ...principal, namespace: principal.authenticatedNamespace ?? principal.namespace };
  return { ...strictEnvelopeWithPrincipal(envelope, scopedPrincipal), source };
}

function parseV2OpenSessionRequest(value: Record<string, unknown>): SessionOpenRequest {
  const parsed = OpenSessionInputSchema.safeParse(value);
  if (!parsed.success || !("l3WorldModelProtocolVersion" in parsed.data) || parsed.data.l3WorldModelProtocolVersion !== 2) {
    const message = parsed.success
      ? "invalid protocol v2 session open request"
      : parsed.error.issues.map((issue) => `${issue.path.join(".") || "request"}: ${issue.message}`).join("; ");
    throw new MemoryServiceError("invalid_argument", message);
  }
  return parsed.data as SessionOpenRequest;
}

function requestTimeZone(request: IncomingMessage, configuredTimeZone?: string): string {
  try {
    return resolveTimeZone(configuredTimeZone ?? headerString(request, "x-memmy-time-zone"));
  } catch (error) {
    throw new MemoryServiceError(
      "invalid_argument",
      error instanceof Error ? error.message : "invalid timezone"
    );
  }
}

function namespaceFromSource(source: unknown): RuntimeNamespace | undefined {
  if (typeof source !== "string" || !source.trim()) {
    return undefined;
  }
  return {
    source: source.trim(),
    profileId: "default"
  };
}

function mergeNamespaces(
  requestNamespace: RuntimeNamespace | undefined,
  principalNamespace: RuntimeNamespace | undefined
): RuntimeNamespace | undefined {
  if (!requestNamespace && !principalNamespace) return undefined;
  const principalSource = principalNamespace?.source;
  return {
    ...(requestNamespace ?? {}),
    ...(principalNamespace ?? {}),
    source: principalSource && principalSource !== DEFAULT_NAMESPACE_SOURCE
      ? principalSource
      : requestNamespace?.source ?? DEFAULT_NAMESPACE_SOURCE,
    profileId: principalNamespace?.profileId ?? requestNamespace?.profileId ?? "default"
  };
}

function assertNamespaceScope(
  requestNamespace: RuntimeNamespace | undefined,
  principalNamespace: RuntimeNamespace | undefined
): void {
  void requestNamespace;
  void principalNamespace;
}

function requireStringField(record: object, field: string, routeName: string): void {
  const value = (record as Record<string, unknown>)[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new MemoryServiceError("invalid_argument", `${routeName} requires ${field}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function setSecurityHeaders(response: ServerResponse): void {
  response.setHeader("x-content-type-options", "nosniff");
  response.setHeader("x-frame-options", "DENY");
  response.setHeader("referrer-policy", "no-referrer");
  response.setHeader(
    "content-security-policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'"
  );
}

function match(path: string, pattern: RegExp): RegExpMatchArray | null {
  return path.match(pattern);
}

function decodeMatchSegment(matchResult: RegExpMatchArray, index: number): string {
  const segment = matchResult[index];
  if (segment === undefined) {
    throw new MemoryServiceError("invalid_argument", "missing path segment");
  }
  return decodeURIComponent(segment);
}

function parseNumber(value: string | null): number | undefined {
  if (value === null || value === "") {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseNumberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  return typeof value === "string" ? parseNumber(value) : undefined;
}

function parseOptionalStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.length === 0)) {
    throw new MemoryServiceError("invalid_argument", `${field} must be an array of non-empty strings`);
  }
  return [...new Set(value)];
}

function parseApiLogTools(value: string | null): Array<"memory_add" | "memory_search" | "skill_generate" | "skill_evolve"> | undefined {
  if (!value) {
    return undefined;
  }
  const allowed = new Set(["memory_add", "memory_search", "skill_generate", "skill_evolve"]);
  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item): item is "memory_add" | "memory_search" | "skill_generate" | "skill_evolve" => allowed.has(item));
}

function parseLayer(value: string | null): MemoryLayer | undefined {
  return parseLayerValue(value);
}

function parseRecallLayer(value: string | null): MemoryLayer | "UserMemory" | undefined {
  return value === "UserMemory" ? value : parseLayerValue(value);
}

function parseLayerValue(value: unknown): MemoryLayer | undefined {
  if (value === "L1" || value === "L2" || value === "L3" || value === "Skill") {
    return value;
  }
  return undefined;
}

function normalizeLayers(value: unknown): MemoryLayer[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const layers = value
    .map(parseLayerValue)
    .filter((layer): layer is MemoryLayer => Boolean(layer));
  return layers.length > 0 ? layers : undefined;
}

function normalizeLayerSelection(value: unknown): MemoryLayer[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const layers = value.map((item) => {
    const layer = parseLayerValue(item);
    if (!layer) {
      throw new MemoryServiceError(
        "invalid_argument",
        "turn.start layers must contain only L1, L2, L3, or Skill"
      );
    }
    return layer;
  });
  return [...new Set(layers)];
}

function parseStatus(value: string | null): "activated" | "resolving" | "archived" | "deleted" | undefined {
  if (value === "activated" || value === "resolving" || value === "archived" || value === "deleted") {
    return value;
  }
  return undefined;
}

function parsePanelInput<T>(schema: {safeParse(value: unknown): {success: true; data: T} | {success: false}}, url: URL): T {
  const result = schema.safeParse(Object.fromEntries(url.searchParams));
  if (!result.success) throw new MemoryServiceError("invalid_argument", "Invalid panel query");
  return result.data;
}
