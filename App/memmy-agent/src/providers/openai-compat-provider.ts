import { iterSse } from "./openai-responses/parsing.js";
import { buildBudgetedModelRequest, ModelRequestTooLargeError } from "./model-request-budget.js";
import { SitModelAttempt } from "./sit-model-attempt.js";
import { chatExceptions, protocolScope, protocolPreferenceKey, rejectsProtocol, responsesState } from "./protocol-preference.js";
import { billingScope } from "./billing-turn.js";
import { requestTiming } from "../utils/request-timing.js";
import crypto from "crypto";
import OpenAI from "openai";
import {
  type AccountImageTextFallbackArgs,
  createProviderAbortError,
  isProviderAbortError,
  LLMProvider,
  LLMResponse,
  providerAbortOptions,
  ToolCallRequest,
} from "./base.js";
import {
  consumeSdkStream,
  convertMessages,
  convertTools,
  parseResponseOutput,
} from "./openai-responses/index.js";
import { customModelUsesMaxCompletionTokens } from "./custom-provider.js";
import { memmyAccountNoneThinkingStyle } from "./memmy-account.js";
import { getModelInputModalities } from "./model-input-capabilities.js";
import { OPENROUTER_ATTRIBUTION_HEADERS } from "./openrouter-attribution.js";
import {
  classifyQuotaExhaustion,
  type ProviderErrorFacts,
} from "./provider-error-classifier.js";
import { memmyAccountApiBase } from "./registry.js";
import { normalizeToolArgumentsString, parseToolArguments } from "./tool-json.js";
import { stripThink } from "../utils/helpers.js";

const ALLOWED_MSG_KEYS = new Set([
  "role",
  "content",
  "tool_calls",
  "tool_call_id",
  "name",
  "reasoning_content",
  "extra_content",
  "memmy_protocol_state",
]);
const STANDARD_TC_KEYS = new Set(["id", "call_id", "type", "index", "function", "name", "arguments"]);
const STANDARD_FN_KEYS = new Set(["name", "arguments"]);
const KIMI_THINKING_MODELS = new Set(["kimi-k2.5", "kimi-k2.6", "k2.6-code-preview"]);
const MIMO_THINKING_MODELS = new Set(["mimo-v2.5-pro", "mimo-v2.5", "mimo-v2-pro", "mimo-v2-omni"]);
const MODEL_THINKING_STYLES = new Map<string, string>([
  ...[...KIMI_THINKING_MODELS].map((model) => [model, "thinking_type"] as [string, string]),
  ...[...MIMO_THINKING_MODELS].map((model) => [model, "thinking_type"] as [string, string]),
]);
const THINKING_STYLE_MAP: Record<string, (on: boolean) => Record<string, any>> = {
  thinking_type: (on) => ({ thinking: { type: on ? "enabled" : "disabled" } }),
  enable_thinking: (on) => ({ enable_thinking: on }),
  reasoning_split: (on) => ({ reasoning_split: on }),
  thinking_adaptive: (on) => ({ thinking: { type: on ? "adaptive" : "disabled" } }),
};
const GATEWAY_REASONING_STYLE_MAP: Record<string, (effort: string) => Record<string, any>> = {
  reasoning_effort: (effort) => ({ reasoning: { effort } }),
};
const OPENAI_COMPAT_REQUEST_TIMEOUT_S = 300.0;
// These Chat parameters have no equivalent Responses semantics.
const CHAT_ONLY_PARAMETERS = [
  "stop", "frequency_penalty", "presence_penalty", "logprobs", "top_logprobs", "logit_bias",
  "seed", "modalities", "audio", "prediction", "functions", "function_call",
];


export function floatEnv(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (raw == null || !raw.trim()) return defaultValue;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : defaultValue;
}

export function openaiCompatTimeoutS(): number {
  return floatEnv("MEMMY_AGENT_OPENAI_COMPAT_TIMEOUT_S", OPENAI_COMPAT_REQUEST_TIMEOUT_S);
}

type ProtocolAttempt = { accepted: boolean; completed: boolean; partialContent?: string };

type ChatArgs = Parameters<LLMProvider["chat"]>[0] & {
  onContentDelta?: (delta: string) => Promise<void> | void;
  onThinkingDelta?: (delta: string) => Promise<void> | void;
  onToolCallDelta?: (delta: Record<string, any>) => Promise<void> | void;
};

type OpenAICompatApiType = "auto" | "chatCompletions" | "responses";

function normalizeApiType(value: any): OpenAICompatApiType {
  const apiType = value ?? "auto";
  if (apiType === "auto" || apiType === "chatCompletions" || apiType === "responses")
    return apiType;
  return "auto";
}

function visibleAssistantToolCallContent(content: unknown): string | null {
  if (typeof content !== "string") return null;
  return stripThink(content) || null;
}

export class OpenAICompatProvider extends LLMProvider {
  // Only transport retries share this args object; a user continuation gets a new call.
  private readonly creditRetries = new WeakMap<object, { callId: string; resumeToken: string; seen: number; partial?: string }>();

  private readCreditFrame(args: ChatArgs, value: any, seen: number): void {
    if (specName(this.spec) !== "memmy_account") return;
    if (typeof value?.callId === "string" && typeof value?.resumeToken === "string") {
      const previous = this.creditRetries.get(args);
      this.creditRetries.set(args, { callId: value.callId, resumeToken: value.resumeToken, seen,
        partial: previous && previous.callId === value.callId ? previous.partial : undefined });
    }
  }

  private creditRetryError(args: ChatArgs, error: LLMResponse): LLMResponse {
    if (specName(this.spec) !== "memmy_account") return error;
    const retry = this.creditRetries.get(args);
    if (error.errorCode === "credit_balance_reserved") {
      // Admission was denied before a paid call; wait for an explicit user continuation.
      error.errorShouldRetry = false;
      if (!/CREDIT_BALANCE_RESERVED/i.test(error.content ?? "")) {
        error.content = `Error calling LLM: CREDIT_BALANCE_RESERVED: ${error.content ?? ""}`;
      }
    } else if (error.errorCode === "credit_call_in_progress" && retry) {
      error.errorShouldRetry = true; error.errorRetryAfterS = null;
    } else if (!retry) {
      // The provider may have accepted a lost request; never silently issue a second paid call.
      error.errorShouldRetry = false;
    }
    error.partialContent ??= retry?.partial;
    return error;
  }

  private static settlement(value: any): LLMResponse["creditSettlement"] {
    return typeof value?.userId === "string" && typeof value?.callId === "string"
      && Number.isSafeInteger(value?.accountVersion)
      ? { userId: value.userId, callId: value.callId, accountVersion: value.accountVersion } : undefined;
  }

  model: string | null = null;
  defaultModel: string;
  spec: any = null;
  client: any = null;
  extraHeaders: Record<string, string>;
  extraBody: Record<string, any>;
  apiType: OpenAICompatApiType = "auto";
  effectiveBase: string | null = null;
  defaultHeaders: Record<string, string>;
  apiKeyForClient: string | null;
  private readonly explicitNoAuth: boolean;
  private readonly independent: boolean;
  isLocal: boolean;

  constructor(
    apiKeyOrInit:
      | string
      | {
          apiKey?: string | null;
          apiBase?: string | null;
          defaultModel?: string | null;
          spec?: any;
          extraHeaders?: Record<string, string> | null;
          extraBody?: Record<string, any> | null;
          apiType?: OpenAICompatApiType;
          inheritProviderDefaults?: boolean;
        }
      | null = null,
    apiBase: string | null = null,
    defaultModel: string | null = null,
    spec: any = null,
  ) {
    if (apiKeyOrInit && typeof apiKeyOrInit === "object") {
      super(apiKeyOrInit.apiKey ?? null, apiKeyOrInit.apiBase ?? null);
      this.model = apiKeyOrInit.defaultModel ?? null;
      this.spec = apiKeyOrInit.spec ?? null;
      this.extraHeaders = apiKeyOrInit.extraHeaders ?? {};
      this.extraBody = apiKeyOrInit.extraBody ?? {};
      this.apiType = normalizeApiType(apiKeyOrInit.apiType);
      this.independent = apiKeyOrInit.inheritProviderDefaults === false;
      this.explicitNoAuth = this.independent && !this.apiKey;
    } else {
      super(apiKeyOrInit, apiBase);
      this.model = defaultModel;
      this.spec = spec;
      this.extraHeaders = {};
      this.extraBody = {};
      this.explicitNoAuth = false;
      this.independent = false;
    }

    this.defaultModel = this.model ?? "gpt-4o";
    if (this.apiKey && this.spec?.envKey && !this.independent) this.setupEnv(this.apiKey, this.apiBase);

    const effectiveBase = this.apiBase || resolveDefaultApiBase(this.spec);
    this.effectiveBase = effectiveBase;
    this.defaultHeaders = { "x-session-affinity": sessionAffinity() };
    Object.assign(this.defaultHeaders, this.spec?.resolveHeaders?.());
    if (usesOpenRouterAttribution(this.spec, effectiveBase)) {
      Object.assign(this.defaultHeaders, OPENROUTER_ATTRIBUTION_HEADERS);
    }
    Object.assign(this.defaultHeaders, this.extraHeaders);
    this.apiKeyForClient = this.explicitNoAuth ? null :
      this.apiKey ??
      (specName(this.spec) === "openai" ? process.env.OPENAI_API_KEY : null) ??
      "no-key";
    this.isLocal = isLocalEndpoint(this.spec, effectiveBase);
  }

  private setupEnv(apiKey: string, apiBase: string | null): void {
    const spec = this.spec;
    const envKey = spec?.envKey;
    if (!envKey) return;
    if (spec?.isGateway) process.env[envKey] = apiKey;
    else process.env[envKey] ??= apiKey;
    const effectiveBase = apiBase || spec.defaultApiBase || "";
    for (const [name, raw] of spec.envExtras ?? []) {
      process.env[name] ??= String(raw)
        .replaceAll("{apiKey}", apiKey)
        .replaceAll("{apiBase}", effectiveBase);
    }
  }

  buildClient(): void {
    const timeoutS = openaiCompatTimeoutS();
    const fetchOptions = this.isLocal ? ({ keepalive: false } as any) : undefined;
    const defaultHeaders = this.explicitNoAuth
      ? { authorization: null, "api-key": null, ...this.defaultHeaders }
      : this.defaultHeaders;
    this.client = new OpenAI({
      // The SDK requires a non-empty constructor credential. Keep its existing
      // initialization placeholder internal; the public null headers below and
      // cleared SDK key ensure it is never sent for an independent no-auth URL.
      apiKey: this.apiKeyForClient ?? "no-key",
      ...(this.independent ? { adminAPIKey: null, organization: null, project: null } : {}),
      baseURL: this.effectiveBase ?? undefined,
      defaultHeaders,
      maxRetries: 0,
      timeout: timeoutS * 1000,
      fetchOptions,
    });
    if (this.explicitNoAuth) this.client.apiKey = null;
    this.client.defaultHeaders = defaultHeaders;
  }

  static extractProviderErrorFacts(
    payload: any,
    provider: string | null,
    httpStatus: number | null,
  ): ProviderErrorFacts {
    let data = OpenAICompatProvider.maybeMapping(payload);
    if (!data && typeof payload === "string" && payload.trim()) {
      try {
        data = OpenAICompatProvider.maybeMapping(JSON.parse(payload));
      } catch {
        data = null;
      }
    }
    const error = OpenAICompatProvider.maybeMapping(data?.error) ?? {};
    const metadata = OpenAICompatProvider.maybeMapping(error.metadata) ?? {};
    const baseResp =
      OpenAICompatProvider.maybeMapping(data?.base_resp) ??
      OpenAICompatProvider.maybeMapping(error.base_resp) ??
      {};
    const canonicalMemmyCode = provider?.trim().toLowerCase() === "memmy_account"
      ? error.memmy_code ?? data?.memmy_code
      : null;
    return {
      provider,
      httpStatus,
      errorType: LLMProvider.normalizeErrorToken(error.type ?? data?.type),
      errorCode: LLMProvider.normalizeErrorToken(canonicalMemmyCode ?? error.code ?? data?.code),
      metadataErrorType: LLMProvider.normalizeErrorToken(metadata.error_type),
      baseRespStatusCode: LLMProvider.normalizeErrorToken(baseResp.status_code),
    };
  }

  static errorMetadataFromPayload(
    payload: any,
    spec: any,
    httpStatus: number | null,
  ): Pick<LLMResponse, "errorType" | "errorCode" | "errorCategory"> {
    const facts = this.extractProviderErrorFacts(payload, specName(spec), httpStatus);
    return {
      errorType: facts.errorType,
      errorCode: facts.errorCode,
      errorCategory: classifyQuotaExhaustion(facts),
    };
  }

  static extractErrorMetadata(error: any, spec: any = null): Record<string, any> {
    const response = error?.response;
    const headers = response?.headers ?? null;
    let payload = error?.body ?? error?.doc ?? response?.text ?? error?.error ?? null;
    if (payload == null && response && typeof response.json === "function") {
      try {
        const maybePayload = response.json();
        if (maybePayload && typeof maybePayload !== "object") payload = maybePayload;
        else if (maybePayload && typeof maybePayload.then !== "function") payload = maybePayload;
      } catch {
        payload = null;
      }
    }
    const status =
      error?.statusCode ?? error?.status ?? response?.statusCode ?? response?.status ?? null;
    const httpStatus = status == null || !Number.isFinite(Number(status)) ? null : Number(status);
    const errorMetadata = this.errorMetadataFromPayload(payload, spec, httpStatus);
    const shouldRetryHeader = headerValue(headers, "x-should-retry");
    const shouldRetry =
      shouldRetryHeader == null ? null : String(shouldRetryHeader).trim().toLowerCase() === "true";
    const errorName = String(
      [
        error?.name,
        error?.constructor?.name,
        error?.message,
        error?.cause?.name,
        error?.cause?.constructor?.name,
        error?.cause?.message,
      ]
        .filter(Boolean)
        .join(" "),
    ).toLowerCase();
    const errorKind =
      errorName.includes("timeout") || errorName.includes("abort")
        ? "timeout"
        : errorName.includes("connection")
          ? "connection"
          : null;
    return {
      errorStatusCode: status == null ? null : Number(status),
      errorKind,
      ...errorMetadata,
      errorRetryAfterS: LLMProvider.extractRetryAfterFromHeaders(headers),
      errorShouldRetry: shouldRetry,
    };
  }

  static handleError(error: any, spec: any = null, apiBase: string | null = null): LLMResponse {
    const response = error?.response;
    const headers = error?.headers ?? response?.headers ?? {};
    const body = error?.body ?? error?.doc ?? response?.text ?? error?.message ?? "";
    const shouldRetryHeader = headerValue(headers, "x-should-retry");
    const shouldRetry =
      shouldRetryHeader == null ? null : String(shouldRetryHeader).trim().toLowerCase() === "true";
    const status =
      error?.statusCode ??
      error?.status ??
      response?.statusCode ??
      response?.status ??
      (String(body).match(/\b([45]\d\d)\b/)
        ? Number(String(body).match(/\b([45]\d\d)\b/)![1])
        : null);
    const errorName = String(
      [
        error?.name,
        error?.constructor?.name,
        error?.message,
        error?.cause?.name,
        error?.cause?.constructor?.name,
        error?.cause?.message,
      ]
        .filter(Boolean)
        .join(" "),
    ).toLowerCase();
    const kind =
      errorName.includes("timeout") || errorName.includes("abort")
        ? "timeout"
        : errorName.includes("connection")
          ? "connection"
          : null;

    const bodyText = typeof body === "string" ? body : JSON.stringify(body);
    let content = bodyText.trim()
      ? `Error: ${bodyText.trim()}`
      : `Error calling LLM: ${error}`;
    const effectiveBase = apiBase ?? error?.apiBase ?? error?.api_base ?? null;
    if (
      isLocalEndpoint(spec, effectiveBase) &&
      /502|connection|refused/i.test(`${bodyText} ${error}`)
    ) {
      content +=
        `\nHint: this is a local model endpoint. Check that the local server is reachable at ${effectiveBase ?? spec?.defaultApiBase}, ` +
        "and if you are using a proxy/tunnel, make sure it can reach your local Ollama/vLLM service instead of routing localhost through the remote host.";
    }
    const retryAfter =
      this.extractRetryAfterFromHeaders(headers) ?? this.extractRetryAfter(content);

    const metadata = this.extractErrorMetadata(error, spec);
    return new LLMResponse({
      content,
      finishReason: "error",
      retryAfter,
      ...metadata,
      errorStatusCode: status == null ? null : Number(status),
      errorKind: kind,
      errorRetryAfterS: retryAfter,
      errorShouldRetry: shouldRetry,
    });
  }

  static applyCacheControl(
    messages: Record<string, any>[],
    tools: Record<string, any>[] | null = null,
  ): [Record<string, any>[], Record<string, any>[] | null] {
    const cacheMarker = { type: "ephemeral" };
    const markedMessages = messages.map((message) => ({ ...message }));
    const markMessage = (message: Record<string, any>): Record<string, any> => {
      const content = message.content;
      if (typeof content === "string") {
        return {
          ...message,
          content: [{ type: "text", text: content, cache_control: cacheMarker }],
        };
      }
      if (Array.isArray(content) && content.length) {
        const next = content.map((item) => (item && typeof item === "object" ? { ...item } : item));
        const last = next.length - 1;
        next[last] = { ...next[last], cache_control: cacheMarker };
        return { ...message, content: next };
      }
      return message;
    };
    if (markedMessages[0]?.role === "system") markedMessages[0] = markMessage(markedMessages[0]);
    if (markedMessages.length >= 3)
      markedMessages[markedMessages.length - 2] = markMessage(
        markedMessages[markedMessages.length - 2],
      );

    const markedTools = tools ? tools.map((tool) => ({ ...tool })) : null;
    if (markedTools) {
      for (const idx of this.toolCacheMarkerIndices(markedTools)) {
        markedTools[idx] = { ...markedTools[idx], cache_control: cacheMarker };
      }
    }
    return [markedMessages, markedTools];
  }

  static normalizeToolCallId(toolCallId: any): any {
    if (typeof toolCallId !== "string") return toolCallId;
    if (/^[a-zA-Z0-9]{9}$/.test(toolCallId)) return toolCallId;
    return crypto.createHash("sha1").update(toolCallId).digest("hex").slice(0, 9);
  }

  shouldNormalizeToolCallIds(): boolean {
    return specName(this.spec) === "mistral";
  }

  static normalizeToolCallArguments(argumentsValue: any): string {
    return normalizeToolArgumentsString(argumentsValue);
  }

  static coerceContentToString(content: any): string | null {
    if (content == null || typeof content === "string") return content ?? null;
    const text = this.extractTextContent(content);
    if (text) return text;
    try {
      return JSON.stringify(content) || "(empty)";
    } catch {
      return String(content) || "(empty)";
    }
  }

  static stringifyContentPart(part: any): string {
    if (part == null) return "";
    if (typeof part === "string") return part;
    if (typeof part !== "object") return String(part);
    if (typeof part.text === "string") return part.text;
    try {
      return JSON.stringify(part);
    } catch {
      return String(part);
    }
  }

  static stripContentPartMeta(part: any): any {
    if (!part || typeof part !== "object" || Array.isArray(part)) return part;
    if (!("meta" in part)) return part;
    const { meta, ...rest } = part;
    void meta;
    return rest;
  }

  static normalizeToolContentForChat(message: Record<string, any>): Record<string, any> | null {
    if (message.role !== "tool" || !Array.isArray(message.content)) return null;
    const textParts: string[] = [];
    const imageParts: Record<string, any>[] = [];

    for (const item of message.content) {
      if (item && typeof item === "object" && item.type === "image_url") {
        imageParts.push(OpenAICompatProvider.stripContentPartMeta(item));
        continue;
      }
      const text = OpenAICompatProvider.stringifyContentPart(item).trim();
      if (text) textParts.push(text);
    }

    if (imageParts.length) {
      textParts.push(
        `[${imageParts.length} image attachment(s) provided in the following user message.]`,
      );
    }
    message.content = textParts.join("\n") || "(empty)";

    if (!imageParts.length) return null;
    const toolName = String(message.name ?? message.tool_call_id ?? "tool");
    return {
      role: "user",
      content: [
        ...imageParts,
        {
          type: "text",
          text: `Image content returned by ${toolName}. Use it to answer the previous request.`,
        },
      ],
    };
  }

  static prependContentParts(content: any, parts: Record<string, any>[]): any[] {
    if (Array.isArray(content)) return [...parts, ...content];
    if (typeof content === "string") {
      const text = content.trim();
      return text ? [...parts, { type: "text", text }] : [...parts];
    }
    if (content == null) return [...parts];
    return [...parts, content];
  }

  sanitizeMessages(
    messages: Record<string, any>[],
    model = this.getDefaultModel(),
  ): Record<string, any>[] {
    const sanitized = LLMProvider.sanitizeRequestMessages(messages, ALLOWED_MSG_KEYS);
    const idMap = new Map<string, string>();
    const pendingToolIds = new Map<string, string[]>();
    const forceStringContent = specName(this.spec) === "deepseek"
      && !getModelInputModalities(model).includes("image");
    const normalizeToolIds = this.shouldNormalizeToolCallIds();

    const mapId = (value: any): any => {
      if (typeof value !== "string") return value;
      if (!normalizeToolIds) return value;
      if (!idMap.has(value)) idMap.set(value, OpenAICompatProvider.normalizeToolCallId(value));
      return idMap.get(value);
    };
    const uniqueToolId = (value: any, used: Set<string>, idx: number): string => {
      let base = typeof value === "string" && value ? mapId(value) : shortToolId();
      if (typeof base !== "string" || !base) base = shortToolId();
      if (!used.has(base)) return base;
      const seed = typeof value === "string" && value ? value : base;
      let salt = 1;
      while (true) {
        const candidate = OpenAICompatProvider.normalizeToolCallId(`${seed}:${idx}:${salt}`);
        if (!used.has(candidate)) return candidate;
        salt += 1;
      }
    };
    const mapToolResultId = (value: any): any => {
      if (typeof value !== "string") return value;
      const queue = pendingToolIds.get(value);
      if (queue?.length) {
        const mapped = queue.shift()!;
        if (!queue.length) pendingToolIds.delete(value);
        return mapped;
      }
      return mapId(value);
    };

    const expanded: Record<string, any>[] = [];
    const pendingToolImageParts: Record<string, any>[] = [];
    const flushPendingToolImages = (targetUser: Record<string, any> | null = null) => {
      if (!pendingToolImageParts.length) return;
      const parts = pendingToolImageParts.splice(0);
      if (targetUser) {
        targetUser.content = OpenAICompatProvider.prependContentParts(targetUser.content, parts);
        return;
      }
      expanded.push({ role: "user", content: parts });
    };

    for (const clean of sanitized) {
      if (Array.isArray(clean.tool_calls)) {
        const normalized = [];
        const usedIds = new Set<string>();
        for (const [idx, raw] of clean.tool_calls.entries()) {
          if (!raw || typeof raw !== "object") {
            normalized.push(raw);
            continue;
          }
          const toolCall = { ...raw };
          const rawId = toolCall.id;
          const mappedId = uniqueToolId(rawId, usedIds, idx);
          toolCall.id = mappedId;
          usedIds.add(mappedId);
          if (typeof rawId === "string" && rawId) {
            const queue = pendingToolIds.get(rawId) ?? [];
            queue.push(mappedId);
            pendingToolIds.set(rawId, queue);
          }
          if (toolCall.function && typeof toolCall.function === "object") {
            toolCall.function = {
              ...toolCall.function,
              arguments: OpenAICompatProvider.normalizeToolCallArguments(
                toolCall.function.arguments,
              ),
            };
          }
          normalized.push(toolCall);
        }
        clean.tool_calls = normalized;
        if (clean.role === "assistant") {
          clean.content = visibleAssistantToolCallContent(clean.content);
        }
      }
      if (clean.tool_call_id) clean.tool_call_id = mapToolResultId(clean.tool_call_id);
      if (forceStringContent && !(clean.role === "assistant" && clean.tool_calls)) {
        clean.content = OpenAICompatProvider.coerceContentToString(clean.content);
      }
      if (clean.role === "tool") {
        const imageMessage = OpenAICompatProvider.normalizeToolContentForChat(clean);
        expanded.push(clean);
        if (Array.isArray(imageMessage?.content))
          pendingToolImageParts.push(...imageMessage.content);
        continue;
      }
      if (clean.role === "user") {
        flushPendingToolImages(clean);
        expanded.push(clean);
        continue;
      }
      flushPendingToolImages();
      expanded.push(clean);
    }
    flushPendingToolImages();
    return LLMProvider.enforceRoleAlternation(expanded);
  }

  static supportsTemperature(modelName: string, reasoningEffort: string | null = null): boolean {
    if (reasoningEffort && reasoningEffort.toLowerCase() !== "none") return false;
    const name = modelName.toLowerCase();
    if (isKimiImmutableTemperatureModel(name)) return false;
    return !["gpt-5", "gpt-6", "o1", "o3", "o4"].some((token) => name.includes(token));
  }

  buildKwargs(args: ChatArgs): Record<string, any> {
    const modelNameRaw = args.model ?? this.defaultModel;
    let modelName = String(modelNameRaw);
    let messages = LLMProvider.sanitizeEmptyContent(args.messages);
    let tools = args.tools ?? null;

    if (this.spec?.supportsPromptCaching && /^(anthropic\/|claude)/i.test(modelName)) {
      [messages, tools] = OpenAICompatProvider.applyCacheControl(messages, tools);
    }
    if (this.spec?.stripModelPrefix) modelName = modelName.split("/").at(-1) ?? modelName;

    const reasoningEffort = args.reasoningEffort ?? null;
    const semanticEffort =
      typeof reasoningEffort === "string"
        ? reasoningEffort.toLowerCase() === "minimum"
          ? "minimal"
          : reasoningEffort.toLowerCase()
        : null;
    let wireEffort = reasoningEffort;
    if (specName(this.spec) === "dashscope" && semanticEffort === "minimal") wireEffort = "minimum";
    const maxTokens = Math.max(1, args.maxTokens ?? this.generation.maxTokens);
    const temperature = args.temperature ?? this.generation.temperature;
    const kwargs: Record<string, any> = {
      model: modelName,
      messages: this.sanitizeMessages(messages, modelName),
    };

    if (specName(this.spec) === "memmy_account") {
      if (args.billingOperation) kwargs.billingOperation = args.billingOperation;
      // Delayed title and DAG jobs use the persisted source message, even on a later worker.
      const turn = args.billingOperation ? args.billingTurn : billingScope.getStore()?.turn;
      if (turn) kwargs.billingTurn = turn;
    }

    if (OpenAICompatProvider.supportsTemperature(modelName, reasoningEffort))
      kwargs.temperature = temperature;
    const useMaxCompletionTokens = Boolean(this.spec?.supportsMaxCompletionTokens)
      || (specName(this.spec) === "custom" && customModelUsesMaxCompletionTokens(modelName));
    if (useMaxCompletionTokens) kwargs.max_completion_tokens = maxTokens;
    else kwargs.max_tokens = maxTokens;

    for (const [pattern, overrides] of this.spec?.modelOverrides ?? []) {
      if (modelName.toLowerCase().includes(String(pattern).toLowerCase())) {
        Object.assign(kwargs, overrides);
        break;
      }
    }

    if (wireEffort && (semanticEffort !== "none" || this.apiType === "chatCompletions")) kwargs.reasoning_effort = wireEffort;
    if (reasoningEffort !== null) {
      const thinkingEnabled = semanticEffort !== "none" && semanticEffort !== "minimal";
      const styles = thinkingStylesFor(this.spec, modelName);
      const memmyStyle = memmyAccountNoneThinkingStyle(
        specName(this.spec),
        modelName,
        semanticEffort,
        this.defaultHeaders["X-Agent-Region"] ?? null,
      );
      if (memmyStyle && !styles.includes(memmyStyle)) styles.push(memmyStyle);
      for (const style of styles) {
        const extra = thinkingExtraBody(style, thinkingEnabled);
        if (extra) kwargs.extra_body = deepMerge(kwargs.extra_body ?? {}, extra);
      }
      if (semanticEffort === "none" && !styles.length && !this.spec?.gatewayReasoningStyle) {
        kwargs.reasoning_effort = wireEffort;
      }
      const gatewayStyle = this.spec?.gatewayReasoningStyle ?? "";
      if (gatewayStyle && modelThinkingStyle(modelName) && semanticEffort) {
        const extra = gatewayReasoningExtraBody(gatewayStyle, semanticEffort);
        if (extra) kwargs.extra_body = deepMerge(kwargs.extra_body ?? {}, extra);
      }
      if (KIMI_THINKING_MODELS.has(modelSlug(modelName))) delete kwargs.reasoning_effort;
    }

    if (specName(this.spec) === "minimax") {
      if (["minimax-m3.1-flash", "minimax-m4"].includes(modelSlug(modelName))) {
        // Always-thinking models map legacy off/minimal preferences to their lowest effort.
        kwargs.reasoning_effort = ["none", "minimal"].includes(semanticEffort ?? "")
          ? "low"
          : ["low", "medium", "high", "xhigh", "max"].includes(semanticEffort ?? "")
            ? semanticEffort
            : "max";
        kwargs.extra_body = { ...kwargs.extra_body, thinking: { type: "adaptive" } };
        delete kwargs.extra_body.reasoning_split;
      } else if (modelSlug(modelName) === "minimax-m3") {
        delete kwargs.reasoning_effort;
      }
    }

    if (tools?.length) {
      kwargs.tools = chatCompletionToolsForProvider(tools, specName(this.spec));
      kwargs.tool_choice = args.toolChoice ?? "auto";
    }

    const explicitThinking =
      reasoningEffort !== null &&
      semanticEffort !== "none" &&
      semanticEffort !== "minimal" &&
      Boolean(this.spec?.thinkingStyle || modelThinkingStyle(modelName));
    const implicitDeepseekThinking =
      specName(this.spec) === "deepseek" &&
      !["none", "minimal", "minimum"].includes(String(semanticEffort)) &&
      /deepseek-v4|deepseek-flash|deepseek-reasoner/i.test(modelName);
    if (explicitThinking || implicitDeepseekThinking) {
      for (const message of kwargs.messages) {
        if (message.role === "assistant" && !("reasoning_content" in message))
          message.reasoning_content = "";
      }
    }

    if (specName(this.spec) !== "memmy_account") {
      for (const message of kwargs.messages) delete message.memmy_protocol_state;
    }
    if (Object.keys(this.extraBody).length) {
      kwargs.extra_body = deepMerge(kwargs.extra_body ?? {}, this.extraBody);
    }
    return kwargs;
  }

  shouldUseResponsesApi(model: string | null = null, reasoningEffort: string | null = null): boolean {
    if (specName(this.spec) === "memmy_account") return false;
    if (this.apiType !== "auto") return this.apiType === "responses";
    if (this.isLocal) return false;
    // Copilot has its own provider contract, rather than a generic OpenAI-compatible endpoint.
    if (specName(this.spec) === "github_copilot") {
      return Boolean((reasoningEffort && reasoningEffort !== "none")
        || ["gpt-5", "o1", "o3", "o4"].some(token => String(model ?? this.defaultModel).includes(token)));
    }
    return true;
  }

  private responsesScope(args: ChatArgs): string {
    const headers = Object.fromEntries(Object.entries(this.defaultHeaders)
      .filter(([name]) => !["x-session-affinity", "x-request-id", "traceparent", "tracestate"].includes(name.toLowerCase()))
      .map(([name, value]) => [name.toLowerCase(), value]));
    return protocolScope({ version: 1, base: this.effectiveBase?.replace(/\/+$/, ""),
      model: this.normalizeModel(args.model ?? this.defaultModel), key: this.apiKeyForClient, headers });
  }

  private async negotiate(args: ChatArgs, streaming: boolean, operation: (responses: boolean, attempt: ProtocolAttempt) => Promise<LLMResponse>): Promise<LLMResponse> {
    const imageInputError = this.imageInputUnsupportedResponse(args);
    if (imageInputError) return imageInputError;
    await this.ensureClient();
    const automatic = this.apiType === "auto" && !this.isLocal
      && !["memmy_account", "github_copilot"].includes(specName(this.spec));
    const scope = this.apiType === "auto" ? this.responsesScope(args) : null;
    const pinned = scope !== null && args.messages.some(message => message.role === "assistant" && responsesState(message.memmy_protocol_state, scope));
    const key = automatic && scope ? protocolPreferenceKey(scope, { ...flattenChatExtraBody(this.buildKwargs(args)), stream: streaming }) : null;
    const chatOnlyParameters = CHAT_ONLY_PARAMETERS.some(key => this.extraBody[key] != null)
      || (this.extraBody.n != null && this.extraBody.n !== 1);
    let useResponses = pinned || (this.shouldUseResponsesApi(args.model, args.reasoningEffort)
      && !(automatic && chatOnlyParameters)
      && !(key && chatExceptions.has(key)));
    for (let index = 0; index < 2; index++) {
      const attempt: ProtocolAttempt = { accepted: false, completed: false };
      try {
        if (args.signal?.aborted) throw createProviderAbortError();
        const result = await operation(useResponses, attempt);
        if (key && !useResponses && index === 1 && attempt.completed && result.finishReason !== "error" && !args.signal?.aborted) {
          chatExceptions.remember(key);
        }
        if (result.finishReason === "error" && (attempt.accepted || index === 1)) result.errorShouldRetry = false;
        return result;
      } catch (error) {
        SitModelAttempt.current(args)?.error(error);
        if (isProviderAbortError(error)) throw error;
        if (key && !chatOnlyParameters && !pinned && !attempt.accepted && index === 0 && !args.signal?.aborted && rejectsProtocol(error, useResponses)) {
          if (!useResponses) chatExceptions.forget(key);
          useResponses = !useResponses;
          continue;
        }
        if (error instanceof ModelRequestTooLargeError) return error.response();
        const result = OpenAICompatProvider.handleError(error, this.spec, this.apiBase);
        if (error instanceof Error && error.message === "stream_idle_timeout") {
          result.content = `Error calling LLM: stream stalled for more than ${Number(process.env.MEMMY_AGENT_STREAM_IDLE_TIMEOUT_S ?? "90")} seconds`;
          result.errorKind = "timeout";
          result.errorCode = "MODEL_STREAM_IDLE_TIMEOUT";
        } else if (streaming && attempt.accepted && !result.errorStatusCode && !result.errorCode
          && (error as { body?: unknown })?.body == null) {
          result.content = "模型响应中断，本轮未完成。已返回的内容和已执行的操作已保留，请确认进度后继续。";
          result.errorCode = "MODEL_RESPONSE_INTERRUPTED";
        }
        if ((attempt.accepted || index === 1) && !this.creditRetries.has(args)) result.errorShouldRetry = false;
        result.partialContent = attempt.partialContent;
        return this.creditRetryError(args, result);
      }
    }
    throw new Error("Unreachable protocol attempt");
  }

  buildResponsesBody(args: ChatArgs): Record<string, any> {
    let modelName = String(args.model ?? this.defaultModel);
    if (this.spec?.stripModelPrefix) modelName = modelName.split("/").at(-1) ?? modelName;
    const [instructions, input] = convertMessages(args.messages, this.responsesScope(args));
    const reasoningEffort = args.reasoningEffort ?? null;
    let body: Record<string, any> = {
      model: modelName,
      instructions: instructions || null,
      input,
      max_output_tokens: Math.max(1, args.maxTokens ?? this.generation.maxTokens),
      store: false,
      stream: false,
    };
    if (OpenAICompatProvider.supportsTemperature(modelName, reasoningEffort))
      body.temperature = args.temperature ?? this.generation.temperature;
    body.include = ["reasoning.encrypted_content"];
    if (reasoningEffort) body.reasoning = { effort: reasoningEffort };
    const tools = args.tools ?? null;
    if (tools?.length) {
      body.tools = convertTools(tools);
      body.tool_choice = args.toolChoice ?? "auto";
    }
    if (Object.keys(this.extraBody).length) body = mergeResponsesExtraBody(body, this.extraBody);
    if (body.tool_choice?.type === "function" && body.tool_choice.function) {
      body.tool_choice = { type: "function", name: body.tool_choice.function.name };
    }
    return body;
  }

  static maybeMapping(value: any): Record<string, any> | null {
    if (!value) return null;
    if (typeof value === "object" && !Array.isArray(value)) {
      if (typeof value.toJSON === "function") {
        const dumped = value.toJSON();
        return dumped && typeof dumped === "object" && !Array.isArray(dumped) ? dumped : null;
      }
      if (typeof value.toObject === "function") {
        const dumped = value.toObject();
        return dumped && typeof dumped === "object" && !Array.isArray(dumped) ? dumped : null;
      }
      return value;
    }
    return null;
  }

  static extractTextContent(value: any): string | null {
    if (value == null) return null;
    if (typeof value === "string") return value;
    if (Array.isArray(value)) {
      const parts: string[] = [];
      for (const item of value) {
        const itemMap = this.maybeMapping(item);
        if (typeof itemMap?.text === "string") parts.push(itemMap.text);
        else if (typeof item === "string") parts.push(item);
      }
      return parts.join("") || null;
    }
    return String(value);
  }

  static extractUsage(response: any): Record<string, any> {
    const responseMap = this.maybeMapping(response);
    const usageObj = responseMap?.usage ?? response?.usage;
    const usageMap = this.maybeMapping(usageObj);
    if (!usageMap && !usageObj) return {};
    const result: Record<string, any> = usageMap ? { ...usageMap } : {};
    result.prompt_tokens = Number(
      getNested(usageObj, ["prompt_tokens"]) ?? result.prompt_tokens ?? 0,
    );
    result.completion_tokens = Number(
      getNested(usageObj, ["completion_tokens"]) ?? result.completion_tokens ?? 0,
    );
    result.total_tokens = Number(getNested(usageObj, ["total_tokens"]) ?? result.total_tokens ?? 0);
    for (const path of [
      ["prompt_tokens_details", "cached_tokens"],
      ["cached_tokens"],
      ["prompt_cache_hit_tokens"],
    ]) {
      const cached = Number(getNested(usageObj, path) ?? 0);
      if (cached) {
        result.cached_tokens = cached;
        break;
      }
    }
    return result;
  }

  static parseStructuredError(response: any, spec: any = null): LLMResponse | null {
    const responseMap = OpenAICompatProvider.maybeMapping(response);
    if (!responseMap) return null;
    const error = OpenAICompatProvider.maybeMapping(responseMap.error);
    const baseResp =
      OpenAICompatProvider.maybeMapping(responseMap.base_resp) ??
      OpenAICompatProvider.maybeMapping(error?.base_resp);
    const topLevelCode = responseMap.code;
    const hasTopLevelError =
      topLevelCode != null &&
      LLMProvider.normalizeErrorToken(topLevelCode) !== "0";
    const hasNestedError = Boolean(error && Object.keys(error).length);
    const hasBaseRespError =
      baseResp?.status_code != null &&
      LLMProvider.normalizeErrorToken(baseResp.status_code) !== "0";
    if (!hasNestedError && !hasTopLevelError && !hasBaseRespError) return null;

    const message = OpenAICompatProvider.extractTextContent(
      error?.message ?? responseMap.message ?? baseResp?.status_msg,
    );
    let serialized = "structured provider error";
    try {
      serialized = JSON.stringify(responseMap);
    } catch {
      // Keep the structured error terminal even if an SDK wrapper is not serializable.
    }
    return new LLMResponse({
      content: message?.trim()
        ? `Error calling LLM: ${message.trim()}`
        : `Error calling LLM: ${serialized}`,
      finishReason: "error",
      ...this.errorMetadataFromPayload(responseMap, spec, null),
    });
  }

  parseResponse(response: any): LLMResponse {
    if (typeof response === "string")
      return new LLMResponse({ content: response, finishReason: "stop" });
    const responseMap = OpenAICompatProvider.maybeMapping(response);
    const choices = responseMap?.choices ?? response?.choices ?? [];
    if (!Array.isArray(choices) || choices.length === 0) {
      const structuredError = OpenAICompatProvider.parseStructuredError(response, this.spec);
      if (structuredError) return structuredError;
      const content = OpenAICompatProvider.extractTextContent(
        responseMap?.content ?? responseMap?.output_text,
      );
      if (content != null) {
        return new LLMResponse({
          content,
          reasoningContent: OpenAICompatProvider.extractTextContent(responseMap?.reasoning_content),
          finishReason: String(responseMap?.finish_reason ?? "stop"),
          usage: OpenAICompatProvider.extractUsage(response),
        });
      }
      return new LLMResponse({
        content: "Error: API returned empty choices.",
        finishReason: "error",
      });
    }

    let content: string | null = null;
    let reasoningContent: string | null = null;
    let protocolState: Record<string, any> | null = null;
    let finishReason = "stop";
    const rawToolCalls: any[] = [];
    for (const choice of choices) {
      const choiceMap = OpenAICompatProvider.maybeMapping(choice) ?? {};
      const msg = OpenAICompatProvider.maybeMapping(choiceMap.message ?? choice?.message) ?? {};
      protocolState = responsesState(msg.memmy_protocol_state) ?? protocolState;
      if (choiceMap.finish_reason) finishReason = String(choiceMap.finish_reason);
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
        rawToolCalls.push(...msg.tool_calls);
        if (["tool_calls", "stop"].includes(String(choiceMap.finish_reason)))
          finishReason = String(choiceMap.finish_reason);
      }
      if (!content) content = OpenAICompatProvider.extractTextContent(msg.content);
      // A truncated choice carries an unfinished thought rather than an answer, so
      // promoting its reasoning would surface raw thinking as the assistant reply.
      const truncated = String(choiceMap.finish_reason ?? finishReason) === "length";
      if (!content && !truncated && msg.reasoning && this.spec?.reasoningAsContent) {
        content = OpenAICompatProvider.extractTextContent(msg.reasoning);
      }
      if (!reasoningContent)
        reasoningContent = OpenAICompatProvider.extractTextContent(
          msg.reasoning_content ?? msg.reasoning,
        );
    }

    const creditFailure = specName(this.spec) === "memmy_account"
      ? OpenAICompatProvider.parseStructuredError(response, this.spec) : null;
    if (creditFailure?.errorCode === "credit_insufficient") {
      creditFailure.partialContent = content ?? undefined;
      creditFailure.reasoningContent = reasoningContent;
      creditFailure.usage = OpenAICompatProvider.extractUsage(response);
      return creditFailure;
    }
    return new LLMResponse({
      content,
      toolCalls: parseToolCalls(rawToolCalls),
      finishReason,
      usage: OpenAICompatProvider.extractUsage(response),
      reasoningContent,
      protocolState,
    });
  }

  static parse(response: any): LLMResponse {
    return new OpenAICompatProvider().parseResponse(response);
  }

  static parseChunks(chunks: any[], spec: any = null): LLMResponse {
    const contentParts: string[] = [];
    const reasoningParts: string[] = [];
    const toolBuffers = new Map<
      number,
      {
        id: string;
        name: string;
        arguments: string;
        extraContent?: any;
        providerSpecific?: any;
        functionProviderSpecific?: any;
      }
    >();
    let finishReason: string | null = null;
    let usage: Record<string, any> = {};
    let protocolState: Record<string, any> | null = null;
    let failure: LLMResponse | null = null;
    let settlement: LLMResponse["creditSettlement"];

    const accumToolCall = (toolCall: any, idxHint: number) => {
      const index = Number(getValue(toolCall, "index") ?? idxHint);
      const buf = toolBuffers.get(index) ?? { id: "", name: "", arguments: "" };
      const callId = getValue(toolCall, "id");
      if (callId) buf.id = String(callId);
      const fn = getValue(toolCall, "function");
      const fnName = getValue(fn, "name");
      const fnArgs = getValue(fn, "arguments");
      if (fnName) buf.name = String(fnName);
      if (fnArgs) buf.arguments += String(fnArgs);
      const [extraContent, providerSpecific, functionProviderSpecific] =
        extractToolCallExtras(toolCall);
      if (extraContent) buf.extraContent = extraContent;
      if (providerSpecific) buf.providerSpecific = providerSpecific;
      if (functionProviderSpecific) buf.functionProviderSpecific = functionProviderSpecific;
      toolBuffers.set(index, buf);
    };
    const accumLegacyFunctionCall = (functionCall: any) => {
      if (!functionCall) return;
      const buf = toolBuffers.get(0) ?? { id: "", name: "", arguments: "" };
      const fnName = getValue(functionCall, "name");
      const fnArgs = getValue(functionCall, "arguments");
      if (fnName) buf.name = String(fnName);
      if (fnArgs) buf.arguments += String(fnArgs);
      toolBuffers.set(0, buf);
    };

    for (const chunk of chunks) {
      if (typeof chunk === "string") {
        contentParts.push(chunk);
        continue;
      }
      const chunkMap = OpenAICompatProvider.maybeMapping(chunk);
      if (chunkMap?.type === "memmy.chat.done") {
        finishReason ??= "stop";
        continue;
      }
      if (chunkMap?.type === "usage.started") continue;
      if (chunkMap?.type === "usage.settled") {
        settlement = OpenAICompatProvider.settlement(chunkMap);
        continue;
      }
      const choices = chunkMap?.choices ?? chunk?.choices ?? [];
      if (!Array.isArray(choices) || choices.length === 0) {
        const structuredError = OpenAICompatProvider.parseStructuredError(chunk, spec);
        if (structuredError) { failure = structuredError; continue; }
        if (chunkMap?.usage) usage = OpenAICompatProvider.extractUsage(chunk);
        const text = OpenAICompatProvider.extractTextContent(
          chunkMap?.content ?? chunkMap?.output_text,
        );
        if (text) contentParts.push(text);
        continue;
      }
      const choice = OpenAICompatProvider.maybeMapping(choices[0]) ?? {};
      const delta = OpenAICompatProvider.maybeMapping(choice.delta) ?? {};
      if (finishReason && (delta.content || delta.reasoning_content || delta.reasoning || delta.tool_calls?.length || delta.function_call)) {
        failure = new LLMResponse({ content: "模型结束标记之后仍返回内容，本轮未完成。", finishReason: "error",
          errorKind: "invalid_response", errorCode: "MODEL_RESPONSE_INTERRUPTED", errorShouldRetry: false });
      }
      if (choice.finish_reason) finishReason = String(choice.finish_reason);
      protocolState = responsesState(delta.memmy_protocol_state) ?? protocolState;
      const text = OpenAICompatProvider.extractTextContent(delta.content);
      if (text) contentParts.push(text);
      const reasoning = OpenAICompatProvider.extractTextContent(
        delta.reasoning_content ?? delta.reasoning,
      );
      if (reasoning) reasoningParts.push(reasoning);
      for (const [idx, toolCall] of (delta.tool_calls ?? []).entries())
        accumToolCall(toolCall, idx);
      accumLegacyFunctionCall(delta.function_call);
      if (chunkMap?.usage) usage = OpenAICompatProvider.extractUsage(chunk);
    }

    const seen = new Set<string>();
    if (failure) {
      failure.partialContent = contentParts.join("") || undefined;
      failure.reasoningContent = reasoningParts.join("") || null;
      failure.usage = usage; failure.creditSettlement = settlement;
      return failure;
    }
    const interrupted = (code: string, message: string): LLMResponse => {
      const result = new LLMResponse({ content: message, finishReason: "error", usage,
        reasoningContent: reasoningParts.join("") || null, errorKind: "invalid_response",
        errorCode: code, errorShouldRetry: false });
      result.partialContent = contentParts.join("") || undefined;
      result.creditSettlement = settlement;
      return result;
    };
    if (!finishReason) return interrupted("MODEL_RESPONSE_INTERRUPTED",
      "模型响应中断，本轮未完成。已返回的内容和已执行的操作已保留，请确认进度后继续。");
    const accepted = ["stop", "tool_calls", "function_call"].includes(finishReason);
    const parsedArguments = new Map<object, Record<string, any>>();
    if (accepted) for (const buf of toolBuffers.values()) {
      try {
        const args = JSON.parse(buf.arguments);
        if (!buf.name.trim() || !args || typeof args !== "object" || Array.isArray(args)) throw new Error("invalid tool call");
        parsedArguments.set(buf, args);
      } catch {
        return interrupted("MODEL_TOOL_CALL_INVALID", "模型返回的工具调用不完整或参数无效，本轮未完成，未执行该批工具。");
      }
    }
    const toolCalls = (accepted ? [...toolBuffers.values()] : []).map((buf) => {
      let id = buf.id || shortToolId();
      if (seen.has(id)) id = shortToolId();
      seen.add(id);
      return new ToolCallRequest({
        id,
        name: buf.name,
        arguments: parsedArguments.get(buf)!,
        extraContent: buf.extraContent ?? null,
        providerSpecificFields: buf.providerSpecific ?? null,
        functionProviderSpecificFields: buf.functionProviderSpecific ?? null,
      });
    });
    const result = new LLMResponse({
      content: contentParts.join("") || null,
      toolCalls,
      finishReason,
      usage,
      reasoningContent: reasoningParts.join("") || null,
      protocolState,
    });
    result.creditSettlement = settlement;
    return result;
  }

  async ensureClient(): Promise<any> {
    if (this.client) return this.client;
    this.buildClient();
    return this.client;
  }

  getDefaultModel(): string {
    return this.defaultModel;
  }

  protected normalizeModel(model: string): string {
    if (this.spec?.stripModelPrefix) return model.split("/").at(-1) ?? model;
    return model;
  }

  supportsAccountImageTextFallback(): boolean {
    return specName(this.spec) === "memmy_account";
  }

  runAccountImageTextFallback(
    args: AccountImageTextFallbackArgs,
  ): Promise<LLMResponse | null> {
    if (!this.supportsAccountImageTextFallback()) return Promise.resolve(null);
    return this.chat({
      messages: args.messages,
      tools: null,
      toolChoice: null,
      model: "image2text",
      temperature: 0,
      reasoningEffort: "none",
      maxTokens: 2048,
      signal: args.signal ?? null,
    });
  }

  private imageInputUnsupportedResponse(args: ChatArgs): LLMResponse | null {
    const model = args.model ?? this.getDefaultModel();
    if (
      specName(this.spec) !== "deepseek"
      || !LLMProvider.containsImageInput(args.messages)
      || getModelInputModalities(model).includes("image")
    ) {
      return null;
    }
    return new LLMResponse({
      content: "The DeepSeek chat adapter does not support image input.",
      finishReason: "error",
      errorStatusCode: 400,
      errorKind: "invalid_request",
      errorCode: "image_input_unsupported",
      errorShouldRetry: false,
      errorCategory: "image_input_unsupported",
    });
  }

  private requestOptions(args: ChatArgs): Record<string, any> | undefined {
    const abort = providerAbortOptions(args.signal);
    if (specName(this.spec) === "memmy_account" && args.taskType === "literature-review"
      && (args.model ?? this.getDefaultModel()) === "agent_chat") {
      return { ...abort, headers: { "X-Agent-Task": "literature-review" } };
    }
    return abort;
  }

  async chat(args: ChatArgs): Promise<LLMResponse> {
    return this.negotiate(args, false, async (responses, attempt) => {
      const body = buildBudgetedModelRequest(args, request => {
        const body = responses ? this.buildResponsesBody(request) : flattenChatExtraBody(this.buildKwargs(request));
        const retry = this.creditRetries.get(args);
        if (!responses && retry) Object.assign(body, { callId: retry.callId, resumeToken: retry.resumeToken });
        return body;
      });
      const options = this.requestOptions(args);
      const api = responses ? this.client.responses : this.client.chat.completions;
      SitModelAttempt.current(args)?.event("http_start");
      const pending = options ? api.create(body, options) : api.create(body);
      // APIPromise resolves only after parsing the body. Record acceptance at headers,
      // so a subsequent body-read failure cannot replay an already accepted generation.
      if (typeof pending.asResponse === "function") {
        const headers = await pending.asResponse();
        SitModelAttempt.current(args)?.event("http_headers", { httpStatus: headers?.status ?? null });
        attempt.accepted = true;
      }
      const response = await pending;
      attempt.accepted = true;
      if (responses) return parseResponseOutput(response, specName(this.spec), this.responsesScope(args));
      attempt.completed = Array.isArray(response?.choices) && response.choices.length > 0
        && response.choices.every((choice: any) => ["stop", "tool_calls", "function_call"].includes(choice.finish_reason))
        && !response.error;
      const result = this.parseResponse(response);
      if (specName(this.spec) === "memmy_account") {
        result.creditSettlement = OpenAICompatProvider.settlement(response);
        this.creditRetries.delete(args);
      }
      return result;
    });
  }

  async chatStream(args: ChatArgs): Promise<LLMResponse> {
    return this.negotiate(args, true, async (responses, attempt) => {
      const idleTimeoutS = Number(process.env.MEMMY_AGENT_STREAM_IDLE_TIMEOUT_S ?? "90");
      const onContentDelta = args.onContentDelta;
      const onThinkingDelta = args.onThinkingDelta;
      const onToolCallDelta = args.onToolCallDelta;
      if (responses) {
        const body = buildBudgetedModelRequest(args, request => ({ ...this.buildResponsesBody(request), stream: true }));
        const options = this.requestOptions(args);
        SitModelAttempt.current(args)?.event("http_start");
        const stream = options ? await this.client.responses.create(body, options) : await this.client.responses.create(body);
        attempt.accepted = true;
        SitModelAttempt.current(args)?.event("http_headers");
        const [content, toolCalls, finishReason, usage, reasoningContent, items] =
          await consumeSdkStream(timedAsyncIterable(stream, idleTimeoutS), {
            onContentDelta: async delta => {
              attempt.partialContent = (attempt.partialContent ?? "") + delta;
              await onContentDelta?.(delta);
            }, onThinkingDelta, onToolCallDelta, signal: args.signal ?? null,
          });
        return new LLMResponse({ content: content || null, toolCalls, finishReason, usage, reasoningContent,
          protocolState: { version: 1, protocol: "responses", scope: this.responsesScope(args), items } });
      }
      const kwargs = buildBudgetedModelRequest(args, request => {
        const body = flattenChatExtraBody({ ...this.buildKwargs(request), stream: true, stream_options: { include_usage: true } });
        const retry = this.creditRetries.get(args);
        if (retry) Object.assign(body, { callId: retry.callId, resumeToken: retry.resumeToken });
        if (specName(this.spec) === "zhipu" && args.tools?.length && onToolCallDelta) {
          body.extra_body = { ...(body.extra_body ?? {}), tool_stream: true };
        }
        return body;
      });
      const retry = this.creditRetries.get(args);
      if (args.signal?.aborted) throw createProviderAbortError();
      const options = this.requestOptions(args);
      requestTiming("model.http_start");
      SitModelAttempt.current(args)?.event("http_start");
      const pending = options
        ? this.client.chat.completions.create(kwargs as any, options as any)
        : this.client.chat.completions.create(kwargs as any);
      // The SDK hides [DONE]; retain it so normal completion differs from socket EOF.
      const stream = typeof pending.asResponse === "function"
        ? iterSse(await pending.asResponse(), true) : await pending;
      attempt.accepted = true;
      requestTiming("model.http_headers");
      SitModelAttempt.current(args)?.event("http_headers");
      const chunks: any[] = [];
      const replayedFrames = retry?.seen ?? 0;
      try {
        for await (const chunk of timedAsyncIterable(stream, idleTimeoutS)) {
          requestTiming("model.first_chunk", true);
          if (args.signal?.aborted) throw createProviderAbortError();
          chunks.push(chunk);
          const seen = chunks.length;
          this.readCreditFrame(args, chunk, Math.max(replayedFrames, seen));
          const saved = this.creditRetries.get(args);
          if (saved) saved.seen = Math.max(saved.seen, seen);
          if (seen <= replayedFrames) continue;
          const choice =
            OpenAICompatProvider.maybeMapping(
              (OpenAICompatProvider.maybeMapping(chunk)?.choices ?? chunk?.choices ?? [])[0],
            ) ?? {};
          const delta = OpenAICompatProvider.maybeMapping(choice.delta) ?? {};
          const text = OpenAICompatProvider.extractTextContent(delta.content);
          if (text && !args.signal?.aborted) await onContentDelta?.(text);
          const reasoning = OpenAICompatProvider.extractTextContent(
            delta.reasoning_content ?? delta.reasoning,
          );
          if (reasoning && !args.signal?.aborted) await onThinkingDelta?.(reasoning);
        }
      } catch (error) {
        const saved = this.creditRetries.get(args);
        const partial = OpenAICompatProvider.parseChunks(chunks, this.spec);
        attempt.partialContent = partial.partialContent || (partial.finishReason === "error" ? undefined : partial.content) || saved?.partial;
        if (saved) saved.partial = attempt.partialContent;
        throw error;
      }
      this.creditRetries.delete(args);
      const result = OpenAICompatProvider.parseChunks(chunks, this.spec);
      attempt.completed = chunks.some(chunk => chunk?.choices?.some((choice: any) =>
        ["stop", "tool_calls", "function_call"].includes(choice.finish_reason)));
      if (result.shouldExecuteTools) for (const [index, call] of result.toolCalls.entries()) {
        if (args.signal?.aborted) throw createProviderAbortError();
        await onToolCallDelta?.({ index, call_id: call.id, name: call.name, arguments_delta: JSON.stringify(call.arguments) });
      }
      return result;
    });
  }

}

function sessionAffinity(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

function specName(spec: any): string {
  return String(spec?.name ?? "").toLowerCase();
}

// memmy_account's real API base is resolved lazily (see providers/registry.ts): only a genuine attempt
// to build a request for it (no explicit apiBase override) resolves MEMMY_CLOUD_SERVICE and throws the
// clear "not configured" error. Every other provider keeps reading its precomputed defaultApiBase.
function resolveDefaultApiBase(spec: any): string | null {
  if (specName(spec) === "memmy_account") return memmyAccountApiBase();
  return spec?.defaultApiBase || null;
}

function chatCompletionToolsForProvider(
  tools: Record<string, any>[],
  providerName: string,
): Record<string, any>[] {
  if (providerName !== "qianfan") return tools;
  return tools.map((tool) => {
    const normalized = structuredClone(tool);
    const fn = normalized.function ?? normalized;
    if (fn.parameters && typeof fn.parameters === "object" && !Array.isArray(fn.parameters)) {
      fn.parameters = normalizeNullableTypeArrays(fn.parameters);
    }
    return normalized;
  });
}

function normalizeNullableTypeArrays(value: any): any {
  if (Array.isArray(value)) return value.map((item) => normalizeNullableTypeArrays(item));
  if (!value || typeof value !== "object") return value;
  const normalized: Record<string, any> = { ...value };
  if (Array.isArray(normalized.type)) {
    const nonNullTypes = normalized.type.filter((type) => type !== "null");
    if (normalized.type.includes("null") && nonNullTypes.length === 1) {
      normalized.type = nonNullTypes[0];
      normalized.nullable = true;
    }
  }
  for (const [key, child] of Object.entries(normalized)) {
    if (key !== "type") normalized[key] = normalizeNullableTypeArrays(child);
  }
  return normalized;
}

export function modelSlug(modelName: string): string {
  return modelName.toLowerCase().split("/").at(-1) ?? modelName.toLowerCase();
}

function isKimiImmutableTemperatureModel(modelName: string): boolean {
  const slug = modelSlug(modelName);
  return (
    slug.includes("kimi-k2.5") ||
    slug.includes("kimi-k2.6") ||
    slug.includes("k2.6-code-preview") ||
    slug.startsWith("kimi-k2.7-code") ||
    slug.startsWith("kimi-k3")
  );
}

export function modelThinkingStyle(modelName: string): string {
  return MODEL_THINKING_STYLES.get(modelSlug(modelName)) ?? "";
}

export function thinkingStylesFor(spec: any, modelName: string): string[] {
  if (spec?.name === "minimax" && modelSlug(modelName) === "minimax-m3") {
    return ["thinking_adaptive"];
  }
  const styles: string[] = [];
  const specStyle = spec?.thinkingStyle ?? "";
  if (specStyle) styles.push(specStyle);
  const modelStyle = modelThinkingStyle(modelName);
  if (modelStyle && !styles.includes(modelStyle)) styles.push(modelStyle);
  return styles;
}

export function thinkingExtraBody(style: string, enabled: boolean): Record<string, any> | null {
  return THINKING_STYLE_MAP[style]?.(enabled) ?? null;
}

export function gatewayReasoningExtraBody(
  style: string,
  effort: string,
): Record<string, any> | null {
  return GATEWAY_REASONING_STYLE_MAP[style]?.(effort) ?? null;
}

export function usesOpenRouterAttribution(spec: any, apiBase: string | null): boolean {
  return specName(spec) === "openrouter" || Boolean(apiBase?.toLowerCase().includes("openrouter"));
}

export function shortToolId(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let out = "";
  for (let i = 0; i < 9; i += 1) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

function getValue(obj: any, key: string): any {
  if (!obj) return undefined;
  if (typeof obj === "object" && key in obj) return obj[key];
  return undefined;
}

export function coerceDict(value: any): Record<string, any> | null {
  if (!value) return null;
  if (typeof value.toJSON === "function") value = value.toJSON();
  else if (typeof value.toObject === "function") value = value.toObject();
  return value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length
    ? value
    : null;
}

export function extractToolCallExtras(
  toolCall: any,
): [Record<string, any> | null, Record<string, any> | null, Record<string, any> | null] {
  const extraContent = coerceDict(getValue(toolCall, "extra_content"));
  const toolDict = coerceDict(toolCall);
  let providerSpecific: Record<string, any> | null = null;
  let functionProviderSpecific: Record<string, any> | null = null;
  if (toolDict) {
    const directProviderSpecific = coerceDict(getValue(toolCall, "provider_specific_fields"));
    const leftovers = Object.fromEntries(
      Object.entries(toolDict).filter(
        ([key, value]) =>
          !STANDARD_TC_KEYS.has(key) &&
          key !== "extra_content" &&
          key !== "provider_specific_fields" &&
          value != null,
      ),
    );
    const mergedProviderSpecific = { ...(directProviderSpecific ?? {}), ...leftovers };
    if (Object.keys(mergedProviderSpecific).length) providerSpecific = mergedProviderSpecific;
    const fn = coerceDict(toolDict.function);
    if (fn) {
      const directFunctionProviderSpecific = coerceDict(getValue(fn, "provider_specific_fields"));
      const fnLeftovers = Object.fromEntries(
        Object.entries(fn).filter(
          ([key, value]) =>
            !STANDARD_FN_KEYS.has(key) && key !== "provider_specific_fields" && value != null,
        ),
      );
      const mergedFunctionProviderSpecific = {
        ...(directFunctionProviderSpecific ?? {}),
        ...fnLeftovers,
      };
      if (Object.keys(mergedFunctionProviderSpecific).length)
        functionProviderSpecific = mergedFunctionProviderSpecific;
    }
  }
  return [extraContent, providerSpecific, functionProviderSpecific];
}

function parseToolCalls(calls: any[]): ToolCallRequest[] {
  return (Array.isArray(calls) ? calls : []).map((call: any) => {
    const fn = OpenAICompatProvider.maybeMapping(getValue(call, "function")) ?? {};
    const [extraContent, providerSpecific, functionProviderSpecific] = extractToolCallExtras(call);
    return new ToolCallRequest({
      id: String(getValue(call, "id") ?? getValue(call, "call_id") ?? shortToolId()),
      name: String(fn.name ?? getValue(call, "name") ?? ""),
      arguments: parseToolArguments(fn.arguments ?? getValue(call, "arguments")),
      extraContent,
      providerSpecificFields: providerSpecific,
      functionProviderSpecificFields: functionProviderSpecific,
    });
  });
}

export function isLocalEndpoint(spec: any, apiBase?: string | null): boolean {
  if (spec?.isLocal) return true;
  if (!apiBase) return false;
  let raw = String(apiBase).trim();
  if (!raw) return false;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `http://${raw}`;
  let host = "";
  try {
    host = new URL(raw).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (["localhost", "host.docker.internal", "::1", "[::1]"].includes(host)) return true;
  if (host === "127.0.0.1" || host.startsWith("127.")) return true;
  const parts = host.split(".").map((x) => Number(x));
  if (parts.length !== 4 || parts.some((x) => !Number.isInteger(x))) return false;
  if (parts[0] === 10) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  return false;
}

export function deepMerge(
  base: Record<string, any>,
  override: Record<string, any>,
): Record<string, any> {
  const merged = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (
      key in merged &&
      merged[key] &&
      typeof merged[key] === "object" &&
      !Array.isArray(merged[key]) &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      merged[key] = deepMerge(merged[key], value);
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

export function mergeUniqueList(base: any, override: any): any {
  if (!Array.isArray(base) || !Array.isArray(override)) return override;
  const result: any[] = [];
  const seen = new Set<string>();
  for (const value of [...base, ...override]) {
    const key = JSON.stringify(value);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(value);
  }
  return result;
}

export function mergeResponsesExtraBody(
  body: Record<string, any>,
  extraBody: Record<string, any>,
): Record<string, any> {
  const { include, tools, response_format, max_tokens, max_completion_tokens, reasoning_effort, ...regularExtra } = extraBody;
  if (regularExtra.n === 1) delete regularExtra.n;
  if (regularExtra.stream_options?.include_usage != null) {
    const { include_usage: _includeUsage, ...options } = regularExtra.stream_options;
    if (Object.keys(options).length) regularExtra.stream_options = options;
    else delete regularExtra.stream_options;
  }
  if (response_format != null) {
    const format = response_format.type === "json_schema"
      ? { ...response_format.json_schema, type: "json_schema" } : response_format;
    regularExtra.text = { format, ...regularExtra.text };
  }
  const maxTokens = max_completion_tokens ?? max_tokens;
  if (maxTokens != null && regularExtra.max_output_tokens == null) regularExtra.max_output_tokens = maxTokens;
  if (reasoning_effort != null) regularExtra.reasoning = deepMerge({ effort: reasoning_effort }, regularExtra.reasoning ?? {});
  const merged = deepMerge(body, regularExtra);
  if ("include" in extraBody) merged.include = mergeUniqueList(body.include, include);
  if ("tools" in extraBody) {
    const extraTools = Array.isArray(tools)
      ? tools.flatMap(tool => tool?.type === "function" && tool.function ? convertTools([tool]) : [tool])
      : tools;
    merged.tools =
      Array.isArray(body.tools) && Array.isArray(extraTools)
        ? [...body.tools, ...extraTools]
        : extraTools;
  }
  return merged;
}

function flattenChatExtraBody(body: Record<string, any>): Record<string, any> {
  if (!body.extra_body || typeof body.extra_body !== "object" || Array.isArray(body.extra_body))
    return body;
  const { extra_body: extraBody, ...rest } = body;
  return { ...extraBody, ...rest };
}

function headerValue(headers: any, name: string): any {
  if (!headers) return null;
  if (typeof headers.get === "function")
    return headers.get(name) ?? headers.get(name.toLowerCase());
  for (const [key, value] of Object.entries(headers))
    if (key.toLowerCase() === name.toLowerCase()) return value;
  return null;
}

function getNested(obj: any, path: string[]): any {
  let current = obj;
  for (const segment of path) {
    if (current == null) return undefined;
    current = typeof current === "object" ? current[segment] : undefined;
  }
  return current;
}

export function getNestedInt(obj: any, path: string[]): number {
  const value = getNested(obj, path);
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : 0;
}

export function getOrNull(obj: any, key: string): any {
  const value = getValue(obj, key);
  return value === undefined ? null : value;
}

async function* timedAsyncIterable(
  stream: AsyncIterable<any>,
  idleTimeoutS: number,
): AsyncGenerator<any> {
  const iterator = stream[Symbol.asyncIterator]();
  while (true) {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const next = await Promise.race([
        iterator.next(),
        new Promise<IteratorResult<any>>((resolve, reject) => {
          void resolve;
          timer = setTimeout(
            () => reject(new Error("stream_idle_timeout")),
            Math.max(0, idleTimeoutS) * 1000,
          );
        }),
      ]);
      if (next.done) return;
      yield next.value;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

export function enforceRoleAlternation(messages: Record<string, any>[]): Record<string, any>[] {
  return OpenAICompatProvider.enforceRoleAlternation(messages);
}
