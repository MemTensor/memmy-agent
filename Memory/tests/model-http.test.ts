import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelExecutionContinuity, ModelExecutionInterruptedError } from "../src/model/execution-continuity.js";
import { interactiveModelSignal, withDirectInference, withInteractiveModelRequest } from "../src/model/request-scope.js";
import { isCreditModelError, ModelHttpError, postJsonWithRetry, shouldStopModelFallback } from "../src/model/http.js";
import { JobLeaseLostError, withJobLeaseGuard } from "../src/storage/job-lease-context.js";
import { classifyProcessingError } from "../src/service/worker/job-handlers.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("model HTTP responses", () => {
  it.each([
    [413, "CREDIT_CONTENT_TOO_LARGE", "payload exceeds limit"],
    [400, "context_length_exceeded", "context rejected"],
    [400, undefined, "This model's maximum context length is 8192 tokens"]
  ] as const)("stops model fallback and worker retries on an input rejection (%s, %s)", (status, code, detail) => {
    const error = new ModelHttpError("rejected", "openai_compatible", status, code, detail);
    expect(shouldStopModelFallback(error)).toBe(true);
    expect(classifyProcessingError(error)).toEqual({ code: "model_input_too_long", retryAction: "none" });
  });

  it("recognizes credit failures without overriding a different structured provider error", () => {
    expect(isCreditModelError(new Error("CREDIT_CALL_UNCERTAIN"))).toBe(true);
    expect(classifyProcessingError(new Error("CREDIT_CALL_UNCERTAIN"))).toEqual({ code: "CREDIT_CALL_UNCERTAIN", retryAction: "none" });
    const lowerCase = new ModelHttpError("unknown", "openai_compatible", 502, "credit_call_uncertain", "unknown");
    expect(isCreditModelError(lowerCase)).toBe(true);
    expect(classifyProcessingError(lowerCase)).toEqual({ code: "CREDIT_CALL_UNCERTAIN", retryAction: "none" });
    const legacy = new ModelHttpError("generic", "openai_compatible", 400, "40000", "积分不足");
    expect(isCreditModelError(legacy)).toBe(true);
    expect(classifyProcessingError(legacy)).toEqual({ code: "PAUSED_CREDIT", retryAction: "retry" });
    expect(isCreditModelError(new ModelHttpError("CREDIT_INSUFFICIENT", "openai_compatible", 400, "invalid_request", "other"))).toBe(false);
  });

  it("reports an HTML 404 as an endpoint error before parsing JSON", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => new Response(
      "<!doctype html><html><body>Not Found</body></html>",
      { status: 404, headers: { "content-type": "text/html; charset=utf-8" } }
    )));

    const request = postJsonWithRetry({
      provider: "openai_compatible",
      url: "https://invalid.example/v1/chat/completions",
      body: {},
      timeoutMs: 1_000,
      maxRetries: 0
    });

    await expect(request).rejects.toThrow(
      "openai_compatible HTTP 404: endpoint returned HTML instead of JSON; check the configured model endpoint"
    );
    await expect(request).rejects.not.toThrow("Unexpected token");
  });

  it("explains when a successful URL serves an HTML fallback page", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => new Response(
      "<!doctype html><html><body>Memmy</body></html>",
      { status: 200, headers: { "content-type": "text/html" } }
    )));

    await expect(postJsonWithRetry({
      provider: "openai_compatible",
      url: "http://127.0.0.1:19000/not-a-model-api/chat/completions",
      body: {},
      timeoutMs: 1_000,
      maxRetries: 0
    })).rejects.toThrow(
      "openai_compatible HTTP 200: expected JSON but received HTML instead of a model API response; check the configured model endpoint"
    );
  });

  it("keeps a structured provider error without dumping its JSON envelope", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify({ error: { message: "model does not exist" } }),
      { status: 404, headers: { "content-type": "application/json" } }
    )));

    await expect(postJsonWithRetry({
      provider: "openai_compatible",
      url: "https://api.example/v1/chat/completions",
      body: {},
      timeoutMs: 1_000,
      maxRetries: 0
    })).rejects.toThrow("openai_compatible HTTP 404: model does not exist");
  });

  it("preserves the structured provider code and unabridged detail", async () => {
    const detail = `Error:\n40309\n${"x".repeat(1_100)}\nTAIL`;
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify({ error: { code: 40309, message: detail } }),
      { status: 403, headers: { "content-type": "application/json" } }
    )));

    const actualModelContext = {
      presetId: "summary-byok",
      provider: "openai",
      endpointId: "memory",
      protocol: "openai-chat-completions" as const,
      model: "gpt-summary",
      source: "byok" as const,
      ownerAccountId: null,
      capability: "memory_summary" as const,
      capabilities: ["memory_summary" as const]
    };
    const request = postJsonWithRetry({
      provider: "openai_compatible",
      actualModelContext,
      url: "https://api.example/v1/chat/completions",
      body: {},
      timeoutMs: 1_000,
      maxRetries: 0
    });

    await expect(request).rejects.toMatchObject({
      name: "ModelHttpError",
      provider: "openai_compatible",
      httpStatus: 403,
      errorCode: "40309",
      detail,
      actualModelContext
    });
  });

  it("rejects an HTTP 200 provider business error before parsing it as a completion", async () => {
    const detail = "memory_summary token 用量不足，请申请更多额度后再试。";
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify({
        code: 40309,
        data: { quota_scene: "memory_summary" },
        message: detail
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    )));

    const request = postJsonWithRetry({
      provider: "openai_compatible",
      url: "https://api.example/v1/chat/completions",
      body: {},
      timeoutMs: 1_000,
      maxRetries: 0
    });

    await expect(request).rejects.toMatchObject({
      name: "ModelHttpError",
      provider: "openai_compatible",
      httpStatus: 200,
      errorCode: "40309",
      detail
    });
  });

  it("rejects a message-only HTTP 200 memory_evolution quota error", async () => {
    const detail = "memory_evolution token 用量不足，请申请更多额度后再试。";
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify({ message: detail }),
      { status: 200, headers: { "content-type": "application/json" } }
    )));

    await expect(postJsonWithRetry({
      provider: "openai_compatible",
      url: "https://api.example/v1/chat/completions",
      body: {},
      timeoutMs: 1_000,
      maxRetries: 2
    })).rejects.toMatchObject({
      name: "ModelHttpError",
      provider: "openai_compatible",
      httpStatus: 200,
      errorCode: "40309",
      detail
    });

    expect(classifyProcessingError(new ModelHttpError(
      `openai_compatible HTTP 200: ${detail}`,
      "openai_compatible",
      200,
      "40309",
      detail
    ))).toEqual({ code: "PAUSED_CREDIT", retryAction: "retry" });
  });

  it.each([
    [40100, "Not logged in", "authentication_required"],
    [40000, "Invalid request parameters", "invalid_model_request"],
    [40308, "Token quota is insufficient", "quota_exhausted"],
    [50000, "Internal server error", "provider_server_error"]
  ] as const)("rejects Memmy Account HTTP 200 business code %s", async (code, message, errorCategory) => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify({ code, data: null, message }),
      { status: 200, headers: { "content-type": "application/json" } }
    )));

    await expect(postJsonWithRetry({
      provider: "openai_compatible",
      businessEnvelope: "memmy_account",
      url: "https://api.example/v1/chat/completions",
      body: {},
      timeoutMs: 1_000,
      maxRetries: 0
    })).rejects.toMatchObject({
      name: "ModelHttpError",
      httpStatus: 200,
      errorCode: String(code),
      errorCategory,
      detail: message
    });
  });

  it.each([200, 403])(
    "prefers the canonical Memmy code from a legacy-compatible HTTP %s quota envelope",
    async (status) => {
      const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
        error: {
          message: "Token quota is insufficient",
          type: "insufficient_quota",
          code: "40309",
          memmy_code: "40308"
        }
      }), { status, headers: { "content-type": "application/json" } }));
      vi.stubGlobal("fetch", fetchMock);

      await expect(postJsonWithRetry({
        provider: "openai_compatible",
        businessEnvelope: "memmy_account",
        url: "https://api.example/v1/chat/completions",
        body: {},
        timeoutMs: 1_000,
        maxRetries: 2
      })).rejects.toMatchObject({
        name: "ModelHttpError",
        httpStatus: status,
        errorCode: "40308",
        errorType: "insufficient_quota",
        errorCategory: "quota_exhausted"
      });
      expect(fetchMock).toHaveBeenCalledOnce();
    }
  );

  it("does not apply the Memmy Account top-level code contract to generic providers", async () => {
    const body = { code: 20001, data: [{ embedding: [0.1, 0.2] }], message: "provider success" };
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify(body),
      { status: 200, headers: { "content-type": "application/json" } }
    )));

    await expect(postJsonWithRetry({
      provider: "openai_compatible",
      url: "https://third-party.example/v1/embeddings",
      body: {},
      timeoutMs: 1_000,
      maxRetries: 0
    })).resolves.toEqual(body);
  });

  it.each([
    [
      "a rejected API key",
      401,
      { message: "Incorrect API key provided: sk-xx.", type: "invalid_request_error", param: null, code: "invalid_api_key" },
      { code: "model_configuration", retryAction: "open_settings" }
    ],
    [
      "an unknown model",
      404,
      { message: "The model `gpt-x` does not exist or you do not have access to it.", type: "invalid_request_error", param: null, code: "model_not_found" },
      { code: "model_configuration", retryAction: "open_settings" }
    ],
    [
      "an over-long input",
      400,
      { message: "This model's maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens.", type: "invalid_request_error", param: "messages", code: "context_length_exceeded" },
      { code: "model_input_too_long", retryAction: "none" }
    ]
  ] as const)("keeps the configuration semantics of %s from a user's own OpenAI key", async (_name, status, error, expected) => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify({ error }),
      { status, headers: { "content-type": "application/json" } }
    )));

    const failure = await postJsonWithRetry({
      provider: "openai_compatible",
      url: "https://api.openai.example/v1/chat/completions",
      body: {},
      timeoutMs: 1_000,
      maxRetries: 0
    }).catch((caught: unknown) => caught);

    expect(failure).toMatchObject({ name: "ModelHttpError", httpStatus: status, errorCategory: undefined });
    expect(classifyProcessingError(failure)).toEqual(expected);
  });

  it("keeps an upstream over-long input passed through the Memmy gateway terminal but shrinkable", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      error: {
        message: "This model's maximum context length is 8192 tokens.",
        type: "invalid_request_error",
        code: "context_length_exceeded"
      }
    }), { status: 400, headers: { "content-type": "application/json" } })));

    const failure = await postJsonWithRetry({
      provider: "openai_compatible",
      businessEnvelope: "memmy_account",
      url: "https://api.example/v1/chat/completions",
      body: {},
      timeoutMs: 1_000,
      maxRetries: 0
    }).catch((caught: unknown) => caught);

    expect(classifyProcessingError(failure)).toEqual({ code: "model_input_too_long", retryAction: "none" });
  });

  it("classifies a user's own OpenAI insufficient_quota as quota without retrying", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      error: { message: "You exceeded your current quota", type: "insufficient_quota", code: "insufficient_quota" }
    }), { status: 429, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const failure = await postJsonWithRetry({
      provider: "openai_compatible",
      url: "https://api.openai.example/v1/chat/completions",
      body: {},
      timeoutMs: 1_000,
      maxRetries: 2
    }).catch((caught: unknown) => caught);

    expect(failure).toMatchObject({ errorCategory: "quota_exhausted" });
    expect(classifyProcessingError(failure)).toEqual({ code: "quota_exhausted", retryAction: "open_settings" });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not reject an HTTP 200 response with a non-error business code", async () => {
    const body = { code: "success", data: { value: 1 }, message: "ok" };
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify(body),
      { status: 200, headers: { "content-type": "application/json" } }
    )));

    await expect(postJsonWithRetry({
      provider: "openai_compatible",
      url: "https://api.example/v1/chat/completions",
      body: {},
      timeoutMs: 1_000,
      maxRetries: 0
    })).resolves.toEqual(body);
  });

  it("does not override a non-quota structured code from legacy detail text", () => {
    expect(classifyProcessingError(new ModelHttpError(
      "openai_compatible HTTP 400: request failed",
      "openai_compatible",
      400,
      "invalid_request",
      "provider metadata mentions old code 40309"
    ))).toEqual({ code: "invalid_model_request", retryAction: "none" });
  });

  it("does not retry deterministic HTTP 400 failures", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify({ error: { code: "invalid_request", message: "invalid embedding input" } }),
      { status: 400, headers: { "content-type": "application/json" } }
    ));
    vi.stubGlobal("fetch", fetchMock);

    const request = postJsonWithRetry({
      provider: "openai_compatible",
      url: "https://api.example/v1/embeddings",
      body: {},
      timeoutMs: 1_000,
      maxRetries: 2
    });
    const rejected = expect(request).rejects.toThrow("invalid embedding input");
    await vi.runAllTimersAsync();
    await rejected;

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries HTTP 429 failures and returns the recovered response", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ error: { message: "rate limited" } }),
        { status: 429, headers: { "content-type": "application/json" } }
      ))
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ data: "ok" }),
        { status: 200, headers: { "content-type": "application/json" } }
      ));
    vi.stubGlobal("fetch", fetchMock);

    const request = postJsonWithRetry<{ data: string }>({
      provider: "openai_compatible",
      url: "https://api.example/v1/embeddings",
      body: {},
      timeoutMs: 1_000,
      maxRetries: 2
    });
    await vi.runAllTimersAsync();

    await expect(request).resolves.toEqual({ data: "ok" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry an HTTP 429 insufficient-quota response", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(
      JSON.stringify({ error: { code: "40308", type: "insufficient_quota", message: "quota exhausted" } }),
      { status: 429, headers: { "content-type": "application/json" } }
    ));
    vi.stubGlobal("fetch", fetchMock);

    const request = postJsonWithRetry({
      provider: "memmy_account",
      businessEnvelope: "memmy_account",
      url: "https://api.example/v1/chat/completions",
      body: {},
      timeoutMs: 1_000,
      maxRetries: 2
    });
    await expect(request).rejects.toMatchObject({
      name: "ModelHttpError",
      httpStatus: 429,
      errorCode: "40308",
      errorType: "insufficient_quota",
      errorCategory: "quota_exhausted"
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("classifies embedding token-limit failures as terminal", () => {
    expect(classifyProcessingError(new ModelHttpError(
      "openai_compatible HTTP 400: maximum context length exceeded",
      "openai_compatible",
      400,
      "context_length_exceeded",
      "This model's maximum context length is 8192 tokens, however 12000 tokens were requested"
    ))).toEqual({ code: "model_input_too_long", retryAction: "none" });
  });
});

const continuityRequest = {
  provider: "openai_compatible", url: "https://api.example/v1/chat/completions",
  body: {}, timeoutMs: 2_000, maxRetries: 2
};

function fetchUntilAbort(_input: Parameters<typeof fetch>[0], options?: RequestInit): Promise<never> {
  const signal = options?.signal!;
  return new Promise((_, reject) => {
    signal.throwIfAborted();
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

describe("model HTTP execution continuity", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(async () => {
    // Finish pending recovery explicitly since idle time no longer counts.
    const ready = modelExecutionContinuity.waitForBackgroundAdmission();
    await vi.advanceTimersByTimeAsync(30_000);
    await ready;
  });

  it.each(["headers", "body"])("detects a pause while reading %s before classifying the expired timer", async (phase) => {
    const fetch = vi.fn<typeof globalThis.fetch>(phase === "headers" ? fetchUntilAbort : async (input, options) => ({
      text: () => fetchUntilAbort(input, options)
    } as unknown as Response));
    vi.stubGlobal("fetch", fetch);
    const request = postJsonWithRetry(continuityRequest);
    const result = expect(request).rejects.toBeInstanceOf(ModelExecutionInterruptedError);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 6_000);
    await vi.advanceTimersByTimeAsync(2_000);
    await result;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("requires a fresh recovery window after the last request goes idle", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(fetchUntilAbort)
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    const paused = expect(postJsonWithRetry(continuityRequest)).rejects.toBeInstanceOf(ModelExecutionInterruptedError);
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() + 6_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await paused;

    await vi.advanceTimersByTimeAsync(31_000);
    const next = postJsonWithRetry(continuityRequest);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(next).resolves.toEqual({ ok: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("interrupts retry backoff and restarts the recovery window after a short wake", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    const failed = expect(postJsonWithRetry(continuityRequest)).rejects.toMatchObject({
      code: "model_execution_interrupted", message: expect.stringContaining("local execution pause")
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 15_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await failed;

    const next = postJsonWithRetry(continuityRequest);
    await vi.advanceTimersByTimeAsync(2_000);
    vi.setSystemTime(Date.now() + 40_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(next).resolves.toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not send a model request if background recovery outlives its lease", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(fetchUntilAbort);
    vi.stubGlobal("fetch", fetch);
    const paused = expect(postJsonWithRetry(continuityRequest)).rejects.toBeInstanceOf(ModelExecutionInterruptedError);
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() + 10_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await paused;
    const expiresAt = Date.now() + 10_000;
    const result = expect(withJobLeaseGuard({ id: "recovery" }, () => Date.now() < expiresAt,
      () => postJsonWithRetry(continuityRequest))).rejects.toBeInstanceOf(JobLeaseLostError);
    await vi.advanceTimersByTimeAsync(30_000);
    await result;
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps awake HTTP timeouts retryable with their original AbortError", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(fetchUntilAbort);
    vi.stubGlobal("fetch", fetch);
    const result = expect(postJsonWithRetry({ ...continuityRequest, maxRetries: 1 })).rejects.toMatchObject({
      name: "AbortError", message: "This operation was aborted"
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await result;
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["deadline", "caller cancellation"])("honors %s during background recovery", async (kind) => {
    const fetch = vi.fn<typeof globalThis.fetch>(fetchUntilAbort);
    vi.stubGlobal("fetch", fetch);
    const interrupted = expect(postJsonWithRetry(continuityRequest)).rejects.toBeInstanceOf(ModelExecutionInterruptedError);
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() + 6_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await interrupted;

    const caller = new AbortController();
    const reason = new DOMException(kind, kind === "deadline" ? "TimeoutError" : "AbortError");
    const request = withInteractiveModelRequest(() => postJsonWithRetry(continuityRequest), { signal: caller.signal });
    const result = expect(request).rejects.toBe(reason);
    if (kind === "deadline") setTimeout(() => caller.abort(reason), 250);
    else caller.abort(reason);
    await vi.advanceTimersByTimeAsync(250);
    await result;
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(["retrieval", "direct inference"])("keeps the retry limit and capacity for %s during recovery", async (kind) => {
    const work = modelExecutionContinuity.watch(() => {});
    vi.setSystemTime(Date.now() + 6_000);
    expect(work.interruption()).toBeInstanceOf(ModelExecutionInterruptedError);
    work.dispose();
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("unavailable", { status: 503 }));
    vi.stubGlobal("fetch", fetch);
    const invoke = () => {
      expect(Boolean(interactiveModelSignal())).toBe(kind === "retrieval");
      return postJsonWithRetry(continuityRequest);
    };
    const request = kind === "retrieval" ? withInteractiveModelRequest(invoke) : withDirectInference(invoke);
    const result = expect(request).rejects.toMatchObject({ httpStatus: 503 });
    await vi.advanceTimersByTimeAsync(3_000);
    await result;
    expect(fetch).toHaveBeenCalledTimes(kind === "retrieval" ? 2 : 3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels an interactive request during retry backoff without leaving timers", async () => {
    const caller = new AbortController();
    const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValueOnce(new TypeError("fetch failed"));
    vi.stubGlobal("fetch", fetch);
    const result = expect(withInteractiveModelRequest(() => postJsonWithRetry(continuityRequest), { signal: caller.signal }))
      .rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(0);
    caller.abort();
    await result;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves a completed authentication response even if it is delivered on wake", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      vi.setSystemTime(Date.now() + 6_000);
      return new Response("Unauthorized", { status: 401 });
    });
    vi.stubGlobal("fetch", fetch);
    await expect(postJsonWithRetry(continuityRequest)).rejects.toMatchObject({ httpStatus: 401 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, 200, 401, 503])("preserves known account rejections on pause (received status: %s)", async (status) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, options) => {
      if (status === undefined) return fetchUntilAbort(input, options);
      const response = new Response(null, { status });
      response.text = () => fetchUntilAbort(input, options);
      return response;
    });
    vi.stubGlobal("fetch", fetch);
    const actualModelContext = {
      presetId: "summary-account", provider: "openai", endpointId: "memory", protocol: "openai-chat-completions",
      model: "summary", source: "account", ownerAccountId: "test", capability: "memory_summary", capabilities: ["memory_summary"]
    } as const;
    const result = postJsonWithRetry({ ...continuityRequest, actualModelContext }).catch(error => error);
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() + 6_000);
    await vi.advanceTimersByTimeAsync(1_000);
    const error = await result;
    expect(error).toBeInstanceOf(ModelHttpError);
    expect(error).toMatchObject({ actualModelContext });
    if (status === 401) {
      expect(error).toMatchObject({ httpStatus: 401 });
      expect(isCreditModelError(error)).toBe(false);
      expect(classifyProcessingError(error).retryAction).toBe("open_settings");
    } else {
      expect(error).toMatchObject({
        httpStatus: 502, errorCode: "CREDIT_CALL_UNCERTAIN", cause: expect.any(ModelExecutionInterruptedError)
      });
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
