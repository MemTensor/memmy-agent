import OpenAI from "openai";
import { describe, expect, it, vi } from "vitest";
import { compactMemmyModelRequest, isModelContextOverflow } from "../../../src/core/agent-runtime/model-context-recovery.js";
import { AgentHook } from "../../../src/core/agent-runtime/hook.js";
import { AgentRunner, AgentRunSpec } from "../../../src/core/agent-runtime/runner.js";
import { createTurnCancellationBoundary } from "../../../src/core/agent-runtime/turn-cancellation-boundary.js";
import { LLMResponse, ToolCallRequest } from "../../../src/providers/base.js";
import { OpenAICompatProvider } from "../../../src/providers/openai-compat-provider.js";
import { estimatePromptTokens } from "../../../src/utils/helpers.js";

const rejection = "InternalError.Algo.InvalidParameter: Range of input length should be [1, 30720]";
const exchange = (id: string, name = "exec", args = {}, content: any = "result ".repeat(600)) => [
  { role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] },
  { role: "tool", tool_call_id: id, name, content },
];
const messages = () => [
  { role: "system", content: "Host identity and permission rules" },
  { role: "developer", content: "Workspace rules" },
  { role: "user", content: "Create a PDF once and report its path" },
  ...exchange("skill", "read_shared_skill", { name: "pdf" }, "Keep PDF instructions"),
  ...exchange("rules", "read_file", { path: "/workspace/AGENTS.md" }, "Keep workspace instructions"),
  ...exchange("local-skill", "read_file", { path: "/skills/pdf/SKILL.md" }, "Keep local skill instructions"),
  ...exchange("write", "write_file", { path: "/workspace/confirmed.pdf", content: "large payload ".repeat(800) }),
  ...exchange("image", "read_file", { path: "/workspace/preview.png" }, [{ type: "image_url", image_url: { url: "https://example.com/preview.png" } }]),
  ...exchange("old"),
  { role: "user", content: "Do not publish anything" },
  ...exchange("recent"), ...exchange("last", "exec", {}, "confirmed.pdf exists"),
];
const overflow = () => new LLMResponse({ content: rejection, finishReason: "error", errorStatusCode: 400, errorShouldRetry: false });
const compact = (body: Record<string, any>) => compactMemmyModelRequest(Buffer.from(JSON.stringify(body)));

describe("MemMate request context recovery", () => {
  it("preserves instructions, user messages, latest image, recent pairs and the original body", () => {
    const original = { model: "auto", stream: true, tools: [{ type: "function", function: { name: "exec" } }], messages: messages() };
    const snapshot = structuredClone(original);
    const bytes = compact(original)!;
    const reduced = JSON.parse(Buffer.from(bytes).toString());
    expect(bytes.byteLength).toBeLessThan(Buffer.byteLength(JSON.stringify(original)) / 2);
    expect(reduced.tools).toEqual(original.tools);
    for (const message of original.messages.filter(m => ["system", "developer", "user"].includes(m.role))) {
      expect(reduced.messages).toContainEqual(message);
    }
    const ids = reduced.messages.filter((m: any) => m.role === "tool").map((m: any) => m.tool_call_id);
    expect(ids).toEqual(["skill", "rules", "local-skill", "image", "recent", "last"]);
    expect(reduced.messages.flatMap((m: any) => m.tool_calls?.map((c: any) => c.id) ?? [])).toEqual(ids);
    expect(original).toEqual(snapshot);
    expect(compact(reduced)).toBeUndefined();
  });

  it("removes complete multi-call groups and preserves incomplete or mismatched groups", () => {
    const multi = { role: "assistant", content: "", tool_calls: [exchange("a")[0].tool_calls![0], exchange("b")[0].tool_calls![0]] };
    const input = [
      { role: "user", content: "continue" }, exchange("pending")[0],
      exchange("mismatch")[0], { ...exchange("mismatch")[1], tool_call_id: "different" },
      multi, exchange("a")[1], exchange("b")[1], ...exchange("recent"), ...exchange("last"),
    ];
    const reduced = JSON.parse(Buffer.from(compact({ messages: input })!).toString()).messages;
    expect(reduced).toContainEqual(input[1]);
    expect(reduced).toContainEqual(input[2]);
    expect(reduced).toContainEqual(input[3]);
    expect(reduced).not.toContainEqual(multi);
    expect(reduced.filter((m: any) => m.role === "tool").map((m: any) => m.tool_call_id)).toEqual(["different", "recent", "last"]);
  });

  it.each(["context_length_exceeded", "maximum context length", "input is too long", "prompt is too large", "input tokens exceed", rejection])("recognizes %s", value => {
    expect(isModelContextOverflow(value)).toBe(true);
  });

  it.each([null, 400, "InvalidParameter: temperature out of range", "request rate limit exceeded"])("does not classify unrelated errors: %s", value => {
    expect(isModelContextOverflow(value)).toBe(false);
  });

  it.each(["buffered", "hook", "progress"])("recovers a %s request without executing old tools or rewriting history", async mode => {
    const initial = messages();
    const snapshot = structuredClone(initial);
    const send = vi.fn().mockResolvedValueOnce(overflow()).mockResolvedValueOnce(new LLMResponse({ content: "confirmed.pdf" }));
    const provider = { chatWithRetry: send, chatStreamWithRetry: send, supportsProgressDeltas: true };
    const tools = { getDefinitions: () => [], execute: vi.fn() };
    const hook = new AgentHook();
    if (mode === "hook") vi.spyOn(hook, "wantsStreaming").mockReturnValue(true);
    const result = await new AgentRunner(provider as any).run(new AgentRunSpec({
      messages: initial, provider: provider as any, tools, hook, model: "gpt-4.1", maxIterations: 1,
      streamProgressDeltas: mode === "progress", progressCallback: mode === "progress" ? vi.fn() : undefined,
    }));
    expect(result.stopReason).toBe("completed");
    expect(result.content).toBe("confirmed.pdf");
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0].messages.length).toBeLessThan(send.mock.calls[0][0].messages.length);
    expect(tools.execute).not.toHaveBeenCalled();
    expect(initial).toEqual(snapshot);
    expect(result.messages.slice(0, initial.length)).toEqual(snapshot);
    expect(JSON.stringify(result.messages)).not.toContain("were omitted");
  });

  it("bounds repeated rejection to one recovery and reports failure", async () => {
    const send = vi.fn().mockResolvedValue(overflow());
    const provider = { chatWithRetry: send };
    const result = await new AgentRunner(provider as any).run(new AgentRunSpec({ messages: messages(), model: "gpt-4.1", maxIterations: 5 }));
    expect(send).toHaveBeenCalledTimes(2);
    expect(result.stopReason).toBe("error");
    expect(result.content).toContain(rejection);
  });

  it("uses the same protected exchanges when the local input estimate overflows", async () => {
    const initial = messages();
    const reduced = JSON.parse(Buffer.from(compact({ messages: initial })!).toString()).messages;
    const budget = estimatePromptTokens(reduced) + 100;
    expect(estimatePromptTokens(initial)).toBeGreaterThan(budget);
    const send = vi.fn(async () => new LLMResponse({ content: "done" }));
    const provider = { chatWithRetry: send };
    const result = await new AgentRunner(provider as any).run(new AgentRunSpec({
      messages: initial, model: "gpt-4.1", contextWindowTokens: 100_000, maxTokens: 100, contextBlockLimit: budget,
    }));
    expect(result.stopReason).toBe("completed");
    expect(send).toHaveBeenCalledOnce();
    expect((send.mock.calls[0] as unknown as [any])[0].messages).toEqual(reduced);
    expect(result.messages.slice(0, initial.length)).toEqual(initial);
  });

  it("does not retry a late overflow after the request timed out", async () => {
    vi.useFakeTimers();
    try {
      let rejectInput!: (response: LLMResponse) => void;
      const send = vi.fn(() => new Promise<LLMResponse>(resolve => { rejectInput = resolve; }));
      const provider = { chatWithRetry: send };
      const run = new AgentRunner(provider as any).run(new AgentRunSpec({ messages: messages(), model: "gpt-4.1", llmTimeoutS: 1 }));
      await vi.advanceTimersByTimeAsync(1001);
      const result = await run;
      expect(result.response.errorKind).toBe("timeout");
      rejectInput(overflow());
      await vi.advanceTimersByTimeAsync(0);
      expect(send).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["minimal", "unrelated", "status", "content", "reasoning", "tool", "abort", "closed"])("does not recover %s requests", async kind => {
    const abort = new AbortController();
    const boundary = createTurnCancellationBoundary({ turnId: "turn", signal: abort.signal });
    const send = vi.fn(async (args: any) => {
      const response = overflow();
      if (kind === "unrelated") response.content = "temperature out of range";
      if (kind === "status") response.errorStatusCode = 500;
      if (kind === "content") await args.onContentDelta("partial content");
      if (kind === "reasoning") await args.onThinkingDelta("partial reasoning");
      if (kind === "tool") response.toolCalls = [new ToolCallRequest({ id: "pending", name: "exec" })];
      if (kind === "abort") abort.abort();
      if (kind === "closed") boundary.close("ended");
      return response;
    });
    const hook = new AgentHook();
    vi.spyOn(hook, "wantsStreaming").mockReturnValue(true);
    const provider = { chatStreamWithRetry: send };
    await new AgentRunner(provider as any).run(new AgentRunSpec({
      messages: kind === "minimal" ? messages().slice(0, 3) : messages(), model: "gpt-4.1",
      hook, abortSignal: abort.signal, boundary, maxIterations: 1,
    }));
    expect(send).toHaveBeenCalledOnce();
  });

  it("executes a new tool once even when its followup request needs recovery", async () => {
    const send = vi.fn().mockResolvedValueOnce(new LLMResponse({ content: "writing", toolCalls: [new ToolCallRequest({ id: "new", name: "write_file" })] }))
      .mockResolvedValueOnce(overflow()).mockResolvedValueOnce(new LLMResponse({ content: "done" }));
    const provider = { chatWithRetry: send };
    const execute = vi.fn(async () => "saved");
    const checkpointCallback = vi.fn();
    const result = await new AgentRunner(provider as any).run(new AgentRunSpec({
      messages: messages(), model: "gpt-4.1", tools: { getDefinitions: () => [], execute }, checkpointCallback, maxIterations: 2,
    }));
    expect(result.stopReason).toBe("completed");
    expect(execute).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(checkpointCallback.mock.calls)).not.toContain("were omitted");
    expect(result.messages.filter(m => m.tool_call_id === "new")).toHaveLength(1);
    expect(result.messages.some(m => m.tool_call_id === "write")).toBe(true);
  });

  it.each([false, true])("recovers through the real OpenAI SDK transport (stream=%s)", async streaming => {
    const requests: any[] = [];
    const fetch = vi.fn(async (_url: any, init: any) => {
      requests.push(JSON.parse(init.body));
      if (requests.length === 1) return new Response(JSON.stringify({ error: { message: rejection } }), { status: 400, headers: { "content-type": "application/json" } });
      return streaming
        ? new Response('data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } })
        : new Response(JSON.stringify({ choices: [{ message: { content: "done" }, finish_reason: "stop" }] }), { headers: { "content-type": "application/json" } });
    });
    const provider = new OpenAICompatProvider({ apiKey: "test", apiBase: "https://llm.example/v1", defaultModel: "gpt-4.1" });
    provider.apiType = "chatCompletions";
    provider.client = new OpenAI({ apiKey: "test", baseURL: "https://llm.example/v1", maxRetries: 0, fetch });
    const hook = new AgentHook();
    vi.spyOn(hook, "wantsStreaming").mockReturnValue(streaming);
    const result = await new AgentRunner(provider).run(new AgentRunSpec({ messages: messages(), model: "gpt-4.1", hook, maxIterations: 1 }));
    expect(result.content).toBe("done");
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1]).length).toBeLessThan(JSON.stringify(requests[0]).length);
    expect(requests[1].messages.some((m: any) => m.tool_call_id === "write")).toBe(false);
    expect(requests[1].messages.some((m: any) => m.tool_call_id === "rules")).toBe(true);
  });
});
