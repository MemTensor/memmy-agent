import { z } from "zod";
import {
  EmbeddingInferenceInputSchema,
  type EmbeddingInferenceInput,
  type EmbeddingInferenceOutput,
  type ModelSelectionResolution
} from "@memmy/local-api-contracts";
import type { PluginHostServiceCall, PluginHostServiceInvoker } from "../adapters/outbound/plugin-runtime/index.js";

const MAX_INPUT_CHARACTERS = 200_000;
/**
 * Ceiling a plugin may ask for, sized for a reasoning model's own consumption.
 *
 * The answer is not all a caller pays for: asking the account gateway for a
 * list of two dozen records measured 5.8k reasoning tokens on top of 4.3k of
 * answer, so 8192 cut the answer off mid-object while nothing about the request
 * was unreasonable. A budget is a ceiling, not a reservation — an unused one
 * costs nothing.
 */
const MAX_OUTPUT_TOKENS = 32_768;
/**
 * Matches the budget an ordinary chat turn gets, for the same reason.
 *
 * A reasoning model spends this budget on its own reasoning before it writes
 * anything, so 2048 was not a smaller answer but an empty one: the reasoning
 * alone reached the ceiling and the response carried no content.
 */
const DEFAULT_OUTPUT_TOKENS = 4_096;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_ATTEMPTS = 2;

const ModelInferenceInputSchema = z.object({
  messages: z.array(z.object({
    role: z.enum(["system", "user", "assistant"]),
    content: z.string().min(1).max(MAX_INPUT_CHARACTERS)
  })).min(1).max(100),
  temperature: z.number().min(0).max(2).optional(),
  maxOutputTokens: z.number().int().positive().max(MAX_OUTPUT_TOKENS).optional(),
  responseFormat: z.enum(["text", "json"]).default("text"),
  timeoutMs: z.number().int().min(1_000).max(MAX_TIMEOUT_MS).optional(),
  thinkingMode: z.literal("disabled").optional(),
  thinkingBudgetTokens: z.number().int().min(1).max(8_192).optional(),
  maxAttempts: z.number().int().min(1).max(DEFAULT_MAX_ATTEMPTS).optional()
}).superRefine((input, context) => {
  const total = input.messages.reduce((sum, message) => sum + message.content.length, 0);
  if (total > MAX_INPUT_CHARACTERS) context.addIssue({ code: "custom", path: ["messages"], message: `Total message content exceeds ${MAX_INPUT_CHARACTERS} characters` });
});

export type PluginModelInferenceInput = z.input<typeof ModelInferenceInputSchema>;
export interface PluginModelInferenceResult {
  content: string;
  finishReason: string;
  usage: { inputTokens?: number; outputTokens?: number; totalTokens?: number; reasoningTokens?: number };
  model: { provider: string; model: string };
}

export interface CreatePluginModelInferenceServiceOptions {
  /** Resolves the model preset the calling plugin is allowed to reach, honouring its manifest model policy. */
  resolveModel: (pluginId: string, requestedPreset?: string) => Promise<ModelSelectionResolution | null>;
  embeddingInference?: (input: EmbeddingInferenceInput, options?: { signal?: AbortSignal }) => Promise<EmbeddingInferenceOutput>;
  fetch?: typeof fetch;
  timeoutMs?: number;
  maxAttempts?: number;
  retryBaseDelayMs?: number;
}

export function createPluginModelInferenceService(options: CreatePluginModelInferenceServiceOptions): PluginHostServiceInvoker {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  return {
    async invoke(call) {
      throwIfCallerAborted(call.signal);
      if (call.service === "embedding-inference") {
        if (!options.embeddingInference) {
          throw serviceError("embedding_unavailable", "The current embedding model is not available to plugins", false);
        }
        const input = EmbeddingInferenceInputSchema.parse(call.input);
        try {
          return await raceWithAbort(options.embeddingInference(input, { signal: call.signal }), call.signal);
        } catch (error) {
          if (hasServiceErrorCode(error)) throw error;
          throw serviceError(
            "embedding_inference_failed",
            error instanceof Error ? error.message : "Embedding inference failed",
            true
          );
        }
      }
      if (call.service !== "model-inference") throw serviceError("host_service_unavailable", `Unknown Host service: ${call.service}`, false);
      const input = ModelInferenceInputSchema.parse(call.input);
      const selectionController = new AbortController();
      const selectionSignal = call.signal ? AbortSignal.any([call.signal, selectionController.signal]) : selectionController.signal;
      const selectionTimer = setTimeout(() => selectionController.abort(), Math.min(deadlineTimeout(call, options.timeoutMs ?? input.timeoutMs ?? DEFAULT_TIMEOUT_MS), input.timeoutMs ?? DEFAULT_TIMEOUT_MS));
      let resolved: ModelSelectionResolution | null;
      try {
        resolved = await raceWithAbort(options.resolveModel(call.pluginId, call.modelPreset), selectionSignal);
      } catch (error) {
        if (call.signal?.aborted) throw cancelledError();
        if (selectionController.signal.aborted) throw serviceError("model_inference_timeout", "Model selection timed out before a request was sent", true);
        throw error;
      } finally { clearTimeout(selectionTimer); }
      if (!resolved?.ok) throw serviceError("model_unavailable", "The current user model is not configured or available", false);
      const configuredAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
      const maxAttempts = input.maxAttempts === undefined ? configuredAttempts : Math.min(configuredAttempts, input.maxAttempts);
      let lastError: unknown;
      let attemptInput = input;
      let remainingAttempts = maxAttempts;
      let usedJsonCompatibilityFallback = false;
      while (remainingAttempts > 0) {
        remainingAttempts -= 1;
        try {
          throwIfCallerAborted(call.signal);
          const timeoutMs = Math.min(
            deadlineTimeout(call, options.timeoutMs ?? attemptInput.timeoutMs ?? DEFAULT_TIMEOUT_MS),
            attemptInput.timeoutMs ?? DEFAULT_TIMEOUT_MS
          );
          return await infer(resolved, attemptInput, input.responseFormat, fetchImpl, timeoutMs, call);
        } catch (error) {
          lastError = error;
          // Some OpenAI-compatible gateways occasionally return an empty choice
          // when response_format=json_object is requested. The prompt still asks
          // for JSON, so retrying without the transport-level JSON constraint is
          // a safe, single compatibility fallback. It is transport negotiation,
          // so it remains available even when the plugin disables ordinary retries.
          const canUseJsonFallback = !usedJsonCompatibilityFallback
            && serviceErrorCode(error) === "model_empty_response"
            && attemptInput.responseFormat === "json";
          if (canUseJsonFallback) {
            usedJsonCompatibilityFallback = true;
            attemptInput = { ...attemptInput, responseFormat: "text" };
            remainingAttempts += 1;
          } else if (remainingAttempts <= 0 || !isRetryableServiceError(error)) {
            throw error;
          }
          const baseDelayMs = Math.max(0, Math.min(30_000, options.retryBaseDelayMs ?? 250));
          const attemptsUsed = maxAttempts - remainingAttempts;
          const exponentialDelayMs = baseDelayMs * (2 ** Math.max(0, attemptsUsed - 1));
          const jitterMs = baseDelayMs > 0 ? Math.floor(Math.random() * Math.max(1, baseDelayMs * 0.2)) : 0;
          await abortableDelay(exponentialDelayMs + jitterMs, call.signal);
        }
      }
      throw lastError;
    }
  };
}

/** Throws the terminal quota error when an account gateway body reports used-up quota (40308, legacy 40309). */
function throwIfMemmyAccountQuotaExhausted(body: unknown): void {
  const envelope = record(body);
  const error = record(envelope.error);
  const code = String(error.memmy_code ?? envelope.memmy_code ?? envelope.code ?? error.code ?? "");
  if (code === "40308" || code === "40309" || error.type === "insufficient_quota") {
    throw serviceError("model_quota_exhausted", "Account Agent token quota is insufficient; replenish quota before resuming the saved task", false);
  }
}

function parseJsonOrUndefined(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

async function infer(
  resolved: Extract<ModelSelectionResolution, { ok: true }>,
  input: z.output<typeof ModelInferenceInputSchema>,
  /** What the plugin asked for, which the JSON compatibility fallback rewrites below. */
  requestedFormat: z.output<typeof ModelInferenceInputSchema>["responseFormat"],
  fetchImpl: typeof fetch,
  timeoutMs: number,
  call: PluginHostServiceCall
): Promise<PluginModelInferenceResult> {
  const callerSignal = call.signal;
  const protocol = resolved.context.protocol;
  const maxTokens = input.maxOutputTokens ?? DEFAULT_OUTPUT_TOKENS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const abortFromCaller = () => controller.abort(callerSignal?.reason);
  callerSignal?.addEventListener("abort", abortFromCaller, { once: true });
  try {
    throwIfCallerAborted(callerSignal);
    const request = requestForProtocol(resolved, input, maxTokens, controller.signal, call);
    // AbortSignal alone does not settle a transport that ignores cancellation.
    const response = await raceWithAbort(fetchImpl(request.url, request.init), controller.signal);
    if (!response.ok) {
      // Keep accepting non-2xx quota envelopes as well as the compatibility
      // HTTP 200 form below, so either gateway/client release order stays safe.
      if (protocol === "memmy-account") {
        throwIfMemmyAccountQuotaExhausted(await response.text().then(parseJsonOrUndefined, () => undefined));
      }
      const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      throw serviceError("model_inference_failed", `Current user model returned HTTP ${response.status}`, retryable);
    }
    // Not every 200 carries JSON: the account gateway answers a bare
    // `stream timeout` when its own upstream stalls, which parses to a
    // SyntaxError that says nothing about the model and retries nothing. It is
    // a transient upstream failure, so it is named and retried as one.
    const raw = await raceWithAbort(response.text(), controller.signal);
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      throw serviceError(
        "model_inference_failed",
        `Current user model returned a non-JSON body: ${raw.trim().slice(0, 200) || "(empty)"}`,
        true
      );
    }
    if (protocol === "memmy-account") throwIfMemmyAccountQuotaExhausted(body);
    const parsed = extractResponse(protocol, body);
    // An exhausted budget surfaces two ways, and a reasoning model reaches it
    // before writing anything: no content at all, or content cut mid-object.
    // Both are the same problem and no retry can fix either, so they are named
    // as the ceiling. Reported against what the plugin asked for rather than
    // the current attempt, because the fallback below rewrites the format and
    // would otherwise hand a half-written body back as if it were the answer.
    // Text callers keep a partial answer plus the finish reason to judge it by.
    if (isTruncated(parsed.finishReason) && (!parsed.content.trim() || requestedFormat === "json")) {
      throw serviceError(
        "model_response_truncated",
        `Model output was truncated after reaching this request's ${maxTokens}-token output budget (maxOutputTokens), not the user's global model setting; finishReason=${parsed.finishReason}; contentCharacters=${parsed.content.length}; outputTokens=${parsed.usage.outputTokens ?? "unknown"}; reasoningTokens=${parsed.usage.reasoningTokens ?? "unknown"}; thinkingStrategy=${input.thinkingMode === "disabled" ? thinkingStrategyFor(resolved) : "inherit"}`,
        false
      );
    }
    if (!parsed.content.trim()) throw serviceError("model_empty_response", "Current user model returned no content", true);
    return { ...parsed, model: { provider: resolved.context.provider, model: protocol === "memmy-account" && typeof record(body).model === "string"
      ? String(record(body).model) : resolved.context.model } };
  } catch (error) {
    if (callerSignal?.aborted) throw cancelledError();
    if (controller.signal.aborted) throw serviceError("model_inference_timeout", `Current user model request timed out after ${timeoutMs}ms; provider=${resolved.context.provider}; model=${resolved.context.model}; inputCharacters=${input.messages.reduce((sum, message) => sum + message.content.length, 0)}; maxOutputTokens=${maxTokens}; thinkingMode=${input.thinkingMode ?? "inherit"}`, true);
    throw error;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", abortFromCaller);
  }
}

function abortableDelay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (milliseconds <= 0) return Promise.resolve();
  throwIfCallerAborted(signal);
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      reject(cancelledError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function raceWithAbort<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  throwIfCallerAborted(signal);
  if (!signal) return operation;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(cancelledError());
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function throwIfCallerAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw cancelledError();
}

function cancelledError(): Error {
  return serviceError("plugin_call_cancelled", "The owning plugin call was cancelled", false);
}

function requestForProtocol(
  resolved: Extract<ModelSelectionResolution, { ok: true }>,
  input: z.output<typeof ModelInferenceInputSchema>,
  maxTokens: number,
  signal: AbortSignal,
  call: PluginHostServiceCall
): { url: string; init: RequestInit } {
  const { context, provider } = resolved;
  const { billingTurn } = call;
  const headers = { "content-type": "application/json", ...(provider.extraHeaders ?? {}),
    ...(call.pluginId === "literature-review" && context.protocol === "memmy-account" && context.model === "agent_chat"
      ? { "X-Agent-Task": "literature-review" } : {}) };
  const common = { method: "POST", signal };
  const disableThinking = input.thinkingMode === "disabled";
  const thinkingStrategy = disableThinking ? thinkingStrategyFor(resolved) : "inherit";
  if (context.protocol === "anthropic-messages") {
    const system = input.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n\n");
    const extraBody = thinkingStrategy === "anthropic-disabled"
      ? withoutThinkingDefaults(provider.extraBody)
      : { ...(provider.extraBody ?? {}) };
    return {
      url: endpoint(provider.apiBase, "/v1/messages"),
      init: { ...common, headers: { ...headers, "x-api-key": provider.apiKey ?? "", "anthropic-version": "2023-06-01" }, body: JSON.stringify({
        model: context.model, ...(system ? { system } : {}), messages: input.messages.filter((message) => message.role !== "system"),
        max_tokens: maxTokens, temperature: input.temperature ?? 0.2, ...extraBody,
        ...(thinkingStrategy === "anthropic-disabled" ? { thinking: { type: "disabled" } } : {})
      }) }
    };
  }
  if (context.protocol === "gemini-generate-content") {
    const url = new URL(endpoint(provider.apiBase, `/v1beta/models/${encodeURIComponent(context.model)}:generateContent`));
    if (provider.apiKey) url.searchParams.set("key", provider.apiKey);
    const system = input.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n\n");
    const extraBody = { ...(provider.extraBody ?? {}) };
    const configuredGeneration = thinkingStrategy === "gemini-budget-zero" ? { ...record(extraBody.generationConfig) } : {};
    if (thinkingStrategy === "gemini-budget-zero") {
      delete configuredGeneration.thinkingConfig;
      delete extraBody.generationConfig;
    }
    return {
      url: url.href,
      init: { ...common, headers, body: JSON.stringify({
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        contents: input.messages.filter((message) => message.role !== "system").map((message) => ({ role: message.role === "assistant" ? "model" : "user", parts: [{ text: message.content }] })),
        generationConfig: {
          ...configuredGeneration,
          maxOutputTokens: maxTokens,
          temperature: input.temperature ?? 0.2,
          ...(input.responseFormat === "json" ? { responseMimeType: "application/json" } : {}),
          ...(thinkingStrategy === "gemini-budget-zero" ? { thinkingConfig: { thinkingBudget: 0 } } : {})
        },
        ...extraBody
      }) }
    };
  }
  if (context.protocol === "openai-responses") {
    const extraBody = thinkingStrategy === "reasoning-none"
      ? withoutThinkingDefaults(provider.extraBody)
      : { ...(provider.extraBody ?? {}) };
    return {
      url: endpoint(provider.apiBase, "/v1/responses"),
      init: { ...common, headers: { ...headers, authorization: `Bearer ${provider.apiKey ?? ""}` }, body: JSON.stringify({
        model: context.model, input: input.messages, max_output_tokens: maxTokens,
        ...(input.temperature !== undefined && !isOpenAiReasoningModel(modelSlug(context.model)) ? { temperature: input.temperature } : {}),
        ...extraBody,
        ...(thinkingStrategy === "reasoning-none" ? { reasoning: { effort: "none" } } : {})
      }) }
    };
  }
  // Translate the plugin-level intent into the selected endpoint's wire format.
  // Unknown and always-on models receive no vendor-specific field.
  const extraBody = disableThinking && thinkingStrategy !== "omit"
    ? withoutThinkingDefaults(provider.extraBody)
    : { ...(provider.extraBody ?? {}) };
  const supportsQwenBudget = /^qwen3\.(?:[5-9]|[1-9]\d+)-(?:flash|plus|max)(?:$|-)/iu.test(context.model)
    && !/^qwen3\.[56]-max(?:$|-)/iu.test(context.model);
  const boundedQwen = !disableThinking && input.thinkingBudgetTokens !== undefined && supportsQwenBudget;
  let tokenLimits: Record<string, unknown> = { max_tokens: maxTokens };
  if (disableThinking) {
    if (thinkingStrategy === "enable-thinking-false" && extraBody.chat_template_kwargs && typeof extraBody.chat_template_kwargs === "object") {
      extraBody.chat_template_kwargs = { ...record(extraBody.chat_template_kwargs), enable_thinking: false };
    }
    tokenLimits = {
      ...thinkingFields(thinkingStrategy),
      ...(usesMaxCompletionTokens(thinkingStrategy, context.model)
        ? { max_completion_tokens: maxTokens }
        : { max_tokens: maxTokens })
    };
  } else if (boundedQwen) {
    delete extraBody.reasoning_effort;
    delete extraBody.thinking_budget;
    delete extraBody.max_tokens;
    delete extraBody.max_completion_tokens;
    tokenLimits = {
      thinking_budget: input.thinkingBudgetTokens,
      max_completion_tokens: maxTokens + input.thinkingBudgetTokens!
    };
  }
  return {
    url: endpoint(provider.apiBase, "/v1/chat/completions"),
    init: { ...common, headers: { ...headers, authorization: `Bearer ${provider.apiKey ?? ""}` }, body: JSON.stringify({
      model: context.model, messages: input.messages, ...tokenLimits,
      ...(!isOpenAiReasoningModel(modelSlug(context.model)) ? { temperature: input.temperature ?? 0.2 } : {}),
      ...(input.responseFormat === "json" ? { response_format: { type: "json_object" } } : {}), ...extraBody,
      ...(context.protocol === "memmy-account" && billingTurn ? { billingTurn } : {})
    }) }
  };
}

type ThinkingStrategy =
  | "inherit"
  | "omit"
  | "anthropic-disabled"
  | "gemini-budget-zero"
  | "reasoning-effort-none"
  | "reasoning-none"
  | "thinking-type-disabled"
  | "thinking-adaptive-disabled"
  | "enable-thinking-false";

function thinkingStrategyFor(
  resolved: Extract<ModelSelectionResolution, { ok: true }>
): ThinkingStrategy {
  const { context, provider } = resolved;
  const slug = modelSlug(context.model);
  if (context.protocol === "anthropic-messages") {
    return isAnthropicThinkingCapableModel(slug) && !isAlwaysOnThinkingModel(slug)
      ? "anthropic-disabled"
      : "omit";
  }
  if (context.protocol === "gemini-generate-content") {
    return /^gemini-2\.5(?!-pro)(?:[.-]|$)/u.test(slug) ? "gemini-budget-zero" : "omit";
  }
  if (context.protocol === "openai-responses") {
    return isOpenAiReasoningModel(slug) && supportsOpenAiReasoningNone(slug)
      ? "reasoning-none"
      : "omit";
  }
  // Match ordinary account chat's explicit non-thinking contract for the legacy
  // alias (providers/memmy-account.ts). Vendor detection cannot identify this
  // opaque name; silently omitting the switch lets reasoning consume a plugin's
  // answer-sized budget before any prose is returned.
  if (context.protocol === "memmy-account" && slug === "agent_chat") return "enable-thinking-false";
  if (context.protocol !== "openai-chat-completions" && context.protocol !== "memmy-account") return "omit";
  return openAiChatThinkingStrategy(context.provider, provider.apiBase, slug);
}

function openAiChatThinkingStrategy(vendorValue: string, endpointValue: string, slug: string): ThinkingStrategy {
  if (isAlwaysOnThinkingModel(slug)) return "omit";
  const vendor = vendorValue.trim().toLowerCase();
  const endpoint = endpointValue.trim().toLowerCase();
  const haystack = `${vendor} ${endpoint} ${slug}`;
  if (haystack.includes("openrouter")) return "reasoning-none";
  if (isAlibabaCompatibleEndpoint(endpoint)) {
    return vendor === "minimax" || slug.includes("minimax")
      ? "thinking-adaptive-disabled"
      : "enable-thinking-false";
  }
  if (vendor === "qwen" || vendor === "dashscope") return "enable-thinking-false";
  if (vendor === "minimax") {
    return /^minimax-m3(?:[.-]|$)/u.test(slug) ? "thinking-adaptive-disabled" : "omit";
  }
  if ((vendor === "baidu" || vendor === "qianfan") && (slug.includes("ernie") || slug.includes("qwen"))) {
    return "enable-thinking-false";
  }
  if (["deepseek", "zhipu", "kimi", "moonshot", "baidu", "qianfan", "doubao", "volcengine"].includes(vendor)) {
    return "thinking-type-disabled";
  }
  if (
    haystack.includes("dashscope") ||
    haystack.includes("qwen")
  ) {
    return "enable-thinking-false";
  }
  if (haystack.includes("minimax")) return /^minimax-m3(?:[.-]|$)/u.test(slug) ? "thinking-adaptive-disabled" : "omit";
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
    return "thinking-type-disabled";
  }
  if (isOpenAiReasoningModel(slug) && supportsOpenAiReasoningNone(slug)) return "reasoning-effort-none";
  return "omit";
}

function thinkingFields(strategy: ThinkingStrategy): Record<string, unknown> {
  switch (strategy) {
    case "reasoning-effort-none": return { reasoning_effort: "none" };
    case "reasoning-none": return { reasoning: { effort: "none" } };
    case "thinking-type-disabled": return { thinking: { type: "disabled" } };
    case "thinking-adaptive-disabled": return { thinking: { type: "disabled" } };
    case "enable-thinking-false": return { enable_thinking: false };
    default: return {};
  }
}

function withoutThinkingDefaults(value: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> {
  const result = { ...(value ?? {}) };
  for (const key of [
    "reasoning_effort", "reasoning", "thinking_budget", "thinking",
    "enable_thinking", "reasoning_split", "output_config",
    "max_tokens", "max_completion_tokens", "max_output_tokens"
  ]) delete result[key];
  if (result.chat_template_kwargs && typeof result.chat_template_kwargs === "object") {
    const template = { ...record(result.chat_template_kwargs) };
    delete template.enable_thinking;
    result.chat_template_kwargs = template;
  }
  return result;
}

function usesMaxCompletionTokens(strategy: ThinkingStrategy, model: string): boolean {
  return strategy === "reasoning-effort-none"
    || (strategy === "enable-thinking-false"
      && /^qwen3\.(?:[5-9]|[1-9]\d+)-(?:flash|plus|max)(?:$|-)/iu.test(model)
      && !/^qwen3\.[56]-max(?:$|-)/iu.test(model));
}

function isAlibabaCompatibleEndpoint(endpoint: string): boolean {
  return endpoint.includes("dashscope") || endpoint.includes("aliyuncs.com") || endpoint.includes("alibabacloud.com");
}

function isOpenAiReasoningModel(slug: string): boolean {
  return /^(o[134]\b|o[134][.-]|gpt-[5-9]\b|gpt-[5-9][.-])/u.test(slug);
}

function supportsOpenAiReasoningNone(slug: string): boolean {
  const version = slug.match(/^gpt-(\d+)(?:\.(\d+))?/u);
  if (!version) return false;
  const major = Number(version[1]);
  const minor = Number(version[2] ?? 0);
  return major > 5 || (major === 5 && minor >= 1);
}

function isAnthropicThinkingCapableModel(slug: string): boolean {
  return slug.includes("claude-3-7")
    || /claude-(?:opus|sonnet|haiku)?-?4(?:[.-]|$)/u.test(slug)
    || /claude-(?:opus|sonnet|haiku)?-?5(?:[.-]|$)/u.test(slug)
    || slug.includes("fable")
    || slug.includes("mythos");
}

function isAlwaysOnThinkingModel(slug: string): boolean {
  return slug.includes("deepseek-r1")
    || slug.includes("deepseek-reasoner")
    || slug.startsWith("kimi-k2.7-code")
    || slug.startsWith("qwq")
    || (slug.includes("-thinking") && !slug.startsWith("ernie-"))
    || /^qwen3\.[56]-max(?:$|-)/u.test(slug)
    || slug === "qwen3.7-max-preview"
    || slug.includes("qwen3.7-max-2026-05-17")
    || /^minimax-m2(?:[.-]|$)/u.test(slug)
    || slug.includes("fable")
    || slug.includes("mythos");
}

function modelSlug(model: string): string {
  return model.trim().toLowerCase().split("/").at(-1) ?? model.trim().toLowerCase();
}

function extractResponse(protocol: string, value: unknown): Omit<PluginModelInferenceResult, "model"> {
  const body = record(value);
  if (protocol === "anthropic-messages") {
    const content = Array.isArray(body.content) ? body.content.map(record).filter((item) => item.type === "text").map((item) => string(item.text)).join("") : "";
    return { content, finishReason: string(body.stop_reason) || "stop", usage: usage(body.usage, "input_tokens", "output_tokens") };
  }
  if (protocol === "gemini-generate-content") {
    const candidates = Array.isArray(body.candidates) ? body.candidates.map(record) : [];
    const parts = Array.isArray(record(candidates[0]?.content).parts) ? (record(candidates[0]?.content).parts as unknown[]).map(record) : [];
    return { content: parts.map((part) => string(part.text)).join(""), finishReason: string(candidates[0]?.finishReason) || "stop", usage: usage(body.usageMetadata, "promptTokenCount", "candidatesTokenCount", "totalTokenCount") };
  }
  if (protocol === "openai-responses") {
    const output = Array.isArray(body.output) ? body.output.map(record) : [];
    const content = output.flatMap((item) => Array.isArray(item.content) ? (item.content as unknown[]).map(record) : []).filter((item) => item.type === "output_text").map((item) => string(item.text)).join("");
    return { content: string(body.output_text) || content, finishReason: string(body.status) || "completed", usage: usage(body.usage, "input_tokens", "output_tokens", "total_tokens") };
  }
  const choice = Array.isArray(body.choices) ? record(body.choices[0]) : {};
  const reasoningTokens = numeric(record(record(body.usage).completion_tokens_details).reasoning_tokens);
  return { content: string(record(choice.message).content), finishReason: string(choice.finish_reason) || "stop", usage: {
    ...usage(body.usage, "prompt_tokens", "completion_tokens", "total_tokens"),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {})
  } };
}

/** Recognises each protocol's way of saying the output hit the token ceiling. */
function isTruncated(finishReason: string): boolean {
  const reason = finishReason.trim().toLowerCase();
  return reason === "length" || reason === "max_tokens" || reason === "incomplete";
}

function endpoint(base: string, suffix: string): string {
  const normalized = base.replace(/\/+$/, "");
  if (normalized.endsWith(suffix)) return normalized;
  const versioned = suffix.match(/^\/(v\d+(?:beta\d*)?)(\/.*)$/u);
  if (versioned && normalized.endsWith(`/${versioned[1]}`)) return `${normalized}${versioned[2]}`;
  return `${normalized}${suffix}`;
}

function usage(value: unknown, inputKey: string, outputKey: string, totalKey?: string): PluginModelInferenceResult["usage"] {
  const source = record(value); const inputTokens = numeric(source[inputKey]); const outputTokens = numeric(source[outputKey]); const totalTokens = numeric(totalKey ? source[totalKey] : undefined) ?? (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined);
  return { ...(inputTokens !== undefined ? { inputTokens } : {}), ...(outputTokens !== undefined ? { outputTokens } : {}), ...(totalTokens !== undefined ? { totalTokens } : {}) };
}

function deadlineTimeout(call: PluginHostServiceCall, fallback: number): number {
  if (!call.deadline) return fallback;
  return Math.max(1, Math.min(fallback, Date.parse(call.deadline) - Date.now()));
}
function serviceError(code: string, message: string, retryable: boolean): Error { return Object.assign(new Error(message), { code, retryable }); }
function hasServiceErrorCode(error: unknown): error is Error & { code: string; retryable?: boolean } {
  return error instanceof Error && typeof (error as Error & { code?: unknown }).code === "string";
}
function isRetryableServiceError(error: unknown): error is Error & { retryable: true } {
  return error instanceof Error && (error as Error & { retryable?: unknown }).retryable === true;
}
function serviceErrorCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as Error & { code?: string }).code : undefined;
}
function record(value: unknown): Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function string(value: unknown): string { return typeof value === "string" ? value : ""; }
function numeric(value: unknown): number | undefined { return typeof value === "number" && Number.isFinite(value) ? value : undefined; }
