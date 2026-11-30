/** Asr service tests. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import YAML from "yaml";
import { registerAsrRoutes } from "../adapters/inbound/local-api/routes/asr.js";
import { createHttpCloudClient } from "../adapters/outbound/cloud-client/index.js";
import { describe, expect, it } from "vitest";
import { createMemmyConfigWriter } from "../infrastructure/memmy-config/index.js";
import { createAsrService } from "../services/asr-service.js";
import { HTTP_STATUS_BY_CODE } from "../services/error-envelope.js";

describe("asr service", () => {
  it.each(["prepare", "transcribe"])("uses the existing error contract for an unavailable model during %s", async operation => {
    const fixture = catalogFixture("byok");
    try {
      const config = YAML.parse(readFileSync(fixture.configPath, "utf8"));
      config.modelAssignments.byok.asr = "missing-asr";
      writeFileSync(fixture.configPath, YAML.stringify(config));
      const service = createAsrService({
        bootstrapRepository: { getAppSettings: () => ({ userMode: "byok" }) },
        memmyConfigWriter: createMemmyConfigWriter({ configPath: fixture.configPath }),
        cloudClient: { transcribeAudio: async () => { throw new Error("must not upload audio"); } }
      });
      const error = await (operation === "prepare" ? service.prepare()
        : service.transcribe({ audioBase64: "AQ==", mimeType: "audio/wav" })).catch(error => error);
      expect(error).toMatchObject({ code: "invalid_argument", message: "Assigned ASR model is unavailable" });
      expect(HTTP_STATUS_BY_CODE[error.code as keyof typeof HTTP_STATUS_BY_CODE]).toBe(400);
    } finally { fixture.dispose(); }
  });

  it.each(["account", "byok"] as const)("prepares %s recordings without adding BYOK realtime support", async mode => {
    const fixture = catalogFixture(mode);
    try {
      const service = createAsrService({
        bootstrapRepository: { getAppSettings: () => ({ userMode: mode }) },
        accountSessionRepository: {
          get: () => ({ authenticated: true, profile: { userId: "owner-a" } }) as any,
          getCloudUuid: () => "pinned-account-token"
        },
        memmyConfigWriter: createMemmyConfigWriter({ configPath: fixture.configPath }),
        cloudClient: { transcribeAudio: async () => { throw new Error("no HTTP call during preparation"); } }
      });
      const prepared = await service.prepare();
      expect(prepared.transport).toBe(mode === "account" ? "websocket" : "http");
      if (prepared.transport === "websocket") {
        expect(service.getSession(prepared.sessionId).context.source).toBe("account");
        service.release(prepared.sessionId);
        expect(() => service.getSession(prepared.sessionId)).toThrow("expired");
      } else expect(prepared).toEqual({ transport: "http" });
    } finally { fixture.dispose(); }
  });

  it.each(["account-b", null])("rejects platform fallback after switching account to %s", async next => {
    const fixture = catalogFixture("account"); let token: string | null = "account-a"; let uploaded = false;
    try {
      const service = createAsrService({
        bootstrapRepository: { getAppSettings: () => ({ userMode: "account" }) },
        accountSessionRepository: { get: () => ({ authenticated: true, profile: { userId: "owner-a" } }) as any, getCloudUuid: () => token },
        memmyConfigWriter: createMemmyConfigWriter({ configPath: fixture.configPath }),
        cloudClient: { transcribeAudio: async () => { uploaded = true; return { text: "wrong account", modelId: "asr", provider: "memmy_account" }; } }
      });
      const prepared = await service.prepare(); token = next;
      if (prepared.transport !== "websocket") throw new Error("expected platform model");
      await expect(service.transcribe({ sessionId: prepared.sessionId, audioBase64: "AQ==", mimeType: "audio/wav" }))
        .rejects.toMatchObject({ code: "model_config_changed" });
      expect(uploaded).toBe(false);
    } finally { fixture.dispose(); }
  });
  it("uses platform HTTP for fallback even if the assignment changes to BYOK", async () => {
    const fixture = catalogFixture("account"); const uploads: string[] = [];
    try {
      const service = createAsrService({
        bootstrapRepository: { getAppSettings: () => ({ userMode: "account" }) },
        accountSessionRepository: { get: () => ({ authenticated: true, profile: { userId: "owner-a" } }) as any, getCloudUuid: () => "account-a" },
        memmyConfigWriter: createMemmyConfigWriter({ configPath: fixture.configPath }),
        fetch: async () => { throw new Error("BYOK must not receive platform audio"); },
        cloudClient: { transcribeAudio: async input => { uploads.push(input.uuid); return { text: "HTTP complete", modelId: "asr", provider: "memmy_account" }; } }
      });
      const prepared = await service.prepare();
      if (prepared.transport !== "websocket") throw new Error("expected platform model");
      const config = YAML.parse(readFileSync(fixture.configPath, "utf8")); config.modelAssignments.account.asr = "byok-asr";
      writeFileSync(fixture.configPath, YAML.stringify(config));
      await expect(service.transcribe({ sessionId: prepared.sessionId, audioBase64: "AQ==", mimeType: "audio/wav" }))
        .resolves.toMatchObject({ text: "HTTP complete", source: "account" });
      expect(uploads).toEqual(["account-a"]);
    } finally { fixture.dispose(); }
  });

  it("keeps BYOK on HTTP when it is selected in account mode", async () => {
    const fixture = catalogFixture("account");
    try {
      const config = YAML.parse(readFileSync(fixture.configPath, "utf8"));
      config.modelAssignments.account.asr = "byok-asr";
      writeFileSync(fixture.configPath, YAML.stringify(config));
      const service = createAsrService({
        bootstrapRepository: { getAppSettings: () => ({ userMode: "account" }) },
        accountSessionRepository: {
          get: () => ({ authenticated: true, profile: { userId: "owner-a" } }) as any,
          getCloudUuid: () => "account-token"
        },
        memmyConfigWriter: createMemmyConfigWriter({ configPath: fixture.configPath }),
        cloudClient: { transcribeAudio: async () => { throw new Error("no cloud HTTP call"); } }
      });
      expect((await service.prepare()).transport).toBe("http");
    } finally { fixture.dispose(); }
  });

  it("transcribes BYOK audio with qwen3-asr-flash through DashScope OpenAI-compatible API", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fixture = catalogFixture("byok");
    const service = createAsrService({
      bootstrapRepository: {
        getAppSettings: () => ({ userMode: "byok" })
      },
      accountSessionRepository: {
        get: () => ({ authenticated: false }) as any,
        getCloudUuid: () => null
      },
      memmyConfigWriter: createMemmyConfigWriter({ configPath: fixture.configPath }),
      cloudClient: {
        transcribeAudio: async () => {
          throw new Error("cloud path should not be used");
        }
      },
      fetch: async (input, init) => {
        calls.push({ url: input.toString(), init: init ?? {} });
        return new Response(JSON.stringify({ choices: [{ message: { content: "你好，Memmy" } }] }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      },
      now: () => "2026-06-15T10:00:00.000Z"
    });

    const result = await service.transcribe({ audioBase64: "UklGRg==", mimeType: "audio/wav", durationMs: 1200 });

    expect(result).toEqual({
      text: "你好，Memmy",
      modelId: "qwen3-asr-flash",
      provider: "dashscope",
      source: "byok",
      transcribedAt: "2026-06-15T10:00:00.000Z"
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions");
    expect(calls[0]?.init.headers).toMatchObject({
      Authorization: "Bearer endpoint-secret",
      "x-endpoint-auth": "endpoint",
      "content-type": "application/json"
    });
    expect(JSON.parse(String(calls[0]?.init.body))).toMatchObject({
      model: "qwen3-asr-flash",
      stream: false,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "input_audio",
              input_audio: {
                data: "data:audio/wav;base64,UklGRg=="
              }
            }
          ]
        }
      ],
      asr_options: {
        enable_itn: false
      },
      language_hints: ["zh", "en"]
    });
    fixture.dispose();
  });

  it("transcribes an account recording through the local API and returns its cloud settlement and segments", async () => {
    const fixture = catalogFixture("account");
    const app = Fastify();
    const segments = [{ text: "云端识别", speakerId: 0, startMs: 0, endMs: 800 }];
    const settlement = { userId: "owner-a", callId: "call-1", accountVersion: 7 };
    let uploads = 0;
    const cloudClient = createHttpCloudClient({
      baseUrl: "https://cloud.test.invalid",
      fetchImpl: async (url, init) => {
        uploads += 1;
        expect(String(url)).toBe("https://cloud.test.invalid/api/agentAsr/transcriptions");
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer cloud-login-jwt");
        const form = init?.body;
        if (!(form instanceof FormData)) throw new Error("Expected a multipart recording");
        const file = form.get("file");
        if (!(file instanceof Blob)) throw new Error("Expected an audio file");
        expect(file.type).toBe("audio/webm");
        expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([1]));
        expect(form.get("durationMs")).toBe("800");
        expect(form.get("diarization")).toBe("true");
        return Response.json({ code: 0, data: { text: "云端识别", segments, ...settlement } });
      }
    });
    try {
      const asr = createAsrService({
        bootstrapRepository: { getAppSettings: () => ({ userMode: "account" }) },
        accountSessionRepository: {
          get: () => ({ authenticated: true, profile: { userId: "owner-a" } }) as any,
          getCloudUuid: () => "cloud-login-jwt"
        },
        memmyConfigWriter: createMemmyConfigWriter({ configPath: fixture.configPath }),
        cloudClient,
        fetch: async () => { throw new Error("Unexpected direct provider request"); },
        now: () => "2026-06-15T10:05:00.000Z"
      });
      registerAsrRoutes(app, { asr, authenticateRuntimeToken: async () => undefined });
      const response = await app.inject({
        method: "POST",
        url: "/api/asr/transcriptions",
        payload: { audioBase64: "AQ==", mimeType: "audio/webm", durationMs: 800, diarization: true }
      });
      expect(uploads).toBe(1);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        text: "云端识别", modelId: "account-asr", provider: "memmy_account", source: "account",
        transcribedAt: "2026-06-15T10:05:00.000Z", segments, creditSettlement: settlement
      });
    } finally {
      await app.close();
      fixture.dispose();
    }
  });

  it("attaches the exact resolved BYOK model context to provider errors", async () => {
    const fixture = catalogFixture("byok");
    const service = createAsrService({
      bootstrapRepository: {
        getAppSettings: () => ({ userMode: "byok" })
      },
      accountSessionRepository: {
        get: () => ({ authenticated: false }) as any,
        getCloudUuid: () => null
      },
      memmyConfigWriter: createMemmyConfigWriter({ configPath: fixture.configPath }),
      cloudClient: {
        transcribeAudio: async () => {
          throw new Error("cloud path should not be used");
        }
      },
      fetch: async () => new Response(JSON.stringify({ error: { message: "invalid api key" } }), {
        status: 403,
        headers: { "content-type": "application/json" }
      })
    });

    await expect(service.transcribe({
      audioBase64: "UklGRg==",
      mimeType: "audio/wav",
      durationMs: 1200
    })).rejects.toMatchObject({
      message: "invalid api key",
      code: "forbidden",
      actualModelContext: {
        presetId: "byok-asr",
        source: "byok",
        provider: "dashscope",
        endpointId: "asr",
        protocol: "dashscope-input-audio-chat",
        model: "qwen3-asr-flash",
        capability: "asr",
        capabilities: ["asr"]
      }
    });
    fixture.dispose();
  });
});

function catalogFixture(mode: "account" | "byok"): { configPath: string; dispose(): void } {
  const root = mkdtempSync(join(tmpdir(), "memmy-asr-catalog-"));
  const configPath = join(root, "config.yaml");
  const byok = {
    provider: "dashscope", endpoint: "asr", model: "qwen3-asr-flash", source: "byok",
    capabilities: ["asr"]
  };
  const account = {
    provider: "memmy_account", endpoint: "platform", model: "account-asr", source: "account",
    ownerAccountId: "owner-a", capabilities: ["asr"]
  };
  writeFileSync(configPath, YAML.stringify({
    app: { userMode: mode, ...(mode === "account" ? { userId: "owner-a" } : {}) },
    providers: {
      dashscope: {
        apiKey: "wrong-provider-key",
        endpoints: {
          chat: { apiBase: "https://wrong.example.test/v1", protocol: "openai-chat-completions" },
          asr: {
            apiBase: "https://dashscope.aliyuncs.com/compatible-mode/v1",
            protocol: "dashscope-input-audio-chat",
            apiKey: "endpoint-secret",
            extraHeaders: { "x-endpoint-auth": "endpoint" },
            extraBody: { language_hints: ["zh", "en"] }
          }
        }
      },
      memmy_account: {
        apiKey: "cloud-login-jwt",
        ownerAccountId: "owner-a",
        endpoints: {
          platform: { apiBase: "https://cloud.example.test/v1", protocol: "memmy-account" }
        }
      }
    },
    modelPresets: { "byok-asr": byok, "account-asr": account },
    modelAssignments: {
      byok: { asr: "byok-asr" },
      account: { ownerAccountId: "owner-a", asr: "account-asr" }
    }
  }));
  return { configPath, dispose: () => rmSync(root, { recursive: true, force: true }) };
}
