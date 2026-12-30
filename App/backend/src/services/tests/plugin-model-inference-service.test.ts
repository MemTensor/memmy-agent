import type { ModelSelectionResolution } from "@memmy/local-api-contracts";
import { describe, expect, it, vi } from "vitest";
import { createPluginModelInferenceService } from "../plugin-model-inference-service.js";

describe("plugin model inference Host service", () => {
  it.each(["selection", "headers", "body"])("settles a %s stall even when the implementation ignores AbortSignal", async phase => {
    vi.useFakeTimers();
    try {
      const never = () => new Promise<never>(() => {});
      const fetch = vi.fn(phase === "headers" ? never : async () => ({ ok: true, text: never }) as unknown as Response);
      const service = createPluginModelInferenceService({ resolveModel: phase === "selection" ? never : async () => resolved(), fetch: fetch as typeof globalThis.fetch, maxAttempts: 1 });
      const pending = service.invoke({ pluginId: "literature-review", callId: "stall", conversationId: "v", service: "model-inference",
        input: { messages: [{ role: "user", content: "Write" }], timeoutMs: 1000, maxAttempts: 1 } });
      const assertion = expect(pending).rejects.toMatchObject({ code: "model_inference_timeout", retryable: true });
      await vi.advanceTimersByTimeAsync(1000);
      await assertion;
      expect(fetch).toHaveBeenCalledTimes(phase === "selection" ? 0 : 1);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("settles cancellation without waiting for an uncooperative transport", async () => {
    const controller = new AbortController();
    let release!: () => void;
    const started = new Promise<void>(resolve => { release = resolve; });
    const fetch = vi.fn(async () => { release(); return new Promise<Response>(() => {}); });
    const service = createPluginModelInferenceService({ resolveModel: async () => resolved(), fetch: fetch as typeof globalThis.fetch });
    const pending = service.invoke({ pluginId: "literature-review", callId: "cancel-stall", conversationId: "v", service: "model-inference", signal: controller.signal,
      input: { messages: [{ role: "user", content: "Write" }], maxAttempts: 1 } });
    const assertion = expect(pending).rejects.toMatchObject({ code: "plugin_call_cancelled", retryable: false });
    await started; controller.abort(); await assertion;
  });

  it.each([
    ["literature-review", "memmy-account", "agent_chat", true],
    ["other-plugin", "memmy-account", "agent_chat", false],
    ["literature-review", "openai-chat-completions", "agent_chat", false],
    ["literature-review", "memmy-account", "qwen3.8-flash", false]
  ])("routes only official review inference: %s %s %s", async (pluginId, protocol, modelName, routed) => {
    const model = resolved();
    if (!model.ok) throw new Error("fixture");
    model.context.protocol = protocol as typeof model.context.protocol;
    model.context.model = String(modelName);
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("X-Agent-Task")).toBe(routed ? "literature-review" : null);
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe(modelName);
      expect(body.billingTurn).toEqual(protocol === "memmy-account" ? { id: "a".repeat(64), query: "original" } : undefined);
      return new Response(JSON.stringify({ model: "review-test-model",
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }));
    });
    const service = createPluginModelInferenceService({ resolveModel: async () => model, fetch: fetch as typeof globalThis.fetch });
    const result = await service.invoke({ pluginId: String(pluginId), callId: "route", conversationId: "v", billingTurn: { id: "a".repeat(64), query: "original" }, service: "model-inference",
      input: { messages: [{ role: "user", content: "Write" }] } });
    if (routed) expect(result).toMatchObject({ model: { model: "review-test-model" } });
  });

  it.each([
    { code: 40308, data: null, message: "quota insufficient" },
    { error: { code: "40309", type: "insufficient_quota" } }
  ])("reports account quota errors without JSON fallback or model retries: %j", async (body) => {
    const account = resolved();
    if (!account.ok) throw new Error("fixture");
    account.context.protocol = "memmy-account";
    const fetch = vi.fn(async () => new Response(JSON.stringify(body)));
    const service = createPluginModelInferenceService({ resolveModel: async () => account, fetch: fetch as typeof globalThis.fetch });
    await expect(service.invoke({ pluginId: "literature-review", callId: "quota", conversationId: "v", service: "model-inference",
      input: { messages: [{ role: "user", content: "Write" }], responseFormat: "json" }
    })).rejects.toMatchObject({ code: "model_quota_exhausted", retryable: false });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    [403, { error: { message: "Token quota is insufficient", type: "insufficient_quota", code: "40309", memmy_code: "40308" } }],
    [429, { error: { message: "quota exhausted", type: "insufficient_quota", code: "40308" } }]
  ])("reports account quota from a non-2xx HTTP %s gateway error", async (status, body) => {
    const account = resolved();
    if (!account.ok) throw new Error("fixture");
    account.context.protocol = "memmy-account";
    const fetch = vi.fn(async () => new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", "x-should-retry": "false" }
    }));
    const service = createPluginModelInferenceService({ resolveModel: async () => account, fetch: fetch as typeof globalThis.fetch });
    await expect(service.invoke({ pluginId: "literature-review", callId: "quota-http", conversationId: "v", service: "model-inference",
      input: { messages: [{ role: "user", content: "Write" }], responseFormat: "json" }
    })).rejects.toMatchObject({ code: "model_quota_exhausted", retryable: false });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps other non-2xx account gateway errors as model failures", async () => {
    const account = resolved();
    if (!account.ok) throw new Error("fixture");
    account.context.protocol = "memmy-account";
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      error: { message: "No permission", type: "permission_error", code: "40101" }
    }), { status: 403, headers: { "content-type": "application/json" } }));
    const service = createPluginModelInferenceService({ resolveModel: async () => account, fetch: fetch as typeof globalThis.fetch });
    await expect(service.invoke({ pluginId: "literature-review", callId: "forbidden", conversationId: "v", service: "model-inference",
      input: { messages: [{ role: "user", content: "Write" }], responseFormat: "json" }
    })).rejects.toMatchObject({ code: "model_inference_failed", retryable: false });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("uses the current user model without exposing credentials", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.headers).toMatchObject({ authorization: "Bearer secret-key" });
      return new Response(JSON.stringify({
        choices: [{ message: { content: "{\"summary\":\"grounded\"}" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }
      }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const resolveModel = vi.fn(async () => resolved());
    const service = createPluginModelInferenceService({ resolveModel, fetch: fetch as typeof globalThis.fetch });
    const result = await service.invoke({
      pluginId: "literature-review", callId: "call-1", conversationId: "conversation-1",
      modelPreset: "account-deepseek-v4.1-flash", service: "model-inference",
      input: { messages: [{ role: "user", content: "Summarize evidence" }], responseFormat: "json", maxOutputTokens: 500 }
    });
    expect(result).toEqual({
      content: "{\"summary\":\"grounded\"}", finishReason: "stop",
      usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 },
      model: { provider: "openai", model: "current-user-model" }
    });
    expect(JSON.stringify(result)).not.toContain("secret-key");
    expect(resolveModel).toHaveBeenCalledWith("literature-review", "account-deepseek-v4.1-flash");
    expect(fetch).toHaveBeenCalledWith("https://models.example/v1/chat/completions", expect.any(Object));
  });

  it("bounds Qwen reasoning per call and preserves unconfigured requests and provider defaults", async () => {
    const model = resolved();
    if (!model.ok) throw new Error("fixture");
    model.context.model = "qwen3.8-flash";
    model.provider.extraBody = { reasoning_effort: "xhigh", max_tokens: 8192 };
    const bodies: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }],
        usage: { completion_tokens: 800, completion_tokens_details: { reasoning_tokens: 600 } } }));
    });
    const service = createPluginModelInferenceService({ resolveModel: async () => model, fetch: fetch as typeof globalThis.fetch });
    const call = { pluginId: "literature-review", callId: "bounded", conversationId: "v", service: "model-inference" };
    const input = { messages: [{ role: "user", content: "Return JSON" }], maxOutputTokens: 700 };
    const result = await service.invoke({ ...call, input: { ...input, thinkingBudgetTokens: 2048, timeoutMs: 180_000, maxAttempts: 1 } });
    expect(bodies[0]).toMatchObject({ thinking_budget: 2048, max_completion_tokens: 2748 });
    expect(bodies[0]).not.toHaveProperty("max_tokens");
    expect(bodies[0]).not.toHaveProperty("reasoning_effort");
    expect(result).toMatchObject({ usage: { reasoningTokens: 600 } });
    await service.invoke({ ...call, pluginId: "another-plugin", input });
    expect(bodies[1]).toMatchObject({ reasoning_effort: "xhigh", max_tokens: 8192 });
    expect(bodies[1]).not.toHaveProperty("thinking_budget");
    expect(bodies[1]).not.toHaveProperty("max_completion_tokens");
    expect(model.provider.extraBody).toEqual({ reasoning_effort: "xhigh", max_tokens: 8192 });
    model.context.model = "unrelated-chat-model";
    await service.invoke({ ...call, input: { ...input, thinkingBudgetTokens: 2048 } });
    expect(bodies[2]).toEqual({ ...bodies[1], model: "unrelated-chat-model" });
  });

  it("disables Qwen thinking only for opted-in requests and cannot be overridden by shared defaults", async () => {
    const model = resolved();
    if (!model.ok) throw new Error("fixture");
    model.context.model = "qwen3.8-flash";
    const defaults = { enable_thinking: true, thinking_budget: 32000, reasoning_effort: "xhigh", thinking: { type: "enabled" },
      max_tokens: 32768, max_completion_tokens: 65536, chat_template_kwargs: { enable_thinking: true, keep: "value" } };
    model.provider.extraBody = structuredClone(defaults);
    const bodies: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ choices: [{ message: { content: "{\"paragraph\":\"Synthetic prose\"}" }, finish_reason: "stop" }],
        usage: { completion_tokens: 20, completion_tokens_details: { reasoning_tokens: 0 } } }));
    });
    const service = createPluginModelInferenceService({ resolveModel: async () => model, fetch: fetch as typeof globalThis.fetch });
    const call = { pluginId: "literature-review", callId: "writing", conversationId: "v", service: "model-inference" };
    const input = { messages: [{ role: "user", content: "Write a paragraph" }], maxOutputTokens: 1100 };
    const result = await service.invoke({ ...call, input: { ...input, thinkingMode: "disabled", thinkingBudgetTokens: 2048 } });
    expect(bodies[0]).toMatchObject({ enable_thinking: false, max_completion_tokens: 1100, chat_template_kwargs: { enable_thinking: false, keep: "value" } });
    for (const key of ["thinking_budget", "reasoning_effort", "thinking", "max_tokens"]) expect(bodies[0]).not.toHaveProperty(key);
    expect(result).toMatchObject({ usage: { reasoningTokens: 0 } });
    // Both unrelated work inside the review plugin and other plugins retain their settings.
    await service.invoke({ ...call, input });
    await service.invoke({ ...call, pluginId: "other-plugin", input });
    expect(bodies[1]).toMatchObject(defaults);
    expect(bodies[2]).toEqual(bodies[1]);
    expect(model.provider.extraBody).toEqual(defaults);
    model.context.model = "unrelated-chat-model";
    await service.invoke({ ...call, input: { ...input, thinkingMode: "disabled" } });
    expect(bodies[3]).toMatchObject(defaults);
    model.context.model = "qwen3.6-max";
    await service.invoke({ ...call, input: { ...input, thinkingMode: "disabled" } });
    expect(bodies[4]).toMatchObject(defaults);
  });

  it.each([
    {
      name: "DeepSeek V4",
      provider: "deepseek",
      endpoint: "https://api.deepseek.example/v1",
      model: "deepseek-v4-flash",
      expected: { thinking: { type: "disabled" }, max_tokens: 1100 },
      absent: ["enable_thinking", "reasoning_effort", "max_completion_tokens"]
    },
    {
      name: "GLM",
      provider: "zhipu",
      endpoint: "https://open.bigmodel.cn/api/paas/v4",
      model: "glm-5-flash",
      expected: { thinking: { type: "disabled" }, max_tokens: 1100 },
      absent: ["enable_thinking", "reasoning_effort", "max_completion_tokens"]
    },
    {
      name: "GPT with disable support",
      provider: "openai",
      endpoint: "https://api.openai.com/v1",
      model: "gpt-5.1",
      expected: { reasoning_effort: "none", max_completion_tokens: 1100 },
      absent: ["enable_thinking", "thinking", "max_tokens", "temperature"]
    },
    {
      name: "OpenRouter",
      provider: "openai",
      endpoint: "https://openrouter.ai/api/v1",
      model: "anthropic/claude-sonnet-4",
      expected: { reasoning: { effort: "none" }, max_tokens: 1100 },
      absent: ["enable_thinking", "thinking", "reasoning_effort", "max_completion_tokens"]
    }
  ])("translates disabled thinking for $name without leaking shared reasoning defaults", async ({ provider, endpoint, model, expected, absent }) => {
    const selection = resolved();
    if (!selection.ok) throw new Error("fixture");
    selection.context.provider = provider;
    selection.context.model = model;
    selection.provider.provider = provider;
    selection.provider.apiBase = endpoint;
    selection.provider.extraBody = {
      reasoning_effort: "high",
      reasoning: { effort: "high" },
      thinking: { type: "enabled" },
      enable_thinking: true,
      max_tokens: 32_768,
      max_completion_tokens: 65_536
    };
    let body: Record<string, unknown> = {};
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({
        choices: [{ message: { content: "{\"paragraph\":\"Synthetic prose\"}" }, finish_reason: "stop" }]
      }));
    });
    const service = createPluginModelInferenceService({ resolveModel: async () => selection, fetch: fetch as typeof globalThis.fetch });
    await service.invoke({
      pluginId: "literature-review", callId: "disable-thinking", conversationId: "v", service: "model-inference",
      input: { messages: [{ role: "user", content: "Write" }], thinkingMode: "disabled", maxOutputTokens: 1100 }
    });
    expect(body).toMatchObject(expected);
    for (const key of absent) expect(body).not.toHaveProperty(key);
  });

  it("uses protocol-native disabled thinking controls for Claude, Gemini, and OpenAI Responses", async () => {
    const call = { pluginId: "literature-review", callId: "native-thinking", conversationId: "v", service: "model-inference" };
    const input = { messages: [{ role: "user" as const, content: "Write" }], thinkingMode: "disabled" as const, maxOutputTokens: 900 };

    const anthropic = resolved();
    if (!anthropic.ok) throw new Error("fixture");
    anthropic.context.protocol = "anthropic-messages";
    anthropic.context.model = "claude-sonnet-4";
    anthropic.provider.protocol = "anthropic-messages";
    anthropic.provider.extraBody = { thinking: { type: "enabled", budget_tokens: 4000 }, max_tokens: 8000 };
    let anthropicBody: Record<string, unknown> = {};
    const anthropicFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      anthropicBody = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ content: [{ type: "text", text: "done" }], stop_reason: "end_turn" }));
    });
    await createPluginModelInferenceService({
      resolveModel: async () => anthropic,
      fetch: anthropicFetch as typeof globalThis.fetch
    }).invoke({ ...call, input });
    expect(anthropicBody).toMatchObject({ max_tokens: 900, thinking: { type: "disabled" } });

    const gemini = resolved();
    if (!gemini.ok) throw new Error("fixture");
    gemini.context.protocol = "gemini-generate-content";
    gemini.context.model = "gemini-2.5-flash";
    gemini.provider.protocol = "gemini-generate-content";
    gemini.provider.extraBody = { generationConfig: { topP: 0.8, thinkingConfig: { thinkingBudget: 4000 } } };
    let geminiBody: Record<string, unknown> = {};
    const geminiFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      geminiBody = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: "done" }] }, finishReason: "STOP" }]
      }));
    });
    await createPluginModelInferenceService({
      resolveModel: async () => gemini,
      fetch: geminiFetch as typeof globalThis.fetch
    }).invoke({ ...call, input });
    expect(geminiBody).toMatchObject({
      generationConfig: { topP: 0.8, maxOutputTokens: 900, thinkingConfig: { thinkingBudget: 0 } }
    });

    const responses = resolved();
    if (!responses.ok) throw new Error("fixture");
    responses.context.protocol = "openai-responses";
    responses.context.model = "gpt-5.1";
    responses.provider.protocol = "openai-responses";
    responses.provider.extraBody = { reasoning: { effort: "high" } };
    let responsesBody: Record<string, unknown> = {};
    const responsesFetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      responsesBody = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ output_text: "done", status: "completed" }));
    });
    await createPluginModelInferenceService({
      resolveModel: async () => responses,
      fetch: responsesFetch as typeof globalThis.fetch
    }).invoke({ ...call, input });
    expect(responsesBody).toMatchObject({
      max_output_tokens: 900,
      reasoning: { effort: "none" }
    });
  });

  it("does not duplicate a timed out paragraph request, and honors the caller deadline", async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      }));
      const service = createPluginModelInferenceService({ resolveModel: async () => resolved(), fetch: fetch as typeof globalThis.fetch });
      const call = { pluginId: "literature-review", callId: "bounded", conversationId: "v", service: "model-inference",
        input: { messages: [{ role: "user", content: "Write" }], timeoutMs: 180_000, maxAttempts: 1 } };
      let settled = false;
      const pending = service.invoke(call).finally(() => { settled = true; });
      const assertion = expect(pending).rejects.toMatchObject({ code: "model_inference_timeout" });
      await vi.advanceTimersByTimeAsync(120_001);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      await assertion;
      expect(fetch).toHaveBeenCalledTimes(1);
      const deadline = service.invoke({ ...call, deadline: new Date(Date.now() + 1500).toISOString() });
      const deadlineAssertion = expect(deadline).rejects.toMatchObject({ code: "model_inference_timeout" });
      await vi.advanceTimersByTimeAsync(1500);
      await deadlineAssertion;
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it("rejects unavailable models and oversized requests before network access", async () => {
    const fetch = vi.fn();
    const unavailable = createPluginModelInferenceService({ resolveModel: async () => null, fetch: fetch as typeof globalThis.fetch });
    await expect(unavailable.invoke({ pluginId: "p", callId: "c", conversationId: "v", service: "model-inference", input: { messages: [{ role: "user", content: "hi" }] } })).rejects.toMatchObject({ code: "model_unavailable" });
    const available = createPluginModelInferenceService({ resolveModel: async () => resolved(), fetch: fetch as typeof globalThis.fetch });
    await expect(available.invoke({ pluginId: "p", callId: "c", conversationId: "v", service: "model-inference", input: { messages: [{ role: "user", content: "x".repeat(200_001) }] } })).rejects.toBeDefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses one JSON compatibility fallback even when the plugin disables ordinary retries", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{ message: { content: "" }, finish_reason: "stop" }]
      }), { status: 200, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{ message: { content: "recovered" }, finish_reason: "stop" }]
      }), { status: 200, headers: { "content-type": "application/json" } }));
    const service = createPluginModelInferenceService({
      resolveModel: async () => resolved(),
      fetch: fetch as typeof globalThis.fetch,
      retryBaseDelayMs: 0
    });

    await expect(service.invoke({
      pluginId: "literature-review", callId: "retry-empty", conversationId: "conversation-1", service: "model-inference",
      input: { messages: [{ role: "user", content: "Check continuity" }], responseFormat: "json", maxAttempts: 1 }
    })).resolves.toMatchObject({ content: "recovered" });
    expect(fetch).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body));
    const secondBody = JSON.parse(String(fetch.mock.calls[1]?.[1]?.body));
    expect(firstBody.response_format).toEqual({ type: "json_object" });
    expect(secondBody.response_format).toBeUndefined();
  });

  it("honors disabled thinking for the legacy account alias without changing inherited requests", async () => {
    const account = resolved();
    if (!account.ok) throw new Error("fixture");
    account.context.protocol = "memmy-account";
    account.context.provider = "memmy_account";
    account.context.model = "agent_chat";
    account.context.source = "account";
    account.provider.protocol = "memmy-account";
    account.provider.provider = "memmy_account";
    account.provider.apiBase = "https://account.example/api/agentExternal/v1";
    const defaults = { enable_thinking: true, reasoning_effort: "high", max_tokens: 32000 };
    account.provider.extraBody = { ...defaults };
    let body: Record<string, unknown> = {};
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }] }));
    });
    const service = createPluginModelInferenceService({
      resolveModel: async () => account,
      fetch: fetch as typeof globalThis.fetch
    });
    await service.invoke({
      pluginId: "legal-labor", callId: "account-thinking", conversationId: "v", service: "model-inference",
      input: { messages: [{ role: "user", content: "Write one paragraph" }], thinkingMode: "disabled", maxOutputTokens: 1100 }
    });
    expect(body).toMatchObject({ max_tokens: 1100, enable_thinking: false });
    for (const key of ["thinking", "reasoning_effort", "reasoning", "max_completion_tokens"]) {
      expect(body).not.toHaveProperty(key);
    }
    await service.invoke({
      pluginId: "literature-review", callId: "account-inherit", conversationId: "v", service: "model-inference",
      input: { messages: [{ role: "user", content: "Plan research" }] }
    });
    expect(body).toMatchObject(defaults);
    expect(account.provider.extraBody).toEqual(defaults);
  });

  it("reports a JSON response cut off at the token ceiling instead of returning half of it", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: "{\"risks\":[{\"item\":\"unfinis" }, finish_reason: "length" }]
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const service = createPluginModelInferenceService({
      resolveModel: async () => resolved(),
      fetch: fetch as typeof globalThis.fetch,
      retryBaseDelayMs: 0
    });
    const call = {
      pluginId: "legal-labor", callId: "truncated", conversationId: "v", service: "model-inference",
      input: { messages: [{ role: "user", content: "Diagnose" }], responseFormat: "json" as const, maxOutputTokens: 512 }
    };
    await expect(service.invoke(call)).rejects.toMatchObject({
      code: "model_response_truncated",
      message: expect.stringContaining("this request's 512-token output budget (maxOutputTokens)"),
      retryable: false
    });
    // Retrying cannot help, so the ceiling is reported after a single attempt.
    expect(fetch).toHaveBeenCalledTimes(1);

    // A text caller still gets the partial answer, along with the finish reason
    // it needs to judge whether the answer is usable.
    await expect(service.invoke({ ...call, input: { ...call.input, responseFormat: "text" as const } }))
      .resolves.toMatchObject({ content: "{\"risks\":[{\"item\":\"unfinis", finishReason: "length" });
  });

  it("names the ceiling when reasoning consumes the whole budget, rather than calling it an empty answer", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: "" }, finish_reason: "length" }],
      usage: { completion_tokens: 512, completion_tokens_details: { reasoning_tokens: 512 } }
    }), { status: 200, headers: { "content-type": "application/json" } }));
    const service = createPluginModelInferenceService({
      resolveModel: async () => resolved(),
      fetch: fetch as typeof globalThis.fetch,
      retryBaseDelayMs: 0
    });
    await expect(service.invoke({
      pluginId: "legal-labor", callId: "reasoned-away", conversationId: "v", service: "model-inference",
      input: { messages: [{ role: "user", content: "Diagnose" }], maxOutputTokens: 512 }
    })).rejects.toMatchObject({ code: "model_response_truncated", retryable: false,
      message: expect.stringContaining("contentCharacters=0; outputTokens=512; reasoningTokens=512; thinkingStrategy=inherit") });
    // Nothing about this is a JSON compatibility problem, so dropping the JSON
    // constraint and asking again would only spend the same budget twice.
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps reporting truncation after the JSON compatibility fallback rewrote the format", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{ message: { content: "" }, finish_reason: "stop" }]
      }), { status: 200, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{ message: { content: "{\"records\":[{\"item\":\"cut" }, finish_reason: "length" }]
      }), { status: 200, headers: { "content-type": "application/json" } }));
    const service = createPluginModelInferenceService({
      resolveModel: async () => resolved(),
      fetch: fetch as typeof globalThis.fetch,
      retryBaseDelayMs: 0
    });
    // The fallback asks again without response_format, but the caller still
    // wants JSON: handing it this body would make it report a malformed answer.
    await expect(service.invoke({
      pluginId: "legal-labor", callId: "fallback-truncated", conversationId: "v", service: "model-inference",
      input: { messages: [{ role: "user", content: "Diagnose" }], responseFormat: "json", maxAttempts: 1 }
    })).rejects.toMatchObject({ code: "model_response_truncated" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("treats a non-JSON gateway body as the transient upstream failure it is", async () => {
    const fetch = vi.fn()
      // What the account gateway answers, verbatim, when its upstream stalls.
      .mockResolvedValueOnce(new Response("stream timeout", { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{ message: { content: "{\"records\":[]}" }, finish_reason: "stop" }]
      }), { status: 200, headers: { "content-type": "application/json" } }));
    const service = createPluginModelInferenceService({
      resolveModel: async () => resolved(),
      fetch: fetch as typeof globalThis.fetch,
      retryBaseDelayMs: 0
    });
    await expect(service.invoke({
      pluginId: "legal-labor", callId: "stream-timeout", conversationId: "v", service: "model-inference",
      input: { messages: [{ role: "user", content: "Diagnose" }], responseFormat: "json" }
    })).resolves.toMatchObject({ content: "{\"records\":[]}" });
    expect(fetch).toHaveBeenCalledTimes(2);

    const exhausted = createPluginModelInferenceService({
      resolveModel: async () => resolved(),
      fetch: (async () => new Response("stream timeout", { status: 200 })) as typeof globalThis.fetch,
      retryBaseDelayMs: 0
    });
    // The body is quoted back, because "no content" and "a body we could not
    // read" send whoever is looking at this to different places.
    await expect(exhausted.invoke({
      pluginId: "legal-labor", callId: "stream-timeout-twice", conversationId: "v", service: "model-inference",
      input: { messages: [{ role: "user", content: "Diagnose" }] }
    })).rejects.toMatchObject({ code: "model_inference_failed", message: expect.stringContaining("stream timeout") });
  });

  it("retries transient gateway failures with the configured retry policy", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response("bad gateway", { status: 502 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{ message: { content: "recovered after 502" }, finish_reason: "stop" }]
      }), { status: 200, headers: { "content-type": "application/json" } }));
    const service = createPluginModelInferenceService({
      resolveModel: async () => resolved(),
      fetch: fetch as typeof globalThis.fetch,
      maxAttempts: 2,
      retryBaseDelayMs: 0
    });
    await expect(service.invoke({
      pluginId: "literature-review", callId: "retry-502", conversationId: "conversation-1", service: "model-inference",
      input: { messages: [{ role: "user", content: "Continue" }] }
    })).resolves.toMatchObject({ content: "recovered after 502" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("aborts an in-flight model request when the owning plugin run is cancelled", async () => {
    const requestStarted = Promise.withResolvers<void>();
    let receivedSignal: AbortSignal | undefined;
    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      receivedSignal = init?.signal ?? undefined;
      requestStarted.resolve();
      return await new Promise<Response>((_resolve, reject) => {
        receivedSignal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    });
    const controller = new AbortController();
    const service = createPluginModelInferenceService({
      resolveModel: async () => resolved(),
      fetch: fetch as typeof globalThis.fetch,
      maxAttempts: 1
    });
    const pending = service.invoke({
      pluginId: "literature-review", callId: "cancel-model", conversationId: "conversation-1", service: "model-inference",
      input: { messages: [{ role: "user", content: "Write" }] }, signal: controller.signal
    });
    await requestStarted.promise;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "plugin_call_cancelled", retryable: false });
    expect(receivedSignal?.aborted).toBe(true);
  });

  it("isolates an opted-out plugin cancellation from concurrent and subsequent inherited model calls", async () => {
    const model = resolved();
    if (!model.ok) throw new Error("fixture");
    model.context.model = "qwen3.8-max-0902";
    const defaults = { enable_thinking: true, reasoning_effort: "high", max_tokens: 8192 };
    model.provider.extraBody = structuredClone(defaults);
    const started = Promise.withResolvers<void>();
    const bodies: Record<string, any>[] = [];
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      if (body.messages[0].content === "cancel this call") {
        started.resolve();
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: "unaffected" }, finish_reason: "stop" }] }));
    });
    const service = createPluginModelInferenceService({ resolveModel: async () => model, fetch: fetch as typeof globalThis.fetch });
    const controller = new AbortController();
    const call = { pluginId: "literature-review", callId: "cancel-one", conversationId: "v", service: "model-inference" };
    const pending = service.invoke({ ...call, signal: controller.signal,
      input: { messages: [{ role: "user", content: "cancel this call" }], thinkingMode: "disabled" } });
    const cancelled = expect(pending).rejects.toMatchObject({ code: "plugin_call_cancelled", retryable: false });
    await started.promise;
    await expect(service.invoke({ ...call, pluginId: "legal-labor", callId: "concurrent-other-plugin",
      input: { messages: [{ role: "user", content: "inherited concurrent call" }] } })).resolves.toMatchObject({ content: "unaffected" });
    controller.abort();
    await cancelled;
    await expect(service.invoke({ ...call, pluginId: "other-plugin", callId: "after-cancel",
      input: { messages: [{ role: "user", content: "inherited subsequent call" }] } })).resolves.toMatchObject({ content: "unaffected" });
    expect(bodies[0]).toMatchObject({ enable_thinking: false });
    expect(bodies[1]).toMatchObject(defaults);
    expect(bodies[2]).toMatchObject(defaults);
    expect(model.provider.extraBody).toEqual(defaults);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("honors a bounded per-request timeout requested by a plugin", async () => {
    let receivedSignal: AbortSignal | undefined;
    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      receivedSignal = init?.signal ?? undefined;
      return await new Promise<Response>((_resolve, reject) => {
        receivedSignal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    });
    const service = createPluginModelInferenceService({
      resolveModel: async () => resolved(),
      fetch: fetch as typeof globalThis.fetch,
      maxAttempts: 1
    });
    await expect(service.invoke({
      pluginId: "literature-review", callId: "short-timeout", conversationId: "conversation-1", service: "model-inference",
      input: { messages: [{ role: "user", content: "Generate keywords" }], timeoutMs: 1_000 }
    })).rejects.toMatchObject({ code: "model_inference_timeout", retryable: true });
    expect(receivedSignal?.aborted).toBe(true);
  });

  it("delegates embedding inference to the Memory-owned current model without exposing configuration", async () => {
    const embeddingInference = vi.fn(async () => ({
      embeddings: [[1, 0], [0, 1]],
      model: { provider: "local", model: "Xenova/all-MiniLM-L6-v2", mode: "local" as const, dimension: 2 }
    }));
    const service = createPluginModelInferenceService({
      resolveModel: async () => null,
      embeddingInference
    });
    const result = await service.invoke({
      pluginId: "literature-review",
      callId: "call-embedding",
      conversationId: "conversation-1",
      service: "embedding-inference",
      input: { texts: ["section query", "evidence document"], role: "document" }
    });
    expect(result).toEqual({
      embeddings: [[1, 0], [0, 1]],
      model: { provider: "local", model: "Xenova/all-MiniLM-L6-v2", mode: "local", dimension: 2 }
    });
    expect(embeddingInference).toHaveBeenCalledWith(
      { texts: ["section query", "evidence document"], role: "document" },
      { signal: undefined }
    );
  });

  it("rejects invalid or unavailable embedding requests", async () => {
    const unavailable = createPluginModelInferenceService({ resolveModel: async () => null });
    await expect(unavailable.invoke({
      pluginId: "p", callId: "c", conversationId: "v", service: "embedding-inference", input: { texts: ["query"] }
    })).rejects.toMatchObject({ code: "embedding_unavailable", retryable: false });

    const embeddingInference = vi.fn();
    const available = createPluginModelInferenceService({ resolveModel: async () => null, embeddingInference });
    await expect(available.invoke({
      pluginId: "p", callId: "c", conversationId: "v", service: "embedding-inference", input: { texts: [] }
    })).rejects.toBeDefined();
    expect(embeddingInference).not.toHaveBeenCalled();
  });
});

function resolved(): ModelSelectionResolution {
  return {
    ok: true,
    context: {
      presetId: "agent-default", provider: "openai", endpointId: "default", protocol: "openai-chat-completions",
      model: "current-user-model", source: "byok", ownerAccountId: null, capability: "agent", capabilities: ["agent"]
    },
    provider: {
      provider: "openai", endpointId: "default", protocol: "openai-chat-completions",
      apiBase: "https://models.example/v1", apiKey: "secret-key", extraHeaders: {}, extraBody: {}
    }
  };
}
