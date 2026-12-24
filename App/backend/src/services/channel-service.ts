/** Channel service module. */
import {
  OfficeIntegrationStartOptionsSchema, type OfficeIntegrationState, type OfficeIntegrationStartOptions,
  ChannelConnectionsResponseSchema,
  ChannelDefinitionsResponseSchema,
  ConnectChannelResponseSchema,
  OkResponseSchema,
  ReportIntegrationConnectionEventInputSchema,
  type ChannelConnectionsResponse,
  type ChannelDefinitionsResponse,
  type ChannelProvider,
  type ChannelRuntime,
  type ChannelStatus,
  type ConnectChannelInput,
  type ConnectChannelResponse,
  type OkResponse,
  type ReportIntegrationConnectionEventInput
} from "@memmy/local-api-contracts";
import type { MemmyAgentAdminClient } from "../adapters/outbound/memmy-agent-admin-client/index.js";
import {
  createToolConnectionAnalytics,
  type ToolConnectionAnalytics,
} from "../analytics/tool-connection-analytics.js";
import type { MemmyConfigWriter } from "../infrastructure/memmy-config/index.js";
import { requireNonEmptyString } from "../shared/input-validation.js";

const IMESSAGE_ENABLED = process.platform === "darwin";

const WEIXIN_DEFAULT_APP_ID = "bot";

const CHANNEL_DEFINITIONS: ChannelDefinitionsResponse = ChannelDefinitionsResponseSchema.parse({
  channels: [
    {
      id: "wechat",
      runtimeChannel: "weixin",
      name: "WeChat",
      authKind: "qrCode",
      enabled: true,
      capabilities: ["receiveText", "sendText", "receiveMedia", "sendMedia"],
      fields: []
    },
    {
      id: "feishu",
      runtimeChannel: "feishu",
      name: "Feishu",
      authKind: "qrCode",
      enabled: true,
      capabilities: ["receiveText", "sendText", "streaming"],
      fields: [
        { key: "appId", label: "App ID", kind: "text", required: true },
        { key: "appSecret", label: "App Secret", kind: "secret", required: true }
      ]
    },
    {
      id: "dingtalk",
      runtimeChannel: "dingtalk",
      name: "DingTalk",
      authKind: "qrCode",
      enabled: true,
      capabilities: ["receiveText", "sendText", "receiveMedia", "sendMedia"],
      fields: [
        { key: "clientId", label: "Client ID", kind: "text", required: true },
        { key: "clientSecret", label: "Client Secret", kind: "secret", required: true }
      ]
    },
    {
      id: "wecom",
      runtimeChannel: "wecom",
      name: "WeCom",
      authKind: "qrCode",
      enabled: true,
      capabilities: ["receiveText", "sendText", "receiveMedia", "sendMedia", "streaming"],
      fields: [
        { key: "botId", label: "Bot ID", kind: "text", required: true },
        { key: "secret", label: "Secret", kind: "secret", required: true }
      ]
    },
    {
      id: "telegram",
      runtimeChannel: "telegram",
      name: "Telegram",
      authKind: "form",
      enabled: true,
      capabilities: ["receiveText", "sendText", "receiveMedia", "sendMedia", "streaming"],
      fields: [{ key: "token", label: "Bot Token", kind: "secret", required: true }]
    },
    {
      id: "discord",
      runtimeChannel: "discord",
      name: "Discord",
      authKind: "form",
      enabled: true,
      capabilities: ["receiveText", "sendText", "receiveMedia", "sendMedia", "streaming"],
      fields: [{ key: "token", label: "Bot Token", kind: "secret", required: true }]
    },
    {
      id: "imessage",
      runtimeChannel: "imessage",
      name: "iMessage",
      authKind: "local",
      enabled: IMESSAGE_ENABLED,
      capabilities: ["receiveText", "sendText"],
      fields: []
    }
  ]
});

const PRODUCT_TO_RUNTIME: Record<ChannelProvider, ChannelRuntime> = {
  wechat: "weixin",
  feishu: "feishu",
  dingtalk: "dingtalk",
  wecom: "wecom",
  telegram: "telegram",
  discord: "discord",
  imessage: "imessage"
};

/** Contract for form channel connect config. */
interface FormChannelConnectConfig {
  /** Runtime channel. */
  runtimeChannel: ChannelRuntime;
  /** Builds build runtime patch. */
  buildRuntimePatch(input: ConnectChannelInput): Record<string, unknown>;
}

const FORM_CHANNEL_CONNECT: Partial<Record<ChannelProvider, FormChannelConnectConfig>> = {
  feishu: {
    runtimeChannel: "feishu",
    buildRuntimePatch: (input) => buildFeishuRuntimePatch(input)
  },
  dingtalk: {
    runtimeChannel: "dingtalk",
    buildRuntimePatch: (input) => ({
      enabled: true,
      clientId: requireNonEmptyString(input.clientId ?? "", "clientId"),
      clientSecret: requireNonEmptyString(input.clientSecret ?? "", "clientSecret"),
      allowFrom: ["*"]
    })
  },
  discord: {
    runtimeChannel: "discord",
    buildRuntimePatch: (input) => ({
      enabled: true,
      token: requireNonEmptyString(input.token ?? "", "token"),
      allowFrom: ["*"]
    })
  },
  telegram: {
    runtimeChannel: "telegram",
    buildRuntimePatch: (input) => ({
      enabled: true,
      token: requireNonEmptyString(input.token ?? "", "token"),
      allowFrom: ["*"]
    })
  }
};

const LOCAL_CHANNEL_CONNECT: Partial<Record<ChannelProvider, { runtimeChannel: ChannelRuntime; runtimePatch: Record<string, unknown> }>> = {
  imessage: {
    runtimeChannel: "imessage",
    runtimePatch: { enabled: true, allowFrom: ["*"] }
  }
};

export interface ChannelService {
  dingtalkOffice?(action: "state" | "start" | "cancel" | "disable", options?: OfficeIntegrationStartOptions): Promise<OfficeIntegrationState>;
  feishuOffice?(action: "state" | "start" | "cancel" | "disable", options?: OfficeIntegrationStartOptions): Promise<OfficeIntegrationState>;
  wecomOffice?(action: "state" | "start" | "cancel" | "disable", options?: OfficeIntegrationStartOptions): Promise<OfficeIntegrationState>;
  listDefinitions(): Promise<ChannelDefinitionsResponse>;
  listConnections(): Promise<ChannelConnectionsResponse>;
  connect(provider: ChannelProvider, input: ConnectChannelInput): Promise<ConnectChannelResponse>;
  pollConnect(provider: ChannelProvider, pollToken: string): Promise<ConnectChannelResponse>;
  cancelPendingConnect?(provider: ChannelProvider): Promise<OkResponse>;
  disconnect(provider: ChannelProvider): Promise<OkResponse>;
  reportConnectionEvent(input: ReportIntegrationConnectionEventInput): Promise<OkResponse>;
}

export interface CreateChannelServiceOptions {
  /** Memmy config writer. */
  memmyConfigWriter: Pick<MemmyConfigWriter, "patchChannelConfig">;
  /** Memmy agent admin client. */
  memmyAgentAdminClient: MemmyAgentAdminClient;
  /** Tool connection analytics. */
  toolConnectionAnalytics?: ToolConnectionAnalytics;
}

/** Creates create channel service. */
export function createChannelService(options: CreateChannelServiceOptions): ChannelService {
  const toolConnectionAnalytics = options.toolConnectionAnalytics ?? createToolConnectionAnalytics();

  type BotProvider = "dingtalk";
  const registrations: Record<BotProvider, {
    epoch: number; queue: Promise<unknown>; token?: string;
    poll?: { token: string; epoch: number; result: Promise<ConnectChannelResponse> };
  }> = {
    dingtalk: { epoch: 0, queue: Promise.resolve() },
  };
  const expired = (provider: BotProvider) => parseConnectResponse(provider, "expired");
  const botLogin = (provider: BotProvider, action: "start" | "poll" | "cancel", token?: string) => {
    const client = options.memmyAgentAdminClient;
    const login = client.dingtalkLogin;
    if (!login) throw new Error(`${provider} registration is unavailable. Restart the app.`);
    return client.dingtalkLogin!(action, token);
  };
  const queueRegistration = (provider: BotProvider, epoch: number, run: () => Promise<ConnectChannelResponse>) => {
    const state = registrations[provider];
    const next = state.queue.catch(() => undefined).then(() => epoch === state.epoch ? run() : expired(provider));
    state.queue = next;
    return next;
  };
  const activateBot = (provider: BotProvider, epoch: number, input: ConnectChannelInput) => queueRegistration(provider, epoch, async () => {
    await options.memmyConfigWriter.patchChannelConfig(provider, FORM_CHANNEL_CONNECT[provider]!.buildRuntimePatch(input));
    if (epoch !== registrations[provider].epoch) return expired(provider);
    const result = await options.memmyAgentAdminClient.configureChannel(provider);
    return epoch === registrations[provider].epoch ? parseConnectResponse(provider, result.status) : expired(provider);
  });

  return {
    async feishuOffice(action, input) {
      if (!options.memmyAgentAdminClient.feishuOffice) throw new Error("Feishu office integration is unavailable. Restart the app.");
      return options.memmyAgentAdminClient.feishuOffice(action, OfficeIntegrationStartOptionsSchema.parse(input ?? {}));
    },
    async wecomOffice(action, input) {
      if (!options.memmyAgentAdminClient.wecomOffice) throw new Error("WeCom office integration is unavailable. Restart the app.");
      return options.memmyAgentAdminClient.wecomOffice(action, OfficeIntegrationStartOptionsSchema.parse(input ?? {}));
    },
    async dingtalkOffice(action, input) {
      if (!options.memmyAgentAdminClient.dingtalkOffice) throw new Error("DingTalk office integration is unavailable. Restart the app.");
      return options.memmyAgentAdminClient.dingtalkOffice(action, OfficeIntegrationStartOptionsSchema.parse(input ?? {}));
    },
    async listDefinitions() {
      return CHANNEL_DEFINITIONS;
    },

    async listConnections() {
      return ChannelConnectionsResponseSchema.parse(await options.memmyAgentAdminClient.getChannelConnections());
    },

    async connect(provider, input) {
      try {
        if (provider === "wecom") {
          if (!options.memmyAgentAdminClient.wecomLogin) throw Error("WeCom runtime unavailable");
          return trackChannelConnectResponse(toolConnectionAnalytics, provider, await options.memmyAgentAdminClient.wecomLogin("start", undefined, input));
        }
        if (provider === "dingtalk") {
          const state = registrations[provider];
          const epoch = ++state.epoch; state.poll = undefined; state.token = undefined;
          await botLogin(provider, "cancel");
          if (epoch !== state.epoch) return expired(provider);
          if (input.clientId || input.clientSecret) return trackChannelConnectResponse(toolConnectionAnalytics, provider, await activateBot(provider, epoch, input));
          await queueRegistration(provider, epoch, async () => {
            await options.memmyAgentAdminClient.stopChannel(provider);
            return expired(provider);
          });
          if (epoch !== state.epoch) return expired(provider);
          const { credentials: _secret, ...response } = await botLogin(provider, "start");
          if (epoch !== state.epoch) return expired(provider);
          state.token = response.pollToken;
          return parseConnectResponse(provider, response.status, response);
        }
        if (provider === "wechat") {
          await options.memmyConfigWriter.patchChannelConfig("weixin", {
            enabled: true,
            appId: input.appId?.trim() || WEIXIN_DEFAULT_APP_ID,
            allowFrom: ["*"]
          });
          const response = await options.memmyAgentAdminClient.startWeixinLogin();
          return trackChannelConnectResponse(
            toolConnectionAnalytics,
            provider,
            parseConnectResponse(provider, response.status, response)
          );
        }

        if (provider === "feishu" && !input.appId && !input.appSecret) {
          const response = await options.memmyAgentAdminClient.startFeishuLogin();
          return trackChannelConnectResponse(
            toolConnectionAnalytics,
            provider,
            parseConnectResponse(provider, response.status, response)
          );
        }

        const formConnect = FORM_CHANNEL_CONNECT[provider];
        if (formConnect) {
          await options.memmyConfigWriter.patchChannelConfig(formConnect.runtimeChannel, formConnect.buildRuntimePatch(input));
          const result = await options.memmyAgentAdminClient.configureChannel(formConnect.runtimeChannel);
          return trackChannelConnectResponse(
            toolConnectionAnalytics,
            provider,
            parseConnectResponse(provider, result.status)
          );
        }

        const localConnect = LOCAL_CHANNEL_CONNECT[provider];
        if (localConnect) {
          await options.memmyConfigWriter.patchChannelConfig(localConnect.runtimeChannel, localConnect.runtimePatch);
          const result = await options.memmyAgentAdminClient.configureChannel(localConnect.runtimeChannel);
          return trackChannelConnectResponse(
            toolConnectionAnalytics,
            provider,
            parseConnectResponse(provider, result.status)
          );
        }

        return trackChannelConnectResponse(
          toolConnectionAnalytics,
          provider,
          parseConnectResponse(provider, "unsupported")
        );
      } catch (error) {
        trackChannelConnectionFailed(toolConnectionAnalytics, provider, error);
        throw error;
      }
    },

    async pollConnect(provider, pollToken) {
      try {
        const normalizedPollToken = requireNonEmptyString(pollToken, "pollToken");
        if (provider === "wecom") {
          if (!options.memmyAgentAdminClient.wecomLogin) throw Error("WeCom runtime unavailable");
          return trackChannelConnectResponse(toolConnectionAnalytics, provider, await options.memmyAgentAdminClient.wecomLogin("poll", normalizedPollToken));
        }
        if (provider === "dingtalk") {
          const state = registrations[provider];
          if (state.token !== normalizedPollToken) return expired(provider);
          if (state.poll?.token === normalizedPollToken && state.poll.epoch === state.epoch) return state.poll.result;
          const epoch = state.epoch;
          const result = (async () => {
            const { credentials, ...response } = await botLogin(provider, "poll", normalizedPollToken);
            if (epoch !== state.epoch) return expired(provider);
            if (response.status !== "connected") return parseConnectResponse(provider, response.status, response);
            if (!credentials) throw new Error(`${provider} authorization did not include bot credentials`);
            return trackChannelConnectResponse(toolConnectionAnalytics, provider, await activateBot(provider, epoch, credentials));
          })();
          state.poll = { token: normalizedPollToken, epoch, result };
          try {
            const response = await result;
            if (response.status !== "connected" && state.poll?.result === result) state.poll = undefined;
            return response;
          } catch (error) { if (state.poll?.result === result) state.poll = undefined; throw error; }
        }
        if (provider === "feishu") {
          const response = await options.memmyAgentAdminClient.pollFeishuLogin(normalizedPollToken);
          if (response.status !== "connected") {
            return trackChannelConnectResponse(
              toolConnectionAnalytics,
              provider,
              parseConnectResponse(provider, response.status, response)
            );
          }
          const appId = requireNonEmptyString(response.appId ?? "", "appId");
          const appSecret = requireNonEmptyString(response.appSecret ?? "", "appSecret");
          await options.memmyConfigWriter.patchChannelConfig(
            "feishu",
            buildFeishuRuntimePatch({ appId, appSecret }, response.domain)
          );
          const result = await options.memmyAgentAdminClient.configureChannel("feishu");
          return trackChannelConnectResponse(
            toolConnectionAnalytics,
            provider,
            parseConnectResponse(provider, result.status)
          );
        }

        if (provider !== "wechat") {
          return trackChannelConnectResponse(
            toolConnectionAnalytics,
            provider,
            parseConnectResponse(provider, "unsupported")
          );
        }

        const response = await options.memmyAgentAdminClient.pollWeixinLogin(normalizedPollToken);
        return trackChannelConnectResponse(
          toolConnectionAnalytics,
          provider,
          parseConnectResponse(provider, response.status, response)
        );
      } catch (error) {
        trackChannelConnectionFailed(toolConnectionAnalytics, provider, error);
        throw error;
      }
    },

    async cancelPendingConnect(provider) {
      const client = options.memmyAgentAdminClient;
      if (provider === "wecom" && client.wecomLogin) {
        await client.wecomLogin("cancel");
      } else if (provider === "dingtalk") {
        const state = registrations[provider];
        ++state.epoch;
        state.poll = undefined;
        state.token = undefined;
        await botLogin(provider, "cancel");
      } else if ((provider === "feishu" || provider === "wechat") && client.cancelPendingLogin) {
        await client.cancelPendingLogin(provider === "wechat" ? "weixin" : "feishu");
      } else {
        throw Error("QR cancellation unavailable");
      }
      return { ok: true };
    },

    async disconnect(provider) {
      try {
        if (provider === "wecom") {
          if (!options.memmyAgentAdminClient.wecomLogin) throw Error("WeCom runtime unavailable");
          await options.memmyAgentAdminClient.wecomLogin("disconnect");
          toolConnectionAnalytics.trackConnection({ surface: "channel", toolkit: provider, event: "disconnected" });
          return { ok: true };
        }
        if (provider === "dingtalk") {
          const state = registrations[provider];
          const epoch = ++state.epoch; state.poll = undefined; state.token = undefined;
          await botLogin(provider, "cancel");
          await queueRegistration(provider, epoch, async () => {
            await options.memmyConfigWriter.patchChannelConfig(provider, { enabled: false });
            await options.memmyAgentAdminClient.stopChannel(provider);
            return parseConnectResponse(provider, "disabled");
          });
          toolConnectionAnalytics.trackConnection({ surface: "channel", toolkit: provider, event: "disconnected" });
          return OkResponseSchema.parse({ ok: true });
        }
        const runtimeChannel = PRODUCT_TO_RUNTIME[provider];
        if (provider === "wechat" || FORM_CHANNEL_CONNECT[provider] || LOCAL_CHANNEL_CONNECT[provider]) {
          await options.memmyConfigWriter.patchChannelConfig(runtimeChannel, { enabled: false });
          await options.memmyAgentAdminClient.stopChannel(runtimeChannel);
        }

        toolConnectionAnalytics.trackConnection({
          surface: "channel",
          toolkit: provider,
          event: "disconnected",
        });
        return OkResponseSchema.parse({ ok: true });
      } catch (error) {
        trackChannelConnectionFailed(toolConnectionAnalytics, provider, error);
        throw error;
      }
    },

    async reportConnectionEvent(input) {
      const parsed = ReportIntegrationConnectionEventInputSchema.parse(input);
      if (parsed.surface !== "channel") {
        throw new Error(`channel reportConnectionEvent requires surface=channel, got ${parsed.surface}`);
      }
      toolConnectionAnalytics.trackConnection({
        surface: parsed.surface,
        toolkit: parsed.toolkit,
        event: parsed.event,
        errorCode: parsed.errorCode,
      });
      return OkResponseSchema.parse({ ok: true });
    }
  };
}

function trackChannelConnectResponse(
  analytics: ToolConnectionAnalytics,
  provider: ChannelProvider | string,
  response: ConnectChannelResponse
): ConnectChannelResponse {
  if (response.status === "connected") {
    analytics.trackConnection({
      surface: "channel",
      toolkit: provider,
      event: "connected",
    });
  } else if (
    response.status === "error" ||
    response.status === "expired" ||
    response.status === "unsupported"
  ) {
    analytics.trackConnection({
      surface: "channel",
      toolkit: provider,
      event: "failed",
      errorCode: response.status,
    });
  }
  return response;
}

function trackChannelConnectionFailed(
  analytics: ToolConnectionAnalytics,
  provider: ChannelProvider | string,
  error: unknown
): void {
  analytics.trackConnection({
    surface: "channel",
    toolkit: provider,
    event: "failed",
    error,
  });
}

function buildFeishuRuntimePatch(
  input: ConnectChannelInput,
  domain: "feishu" | "lark" = "feishu"
): Record<string, unknown> {
  return {
    enabled: true,
    appId: requireNonEmptyString(input.appId ?? "", "appId"),
    appSecret: requireNonEmptyString(input.appSecret ?? "", "appSecret"),
    domain,
    streaming: true,
    groupPolicy: "mention",
    allowFrom: ["*"]
  };
}

function parseConnectResponse(
  provider: ChannelProvider,
  status: ChannelStatus,
  extra: { qrCodeDataUrl?: string; pollToken?: string } = {}
): ConnectChannelResponse {
  return ConnectChannelResponseSchema.parse({
    status,
    connectionId: `channel-${provider}-local`,
    ...extra
  });
}
