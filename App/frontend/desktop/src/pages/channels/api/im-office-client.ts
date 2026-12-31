import type { ChannelsClient } from "./channels-client.js";
import type { OfficeIntegrationState, OfficeProvider, OfficeIntegrationStartOptions } from "@memmy/local-api-contracts";

export interface ImOfficeClient {
  getState(provider: OfficeProvider): Promise<OfficeIntegrationState>;
  start(provider: OfficeProvider, options?: OfficeIntegrationStartOptions): Promise<OfficeIntegrationState>;
  cancel(provider: OfficeProvider): Promise<OfficeIntegrationState>;
  disable(provider: OfficeProvider): Promise<OfficeIntegrationState>;
}

export function channelOfficeClient(client: ChannelsClient | null): ImOfficeClient | null {
  if (!client) return null;
  const run = (provider: OfficeProvider, action: "state" | "start" | "cancel" | "disable", options?: OfficeIntegrationStartOptions) => {
    const office = provider === "feishu" ? client.feishuOffice : provider === "wecom" ? client.wecomOffice : provider === "dingtalk" ? client.dingtalkOffice : undefined;
    if (!office) return Promise.reject(new Error("officeUnavailable"));
    return office(action, options);
  };
  return {
    getState: provider => run(provider, "state"),
    start: (provider, options) => run(provider, "start", options),
    cancel: provider => run(provider, "cancel"),
    disable: provider => run(provider, "disable"),
  };
}

export function isOfficeProvider(provider: string | null): provider is OfficeProvider {
  return provider === "feishu" || provider === "dingtalk" || provider === "wecom";
}
