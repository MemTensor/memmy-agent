import OpenAI from "openai";
import { describe, expect, it, vi } from "vitest";
import { consumeSdkStream } from "../../src/providers/openai-responses/parsing.js";
import { OpenAICompatProvider } from "../../src/providers/openai-compat-provider.js";

const text = { choices: [{ delta: { content: "partial answer" }, finish_reason: null }] };
const call = (arguments_: string) => ({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "exec", arguments: arguments_ } }] } }] });
const terminal = (reason = "stop") => ({ choices: [{ delta: {}, finish_reason: reason }] });
function setup(frames: unknown[], holdOpen = false) {
  const fetch = vi.fn(async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(frames.map(frame => `data: ${frame === "[DONE]" ? frame : JSON.stringify(frame)}\n\n`).join("")));
      if (!holdOpen) controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } }));
  const provider = new OpenAICompatProvider({ apiKey: "test", apiBase: "https://llm.example/v1", apiType: "chatCompletions" });
  provider.client = new OpenAI({ apiKey: "test", baseURL: "https://llm.example/v1", maxRetries: 0, fetch });
  return { provider, fetch };
}

describe("Chat stream completion boundary", () => {
  it("preserves partial text, reports missing termination and never retries EOF", async () => {
    const { provider, fetch } = setup([text]);
    const onContentDelta = vi.fn();
    const result = await provider.chatStreamWithRetry({ messages: [], onContentDelta });
    expect(result).toMatchObject({ finishReason: "error", errorCode: "MODEL_RESPONSE_INTERRUPTED", partialContent: "partial answer", errorShouldRetry: false });
    expect(onContentDelta).toHaveBeenCalledWith("partial answer");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([
    [call('{"command":'), undefined],
    [call('{"command":'), terminal("tool_calls")],
    [call('{"command":"echo ok"}'), terminal("length")],
    [call('{"command":"echo ok"}'), terminal("content_filter")],
    [call('{"command":"echo ok"}'), { error: { code: "denied", message: "provider refused" } }],
  ])("never exposes executable data for incomplete, invalid or rejected calls", async (fragment, end) => {
    const { provider } = setup([text, fragment, ...(end ? [end] : [])]);
    const onToolCallDelta = vi.fn();
    const result = await provider.chatStream({ messages: [], onToolCallDelta });
    expect(result.shouldExecuteTools).toBe(false);
    expect(result.toolCalls).toEqual([]);
    expect(onToolCallDelta).not.toHaveBeenCalled();
  });

  it("releases a complete validated call only after the terminal event", async () => {
    const { provider } = setup([call('{"command":"echo ok"}'), terminal("tool_calls")]);
    const onToolCallDelta = vi.fn();
    const result = await provider.chatStream({ messages: [], onToolCallDelta });
    expect(result.shouldExecuteTools).toBe(true);
    expect(onToolCallDelta).toHaveBeenCalledExactlyOnceWith({ index: 0, call_id: "call_1", name: "exec", arguments_delta: '{"command":"echo ok"}' });
  });

  it("classifies socket interruption and preserves received text", async () => {
    const { provider } = setup([]);
    provider.client = { chat: { completions: { create: async () => (async function* () {
      yield text;
      yield call('{"command":');
      throw new Error("socket reset");
    })() } } };
    const onToolCallDelta = vi.fn();
    const result = await provider.chatStream({ messages: [], onToolCallDelta });
    expect(result).toMatchObject({ errorCode: "MODEL_RESPONSE_INTERRUPTED", partialContent: "partial answer", errorShouldRetry: false });
    expect(onToolCallDelta).not.toHaveBeenCalled();
  });

  it("classifies idle timeout separately", async () => {
    vi.stubEnv("MEMMY_AGENT_STREAM_IDLE_TIMEOUT_S", "0.01");
    try {
      const { provider } = setup([]);
      provider.client = { chat: { completions: { create: async () => ({
        [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }),
      }) } } };
      const result = await provider.chatStream({ messages: [] });
      expect(result).toMatchObject({ errorCode: "MODEL_STREAM_IDLE_TIMEOUT", errorKind: "timeout", errorShouldRetry: false });
    } finally { vi.unstubAllEnvs(); }
  });

  it("rejects executable data arriving after the Chat terminal marker", async () => {
    const { provider } = setup([terminal(), call('{"command":"echo ok"}')]);
    const onToolCallDelta = vi.fn();
    const result = await provider.chatStream({ messages: [], onToolCallDelta });
    expect(result.errorCode).toBe("MODEL_RESPONSE_INTERRUPTED");
    expect(onToolCallDelta).not.toHaveBeenCalled();
  });

  it.each(["eof", "failed", "incomplete"])("holds Responses tool data until a successful outcome (%s)", async outcome => {
    const onToolCallDelta = vi.fn();
    async function* stream() {
      yield { type: "response.output_item.added", item: { type: "function_call", call_id: "c1", id: "fc1", name: "exec", arguments: "" } };
      yield { type: "response.function_call_arguments.delta", call_id: "c1", delta: '{"command":' };
      if (outcome !== "eof") yield { type: `response.${outcome}`, response: { status: outcome, incomplete_details: { reason: "max_output_tokens" } } };
    }
    if (outcome === "incomplete") expect((await consumeSdkStream(stream(), { onToolCallDelta }))[1]).toEqual([]);
    else await expect(consumeSdkStream(stream(), { onToolCallDelta })).rejects.toThrow();
    expect(onToolCallDelta).not.toHaveBeenCalled();
  });

  it("accepts a raw [DONE] marker even when the provider omits finish_reason", async () => {
    const { provider, fetch } = setup([text, call('{"command":"echo ok"}'), "[DONE]"], true);
    const onToolCallDelta = vi.fn();
    const result = await provider.chatStream({ messages: [], onToolCallDelta });
    expect(result).toMatchObject({ finishReason: "stop", content: "partial answer" });
    expect(result.shouldExecuteTools).toBe(true);
    expect(onToolCallDelta).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("keeps explicit provider errors authoritative", async () => {
    const { provider } = setup([text, { error: { code: "quota_exhausted", message: "quota exhausted" } }]);
    const result = await provider.chatStream({ messages: [] });
    expect(result.errorCode).toBe("quota_exhausted");
    expect(result.partialContent).toBe("partial answer");
  });
});
