/** Cloud client tests. */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHttpCloudClient } from "../index.js";

let server: ReturnType<typeof createServer> | undefined;
beforeEach(() => vi.stubEnv("MEMMY_APP_EDITION", "cn"));

afterEach(async () => {
  vi.unstubAllEnvs();
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server?.close((error) => {
        if (error) {
          reject(error);
          return;
        }

        resolve();
      });
    });
    server = undefined;
  }
});

describe("cloud client", () => {
  it("http client maps docs/cloud-api.md paths and response fields", async () => {
    const deviceId = "48b12e26-e2e1-4f2b-916d-7ce18fd6b1a5";
    const requests: Array<{
      path: string;
      body: unknown;
      lang: string | undefined;
      deviceId: string | undefined;
      region: string | undefined;
    }> = [];
    server = createServer(async (request, response) => {
      const body = await readJson(request);
      requests.push({
        path: request.url ?? "",
        body,
        lang: request.headers.lang as string | undefined,
        deviceId: request.headers["x-memmy-device-id"] as string | undefined,
        region: request.headers["x-agent-region"] as string | undefined
      });

      if (request.url === "/api/agentUser/login") {
        sendJson(response, {
          code: 0,
          message: "ok",
          data: {
            id: "1972215566392614914",
            email: "hello@example.com",
            phoneNumber: null,
            userName: "zdy",
            userAvatar: null,
            planType: "free",
            hasFinishedGuide: true,
            isNewUser: false,
            region: "中国-上海市",
            createTime: 1759047808000,
            uuid: "cloud.login.uuid"
          }
        });
        return;
      }

      sendJson(response, { code: 0, message: "ok", data: true });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({
      baseUrl: `http://127.0.0.1:${address.port}`,
      timeoutMs: 1000,
      deviceId
    });

    await client.sendEmailCode({ email: "hello@example.com", zhEnv: true });
    await client.sendPhoneCode({ phoneNumber: "13800138000", zhEnv: false });
    const login = await client.login({
      email: "hello@example.com",
      verificationCode: "654321",
      loginSource: "Memmy"
    });

    expect(requests).toEqual([
      {
        path: "/api/agentUser/sendEmailVerification",
        body: { email: "hello@example.com", zhEnv: true },
        lang: "zh",
        deviceId,
        region: "cn"
      },
      {
        path: "/api/agentUser/sendPhoneVerification",
        body: { phoneNumber: "13800138000", zhEnv: false },
        lang: "en",
        deviceId,
        region: "cn"
      },
      {
        path: "/api/agentUser/login",
        body: { email: "hello@example.com", verificationCode: "654321", loginSource: "memmy" },
        lang: "zh",
        deviceId,
        region: "cn"
      }
    ]);
    expect(login).toMatchObject({
      uuid: "cloud.login.uuid",
      accountUuid: "1972215566392614914",
      profile: {
        userId: "1972215566392614914",
        email: "hello@example.com",
        nickname: "zdy",
        planType: "free",
        hasFinishedGuide: true,
        registeredAt: "2025-09-28T08:23:28.000Z"
      },
      isNewUser: false
    });
    expect(login.profile.rawProfile).not.toHaveProperty("token");
    expect(login.profile.rawProfile).not.toHaveProperty("uuid");
  });

  it("keeps authentication requests compatible when no device ID is available", async () => {
    let receivedDeviceId: string | undefined;
    server = createServer((request, response) => {
      receivedDeviceId = request.headers["x-memmy-device-id"] as string | undefined;
      sendJson(response, { code: 0, message: "ok", data: true });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({
      baseUrl: `http://127.0.0.1:${address.port}`,
      timeoutMs: 1000
    });

    await client.sendEmailCode({ email: "hello@example.com", zhEnv: true });

    expect(receivedDeviceId).toBeUndefined();
  });

  it("starts and polls a Google login without exposing the cloud credential in the authorization URL", async () => {
    const requests: Array<{ path: string; body: unknown }> = [];
    server = createServer(async (request, response) => {
      const body = await readJson(request);
      requests.push({ path: request.url ?? "", body });
      if (request.url === "/api/agentUser/oauth/start") {
        sendJson(response, {
          code: 0,
          message: "ok",
          data: {
            flowId: "social-flow-id-0001",
            pollToken: "social-poll-token-0000000000000001",
            authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=opaque-state",
            expiresInSec: 600,
            pollIntervalSec: 2
          }
        });
        return;
      }
      sendJson(response, {
        code: 0,
        message: "ok",
        data: {
          status: "completed",
          result: {
            id: "1972215566392614914",
            email: "hello@example.com",
            userName: "hello",
            userType: "NEW_USER",
            uuid: "cloud.social.login.uuid",
            invitationResult: { status: "not_provided" }
          }
        }
      });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Mock cloud server did not bind");
    const client = createHttpCloudClient({
      baseUrl: `http://127.0.0.1:${address.port}`,
      timeoutMs: 1000
    });

    const start = await client.startSocialLogin({
      provider: "google",
      locale: "en",
      loginSource: "Memmy"
    });
    if (!("flowId" in start)) throw new Error("Expected legacy polling credentials");
    const status = await client.getSocialLoginStatus({
      flowId: start.flowId,
      pollToken: start.pollToken
    });

    expect(start.authorizationUrl).not.toContain("cloud.social.login.uuid");
    expect(status).toMatchObject({
      status: "completed",
      result: {
        uuid: "cloud.social.login.uuid",
        isNewUser: true,
        profile: { email: "hello@example.com" }
      }
    });
    expect(requests).toEqual([
      {
        path: "/api/agentUser/oauth/start",
        body: { provider: "google", redirectUri: "memmy://oauth/callback", locale: "en", loginSource: "memmy" }
      },
      {
        path: "/api/agentUser/oauth/status",
        body: {
          flowId: "social-flow-id-0001",
          pollToken: "social-poll-token-0000000000000001"
        }
      }
    ]);
  });

  it("keeps waiting for Google login after the default cloud timeout", async () => {
    server = createServer((_request, response) => {
      setTimeout(() => {
        sendJson(response, {
          code: 0,
          message: "ok",
          data: {
            flowId: "social-flow-id-0001",
            pollToken: "social-poll-token-0000000000000001",
            authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=opaque-state",
            expiresInSec: 600,
            pollIntervalSec: 2
          }
        });
      }, 1_500);
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Mock cloud server did not bind");
    const client = createHttpCloudClient({
      baseUrl: `http://127.0.0.1:${address.port}`,
      timeoutMs: 200
    });

    const start = await client.startSocialLogin({
      provider: "google",
      locale: "en",
      loginSource: "Memmy"
    });

    expect(start.authorizationUrl).toContain("https://accounts.google.com/");
  });

  it("uses documented state polling and maps completion without persisting the token in the profile", async () => {
    const state = "opaque-desktop-poll-state";
    const calls: unknown[] = [];
    let polls = 0;
    const client = createHttpCloudClient({ fetchImpl: async (url, init) => {
      calls.push(JSON.parse(String(init?.body)));
      if (String(url).endsWith("/start")) return Response.json({ code: 0, data: {
        state, expiresAt: new Date(Date.now() + 600000).toISOString(),
        authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=callback-only"
      } });
      if (++polls === 1) return Response.json({ code: "OAUTH_NOT_COMPLETED" }, { status: 409 });
      return Response.json({ code: 0, data: { status: "COMPLETED", token: "oauth-jwt", isNewUser: true,
        creditAccountInitialized: true, user: { id: "42", nickname: "Test", email: "test@example.invalid" },
        invitationSettlement: { status: "REWARDED", inviteeGrant: "200.00" }
      } });
    } });
    const start = await client.startSocialLogin({ provider: "google", locale: "en", loginSource: "Memmy" });
    expect(start).toMatchObject({ state, pollIntervalSec: 2 });
    expect(await client.getSocialLoginStatus({ state })).toEqual({ status: "pending" });
    const completed = await client.getSocialLoginStatus({ state });
    expect(completed).toMatchObject({ status: "completed", result: { uuid: "oauth-jwt", isNewUser: true,
      profile: { userId: "42", nickname: "Test" }, invitationResult: { status: "success", inviteeRewardCredits: "200.00" } } });
    if (completed.status !== "completed") throw new Error("Expected completion");
    expect(completed.result.profile.rawProfile).not.toHaveProperty("token");
    expect(calls.slice(1)).toEqual([{ state }, { state }]);
  });

  it("ends polling on OAUTH_STATE_EXPIRED and preserves unrelated failures", async () => {
    const client = createHttpCloudClient({ fetchImpl: async () => Response.json({ code: "OAUTH_STATE_EXPIRED" }, { status: 410 }) });
    expect(await client.getSocialLoginStatus({ state: "expired-state" })).toEqual({ status: "expired" });
    const denied = createHttpCloudClient({ fetchImpl: async () => Response.json({ code: "ACCESS_DENIED", message: "Denied" }, { status: 403 }) });
    await expect(denied.getSocialLoginStatus({ state: "invalid-state" })).rejects.toMatchObject({ code: "ACCESS_DENIED" });
  });

  it("rejects a social-login authorization URL outside the provider allowlist", async () => {
    server = createServer((_request, response) => {
      sendJson(response, {
        code: 0,
        message: "ok",
        data: {
          flowId: "social-flow-id-0001",
          pollToken: "social-poll-token-0000000000000001",
          authorizationUrl: "https://example.com/fake-google-login",
          expiresInSec: 600,
          pollIntervalSec: 2
        }
      });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Mock cloud server did not bind");
    const client = createHttpCloudClient({
      baseUrl: `http://127.0.0.1:${address.port}`,
      timeoutMs: 1000
    });

    await expect(client.startSocialLogin({
      provider: "google",
      locale: "en",
      loginSource: "Memmy"
    })).rejects.toThrow(/not allowed/);
  });

  it("sends the international edition through X-Agent-Region", async () => {
    let receivedRegion: string | undefined;
    vi.stubEnv("MEMMY_APP_EDITION", "intl");
    server = createServer((request, response) => {
      receivedRegion = request.headers["x-agent-region"] as string | undefined;
      sendJson(response, { code: 0, message: "ok", data: true });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({
      baseUrl: `http://127.0.0.1:${address.port}`,
      timeoutMs: 1000
    });

    await client.sendEmailCode({ email: "hello@example.com", zhEnv: false });

    expect(receivedRegion).toBe("intl");
  });

  it("preserves email verification rate-limit messages as structured errors", async () => {
    server = createServer((_request, response) => {
      sendJson(response, {
        code: 40113,
        message: "请求过于频繁，请60秒后再试",
        data: null
      });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({
      baseUrl: `http://127.0.0.1:${address.port}`,
      timeoutMs: 1000
    });

    await expect(client.sendEmailCode({ email: "hello@example.com", zhEnv: true })).rejects.toMatchObject({
      code: "rate_limited",
      message: "请求过于频繁，请60秒后再试"
    });
  });

  it("preserves email login verification messages as structured errors", async () => {
    server = createServer((_request, response) => {
      sendJson(response, {
        code: 40111,
        message: "验证码错误",
        data: null
      });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({
      baseUrl: `http://127.0.0.1:${address.port}`,
      timeoutMs: 1000
    });

    await expect(client.login({
      email: "hello@example.com",
      verificationCode: "654321",
      loginSource: "Memmy"
    })).rejects.toMatchObject({
      code: "invalid_argument",
      message: "验证码错误"
    });
  });

  it.each([["email", "VERIFY_CODE_INVALID"], ["phoneNumber", "VERIFY_CODE_INVALID"], ["email", "INVITATION_CODE_INVALID"], ["phoneNumber", "INVITATION_CODE_INVALID"]] as const)("preserves %s login error %s", async (channel, code) => {
    const client = createHttpCloudClient({
      baseUrl: "http://127.0.0.1:18101",
      fetchImpl: async () => Response.json({ code, message: "验证码已失效", retryable: false }, { status: 400 })
    });
    await expect(client.login({
      [channel]: channel === "email" ? "test@example.invalid" : "13800138000",
      verificationCode: "123456", loginSource: "Memmy"
    })).rejects.toMatchObject({ code, message: "验证码已失效" });
  });

  it.each(["usage/export", "usage/download"] as const)("preserves EXPORT_FAILED for %s", async (resource) => {
    const client = createHttpCloudClient({ fetchImpl: async () => Response.json({ code: "EXPORT_FAILED", message: "导出失败" }, { status: 500 }) });
    await expect(client.getCredits({ uuid: "test-token", resource })).rejects.toMatchObject({ code: "EXPORT_FAILED", message: "导出失败" });
  });

  it("rejects interrupted CSV downloads instead of returning partial data", async () => {
    const client = createHttpCloudClient({ fetchImpl: async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("header\n")); controller.error(new Error("connection closed")); }
    }), { headers: { "content-type": "text/csv" } }) });
    await expect(client.getCredits({ uuid: "test-token", resource: "usage/download" })).rejects.toMatchObject({ code: "EXPORT_FAILED" });
  });

  it("keeps desktop content available when the cloud returns PROMOTION_NOT_FOUND", async () => {
    const client = createHttpCloudClient({ fetchImpl: async () => Response.json({ code: "PROMOTION_NOT_FOUND", message: "无匹配活动" }, { status: 404 }) });
    await expect(client.getDesktopContent({ locale: "zh-CN", clientVersion: "2.8.0", region: "CN" })).resolves.toMatchObject({ promotions: [] });
  });

  it("maps cloud agent_user phone field to local phoneNumber", async () => {
    server = createServer((request, response) => {
      if (request.url === "/api/agentUser/login") {
        sendJson(response, {
          code: 0,
          message: "ok",
          data: {
            id: "1972215566392614914",
            email: null,
            phone: "13800138000",
            userName: "喜乐松鼠",
            userAvatar: null,
            planType: "free",
            hasFinishedGuide: true,
            isNewUser: false,
            region: "中国-上海市",
            createTime: 1759047808000,
            uuid: "cloud.login.uuid"
          }
        });
        return;
      }

      sendJson(response, { code: 0, message: "ok", data: true });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({ baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 1000 });

    const login = await client.login({
      phoneNumber: "13800138000",
      verificationCode: "654321",
      loginSource: "Memmy"
    });

    expect(login.profile.phoneNumber).toBe("13800138000");
    expect(login.profile.rawProfile).toHaveProperty("phone", "13800138000");
    expect(login.profile.rawProfile).not.toHaveProperty("uuid");
  });

  it("does not synthesize phone-tail nickname when cloud userName is missing", async () => {
    server = createServer((request, response) => {
      if (request.url === "/api/agentUser/login") {
        sendJson(response, {
          code: 0,
          message: "ok",
          data: {
            id: "1972215566392614914",
            email: null,
            phone: "13800138000",
            userAvatar: null,
            planType: "free",
            hasFinishedGuide: false,
            isNewUser: true,
            region: "中国-上海市",
            createTime: 1759047808000,
            uuid: "cloud.login.uuid"
          }
        });
        return;
      }

      sendJson(response, { code: 0, message: "ok", data: true });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({ baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 1000 });

    const login = await client.login({
      phoneNumber: "13800138000",
      verificationCode: "654321",
      loginSource: "Memmy"
    });

    expect(login.profile.nickname).toBe("Memmy User");
    expect(login.profile.nickname).not.toBe("user-8000");
  });

  it("http client logout posts to agentUser/logout with bearer token", async () => {
    const requests: Array<{ path: string; method: string | undefined; authorization: string | undefined }> = [];
    server = createServer((request, response) => {
      requests.push({
        path: request.url ?? "",
        method: request.method,
        authorization: request.headers.authorization
      });
      sendJson(response, { code: 0, message: "ok", data: true });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({ baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 1000 });

    await client.logout({ uuid: "cloud.login.uuid" });

    expect(requests).toEqual([
      {
        path: "/api/agentUser/logout",
        method: "POST",
        authorization: "Bearer cloud.login.uuid"
      }
    ]);
  });

  it("http client reads token usage from agentUser info and grants through quota update endpoint", async () => {
    const requests: Array<{
      path: string;
      method: string | undefined;
      body: unknown;
      authorization: string | undefined;
      region: string | undefined;
    }> = [];
    let quotaUpdated = false;
    server = createServer(async (request, response) => {
      requests.push({
        path: request.url ?? "",
        method: request.method,
        body: await readJson(request),
        authorization: request.headers.authorization,
        region: request.headers["x-agent-region"] as string | undefined
      });
      if (request.url === "/api/agentUser/info") {
        sendJson(response, {
          code: 0,
          message: "ok",
          data: {
            planType: "free",
            tokenTotal: quotaUpdated ? 35000000 : 30000000,
            tokenAvailable: quotaUpdated ? 34998655 : 29998655,
            tokenConsumer: 1345,
            tokenScenes: [
              {
                scene: "agent_chat",
                tokenTotal: quotaUpdated ? 10000000 : 5000000,
                tokenConsumer: 345,
                tokenAvailable: quotaUpdated ? 9999655 : 4999655
              },
              {
                scene: "memory_summary",
                tokenTotal: 20000000,
                tokenConsumer: 1000,
                tokenAvailable: 19999000
              },
              {
                scene: "memory_evolution",
                tokenTotal: 5000000,
                tokenConsumer: 0,
                tokenAvailable: 5000000
              }
            ],
            expiresAt: null,
            lastSyncedAt: "2026-06-05T10:00:00.000Z"
          }
        });
        return;
      }

      if (request.url === "/api/agentUser/improvement-program/reward") {
        quotaUpdated = true;
      }

      sendJson(response, {
        code: 0,
        message: "ok",
        data: true
      });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({ baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 1000 });

    await expect(client.getTokenUsage({ userId: "user-1", uuid: "cloud.login.uuid" })).resolves.toMatchObject({
      planName: "free",
      totalTokens: 30000000,
      usedTokens: 1345,
      remainingTokens: 29998655,
      sceneUsages: [
        {
          scene: "agent_chat",
          totalTokens: 5000000,
          usedTokens: 345,
          remainingTokens: 4999655
        },
        {
          scene: "memory_summary",
          totalTokens: 20000000,
          usedTokens: 1000,
          remainingTokens: 19999000
        },
        {
          scene: "memory_evolution",
          totalTokens: 5000000,
          usedTokens: 0,
          remainingTokens: 5000000
        }
      ]
    });
    await expect(
      client.grantImprovementProgramTokens({
        uuid: "cloud.login.uuid"
      })
    ).resolves.toMatchObject({
      totalTokens: 35000000,
      remainingTokens: 34998655
    });

    expect(requests).toEqual([
      {
        path: "/api/agentUser/info",
        method: "GET",
        body: {},
        authorization: "Bearer cloud.login.uuid",
        region: "cn"
      },
      {
        path: "/api/agentUser/improvement-program/reward",
        method: "POST",
        body: {},
        authorization: "Bearer cloud.login.uuid",
        region: "cn"
      },
      {
        path: "/api/agentUser/info",
        method: "GET",
        body: {},
        authorization: "Bearer cloud.login.uuid",
        region: "cn"
      }
    ]);
  });

  it("http client reads and updates cloud guide completion flag", async () => {
    const requests: Array<{ path: string; method: string | undefined; body: unknown; authorization: string | undefined }> = [];
    server = createServer(async (request, response) => {
      requests.push({
        path: request.url ?? "",
        method: request.method,
        body: await readJson(request),
        authorization: request.headers.authorization
      });
      if (request.url === "/api/agentUser/info") {
        sendJson(response, {
          code: 0,
          message: "ok",
          data: {
            id: "1972215566392614914",
            email: "hello@example.com",
            phoneNumber: null,
            userName: "zdy",
            userAvatar: null,
            planType: "free",
            hasFinishedGuide: false,
            region: "中国-上海市",
            createTime: 1759047808000
          }
        });
        return;
      }

      sendJson(response, {
        code: 0,
        message: "ok",
        data: true
      });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({ baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 1000 });

    await expect(client.getAccountInfo({ uuid: "cloud.login.uuid" })).resolves.toMatchObject({
      userId: "1972215566392614914",
      email: "hello@example.com",
      nickname: "zdy",
      hasFinishedGuide: false
    });
    await expect(client.updateAccountGuide({ uuid: "cloud.login.uuid", hasFinishedGuide: true })).resolves.toBeUndefined();
    await expect(client.updateAccountProfile({ uuid: "cloud.login.uuid", userName: "喜乐松鼠" })).resolves.toBeUndefined();

    expect(requests).toEqual([
      {
        path: "/api/agentUser/info",
        method: "GET",
        body: {},
        authorization: "Bearer cloud.login.uuid"
      },
      {
        path: "/api/agentUser/update",
        method: "POST",
        body: { hasFinishedGuide: true },
        authorization: "Bearer cloud.login.uuid"
      },
      {
        path: "/api/agentUser/update",
        method: "POST",
        body: { userName: "喜乐松鼠" },
        authorization: "Bearer cloud.login.uuid"
      }
    ]);
  });

  it("coerces a numeric hasFinishedGuide from cloud info into a boolean", async () => {
    server = createServer((request, response) => {
      if (request.url === "/api/agentUser/info") {
        sendJson(response, {
          code: 0,
          message: "ok",
          data: {
            id: "1972215566392614914",
            email: "hello@example.com",
            phoneNumber: null,
            userName: "zdy",
            userAvatar: null,
            planType: "free",
            hasFinishedGuide: 1,
            region: "中国-上海市",
            createTime: 1759047808000
          }
        });
        return;
      }

      sendJson(response, { code: 0, message: "ok", data: true });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({ baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 1000 });

    await expect(client.getAccountInfo({ uuid: "cloud.login.uuid" })).resolves.toMatchObject({
      hasFinishedGuide: true
    });
  });

  it("uses the dedicated improvement reward action without supplying a grant amount or key", async () => {
    const requests: Array<{ path: string; body: unknown }> = [];
    server = createServer(async (request, response) => {
      requests.push({ path: request.url ?? "", body: await readJson(request) });
      if (request.url === "/api/agentUser/info") {
        sendJson(response, {
          code: 0,
          message: "ok",
          data: { tokenTotal: 35000000, tokenConsumer: 0, tokenAvailable: 35000000 }
        });
        return;
      }

      sendJson(response, { code: 0, message: "ok", data: true });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({ baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 1000 });

    await client.grantImprovementProgramTokens({
      uuid: "cloud.login.uuid"
    });

    expect(requests).toContainEqual({
      path: "/api/agentUser/improvement-program/reward",
      body: {}
    });
  });

  it("maps the cloud per-user improvementProgramGranted flag from account info", async () => {
    server = createServer((request, response) => {
      if (request.url === "/api/agentUser/info") {
        sendJson(response, {
          code: 0,
          message: "ok",
          data: {
            id: "1972215566392614914",
            userName: "zdy",
            planType: "free",
            hasFinishedGuide: true,
            improvementProgramGranted: true
          }
        });
        return;
      }

      sendJson(response, { code: 0, message: "ok", data: true });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({ baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 1000 });

    await expect(client.getAccountInfo({ uuid: "cloud.login.uuid" })).resolves.toMatchObject({
      improvementProgramGranted: true
    });
  });

  it("posts account-mode ASR transcription requests to Playground with bearer token", async () => {
    const requests: Array<{ path: string; body: unknown; authorization: string | undefined }> = [];
    server = createServer(async (request, response) => {
      requests.push({
        path: request.url ?? "",
        body: await readAudioForm(request),
        authorization: request.headers.authorization
      });

      sendJson(response, {
        code: 0,
        message: "ok",
        data: {
          text: "你好，Memmy",
          modelId: "qwen3-asr-flash",
          provider: "aliyun"
        }
      });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({ baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 1000 });

    const result = await client.transcribeAudio({
      uuid: "cloud.login.uuid",
      audioBase64: "UklGRg==",
      mimeType: "audio/wav",
      durationMs: 1200
    });

    expect(result).toEqual({
      text: "你好，Memmy",
      modelId: "qwen3-asr-flash",
      provider: "aliyun"
    });
    expect(requests).toEqual([
      {
        path: "/api/agentAsr/transcriptions",
        body: {
          audioBase64: "UklGRg==",
          mimeType: "audio/wav",
          model: "asr",
          responseFormat: "json"
        },
        authorization: "Bearer cloud.login.uuid"
      }
    ]);
  });

  it("posts account-mode ASR transcription requests to Playground with bearer token", async () => {
    const requests: Array<{ path: string; body: unknown; authorization: string | undefined }> = [];
    server = createServer(async (request, response) => {
      requests.push({
        path: request.url ?? "",
        body: await readAudioForm(request),
        authorization: request.headers.authorization
      });

      sendJson(response, {
        code: 0,
        message: "ok",
        data: {
          text: "你好，Memmy",
          modelId: "qwen3-asr-flash",
          provider: "aliyun"
        }
      });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({ baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 1000 });

    const result = await client.transcribeAudio({
      uuid: "cloud.login.uuid",
      audioBase64: "UklGRg==",
      mimeType: "audio/wav",
      durationMs: 1200
    });

    expect(result).toEqual({
      text: "你好，Memmy",
      modelId: "qwen3-asr-flash",
      provider: "aliyun"
    });
    expect(requests).toEqual([
      {
        path: "/api/agentAsr/transcriptions",
        body: {
          audioBase64: "UklGRg==",
          mimeType: "audio/wav",
          model: "asr",
          responseFormat: "json"
        },
        authorization: "Bearer cloud.login.uuid"
      }
    ]);
  });

  it("http client waits out a diarized transcription instead of applying the short default timeout", async () => {
    // Speaker separation runs upstream as a batch job the cloud polls for us,
    // so this single request stays open far longer than any other endpoint.
    server = createServer(async (_request, response) => {
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 150));
      sendJson(response, {
        code: 0,
        message: "ok",
        data: {
          text: "甲说完乙说",
          modelId: "qwen-audio-3.0-asr-flash-filetrans",
          provider: "aliyun",
          segments: [
            { text: "甲说", speakerId: 0, startMs: 0, endMs: 500 },
            { text: "乙说", speakerId: 1, startMs: 500, endMs: 900 }
          ]
        }
      });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({ baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 20 });

    const result = await client.transcribeAudio({
      uuid: "cloud.login.uuid",
      audioBase64: "UklGRg==",
      mimeType: "audio/wav",
      diarization: true
    });

    expect(result.segments).toEqual([
      { text: "甲说", speakerId: 0, startMs: 0, endMs: 500 },
      { text: "乙说", speakerId: 1, startMs: 500, endMs: 900 }
    ]);
  });

  it("http client proxies integration capabilities/authorize/list/delete through Cloud Service with machine token", async () => {
    const requests: Array<{
      path: string;
      method: string | undefined;
      body: unknown;
      authorization: string | undefined;
      machineComposioToken: string | undefined;
    }> = [];
    server = createServer(async (request, response) => {
      requests.push({
        path: request.url ?? "",
        method: request.method,
        body: await readJson(request),
        authorization: request.headers.authorization,
        machineComposioToken: request.headers["x-memmy-composio-token"] as string | undefined
      });

      if (request.method === "GET" && request.url === "/api/composio/auth-configs?limit=100&show_disabled=false") {
        sendJson(response, {
          code: 0,
          message: "ok",
          data: {
            items: [
              {
                id: "ac_airtable",
                toolkit: { slug: "airtable" }
              },
              {
                id: "ac_airtable_duplicate",
                toolkit_slug: "airtable"
              }
            ]
          }
        });
        return;
      }

      if (request.method === "POST" && request.url === "/api/composio/integrations/airtable/authorize") {
        sendJson(response, {
          code: 0,
          message: "ok",
          data: {
            redirect_url: "https://airtable.com/oauth",
            id: "conn-airtable"
          }
        });
        return;
      }

      if (request.method === "GET" && request.url === "/api/composio/connections") {
        sendJson(response, {
          code: 0,
          message: "ok",
          data: {
            items: [{ id: "conn-airtable", toolkit: { slug: "airtable" }, status: "ACTIVE", account_email: "dev@example.com" }]
          }
        });
        return;
      }

      if (request.method === "DELETE" && request.url === "/api/composio/connections/conn-airtable") {
        sendJson(response, {
          code: 0,
          message: "ok",
          data: true
        });
        return;
      }

      sendJson(response, { code: 40000, message: "not found", data: null });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({ baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 1000 });

    await expect(client.listIntegrationCapabilities({ machineComposioToken: "mct_test" })).resolves.toEqual({ toolkits: ["airtable"] });
    await expect(client.authorizeIntegration({ machineComposioToken: "mct_test", slug: "airtable" })).resolves.toEqual({
      connectUrl: "https://airtable.com/oauth",
      connectionId: "conn-airtable"
    });
    await expect(client.listIntegrationConnections({ machineComposioToken: "mct_test" })).resolves.toEqual({
      connections: [{ id: "conn-airtable", toolkit: "airtable", status: "ACTIVE", accountEmail: "dev@example.com" }]
    });
    await expect(client.deleteIntegrationConnection({ machineComposioToken: "mct_test", id: "conn-airtable" })).resolves.toEqual({ ok: true });

    expect(requests).toEqual([
      {
        path: "/api/composio/auth-configs?limit=100&show_disabled=false",
        method: "GET",
        body: {},
        authorization: undefined,
        machineComposioToken: "mct_test"
      },
      {
        path: "/api/composio/integrations/airtable/authorize",
        method: "POST",
        body: {},
        authorization: undefined,
        machineComposioToken: "mct_test"
      },
      {
        path: "/api/composio/connections",
        method: "GET",
        body: {},
        authorization: undefined,
        machineComposioToken: "mct_test"
      },
      {
        path: "/api/composio/connections/conn-airtable",
        method: "DELETE",
        body: {},
        authorization: undefined,
        machineComposioToken: "mct_test"
      }
    ]);
  });

  it("http client fetches legal agreement urls from Playground desktop endpoint", async () => {
    const requests: Array<{ path: string; method: string | undefined }> = [];
    const legal = {
      terms: {
        "zh-CN": "https://legal.memtensor.cn/terms?lang=zh-CN",
        "en-US": "https://legal.memtensor.cn/terms?lang=en-US"
      },
      data: {
        "zh-CN": "https://legal.memtensor.cn/data?lang=zh-CN",
        "en-US": "https://legal.memtensor.cn/data?lang=en-US"
      }
    };
    server = createServer((request, response) => {
      requests.push({ path: request.url ?? "", method: request.method });
      sendJson(response, { code: 0, message: "ok", data: legal });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({ baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 1000 });

    await expect(client.getLegalUrls()).resolves.toEqual(legal);
    expect(requests).toEqual([{ path: "/api/memmy/desktop/legal/agreements", method: "GET" }]);
  });

  it("http client returns undefined when legal endpoint fails or shape mismatches", async () => {
    server = createServer((request, response) => {
      if (request.url === "/api/memmy/desktop/legal/agreements") {
        // Non-zero business code simulating a Playground error; getLegalUrls must swallow the error and fall back to undefined.
        sendJson(response, { code: 50000, message: "boom", data: null });
        return;
      }

      sendJson(response, { code: 0, message: "ok", data: true });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({ baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 1000 });

    await expect(client.getLegalUrls()).resolves.toBeUndefined();
  });

  it("http client returns undefined when legal payload misses a locale url", async () => {
    server = createServer((request, response) => {
      sendJson(response, {
        code: 0,
        message: "ok",
        data: {
          terms: { "zh-CN": "https://legal.memtensor.cn/terms?lang=zh-CN", "en-US": "https://legal.memtensor.cn/terms?lang=en-US" },
          data: { "zh-CN": "https://legal.memtensor.cn/data?lang=zh-CN" }
        }
      });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({ baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 1000 });

    await expect(client.getLegalUrls()).resolves.toBeUndefined();
  });

  it("http client fetches promotion flags from Playground desktop endpoint", async () => {
    const requests: Array<{ path: string; method: string | undefined; deviceId: string | undefined }> = [];
    const promotions = {
      loginBanner: true,
      improvementGift: false,
      improvementGiftRewardTokens: 300_000,
      applyMore: true,
      agentChatTokenTotal: 2_000_000
    };
    server = createServer((request, response) => {
      requests.push({
        path: request.url ?? "",
        method: request.method,
        deviceId: request.headers["x-memmy-device-id"] as string | undefined
      });
      sendJson(response, { code: 0, message: "ok", data: promotions });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({
      baseUrl: `http://127.0.0.1:${address.port}`,
      timeoutMs: 1000,
      deviceId: "48b12e26-e2e1-4f2b-916d-7ce18fd6b1a5"
    });

    await expect(client.getPromotions()).resolves.toEqual(promotions);
    expect(requests).toEqual([{
      path: "/api/memmy/desktop/promotions",
      method: "GET",
      deviceId: undefined
    }]);
  });

  it("http client returns undefined when promotions endpoint fails or shape mismatches", async () => {
    server = createServer((request, response) => {
      if (request.url === "/api/memmy/desktop/promotions") {
        sendJson(response, { code: 50000, message: "boom", data: null });
        return;
      }

      sendJson(response, { code: 0, message: "ok", data: true });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({ baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 1000 });

    await expect(client.getPromotions()).resolves.toBeUndefined();
  });

  it("http client returns undefined when promotions payload misses a flag", async () => {
    server = createServer((request, response) => {
      // applyMore is missing, so safeParse fails and should fall back to undefined, with bootstrap falling back to enabling everything.
      sendJson(response, {
        code: 0,
        message: "ok",
        data: { loginBanner: true, improvementGift: true }
      });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({ baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 1000 });

    await expect(client.getPromotions()).resolves.toBeUndefined();
  });

  it("http client fetches the remote lottery status", async () => {
    const requests: Array<{ path: string; method: string | undefined }> = [];
    const lotteryStatus = {
      shouldShow: true,
      startAt: 1790121600000,
      endAt: 1790812800000,
      serverNow: 1790456789000,
      landingUrl: "https://memmy.cn/activity/mid-autumn"
    };
    server = createServer((request, response) => {
      requests.push({
        path: request.url ?? "",
        method: request.method
      });
      sendJson(response, { code: 0, message: "ok", data: lotteryStatus });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({ baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 1000 });

    await expect(client.getLotteryStatus()).resolves.toEqual(lotteryStatus);
    expect(requests).toEqual([{
      path: "/api/memmy/lottery/status",
      method: "GET"
    }]);
  });

  it("http client fails closed when the lottery status is invalid", async () => {
    server = createServer((_request, response) => {
      sendJson(response, {
        code: 0,
        message: "ok",
        data: {
          shouldShow: true,
          startAt: 1790121600000,
          endAt: 1790812800000
        }
      });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({ baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 1000 });

    await expect(client.getLotteryStatus()).resolves.toBeUndefined();
  });

  it("http client reads and acknowledges a lottery reward with account authorization", async () => {
    const requests: Array<{
      path: string;
      method: string | undefined;
      body: unknown;
      authorization: string | undefined;
    }> = [];
    server = createServer(async (request, response) => {
      requests.push({
        path: request.url ?? "",
        method: request.method,
        body: await readJson(request),
        authorization: request.headers.authorization
      });
      sendJson(response, request.url === "/api/memmy/lottery/reward"
        ? {
            code: 0,
            message: "ok",
            data: { hasReward: true, drawId: "1", tokenAmount: 500_000 }
          }
        : { code: 0, message: "ok", data: true });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Mock cloud server did not bind to a port");
    }
    const client = createHttpCloudClient({ baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 1000 });

    await expect(client.getLotteryReward({ uuid: "cloud.login.uuid" })).resolves.toEqual({
      hasReward: true,
      drawId: "1",
      tokenAmount: 500_000
    });
    await expect(client.ackLotteryReward({
      uuid: "cloud.login.uuid",
      drawId: "1"
    })).resolves.toBeUndefined();
    expect(requests).toEqual([
      {
        path: "/api/memmy/lottery/reward",
        method: "GET",
        body: {},
        authorization: "Bearer cloud.login.uuid"
      },
      {
        path: "/api/memmy/lottery/reward/ack",
        method: "POST",
        body: { drawId: "1" },
        authorization: "Bearer cloud.login.uuid"
      }
    ]);
  });

  it("idempotently ensures the launch gift and acknowledges its notice", async () => {
    const requests: Array<{ path: string; method: string; body: unknown; authorization: string | undefined }> = [];
    server = createServer(async (request, response) => {
      requests.push({ path: request.url ?? "", method: request.method ?? "", body: await readJson(request),
        authorization: request.headers.authorization });
      sendJson(response, { code: 0, message: "ok", data: request.url?.endsWith("/ack")
        ? true
        : { hasGift: true, grantId: "v125_task_token_gift_20m", audience: "existing", tokenAmount: 20_000_000, totalTokens: 22_000_000 } });
    });
    await listen(server);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Mock cloud server did not bind to a port");
    const client = createHttpCloudClient({ baseUrl: `http://127.0.0.1:${address.port}`, timeoutMs: 1000 });

    await expect(client.ensureTaskTokenGift({ uuid: "cloud.login.uuid" })).resolves.toMatchObject({ hasGift: true, tokenAmount: 20_000_000 });
    await expect(client.ackTaskTokenGift({ uuid: "cloud.login.uuid", grantId: "v125_task_token_gift_20m" }))
      .resolves.toBeUndefined();
    expect(requests).toEqual([
      { path: "/api/agentUser/quota/launchGift/ensure", method: "POST", body: {}, authorization: "Bearer cloud.login.uuid" },
      { path: "/api/agentUser/quota/launchGift/ack", method: "POST", body: { grantId: "v125_task_token_gift_20m" },
        authorization: "Bearer cloud.login.uuid" }
    ]);
  });

});

function listen(serverToListen: ReturnType<typeof createServer>): Promise<void> {
  return new Promise((resolve, reject) => {
    serverToListen.once("error", reject);
    serverToListen.listen({ host: "127.0.0.1", port: 0 }, () => {
      serverToListen.off("error", reject);
      resolve();
    });
  });
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

function sendJson(response: ServerResponse, body: unknown): void {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function readAudioForm(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const form = await new Response(new Uint8Array(Buffer.concat(chunks)), { headers: { "content-type": request.headers["content-type"]! } }).formData();
  const file = form.get("file") as File;
  return { audioBase64: Buffer.from(await file.arrayBuffer()).toString("base64"), mimeType: file.type, model: form.get("model"), responseFormat: form.get("responseFormat") };
}
