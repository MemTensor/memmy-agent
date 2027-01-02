import { PanelTaskCheckOutputSchema } from "@memmy/local-api-contracts";
import {PanelLogsOutputSchema,PanelLogDetailOutputSchema} from "@memmy/local-api-contracts";
import {PanelStatsOutputSchema} from "@memmy/local-api-contracts";
import {PanelOverviewStatsOutputSchema} from "@memmy/local-api-contracts";
import { FieldPanelOutputSchema, PanelBrowseOutputSchema } from "@memmy/local-api-contracts";
import { PanelTaskSummariesOutputSchema, PanelTaskDetailOutputSchema, PanelTaskFieldOutputSchema } from "@memmy/local-api-contracts";
/** Http memory client module. */
import {
  MemoryAgentSourceScanStateSchema,
  MemoryScanControlResponseSchema,
  MemoryAgentSourceListSchema,
  AgentSourceScanJobResponseSchema,
  ScanResultPageSchema,
  OkResponseSchema,
  AddMemoryOutputSchema,
  AgentSkillReconcileOutputSchema,
  SkillLearningOutputSchema,
  SkillArchiveStateOutputSchema,
  ApiErrorBodySchema,
  CloseSessionOutputSchema,
  CompleteTurnOutputSchema,
  SourceTurnCompleteOutputSchema,
  L3ScanSessionsFreezeResponseSchema,
  DeleteMemoryOutputSchema,
  EmbeddingInferenceOutputSchema,
  DeletePanelTaskOutputSchema,
  EnqueueImportSummariesOutputSchema,
  GetMemoryOutputSchema,
  MemoryApiLogsOutputSchema,
  MemoryHealthSnapshotSchema,
  MemoryTokenBudgetDtoSchema,
  MemoryProcessingStatusOutputSchema,
  MemoryReloadConfigOutputSchema,
  RecallEvidenceOutputSchema,
  PanelAnalysisOutputSchema,
  PanelItemsOutputSchema,
  PanelOverviewOutputSchema,
  PanelTasksOutputSchema,
  OpenSessionOutputSchema,
  SearchOutputSchema,
  StartTurnOutputSchema,
  RetryMemoryProcessingOutputSchema,
  WorkerRunOutputSchema
} from "@memmy/local-api-contracts";
import { randomUUID } from "node:crypto";
import { z, type ZodType } from "zod";
import { MemoryLayerError, MemoryLayerNetworkError } from "./errors.js";
import { buildMemoryLayerUrl, MEMORY_LAYER_PATHS } from "./memory-layer-endpoints.js";
import { retryWithBackoff } from "./retry.js";
import type { MemoryClient, MemoryRequestContext } from "./types.js";
import { RETRIEVAL_BUDGET_HEADER, RETRIEVAL_TIMEOUT_MS } from "../../../utils/retrieval-budget.js";
import { normalizeTimeZoneOffset } from "../../../utils/time-zone.js";

export interface MemoryLayerConfig {
  /** Base url. */
  baseUrl: string;
  /** Token. */
  token: string;
  /** Timeout ms. */
  timeoutMs: number;
  /** Max retries. */
  maxRetries: number;
}

export interface CreateHttpMemoryClientOptions {
  /** Fetch impl. */
  fetchImpl?: typeof fetch;
  /** Only allow fixed operation names and timing into the desktop startup log. */
  onReadInterrupted?: (event: {
    operation: "health" | "agentSources" | "agentSourceStatus";
    reason: "timeout" | "cancelled";
    elapsedMs: number;
  }) => void;
  /** Refresh credentials for the pinned service before sending each request. */
  resolveToken?: () => string | undefined;
}

type PathKey = keyof typeof MEMORY_LAYER_PATHS;

const ObservedSkillApprovalOutputSchema = z.object({
  id: z.string().min(1),
  status: z.literal("activated"),
  serverTime: z.string().datetime()
});
const ObservedSkillUpdateOutputSchema = ObservedSkillApprovalOutputSchema.extend({
  version: z.number().int().positive()
});

/** Creates create http memory client. */
export function createHttpMemoryClient(
  config: MemoryLayerConfig,
  options: CreateHttpMemoryClientOptions = {}
): MemoryClient {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  async function request<Output>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    pathKey: PathKey,
    responseSchema: ZodType<Output>,
    requestOptions: {
      body?: unknown;
      params?: Readonly<Record<string, string>>;
      query?: Readonly<Record<string, unknown>>;
      signal?: AbortSignal;
      timeoutMs?: number;
      maxRetries?: number;
      context?: MemoryRequestContext;
    } = {}
  ): Promise<Output> {
    const url = appendQuery(buildMemoryLayerUrl(config.baseUrl, pathKey, requestOptions.params), requestOptions.query);
    const callerSignal = requestOptions.signal ?? requestOptions.context?.signal;
    const timeoutMs = requestOptions.timeoutMs ?? config.timeoutMs;
    const retrieval = pathKey === "search" || pathKey === "startTurn";
    const startedAt = performance.now();
    const deadlineAt = retrieval ? Math.min(
      startedAt + Math.min(RETRIEVAL_TIMEOUT_MS, timeoutMs),
      requestOptions.context?.retrievalDeadlineAt ?? Infinity
    ) : undefined;
    const deadline = retrieval ? new AbortController() : undefined;
    const expire = () => deadline?.abort(new MemoryLayerError(
      "memory_retrieval_deadline_exceeded", 504, "Memory retrieval deadline exceeded"
    ));
    const timer = deadlineAt === undefined ? undefined : setTimeout(expire, Math.max(0, deadlineAt - startedAt));
    const signal = deadline ? combineAbortSignals(deadline.signal, callerSignal) : callerSignal;
    function remainingBudget(): number | undefined {
      if (deadlineAt === undefined) return undefined;
      const remaining = Math.floor(deadlineAt - performance.now());
      if (remaining <= 0) expire();
      deadline?.signal.throwIfAborted();
      return remaining;
    }

    const maxRetries = requestOptions.maxRetries ?? config.maxRetries;
    const json = await retryWithBackoff(
      async () => {
        const hasBody = requestOptions.body !== undefined;
        const token = options.resolveToken ? options.resolveToken() : config.token;
        const body = hasBody ? JSON.stringify(requestOptions.body) : undefined;
        const remaining = remainingBudget();
        const timing = pathKey === "panelBrowse" ? requestOptions.context?.skillTiming : undefined;
        timing?.forward();
        const response = await fetchWithMappedNetworkErrors(fetchImpl, url, {
          method,
          headers: {
            ...(hasBody ? { "content-type": "application/json" } : {}),
            "x-memmy-time-zone": normalizeTimeZoneOffset(requestOptions.context?.timeZone),
            ...(timing ? { "x-memmy-skill-trace": timing.header } : {}),
            ...(remaining === undefined ? {} : { [RETRIEVAL_BUDGET_HEADER]: String(remaining) }),
            ...(requestOptions.context?.userId ? { "x-memmy-user-id": requestOptions.context.userId } : {}),
            ...(token ? { authorization: `Bearer ${token}` } : {})
          },
          body,
          signal: retrieval ? signal : combineAbortSignals(AbortSignal.timeout(timeoutMs), callerSignal)
        }, callerSignal);

        try { timing?.receive(response); } catch { /* Missing diagnostic metadata is harmless. */ }
        if (response.ok) {
          try {
            return await response.json();
          } catch (error) {
            throw mappedAbortError(error, callerSignal) ?? error;
          }
        }

        // Older protocol-1 services expose scanning only to Viewer. Their health
        // version does not prove support for the authenticated desktop scan API.
        if (response.status === 404 && pathKey.startsWith("agentSource")) {
          throw new MemoryLayerError("memory_scan_upgrade_required", 503,
            "The running Memory service does not support unified scanning. Update and restart that service, then try again.");
        }
        const rawBody = await response.json().catch(() => undefined);
        const parsed = ApiErrorBodySchema.safeParse(rawBody);
        if (parsed.success) {
          const { code, message, requestId } = parsed.data.error;
          if (retrieval && response.status === 503 && (code === "memory_starting" || code === "memory_upgrading")
            && rawBody.error.retryable !== false) {
            throw new MemoryStartupError(code, message, requestId, response.headers.get("retry-after"));
          }
          throw new MemoryLayerError(
            parsed.data.error.code,
            response.status,
            parsed.data.error.message,
            undefined,
            parsed.data.error.requestId
          );
        }
        throw new MemoryLayerError(
          response.status >= 500 ? "memory_layer_unavailable" : "internal",
          response.status >= 500 ? 503 : response.status,
          response.status >= 500 ? "memory layer 5xx" : "memory layer returned an unrecognized error response",
          rawBody
        );
      },
      {
        maxRetries: retrieval ? Math.min(1, maxRetries) : maxRetries,
        minimumDelayMs: error => error instanceof MemoryStartupError ? error.retryAfterMs : 0,
        signal,
        baseDelayMs: 100,
        factor: 3,
        jitter: 0.2,
        shouldRetry: error => !signal?.aborted && !requestOptions.context?.signal?.aborted &&
          (retrieval ? rejectedBeforeRetrieval(error, remainingBudget()!) : shouldRetryMemoryLayerError(error))
      }
    ).catch(error => {
      if (options.onReadInterrupted && (pathKey === "health" || pathKey === "agentSources" || pathKey === "agentSourceStatus")) {
        const cancelled = callerSignal?.aborted;
        if (cancelled || (error instanceof MemoryLayerError && isTimeoutError(error.cause))) {
          try {
            options.onReadInterrupted({
              operation: pathKey,
              reason: cancelled ? "cancelled" : "timeout",
              elapsedMs: Math.round(performance.now() - startedAt)
            });
          } catch { /* Diagnostic failures must not replace the original error. */ }
        }
      }
      throw error;
    }).finally(() => {
      clearTimeout(timer);
      remainingBudget();
    });

    return responseSchema.parse(json);
  }

  return {
    agentSources: {
      connectionState: (sourceId) => request("GET", "agentSourceConnectionState", z.object({ connectionState: z.enum(["connected", "disconnected"]).nullable(), connectionEvent: z.object({ id: z.string().min(1), revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(), state: z.enum(["connected", "disconnected"]), kind: z.enum(["skill", "plugin"]).optional() }).optional() }), { params: { sourceId }, maxRetries: 0 }),
      list: (signal) => request("GET", "agentSources", MemoryAgentSourceListSchema, { signal }),
      start: (input) => request("POST", "agentSourceScan", AgentSourceScanJobResponseSchema, { body: input, maxRetries: 0 }),
      status: (signal) => request("GET", "agentSourceStatus", MemoryAgentSourceScanStateSchema, { signal }),
      results: (jobId, cursor = "0", limit = 100) => request("GET", "agentSourceResults", ScanResultPageSchema, { params: { jobId }, query: { cursor, limit } }),
      pause: (input) => request("POST", "agentSourcePause", MemoryScanControlResponseSchema, { body: input ?? {}, maxRetries: 0 }),
      cancel: (input) => request("POST", "agentSourceCancel", MemoryScanControlResponseSchema, { body: input ?? {}, maxRetries: 0 })
    },
    async health(context) {
      return request("GET", "health", MemoryHealthSnapshotSchema, { context });
    },

    async reloadConfig(input = {}) {
      return request("POST", "reloadConfig", MemoryReloadConfigOutputSchema, { body: input });
    },

    async getMemoryTokenBudget() {
      return request("GET", "memoryTokenBudget", MemoryTokenBudgetDtoSchema);
    },

    async exportBundle() {
      return request("GET", "exportBundle", z.record(z.string(), z.unknown()));
    },

    async clearAllData() {
      return request("DELETE", "clearAllData", z.object({
        ok: z.literal(true),
        clearedAt: z.string(),
        cleared: z.record(z.string(), z.number())
      }), { body: {} });
    },

    async desktopTaskId(sessionId) {
      const schema = z.object({ taskId: z.string().min(1).nullable() });
      return (await request("POST", "desktopTaskId", schema, { body: { sessionId } })).taskId;
    },

    async openSession(input, context) {
      return request("POST", "openSession", OpenSessionOutputSchema, { body: input, context });
    },

    async closeSession(input, context) {
      const { sessionId, ...body } = input;
      return request("POST", "closeSession", CloseSessionOutputSchema, {
        params: { sessionId },
        body,
        context
      });
    },

    async startTurn(input, context) {
      return request("POST", "startTurn", StartTurnOutputSchema, { body: input, context });
    },

    async completeTurn(input, context) {
      const { turnId, ...body } = input;
      return request("POST", "completeTurn", CompleteTurnOutputSchema, {
        params: { turnId },
        body,
        context
      });
    },

    async completeSourceTurn(input, context) {
      return request("POST", "completeSourceTurn", SourceTurnCompleteOutputSchema, { body: input, context });
    },

    async freezeScanSessions(source, sessionIds, context) {
      // The L3 envelope resolves the owner the same way the source turns that opened these Sessions did.
      const body = { requestId: randomUUID(), adapterId: `agent-source:${source}`, source, sessionIds };
      return request("POST", "freezeScanSessions", L3ScanSessionsFreezeResponseSchema, { body, context });
    },

    async search(input, context) {
      return request("POST", "search", SearchOutputSchema, { body: input, context });
    },

    async embeddingInference(input, options) {
      return request("POST", "embeddingInference", EmbeddingInferenceOutputSchema, {
        body: input,
        signal: options?.signal,
        maxRetries: 0
      });
    },

    async addMemory(input, context) {
      return request("POST", "addMemory", AddMemoryOutputSchema, { body: input, context });
    },

    async reconcileAgentSkills(input, context) {
      return request("POST", "reconcileAgentSkills", AgentSkillReconcileOutputSchema, {
        body: input,
        context,
        ...(input.connectionState !== undefined || input.disconnected === true ? { maxRetries: 0 } : {})
      });
    },

    async retrySkillLearning(input, context) {
      return request("POST", "retrySkillLearning", SkillLearningOutputSchema, { body: input, context, maxRetries: 0 });
    },

    async archiveSkill(skillId, context) {
      return request("POST", "archiveSkill", SkillArchiveStateOutputSchema, { body: { skillId }, context });
    },

    async reactivateSkill(skillId, context) {
      return request("POST", "reactivateSkill", SkillArchiveStateOutputSchema, { body: { skillId }, context });
    },

    async getMemory(input, context) {
      return request("GET", "getMemory", GetMemoryOutputSchema, {
        params: { id: input.memoryId },
        context
      });
    },

    async deleteMemory(input, context) {
      const { memoryId, ...body } = input;
      return request("DELETE", "deleteMemory", DeleteMemoryOutputSchema, {
        params: { id: memoryId },
        body,
        context
      });
    },

    async approveObservedSkill(memoryId, context) {
      return request("POST", "approveObservedSkill", ObservedSkillApprovalOutputSchema, {
        params: { id: memoryId }, body: {}, context, maxRetries: 0
      });
    },

    async updateObservedSkill(memoryId, input, context) {
      return request("PATCH", "updateObservedSkill", ObservedSkillUpdateOutputSchema, {
        params: { id: memoryId }, body: input, context, maxRetries: 0
      });
    },

    async recallEvidence(queryId, context) {
      return request("GET", "recallEvidence", RecallEvidenceOutputSchema, {
        params: { queryId },
        context
      });
    },

    async enqueueImportSummaries(memoryIds) {
      return request("POST", "enqueueImportSummaries", EnqueueImportSummariesOutputSchema, {
        body: memoryIds ? { memoryIds } : {}
      });
    },

    async getMemoryProcessingStatus(memoryIds) {
      return request("POST", "memoryProcessingStatus", MemoryProcessingStatusOutputSchema, {
        body: { memoryIds }
      });
    },

    async retryMemoryProcessing(memoryId) {
      return request("POST", "retryMemoryProcessing", RetryMemoryProcessingOutputSchema, {
        params: { id: memoryId },
        body: {}
      });
    },

    async runWorker(input) {
      return request("POST", "runWorker", WorkerRunOutputSchema, {
        body: {
          limit: input.limit,
          targetMemoryIds: input.targetMemoryIds,
          priorityCohortOnly: input.priorityCohortOnly
        },
        signal: input.signal,
        timeoutMs: input.timeoutMs,
        maxRetries: 0
      });
    },

    async panelMemory(id,context){
      return request("GET","panelMemory",GetMemoryOutputSchema,{params:{memoryId:id},context,maxRetries:0});
    },

    async panelOverview(context) {
      return request("GET", "panelOverview", PanelOverviewOutputSchema, { context, maxRetries: 0 });
    },

    async panelAnalysis(context) {
      return request("GET", "panelAnalysis", PanelAnalysisOutputSchema, { context, maxRetries: 0 });
    },

    async panelItems(input, context) {
      // Compatibility reads still run through the renderer's shared retry queue.
      return request("GET", "panelItems", PanelItemsOutputSchema, { query: input, context, maxRetries: 0 });
    },

    async panelLogs(input,context) {return request("POST","panelLogs",PanelLogsOutputSchema,{body:input,context,maxRetries:0});},
    async panelLogDetail(id,context) {return request("GET","panelLogDetail",PanelLogDetailOutputSchema,{params:{id:String(id)},context,maxRetries:0});},
    async panelStats(context) {return request("GET","panelStats",PanelStatsOutputSchema,{context,maxRetries:0});},
    async panelOverviewStats(context) {return request("GET","panelOverviewStats",PanelOverviewStatsOutputSchema,{context,maxRetries:0});},
    async panelFields(input, context) {
      return request("POST", "panelFields", FieldPanelOutputSchema, { body: input, context, maxRetries: 0 });
    },
    async panelBrowse(input,context) {
      return request("POST","panelBrowse",PanelBrowseOutputSchema,{body:input,context,maxRetries:0});
    },
    async panelTaskSummaries(input, context) {
      return request("GET", "panelTaskSummaries", PanelTaskSummariesOutputSchema, {query: input, context, maxRetries: 0});
    },
    async panelTaskCheck(id, context) {
      return request("GET", "panelTaskCheck", PanelTaskCheckOutputSchema, {params: {id}, context, maxRetries: 0});
    },
    async panelTaskDetail(id, cursor, context) {
      return request("GET", "panelTaskDetail", PanelTaskDetailOutputSchema, {params: {id}, query: {cursor}, context});
    },
    async panelTaskField(id, turnId, input, context) {
      return request("GET", "panelTaskField", PanelTaskFieldOutputSchema, {params: {id, turnId}, query: input, context});
    },
    async panelTasks(input, context) {
      // Task details and legacy task lists share frontend-owned retries.
      return request("GET", "panelTasks", PanelTasksOutputSchema, { query: input, context, maxRetries: 0 });
    },

    async deletePanelTask(taskId, context) {
      return request("DELETE", "deletePanelTask", DeletePanelTaskOutputSchema, {
        params: { id: taskId },
        body: {},
        context
      });
    },

    async memoryApiLogs(input, context) {
      return request("GET", "memoryApiLogs", MemoryApiLogsOutputSchema, {
        context,
        query: {
          ...input,
          tools: input.tools?.join(",")
        }
      });
    }
  };
}

class MemoryStartupError extends MemoryLayerError {
  readonly retryAfterMs: number;

  constructor(code: string, message: string, requestId: string | undefined, retryAfter: string | null) {
    super(code, 503, message, undefined, requestId);
    const value = retryAfter?.trim();
    const wait = !value ? 0 : /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
    this.retryAfterMs = Number.isNaN(wait) ? 0 : Math.max(0, wait);
  }
}

// A timeout, a lost response or an ordinary 5xx can follow a paid model call.
function rejectedBeforeRetrieval(error: unknown, remainingMs: number): boolean {
  if (error instanceof MemoryStartupError) return error.retryAfterMs < remainingMs;
  if (!(error instanceof MemoryLayerNetworkError)) return false;
  const cause = error.cause as { code?: string; cause?: { code?: string } } | undefined;
  return (cause?.code ?? cause?.cause?.code) === "ECONNREFUSED";
}

function combineAbortSignals(primary: AbortSignal, secondary: AbortSignal | undefined): AbortSignal {
  if (!secondary) {
    return primary;
  }

  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([primary, secondary]);
  }

  return secondary.aborted ? secondary : primary;
}

/**
 * Executes fetch and maps network/timeout errors into MemoryClient errors.
 *
 * @param fetchImpl fetch implementation.
 * @param url request URL.
 * @param init fetch init.
 * @returns the fetch Response.
 */
async function fetchWithMappedNetworkErrors(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  callerSignal?: AbortSignal
): Promise<Response> {
  try {
    return await fetchImpl(url, init);
  } catch (error) {
    throw mappedAbortError(error, callerSignal) ?? new MemoryLayerNetworkError(error);
  }
}

function mappedAbortError(error: unknown, callerSignal?: AbortSignal): MemoryLayerError | undefined {
  if (callerSignal?.aborted)
    return new MemoryLayerError("memory_layer_unavailable", 503, "memory layer request cancelled", error);
  if (isTimeoutError(error))
    return new MemoryLayerError("memory_layer_unavailable", 503, "memory layer timeout", error);
  return undefined;
}

/**
 * Determines whether the error comes from a request timeout or abort.
 *
 * @param error the caught fetch error.
 * @returns whether it should be handled as a 503 timeout.
 */
function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

/**
 * Determines whether a MemoryClient error is retryable.
 *
 * @param error the caught error.
 * @returns whether it should be retried.
 */
function shouldRetryMemoryLayerError(error: unknown): boolean {
  return (
    error instanceof MemoryLayerNetworkError ||
    (error instanceof MemoryLayerError && error.status >= 500
      && error.code !== "memory_scan_upgrade_required" && error.code !== "memory_retrieval_deadline_exceeded")
  );
}

/**
 * Appends query parameters to a GET URL.
 *
 * @param url the original URL.
 * @param query the query object.
 * @returns the URL with the query appended.
 */
function appendQuery(url: string, query: Readonly<Record<string, unknown>> | undefined): string {
  if (!query) {
    return url;
  }

  const parsed = new URL(url);
  for (const [key, value] of Object.entries(query)) {
    appendQueryValue(parsed, key, value);
  }

  return parsed.toString();
}

/**
 * Appends a single query value; arrays are expanded into repeated keys.
 *
 * @param url the URL object.
 * @param key query key.
 * @param value query value.
 */
function appendQueryValue(url: URL, key: string, value: unknown): void {
  if (value === undefined || value === null) {
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      appendQueryValue(url, key, item);
    }
    return;
  }

  if (typeof value === "object") {
    url.searchParams.append(key, JSON.stringify(value));
    return;
  }

  url.searchParams.append(key, String(value));
}
