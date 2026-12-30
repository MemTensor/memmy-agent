import { AccountModelPausedError, beginAccountSend, type AccountHold } from "./account-gate.js";
import { creditFailure } from "./credit-failure.js";
import { acceptsModelStep, checkModelSend, interactiveModelSignal, isBackgroundModelRequest } from "./request-scope.js";
import { ModelExecutionInterruptedError, modelExecutionContinuity } from "./execution-continuity.js";
import { creditCheckpoint } from "./credit-checkpoint.js";
import { createMemoryLogger, memoryErrorFields } from "../logging/logger.js";
import { assertCurrentJobLease } from "../storage/job-lease-context.js";
import type { ActualModelContext } from "../contracts/index.js";

const logger = createMemoryLogger("model-http");

/** Only the per-attempt timer creates this error. Keep AbortError for existing HTTP retry and metrics. */
export class ModelRequestTimeoutError extends DOMException {
  constructor(readonly timeoutMs: number, readonly phase: "headers" | "body") {
    super("This operation was aborted", "AbortError");
  }
}

export class ModelInputLimitError extends Error {
  override readonly name: string = "ModelInputLimitError";

  constructor(message: string, readonly estimatedInput?: number, readonly limit?: number) {
    super(message);
  }
}

export type ModelErrorCategory =
  | "authentication_required"
  | "permission_denied"
  | "quota_exhausted"
  | "rate_limited"
  | "invalid_model_request"
  | "provider_server_error";

export type ProviderBusinessEnvelope = "memmy_account";

export class ModelHttpError extends Error {
  override readonly name = "ModelHttpError";

  constructor(
    message: string,
    readonly provider: string,
    readonly httpStatus: number,
    readonly errorCode: string | undefined,
    readonly detail: string,
    readonly actualModelContext?: Readonly<ActualModelContext>,
    readonly errorType?: string,
    readonly errorCategory?: ModelErrorCategory
  ) {
    super(message);
  }
}

/** Credit failures must reach the job owner before any retry or fallback model call. */
export function modelCreditFailure(error: unknown) {
  if (!(error instanceof ModelHttpError)) return error instanceof Error ? creditFailure(undefined, error.message) : undefined;
  const code = error.errorCode?.toUpperCase();
  // A generic account envelope may hide the real business code. An explicit
  // unrelated provider error must not be reclassified from arbitrary prose.
  const generic = !code || code === "40000" || code === "INVALID_MODEL_REQUEST" || error.errorCategory === "invalid_model_request";
  return creditFailure(code, generic ? [error.message, error.detail].join(" ") : undefined);
}

export function isCreditModelError(error: unknown): boolean {
  if (modelCreditFailure(error)) return true;
  if (error instanceof ModelHttpError && error.errorCode !== undefined) {
    return error.errorCode === "40308" || error.errorCode === "40309";
  }
  return error instanceof Error && /\b(?:40308|40309)\b/.test(error.message);
}

export function isProviderInputLimit(error: ModelHttpError): boolean {
  const code = error.errorCode?.toUpperCase();
  if (code === "CONTEXT_LENGTH_EXCEEDED" || code === "CREDIT_CONTENT_TOO_LARGE") return true;
  return error.httpStatus === 400 && !modelCreditFailure(error) &&
    /maximum.{0,40}(?:input|context).{0,40}(?:length|tokens?)|input.{0,40}(?:too long|token limit)|too many tokens/i
      .test([error.message, error.detail].join("\n"));
}

/** A different provider, degraded prompt or outer retry must not bypass a terminal rejection. */
export function shouldStopModelFallback(error: unknown): boolean {
  return isCreditModelError(error) || error instanceof ModelInputLimitError || error instanceof AccountModelPausedError ||
    (error instanceof ModelHttpError && (
      isProviderInputLimit(error) || accountFailureReason(error) !== undefined
    ));
}

export async function postJsonWithRetry<T>(
  input: {
    provider: string;
    operation?: string;
    model?: string;
    url: string;
    headers?: Record<string, string>;
    body: unknown;
    timeoutMs: number;
    maxRetries: number;
    actualModelContext?: Readonly<ActualModelContext>;
    businessEnvelope?: ProviderBusinessEnvelope;
    validateAccountResponse?: (result: T) => void;
  }
): Promise<T> {
  const requestSignal = interactiveModelSignal();
  requestSignal?.throwIfAborted();
  const checkpoint = creditCheckpoint(input.operation, input.body);
  const completed = checkpoint?.read();
  if (completed !== undefined && checkpoint && acceptsModelStep(checkpoint.key)) return completed as T;
  if (isBackgroundModelRequest()) await modelExecutionContinuity.waitForBackgroundAdmission();
  const executionAbort = new AbortController();
  const execution = modelExecutionContinuity.watch(error => executionAbort.abort(error));
  const signal = requestSignal ? AbortSignal.any([requestSignal, executionAbort.signal]) : executionAbort.signal;
  try {
    return await postJsonAttempts<T>(input, signal, execution.interruption, checkpoint);
  } catch (error) {
    if (error instanceof ModelExecutionInterruptedError && input.actualModelContext) {
      Object.assign(error, { actualModelContext: input.actualModelContext });
    }
    throw error;
  } finally {
    execution.dispose();
  }
}

async function postJsonAttempts<T>(
  input: Parameters<typeof postJsonWithRetry<T>>[0],
  signal: AbortSignal,
  interruption: () => ModelExecutionInterruptedError | undefined,
  checkpoint: ReturnType<typeof creditCheckpoint>
): Promise<T> {
  let lastError: unknown;
  const maxRetries = interactiveModelSignal() ? Math.min(1, input.maxRetries) : input.maxRetries;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    interactiveModelSignal()?.throwIfAborted();
    const interrupted = interruption();
    if (interrupted) throw interrupted;
    // Background admission or retry backoff can outlive the originating claim.
    assertCurrentJobLease();
    checkModelSend(input.actualModelContext?.source === "account", checkpoint?.key);
    const account = input.actualModelContext?.source === "account";
    const finish = account ? beginAccountSend() : undefined;
    if (account && checkpoint?.beforeAccountSend) {
      // Keep local write failures out of the uncertain HTTP response path.
      try {
        checkpoint.beforeAccountSend();
      } catch (error) {
        finish?.(false);
        throw error;
      }
    }
    const controller = new AbortController();
    const attemptSignal = AbortSignal.any([signal, controller.signal]);
    let response: Response | undefined;
    let receivedBody = false;
    try {
      const timeout = setTimeout(() => {
        controller.abort(interruption() ?? new ModelRequestTimeoutError(input.timeoutMs, response ? "body" : "headers"));
      }, input.timeoutMs);
      try {
        response = await fetch(input.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(input.headers ?? {})
          },
          body: JSON.stringify(input.body),
          signal: attemptSignal
        });
        const text = await response.text();
        receivedBody = true;
        interactiveModelSignal()?.throwIfAborted();
        const failure = parseProviderFailure(text, account ? "memmy_account" : input.businessEnvelope);
        if (!response.ok || failure.isBusinessError) {
          throw new ModelHttpError(
            formatHttpFailure(input.provider, response, text, failure.message),
            input.provider,
            response.status,
            failure.errorCode,
            failure.detail,
            input.actualModelContext,
            failure.errorType,
            failure.errorCategory
          );
        }
        const result = parseJsonResponse<T>(input.provider, response, text);
        // Only a usable provider response can settle a paid step or release a
        // probe. Prompt-specific output validation still belongs to the caller.
        if (account) input.validateAccountResponse?.(result);
        if (checkpoint && acceptsModelStep(checkpoint.key)) checkpoint.save(result);
        // A complete response can already be available when the process resumes.
        interruption();
        finish?.(true);
        return result;
      } finally {
        clearTimeout(timeout);
      }
    } catch (error) {
      const pause = interruption();
      if (!receivedBody && !(error instanceof ModelHttpError)) {
        // A 401 already confirms rejection even if a local pause aborts the body read.
        if (pause && response?.status === 401) {
          error = new ModelHttpError(`${input.provider} HTTP 401`, input.provider, response.status,
            undefined, response.statusText, input.actualModelContext);
        } else {
          // Fetch/body callbacks can run before the heartbeat or timeout callback on wake.
          error = pause ?? (controller.signal.aborted ? controller.signal.reason : error);
        }
      }
      const original = account && error instanceof ModelHttpError ? error : undefined;
      const reason = original && accountFailureReason(original);
      finish?.(false, reason === "input_limit" ? undefined : reason);
      interactiveModelSignal()?.throwIfAborted();
      if (error instanceof ModelExecutionInterruptedError && !account) throw error;
      // Without a cloud call ID, transport failure cannot prove the paid request was not accepted.
      if (account && !reason && (!(error instanceof ModelHttpError) || error.httpStatus >= 500 ||
          error.errorCode?.toUpperCase() === "CREDIT_METER_UNAVAILABLE")) {
        const uncertain = new ModelHttpError("平台调用结果待核实，已停止自动重试", input.provider, 502,
          "CREDIT_CALL_UNCERTAIN", "平台调用结果待核实；请先核对消费明细，再手动重试未完成步骤。", input.actualModelContext);
        if (error instanceof ModelExecutionInterruptedError) uncertain.cause = error;
        error = uncertain;
      }
      if (original && (original.httpStatus >= 500 || reason)) {
        // Never log a provider body, prompt or account identifier here.
        const code = original.errorCode?.trim().toUpperCase();
        logger.warn("account.request_rejected", {
          operation: input.operation, status: original.httpStatus,
          code: code && /^(?:CREDIT_[A-Z_]{1,48}|[0-9]{3,6})$/.test(code) ? code : "unknown",
          reason: meterReason(original) ?? reason ?? "unconfirmed"
        });
      }
      lastError = error;
      if (!shouldStopModelFallback(error) && input.actualModelContext?.source !== "account" && attempt < maxRetries && isRetryableModelRequestError(error)) {
        const delayMs = Math.min(1_000 * Math.pow(2, attempt), 8_000);
        logger.warn("request.retry_scheduled", {
          provider: input.provider,
          operation: input.operation,
          model: input.model,
          endpoint: safeEndpoint(input.url),
          attempt: attempt + 1,
          maxAttempts: maxRetries + 1,
          delayMs,
          ...memoryErrorFields(error)
        });
        await sleep(delayMs, signal);
        continue;
      }
      logger.error("request.failed", {
        provider: input.provider,
        operation: input.operation,
        model: input.model,
        endpoint: safeEndpoint(input.url),
        attempt: attempt + 1,
        maxAttempts: maxRetries + 1,
        ...memoryErrorFields(error)
      });
      break;
    }
  }
  const normalized = lastError instanceof Error ? lastError : new Error(String(lastError));
  if (input.actualModelContext && !("actualModelContext" in normalized)) {
    Object.assign(normalized, { actualModelContext: input.actualModelContext });
  }
  throw normalized;
}

// Keep a low-cardinality diagnostic even for ambiguous calls, without
// retaining the gateway's arbitrary response text.
function meterReason(error: ModelHttpError) {
  if (error.errorCode?.trim().toUpperCase() !== "CREDIT_METER_UNAVAILABLE") return undefined;
  const text = error.detail.trim();
  if (/^待结算风险额度已达上限(?:[，,]请稍后重试)?[。.]?$/u.test(text)) return "pending_risk";
  if (text.startsWith("计量服务繁忙")) return "meter_busy";
  if (text.startsWith("单次调用超过计量风险上限")) return "request_budget";
  if (text.startsWith("输入已超过单次计量风险预算")) return "input_budget";
  if (text.startsWith("单次调用已达到计量风险上限")) return "call_limit";
  if (text.startsWith("语音调用达到计量风险上限")) return "audio_limit";
  if (text.startsWith("积分额度暂时不可用")) return "preauthorization";
  if (text.startsWith("调用记录暂时不可用")) return "record_unavailable";
  if (text.startsWith("模型计量暂时不可用")) return "meter_unavailable";
  return undefined;
}

/** Nine different responses share CREDIT_METER_UNAVAILABLE. Only the
 * explicit pending-risk rejection may close the account gate. */
export function accountFailureReason(error: ModelHttpError): AccountHold | "input_limit" | undefined {
  if (error.actualModelContext?.source !== "account") return undefined;
  if (error.httpStatus === 401 || error.errorCategory === "authentication_required") return "login";
  if (modelCreditFailure(error) === "PAUSED_CREDIT" && error.httpStatus < 500) return "balance";
  const reason = meterReason(error);
  if (reason === "pending_risk") return "risk";
  if (reason === "input_budget" || reason === "request_budget") return "input_limit";
  return undefined;
}

export function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

export function bearer(apiKey?: string): Record<string, string> {
  return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

function isRetryableModelRequestError(error: unknown): boolean {
  if (error instanceof ModelHttpError) {
    if (error.errorCategory === "quota_exhausted") return false;
    return error.httpStatus === 408 || error.httpStatus === 429 || error.httpStatus >= 500;
  }
  return error instanceof TypeError || (error instanceof Error && error.name === "AbortError");
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}...`;
}

function parseJsonResponse<T>(provider: string, response: Response, text: string): T {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error(`${provider} HTTP ${response.status}: expected JSON but received an empty response`);
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const responseType = describeResponseType(response, trimmed);
    throw new Error(
      `${provider} HTTP ${response.status}: expected JSON but received ${responseType}; check the configured model endpoint`
    );
  }
}

function formatHttpFailure(provider: string, response: Response, text: string, providerMessage?: string): string {
  const prefix = `${provider} HTTP ${response.status}`;
  const trimmed = text.trim();
  if (!trimmed) {
    return `${prefix}: empty response`;
  }
  if (looksLikeHtml(response, trimmed)) {
    return `${prefix}: endpoint returned HTML instead of JSON; check the configured model endpoint`;
  }
  return `${prefix}: ${clip(providerMessage ?? compact(trimmed), 800)}`;
}

function parseProviderFailure(text: string, businessEnvelope?: ProviderBusinessEnvelope): {
  detail: string;
  errorCode?: string;
  errorType?: string;
  errorCategory?: ModelErrorCategory;
  isBusinessError: boolean;
  message?: string;
} {
  try {
    const parsed = JSON.parse(text) as {
      code?: unknown;
      memmy_code?: unknown;
      type?: unknown;
      error?: string | { code?: unknown; memmy_code?: unknown; type?: unknown; message?: unknown };
      message?: unknown;
    };
    const nestedError = parsed.error && typeof parsed.error === "object" ? parsed.error : undefined;
    const memmyCode = businessEnvelope === "memmy_account"
      ? nestedError?.memmy_code ?? parsed.memmy_code
      : undefined;
    const rawCode = memmyCode ?? (nestedError
      ? nestedError.code ?? parsed.code
      : parsed.code);
    const errorCode = typeof rawCode === "string" || typeof rawCode === "number"
      ? String(rawCode)
      : undefined;
    const rawType = nestedError?.type ?? parsed.type;
    const errorType = typeof rawType === "string" && rawType.trim() ? rawType.trim() : undefined;
    const normalizedCode = errorCode?.trim().toLowerCase();
    const isMemmyBusinessCode = businessEnvelope === "memmy_account" && normalizedCode !== undefined &&
      normalizedCode !== "0" && normalizedCode !== "success";
    const isLegacyQuotaCode = ["40309", "40308", "credit_insufficient", "credit_balance_reserved", "credit_call_uncertain"].includes(normalizedCode ?? "");
    const errorCategory = classifyProviderFailure(errorCode, errorType, businessEnvelope);
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      return { detail: parsed.error, errorCode, errorType, errorCategory,
        isBusinessError: true, message: parsed.error.trim() };
    }
    if (nestedError) {
      const message = typeof nestedError.message === "string" && nestedError.message.trim()
        ? nestedError.message.trim()
        : undefined;
      return {
        detail: message ?? (typeof parsed.message === "string" ? parsed.message : text),
        errorCode,
        errorType,
        errorCategory,
        isBusinessError: true,
        message
      };
    }
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      const message = parsed.message.trim();
      const isMemoryEvolutionQuota = isMemoryEvolutionQuotaMessage(message);
      const resolvedCategory = errorCategory ?? (isMemoryEvolutionQuota ? "quota_exhausted" : undefined);
      return {
        detail: parsed.message,
        errorCode: errorCode ?? (isMemoryEvolutionQuota ? "40309" : undefined),
        errorType,
        errorCategory: resolvedCategory,
        isBusinessError: isMemmyBusinessCode || isLegacyQuotaCode || isMemoryEvolutionQuota,
        message
      };
    }
    return { detail: text, errorCode, errorType, errorCategory,
      isBusinessError: isMemmyBusinessCode || isLegacyQuotaCode };
  } catch {
    return { detail: text, isBusinessError: false };
  }
}

function classifyProviderFailure(
  errorCode: string | undefined,
  errorType: string | undefined,
  businessEnvelope: ProviderBusinessEnvelope | undefined
): ModelErrorCategory | undefined {
  const code = errorCode?.trim().toLowerCase().replace(/[\s_-]/gu, "");
  const type = errorType?.trim().toLowerCase().replace(/[\s_-]/gu, "");
  if (code === "40308" || code === "40309" || code === "insufficientquota" || type === "insufficientquota") {
    return "quota_exhausted";
  }
  // Other categories come only from the Memmy gateway's own numeric codes. OpenAI-style
  // types are not enough: OpenAI answers a bad key or an unknown model with
  // invalid_request_error, and the gateway passes upstream errors through unchanged, so
  // the type alone would hide configuration and input-length failures.
  if (businessEnvelope !== "memmy_account") return undefined;
  if (code === "40100") return "authentication_required";
  if (code === "40101") return "permission_denied";
  if (code === "40300") return "rate_limited";
  if (code !== undefined && /^400\d\d$/u.test(code)) return "invalid_model_request";
  if (code !== undefined && /^500\d\d$/u.test(code)) return "provider_server_error";
  return undefined;
}

function isMemoryEvolutionQuotaMessage(message: string): boolean {
  const normalized = message.toLowerCase().replace(/\s+/gu, " ").trim();
  return normalized.includes("memory_evolution")
    && /(token 用量不足|额度(?:不足|耗尽)|quota(?:\s+)?(?:exhausted|insufficient))/u.test(normalized);
}

function describeResponseType(response: Response, text: string): string {
  if (looksLikeHtml(response, text)) return "HTML instead of a model API response";
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  return contentType ? `invalid JSON (${contentType})` : "invalid JSON";
}

function looksLikeHtml(response: Response, text: string): boolean {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  return contentType.includes("text/html") || /^\s*(?:<!doctype\s+html|<html)\b/i.test(text);
}

function compact(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function safeEndpoint(value: string): string {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return value.split("?", 1)[0] ?? "<invalid-url>";
  }
}
