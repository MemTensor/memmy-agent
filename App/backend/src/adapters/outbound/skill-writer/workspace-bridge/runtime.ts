import {
  buildSourceTurnRequest,
  deepseekHarnessSessionDirectory,
  discoverDeepseekHarnessSessions,
  encodeDeepseekHarnessSegment,
  findLatestDeepseekHarnessSessionFile,
  loadDeepseekHarnessEvents,
  readCursorSourceTurn,
  readDeepseekHarnessSourceTurn,
  readOpenclawSourceTurn,
  readOpencodeSourceTurn,
  type CursorVscdbSource,
  type OpenclawTranscriptSource,
  createOpencodeDatabaseSource,
  type SourceTurn
} from "@memmy/agent-source-core";
export {
  antigravityConversationId, antigravityUserText, findAntigravityTranscript, readAntigravityHookTurn,
  readClaudeCodeSourceTurn, readCodexSourceTurn
} from "@memmy/agent-source-core";
import { createHash, randomUUID } from "node:crypto";
import {
  resolveCursorDataPaths,
  resolveDeepseekHarnessSessionsDirectory,
  resolveOpenclawStateDirectory,
  resolveOpencodeDatabasePath
} from "../../agent-paths.js";
import { join } from "node:path";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, parse, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import YAML from "yaml";
import { z } from "zod";

/** OpenCode V1 tools are plain definitions containing real Zod schemas. Bundle them
 * locally so installing Memmy never depends on the host's SDK package resolution. */
export const opencodeTool = Object.assign(<T>(definition: T): T => definition, { schema: z });
export function opencodeToolJsonSchema(args: Record<string, z.ZodType>): Record<string, unknown> {
  return z.toJSONSchema(z.object(args));
}
import {
  normalizeWorkspaceUri,
  renderL3WorldModelContext,
  type L3WorldModelRequestEnvelope,
} from "@memmy/local-api-contracts";

const DEFAULT_ENDPOINT = "http://127.0.0.1:18960";

export interface RuntimeConfig {
  configUrl?: string;
  endpoint: string;
  token: string;
  userId: string;
  workspaceHostId: string;
}

export interface RuntimeSession {
  protocol: "legacy" | "v2";
  sessionId: string;
  projectId: string | null;
  sessionKey: string;
  source: string;
  adapterId: string;
  profileId: string;
  workspaceRoot: string | null;
  config: RuntimeConfig;
}

export interface OpenRuntimeSessionInput {
  configUrl: URL;
  source: string;
  sessionKey: string;
  workspaceRoot?: string | null;
  transition: "allow_legacy_rollover" | "resume_only";
  pinnedOwner?: boolean;
  adapterId?: string;
  profileId?: string;
}

interface RuntimeRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface LoadedRuntimeSession extends RuntimeSession {
  additionalContext: string;
  renderedContext: string;
  memoryVersion: number | null;
}

export async function readRuntimeConfig(configUrl: URL, pinnedOwner = false, signal?: AbortSignal): Promise<RuntimeConfig> {
  const snapshot = objectValue(await readJson(configUrl, signal));
  signal?.throwIfAborted();
  const configPath = text(snapshot.memmy_config_path) || resolve(homedir(), ".memmy", "config.yaml");
  const config = await readFile(configPath, { encoding: "utf8", signal }).catch(() => "{}");
  signal?.throwIfAborted();
  const yaml = objectValue(YAML.parse(config));
  const memory = objectValue(yaml.memmyMemory);
  const storage = objectValue(memory.storage);
  const legacyStorage = objectValue(yaml.storage);
  void pinnedOwner; // Ownership is device-wide, including pinned runtime snapshots.
  return {
    configUrl: configUrl.href,
    endpoint: text(storage.endpoint) || text(memory.endpoint) || text(legacyStorage.endpoint) || text(snapshot.endpoint) || DEFAULT_ENDPOINT,
    token: text(storage.token) || text(memory.token) || text(legacyStorage.token) || text(snapshot.token),
    userId: "__memmy_device_memory__",
    workspaceHostId: text(snapshot.workspaceHostId),
  };
}

export async function openRuntimeSession(
  input: OpenRuntimeSessionInput,
  options: RuntimeRequestOptions = {},
): Promise<RuntimeSession | null> {
  const { signal } = options;
  signal?.throwIfAborted();
  const config = await readRuntimeConfig(input.configUrl, input.pinnedOwner === true, signal);
  const client = new RuntimeHttpClient(config, options);
  const health = await client.get("/api/v1/health").catch(() => null);
  signal?.throwIfAborted();
  if (!health && input.pinnedOwner === true) return null;
  const features = objectValue(objectValue(health).features);
  const supportsV2 = numberArray(features.l3WorldModelProtocolVersions).includes(2);
  const adapterId = input.adapterId || `memmy-${input.source}-adapter`;
  const profileId = input.profileId || "default";
  if (!supportsV2) return openLegacyRuntimeSession(client, config, input, adapterId, profileId);

  const resolvedWorkspaceRoot = input.workspaceRoot ? await canonicalWorkspaceRoot(input.workspaceRoot) : null;
  signal?.throwIfAborted();
  const workspaceRoot = resolvedWorkspaceRoot && config.workspaceHostId ? resolvedWorkspaceRoot : null;
  const envelope = runtimeEnvelope(input.source, input.sessionKey, config.userId, null, adapterId, profileId);
  const workspaceUri = workspaceRoot ? normalizeWorkspaceUri(pathToFileURL(workspaceRoot).href) : null;
  let opened: Record<string, any>;
  try {
    opened = objectValue(await client.post("/api/v1/sessions/open", compact({
      ...envelope,
      l3WorldModelProtocolVersion: 2,
      l3WorldModelTransition: input.transition,
      workspaceUri: workspaceUri || undefined,
      workspaceHostId: workspaceUri ? config.workspaceHostId : undefined,
    })));
  } catch (error) {
    if (input.transition !== "resume_only" || !isV2ResumeConflict(error)) throw error;
    return openLegacyRuntimeSession(client, config, input, adapterId, profileId);
  }
  const sessionId = text(opened.sessionId);
  if (!sessionId) return null;
  return {
    protocol: "v2",
    sessionId,
    projectId: text(opened.projectId) || null,
    sessionKey: input.sessionKey,
    source: input.source,
    adapterId,
    profileId,
    workspaceRoot,
    config,
  };
}

async function openLegacyRuntimeSession(
  client: RuntimeHttpClient,
  config: RuntimeConfig,
  input: OpenRuntimeSessionInput,
  adapterId: string,
  profileId: string,
): Promise<RuntimeSession> {
  const externalSessionId = input.sessionKey;
  const opened = objectValue(await client.post("/api/v1/sessions/open", {
    sessionId: externalSessionId,
    source: input.source,
    profileId: profileId !== "default" ? profileId : undefined,
    workspacePath: input.workspaceRoot || undefined,
  }));
  return {
    protocol: "legacy",
    sessionId: text(opened.sessionId) || externalSessionId,
    projectId: null,
    sessionKey: input.sessionKey,
    source: input.source,
    adapterId,
    profileId,
    workspaceRoot: null,
    config,
  };
}

export async function loadRuntimeL3(
  session: RuntimeSession,
  options: RuntimeRequestOptions = {},
): Promise<LoadedRuntimeSession> {
  options.signal?.throwIfAborted();
  if (session.protocol !== "v2") return { ...session, additionalContext: "", renderedContext: "", memoryVersion: null };
  const client = new RuntimeHttpClient(session.config, options);
  const envelope = runtimeEnvelope(session.source, session.sessionKey, session.config.userId, session.projectId, session.adapterId, session.profileId);
  const result = objectValue(await client.get(
    `/api/v1/l3-world-model/sessions/${encodeURIComponent(session.sessionId)}/context`,
    envelopeGetTransport(envelope),
  ));
  const renderedContext = text(result.renderedContext);
  return {
    ...session,
    additionalContext: renderedContext ? renderL3WorldModelContext(renderedContext) : "",
    renderedContext,
    memoryVersion: typeof result.memoryVersion === "number" ? result.memoryVersion : null,
  };
}

export async function notifyRuntimeBoundary(
  session: RuntimeSession,
  trigger: "token_compaction" | "token_compaction_attempt",
): Promise<boolean> {
  if (session.protocol !== "v2") return false;
  const client = new RuntimeHttpClient(session.config);
  const envelope = runtimeEnvelope(session.source, session.sessionKey, session.config.userId, session.projectId, session.adapterId, session.profileId);
  const head = objectValue(await client.get(
    `/api/v1/sessions/${encodeURIComponent(session.sessionId)}/l3-world-model-trace-head`,
    envelopeGetTransport(envelope),
  ));
  const throughL1MemoryId = text(head.throughL1MemoryId);
  if (!throughL1MemoryId) return false;
  await client.post(`/api/v1/sessions/${encodeURIComponent(session.sessionId)}/l3-world-model-boundary`, {
    ...envelope,
    trigger,
    throughL1MemoryId,
  });
  return true;
}

export async function closeRuntimeSession(session: RuntimeSession): Promise<void> {
  const client = new RuntimeHttpClient(session.config);
  const body = session.protocol === "v2"
    ? runtimeEnvelope(session.source, session.sessionKey, session.config.userId, session.projectId, session.adapterId, session.profileId)
    : { source: session.source };
  await client.post(`/api/v1/sessions/${encodeURIComponent(session.sessionId)}/close`, body);
}

export async function startRuntimeTurn(
  session: RuntimeSession,
  turnId: string,
  query: string,
  options: RuntimeRequestOptions = {},
): Promise<Record<string, unknown>> {
  const client = new RuntimeHttpClient(session.config, options);
  const body = session.protocol === "v2"
    ? { ...runtimeEnvelope(session.source, session.sessionKey, session.config.userId, session.projectId, session.adapterId, session.profileId), sessionId: session.sessionId, turnId, query }
    : { source: session.source, adapterId: session.adapterId, requestId: `${session.source}-start:${turnId}`, sessionId: session.sessionId, turnId, query };
  return objectValue(await client.post("/api/v1/turns/start", body));
}

export async function completeRuntimeTurn(
  session: RuntimeSession,
  input: {
    turnId: string;
    episodeId?: string;
    query: string;
    answer: string;
    status: "succeeded" | "failed";
    sourceMemoryIds?: string[];
    reasoningSummary?: string;
    toolCalls?: unknown[];
    toolResults?: unknown[];
  },
): Promise<void> {
  const client = new RuntimeHttpClient(session.config);
  const body = session.protocol === "v2"
    ? {
        ...runtimeEnvelope(session.source, session.sessionKey, session.config.userId, session.projectId, session.adapterId, session.profileId),
        sessionId: session.sessionId,
        episodeId: input.episodeId,
        query: input.query,
        answer: input.answer,
        status: input.status,
        sourceMemoryIds: input.sourceMemoryIds,
        reasoningSummary: input.reasoningSummary,
        toolCalls: input.toolCalls,
        toolResults: input.toolResults,
      }
    : {
        source: session.source,
        adapterId: session.adapterId,
        requestId: `${session.source}-complete:${input.turnId}:${hashText([input.status, input.query, input.answer].join("\u0000"))}`,
        sessionId: session.sessionId,
        ...input,
      };
  await client.post(`/api/v1/turns/${encodeURIComponent(input.turnId)}/complete`, compact(body));
}

/** Submit a completed native turn without opening a new runtime Session before deduplication. */
export async function completeSourceTurn(input: {
  configUrl: URL;
  turn: SourceTurn;
  sessionId?: string;
  sourceMemoryIds?: string[];
  profileId?: string;
  adapterId?: string;
}): Promise<Record<string, unknown>> {
  const config = await readRuntimeConfig(input.configUrl, true);
  const client = new RuntimeHttpClient(config);
  const profileId = input.turn.profileId || input.profileId || "default";
  return objectValue(await client.post("/api/v1/source-turns/complete", compact({
    ...buildSourceTurnRequest(input.turn, "hook", profileId),
    namespace: {
      source: input.turn.source,
      profileId,
      userId: config.userId,
      sessionKey: input.turn.conversationId,
    },
    sessionId: input.sessionId,
    sourceMemoryIds: input.sourceMemoryIds,
    adapterId: input.adapterId || `memmy-${input.turn.source}-hook`,
  })));
}

type NodeSqliteDatabase = Pick<import("node:sqlite").DatabaseSync, "prepare" | "close">;

let nodeSqlite: Promise<typeof import("node:sqlite")> | undefined;

function loadNodeSqlite(): Promise<typeof import("node:sqlite")> {
  if (!nodeSqlite) {
    silenceSqliteExperimentalWarning();
    nodeSqlite = import("node:sqlite");
  }
  return nodeSqlite;
}

function silenceSqliteExperimentalWarning(): void {
  const emitWarning = process.emitWarning;
  process.emitWarning = ((warning, ...args) => {
    const message = typeof warning === "string" ? warning : warning.message;
    const warningType = typeof warning === "string"
      ? (typeof args[0] === "string" ? args[0] : undefined)
      : warning.name;
    if (warningType === "ExperimentalWarning" && message.includes("SQLite is an experimental feature")) return;
    return Reflect.apply(emitWarning, process, [warning, ...args]);
  }) as typeof process.emitWarning;
}

async function openReadOnlySqlite(path: string): Promise<NodeSqliteDatabase> {
  // Official V1 embeds Bun, which does not implement node:sqlite. Choose the
  // host driver before opening; never retry an open error with a writable DB.
  if ("Bun" in globalThis) {
    const moduleName = "bun:sqlite";
    const { Database } = await import(moduleName);
    return new Database(path, { readonly: true, create: false, strict: true });
  }
  const { DatabaseSync } = await loadNodeSqlite();
  return new DatabaseSync(path, { readOnly: true });
}

/** Resolve only host-provided identities. V1 exposes the selected agent on
 * output.message; V2 agent.list puts its configured effective default first. */
export function resolveOpencodeAgent(selected: unknown, messageAgent?: unknown, agents?: unknown): string {
  const explicit = text(selected) || text(messageAgent);
  if (explicit) return explicit;
  const list = Array.isArray(agents) ? agents : objectValue(agents).data;
  if (Array.isArray(list)) {
    const candidate = list.map(objectValue).find(agent => agent.mode !== "subagent" && !agent.hidden);
    const id = text(candidate?.id) || text(candidate?.name);
    if (id) return id;
  }
  throw new Error("OpenCode effective agent unavailable");
}

/** Durable success identity also covers a compaction event delivered before its
 * projection, missed during restart, or repeated by the host. Failed rows are ignored. */
export async function readOpencodeCompactionBoundary(conversationId: string): Promise<string> {
  const db = await openReadOnlySqlite(resolveOpencodeDatabasePath());
  try {
    const v2 = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_v2'").get();
    const rows = db.prepare(v2
      ? "SELECT id, data FROM session_message WHERE session_id = ? AND type = 'compaction' ORDER BY seq DESC"
      : "SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC").all(conversationId);
    for (const value of rows) {
      const row = objectValue(value);
      const data = objectValue(JSON.parse(String(row.data)));
      if (v2 ? data.status === "completed" : data.summary === true && objectValue(data.time).completed && !data.error) return text(row.id);
    }
    return "";
  } finally { db.close(); }
}

/**
 * Reads the turn Cursor just finished out of its own global `state.vscdb`, using the same
 * parser the offline scan uses. The hook only receives `generation_id`, which is the user
 * bubble's `requestId`; the durable turn id is that bubble's `bubbleId`.
 */
export async function readCursorHookSourceTurn(input: {
  conversationId: string;
  requestId?: string;
  turnId?: string;
  globalStateDbPath?: string;
}): Promise<{ turn: SourceTurn | null; reason?: string }> {
  const path = input.globalStateDbPath || resolveCursorDataPaths().globalStateDbPath;
  let db: NodeSqliteDatabase;
  try {
    db = await openReadOnlySqlite(path);
  } catch {
    return { turn: null, reason: "source_store_unavailable" };
  }
  try {
    const diskValue = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?");
    const diskChunks = db.prepare("SELECT value FROM cursorDiskKV WHERE key >= ? AND key < ? ORDER BY key");
    const parse = (key: string): unknown => {
      const row = diskValue.get(key) as { value?: unknown } | undefined;
      if (typeof row?.value !== "string") return undefined;
      try {
        return JSON.parse(row.value);
      } catch {
        return undefined;
      }
    };
    /** Chunked rows of one key prefix, in order: Cursor 3.x splits a chat's header list this way. */
    const parseChunks = (prefix: string): readonly unknown[] | undefined => {
      const chunks = diskChunks.all(prefix, `${prefix.slice(0, -1)};`) as Array<{ value?: unknown }>;
      const values: unknown[] = [];
      for (const chunk of chunks) {
        if (typeof chunk.value !== "string") continue;
        try {
          const parsed: unknown = JSON.parse(chunk.value);
          if (Array.isArray(parsed)) values.push(...parsed);
        } catch {
          // A chunk this version cannot read is skipped; the rest still order the chat.
        }
      }
      return values.length > 0 ? values : undefined;
    };
    const source: CursorVscdbSource = {
      mainComposerIds: () => [input.conversationId],
      composerData: (composerId) => parse(`composerData:${composerId}`),
      // Newer Cursor versions keep the header list in its own rows and leave `composerData` empty.
      conversationHeaders: (composerId) => parseChunks(`composerConvHeaders:${composerId}:`),
      conversationHeaderChunk: (composerId, index) => parse(`composerConvHeaders:${composerId}:${String(index).padStart(6, "0")}`),
      bubble: (composerId, bubbleId) => parse(`bubbleId:${composerId}:${bubbleId}`)
    };
    return await readCursorSourceTurn(source, input);
  } finally {
    db.close();
  }
}

/**
 * Reads the run OpenClaw just finished out of its own agent database, using the same
 * parser the offline scan uses. The plugin only knows `runId` and the window id; the
 * conversation identity is the window's session key.
 */
export async function readOpenclawHookSourceTurn(input: {
  runId: string;
  sessionId?: string;
  sessionKey?: string;
  agentId?: string;
  databasePath?: string;
}): Promise<{ turn: SourceTurn | null; reason?: string }> {
  const path = input.databasePath
    || join(resolveOpenclawStateDirectory(), "agents", input.agentId || "main", "agent", "openclaw-agent.sqlite");
  let db: NodeSqliteDatabase;
  try {
    db = await openReadOnlySqlite(path);
  } catch {
    return { turn: null, reason: "source_store_unavailable" };
  }
  try {
    const windows = db.prepare(
      "SELECT session_id AS sessionId, session_key AS sessionKey FROM session_windows WHERE session_key IS NOT NULL"
    );
    const events = db.prepare("SELECT seq, event_json AS eventJson FROM transcript_events WHERE session_id = ? ORDER BY seq ASC");
    const source: OpenclawTranscriptSource = {
      windows: () => windows.all() as unknown as Array<{ sessionId: string; sessionKey: string }>,
      events: (sessionId) => (events.all(sessionId) as unknown as Array<{ seq: number; eventJson: string }>).map((row) => {
        let event: unknown;
        try {
          event = JSON.parse(row.eventJson);
        } catch {
          event = undefined;
        }
        return { seq: Number(row.seq), event };
      })
    };
    return await readOpenclawSourceTurn(source, input);
  } finally {
    db.close();
  }
}

/**
 * Reads the turn OpenCode just finished out of its own database, using the same parser the
 * offline scan uses. The durable turn id is the user message id, which the plugin already
 * holds and the scan reads from the same column.
 */
export async function readOpencodeHookSourceTurn(input: {
  conversationId: string;
  turnId: string;
  databasePath?: string;
}): Promise<{ turn: SourceTurn | null; reason?: string }> {
  const path = input.databasePath || resolveOpencodeDatabasePath();
  let db: NodeSqliteDatabase;
  try {
    db = await openReadOnlySqlite(path);
  } catch {
    return { turn: null, reason: "source_store_unavailable" };
  }
  try {
    const source = createOpencodeDatabaseSource(db, input.conversationId);
    if (!source) return { turn: null, reason: "source_store_unavailable" };
    return await readOpencodeSourceTurn(source, input);
  } finally {
    db.close();
  }
}

/**
 * Reads the turn DeepSeek Harness just finished out of its session log, using the same
 * parser the offline scan uses. `turn/end` only knows `session.id` and `data.turn`; the
 * durable turn id is `{sessionId}:{turn}`. Flush first — the log is not written at turn/end.
 */
export async function readDeepseekHookSourceTurn(input: {
  conversationId: string;
  turn?: number;
  turnId?: string;
  cwd?: string;
  sessionsRoot?: string;
  sessionFilePath?: string;
}): Promise<{ turn: SourceTurn | null; reason?: string }> {
  const filePath = input.sessionFilePath || await resolveDeepseekHarnessSessionFile(input);
  if (!filePath) return { turn: null, reason: "source_store_unavailable" };
  try {
    return await readDeepseekHarnessSourceTurn(await loadDeepseekHarnessEvents(filePath), {
      conversationId: input.conversationId,
      turn: input.turn,
      turnId: input.turnId
    });
  } catch {
    return { turn: null, reason: "source_store_unavailable" };
  }
}

async function resolveDeepseekHarnessSessionFile(input: {
  conversationId: string;
  cwd?: string;
  sessionsRoot?: string;
}): Promise<string | undefined> {
  const root = input.sessionsRoot || resolveDeepseekHarnessSessionsDirectory();
  if (input.cwd) {
    const latest = await findLatestDeepseekHarnessSessionFile(
      deepseekHarnessSessionDirectory(root, input.cwd, input.conversationId)
    );
    if (latest) return latest;
  }
  const encoded = encodeDeepseekHarnessSegment(input.conversationId);
  const discovered = await discoverDeepseekHarnessSessions({ root, order: "recent_first" });
  return discovered.find((file) => file.sessionFilePath.includes(`${encoded}`))?.sessionFilePath;
}

export function createRuntimeDeadline(timeoutMs: number, parentSignal?: AbortSignal) {
  if (parentSignal?.aborted) {
    return { signal: parentSignal, dispose() {} };
  }
  const controller = new AbortController();
  const abortFromParent = () => controller.abort(parentSignal?.reason);
  parentSignal?.addEventListener("abort", abortFromParent, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new DOMException("The operation timed out", "TimeoutError"));
  }, timeoutMs);
  timer.unref();
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", abortFromParent);
    },
  };
}

class RuntimeHttpClient {
  constructor(private readonly config: RuntimeConfig, private readonly options: RuntimeRequestOptions = {}) {}

  async get(path: string, transport: { query?: Record<string, string>; headers?: Record<string, string> } = {}): Promise<unknown> {
    const url = new URL(path, `${this.config.endpoint.replace(/\/+$/u, "")}/`);
    for (const [key, value] of Object.entries(transport.query ?? {})) url.searchParams.set(key, value);
    return this.request(url, { method: "GET", headers: transport.headers });
  }

  async post(path: string, body: unknown): Promise<unknown> {
    const url = new URL(path, `${this.config.endpoint.replace(/\/+$/u, "")}/`);
    return this.request(url, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    });
  }

  private async request(url: URL, init: RequestInit): Promise<unknown> {
    const headers = new Headers(init.headers);
    headers.set("accept", "application/json");
    const { signal: callerSignal, timeoutMs = 45_000 } = this.options;
    const deadline = createRuntimeDeadline(timeoutMs, callerSignal);
    let response: Response;
    let textValue: string;
    try {
      deadline.signal.throwIfAborted();
      // Refresh connection credentials while preserving the pinned session identity.
      const current = this.config.configUrl
        ? await readRuntimeConfig(new URL(this.config.configUrl), false, deadline.signal)
        : this.config;
      if (current.endpoint.replace(/\/+$/u, "") !== this.config.endpoint.replace(/\/+$/u, "")) {
        throw new Error("Memory endpoint changed; reopen the session before sending credentials");
      }
      if (current.token) headers.set("authorization", "Bearer " + current.token);
      response = await fetch(url, { ...init, headers, signal: deadline.signal });
      textValue = await response.text();
    } catch (error) {
      callerSignal?.throwIfAborted();
      throw new Error(`Memmy request to ${url} failed: ${formatErrorWithCause(error)}`, { cause: error });
    } finally {
      deadline.dispose();
    }
    const parsed = textValue.trim() ? JSON.parse(textValue) : null;
    if (!response.ok) {
      const body = objectValue(parsed);
      const nested = objectValue(body.error);
      throw new RuntimeHttpError(
        response.status,
        text(body.code) || text(nested.code),
        text(body.message) || text(nested.message) || `Memory request failed: ${response.status}`,
      );
    }
    return parsed;
  }
}

function formatErrorWithCause(error: unknown): string {
  const messages: string[] = [];
  let current: unknown = error;
  for (let depth = 0; current && depth < 4; depth += 1) {
    const message = current instanceof Error ? current.message : String(current);
    const code = typeof current === "object" && "code" in current && typeof current.code === "string"
      ? current.code
      : "";
    const detail = [code, message].filter(Boolean).join(" ");
    if (detail && !messages.includes(detail)) messages.push(detail);
    current = typeof current === "object" && "cause" in current ? current.cause : null;
  }
  return messages.join("; ") || "unknown network error";
}

class RuntimeHttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "RuntimeHttpError";
  }
}

function isV2ResumeConflict(error: unknown): boolean {
  return error instanceof RuntimeHttpError && error.status === 409 &&
    (error.code === "l3_world_model_v2_session_not_open" || error.message === "l3_world_model_v2_session_not_open");
}

function runtimeEnvelope(
  source: string,
  sessionKey: string,
  userId: string,
  projectId: string | null,
  adapterId: string,
  profileId: string,
): L3WorldModelRequestEnvelope {
  return {
    requestId: randomUUID(),
    adapterId,
    source,
    namespace: compact({ source, profileId, userId, sessionKey, projectId: projectId || undefined }),
  } as L3WorldModelRequestEnvelope;
}

function envelopeGetTransport(
  envelope: L3WorldModelRequestEnvelope,
): { query: Record<string, string>; headers: Record<string, string> } {
  const query = { adapterId: envelope.adapterId, source: envelope.namespace.source };
  const headers: Record<string, string> = { "x-request-id": envelope.requestId };
  const pairs = [
    ["x-memmy-user-id", envelope.namespace.userId],
    ["x-memmy-project-id", envelope.namespace.projectId],
    ["x-memmy-profile-id", envelope.namespace.profileId],
    ["x-memmy-session-key", envelope.namespace.sessionKey],
  ];
  for (const [key, value] of pairs) if (value) headers[key!] = value;
  return { query, headers };
}

async function canonicalWorkspaceRoot(value: string): Promise<string | null> {
  if (!value || !isAbsolute(value)) return null;
  const canonical = await realpath(value).catch(() => "");
  if (!canonical) return null;
  const details = await stat(canonical).catch(() => null);
  if (!details?.isDirectory() || canonical === parse(canonical).root || canonical === await realpath(homedir())) return null;
  const observed = await lstat(canonical).catch(() => null);
  return observed?.isDirectory() && !observed.isSymbolicLink() ? canonical : null;
}

function compact<T extends Record<string, any>>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined && item !== null && item !== ""),
  ) as T;
}

function objectValue(value: unknown): Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, any> : {};
}

function numberArray(value: unknown): number[] {
  return Array.isArray(value) ? value.filter((item): item is number => typeof item === "number") : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function hashText(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

async function readJson(url: URL, signal?: AbortSignal): Promise<unknown> {
  const content = await readFile(url, { encoding: "utf8", signal }).catch(() => "{}");
  try {
    return JSON.parse(content);
  } catch {
    return {};
  }
}
