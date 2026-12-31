import { get_encoding } from "tiktoken";
import { randomUUID } from "node:crypto";
import { openCodeGoLlmHeaders } from "./opencode-go.js";
import { MEMORY_SUMMARY_MAX_TOKENS, type LlmConfig } from "../config/index.js";
import { createMemoryLogger, memoryErrorFields } from "../logging/logger.js";
import { resolveMemoryAgentRegion } from "./agent-region.js";
import { interactiveModelSignal } from "./request-scope.js";
import { bearer, shouldStopModelFallback, ModelInputLimitError, ModelHttpError, postJsonWithRetry, trimTrailingSlash } from "./http.js";
import {
  HttpByokTokenUsageRecorder,
  extractModelTokenUsage,
  type MemoryLlmModelRole,
  type MemoryModelUsageEvent,
  type MemoryTokenUsageSink
} from "./token-usage.js";
import type { LlmClient, LlmCompletionOptions, LlmMessage, ModelStatus } from "./types.js";

const logger = createMemoryLogger("llm");
const PROCESS_FALLBACK_SESSION_ID = randomUUID();

interface OpenAiResponsesResponse {
  status?: string;
  output?: Array<{
    type?: string;
    content?: Array<{ type?: string; text?: string }>;
  }>;
  usage?: Record<string, unknown>;
}

interface OpenAiChatResponse {
  choices?: Array<{
    message?: {
      content?: unknown;
      reasoning_content?: unknown;
    };
    finish_reason?: string;
  }>;
  usage?: Record<string, unknown>;
}

interface GeminiGenerateResponse {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string }> };
    finishReason?: string;
  }>;
  usageMetadata?: Record<string, unknown>;
}

interface AnthropicResponse {
  content?: Array<{ type?: string; text?: string }>;
  stop_reason?: string;
  usage?: Record<string, unknown>;
}

interface BedrockResponse {
  output?: { message?: { content?: Array<{ text?: string }> } };
  stopReason?: string;
  usage?: Record<string, unknown>;
}

interface HostResponse {
  text?: string;
  content?: string;
  output?: string;
  finishReason?: string;
  finish_reason?: string;
  stopReason?: string;
  usage?: Record<string, unknown>;
}

interface LlmCallResult {
  text: string;
  finishReason?: "stop" | "length" | "other";
}

const MEMMY_ACCOUNT_PROVIDER = "memmy_account";
const MEMMY_ACCOUNT_GATEWAY_PATH = "/api/agentexternal/";
const OPENAI_COMPAT_THINKING_EFFORT = "medium";
const ANTHROPIC_THINKING_BUDGET_TOKENS = 4096;
const ANTHROPIC_MIN_THINKING_OUTPUT_TOKENS = ANTHROPIC_THINKING_BUDGET_TOKENS + 4096;
const GEMINI_THINKING_BUDGET_ENABLED = -1;
const GEMINI_THINKING_BUDGET_DISABLED = 0;
const SUMMARY_CONTEXT_TOKEN_LIMIT = 8_192;
const SUMMARY_INPUT_TOKEN_BUDGET = 7_000;
const SUMMARY_CONTEXT_SAFETY_MARGIN = 512;
// The largest summary-role operation is span.big_turn; retries must leave
// room for its evidence rather than requesting the entire 8K window as output.
const SUMMARY_OUTPUT_TOKEN_LIMIT = 4_096;
const SUMMARY_INPUT_TRUNCATION_MARKER = "\n[... input truncated ...]\n";

interface ThinkingControl {
  enabled: boolean;
  fields: Record<string, unknown>;
}

let summaryEncoder: ReturnType<typeof get_encoding> | undefined;

export interface CreateLlmClientOptions {
  fallbackSessionId?: string;
  modelRole?: MemoryLlmModelRole;
  onBudgetedUsage?: (event: MemoryModelUsageEvent) => void;
  usageRecorder?: MemoryTokenUsageSink;
}

export function createLlmClient(config: LlmConfig, options: CreateLlmClientOptions = {}): LlmClient {
  return new HttpLlmClient(config, options);
}

class HttpLlmClient implements LlmClient {
  private lastOkAt: string | undefined;
  private lastError: string | undefined;
  private openAiJsonResponseFormat: "json_object" | "text" = "json_object";
  private readonly usageRecorder: MemoryTokenUsageSink;

  constructor(readonly config: LlmConfig, private readonly options: CreateLlmClientOptions = {}) {
    this.usageRecorder = options.usageRecorder ?? new HttpByokTokenUsageRecorder({
      onBudgetedUsage: options.onBudgetedUsage
    });
  }

  private providerHeaders(options: LlmCompletionOptions): Record<string, string> {
    return openCodeGoLlmHeaders(this.config,
      options.sessionId ?? this.options.fallbackSessionId ?? PROCESS_FALLBACK_SESSION_ID);
  }

  isConfigured(): boolean {
    if (!this.config.provider || this.config.provider === "local_only") {
      return false;
    }
    if (this.config.provider === "host") {
      return Boolean(this.config.endpoint);
    }
    if (this.config.provider === "bedrock") {
      return Boolean(this.config.endpoint && this.config.model);
    }
    return Boolean(this.config.model && (this.config.apiKey || this.config.endpoint));
  }

  async complete(messages: LlmMessage[], options: LlmCompletionOptions): Promise<string> {
    return (await this.completeResult(messages, options)).text;
  }

  private async completeResult(
    messages: LlmMessage[],
    options: LlmCompletionOptions
  ): Promise<LlmCallResult> {
    const startedAt = Date.now();
    const callOptions = {
      ...options,
      temperature: options.temperature ?? this.config.temperature,
      maxTokens: this.outputTokenBudget(options.maxTokens)
    };
    const fields = {
      role: this.options.modelRole ?? "unspecified",
      operation: options.operation,
      provider: this.config.provider,
      model: this.config.model,
      maxTokens: callOptions.maxTokens,
      timeoutMs: options.timeoutMs ?? this.config.timeoutMs,
      maxRetries: options.maxRetries ?? this.config.maxRetries,
      jsonMode: options.jsonMode ?? false
    };
    if (this.config.selectionError) {
      throw Object.assign(new Error("Assigned model is unavailable"), {
        code: this.config.selectionError,
        actualModelContext: this.config.actualModelContext
      });
    }
    if (!this.isConfigured()) {
      const error = new Error(`LLM provider is not configured: ${this.config.provider || "(empty)"}`);
      this.lastError = error.message;
      logger.error("request.rejected", { ...fields, ...memoryErrorFields(error) });
      throw error;
    }
    logger.debug("request.started", fields);
    try {
      // Check the original input before any summary shortening. completeJson
      // comes through here again with the actual repair hint and output budget.
      assertInputFits(messages, this.config, callOptions.maxTokens);
      const requestMessages = this.options.modelRole === "memory_summary"
        ? constrainSummaryMessages(messages, callOptions.maxTokens!, fields, options.inputTokenBudget)
        : messages;
      options.onInputPrepared?.(requestMessages);
      const result = await this.completeOnce(requestMessages, callOptions);
      this.lastOkAt = new Date().toISOString();
      this.lastError = undefined;
      logger.info("request.succeeded", {
        ...fields,
        durationMs: Date.now() - startedAt,
        finishReason: result.finishReason ?? "unknown",
        outputChars: result.text.length
      });
      return result;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      logger.error(error instanceof ModelInputLimitError ? "request.input_limit" : "request.failed", {
        ...fields,
        ...(error instanceof ModelInputLimitError ? { estimatedInput: error.estimatedInput, limit: error.limit } : {}),
        durationMs: Date.now() - startedAt,
        ...memoryErrorFields(error)
      });
      throw error;
    }
  }

  async completeJson<T extends Record<string, unknown>>(
    messages: LlmMessage[],
    options: LlmCompletionOptions
  ): Promise<T> {
    let lastError: unknown;
    const malformedRetries = Math.max(0, this.config.malformedRetries);
    let malformedRetriesRemaining = interactiveModelSignal() ? Math.min(1, malformedRetries) : malformedRetries;
    let lengthRetryUsed = false;
    let previousWasTruncated = false;
    let previousRetryWasCapped = false;
    let maxTokens = this.outputTokenBudget(options.maxTokens);
    const retryTokenCeiling = typeof options.retryTokenCeiling === "number"
      && Number.isFinite(options.retryTokenCeiling) && options.retryTokenCeiling > 0
      ? Math.floor(options.retryTokenCeiling) : undefined;
    const mandatoryThinkingSummary = options.operation === "capture.summarize"
      && isMiniMaxM31FlashThinkingOnlyModel(this.config.model ?? "");
    if (mandatoryThinkingSummary) {
      // Mandatory thinking shares the output budget with the summary text.
      maxTokens = Math.min(SUMMARY_OUTPUT_TOKEN_LIMIT, retryTokenCeiling ?? SUMMARY_OUTPUT_TOKEN_LIMIT,
        Math.max(maxTokens ?? MEMORY_SUMMARY_MAX_TOKENS, 2_048));
    }
    let jsonAttempt = 0;

    while (true) {
      jsonAttempt += 1;
      const withJsonHint = jsonMessages(messages, lastError, previousWasTruncated, previousRetryWasCapped);
      const result = await this.completeResult(withJsonHint, {
        ...options,
        maxTokens,
        jsonMode: true
      });
      let parsed: T | undefined;
      let parseError: unknown;
      try {
        parsed = parseJsonObject(result.text) as T;
      } catch (error) {
        parseError = error;
      }

      const truncated = result.finishReason === "length" || (
        parseError !== undefined && looksLikeTruncatedJson(result.text, parseError)
      );
      const expandedMaxTokens = truncated && !lengthRetryUsed
        ? doubleMaxTokens(maxTokens, Math.min(retryTokenCeiling ?? Number.MAX_SAFE_INTEGER,
          this.options.modelRole === "memory_summary" || mandatoryThinkingSummary
            ? SUMMARY_OUTPUT_TOKEN_LIMIT : Number.MAX_SAFE_INTEGER))
        : undefined;
      const cappedLengthRetry = truncated && !lengthRetryUsed && retryTokenCeiling !== undefined
        && maxTokens !== undefined && Number.isFinite(maxTokens) && maxTokens > 0
        && (!mandatoryThinkingSummary || Boolean(result.text.trim()));
      if (expandedMaxTokens !== undefined || cappedLengthRetry) {
        const nextMaxTokens = expandedMaxTokens ?? Math.min(maxTokens!, retryTokenCeiling!);
        logger.warn("json.truncated_retry", {
          role: this.options.modelRole ?? "unspecified",
          operation: options.operation,
          provider: this.config.provider,
          model: this.config.model,
          attempt: jsonAttempt,
          finishReason: result.finishReason ?? "unknown",
          outputChars: result.text.length,
          previousMaxTokens: maxTokens,
          nextMaxTokens,
          ...(retryTokenCeiling !== undefined ? { retryTokenCeiling } : {}),
          ...(parseError ? memoryErrorFields(parseError) : {})
        });
        lengthRetryUsed = true;
        previousWasTruncated = true;
        previousRetryWasCapped = expandedMaxTokens === undefined;
        maxTokens = nextMaxTokens;
        lastError = parseError ?? new Error("LLM output reached the max token limit");
        continue;
      }

      const truncationError = truncated && mandatoryThinkingSummary && !result.text.trim()
        ? new Error("Reasoning exhausted the summary output token budget")
        : truncated && (options.requireCompleteJson || mandatoryThinkingSummary)
          ? new Error("LLM JSON output remained truncated after length retry")
          : undefined;

      if (!truncationError && parseError === undefined && parsed !== undefined) {
        if (jsonAttempt > 1) {
          logger.info("json.recovered", {
            role: this.options.modelRole ?? "unspecified",
            operation: options.operation,
            provider: this.config.provider,
            model: this.config.model,
            attempt: jsonAttempt,
            maxTokens
          });
        }
        return parsed;
      }
      lastError = truncationError ?? parseError;
      if (!truncationError && malformedRetriesRemaining > 0) {
        logger.warn("json.malformed_retry", {
          role: this.options.modelRole ?? "unspecified",
          operation: options.operation,
          provider: this.config.provider,
          model: this.config.model,
          attempt: jsonAttempt,
          retriesRemaining: malformedRetriesRemaining,
          maxTokens,
          finishReason: result.finishReason ?? "unknown",
          outputChars: result.text.length,
          ...memoryErrorFields(parseError)
        });
        malformedRetriesRemaining -= 1;
        previousWasTruncated = false;
        continue;
      }
      const finalError = lastError instanceof Error ? lastError : new Error(String(lastError));
      this.lastError = finalError.message;
      logger.error("json.failed", {
        role: this.options.modelRole ?? "unspecified",
        operation: options.operation,
        provider: this.config.provider,
        model: this.config.model,
        attempt: jsonAttempt,
        maxTokens,
        finishReason: result.finishReason ?? "unknown",
        outputChars: result.text.length,
        ...memoryErrorFields(finalError)
      });
      throw finalError;
    }
  }

  status(): ModelStatus {
    return {
      provider: this.config.provider,
      model: this.config.model,
      configured: this.isConfigured(),
      remote: this.isConfigured(),
      lastOkAt: this.lastOkAt,
      lastError: this.lastError
    };
  }

  private outputTokenBudget(requested: number | undefined): number | undefined {
    const maxTokens = requested ?? this.config.maxTokens;
    return this.options.modelRole === "memory_summary"
      ? Math.min(maxTokens ?? MEMORY_SUMMARY_MAX_TOKENS, SUMMARY_OUTPUT_TOKEN_LIMIT)
      : maxTokens;
  }

  private completeOnce(messages: LlmMessage[], options: Required<Pick<LlmCompletionOptions, "operation">> & LlmCompletionOptions): Promise<LlmCallResult> {
    switch (this.config.provider) {
      case "openai_compatible":
        return this.completeOpenAiCompatible(messages, options);
      case "openai_responses":
        return this.completeOpenAiResponses(messages, options);
      case "gemini":
        return this.completeGemini(messages, options);
      case "anthropic":
        return this.completeAnthropic(messages, options);
      case "bedrock":
        return this.completeBedrock(messages, options);
      case "host":
        return this.completeHost(messages, options);
      default:
        throw new Error(`unsupported LLM provider: ${this.config.provider}`);
    }
  }

  private async completeOpenAiCompatible(messages: LlmMessage[], options: LlmCompletionOptions): Promise<LlmCallResult> {
    const base = trimTrailingSlash(this.config.endpoint || "https://api.openai.com/v1");
    const url = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
    const memmyAccount = this.config.sourceProvider === MEMMY_ACCOUNT_PROVIDER || isMemmyAccountEndpoint(base);
    const thinking = openAiCompatibleThinkingControl({
      vendor: this.config.vendor ?? "",
      endpoint: base,
      model: this.config.model ?? "",
      requested: resolveThinkingEnabled(this.config.enableThinking, options.thinkingMode),
      memmyAccount
    });
    const model = this.config.model ?? "";
    const usesEnableThinking = memmyAccount || thinkingUsesEnableThinking(this.config.vendor ?? "", base, model);
    const omitTemperature = isKimiImmutableTemperatureModel(model) ||
      (thinking.enabled && !memmyAccount && shouldOmitOpenAiCompatibleTemperature(this.config.vendor ?? "", base, model));
    const omitJsonMode = thinking.enabled && (usesEnableThinking || isAlibabaCompatibleEndpoint(base));
    const thinkingBudget = thinking.enabled && usesEnableThinking
      ? this.config.thinkingBudget
      : undefined;
    const agentRegion = resolveMemoryAgentRegion(this.config.sourceProvider);
    const extraBody = { ...this.config.extraBody };
    const useCompletionTokens = isOpenAiReasoningModel(modelSlug(model)) || extraBody.max_completion_tokens !== undefined;
    if (useCompletionTokens) delete extraBody.max_tokens;
    const explicitResponseFormat = extraBody.response_format;
    const automaticResponseFormat = options.jsonMode && !omitJsonMode && explicitResponseFormat === undefined
      ? this.openAiJsonResponseFormat
      : undefined;
    const request = (responseFormat: "json_object" | "text" | undefined) =>
      postJsonWithRetry<OpenAiChatResponse>({
        actualModelContext: this.config.actualModelContext,
        validateAccountResponse(response) {
          const text = response?.choices?.[0]?.message?.content;
          if (typeof text !== "string" || !text.trim()) throw new Error("Missing account model response text");
        },
        provider: "openai_compatible",
        operation: options.operation,
        model: this.config.model,
        url,
        headers: {
          ...bearer(this.config.apiKey),
          ...this.providerHeaders(options),
          ...(agentRegion ? { "X-Agent-Region": agentRegion } : {})
        },
        timeoutMs: options.timeoutMs ?? this.config.timeoutMs,
        maxRetries: options.maxRetries ?? this.config.maxRetries,
        ...(memmyAccount ? { businessEnvelope: "memmy_account" as const } : {}),
        body: {
          model: this.config.model,
          messages,
          ...(!omitTemperature ? { temperature: options.temperature ?? this.config.temperature } : {}),
          [useCompletionTokens ? "max_completion_tokens" : "max_tokens"]: options.maxTokens ?? this.config.maxTokens,
          stream: false,
          ...thinking.fields,
          ...(options.operation === "capture.summarize" && isMiniMaxM31FlashThinkingOnlyModel(model) && !memmyAccount
            ? (openAiCompatibleThinkingStyle(this.config.vendor ?? "", base, model) === "reasoning"
              ? { reasoning: { effort: "low" } }
              : { reasoning_effort: "low" })
            : {}),
          ...(thinkingBudget !== undefined ? { thinking_budget: thinkingBudget } : {}),
          ...(options.jsonSchema && !omitJsonMode && !explicitResponseFormat
            ? { response_format: { type:"json_schema",json_schema:{name:"field_card",strict:true,schema:options.jsonSchema} } }
            : responseFormat ? { response_format: { type: responseFormat } } : {}),
          ...extraBody
        }
      });
    let response: OpenAiChatResponse;
    try {
      response = await request(automaticResponseFormat);
    } catch (error) {
      if (options.jsonSchema || shouldStopModelFallback(error) || automaticResponseFormat !== "json_object" || !requiresTextResponseFormat(error)) {
        throw error;
      }
      this.openAiJsonResponseFormat = "text";
      logger.warn("json.response_format_fallback", {
        operation: options.operation,
        provider: "openai_compatible",
        model: this.config.model,
        responseFormat: "text",
        ...memoryErrorFields(error)
      });
      response = await request("text");
    }
    const choice = response.choices?.[0];
    const text = choice?.message?.content;
    if (typeof text !== "string" || !text.trim()) {
      const reasoningContent = choice?.message?.reasoning_content;
      if (
        options.operation === "capture.summarize" &&
        typeof reasoningContent === "string" &&
        reasoningContent.trim()
      ) {
        if (isMiniMaxM31FlashThinkingOnlyModel(model) && options.jsonMode
          && normalizeFinishReason(choice?.finish_reason) === "length") {
          this.recordTokenUsage(response, options);
          return { text: "", finishReason: "length" };
        }
        throw new Error("Reasoning exhausted the summary output token budget");
      }
      throw new Error("openai_compatible response missing choices[0].message.content");
    }
    this.recordTokenUsage(response, options);
    return { text, finishReason: normalizeFinishReason(choice?.finish_reason) };
  }

  private async completeOpenAiResponses(messages: LlmMessage[], options: LlmCompletionOptions): Promise<LlmCallResult> {
    const base = trimTrailingSlash(this.config.endpoint || "https://api.openai.com/v1");
    const url = base.endsWith("/responses") ? base : `${base}/responses`;
    const maxOutputTokens = Math.max(1, options.maxTokens ?? this.config.maxTokens ?? 1);
    const response = await postJsonWithRetry<OpenAiResponsesResponse>({
      actualModelContext: this.config.actualModelContext,
      provider: "openai_responses",
      operation: options.operation,
      model: this.config.model,
      url,
      headers: {
        ...bearer(this.config.apiKey),
        ...this.providerHeaders(options)
      },
      timeoutMs: options.timeoutMs ?? this.config.timeoutMs,
      maxRetries: options.maxRetries ?? this.config.maxRetries,
      body: {
        model: this.config.model,
        input: messages.map((message) => ({ role: message.role, content: message.content })),
        max_output_tokens: maxOutputTokens,
        store: false,
        stream: false,
        temperature: options.temperature ?? this.config.temperature,
        ...(options.jsonMode ? { text: { format: { type: "json_object" } } } : {}),
        ...(this.config.extraBody ?? {})
      }
    });
    const text = (response.output ?? [])
      .filter((item) => item.type === "message")
      .flatMap((item) => item.content ?? [])
      .filter((part) => part.type === "output_text" || typeof part.text === "string")
      .map((part) => part.text ?? "")
      .join("");
    if (!text.trim()) {
      throw new Error("openai_responses response missing output text");
    }
    this.recordTokenUsage(response, options);
    return { text, finishReason: responsesFinishReason(response.status) };
  }

  private async completeGemini(messages: LlmMessage[], options: LlmCompletionOptions): Promise<LlmCallResult> {
    if (!this.config.apiKey) {
      throw new Error("gemini provider requires apiKey");
    }
    const base = trimTrailingSlash(this.config.endpoint || "https://generativelanguage.googleapis.com/v1beta");
    const model = encodeURIComponent(this.config.model || "gemini-1.5-flash");
    const thinking = geminiThinkingControl(
      this.config.model || "gemini-1.5-flash",
      resolveThinkingEnabled(this.config.enableThinking, options.thinkingMode)
    );
    const url = `${base}/models/${model}:generateContent?key=${encodeURIComponent(this.config.apiKey)}`;
    const systemParts = messages
      .filter((message) => message.role === "system")
      .map((message) => ({ text: message.content }));
    const body: Record<string, unknown> = {
      contents: messages
        .filter((message) => message.role !== "system")
        .map((message) => ({
          role: message.role === "assistant" ? "model" : "user",
          parts: [{ text: message.content }]
        })),
      generationConfig: {
        temperature: options.temperature ?? this.config.temperature,
        maxOutputTokens: options.maxTokens ?? this.config.maxTokens,
        ...thinking.fields,
        ...(options.jsonMode ? { responseMimeType: "application/json" } : {})
      }
    };
    if (systemParts.length > 0) {
      body.systemInstruction = { parts: systemParts };
    }
    Object.assign(body, this.config.extraBody ?? {});
    const response = await postJsonWithRetry<GeminiGenerateResponse>({
      actualModelContext: this.config.actualModelContext,
      provider: "gemini",
      operation: options.operation,
      model: this.config.model,
      url,
      headers: this.providerHeaders(options),
      timeoutMs: options.timeoutMs ?? this.config.timeoutMs,
      maxRetries: options.maxRetries ?? this.config.maxRetries,
      body
    });
    const candidate = response.candidates?.[0];
    const text = candidate?.content?.parts?.map((part) => part.text ?? "").join("");
    if (typeof text !== "string") {
      throw new Error("gemini response missing candidates[0].content.parts");
    }
    this.recordTokenUsage(response, options);
    return { text, finishReason: normalizeFinishReason(candidate?.finishReason) };
  }

  private async completeAnthropic(messages: LlmMessage[], options: LlmCompletionOptions): Promise<LlmCallResult> {
    if (!this.config.apiKey) {
      throw new Error("anthropic provider requires apiKey");
    }
    const url = normalizeAnthropicEndpoint(this.config.endpoint || "https://api.anthropic.com/v1/messages");
    const thinking = anthropicThinkingControl(
      this.config.model || "claude-3-5-haiku-latest",
      resolveThinkingEnabled(this.config.enableThinking, options.thinkingMode),
      options.maxTokens ?? this.config.maxTokens ?? 1200
    );
    const system = messages
      .filter((message) => message.role === "system")
      .map((message) => message.content)
      .join("\n\n");
    const response = await postJsonWithRetry<AnthropicResponse>({
      actualModelContext: this.config.actualModelContext,
      provider: "anthropic",
      operation: options.operation,
      model: this.config.model,
      url,
      headers: {
        "x-api-key": this.config.apiKey,
        "anthropic-version": "2023-06-01",
        ...this.providerHeaders(options)
      },
      timeoutMs: options.timeoutMs ?? this.config.timeoutMs,
      maxRetries: options.maxRetries ?? this.config.maxRetries,
      body: {
        model: this.config.model || "claude-3-5-haiku-latest",
        ...thinking.fields,
        ...(options.operation === "capture.summarize" && isMiniMaxM31FlashThinkingOnlyModel(this.config.model ?? "")
          ? { output_config: { effort: "low" } }
          : {}),
        ...(!thinking.enabled && !isAnthropicFixedTemperatureModel(this.config.model || "")
          ? { temperature: options.temperature ?? this.config.temperature }
          : {}),
        stream: false,
        ...(system ? { system } : {}),
        messages: messages
          .filter((message) => message.role !== "system")
          .map((message) => ({
            role: message.role === "assistant" ? "assistant" : "user",
            content: message.content
          })),
        ...(this.config.extraBody ?? {})
      }
    });
    const text = (response.content ?? [])
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text ?? "")
      .join("");
    this.recordTokenUsage(response, options);
    return { text, finishReason: normalizeFinishReason(response.stop_reason) };
  }

  private async completeBedrock(messages: LlmMessage[], options: LlmCompletionOptions): Promise<LlmCallResult> {
    if (!this.config.endpoint) {
      throw new Error("bedrock provider requires endpoint");
    }
    const base = trimTrailingSlash(this.config.endpoint);
    const modelName = this.config.model || "anthropic.claude-3-5-haiku-20241022-v1:0";
    const thinking = bedrockThinkingControl(
      modelName,
      resolveThinkingEnabled(this.config.enableThinking, options.thinkingMode)
    );
    const model = encodeURIComponent(modelName);
    const requestedMaxTokens = options.maxTokens ?? this.config.maxTokens;
    const maxTokens = thinking.enabled
      ? Math.max(requestedMaxTokens ?? 1200, ANTHROPIC_MIN_THINKING_OUTPUT_TOKENS)
      : requestedMaxTokens;
    const response = await postJsonWithRetry<BedrockResponse>({
      actualModelContext: this.config.actualModelContext,
      provider: "bedrock",
      operation: options.operation,
      model: this.config.model,
      url: `${base}/model/${model}/converse`,
      headers: {
        ...(this.config.apiKey ? { authorization: this.config.apiKey } : {}),
        ...this.providerHeaders(options)
      },
      timeoutMs: options.timeoutMs ?? this.config.timeoutMs,
      maxRetries: options.maxRetries ?? this.config.maxRetries,
      body: {
        system: messages
          .filter((message) => message.role === "system")
          .map((message) => ({ text: message.content })),
        messages: messages
          .filter((message) => message.role !== "system")
          .map((message) => ({
            role: message.role === "assistant" ? "assistant" : "user",
            content: [{ text: message.content }]
          })),
        inferenceConfig: {
          ...(!thinking.enabled && !isAnthropicFixedTemperatureModel(modelName)
            ? { temperature: options.temperature ?? this.config.temperature }
            : {}),
          maxTokens
        },
        ...thinking.fields,
        ...(this.config.extraBody ?? {})
      }
    });
    const text = response.output?.message?.content?.map((part) => part.text ?? "").join("");
    if (typeof text !== "string") {
      throw new Error("bedrock response missing output.message.content");
    }
    this.recordTokenUsage(response, options);
    return { text, finishReason: normalizeFinishReason(response.stopReason) };
  }

  private async completeHost(messages: LlmMessage[], options: LlmCompletionOptions): Promise<LlmCallResult> {
    if (!this.config.endpoint) {
      throw new Error("host provider requires endpoint");
    }
    const response = await postJsonWithRetry<HostResponse>({
      actualModelContext: this.config.actualModelContext,
      provider: "host",
      operation: options.operation,
      model: this.config.model,
      url: this.config.endpoint,
      headers: {
        ...bearer(this.config.apiKey),
        ...this.providerHeaders(options)
      },
      timeoutMs: options.timeoutMs ?? this.config.timeoutMs,
      maxRetries: options.maxRetries ?? this.config.maxRetries,
      body: {
        messages,
        operation: options.operation,
        temperature: options.temperature ?? this.config.temperature,
        maxTokens: options.maxTokens ?? this.config.maxTokens,
        enableThinking: resolveThinkingEnabled(this.config.enableThinking, options.thinkingMode),
        jsonMode: options.jsonMode ?? false,
        ...(this.config.extraBody ?? {})
      }
    });
    const text = response.text ?? response.content ?? response.output;
    if (typeof text !== "string") {
      throw new Error("host response missing text/content/output");
    }
    this.recordTokenUsage(response, options);
    return {
      text,
      finishReason: normalizeFinishReason(
        response.finishReason ?? response.finish_reason ?? response.stopReason
      )
    };
  }

  private recordTokenUsage(response: unknown, options: LlmCompletionOptions): void {
    if (!this.options.modelRole) {
      return;
    }

    this.usageRecorder.record({
      kind: this.options.modelRole,
      operation: options.operation,
      provider: this.config.sourceProvider ?? this.config.provider,
      model: this.config.model,
      endpoint: this.config.endpoint,
      actualModelContext: this.config.actualModelContext,
      usage: extractModelTokenUsage(response)
    });
  }
}

function requiresTextResponseFormat(error: unknown): boolean {
  if (!(error instanceof ModelHttpError) || (error.httpStatus !== 400 && error.httpStatus !== 422)) {
    return false;
  }
  const detail = error.detail.toLowerCase().replace(/['"`]/g, "");
  return /response[_ ]format(?:\.type)?/.test(detail)
    && detail.includes("json_schema")
    && /\btext\b/.test(detail);
}

// Both account routes use the smaller thinking-mode allowance. Keep the
// role's own (usually much smaller) evidence budget independent of this cap.
const ACCOUNT_CONTEXT_WINDOW = 1_000_000;
const ACCOUNT_INPUT_LIMIT = 983_616;
const ACCOUNT_OUTPUT_LIMIT = 131_072;

function assertInputFits(messages: LlmMessage[], config: LlmConfig, output?: number): void {
  const account = config.actualModelContext?.source === "account" ||
    (!config.actualModelContext && config.sourceProvider === MEMMY_ACCOUNT_PROVIDER);
  const window = Math.min(config.contextWindowTokens ?? Infinity, account ? ACCOUNT_CONTEXT_WINDOW : Infinity);
  const extra = config.extraBody;
  const reserved = Math.max(output ?? 0, ...[extra?.max_completion_tokens, extra?.max_tokens, extra?.max_output_tokens]
    .filter((n): n is number => typeof n === "number" && Number.isFinite(n)));
  const limit = Math.min(config.maxInputTokens ?? Infinity, account ? ACCOUNT_INPUT_LIMIT : Infinity,
    window - reserved - SUMMARY_CONTEXT_SAFETY_MARGIN);
  if (account && reserved > ACCOUNT_OUTPUT_LIMIT) {
    throw new ModelInputLimitError("Requested output exceeds the model output limit", reserved, ACCOUNT_OUTPUT_LIMIT);
  }
  if (!Number.isFinite(limit)) return;

  // cl100k is an estimate. Count template overhead and any provider-supplied
  // prompt fields as well. Most requests fit even at one token per UTF-8 byte.
  const parts = messages.map(message => message.content);
  for (const key of ["messages", "input", "system", "instructions", "tools", "response_format"]) {
    if (extra?.[key] !== undefined) parts.push(JSON.stringify(extra[key]));
  }
  let estimated = 4 * messages.length;
  if (parts.reduce((sum, part) => sum + Buffer.byteLength(part), estimated) <= limit) return;
  for (const part of parts) {
    // Bound tokenizer allocations even when a source document is enormous.
    for (let i = 0; i < part.length && estimated <= limit; i += 8192) {
      estimated += countSummaryTokens(part.slice(i, i + 8192));
    }
  }
  if (estimated > limit) throw new ModelInputLimitError("Model input exceeds the token budget", estimated, limit);
}

function constrainSummaryMessages(
  messages: LlmMessage[],
  outputTokens: number,
  fields: Record<string, unknown>,
  inputTokenBudget?: number
): LlmMessage[] {
  summaryEncoder ??= get_encoding("cl100k_base");
  const encoded = messages.map((message) => summaryEncoder!.encode(message.content, [], []));
  const inputTokens = encoded.reduce((total, tokens) => total + tokens.length, 0);
  // cl100k_base is an estimate for compatible providers. The margin also
  // reserves space for their chat template and special tokens.
  const budget = inputTokenBudget ?? Math.min(
    SUMMARY_INPUT_TOKEN_BUDGET,
    SUMMARY_CONTEXT_TOKEN_LIMIT - outputTokens - SUMMARY_CONTEXT_SAFETY_MARGIN
  );
  if (inputTokens <= budget) return messages;

  const systemTokens = encoded.reduce((total, tokens, index) =>
    total + (messages[index]!.role === "system" ? tokens.length : 0), 0);
  const contentCount = messages.filter((message) => message.role !== "system").length;
  const markerTokens = summaryEncoder.encode(SUMMARY_INPUT_TRUNCATION_MARKER, [], []).length + 2;
  if (systemTokens + contentCount * markerTokens > budget) {
    throw new ModelInputLimitError("Summary system instructions exceed the input token budget", systemTokens + contentCount * markerTokens, budget);
  }
  // Keep system instructions intact regardless of message order. Short
  // messages keep their contents; long evidence messages share the remainder.
  let remaining = budget - systemTokens;
  let remainingCount = contentCount;
  const result = [...messages];
  const contentIndices = messages.map((_message, index) => index)
    .filter((index) => messages[index]!.role !== "system")
    .sort((a, b) => encoded[a]!.length - encoded[b]!.length);
  for (const index of contentIndices) {
    const tokens = encoded[index]!;
    const limit = Math.floor(remaining / remainingCount);
    const content = tokens.length <= limit
      ? messages[index]!.content
      : truncateSummaryContent(tokens, limit, markerTokens);
    remaining -= summaryEncoder.encode(content, [], []).length;
    remainingCount -= 1;
    result[index] = { ...messages[index]!, content };
  }
  logger.warn("request.input_truncated", {
    ...fields,
    inputTokens,
    inputTokenBudget: budget,
    outputTokensReserved: outputTokens
  });
  return result;
}

function truncateSummaryContent(tokens: Uint32Array, budget: number, markerTokens: number): string {
  let keep = Math.max(0, budget - markerTokens);
  while (true) {
    const head = Math.ceil(keep / 2);
    const tail = keep - head;
    const content = decodeSummaryTokens(tokens.slice(0, head)) + SUMMARY_INPUT_TRUNCATION_MARKER +
      decodeSummaryTokens(tail > 0 ? tokens.slice(-tail) : tokens.slice(0, 0));
    const length = summaryEncoder!.encode(content, [], []).length;
    if (length <= budget) return content;
    keep = Math.max(0, keep - Math.max(1, length - budget));
  }
}

// Callers that fit their own input to a token budget count and cut with the
// same encoder and marker as the summary client, so the client keeps it intact.
export function countSummaryTokens(text: string): number {
  summaryEncoder ??= get_encoding("cl100k_base");
  return summaryEncoder.encode(text, [], []).length;
}

export function truncateSummaryTextMiddle(text: string, budget: number): string {
  summaryEncoder ??= get_encoding("cl100k_base");
  const tokens = summaryEncoder.encode(text, [], []);
  if (tokens.length <= budget) return text;
  const markerTokens = summaryEncoder.encode(SUMMARY_INPUT_TRUNCATION_MARKER, [], []).length + 2;
  return truncateSummaryContent(tokens, budget, markerTokens);
}

export const SUMMARY_TRUNCATION_MARKER = SUMMARY_INPUT_TRUNCATION_MARKER.trim();

function decodeSummaryTokens(tokens: Uint32Array): string {
  const bytes = summaryEncoder!.decode(tokens);
  let start = 0;
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start += 1;
  // A token can contain only part of a UTF-8 character. Streaming decoding
  // drops an incomplete trailing character without inserting U+FFFD.
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(start), { stream: true });
}

function openAiCompatibleThinkingControl(input: {
  vendor: string;
  endpoint: string;
  model: string;
  requested: boolean;
  memmyAccount?: boolean;
}): ThinkingControl {
  if (input.memmyAccount) {
    // The account gateway forwards to Bailian models whose switch field varies
    // by model family, and it does not translate between them.
    return {
      enabled: input.requested,
      fields: {
        enable_thinking: input.requested,
        thinking: { type: input.requested ? "enabled" : "disabled" }
      }
    };
  }
  const style = openAiCompatibleThinkingStyle(input.vendor, input.endpoint, input.model);
  const enabled = input.requested || isOpenAiCompatibleThinkingOnlyModel(input.vendor, input.endpoint, input.model);
  if (isAlwaysOnModelWithoutThinkingToggle(input.model)) {
    return { enabled: true, fields: {} };
  }
  switch (style) {
    case "reasoning_effort":
      return {
        enabled,
        fields: { reasoning_effort: enabled ? OPENAI_COMPAT_THINKING_EFFORT : "none" }
      };
    case "reasoning":
      return {
        enabled,
        fields: { reasoning: { effort: enabled ? OPENAI_COMPAT_THINKING_EFFORT : "none" } }
      };
    case "thinking_type":
      return { enabled, fields: { thinking: { type: enabled ? "enabled" : "disabled" } } };
    case "thinking_adaptive":
      return { enabled, fields: { thinking: { type: enabled ? "adaptive" : "disabled" } } };
    case "enable_thinking":
      return { enabled, fields: { enable_thinking: enabled } };
    case "minimax_direct":
      if (isMiniMaxM2ThinkingOnlyModel(input.model)) {
        return {
          enabled: true,
          fields: { reasoning_split: true }
        };
      }
      if (isMiniMaxM3Model(input.model)) {
        return {
          enabled,
          fields: {
            thinking: { type: enabled ? "adaptive" : "disabled" },
            ...(enabled ? { reasoning_split: true } : {})
          }
        };
      }
      return {
        enabled,
        fields: enabled ? { reasoning_split: true } : {}
      };
    case "none":
      return { enabled: false, fields: {} };
  }
}

type OpenAiCompatibleThinkingStyle =
  | "reasoning_effort"
  | "reasoning"
  | "thinking_type"
  | "thinking_adaptive"
  | "enable_thinking"
  | "minimax_direct"
  | "none";

function openAiCompatibleThinkingStyle(
  vendor: string,
  endpoint: string,
  model: string
): OpenAiCompatibleThinkingStyle {
  const haystack = `${endpoint} ${model}`.toLowerCase();
  const slug = modelSlug(model);
  if (haystack.includes("openrouter")) return "reasoning";
  if (isAlibabaCompatibleEndpoint(endpoint)) {
    return vendor === "minimax" || slug.includes("minimax") ? "thinking_adaptive" : "enable_thinking";
  }
  if (vendor === "qwen") return "enable_thinking";
  if (vendor === "minimax") return "minimax_direct";
  if (vendor === "baidu" && (slug.includes("ernie") || slug.includes("qwen"))) return "enable_thinking";
  if (["deepseek", "zhipu", "kimi", "baidu", "doubao", "xiaomi"].includes(vendor)) return "thinking_type";
  if (vendor === "openai_compatible" && isOpenAiReasoningModel(slug)) return "reasoning_effort";
  if (haystack.includes("dashscope") || haystack.includes("qwen")) return "enable_thinking";
  if (haystack.includes("minimax")) return "minimax_direct";
  if (haystack.includes("qianfan") && slug.includes("ernie")) return "enable_thinking";
  if (
    haystack.includes("volces") ||
    haystack.includes("volcengine") ||
    haystack.includes("byteplus") ||
    haystack.includes("deepseek") ||
    haystack.includes("bigmodel") ||
    haystack.includes("zhipu") ||
    haystack.includes("moonshot") ||
    haystack.includes("qianfan") ||
    haystack.includes("xiaomimimo") ||
    slug.includes("glm-") ||
    slug.includes("kimi-k2.5") ||
    slug.includes("kimi-k2.6") ||
    slug.includes("kimi-k2.7") ||
    slug.includes("k2.6-code-preview") ||
    slug.includes("mimo-v2")
  ) {
    return "thinking_type";
  }
  if (isOpenAiReasoningModel(slug)) return "reasoning_effort";
  return "none";
}

function shouldOmitOpenAiCompatibleTemperature(vendor: string, endpoint: string, model: string): boolean {
  const style = openAiCompatibleThinkingStyle(vendor, endpoint, model);
  return style === "reasoning_effort" || style === "reasoning";
}

function thinkingUsesEnableThinking(vendor: string, endpoint: string, model: string): boolean {
  return openAiCompatibleThinkingStyle(vendor, endpoint, model) === "enable_thinking";
}

function geminiThinkingControl(model: string, requested: boolean): ThinkingControl {
  const slug = modelSlug(model);
  if (/^gemini-3(?:[.-]|$)/.test(slug)) {
    return {
      enabled: true,
      fields: { thinkingConfig: { thinkingLevel: "high" } }
    };
  }
  if (slug.startsWith("gemini-2.5-pro")) {
    return {
      enabled: true,
      fields: { thinkingConfig: { thinkingBudget: GEMINI_THINKING_BUDGET_ENABLED } }
    };
  }
  if (slug.startsWith("gemini-2.5")) {
    return {
      enabled: requested,
      fields: {
        thinkingConfig: {
          thinkingBudget: requested ? GEMINI_THINKING_BUDGET_ENABLED : GEMINI_THINKING_BUDGET_DISABLED
        }
      }
    };
  }
  return { enabled: false, fields: {} };
}

function anthropicThinkingControl(model: string, requested: boolean, maxTokens: number): ThinkingControl {
  if (!isAnthropicThinkingCapableModel(model)) {
    return { enabled: false, fields: { max_tokens: maxTokens } };
  }
  const enabled = requested || isAnthropicAlwaysThinkingModel(model);
  if (!enabled) {
    return {
      enabled: false,
      fields: {
        max_tokens: maxTokens,
        thinking: { type: "disabled" }
      }
    };
  }
  if (isAnthropicAdaptiveThinkingModel(model)) {
    return {
      enabled: true,
      fields: {
        max_tokens: Math.max(maxTokens, ANTHROPIC_MIN_THINKING_OUTPUT_TOKENS),
        thinking: { type: "adaptive" },
        output_config: { effort: OPENAI_COMPAT_THINKING_EFFORT }
      }
    };
  }
  return {
    enabled: true,
    fields: {
      max_tokens: Math.max(maxTokens, ANTHROPIC_MIN_THINKING_OUTPUT_TOKENS),
      temperature: 1,
      thinking: {
        type: "enabled",
        budget_tokens: ANTHROPIC_THINKING_BUDGET_TOKENS
      }
    }
  };
}

function bedrockThinkingControl(model: string, requested: boolean): ThinkingControl {
  if (!isAnthropicThinkingCapableModel(model)) {
    return { enabled: false, fields: {} };
  }
  const enabled = requested || isBedrockAdaptiveOnlyModel(model);
  if (!enabled) {
    return {
      enabled: false,
      fields: {
        additionalModelRequestFields: { thinking: { type: "disabled" } }
      }
    };
  }
  if (isAnthropicAdaptiveThinkingModel(model)) {
    return {
      enabled: true,
      fields: {
        additionalModelRequestFields: {
          thinking: { type: "adaptive" },
          output_config: { effort: OPENAI_COMPAT_THINKING_EFFORT }
        }
      }
    };
  }
  return {
    enabled: true,
    fields: {
      additionalModelRequestFields: {
        thinking: {
          type: "enabled",
          budget_tokens: ANTHROPIC_THINKING_BUDGET_TOKENS
        }
      }
    }
  };
}

function isAnthropicThinkingCapableModel(model: string): boolean {
  const slug = modelSlug(model);
  return (
    slug.includes("claude-3-7") ||
    /claude-(?:opus|sonnet|haiku)?-?4(?:[.-]|$)/.test(slug) ||
    /claude-(?:opus|sonnet|haiku)?-?5(?:[.-]|$)/.test(slug) ||
    slug.includes("fable") ||
    slug.includes("mythos")
  );
}

function isAnthropicAdaptiveThinkingModel(model: string): boolean {
  const slug = modelSlug(model);
  return (
    slug.includes("4-6") ||
    slug.includes("4.6") ||
    slug.includes("4-7") ||
    slug.includes("4.7") ||
    slug.includes("4-8") ||
    slug.includes("4.8") ||
    /claude-(?:opus|sonnet|haiku)?-?5(?:[.-]|$)/.test(slug) ||
    slug.includes("fable") ||
    slug.includes("mythos")
  );
}

function isAnthropicAlwaysThinkingModel(model: string): boolean {
  const slug = modelSlug(model);
  return (
    slug.includes("fable") ||
    slug.includes("mythos")
  );
}

function isAnthropicFixedTemperatureModel(model: string): boolean {
  const slug = modelSlug(model);
  return isAnthropicAlwaysThinkingModel(model) ||
    /claude-sonnet-5(?:[.-]|$)/.test(slug) ||
    slug.includes("opus-4-7") ||
    slug.includes("opus-4.7") ||
    slug.includes("opus-4-8") ||
    slug.includes("opus-4.8");
}

function isBedrockAdaptiveOnlyModel(model: string): boolean {
  const slug = modelSlug(model);
  return isAnthropicAlwaysThinkingModel(model) ||
    slug.includes("opus-4-7") ||
    slug.includes("opus-4.7") ||
    slug.includes("opus-4-8") ||
    slug.includes("opus-4.8");
}

function isOpenAiCompatibleThinkingOnlyModel(vendor: string, endpoint: string, model: string): boolean {
  const slug = modelSlug(model);
  if (isOpenAiReasoningModel(slug) && !supportsOpenAiReasoningNone(slug)) return true;
  if (slug.includes("deepseek-r1") || slug.includes("deepseek-reasoner")) return true;
  if (slug.startsWith("kimi-k2.7-code")) return true;
  if (/^gemini-3(?:[.-]|$)/.test(slug) || slug.startsWith("gemini-2.5-pro")) return true;
  if (isAnthropicAlwaysThinkingModel(slug) || isMiniMaxM2ThinkingOnlyModel(slug)) return true;
  if (isMiniMaxM31FlashThinkingOnlyModel(slug)) return true;
  if (slug.startsWith("qwq") || (slug.includes("-thinking") && !slug.startsWith("ernie-"))) return true;
  if (slug === "qwen3.7-max-preview" || slug.includes("qwen3.7-max-2026-05-17")) return true;
  return vendor === "minimax" && endpoint.toLowerCase().includes("minimax.io") &&
    isMiniMaxM2ThinkingOnlyModel(model);
}

function isAlwaysOnModelWithoutThinkingToggle(model: string): boolean {
  const slug = modelSlug(model);
  return (
    slug.includes("deepseek-r1") ||
    slug.includes("deepseek-reasoner") ||
    slug.startsWith("kimi-k2.7-code") ||
    slug.startsWith("qwq") ||
    (slug.includes("-thinking") && !slug.startsWith("ernie-")) ||
    slug === "qwen3.7-max-preview" ||
    slug.includes("qwen3.7-max-2026-05-17")
  );
}

function supportsOpenAiReasoningNone(slug: string): boolean {
  const version = slug.match(/^gpt-(\d+)(?:\.(\d+))?/);
  if (!version) return false;
  const major = Number(version[1]);
  const minor = Number(version[2] ?? 0);
  return major > 5 || (major === 5 && minor >= 1);
}

function isMiniMaxM2ThinkingOnlyModel(model: string): boolean {
  return /^minimax-m2(?:[.\-]|$)/.test(modelSlug(model));
}

function isMiniMaxM3Model(model: string): boolean {
  return /^minimax-m3(?:[.\-]|$)/.test(modelSlug(model));
}

function isMiniMaxM31FlashThinkingOnlyModel(model: string): boolean {
  return /^minimax-m3[.\-]1-flash(?:[-:]|$)/.test(modelSlug(model));
}

// Custom presets can point at the account gateway under another provider name.
function isMemmyAccountEndpoint(endpoint: string): boolean {
  return endpoint.toLowerCase().includes(MEMMY_ACCOUNT_GATEWAY_PATH);
}

function isAlibabaCompatibleEndpoint(endpoint: string): boolean {
  const normalized = endpoint.toLowerCase();
  return normalized.includes("dashscope") ||
    normalized.includes("aliyuncs.com") ||
    normalized.includes("alibabacloud.com");
}

function resolveThinkingEnabled(
  configured: boolean,
  mode: LlmCompletionOptions["thinkingMode"]
): boolean {
  if (mode === "enabled") return true;
  if (mode === "disabled") return false;
  return configured;
}

function isKimiImmutableTemperatureModel(model: string): boolean {
  const slug = modelSlug(model);
  return (
    slug.includes("kimi-k2.5") ||
    slug.includes("kimi-k2.6") ||
    slug.includes("k2.6-code-preview") ||
    slug.startsWith("kimi-k2.7-code")
  );
}

function isOpenAiReasoningModel(slug: string): boolean {
  return /^(o[134]\b|o[134][.-]|gpt-[5-9]\b|gpt-[5-9][.-])/.test(slug);
}

function modelSlug(model: string): string {
  return model.trim().toLowerCase().split("/").at(-1) ?? model.trim().toLowerCase();
}

function jsonMessages(
  messages: LlmMessage[],
  previousError?: unknown,
  previousWasTruncated = false,
  previousRetryWasCapped = false
): LlmMessage[] {
  const hint = [
    "Return exactly one valid JSON object. Do not include markdown fences or explanatory text.",
    previousWasTruncated
      ? previousRetryWasCapped
        ? "The previous output was truncated. Shorten the JSON wording and number of items so the complete object fits within the reserved output budget. Preserve required fields and grounded evidence."
        : "The previous output was truncated. Return the complete object within the expanded output budget."
      : undefined,
    previousError ? `Previous JSON parse error: ${previousError instanceof Error ? previousError.message : String(previousError)}` : undefined
  ].filter(Boolean).join("\n");
  const system = messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n\n");
  return [
    { role: "system", content: system ? `${hint}\n\n${system}` : hint },
    ...messages.filter((message) => message.role !== "system")
  ];
}

function parseJsonObject(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i)?.[1]?.trim();
  const candidate = fenced ?? trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end < start) {
    throw new Error("LLM output does not contain a JSON object");
  }
  const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("LLM JSON output is not an object");
  }
  return parsed as Record<string, unknown>;
}

function doubleMaxTokens(value: number | undefined, limit = Number.MAX_SAFE_INTEGER): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
  const expanded = Math.min(limit, Math.max(1, Math.floor(value)) * 2);
  return expanded > value ? expanded : undefined;
}

function responsesFinishReason(status: string | undefined): LlmCallResult["finishReason"] {
  if (status === "completed") return "stop";
  if (status === "incomplete") return "length";
  if (status === "failed" || status === "cancelled") return "other";
  return normalizeFinishReason(status);
}

function normalizeFinishReason(value: string | undefined): LlmCallResult["finishReason"] {
  if (!value) return undefined;
  switch (value.trim().toLowerCase()) {
    case "stop":
    case "end_turn":
      return "stop";
    case "length":
    case "max_tokens":
    case "max_output_tokens":
      return "length";
    default:
      return "other";
  }
}

function looksLikeTruncatedJson(text: string, error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (/unexpected end|unterminated|end of json/iu.test(message)) return true;

  const start = text.indexOf("{");
  if (start < 0) return false;
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === "{" || char === "[") {
      stack.push(char);
    } else if (char === "}" && stack.at(-1) === "{") {
      stack.pop();
    } else if (char === "]" && stack.at(-1) === "[") {
      stack.pop();
    }
  }
  return inString || stack.length > 0;
}

function normalizeAnthropicEndpoint(value: string): string {
  const stripped = trimTrailingSlash(value);
  return stripped.endsWith("/v1/messages") ? stripped : `${stripped}/v1/messages`;
}
