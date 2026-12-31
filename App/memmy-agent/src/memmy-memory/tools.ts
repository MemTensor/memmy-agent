import { Tool, type JsonSchema, type ToolExecutionContext } from "../core/agent-runtime/tools/base.js";
import { isStructuredProjectMemoryId } from "@memmy/local-api-contracts";
import { RequestContext, RequestContextStore } from "../core/agent-runtime/tools/context.js";
import {
  MEMORY_ANALYTICS_ENTRYPOINTS,
  MEMORY_OP_MODES,
  MEMORY_OP_STORAGE_BACKEND,
  compactAnalyticsParams,
  elapsedMs,
  errorCodeFromUnknown,
  formatMemoryLayers,
  hitCountFromGetResponse,
  hitCountFromSearchResponse,
  memoryAnalyticsEventsFor,
  type AnalyticsParams,
  type MemoryAnalyticsEntrypoint,
} from "../analytics/memory-lifecycle-analytics.js";
import {
  extractCurrentUserRequestText,
  renderMemmyContextPacket,
} from "./protocol.js";
import { MemmyMemoryHttpError, type MemmyMemoryClient } from "./client.js";
import type { JsonRecord, MemmyMemoryToolRuntime } from "./types.js";

type ToolSpec = {
  name: string;
  description: string;
  parameters: JsonSchema;
  readOnly?: boolean;
  execute: (client: MemmyMemoryClient, body: JsonRecord, runtime: MemmyMemoryToolRuntime, sessionKey: string | null, signal?: AbortSignal) => Promise<any>;
};

function objectSchema(properties: JsonRecord, required: string[] = []): JsonSchema {
  return { type: "object", properties, required };
}

const searchShape = {
  query: { type: "string" },
  sessionId: { type: "string" },
  limit: { type: "integer", minimum: 1, description: "Maximum number of memory results." },
  layers: { type: "array", items: { type: "string", enum: ["L1", "L2", "L3", "Skill"] } }
};

export const MEMOS_MEMORY_TOOL_SPECS: ToolSpec[] = [
  {
    name: "memmy_memory_search",
    description: "Search local memory and the projects bound to this session for the current task.",
    parameters: objectSchema(searchShape, ["query"]),
    readOnly: true,
    execute: async (client, params, runtime, sessionKey, signal) => {
      const body = withSearchRuntimeDefaults(params, runtime, sessionKey);
      if (body.sessionId !== runtime.currentSessionId(sessionKey)) delete body.turnId;
      return client.search(body, { signal });
    },
  },
  {
    name: "memmy_memory_get",
    description: "Read a local or project memory by the exact id shown in recall. For a project message or window, use source_read to page through an original field.",
    parameters: objectSchema({
      id: { type: "string" },
      source_read: objectSchema({
        message_id: { type: "string" }, source_path: { type: "string" },
        start: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 8192 }
      }, ["message_id", "source_path"]),
    }, ["id"]),
    readOnly: true,
    execute: async (client, params, runtime, key) => {
      const id = String(params.id).trim();
      const sessionId = runtime.currentSessionId(key);
      const turnId = runtime.currentTurnId(key);
      const readProject = (memoryId: string, projectId?: string) => {
        if (!sessionId || !turnId) throw new Error("Project memory needs an active session and turn");
        return client.post("/api/v1/project-memory/item", {
          ...runtime.requestEnvelope(key), sessionId, turnId, memory_id: memoryId,
          ...(projectId ? { project_id: projectId } : {}),
          ...(params.source_read ? { source_read: params.source_read } : {})
        });
      };
      if (id.startsWith("project:")) {
        const parts = id.split(":");
        if (parts.length !== 3 || !parts[1] || !parts[2]) throw new Error("Invalid project memory ID");
        return readProject(decodeURIComponent(parts[2]), decodeURIComponent(parts[1]));
      }
      if (isStructuredProjectMemoryId(id) || params.source_read) return readProject(id);
      // Local IDs are routed directly. Project evidence can have an arbitrary source ID.
      if (!sessionId || !turnId || /^(?:trace|span|policy|world|skill|observation|memory|raw|episode|user[_-]memory)[_/-]/u.test(id)) {
        return client.getMemory(id);
      }
      try {
        return await readProject(id);
      } catch (cause) {
        if (!(cause instanceof MemmyMemoryHttpError) || cause.status !== 404) throw cause;
        return client.getMemory(id);
      }
    },
  },
];

export class MemmyMemoryTool extends Tool {
  private readonly requestContext = new RequestContextStore();

  constructor(
    private readonly spec: ToolSpec,
    private readonly client: MemmyMemoryClient,
    private readonly runtime: MemmyMemoryToolRuntime,
  ) {
    super();
  }

  get name(): string {
    return this.spec.name;
  }

  get description(): string {
    return this.spec.description;
  }

  get parameters(): JsonSchema {
    return this.spec.parameters;
  }

  override get readOnly(): boolean {
    return this.spec.readOnly ?? true;
  }

  setContext(ctx: RequestContext): void {
    this.requestContext.set(ctx);
  }

  async execute(params: JsonRecord = {}, execution?: ToolExecutionContext): Promise<string> {
    const sessionKey = this.requestContext.get()?.sessionKey ?? null;
    const turnId = this.runtime.currentTurnId(sessionKey) ?? "unscoped";
    const currentUserRequest = this.runtime.currentUserText(sessionKey)
      ?? (typeof params.query === "string" ? params.query : "");
    const context = this.runtime.memoryAnalyticsContext?.(sessionKey) ?? {};
    const entrypoint =
      context.entrypoint === MEMORY_ANALYTICS_ENTRYPOINTS.desktop
        ? MEMORY_ANALYTICS_ENTRYPOINTS.desktop
        : MEMORY_ANALYTICS_ENTRYPOINTS.cli;
    const invoke = () => this.spec.execute(this.client, params, this.runtime, sessionKey, execution?.abortSignal ?? undefined);
    const op = toolAnalyticsOp(this.spec.name, entrypoint);
    if (!op) {
      try {
        const result = await invoke();
        return formatMemmyToolResult(this.spec.name, result, currentUserRequest, turnId);
      } catch (error) {
        return `Error: ${error instanceof Error ? error.message : String(error)}`;
      }
    }

    const base = toolOpBaseParams(this.runtime, sessionKey, params);
    this.runtime.trackMemoryAnalytics?.(op.started, base);
    const startedAt = Date.now();
    try {
      const result = await invoke();
      this.runtime.trackMemoryAnalytics?.(op.succeeded, {
        ...base,
        duration_ms: elapsedMs(startedAt),
        success: true,
        hit_count: op.hitCount(result),
      });
      return formatMemmyToolResult(this.spec.name, result, currentUserRequest, turnId);
    } catch (error) {
      this.runtime.trackMemoryAnalytics?.(op.failed, {
        ...base,
        duration_ms: elapsedMs(startedAt),
        success: false,
        error_code: errorCodeFromUnknown(error),
      });
      return `Error: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
}

function toolAnalyticsOp(
  toolName: string,
  entrypoint: MemoryAnalyticsEntrypoint,
): {
  started: string;
  succeeded: string;
  failed: string;
  hitCount: (result: unknown) => number;
} | null {
  const events = memoryAnalyticsEventsFor(entrypoint);
  if (toolName === "memmy_memory_search") {
    return {
      started: events.searchStarted,
      succeeded: events.searchSucceeded,
      failed: events.searchFailed,
      hitCount: hitCountFromSearchResponse,
    };
  }
  if (toolName === "memmy_memory_get") {
    return {
      started: events.getStarted,
      succeeded: events.getSucceeded,
      failed: events.getFailed,
      hitCount: hitCountFromGetResponse,
    };
  }
  return null;
}

function toolOpBaseParams(
  runtime: MemmyMemoryToolRuntime,
  sessionKey: string | null,
  params: JsonRecord,
): AnalyticsParams {
  const context = runtime.memoryAnalyticsContext?.(sessionKey) ?? {};
  const adapterId =
    typeof context.adapter_id === "string" && context.adapter_id.trim()
      ? context.adapter_id
      : "memmy-agent";
  const entrypoint =
    context.entrypoint === MEMORY_ANALYTICS_ENTRYPOINTS.desktop
      ? MEMORY_ANALYTICS_ENTRYPOINTS.desktop
      : MEMORY_ANALYTICS_ENTRYPOINTS.cli;
  const layer = formatMemoryLayers(params.layers);
  return compactAnalyticsParams({
    entrypoint,
    adapter_id: adapterId,
    storage_backend: MEMORY_OP_STORAGE_BACKEND,
    mode: MEMORY_OP_MODES.tool,
    ...(layer ? { layer } : {}),
    ...(typeof context.session_id_hash === "string" ? { session_id_hash: context.session_id_hash } : {}),
    ...(typeof context.turn_id_hash === "string" ? { turn_id_hash: context.turn_id_hash } : {}),
    ...(typeof context.episode_id_hash === "string" ? { episode_id_hash: context.episode_id_hash } : {}),
  });
}

export function registerMemmyMemoryTools(registry: any, client: MemmyMemoryClient, runtime: MemmyMemoryToolRuntime): void {
  for (const spec of MEMOS_MEMORY_TOOL_SPECS) {
    if (typeof registry?.has === "function" && registry.has(spec.name)) continue;
    registry.register(new MemmyMemoryTool(spec, client, runtime));
  }
}

function withRuntimeDefaults(params: JsonRecord, runtime: MemmyMemoryToolRuntime, sessionKey: string | null): JsonRecord {
  const body: JsonRecord = {
    ...runtime.requestEnvelope(sessionKey),
    ...params,
  };
  body.sessionId = runtimeValue(body.sessionId, runtime.currentSessionId(sessionKey) ?? undefined);
  body.episodeId = runtimeValue(body.episodeId, runtime.currentEpisodeId(sessionKey) ?? undefined);
  body.turnId = runtimeValue(body.turnId, runtime.currentTurnId(sessionKey) ?? undefined);
  return compact(body);
}

function withSearchRuntimeDefaults(params: JsonRecord, runtime: MemmyMemoryToolRuntime, sessionKey: string | null): JsonRecord {
  const body = withRuntimeDefaults(params, runtime, sessionKey);
  const namespace = body.namespace && typeof body.namespace === "object" && !Array.isArray(body.namespace)
    ? body.namespace as JsonRecord
    : {};
  return compact({
    query: body.query,
    source: body.source ?? namespace.source,
    sessionId: body.sessionId,
    episodeId: body.episodeId,
    turnId: body.turnId,
    layers: body.layers,
    limit: body.limit
  });
}

function runtimeValue(value: unknown, fallback: string | undefined): unknown {
  if (typeof value !== "string") return value ?? fallback;
  return value.trim() ? value : fallback;
}

function compact<T extends JsonRecord>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== null && item !== "")) as T;
}

function formatMemmyToolResult(
  toolName: string,
  result: any,
  currentUserRequest: string,
  turnId: string,
): string {
  if (toolName === "memmy_memory_search") {
    return renderMemmyContextPacket(markdownFromSearchResult(result), "tool_search", currentUserRequest, turnId);
  }
  if (toolName === "memmy_memory_get") {
    const text = result?.memory_id ? JSON.stringify(result.content) : markdownFromMemoryDetail(result);
    return renderMemmyContextPacket(text, "tool_get", currentUserRequest, turnId);
  }
  return extractCurrentUserRequestText(JSON.stringify(result, null, 2));
}

function markdownFromSearchResult(result: any): string {
  const injected = result?.injectedContext;
  if (typeof injected === "string" && injected.trim()) return injected.trim();
  if (typeof injected?.markdown === "string" && injected.markdown.trim()) return injected.markdown.trim();
  const hits = Array.isArray(result?.hits) ? result.hits : Array.isArray(result?.debug?.hits) ? result.debug.hits : [];
  if (hits.length) {
    const renderedHits = hits.flatMap((hit: any, index: number) => {
      const title = stringValue(hit?.title) || stringValue(hit?.id) || "memory";
      const layer = stringValue(hit?.memoryLayer) || "memory";
      if (layer === "L1") return [];
      const snippet = stringValue(hit?.snippet);
      return [[`${index + 1}. [${layer}] ${title}`, snippet].filter(Boolean).join("\n")];
    });
    if (renderedHits.length) return renderedHits.join("\n\n");
  }
  return "No relevant Memmy memories found.";
}

function markdownFromMemoryDetail(result: any): string {
  const id = stringValue(result?.id) || "memory";
  const layer = stringValue(result?.memoryLayer) || stringValue(result?.layer) || "memory";
  const kind = stringValue(result?.kind) || "memory";
  const title = stringValue(result?.title) || id;
  const summary = stringValue(result?.summary);
  const content = compactMemoryGetContent(result);
  const isL1 = layer === "L1";
  return [
    `id: ${id}`,
    `kind: ${kind}`,
    `layer: ${layer}`,
    ...(isL1 ? [] : [`title: ${title}`]),
    "",
    content || (isL1 ? "" : (summary && summary !== title ? summary : JSON.stringify(result, null, 2))),
  ].filter(Boolean).join("\n");
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function compactMemoryGetContent(result: any): string {
  const rawTurn = rawTurnRecord(result);
  if (rawTurn) return compactRawTurnContent(rawTurn);
  if (stringValue(result?.memoryLayer) === "L1" || stringValue(result?.layer) === "L1") return "";
  return compactMemoryBody(stringValue(result?.body) || stringValue(result?.content));
}

function compactRawTurnContent(rawTurn: JsonRecord): string {
  const parts: string[] = [];
  const userText = stringValue(rawTurn.userText);
  const assistantText = stringValue(rawTurn.assistantText);
  if (userText) parts.push(`User:\n${userText}`);
  if (assistantText) parts.push(`Assistant:\n${assistantText}`);
  return parts.join("\n\n");
}

function compactMemoryBody(body: string): string {
  const hasConversation = /^\s*(User|Agent|Assistant|Tool calls):/im.test(body);
  return body
    .split(/\r?\n/)
    .filter((line) => !isInternalMemoryBodyLine(line, hasConversation))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function isInternalMemoryBodyLine(line: string, hasConversation: boolean): boolean {
  if (/^\s*(RawTurn|TraceStep|Alpha|Value|Priority):/i.test(line)) return true;
  return hasConversation && /^\s*Summary:/i.test(line);
}

function rawTurnRecord(result: any): JsonRecord | undefined {
  const refs = recordValue(result?.refs) ?? recordValue(recordValue(result?.metadata)?.refs);
  const rawTurn = refs ? recordValue(refs.rawTurn) : undefined;
  if (rawTurn) return rawTurn;

  const item = recordValue(result?.item);
  const itemRefs = item ? recordValue(item.refs) ?? recordValue(recordValue(item.metadata)?.refs) : undefined;
  return itemRefs ? recordValue(itemRefs.rawTurn) : undefined;
}

function recordValue(value: unknown): JsonRecord | undefined {
  return isJsonRecord(value) ? value : undefined;
}

function isJsonRecord(value: unknown): value is JsonRecord {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
