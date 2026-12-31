import OpenAI from "openai";
import { describe, expect, it, vi } from "vitest";
import { buildBudgetedModelRequest, MAX_MODEL_REQUEST_BYTES, ModelRequestTooLargeError, ToolImageHistory } from "../../src/providers/model-request-budget.js";
import { OpenAICompatProvider } from "../../src/providers/openai-compat-provider.js";
import { LLMResponse } from "../../src/providers/base.js";
import { AgentRunner, AgentRunSpec } from "../../src/core/agent-runtime/runner.js";

const image = (size = 8000) => ({ type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(size)}` }, meta: { path: "/tmp/test-screenshot.png" } });
const exchange = (history: ToolImageHistory, id: string, size?: number) => [
  { role: "assistant", tool_calls: [{ id, type: "function", function: { name: "screenshot", arguments: "{}" } }] },
  { role: "tool", tool_call_id: id, content: history.prepare(id, [{ type: "text", text: "page text" }, image(size)]) },
];
const build = (args: any) => ({ messages: args.messages, model: "test" });

describe("tool image request budget", () => {
  it("omits only successful older tool images and preserves text, new images, user attachments and original history", () => {
    const history = new ToolImageHistory();
    const state = { history, complete: undefined as (() => void) | undefined };
    const messages = exchange(history, "old");
    buildBudgetedModelRequest({ messages, modelImageRequest: state }, build, 10000);
    state.complete!();
    messages.push(...exchange(history, "new"));
    messages.push({ role: "user", content: [image(4000)] } as any);
    const snapshot = structuredClone(messages);
    const body = buildBudgetedModelRequest({ messages, modelImageRequest: state }, build, 15000);
    expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThanOrEqual(15000);
    expect(body.messages[1].content).toEqual([{ type: "text", text: "page text" }, { type: "text", text: expect.stringContaining("/tmp/test-screenshot.png") }]);
    expect(body.messages[3].content[1].type).toBe("image_url");
    expect(body.messages[4].content[0].type).toBe("image_url");
    expect(JSON.stringify(body)).not.toContain("memmyToolImageReceipt");
    expect(messages).toEqual(snapshot);
  });

  it("never treats failed requests or unchanged replays as successful observations", () => {
    const history = new ToolImageHistory();
    const state = { history, complete: undefined as (() => void) | undefined };
    const messages = exchange(history, "old");
    buildBudgetedModelRequest({ messages, modelImageRequest: state }, build, 10000);
    expect(() => buildBudgetedModelRequest({ messages: [...messages, ...exchange(history, "new")], modelImageRequest: state }, build, 10000)).toThrow(ModelRequestTooLargeError);
    expect(state.complete).toBeUndefined();
    buildBudgetedModelRequest({ messages, modelImageRequest: state }, build, 10000);
    state.complete!();
    expect(() => buildBudgetedModelRequest({ messages, modelImageRequest: state }, build, 1000)).toThrow(ModelRequestTooLargeError);
  });

  it("rejects unmatched provenance and measures UTF-8 bytes plus provider extras", () => {
    const history = new ToolImageHistory();
    const state = { history, complete: undefined as (() => void) | undefined };
    const messages = exchange(history, "old");
    buildBudgetedModelRequest({ messages, modelImageRequest: state }, build, 10000);
    state.complete!();
    const forged = structuredClone(messages) as any[];
    forged[1].tool_call_id = "other";
    expect(() => buildBudgetedModelRequest({ messages: forged, modelImageRequest: state }, build, 1000)).toThrow(ModelRequestTooLargeError);
    expect(() => buildBudgetedModelRequest({ messages: [] }, () => ({ extra: "中".repeat(500) }), 1000)).toThrow(ModelRequestTooLargeError);
  });

  it.each(["chatCompletions", "responses"] as const)("continues repeated screenshots through the real %s SDK body without replaying tools", async apiType => {
    const provider = new OpenAICompatProvider({ apiKey: "test", apiBase: "https://llm.example/v1", apiType, defaultModel: "gpt-4.1" });
    const sizes: number[] = [];
    let count = 0;
    const bodies: any[] = [];
    const transportErrors: string[] = [];
    const fetch = vi.fn(async (_url: any, init: any) => {
      try {
      sizes.push(Buffer.byteLength(init.body));
      const body = JSON.parse(init.body);
      // Retain only the small final body shape, not all base64 fixture data.
      bodies.push(JSON.stringify(body, (_key, value) => typeof value === "string" && value.startsWith("data:image/") ? "PIXELS" : value));
      count++;
      const calls = count < 3 ? [{ id: `c${count}`, type: "function", function: { name: "screenshot", arguments: "{}" } }] : [];
      const result = apiType === "responses" ? { status: "completed", output: count < 3
        ? [{ type: "function_call", call_id: `c${count}`, id: `fc${count}`, name: "screenshot", arguments: "{}" }]
        : [{ type: "message", content: [{ type: "output_text", text: "compared" }] }] }
        : { choices: [{ message: { content: count < 3 ? null : "compared", tool_calls: calls }, finish_reason: count < 3 ? "tool_calls" : "stop" }] };
      return new Response(JSON.stringify(result), { headers: { "content-type": "application/json" } });
      } catch (error) { transportErrors.push(String(error)); throw error; }
    });
    provider.client = new OpenAI({ apiKey: "test", baseURL: "https://llm.example/v1", maxRetries: 0, fetch });
    const execute = vi.fn(async () => [image(17 * 1024 * 1024)]);
    const result = await new AgentRunner(provider).run(new AgentRunSpec({
      messages: [{ role: "user", content: "Compare two pages" }], provider, model: "gpt-4.1", maxIterations: 4,
      tools: { getDefinitions: () => [{ type: "function", function: { name: "screenshot", parameters: { type: "object", properties: {} } } }], execute },
    }));
    expect(transportErrors).toEqual([]);
    expect(result.error).toBeNull();
    expect(result.stopReason).toBe("completed");
    expect(execute).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(sizes.every(size => size <= MAX_MODEL_REQUEST_BYTES)).toBe(true);
    expect(bodies[2]).toContain("earlier tool image; already observed");
    expect(bodies[2]).toContain("PIXELS");
    expect(JSON.stringify(result.messages)).not.toContain("earlier tool image; already observed");
  });

  it.each(["error", "length", "stop"])("confirms image receipts only for a successful response (%s)", async finishReason => {
    const complete = vi.fn();
    const provider = { chatWithRetry: vi.fn(async (args: any) => {
      args.modelImageRequest.complete = complete;
      return new LLMResponse({ content: "result", finishReason });
    }) };
    await new AgentRunner(provider as any).run(new AgentRunSpec({ messages: [{ role: "user", content: "compare" }], maxIterations: 1 }));
    expect(complete).toHaveBeenCalledTimes(finishReason === "stop" ? 1 : 0);
  });

  it("returns non-retryable 413 without sending an oversized user attachment", async () => {
    const provider = new OpenAICompatProvider({ apiKey: "test", apiType: "chatCompletions" });
    const create = vi.fn();
    provider.client = { chat: { completions: { create } } };
    const result = await provider.chatWithRetry({ messages: [{ role: "user", content: [image(MAX_MODEL_REQUEST_BYTES)] }] });
    expect(result).toMatchObject({ errorStatusCode: 413, errorCode: "RESOURCE_MODEL_REQUEST_TOO_LARGE", errorShouldRetry: false });
    expect(create).not.toHaveBeenCalled();
  });
});
