import { OfficeIntegrationStartOptionsSchema, type OfficeIntegrationState } from "@memmy/local-api-contracts";
import { WecomChannel } from "../../integrations/channels/providers/wecom/channel.js";
import type { ConnectChannelInput, ConnectChannelResponse } from "@memmy/local-api-contracts";
import { DingtalkRegistration } from "../../integrations/channels/providers/dingtalk/registration.js";
import { officeRuntime, refreshOfficeInstructions } from "../../integrations/office/runtime.js";
import { ChannelManager } from "../../integrations/channels/manager.js";
import { loadConfig } from "../../config/loader.js";
import { readChannelSection } from "../../config/schema.js";
import {
  cancelFeishuRegistration,
  pollFeishuRegistration,
  startFeishuRegistration,
} from "../../integrations/channels/providers/feishu/registration.js";

/** Definition for imessage enabled. */
const IMESSAGE_ENABLED = process.platform === "darwin";

type ChannelStatus =
  | "disabled"
  | "pendingQr"
  | "starting"
  | "connected"
  | "restarting"
  | "expired"
  | "error"
  | "unsupported";
type ChannelDefinition = {
  id: "wechat" | "feishu" | "dingtalk" | "telegram" | "discord" | "imessage" | "wecom";
  runtimeChannel: "weixin" | "feishu" | "dingtalk" | "telegram" | "discord" | "imessage" | "wecom";
  name: string;
  authKind: "qrCode" | "form" | "disabled" | "local";
  enabled: boolean;
  capabilities: string[];
  fields: Array<{ key: string; label: string; kind: "text" | "secret"; required: boolean }>;
};

export interface ChannelAdminOptions {
  /**
   * Read the latest runtime channel configuration.
   */
  loadChannelSection?: (runtimeChannel: string) => Record<string, any> | null;
}

type OfficeAction = "state" | "start" | "cancel" | "disable";

export interface ChannelAdminApi {
  wecomLogin(action: "start" | "poll" | "cancel" | "disconnect", token?: string, input?: ConnectChannelInput): Promise<ConnectChannelResponse>;
  dingtalkLogin(action: "start" | "poll" | "cancel", token?: string): Promise<Record<string, any>>;
  dingtalkOffice(action: OfficeAction, options?: unknown): Promise<OfficeIntegrationState>;
  feishuOffice(action: OfficeAction, options?: unknown): Promise<OfficeIntegrationState>;
  wecomOffice(action: OfficeAction, options?: unknown): Promise<OfficeIntegrationState>;
  definitions(): { channels: ChannelDefinition[] };
  status(): Promise<{ connections: Array<Record<string, any>> }>;
  configure(runtimeChannel: string): Promise<{ status: ChannelStatus; running: boolean }>;
  stop(runtimeChannel: string): Promise<{ status: ChannelStatus; running: boolean }>;
  cancelPendingLogin(provider: "feishu" | "weixin"): Promise<{ ok: true }>;
  startWeixinLogin(): Promise<Record<string, any>>;
  pollWeixinLogin(pollToken: string): Promise<Record<string, any>>;
  startFeishuLogin(): Promise<Record<string, any>>;
  pollFeishuLogin(pollToken: string): Promise<Record<string, any>>;
}

const CHANNEL_DEFINITIONS: ChannelDefinition[] = [
  {
    id: "wechat",
    runtimeChannel: "weixin",
    name: "WeChat",
    authKind: "qrCode",
    enabled: true,
    capabilities: ["receiveText", "sendText", "receiveMedia", "sendMedia"],
    fields: [],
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
      { key: "appSecret", label: "App Secret", kind: "secret", required: true },
    ],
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
      { key: "clientSecret", label: "Client Secret", kind: "secret", required: true },
    ],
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
    fields: [{ key: "token", label: "Bot Token", kind: "secret", required: true }],
  },
  {
    id: "discord",
    runtimeChannel: "discord",
    name: "Discord",
    authKind: "disabled",
    enabled: false,
    capabilities: [],
    fields: [],
  },
  {
    id: "imessage",
    runtimeChannel: "imessage",
    name: "iMessage",
    authKind: "local",
    enabled: IMESSAGE_ENABLED,
    capabilities: ["receiveText", "sendText"],
    fields: [],
  },
];

async function handleOfficeAction(provider: "feishu" | "dingtalk" | "wecom", action: OfficeAction, options?: unknown): Promise<OfficeIntegrationState> {
  const office = officeRuntime();
  const state = action === "state" ? await office.getState(provider)
    : action === "start" ? await office.start(provider, OfficeIntegrationStartOptionsSchema.parse(options ?? {}))
    : await office[action](provider);
  await refreshOfficeInstructions();
  return state;
}

/**
 * Create the memmy-agent channel admin API.
 *
 * @param manager Current gateway ChannelManager.
 * @param options Config read functions injectable by tests or runtime.
 * @returns Channel admin API.
 */
export function createChannelAdmin(
  manager: ChannelManager,
  options: ChannelAdminOptions = {},
): ChannelAdminApi {
  let feishuScan = 0;
  let feishuToken: string | undefined;
  function cancelFeishu() {
    feishuScan++;
    if (feishuToken) cancelFeishuRegistration(feishuToken);
    feishuToken = undefined;
  }
  const registrations = {
    dingtalk: new DingtalkRegistration(fetch, process.env.MEMMY_DINGTALK_REGISTRATION_SOURCE),
  };
  const owners: Partial<Record<keyof typeof registrations, string>> = {};
  const accountId = () => String(loadConfig().app.userId || "local-user");
  const loadChannelSection = options.loadChannelSection ?? loadRuntimeChannelSection;
  const login = async (provider: keyof typeof registrations, action: "start" | "poll" | "cancel", token?: string) => {
    const registration = registrations[provider];
    if (action === "cancel") { delete owners[provider]; registration.cancel(); return { status: "expired" as const }; }
    const owner = accountId();
    if (action === "start") owners[provider] = owner;
    if (owners[provider] !== owner) { registration.cancel(); return { status: "expired" as const }; }
    const result = action === "start" ? await registration.start() : await registration.poll(token ?? "");
    return owners[provider] === owner && accountId() === owner ? result : { status: "expired" as const };
  };

  return {
    dingtalkLogin: (action, token) => login("dingtalk", action, token),
    async wecomLogin(action, token, input) {
      let channel = manager.getChannel("wecom") as WecomChannel | null;
      const expired: ConnectChannelResponse = { status: "expired", connectionId: "channel-wecom-local" };
      if (action === "cancel") { await channel?.cancelPendingConnect(); return expired; }
      if (!channel && action === "poll") return expired;
      channel ??= manager.ensureChannelInstance("wecom", { ...loadChannelSection("wecom"), enabled: true }) as WecomChannel;
      if (!channel) throw Error("WeCom runtime unavailable");
      try {
        if (action === "disconnect") {
          await channel.disconnect();
          await manager.stopChannelByName("wecom");
          return { status: "disabled", connectionId: expired.connectionId };
        }
        return action === "start" ? await channel.connect(input) : await channel.pollConnect(token ?? "");
      } finally {
        manager.setChannelSection("wecom", channel.config);
        if (channel.isRunning) manager.ensureOutboundDispatchStarted();
      }
    },
    dingtalkOffice: (action, options) => handleOfficeAction("dingtalk", action, options),
    feishuOffice: (action, options) => handleOfficeAction("feishu", action, options),
    wecomOffice: (action, options) => handleOfficeAction("wecom", action, options),
    definitions() {
      return {
        channels: CHANNEL_DEFINITIONS.map((definition) => ({
          ...definition,
          fields: [...definition.fields],
        })),
      };
    },

    async status() {
      const wecom = manager.getChannel("wecom") as WecomChannel | null;
      const wecomConnections = wecom ? (await wecom.listConnections()).connections : [];
      const runtimeStatus = manager.getStatus();
      const connections = CHANNEL_DEFINITIONS.flatMap((definition) => {
        if (definition.id === "wecom") {
          return wecomConnections.map(connection => ({ ...connection }));
        }
        const section = manager.channelSection(definition.runtimeChannel);
        const status = runtimeStatus[definition.runtimeChannel];
        if (!section?.enabled && !status?.enabled && !status?.running) return [];

        return [
          {
            id: `channel-${definition.id}-local`,
            provider: definition.id,
            runtimeChannel: definition.runtimeChannel,
            status: deriveProductStatus(section, status),
            running: Boolean(status?.running),
            displayName: definition.name,
            lastError: status?.lastError ?? null,
            updatedAt: new Date().toISOString(),
          },
        ];
      });
      return { connections };
    },

    async configure(runtimeChannel) {
      const section = loadChannelSection(runtimeChannel);
      if (!section || !section.enabled) {
        manager.setChannelSection(runtimeChannel, { ...section, enabled: false });
        await manager.stopChannelByName(runtimeChannel);
        return { status: "disabled", running: false };
      }
      const result = await manager.configureChannel(runtimeChannel, section);
      return { status: result.running ? "connected" : "starting", running: result.running };
    },

    async stop(runtimeChannel) {
      if (runtimeChannel === "dingtalk") {
        delete owners[runtimeChannel]; registrations[runtimeChannel].cancel();
      }
      // Status reads the manager's config, not the file updated by the desktop.
      manager.setChannelSection(runtimeChannel, { ...manager.channelSection(runtimeChannel), enabled: false });
      await manager.stopChannelByName(runtimeChannel);
      return { status: "disabled", running: false };
    },

    async startWeixinLogin() {
      const channel = await ensureWeixinChannel(manager, loadChannelSection);
      const startLoginSession = (channel as any)?.startLoginSession;
      if (typeof startLoginSession !== "function") {
        throw new Error("Weixin channel does not support UI login sessions");
      }
      return startLoginSession.call(channel, true);
    },

    async pollWeixinLogin(pollToken) {
      const channel = manager.getChannel("weixin");
      if (!channel) {
        throw new Error("Weixin login session is not available");
      }
      const pollLoginSession = (channel as any)?.pollLoginSession;
      if (typeof pollLoginSession !== "function") {
        throw new Error("Weixin login session is not available");
      }
      const result = await pollLoginSession.call(channel, pollToken);
      if (result?.status === "connected" && !channel.isRunning) {
        manager.ensureOutboundDispatchStarted();
        void manager.startChannel("weixin", channel);
      }
      return result;
    },

    async cancelPendingLogin(provider) {
      if (provider === "feishu") cancelFeishu();
      else {
        const channel = manager.getChannel("weixin");
        if (channel && "cancelPendingLogin" in channel && typeof channel.cancelPendingLogin === "function") channel.cancelPendingLogin();
      }
      return { ok: true };
    },

    async startFeishuLogin() {
      cancelFeishu();
      const generation = feishuScan;
      const result = await startFeishuRegistration();
      if (generation !== feishuScan) {
        if (result.pollToken) cancelFeishuRegistration(result.pollToken);
        return { status: "expired" };
      }
      feishuToken = result.pollToken;
      return result;
    },

    async pollFeishuLogin(pollToken) {
      return pollFeishuRegistration(pollToken);
    },
  };
}

function deriveProductStatus(section: any, runtimeStatus: any): ChannelStatus {
  if (!section?.enabled) return "disabled";
  // User-actionable errors such as insufficient permissions mean the channel is not truly usable even while the long connection is running, so downgrade to error to avoid false green status.
  if (runtimeStatus?.lastError) return "error";
  if (runtimeStatus?.running) return "connected";
  return "starting";
}

async function ensureWeixinChannel(
  manager: ChannelManager,
  loadChannelSection: (runtimeChannel: string) => Record<string, any> | null,
): Promise<any> {
  const section = loadChannelSection("weixin") ?? { enabled: true };
  return manager.ensureChannelInstance("weixin", { ...section, enabled: true });
}

function loadRuntimeChannelSection(runtimeChannel: string): Record<string, any> | null {
  const section = readChannelSection(loadConfig().channels, runtimeChannel);
  return section && { ...section };
}
