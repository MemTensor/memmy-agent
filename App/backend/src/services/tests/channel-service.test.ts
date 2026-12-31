/** Channel service tests. */
import { describe, expect, it, vi } from "vitest";
import type { ToolConnectionAnalytics, ToolConnectionTrackInput } from "../../analytics/tool-connection-analytics.js";
import type { MemmyAgentAdminClient } from "../../adapters/outbound/memmy-agent-admin-client/index.js";
import type { MemmyConfigWriter } from "../../infrastructure/memmy-config/index.js";
import { createChannelService } from "../channel-service.js";

function createHarness() {
  const patchCalls: Array<{ name: string; patch: Record<string, unknown> }> = [];
  const tracked: ToolConnectionTrackInput[] = [];
  const toolConnectionAnalytics: ToolConnectionAnalytics = {
    trackConnection(input) {
      tracked.push(input);
    },
    flush: async () => undefined,
  };
  const memmyConfigWriter: MemmyConfigWriter = {
    writeAccountModelProjection: vi.fn(async () => undefined),
    writeByokModelProjection: vi.fn(async () => undefined),
    patchChannelConfig: vi.fn(async (name, patch) => {
      patchCalls.push({ name, patch });
    })
  };
  const memmyAgentAdminClient: MemmyAgentAdminClient = {
    wecomLogin: vi.fn(async (action, _token, input) => ({ connectionId: "channel-wecom-local", ...(action === "start" && !input?.botId ? { status: "pendingQr" as const, pollToken: "wecom-poll", qrCodeDataUrl: "data:image/png;base64,wecom" } : { status: action === "disconnect" ? "disabled" as const : action === "cancel" ? "expired" as const : "connected" as const }) })),
    dingtalkLogin: vi.fn(async (action) => action === "start" ? { status: "pendingQr", pollToken: "ding-poll", qrCodeDataUrl: "data:image/png;base64,ding" } : action === "poll" ? { status: "connected", credentials: { clientId: "ding-app", clientSecret: "private-secret" } } : { status: "expired" }),
    dingtalkOffice: vi.fn(async () => ({ provider: "dingtalk", status: "ready", cliName: "dws" })),
    wecomOffice: vi.fn(async () => ({ provider: "wecom", status: "ready", cliName: "wecom-cli" })),
    getChannelDefinitions: vi.fn(async () => ({ channels: [] })),
    getChannelConnections: vi.fn(async () => ({ connections: [] })),
    configureChannel: vi.fn(async () => ({ status: "connected", running: true })),
    stopChannel: vi.fn(async () => ({ status: "disabled", running: false })),
    cancelPendingLogin: vi.fn(async () => ({ ok: true })),
    startWeixinLogin: vi.fn(async () => ({
      status: "pendingQr",
      qrCodeDataUrl: "data:image/png;base64,qr",
      pollToken: "poll-1"
    })),
    pollWeixinLogin: vi.fn(async () => ({ status: "connected" })),
    startFeishuLogin: vi.fn(async () => ({
      status: "pendingQr",
      qrCodeDataUrl: "data:image/png;base64,feishu",
      pollToken: "feishu-poll-1"
    })),
    pollFeishuLogin: vi.fn(async () => ({
      status: "connected",
      appId: "cli_a",
      appSecret: "secret",
      domain: "feishu" as const
    })),
    reloadMcpConfig: vi.fn(async () => ({ ok: true, message: "reloaded", requires_restart: false }))
  };

  return {
    patchCalls,
    tracked,
    memmyConfigWriter,
    memmyAgentAdminClient,
    service: createChannelService({ memmyConfigWriter, memmyAgentAdminClient, toolConnectionAnalytics })
  };
}

describe("channel service", () => {
  it("returns local product channel definitions without Composio capabilities", async () => {
    const { service } = createHarness();

    await expect(service.listDefinitions()).resolves.toEqual({
      channels: expect.arrayContaining([
        expect.objectContaining({
          id: "wechat",
          runtimeChannel: "weixin",
          authKind: "qrCode",
          enabled: true,
          fields: []
        }),
        expect.objectContaining({ id: "feishu", runtimeChannel: "feishu", authKind: "qrCode", enabled: true }),
        expect.objectContaining({
          id: "discord",
          runtimeChannel: "discord",
          authKind: "form",
          enabled: true,
          fields: [{ key: "token", label: "Bot Token", kind: "secret", required: true }]
        }),
        expect.objectContaining({ id: "imessage", runtimeChannel: "imessage", authKind: "local" })
      ])
    });
  });

  it("connects WeChat one-click with the default bridge app id and starts the weixin login session", async () => {
    const { service, patchCalls, memmyAgentAdminClient } = createHarness();

    await expect(service.connect("wechat", {})).resolves.toEqual({
      status: "pendingQr",
      connectionId: "channel-wechat-local",
      qrCodeDataUrl: "data:image/png;base64,qr",
      pollToken: "poll-1"
    });
    expect(patchCalls).toEqual([{ name: "weixin", patch: { enabled: true, appId: "bot", allowFrom: ["*"] } }]);
    expect(memmyAgentAdminClient.startWeixinLogin).toHaveBeenCalledTimes(1);
  });

  it("connects Feishu by writing config and asking memmy-agent to configure the runtime channel", async () => {
    const { service, patchCalls, memmyAgentAdminClient } = createHarness();

    await expect(service.connect("feishu", { appId: "cli_a", appSecret: "secret" })).resolves.toEqual({
      status: "connected",
      connectionId: "channel-feishu-local"
    });
    expect(patchCalls).toEqual([{
      name: "feishu",
      patch: {
        enabled: true,
        appId: "cli_a",
        appSecret: "secret",
        domain: "feishu",
        streaming: true,
        groupPolicy: "mention",
        allowFrom: ["*"]
      }
    }]);
    expect(memmyAgentAdminClient.configureChannel).toHaveBeenCalledWith("feishu");
  });

  it("connects DingTalk by writing clientId/clientSecret and configuring the dingtalk runtime channel", async () => {
    const { service, patchCalls, memmyAgentAdminClient } = createHarness();

    await expect(service.connect("dingtalk", { clientId: "ding_a", clientSecret: "secret" })).resolves.toEqual({
      status: "connected",
      connectionId: "channel-dingtalk-local"
    });
    expect(patchCalls).toEqual([{
      name: "dingtalk",
      patch: {
        enabled: true,
        clientId: "ding_a",
        clientSecret: "secret",
        allowFrom: ["*"]
      }
    }]);
    expect(memmyAgentAdminClient.configureChannel).toHaveBeenCalledWith("dingtalk");
  });

  it("exposes, connects and disconnects WeCom through the local runtime", async () => {
    const { service, patchCalls, memmyAgentAdminClient } = createHarness();
    expect((await service.listDefinitions()).channels).toContainEqual(expect.objectContaining({
      id: "wecom", runtimeChannel: "wecom", authKind: "qrCode", enabled: true,
      fields: [
        { key: "botId", label: "Bot ID", kind: "text", required: true },
        { key: "secret", label: "Secret", kind: "secret", required: true }
      ]
    }));
    await expect(service.connect("wecom", { botId: " bot-id ", secret: " secret " })).resolves.toEqual({
      status: "connected", connectionId: "channel-wecom-local"
    });
    expect(patchCalls).toEqual([]);
    expect(memmyAgentAdminClient.wecomLogin).toHaveBeenCalledWith("start", undefined, { botId: " bot-id ", secret: " secret " });
    await service.disconnect("wecom");
    expect(memmyAgentAdminClient.wecomLogin).toHaveBeenLastCalledWith("disconnect");
    expect(memmyAgentAdminClient.configureChannel).not.toHaveBeenCalled();
    expect(memmyAgentAdminClient.stopChannel).not.toHaveBeenCalled();
  });

  it("connects Discord by writing the bot token and configuring the discord runtime channel", async () => {
    const { service, patchCalls, memmyAgentAdminClient } = createHarness();

    await expect(service.connect("discord", { token: "bot-token" })).resolves.toEqual({
      status: "connected",
      connectionId: "channel-discord-local"
    });
    expect(patchCalls).toEqual([{
      name: "discord",
      patch: {
        enabled: true,
        token: "bot-token",
        allowFrom: ["*"]
      }
    }]);
    expect(memmyAgentAdminClient.configureChannel).toHaveBeenCalledWith("discord");
  });

  it("rejects Discord connect when the bot token is missing", async () => {
    const { service, patchCalls, memmyAgentAdminClient } = createHarness();

    await expect(service.connect("discord", {})).rejects.toThrow(/token/);
    expect(patchCalls).toEqual([]);
    expect(memmyAgentAdminClient.configureChannel).not.toHaveBeenCalled();
  });

  it("disconnects Discord by disabling config and stopping the runtime channel", async () => {
    const { service, patchCalls, memmyAgentAdminClient } = createHarness();

    await expect(service.disconnect("discord")).resolves.toEqual({ ok: true });
    expect(patchCalls).toEqual([{ name: "discord", patch: { enabled: false } }]);
    expect(memmyAgentAdminClient.stopChannel).toHaveBeenCalledWith("discord");
  });

  it("disconnects DingTalk by disabling config and stopping the runtime channel", async () => {
    const { service, patchCalls, memmyAgentAdminClient } = createHarness();

    await expect(service.disconnect("dingtalk")).resolves.toEqual({ ok: true });
    expect(patchCalls).toEqual([{ name: "dingtalk", patch: { enabled: false } }]);
    expect(memmyAgentAdminClient.stopChannel).toHaveBeenCalledWith("dingtalk");
  });

  it("keeps unsupported channels out of runtime and config side effects", async () => {
    const { service, patchCalls, memmyAgentAdminClient } = createHarness();

    await expect(service.connect("unknown" as any, {})).resolves.toEqual({
      status: "unsupported",
      connectionId: "channel-unknown-local"
    });
    expect(patchCalls).toEqual([]);
    expect(memmyAgentAdminClient.configureChannel).not.toHaveBeenCalled();
  });

  it("connects iMessage via local flow: writes enabled config and configures the runtime channel", async () => {
    const { service, patchCalls, memmyAgentAdminClient } = createHarness();

    const response = await service.connect("imessage", {});

    expect(patchCalls).toContainEqual({
      name: "imessage",
      patch: { enabled: true, allowFrom: ["*"] }
    });
    expect(memmyAgentAdminClient.configureChannel).toHaveBeenCalledWith("imessage");
    expect(response.status).toBe("connected");
    expect(response.connectionId).toBe("channel-imessage-local");
  });

  it("disconnects iMessage by disabling config and stopping the runtime channel", async () => {
    const { service, patchCalls, memmyAgentAdminClient } = createHarness();

    await expect(service.disconnect("imessage")).resolves.toEqual({ ok: true });

    expect(patchCalls).toContainEqual({ name: "imessage", patch: { enabled: false } });
    expect(memmyAgentAdminClient.stopChannel).toHaveBeenCalledWith("imessage");
  });

  it("polls WeChat and disconnects runtime channels", async () => {
    const { service, patchCalls, memmyAgentAdminClient } = createHarness();

    await expect(service.pollConnect("wechat", "poll-1")).resolves.toEqual({
      status: "connected",
      connectionId: "channel-wechat-local"
    });
    await expect(service.disconnect("feishu")).resolves.toEqual({ ok: true });

    expect(memmyAgentAdminClient.pollWeixinLogin).toHaveBeenCalledWith("poll-1");
    expect(patchCalls).toEqual([{ name: "feishu", patch: { enabled: false } }]);
    expect(memmyAgentAdminClient.stopChannel).toHaveBeenCalledWith("feishu");
  });

  it("reportConnectionEvent forwards UI cancel analytics for channels", async () => {
    const { service, tracked } = createHarness();

    await expect(
      service.reportConnectionEvent({
        surface: "channel",
        toolkit: "wechat",
        event: "failed",
        errorCode: "cancelled",
      }),
    ).resolves.toEqual({ ok: true });

    expect(tracked).toEqual([
      { surface: "channel", toolkit: "wechat", event: "failed", errorCode: "cancelled" },
    ]);
  });

  it("tracks connected/disconnected/failed channel connection analytics", async () => {
    const { service, tracked, memmyAgentAdminClient } = createHarness();

    await service.connect("wechat", {});
    expect(tracked).toEqual([]);

    await service.pollConnect("wechat", "poll-1");
    await service.connect("feishu", { appId: "cli_a", appSecret: "secret" });
    await service.disconnect("discord");
    await service.connect("unknown" as any, {});
    await expect(service.connect("discord", {})).rejects.toThrow(/token/);

    expect(tracked).toEqual([
      { surface: "channel", toolkit: "wechat", event: "connected" },
      { surface: "channel", toolkit: "feishu", event: "connected" },
      { surface: "channel", toolkit: "discord", event: "disconnected" },
      { surface: "channel", toolkit: "unknown", event: "failed", errorCode: "unsupported" },
      { surface: "channel", toolkit: "discord", event: "failed", error: expect.any(Error) },
    ]);
    expect(memmyAgentAdminClient.pollWeixinLogin).toHaveBeenCalledWith("poll-1");
  });
});

describe("DingTalk registration activation", () => {
  it("persists credentials once, hides secrets and coalesces repeated polls", async () => {
    const { service, memmyAgentAdminClient, patchCalls } = createHarness();
    expect(await service.connect("dingtalk", {})).toMatchObject({ status: "pendingQr", pollToken: "ding-poll" });
    const results = await Promise.all([service.pollConnect("dingtalk", "ding-poll"), service.pollConnect("dingtalk", "ding-poll")]);
    expect(results).toEqual([{ status: "connected", connectionId: "channel-dingtalk-local" }, { status: "connected", connectionId: "channel-dingtalk-local" }]);
    await service.pollConnect("dingtalk", "ding-poll");
    expect(patchCalls).toEqual([{ name: "dingtalk", patch: { enabled: true, clientId: "ding-app", clientSecret: "private-secret", allowFrom: ["*"] } }]);
    expect(memmyAgentAdminClient.configureChannel).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(results)).not.toContain("private-secret");
  });
  it("does not activate a scan completed after disconnect", async () => {
    const { service, memmyAgentAdminClient, patchCalls } = createHarness();
    await service.connect("dingtalk", {});
    let finish!: (value: any) => void;
    vi.mocked(memmyAgentAdminClient.dingtalkLogin!).mockImplementation(async action => action === "poll" ? new Promise(resolve => { finish = resolve; }) : { status: "expired" });
    const poll = service.pollConnect("dingtalk", "ding-poll");
    await service.disconnect("dingtalk");
    finish({ status: "connected", credentials: { clientId: "stale", clientSecret: "stale-secret" } });
    expect(await poll).toMatchObject({ status: "expired" });
    expect(patchCalls).toEqual([{ name: "dingtalk", patch: { enabled: false } }]);
    expect(memmyAgentAdminClient.configureChannel).not.toHaveBeenCalled();
  });
  it("rejects tokens from previous scans and requires complete manual credentials", async () => {
    const { service, patchCalls } = createHarness();
    expect(await service.pollConnect("dingtalk", "unknown")).toMatchObject({ status: "expired" });
    await expect(service.connect("dingtalk", { clientId: "partial" })).rejects.toThrow("clientSecret");
    expect(patchCalls).toEqual([]);
  });
  it("forwards office actions independently from the bot connection", async () => {
    const { service, memmyAgentAdminClient, patchCalls } = createHarness();
    expect(await service.dingtalkOffice!("start", { reauthorize: true })).toMatchObject({ status: "ready" });
    expect(memmyAgentAdminClient.dingtalkOffice).toHaveBeenCalledWith("start", { reauthorize: true });
    expect(patchCalls).toEqual([]);
  });
});

describe("WeCom gateway boundary", () => {
  it("forwards office actions without changing messaging credentials", async () => {
    const { service, memmyAgentAdminClient, patchCalls } = createHarness();
    for (const action of ["state", "start", "cancel", "disable"] as const) {
      expect(await service.wecomOffice!(action)).toMatchObject({ provider: "wecom", status: "ready" });
      expect(memmyAgentAdminClient.wecomOffice).toHaveBeenLastCalledWith(action, {});
    }
    await expect(service.wecomOffice!("start", { executable: "/untrusted" } as any)).rejects.toThrow();
    expect(memmyAgentAdminClient.wecomOffice).toHaveBeenCalledTimes(4);
    expect(memmyAgentAdminClient.wecomLogin).not.toHaveBeenCalled();
    expect(patchCalls).toEqual([]);
  });

  it("cancels messaging QR sessions without disconnecting configured accounts", async () => {
    const { service, memmyAgentAdminClient } = createHarness();
    for (const provider of ["feishu", "wechat", "dingtalk"] as const) await service.cancelPendingConnect!(provider);
    expect(memmyAgentAdminClient.cancelPendingLogin.mock.calls).toEqual([["feishu"], ["weixin"]]);
    expect(memmyAgentAdminClient.dingtalkLogin).toHaveBeenCalledWith("cancel", undefined);
    expect(memmyAgentAdminClient.stopChannel).not.toHaveBeenCalled();
  });

  it("forwards scan, poll and cancellation without receiving or saving credentials", async () => {
    const { service, memmyAgentAdminClient, patchCalls } = createHarness();
    expect(await service.connect("wecom", {})).toMatchObject({ status: "pendingQr", pollToken: "wecom-poll" });
    expect(await service.pollConnect("wecom", "wecom-poll")).toEqual({ status: "connected", connectionId: "channel-wecom-local" });
    await service.cancelPendingConnect!("wecom");
    expect(memmyAgentAdminClient.wecomLogin).toHaveBeenCalledWith("poll", "wecom-poll");
    expect(memmyAgentAdminClient.wecomLogin).toHaveBeenLastCalledWith("cancel");
    expect(patchCalls).toEqual([]);
    expect(memmyAgentAdminClient.configureChannel).not.toHaveBeenCalled();
    expect(memmyAgentAdminClient.stopChannel).not.toHaveBeenCalled();
  });
  it("propagates runtime errors without changing the local config", async () => {
    const { service, memmyAgentAdminClient, patchCalls } = createHarness();
    vi.mocked(memmyAgentAdminClient.wecomLogin!).mockRejectedValueOnce(Error("wecom botSecret is required"));
    await expect(service.connect("wecom", { botId: "partial" })).rejects.toThrow("botSecret");
    expect(patchCalls).toEqual([]);
  });
});
