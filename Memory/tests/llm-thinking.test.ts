import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadMemmyConfig, type LlmConfig } from "../src/config/index.js";
import { syncMemoryModelCatalog } from "../src/config/model-catalog.js";
import { createLlmClient } from "../src/model/llm.js";

const roots: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("memory LLM thinking configuration", () => {
  it.each(["openai_responses", "sglang", "vllm"] as const)(
    "preserves the explicit %s provider in fixed memory configuration",
    (provider) => {
      const root = mkdtempSync(join(tmpdir(), "memmy-provider-"));
      roots.push(root);
      const file = join(root, "config.yaml");
      writeFileSync(file, YAML.stringify({
        memmyMemory: {
          roleRouting: { summary: "fixed" },
          summary: { provider, endpoint: "https://api.example.test/v1", model: "qwen3.8-27b" }
        }
      }));

      expect(loadMemmyConfig(file).config.summary.provider).toBe(provider);
    }
  );

  it.each(["sglang", "vllm"] as const)(
    "keeps %s thinking in the chat template after saving the account evolution model",
    async (provider) => {
      const folder = mkdtempSync(join(tmpdir(), "memmy-catalog-thinking-"));
      roots.push(folder);
      const file = join(folder, "config.yaml");
      const evolution = {
        provider,
        endpoint: `https://${provider}.example.test/v1`,
        model: "qwen3-8b",
        extraBody: { chat_template_kwargs: { tokenizer_option: "preserved" } }
      };
      const memory = { roleRouting: { evolution: "fixed" }, evolution };
      const root = {
        app: { userMode: "account", userId: "owner" },
        modelAssignments: { account: { ownerAccountId: "owner" } },
        memmyMemory: memory
      };
      syncMemoryModelCatalog(root, memory, { evolution });
      writeFileSync(file, YAML.stringify(root));

      const fetchMock = openAiFetch();
      vi.stubGlobal("fetch", fetchMock);
      const effective = loadMemmyConfig(file).config.evolution;
      await createLlmClient(effective).complete([{ role: "user", content: "evolve" }], {
        operation: "evolution.induction",
        thinkingMode: "disabled"
      });
      expect(requestBody(fetchMock)).toMatchObject({
        chat_template_kwargs: { enable_thinking: false, tokenizer_option: "preserved" }
      });
      expect(requestBody(fetchMock)).not.toHaveProperty("enable_thinking");
      expect(effective.provider).toBe(provider);
    }
  );

  it.each(["sglang", "vllm"] as const)(
    "requires an explicit endpoint for the %s provider",
    async (provider) => {
      const fetchMock = openAiFetch();
      vi.stubGlobal("fetch", fetchMock);
      const client = createLlmClient(llmConfig({
        provider,
        endpoint: undefined,
        model: "qwen3-8b"
      }));

      expect(client.isConfigured()).toBe(false);
      await expect(client.complete([{ role: "user", content: "filter" }], {
        operation: "retrieval.filter"
      })).rejects.toThrow(`LLM provider is not configured: ${provider}`);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it("sends every Bailian thinking switch to the Memmy account gateway", async () => {
    const fetchMock = openAiFetch();
    vi.stubGlobal("fetch", fetchMock);
    const client = createLlmClient(llmConfig({
      sourceProvider: "memmy_account",
      vendor: "openai_compatible",
      endpoint: "https://apigw.example/api/agentExternal/v1",
      model: "memory_summary",
      enableThinking: false,
      thinkingBudget: 1_000
    }));

    await client.completeJson([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });
    const disabled = requestBody(fetchMock);
    expect(disabled).toMatchObject({
      enable_thinking: false,
      thinking: { type: "disabled" },
      response_format: { type: "json_object" },
      temperature: 0.2
    });
    expect(disabled).not.toHaveProperty("thinking_budget");
    expect(disabled).not.toHaveProperty("reasoning_effort");

    fetchMock.mockClear();
    await client.completeJson([{ role: "user", content: "evolve" }], {
      operation: "evolution.induction",
      thinkingMode: "enabled"
    });
    const enabled = requestBody(fetchMock);
    expect(enabled).toMatchObject({
      enable_thinking: true,
      thinking: { type: "enabled" },
      thinking_budget: 1_000
    });
    expect(enabled).not.toHaveProperty("response_format");
  });

  it("recognizes the account gateway behind a custom provider preset", async () => {
    const fetchMock = openAiFetch();
    vi.stubGlobal("fetch", fetchMock);

    await createLlmClient(llmConfig({
      sourceProvider: "openai",
      vendor: "openai_compatible",
      endpoint: "https://api.memmy.cn/api/agentExternal/v1",
      model: "memory_summary"
    })).completeJson([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({
      enable_thinking: false,
      thinking: { type: "disabled" },
      response_format: { type: "json_object" }
    });

    fetchMock.mockClear();
    await createLlmClient(llmConfig({
      sourceProvider: "openai",
      vendor: "openai_compatible",
      endpoint: "https://api.openai.com/v1",
      model: "gpt-4o-mini"
    })).completeJson([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });
    const ordinary = requestBody(fetchMock);
    expect(ordinary).not.toHaveProperty("enable_thinking");
    expect(ordinary).not.toHaveProperty("thinking");
  });

  it("disables thinking for account-mode memory models resolved from the runtime config", async () => {
    const { config } = loadMemmyConfig(writeAccountRuntimeConfig());
    const fetchMock = openAiFetch();
    vi.stubGlobal("fetch", fetchMock);

    for (const [llm, operation] of [
      [config.summary, "retrieval.query_extract.v1"],
      [config.summary, "retrieval.filter.v1"],
      [config.evolution, "retrieval.query_rewrite.v1"]
    ] as const) {
      fetchMock.mockClear();
      await createLlmClient(llm).completeJson([{ role: "user", content: "query" }], {
        operation,
        thinkingMode: "disabled"
      });
      expect(requestBody(fetchMock)).toMatchObject({
        model: llm.model,
        enable_thinking: false,
        thinking: { type: "disabled" }
      });
    }

    fetchMock.mockClear();
    await createLlmClient(config.evolution).completeJson([{ role: "user", content: "evolve" }], {
      operation: "evolution.induction",
      thinkingMode: "enabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({
      model: "memory_evolution",
      enable_thinking: true,
      thinking: { type: "enabled" },
      thinking_budget: 1_000
    });
  });

  it("sends the selected endpoint headers and body options", async () => {
    const fetchMock = openAiFetch();
    vi.stubGlobal("fetch", fetchMock);
    const client = createLlmClient(llmConfig({
      extraHeaders: { "x-endpoint-tenant": "tenant-1" },
      extraBody: { endpoint_option: "exact-endpoint" }
    }));

    await client.complete([{ role: "user", content: "summarize" }], {
      operation: "test.endpoint-options"
    });

    const [, init] = fetchMock.mock.calls[0] as [Parameters<typeof fetch>[0], RequestInit];
    expect(new Headers(init.headers).get("x-endpoint-tenant")).toBe("tenant-1");
    expect(requestBody(fetchMock)).toMatchObject({ endpoint_option: "exact-endpoint" });
  });

  it("overrides account Qwen per operation and omits incompatible JSON mode while thinking", async () => {
    const fetchMock = openAiFetch();
    vi.stubGlobal("fetch", fetchMock);
    const client = createLlmClient(llmConfig({
      vendor: "qwen",
      endpoint: "https://account-gateway.example/v1",
      model: "memory_evolution",
      enableThinking: true,
      thinkingBudget: 1_000
    }));

    await client.completeJson([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({
      enable_thinking: false,
      response_format: { type: "json_object" }
    });
    expect(requestBody(fetchMock)).not.toHaveProperty("thinking_budget");

    fetchMock.mockClear();
    await client.completeJson([{ role: "user", content: "evolve" }], {
      operation: "evolution.induction",
      thinkingMode: "enabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({
      enable_thinking: true,
      thinking_budget: 1_000
    });
    expect(requestBody(fetchMock)).not.toHaveProperty("response_format");
  });

  it("disables thinking for the account summary alias without knowing its upstream model", async () => {
    const fetchMock = openAiFetch();
    vi.stubGlobal("fetch", fetchMock);
    const client = createLlmClient(llmConfig({
      vendor: "openai_compatible",
      sourceProvider: "memmy_account",
      endpoint: "https://account-gateway.example/v1",
      model: "memory_summary"
    }), { modelRole: "memory_summary" });

    await client.completeJson([{ role: "user", content: "extract keywords" }], {
      operation: "retrieval.query_extract",
      thinkingMode: "disabled",
      maxTokens: 320
    });

    expect(requestBody(fetchMock)).toMatchObject({
      model: "memory_summary",
      enable_thinking: false,
      max_tokens: 320,
      response_format: { type: "json_object" }
    });
    expect(requestBody(fetchMock)).not.toHaveProperty("thinking_budget");
  });

  it("controls the account evolution alias per operation and keeps its thinking budget", async () => {
    const fetchMock = openAiFetch();
    vi.stubGlobal("fetch", fetchMock);
    const client = createLlmClient(llmConfig({
      vendor: "openai_compatible",
      sourceProvider: "memmy_account",
      endpoint: "https://account-gateway.example/v1",
      model: "memory_evolution",
      enableThinking: true,
      thinkingBudget: 1_000
    }));

    await client.completeJson([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({
      enable_thinking: false,
      response_format: { type: "json_object" }
    });
    expect(requestBody(fetchMock)).not.toHaveProperty("thinking_budget");

    fetchMock.mockClear();
    await client.completeJson([{ role: "user", content: "evolve" }], {
      operation: "evolution.induction",
      thinkingMode: "enabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({
      enable_thinking: true,
      thinking_budget: 1_000
    });
    expect(requestBody(fetchMock)).not.toHaveProperty("response_format");
  });

  it.each(["memory_summary", "memory_evolution"])("does not infer account thinking controls for a BYOK %s alias", async (model) => {
    const fetchMock = openAiFetch();
    vi.stubGlobal("fetch", fetchMock);
    const client = createLlmClient(llmConfig({
      vendor: "openai_compatible",
      sourceProvider: "openai",
      model
    }));

    await client.completeJson([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });

    expect(requestBody(fetchMock)).not.toHaveProperty("enable_thinking");
    expect(requestBody(fetchMock)).not.toHaveProperty("thinking_budget");
    expect(requestBody(fetchMock)).not.toHaveProperty("thinking");
  });

  it("does not add a thinking budget to user-configured Qwen requests", async () => {
    const fetchMock = openAiFetch();
    vi.stubGlobal("fetch", fetchMock);
    const client = createLlmClient(llmConfig({
      vendor: "qwen",
      endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      model: "qwen3.7-plus",
      enableThinking: true
    }));

    await client.complete([{ role: "user", content: "evolve" }], {
      operation: "evolution.induction",
      thinkingMode: "enabled"
    });

    expect(requestBody(fetchMock)).toMatchObject({ enable_thinking: true });
    expect(requestBody(fetchMock)).not.toHaveProperty("thinking_budget");
  });

  it.each(["sglang", "vllm"] as const)(
    "routes Qwen thinking through chat_template_kwargs for the %s provider",
    async (provider) => {
      const fetchMock = openAiFetch();
      vi.stubGlobal("fetch", fetchMock);
      const client = createLlmClient(llmConfig({
        provider,
        vendor: "qwen",
        endpoint: `https://${provider}.example/v1`,
        model: "qwen3.8-27b",
        enableThinking: true,
        extraBody: { chat_template_kwargs: { tokenizer_option: "preserved" } }
      }));

      await client.complete([{ role: "user", content: "filter" }], {
        operation: "retrieval.filter",
        thinkingMode: "disabled"
      });
      expect(requestBody(fetchMock)).toMatchObject({
        chat_template_kwargs: {
          enable_thinking: false,
          tokenizer_option: "preserved"
        }
      });
      expect(requestBody(fetchMock)).not.toHaveProperty("enable_thinking");

      fetchMock.mockClear();
      await client.complete([{ role: "user", content: "evolve" }], {
        operation: "evolution.induction",
        thinkingMode: "enabled"
      });
      expect(requestBody(fetchMock)).toMatchObject({
        chat_template_kwargs: { enable_thinking: true }
      });
    }
  );

  it.each(["sglang", "vllm"] as const)(
    "replaces malformed chat_template_kwargs for the %s provider",
    async (provider) => {
      const fetchMock = openAiFetch();
      vi.stubGlobal("fetch", fetchMock);
      const client = createLlmClient(llmConfig({
        provider,
        vendor: "qwen",
        endpoint: `https://${provider}.example/v1`,
        model: "qwen3.8-27b",
        enableThinking: true,
        extraBody: {
          chat_template_kwargs: "invalid",
          tokenizer_option: "preserved"
        }
      }));

      await client.complete([{ role: "user", content: "filter" }], {
        operation: "retrieval.filter",
        thinkingMode: "disabled"
      });

      expect(requestBody(fetchMock)).toMatchObject({
        chat_template_kwargs: { enable_thinking: false },
        tokenizer_option: "preserved"
      });
      expect(requestBody(fetchMock)).not.toHaveProperty("enable_thinking");
    }
  );

  it.each(["sglang", "vllm"] as const)(
    "routes inferred thinking styles through chat_template_kwargs for the %s provider",
    async (provider) => {
      const fetchMock = openAiFetch();
      vi.stubGlobal("fetch", fetchMock);

      for (const [vendor, model, disabled, enabled] of [
        [
          "deepseek",
          "deepseek-v3.2",
          { thinking: { type: "disabled" } },
          { thinking: { type: "enabled" } }
        ],
        [
          "openai_compatible",
          "gpt-5.2",
          { reasoning_effort: "none" },
          { reasoning_effort: "medium" }
        ]
      ] as const) {
        const client = createLlmClient(llmConfig({
          provider,
          vendor,
          endpoint: `https://${provider}.example/v1`,
          model,
          enableThinking: true,
          extraBody: { chat_template_kwargs: { tokenizer_option: "preserved" } }
        }));

        await client.complete([{ role: "user", content: "filter" }], {
          operation: "retrieval.filter",
          thinkingMode: "disabled"
        });
        expect(requestBody(fetchMock)).toMatchObject({
          chat_template_kwargs: { ...disabled, tokenizer_option: "preserved" }
        });
        expect(requestBody(fetchMock)).not.toHaveProperty("thinking");
        expect(requestBody(fetchMock)).not.toHaveProperty("reasoning_effort");

        fetchMock.mockClear();
        await client.complete([{ role: "user", content: "evolve" }], {
          operation: "evolution.induction",
          thinkingMode: "enabled"
        });
        expect(requestBody(fetchMock)).toMatchObject({
          chat_template_kwargs: { ...enabled, tokenizer_option: "preserved" }
        });
        expect(requestBody(fetchMock)).not.toHaveProperty("thinking");
        expect(requestBody(fetchMock)).not.toHaveProperty("reasoning_effort");
        fetchMock.mockClear();
      }
    }
  );

  it("keeps chat_template_kwargs opt-in data isolated on the generic OpenAI-compatible provider", async () => {
    const fetchMock = openAiFetch();
    vi.stubGlobal("fetch", fetchMock);
    const client = createLlmClient(llmConfig({
      provider: "openai_compatible",
      vendor: "qwen",
      endpoint: "https://cloud-provider.example/v1",
      model: "qwen3.8-27b",
      extraBody: { chat_template_kwargs: { tokenizer_option: "preserved" } }
    }));

    await client.complete([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });

    expect(requestBody(fetchMock)).toMatchObject({
      enable_thinking: false,
      chat_template_kwargs: { tokenizer_option: "preserved" }
    });
    expect(requestBody(fetchMock).chat_template_kwargs).toEqual({ tokenizer_option: "preserved" });
  });

  it.each([
    ["DeepSeek", "deepseek", "https://api.deepseek.com", "deepseek-v4-pro"],
    ["Zhipu", "zhipu", "https://open.bigmodel.cn/api/paas/v4", "glm-5.1"],
    ["Kimi", "kimi", "https://api.moonshot.cn/v1", "kimi-k2.6"],
    ["Baidu", "baidu", "https://api.baiduqianfan.ai/v1", "deepseek-v3.2"],
    ["Doubao", "doubao", "https://ark.cn-beijing.volces.com/api/v3", "doubao-seed-2.0-lite"],
    ["Xiaomi MiMo", "xiaomi", "https://api.xiaomimimo.com/v1", "mimo-v2.5-pro"]
  ] as const)("maps %s thinking.type for online and evolution calls", async (_label, vendor, endpoint, model) => {
    const fetchMock = openAiFetch();
    vi.stubGlobal("fetch", fetchMock);
    const client = createLlmClient(llmConfig({ vendor, endpoint, model, enableThinking: true }));

    await client.complete([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({ thinking: { type: "disabled" } });

    fetchMock.mockClear();
    await client.complete([{ role: "user", content: "evolve" }], {
      operation: "evolution.induction",
      thinkingMode: "enabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({ thinking: { type: "enabled" } });
  });

  it("leaves StepFun requests free of thinking switches", async () => {
    const fetchMock = openAiFetch();
    vi.stubGlobal("fetch", fetchMock);
    const client = createLlmClient(llmConfig({
      vendor: "stepfun",
      endpoint: "https://api.stepfun.com/v1",
      model: "step-3.5-flash",
      enableThinking: true
    }));

    await client.complete([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });

    const body = requestBody(fetchMock);
    expect(body).not.toHaveProperty("thinking");
    expect(body).not.toHaveProperty("enable_thinking");
    expect(body).not.toHaveProperty("reasoning_effort");
  });

  it.each([
    "ernie-5.0-thinking-preview",
    "qwen3-32b"
  ])("uses Baidu enable_thinking for %s", async (model) => {
    const fetchMock = openAiFetch();
    vi.stubGlobal("fetch", fetchMock);
    const client = createLlmClient(llmConfig({
      vendor: "baidu",
      endpoint: "https://api.baiduqianfan.ai/v1",
      model,
      enableThinking: true
    }));

    await client.complete([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({ enable_thinking: false });
  });

  it("uses gateway semantics before the retained model vendor", async () => {
    const fetchMock = openAiFetch();
    vi.stubGlobal("fetch", fetchMock);
    const dashscopeDeepSeek = createLlmClient(llmConfig({
      vendor: "deepseek",
      endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      model: "deepseek-v4-pro"
    }));
    await dashscopeDeepSeek.complete([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({ enable_thinking: false });
    expect(requestBody(fetchMock)).not.toHaveProperty("thinking");

    fetchMock.mockClear();
    const dashscopeMiniMax = createLlmClient(llmConfig({
      vendor: "minimax",
      endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1",
      model: "MiniMax-M3"
    }));
    await dashscopeMiniMax.complete([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({ thinking: { type: "disabled" } });

    fetchMock.mockClear();
    await dashscopeMiniMax.complete([{ role: "user", content: "evolve" }], {
      operation: "evolution.induction",
      thinkingMode: "enabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({ thinking: { type: "adaptive" } });
  });

  it("keeps thinking enabled when the selected model cannot disable it", async () => {
    const fetchMock = openAiFetch();
    vi.stubGlobal("fetch", fetchMock);

    const directMiniMax = createLlmClient(llmConfig({
      vendor: "minimax",
      endpoint: "https://minimax-proxy.example/v1",
      model: "MiniMax-M2.7"
    }));
    await directMiniMax.complete([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({ reasoning_split: true });

    for (const model of ["kimi-k2.7-code", "deepseek-r1", "qwen3-30b-a3b-thinking-2507"]) {
      fetchMock.mockClear();
      const client = createLlmClient(llmConfig({
        endpoint: "https://compatible.example/v1",
        model
      }));
      await client.complete([{ role: "user", content: "filter" }], {
        operation: "retrieval.filter",
        thinkingMode: "disabled"
      });
      expect(requestBody(fetchMock)).not.toHaveProperty("thinking");
      expect(requestBody(fetchMock)).not.toHaveProperty("enable_thinking");
    }
  });

  it("disables direct MiniMax M3 but keeps direct MiniMax M2 thinking", async () => {
    const fetchMock = openAiFetch();
    vi.stubGlobal("fetch", fetchMock);
    const m3 = createLlmClient(llmConfig({
      vendor: "minimax",
      endpoint: "https://minimax-proxy.example/v1",
      model: "MiniMax-M3"
    }));

    await m3.complete([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({ thinking: { type: "disabled" } });
    expect(requestBody(fetchMock)).not.toHaveProperty("reasoning_split");

    fetchMock.mockClear();
    await m3.complete([{ role: "user", content: "evolve" }], {
      operation: "evolution.induction",
      thinkingMode: "enabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({
      thinking: { type: "adaptive" },
      reasoning_split: true
    });
  });

  it.each(["sglang", "vllm"] as const)(
    "routes M3.1 Flash summary effort through chat_template_kwargs for the %s provider",
    async (provider) => {
      const fetchMock = openAiFetch();
      vi.stubGlobal("fetch", fetchMock);
      const client = createLlmClient(llmConfig({
        provider,
        vendor: "minimax",
        endpoint: `https://${provider}.example/v1`,
        model: "MiniMax-M3.1-Flash-Preview",
        extraBody: { chat_template_kwargs: { tokenizer_option: "preserved" } }
      }));

      await client.completeJson([{ role: "user", content: "summarize" }], {
        operation: "capture.summarize",
        thinkingMode: "disabled"
      });

      const body = requestBody(fetchMock);
      expect(body).toHaveProperty("reasoning_split", true);
      expect(body.chat_template_kwargs).toEqual({
        thinking: { type: "adaptive" },
        reasoning_effort: "low",
        tokenizer_option: "preserved"
      });
      expect(body).not.toHaveProperty("thinking");
      expect(body).not.toHaveProperty("reasoning_effort");
    }
  );

  it.each([
    ["minimax", "https://api.minimax.io/v1", "MiniMax-M3.1-Flash-Preview", { thinking: { type: "adaptive" }, reasoning_split: true }],
    ["openai_compatible", "https://compatible.example/v1", "MiniMax-M3.1-Flash", { thinking: { type: "adaptive" }, reasoning_split: true }],
    ["minimax", "https://dashscope.aliyuncs.com/compatible-mode/v1", "MiniMax-M3.1-Flash-Preview", { thinking: { type: "adaptive" } }],
    ["openai_compatible", "https://openrouter.ai/api/v1", "minimax/minimax-m3.1-flash-preview", { reasoning: { effort: "low" } }],
    ["openai_compatible", "https://openrouter.ai/api/v1", "minimax/minimax-m3.1-flash:free", { reasoning: { effort: "low" } }]
  ] as const)("keeps M3.1 Flash thinking for %s at %s", async (vendor, endpoint, model, expected) => {
    const fetchMock = openAiFetch();
    vi.stubGlobal("fetch", fetchMock);

    for (const enableThinking of [false, true]) {
      for (const thinkingMode of ["disabled", "enabled"] as const) {
        fetchMock.mockClear();
        await createLlmClient(llmConfig({ vendor, endpoint, model, enableThinking }))
          .completeJson([{ role: "user", content: "summarize" }], {
            operation: "capture.summarize",
            thinkingMode
          });

        const body = requestBody(fetchMock);
        expect(body).toMatchObject({ model, ...expected });
        expect(body).not.toHaveProperty("enable_thinking");
        if (endpoint.includes("openrouter")) {
          expect(body).not.toHaveProperty("reasoning_effort");
        } else {
          expect(body).toHaveProperty("reasoning_effort", "low");
        }
        if (endpoint.includes("dashscope")) {
          expect(body).not.toHaveProperty("response_format");
        }
      }
    }
  });

  it("uses low effort with default MiniMax thinking on Anthropic-compatible summaries", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({
      content: [{ type: "thinking", thinking: "reasoning" }, { type: "text", text: '{"ok":true}' }]
    }));
    vi.stubGlobal("fetch", fetchMock);

    await createLlmClient(llmConfig({
      provider: "anthropic",
      vendor: "minimax",
      endpoint: "https://api.minimax.io/anthropic/v1/messages",
      model: "MiniMax-M3.1-Flash-Preview",
      enableThinking: true
    })).completeJson([{ role: "user", content: "summarize" }], {
      operation: "capture.summarize",
      thinkingMode: "disabled"
    });

    expect(requestBody(fetchMock)).not.toHaveProperty("thinking");
    expect(requestBody(fetchMock)).toHaveProperty("output_config", { effort: "low" });
  });

  it("keeps non-summary MiniMax requests and ordinary M3 free of summary effort overrides", async () => {
    const fetchMock = openAiFetch();
    vi.stubGlobal("fetch", fetchMock);
    for (const [model, operation] of [
      ["minimax-m3.1-flash", "evolution.induction"],
      ["MiniMax-M3", "capture.summarize"]
    ] as const) {
      fetchMock.mockClear();
      await createLlmClient(llmConfig({ vendor: "minimax", model }))
        .completeJson([{ role: "user", content: "summarize" }], { operation });
      expect(requestBody(fetchMock)).not.toHaveProperty("reasoning_effort");
    }
  });

  it("maps OpenRouter and OpenAI reasoning controls without disabling mandatory reasoning", async () => {
    const fetchMock = openAiFetch();
    vi.stubGlobal("fetch", fetchMock);
    const openRouter = createLlmClient(llmConfig({
      endpoint: "https://openrouter.ai/api/v1",
      model: "anthropic/claude-sonnet-4"
    }));
    await openRouter.complete([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({ reasoning: { effort: "none" } });

    fetchMock.mockClear();
    const mandatoryOpenRouter = createLlmClient(llmConfig({
      endpoint: "https://openrouter.ai/api/v1",
      model: "google/gemini-3.5-flash"
    }));
    await mandatoryOpenRouter.complete([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({ reasoning: { effort: "medium" } });

    fetchMock.mockClear();
    const gpt51 = createLlmClient(llmConfig({ vendor: "openai_compatible", model: "gpt-5.1-mini" }));
    await gpt51.complete([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({ reasoning_effort: "none" });

    fetchMock.mockClear();
    const o3 = createLlmClient(llmConfig({ vendor: "openai_compatible", model: "o3-mini" }));
    await o3.complete([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({ reasoning_effort: "medium" });
    expect(requestBody(fetchMock)).not.toHaveProperty("temperature");

    fetchMock.mockClear();
    await createLlmClient(llmConfig({ model: "gpt-4.1-mini", enableThinking: true }))
      .complete([{ role: "user", content: "ordinary" }], { operation: "test.ordinary" });
    expect(requestBody(fetchMock)).not.toHaveProperty("reasoning_effort");
    expect(requestBody(fetchMock)).toMatchObject({ temperature: 0.2 });
  });

  it("omits immutable temperature for Moonshot Kimi K2 models", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({
      choices: [{ message: { content: "ok" } }]
    }));
    vi.stubGlobal("fetch", fetchMock);

    await createLlmClient(llmConfig({
      vendor: "kimi",
      endpoint: "https://compatible.example/v1",
      model: "kimi-k2.5",
      temperature: 0.2
    })).complete([{ role: "user", content: "summarize" }], {
      operation: "test.kimi",
      temperature: 0
    });

    expect(requestBody(fetchMock)).toMatchObject({ model: "kimi-k2.5" });
    expect(requestBody(fetchMock)).not.toHaveProperty("temperature");
  });

  it("maps Gemini controls and keeps non-disableable Gemini models thinking", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({
      candidates: [{ content: { parts: [{ text: "ok" }] } }]
    }));
    vi.stubGlobal("fetch", fetchMock);

    await createLlmClient(llmConfig({
      provider: "gemini",
      endpoint: "https://generativelanguage.googleapis.com/v1beta",
      model: "gemini-2.5-flash",
      enableThinking: false
    })).complete([{ role: "user", content: "summarize" }], { operation: "test.gemini" });

    expect(requestBody(fetchMock)).toMatchObject({
      generationConfig: {
        thinkingConfig: {
          thinkingBudget: 0
        }
      }
    });

    fetchMock.mockClear();
    await createLlmClient(llmConfig({
      provider: "gemini",
      endpoint: "https://generativelanguage.googleapis.com/v1beta",
      model: "gemini-2.5-pro",
      enableThinking: false
    })).complete([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });

    expect(requestBody(fetchMock)).toMatchObject({
      generationConfig: {
        thinkingConfig: {
          thinkingBudget: -1
        }
      }
    });

    fetchMock.mockClear();
    await createLlmClient(llmConfig({
      provider: "gemini",
      endpoint: "https://generativelanguage.googleapis.com/v1beta",
      model: "gemini-3.1-pro-preview"
    })).complete([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({
      generationConfig: { thinkingConfig: { thinkingLevel: "high" } }
    });

    fetchMock.mockClear();
    await createLlmClient(llmConfig({
      provider: "gemini",
      endpoint: "https://generativelanguage.googleapis.com/v1beta",
      model: "gemini-1.5-flash",
      enableThinking: true
    })).complete([{ role: "user", content: "ordinary" }], { operation: "test.gemini-old" });
    expect(requestBody(fetchMock).generationConfig).not.toHaveProperty("thinkingConfig");
  });

  it("maps Anthropic disabled, manual, adaptive, and always-on thinking modes", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => jsonResponse({
      content: [{ type: "text", text: "ok" }]
    }));
    vi.stubGlobal("fetch", fetchMock);

    const manual = createLlmClient(llmConfig({
      provider: "anthropic",
      endpoint: "https://api.anthropic.com/v1/messages",
      model: "claude-sonnet-4",
      maxTokens: 1600,
      enableThinking: true
    }));
    await manual.complete([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({ thinking: { type: "disabled" }, max_tokens: 1600 });

    fetchMock.mockClear();
    await manual.complete([{ role: "user", content: "evolve" }], {
      operation: "evolution.induction",
      thinkingMode: "enabled"
    });

    expect(requestBody(fetchMock)).toMatchObject({
      thinking: {
        type: "enabled",
        budget_tokens: 4096
      },
      temperature: 1,
      max_tokens: 8192
    });

    fetchMock.mockClear();
    const adaptive = createLlmClient(llmConfig({
      provider: "anthropic",
      endpoint: "https://api.anthropic.com/v1/messages",
      model: "claude-sonnet-4-6",
      enableThinking: true
    }));
    await adaptive.complete([{ role: "user", content: "evolve" }], {
      operation: "evolution.induction",
      thinkingMode: "enabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({
      thinking: { type: "adaptive" },
      output_config: { effort: "medium" },
      max_tokens: 8192
    });

    fetchMock.mockClear();
    await createLlmClient(llmConfig({
      provider: "anthropic",
      endpoint: "https://api.anthropic.com/v1/messages",
      model: "claude-opus-4-7"
    })).complete([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({ thinking: { type: "disabled" } });
    expect(requestBody(fetchMock)).not.toHaveProperty("temperature");

    fetchMock.mockClear();
    const alwaysOn = createLlmClient(llmConfig({
      provider: "anthropic",
      endpoint: "https://api.anthropic.com/v1/messages",
      model: "claude-mythos-5",
      enableThinking: false
    }));
    await alwaysOn.complete([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({
      thinking: { type: "adaptive" },
      output_config: { effort: "medium" }
    });
  });

  it("maps Bedrock manual/adaptive controls and host per-call overrides", async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes("/model/")) {
        return jsonResponse({ output: { message: { content: [{ text: "ok" }] } } });
      }
      return jsonResponse({ text: "ok" });
    });
    vi.stubGlobal("fetch", fetchMock);

    const bedrock = createLlmClient(llmConfig({
      provider: "bedrock",
      endpoint: "https://bedrock-runtime.test",
      model: "anthropic.claude-sonnet-4-v1:0",
      enableThinking: true
    }));
    await bedrock.complete([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({
      additionalModelRequestFields: { thinking: { type: "disabled" } }
    });

    fetchMock.mockClear();
    await bedrock.complete([{ role: "user", content: "evolve" }], {
      operation: "evolution.induction",
      thinkingMode: "enabled"
    });

    expect(requestBody(fetchMock)).toMatchObject({
      additionalModelRequestFields: {
        thinking: {
          type: "enabled",
          budget_tokens: 4096
        }
      },
      inferenceConfig: { maxTokens: 8192 }
    });

    fetchMock.mockClear();
    await createLlmClient(llmConfig({
      provider: "bedrock",
      endpoint: "https://bedrock-runtime.test",
      model: "anthropic.claude-opus-4-7-v1:0",
      enableThinking: false
    })).complete([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({
      additionalModelRequestFields: {
        thinking: { type: "adaptive" },
        output_config: { effort: "medium" }
      },
      inferenceConfig: { maxTokens: 8192 }
    });

    fetchMock.mockClear();
    const host = createLlmClient(llmConfig({
      provider: "host",
      endpoint: "https://host-llm.test/complete",
      model: "host-model",
      enableThinking: true
    }));
    await host.complete([{ role: "user", content: "filter" }], {
      operation: "retrieval.filter",
      thinkingMode: "disabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({ enableThinking: false });

    fetchMock.mockClear();
    await host.complete([{ role: "user", content: "evolve" }], {
      operation: "evolution.induction",
      thinkingMode: "enabled"
    });
    expect(requestBody(fetchMock)).toMatchObject({ enableThinking: true });
  });
});

function openAiFetch(): ReturnType<typeof vi.fn<typeof fetch>> {
  return vi.fn<typeof fetch>(async () => jsonResponse({
    choices: [{ message: { content: "{\"ok\":true}" } }]
  }));
}

function llmConfig(overrides: Partial<LlmConfig> = {}): LlmConfig {
  return {
    provider: "openai_compatible",
    endpoint: "https://api.example.test/v1",
    model: "summary-model",
    apiKey: "sk-test",
    enableThinking: false,
    temperature: 0.2,
    maxTokens: 1200,
    timeoutMs: 60_000,
    maxRetries: 0,
    malformedRetries: 0,
    ...overrides
  };
}

function writeAccountRuntimeConfig(): string {
  const root = mkdtempSync(join(tmpdir(), "memmy-llm-thinking-"));
  roots.push(root);
  const accountPreset = (model: string, capability: string) => ({
    provider: "memmy_account",
    endpoint: "memory",
    model,
    source: "account",
    ownerAccountId: "user_account",
    capabilities: [capability]
  });
  const configPath = join(root, "config.yaml");
  writeFileSync(configPath, YAML.stringify({
    providers: {
      memmy_account: {
        apiKey: "cloud-uuid",
        ownerAccountId: "user_account",
        endpoints: {
          memory: {
            apiBase: "https://apigw.example/api/agentExternal/v1",
            protocol: "memmy-account"
          }
        }
      }
    },
    modelPresets: {
      "memmy-account-agent": accountPreset("agent_chat", "agent"),
      "memmy-account-summary": accountPreset("memory_summary", "memory_summary"),
      "memmy-account-evolution": accountPreset("memory_evolution", "memory_evolution")
    },
    modelAssignments: {
      byok: {},
      account: {
        ownerAccountId: "user_account",
        agent: { candidates: ["memmy-account-agent"], default: "memmy-account-agent" },
        memorySummary: "memmy-account-summary",
        memoryEvolution: "memmy-account-evolution"
      }
    },
    app: { userMode: "account", userId: "user_account" },
    memmyMemory: { userId: "user_account" }
  }));
  return configPath;
}

function requestBody(fetchMock: ReturnType<typeof vi.fn<typeof fetch>>): Record<string, unknown> {
  const [, init] = fetchMock.mock.calls[0] as [Parameters<typeof fetch>[0], RequestInit | undefined];
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}
