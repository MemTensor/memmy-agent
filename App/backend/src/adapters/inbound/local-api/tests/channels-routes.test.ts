/** Channels routes tests. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProgressBus } from "../../../../services/progress-bus.js";
import { createLocalApiServer } from "../server.js";
import type { FastifyInstance } from "fastify";
import type { PermissionManager } from "../../../../permission/index.js";
import type { BackendServices } from "../../../../services/index.js";

let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe("channels local api routes", () => {
  it("authenticates office actions, validates options and strips unrecognized response fields", async () => {
    const dingtalkOffice = vi.fn(async () => ({ provider: "dingtalk", status: "authorizing", cliName: "dws", authorizationUserCode: "ABCD1234", clientSecret: "never-render" }));
    app = createServer({ channels: { dingtalkOffice } });
    expect((await app.inject({ method: "POST", url: "/api/v1/channels/dingtalk/office/start", payload: {} })).statusCode).toBe(401);
    const response = await injectJson("POST", "/api/v1/channels/dingtalk/office/start", { reauthorize: true });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ provider: "dingtalk", status: "authorizing", cliName: "dws", authorizationUserCode: "ABCD1234" });
    expect(dingtalkOffice).toHaveBeenCalledExactlyOnceWith("start", { reauthorize: true });
    expect((await injectJson("POST", "/api/v1/channels/dingtalk/office/start", { executable: "/untrusted" })).statusCode).toBe(400);
    expect((await injectJson("POST", "/api/v1/channels/dingtalk/office/execute", {})).statusCode).toBe(400);
    expect(dingtalkOffice).toHaveBeenCalledTimes(1);
  });

  it("validates and protects Feishu office actions without exposing credentials", async () => {
    const feishuOffice = vi.fn(async () => ({ provider: "feishu", status: "ready", cliName: "lark-cli", botSecret: "never-render" }));
    app = createServer({ channels: { feishuOffice } });
    expect((await app.inject({ method: "POST", url: "/api/v1/channels/feishu/office/start", payload: {} })).statusCode).toBe(401);
    for (const action of ["state", "start", "cancel", "disable"]) {
      const response = await injectJson("POST", `/api/v1/channels/feishu/office/${action}`, {});
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ provider: "feishu", status: "ready", cliName: "lark-cli" });
      expect(feishuOffice).toHaveBeenLastCalledWith(action, {});
    }
    expect((await injectJson("POST", "/api/v1/channels/feishu/office/start", { executable: "/untrusted" })).statusCode).toBe(400);
    expect((await injectJson("POST", "/api/v1/channels/feishu/office/execute", {})).statusCode).toBe(400);
    expect((await injectJson("POST", "/api/v1/channels/telegram/office/start", {})).statusCode).toBe(400);
    expect(feishuOffice).toHaveBeenCalledTimes(4);
  });

  it("validates and protects WeCom office actions without exposing credentials", async () => {
    const wecomOffice = vi.fn(async () => ({ provider: "wecom", status: "ready", cliName: "wecom-cli", botSecret: "never-render" }));
    app = createServer({ channels: { wecomOffice } });
    expect((await app.inject({ method: "POST", url: "/api/v1/channels/wecom/office/start", payload: {} })).statusCode).toBe(401);
    for (const action of ["state", "start", "cancel", "disable"]) {
      const response = await injectJson("POST", `/api/v1/channels/wecom/office/${action}`, {});
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ provider: "wecom", status: "ready", cliName: "wecom-cli" });
      expect(wecomOffice).toHaveBeenLastCalledWith(action, {});
    }
    expect((await injectJson("POST", "/api/v1/channels/wecom/office/start", { executable: "/untrusted" })).statusCode).toBe(400);
    expect((await injectJson("POST", "/api/v1/channels/wecom/office/execute", {})).statusCode).toBe(400);
    expect((await injectJson("POST", "/api/v1/channels/telegram/office/start", {})).statusCode).toBe(400);
    expect(wecomOffice).toHaveBeenCalledTimes(4);
  });

  it("keeps QR cancellation distinct from disconnect and requires the runtime token", async () => {
    const cancelPendingConnect = vi.fn(async () => ({ ok: true }));
    const disconnect = vi.fn(async () => ({ ok: true }));
    app = createServer({ channels: { cancelPendingConnect, disconnect } });
    expect((await app.inject({ method: "POST", url: "/api/v1/channels/wecom/cancel" })).statusCode).toBe(401);
    expect((await injectJson("POST", "/api/v1/channels/wecom/cancel")).json()).toEqual({ ok: true });
    expect(cancelPendingConnect).toHaveBeenCalledExactlyOnceWith("wecom");
    expect(disconnect).not.toHaveBeenCalled();
  });

  it("accepts WeCom credentials without stripping them at the API boundary", async () => {
    const connect = vi.fn(async () => ({ status: "starting", connectionId: "channel-wecom-local" }));
    app = createServer({ channels: { connect } });
    const response = await injectJson("POST", "/api/v1/channels/wecom/connect", { botId: "bot-id", secret: "secret" });
    expect(response.statusCode).toBe(200);
    expect(connect).toHaveBeenCalledWith("wecom", { botId: "bot-id", secret: "secret" });
  });

  it("registers definitions, connections, connect, poll, and disconnect behind runtime token", async () => {
    const channels = {
      listDefinitions: vi.fn(async () => ({ channels: [{ id: "wechat", runtimeChannel: "weixin", name: "WeChat", authKind: "qrCode", enabled: true, capabilities: [], fields: [] }] })),
      listConnections: vi.fn(async () => ({ connections: [{ id: "channel-wechat-local", provider: "wechat", runtimeChannel: "weixin", status: "connected", running: true, displayName: "WeChat" }] })),
      connect: vi.fn(async () => ({ status: "pendingQr", connectionId: "channel-wechat-local", pollToken: "poll-1" })),
      pollConnect: vi.fn(async () => ({ status: "connected", connectionId: "channel-wechat-local" })),
      disconnect: vi.fn(async () => ({ ok: true }))
    };
    app = createServer({ channels });

    expect((await injectJson("GET", "/api/v1/channels/definitions")).json()).toMatchObject({ channels: [{ id: "wechat" }] });
    expect((await injectJson("GET", "/api/v1/channels/connections")).json()).toMatchObject({ connections: [{ provider: "wechat" }] });
    expect((await injectJson("POST", "/api/v1/channels/wechat/connect", {})).json()).toMatchObject({ status: "pendingQr", pollToken: "poll-1" });
    expect((await injectJson("GET", "/api/v1/channels/wechat/connect/poll-1")).json()).toMatchObject({ status: "connected" });
    expect((await injectJson("POST", "/api/v1/channels/wechat/disconnect", {})).json()).toEqual({ ok: true });
    expect(channels.connect).toHaveBeenCalledWith("wechat", {});
    expect(channels.pollConnect).toHaveBeenCalledWith("wechat", "poll-1");
    expect(channels.disconnect).toHaveBeenCalledWith("wechat");
  });

  it("rejects channel routes without a runtime token", async () => {
    app = createServer();

    const response = await app.inject({
      method: "GET",
      url: "/api/v1/channels/definitions"
    });

    expect(response.statusCode).toBe(401);
  });
});

async function injectJson(method: string, url: string, payload?: unknown) {
  if (!app) throw new Error("Test server is not initialized");
  return app.inject({
    method,
    url,
    headers: { "x-memmy-local-token": "test-token" },
    payload
  });
}

function createServer(overrides: Record<string, unknown> = {}): FastifyInstance {
  const services = {
    bootstrap: {
      async getBootstrap() {
        throw new Error("bootstrap not used");
      }
    },
    progressBus: createProgressBus(),
    channels: {
      async listDefinitions() {
        return { channels: [] };
      },
      async listConnections() {
        return { connections: [] };
      },
      async connect() {
        return { status: "unsupported", connectionId: "channel-imessage-local" };
      },
      async pollConnect() {
        return { status: "unsupported", connectionId: "channel-imessage-local" };
      },
      async disconnect() {
        return { ok: true };
      }
    },
    ...overrides
  } as unknown as BackendServices;

  return createLocalApiServer({
    permissionManager: createPermissionManager(),
    services,
    heartbeatIntervalMs: 20
  });
}

function createPermissionManager(): PermissionManager {
  return {
    async getRuntimeToken() {
      return "test-token";
    },
    async verifyRuntimeToken(token) {
      return token === "test-token";
    },
    async getScanPermission() {
      return "scan_and_write_skill";
    },
    async setScanPermission() {
      return undefined;
    },
    async canDetectAgentSources() {
      return true;
    },
    async canScanAgentSource() {
      return true;
    },
    async canWriteAgentSkill() {
      return true;
    }
  };
}
