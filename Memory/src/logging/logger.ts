export type MemoryLogLevel = "error" | "warn" | "info" | "debug";

export type MemoryLogFields = Record<string, unknown>;

export interface MemoryLogger {
  error(event: string, fields?: MemoryLogFields): void;
  warn(event: string, fields?: MemoryLogFields): void;
  info(event: string, fields?: MemoryLogFields): void;
  debug(event: string, fields?: MemoryLogFields): void;
}

const LEVEL_PRIORITY: Record<MemoryLogLevel, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3
};

const MAX_STRING_LENGTH = 4_000;
const MAX_ARRAY_ITEMS = 20;
const MAX_OBJECT_KEYS = 40;
const MAX_DEPTH = 4;
const SENSITIVE_KEYS = new Set([
  "apikey",
  "authorization",
  "token",
  "accesstoken",
  "refreshtoken",
  "password",
  "secret",
  "prompt",
  "messages",
  "content",
  "input",
  "output",
  "body",
  "request",
  "response",
  "requestbody",
  "responsebody",
  "rawinput",
  "rawoutput"
]);

/**
 * Creates a structured JSON-lines logger for the Memory process.
 * Packaged desktop builds capture stdout/stderr into memory.log.
 */
export function createMemoryLogger(component: string): MemoryLogger {
  return {
    error: (event, fields) => writeMemoryLog("error", component, event, fields),
    warn: (event, fields) => writeMemoryLog("warn", component, event, fields),
    info: (event, fields) => writeMemoryLog("info", component, event, fields),
    debug: (event, fields) => writeMemoryLog("debug", component, event, fields)
  };
}

/**
 * Converts an unknown thrown value into safe structured fields.
 */
export function memoryErrorFields(error: unknown): MemoryLogFields {
  if (error instanceof Error) {
    return {
      errorType: error.name,
      errorMessage: error.message
    };
  }
  return { errorType: typeof error, errorMessage: String(error) };
}

function writeMemoryLog(
  level: MemoryLogLevel,
  component: string,
  event: string,
  fields: MemoryLogFields = {}
): void {
  if (!shouldLog(level)) return;
  try {
    const sanitized = sanitizeRecord(fields);
    const line = JSON.stringify({
      timestamp: new Date().toISOString(),
      level,
      message: formatMessage(component, event, sanitized)
    });
    const stream = level === "error" || level === "warn" ? process.stderr : process.stdout;
    stream.write(`${line}\n`);
  } catch {
    // Logging must never interrupt memory capture or worker processing.
  }
}

function shouldLog(level: MemoryLogLevel): boolean {
  const configured = configuredLogLevel();
  return configured !== "silent" && LEVEL_PRIORITY[level] <= LEVEL_PRIORITY[configured];
}

function configuredLogLevel(): MemoryLogLevel | "silent" {
  const raw = process.env.MEMMY_LOG_LEVEL?.trim().toLowerCase();
  if (raw === "error" || raw === "warn" || raw === "info" || raw === "debug") {
    return raw;
  }
  if (process.env.NODE_ENV === "test") return "silent";
  return "info";
}

function sanitizeRecord(fields: MemoryLogFields): MemoryLogFields {
  const value = sanitizeValue(fields, new WeakSet<object>(), 0);
  return isRecord(value) ? value : {};
}

function sanitizeValue(value: unknown, seen: WeakSet<object>, depth: number, key?: string): unknown {
  if (key && isSensitiveKey(key)) return "[redacted]";
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return clip(redactSecrets(value), MAX_STRING_LENGTH);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "undefined") return undefined;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return sanitizeValue(memoryErrorFields(value), seen, depth, key);
  if (typeof value !== "object") return String(value);
  if (depth >= MAX_DEPTH) return "[max-depth]";
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.slice(0, MAX_ARRAY_ITEMS).map((item) => sanitizeValue(item, seen, depth + 1));
  }
  const out: MemoryLogFields = {};
  for (const [childKey, childValue] of Object.entries(value).slice(0, MAX_OBJECT_KEYS)) {
    const sanitized = sanitizeValue(childValue, seen, depth + 1, childKey);
    if (sanitized !== undefined) out[childKey] = sanitized;
  }
  return out;
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEYS.has(key.toLowerCase().replace(/[^a-z0-9]/g, ""));
}

function redactSecrets(value: string): string {
  return value
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
    .replace(/([?&](?:key|api_key|access_token)=)[^&\s]+/gi, "$1[redacted]");
}

function formatMessage(component: string, event: string, fields: MemoryLogFields): string {
  const tag = moduleTag(component, fields);
  const message = messageForEvent(component, event, fields);
  return clip(redactSecrets(`[${tag}] ${message}`), MAX_STRING_LENGTH);
}

function moduleTag(component: string, fields: MemoryLogFields): string {
  const operation = textField(fields, "operation");
  if (operation) return safeTag(operation);
  const stage = textField(fields, "stage");
  if (stage) return safeTag(jobTypeTag(stage));
  const jobType = textField(fields, "jobType");
  if (jobType) return safeTag(jobTypeTag(jobType));
  return safeTag(component);
}

function messageForEvent(component: string, event: string, fields: MemoryLogFields): string {
  switch (event) {
    case "request.started":
      return component === "embedding"
        ? `Embedding request started${details(fields, ["provider", "model", "role", "batchSize"])}`
        : `Model request started${details(fields, ["provider", "model", "maxTokens", "timeoutMs"])}`;
    case "request.succeeded":
      if (component === "http") {
        return `HTTP request succeeded${details(fields, ["method", "path", "status", "durationMs", "requestId"])}`;
      }
      if (component === "embedding") {
        return `Embedding request succeeded${details(fields, ["provider", "model", "role", "batchSize", "durationMs"])}`;
      }
      return `Model request succeeded${details(fields, ["provider", "model", "maxTokens", "finishReason", "outputChars", "durationMs"])}`;
    case "request.retry_scheduled":
      return `Model HTTP request failed; retrying in ${valueOr(fields.delayMs, "?")}ms${details(fields, ["provider", "model", "attempt", "maxAttempts", "errorMessage"])}`;
    case "request.rejected":
      if (component === "http") {
        return `HTTP request rejected${details(fields, ["method", "path", "status", "errorCode", "errorMessage", "requestId"])}`;
      }
      return `Model request rejected${details(fields, ["provider", "model", "errorMessage"])}`;
    case "request.failed":
      if (component === "http") {
        return `HTTP request failed${details(fields, ["method", "path", "status", "durationMs", "errorMessage", "requestId"])}`;
      }
      if (component === "embedding") {
        return `Embedding request failed${details(fields, ["provider", "model", "role", "batchSize", "durationMs", "errorMessage"])}`;
      }
      if (component === "model-http") {
        return `Model HTTP request failed after the final attempt${details(fields, ["provider", "model", "attempt", "maxAttempts", "errorMessage"])}`;
      }
      return `Model request failed${details(fields, ["provider", "model", "maxTokens", "durationMs", "errorMessage"])}`;
    case "json.truncated_retry":
      return `Model output was truncated; retrying with maxTokens increased from ${valueOr(fields.previousMaxTokens, "?")} to ${valueOr(fields.nextMaxTokens, "?")}`;
    case "json.malformed_retry":
      return `Model output was not valid JSON; retrying with maxTokens=${valueOr(fields.maxTokens, "?")}${details(fields, ["attempt", "retriesRemaining", "errorMessage"])}`;
    case "json.recovered":
      return `Model JSON parsing recovered on attempt ${valueOr(fields.attempt, "?")}, maxTokens=${valueOr(fields.maxTokens, "?")}`;
    case "json.failed":
      return `Model JSON parsing failed${details(fields, ["attempt", "maxTokens", "finishReason", "errorMessage"])}`;
    case "job.started":
      return `Job started${details(fields, ["jobId", "queueLane", "enqueueSeq", "attempt", "maxAttempts", "sessionId", "episodeId", "targetMemoryId"])}`;
    case "job.succeeded":
      return `Job succeeded${details(fields, ["jobId", "queueLane", "enqueueSeq", "attempt", "maxAttempts", "targetMemoryId"])}`;
    case "job.failed":
      return `Job failed${details(fields, ["jobId", "queueLane", "enqueueSeq", "attempt", "maxAttempts", "terminal", "targetMemoryId", "errorMessage"])}`;
    case "embedding_retry.succeeded":
      return `Embedding retry succeeded${details(fields, ["retryId", "queueLane", "enqueueSeq", "targetMemoryId", "vectorField", "attempt", "maxAttempts"])}`;
    case "embedding_retry.retry_scheduled":
      return `Embedding generation failed; retry scheduled${details(fields, ["retryId", "queueLane", "enqueueSeq", "targetMemoryId", "vectorField", "attempt", "maxAttempts", "nextAttemptAt", "errorMessage"])}`;
    case "embedding_retry.failed":
      return `Embedding retry failed after the final attempt${details(fields, ["retryId", "queueLane", "enqueueSeq", "targetMemoryId", "vectorField", "attempt", "maxAttempts", "errorMessage"])}`;
    case "drain.completed":
      return `Worker drain completed${details(fields, ["algorithm", "laneWeights", "leased", "succeeded", "failed", "embeddingRetriesLeased", "embeddingRetriesSucceeded", "embeddingRetriesFailed"])}`;
    case "drain.failed":
      return `Worker drain failed${details(fields, ["errorMessage"])}`;
    case "startup.reconciliation_failed":
      return `Worker startup reconciliation failed${details(fields, ["errorMessage"])}`;
    case "generation.skipped":
      return `Generation skipped${details(fields, ["reason", "jobId", "policyId", "sourceMemoryId", "evidenceCount", "counterExampleCount", "policyCount", "verdict"])}`;
    case "gate.skipped":
      return `Evolution gate not satisfied${details(fields, ["reason", "jobId", "policyId", "sourceMemoryId", "evidenceCount", "distinctEpisodeCount", "requiredEpisodes", "policyCount", "filteredPolicyCount", "minPolicies", "minPolicyGain", "minPolicySupport", "clusterMinSimilarity"])}`;
    case "fallback.used":
      return `Fallback used${details(fields, ["fallback", "pipeline", "reason", "candidateCount", "selectedCount", "feedbackId", "sourceMemoryId", "errorMessage"])}`;
    case "summary.fallback_started":
      return `Summary model failed; switching to the evolution model${details(fields, ["sourceMemoryId", "episodeId", "primaryModel", "fallbackModel", "errorMessage"])}`;
    case "summary.fallback_succeeded":
      return `Evolution model completed the summary fallback${details(fields, ["sourceMemoryId", "episodeId", "primaryModel", "fallbackModel"])}`;
    case "summary.fallback_failed":
      return `Both summary and evolution models failed${details(fields, ["sourceMemoryId", "episodeId", "primaryModel", "fallbackModel", "primaryErrorMessage", "fallbackErrorMessage"])}`;
    case "batch_window.failed":
      return `Reflection batch window failed${details(fields, ["episodeId", "windowStart", "windowEnd", "attempt", "maxAttempts", "errorMessage"])}`;
    case "initialized":
      return `Memory service initialized${configDetails(fields)}`;
    case "config.reloaded":
      return `Configuration reloaded${details(fields, ["changed", "requiresRestart", "restartFailedProcessing"])}${configDetails(fields)}`;
    case "service.starting":
      return `Memory service starting${details(fields, ["host", "port", "mode", "storageBackend", "sqlitePath", "configPath"])}`;
    case "service.startup_stage":
      return `Memory service startup stage${details(fields, ["phase", "elapsedMs"])}`;
    case "service.listening":
      return `Memory service listening${details(fields, ["url", "mode", "storageBackend"])}`;
    case "storage.startup_stage":
      return `Memory storage startup stage${details(fields, ["phase", "elapsedMs", "currentSchemaVersion", "targetSchemaVersion"])}`;
    case "service.fatal":
      return `Memory service encountered a fatal error${details(fields, ["errorMessage"])}`;
    case "config.endpoint_write_failed":
      return `Failed to write the current service endpoint${details(fields, ["configPath", "endpoint", "errorMessage"])}`;
    default:
      return `${event}${details(fields, Object.keys(fields).filter((key) => key !== "operation" && key !== "stage" && key !== "jobType"))}`;
  }
}

function configDetails(fields: MemoryLogFields): string {
  const parts = [
    pair("summaryRouting", fields.summaryRouting),
    pair("evolutionRouting", fields.evolutionRouting),
    pair("embeddingMode", fields.embeddingMode),
    pair("memoryAddEnabled", fields.memoryAddEnabled),
    pair("memorySearchEnabled", fields.memorySearchEnabled),
    compactObject("summaryModel", fields.summaryModel),
    compactObject("evolutionModel", fields.evolutionModel),
    compactObject("embeddingModel", fields.embeddingModel),
    compactObject("evolutionGates", fields.evolutionGates)
  ].filter((value): value is string => Boolean(value));
  return parts.length > 0 ? `, ${parts.join(", ")}` : "";
}

function details(fields: MemoryLogFields, keys: string[]): string {
  const parts = keys
    .map((key) => pair(key, fields[key]))
    .filter((value): value is string => Boolean(value));
  return parts.length > 0 ? `, ${parts.join(", ")}` : "";
}

function pair(key: string, value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return `${key}=${compactValue(value)}`;
}

function compactObject(name: string, value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const pairs = Object.entries(value)
    .map(([key, child]) => pair(key, child))
    .filter((item): item is string => Boolean(item));
  return pairs.length > 0 ? `${name}(${pairs.join(",")})` : undefined;
}

function compactValue(value: unknown): string {
  if (Array.isArray(value)) return value.map(compactValue).join("|");
  if (isRecord(value)) {
    return Object.entries(value)
      .map(([key, child]) => `${key}:${compactValue(child)}`)
      .join("|");
  }
  return String(value).replace(/\s+/g, " ").trim();
}

function valueOr(value: unknown, fallback: string): string {
  return value === undefined || value === null || value === "" ? fallback : compactValue(value);
}

function textField(fields: MemoryLogFields, key: string): string | undefined {
  const value = fields[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function safeTag(value: string): string {
  return value.replace(/[\[\]\r\n]/g, "-").trim() || "memory";
}

function jobTypeTag(value: string): string {
  const tags: Record<string, string> = {
    skill_crystallization: "skill.crystallize",
    l3_abstraction: "l3.abstraction",
    l3_world_model_update: "l3.world_model.update",
    project_environment_profile: "project.environment.profile",
    l2_induction: "l2.induction",
    trace_summary: "memory.summary",
    import_summary: "memory.import_summary",
    episode_idle_close: "episode.close",
    field_display: "field.display",
    skill_display: "skill.display",
    skill_guide_upgrade: "skill.guide_upgrade",
    skill_trial_resolve: "skill.trial_resolve",
    decision_repair: "decision.repair",
    l2_association: "l2.association",
    work_memory_idle_flush: "work.memory.idle_flush"
  };
  return tags[value] ?? value.replace(/_/g, ".");
}

function clip(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength)}...[truncated]`;
}

function isRecord(value: unknown): value is MemoryLogFields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
