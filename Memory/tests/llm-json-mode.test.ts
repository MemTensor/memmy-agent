import { afterEach, describe, expect, it, vi } from "vitest";
import type { LlmConfig } from "../src/config/index.js";
import { createLlmClient } from "../src/model/llm.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OpenAI-compatible JSON response formats", () => {
  const messages = [{ role: "user" as const, content: "Return JSON" }];
  const schema = { type: "object", required: ["en"], properties: { en: { type: "string" } } };
  const request = { operation: "field.intro", jsonMode: true, jsonSchema: schema };
  const strict = { type: "json_schema", json_schema: { name: "field_card", strict: true, schema } };

  async function sentFormat(config: Partial<LlmConfig>) {
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({
      choices: [{ message: { content: '{"en":"Project notes"}' }, finish_reason: "stop" }]
    }));
    vi.stubGlobal("fetch", fetchMock);
    await createLlmClient({ ...llmConfig(), ...config }).complete(messages, request);
    expect(fetchMock).toHaveBeenCalledOnce();
    return requestBody(fetchMock, 0).response_format;
  }

  it.each([
    ["https://api.deepseek.com/v1", "deepseek-chat"],
    ["https://API.DEEPSEEK.COM/chat/completions", "deepseek-v4-flash"],
    ["https://api.z.ai/api/paas/v4", "GLM-5.4"],
    ["https://api.z.ai/api/paas/v4", "glm-5.3"],
    ["https://api.z.ai/api/paas/v4", "glm-5.3-flash"],
    ["https://api.minimax.io/v1/", "MiniMax-M4"]
  ])("uses JSON object mode on %s for %s before sending", async (endpoint, model) => {
    expect(await sentFormat({ endpoint, model })).toEqual({ type: "json_object" });
  });

  it.each([
    ["https://api.deepseek.com.mock.test/v1", "deepseek-chat"],
    ["https://proxy.test/v1", "deepseek-v4-flash"],
    ["https://open.bigmodel.cn/api/paas/v4", "glm-5.4"],
    ["https://api.z.ai/api/paas/v4", "glm-5.3-preview"],
    ["https://api.minimax.chat/v1", "MiniMax-M4"],
    ["https://api-us.minimax.io/v1", "MiniMax-M4"],
    ["https://api.minimax.io/v1", "MiniMax-M4-Highspeed"],
    ["https://api.openai.com/v1", "gpt-4o"]
  ])("keeps the strict schema on %s for %s", async (endpoint, model) => {
    expect(await sentFormat({ endpoint, model })).toEqual(strict);
  });

  it("selects the format for the model actually sent in the request", async () => {
    const endpoint = "https://api.z.ai/api/paas/v4";
    expect(await sentFormat({ endpoint, model: "glm-5.4", extraBody: { model: "other" } })).toEqual(strict);
    expect(await sentFormat({ endpoint, model: "other", extraBody: { model: "glm-5.4" } })).toEqual({ type: "json_object" });
  });

  it("preserves the account gateway schema even with a direct provider hostname", async () => {
    const endpoint = "https://api.deepseek.com/v1";
    expect(await sentFormat({ endpoint, sourceProvider: "memmy_account" })).toEqual(strict);
    expect(await sentFormat({ endpoint: "https://api.deepseek.com/api/agentExternal/v1" })).toEqual(strict);
  });

  it.each([{ type: "text" }, { type: "json_object" }, { type: "json_schema", json_schema: { name: "custom" } }])(
    "respects explicit $type on a JSON-only host", async (format) => {
      expect(await sentFormat({
        endpoint: "https://api.deepseek.com/v1", extraBody: { response_format: format }
      })).toEqual(format);
    }
  );

  it("does not replay a schema request as text after a format error on a direct endpoint", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      error: "'response_format.type' must be 'json_schema' or 'text'"
    }), { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = createLlmClient({ ...llmConfig(), endpoint: "https://api.deepseek.com/v1" });
    await expect(client.complete(messages, request)).rejects.toThrow("response_format");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(requestBody(fetchMock, 0).response_format).toEqual({ type: "json_object" });
  });

  it("falls back to text when an endpoint rejects json_object and remembers the capability", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: "'response_format.type' must be 'json_schema' or 'text'"
      }), {
        status: 400,
        headers: { "content-type": "application/json" }
      }))
      .mockImplementation(async () => jsonResponse({
        choices: [{ message: { content: '{"ok":true}' }, finish_reason: "stop" }]
      }));
    vi.stubGlobal("fetch", fetchMock);
    const client = createLlmClient(llmConfig());

    await expect(client.completeJson<{ ok: boolean }>(
      [{ role: "user", content: "summarize" }],
      { operation: "capture.summarize" }
    )).resolves.toEqual({ ok: true });
    await expect(client.completeJson<{ ok: boolean }>(
      [{ role: "user", content: "reflect" }],
      { operation: "capture.alpha.reflection.score.v1" }
    )).resolves.toEqual({ ok: true });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(requestBody(fetchMock, 0)).toMatchObject({
      response_format: { type: "json_object" }
    });
    expect(requestBody(fetchMock, 1)).toMatchObject({
      response_format: { type: "text" }
    });
    expect(requestBody(fetchMock, 2)).toMatchObject({
      response_format: { type: "text" }
    });
  });

  it("does not retry unrelated invalid requests", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      error: { message: "model does not exist" }
    }), {
      status: 400,
      headers: { "content-type": "application/json" }
    }));
    vi.stubGlobal("fetch", fetchMock);
    const client = createLlmClient(llmConfig());

    await expect(client.completeJson(
      [{ role: "user", content: "summarize" }],
      { operation: "capture.summarize" }
    )).rejects.toThrow("model does not exist");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

function llmConfig(): LlmConfig {
  return {
    provider: "openai_compatible",
    endpoint: "http://127.0.0.1:1234/v1",
    model: "local-model",
    apiKey: "lm-studio",
    enableThinking: false,
    temperature: 0,
    maxTokens: 512,
    timeoutMs: 5_000,
    maxRetries: 0,
    malformedRetries: 0
  };
}

function requestBody(fetchMock: ReturnType<typeof vi.fn<typeof fetch>>, index: number): Record<string, unknown> {
  const [, init] = fetchMock.mock.calls[index] as [Parameters<typeof fetch>[0], RequestInit];
  return JSON.parse(String(init.body)) as Record<string, unknown>;
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}
