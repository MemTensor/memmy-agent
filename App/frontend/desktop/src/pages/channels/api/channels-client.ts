import {
  OfficeIntegrationStateSchema, type OfficeIntegrationState, type OfficeIntegrationStartOptions,
  ChannelConnectionsResponseSchema,
  ChannelDefinitionsResponseSchema,
  ConnectChannelResponseSchema,
  OkResponseSchema,
  PollChannelConnectResponseSchema,
  ReportIntegrationConnectionEventInputSchema,
  type ChannelConnectionsResponse,
  type ChannelDefinitionsResponse,
  type ChannelProvider,
  type ConnectChannelInput,
  type ConnectChannelResponse,
  type PollChannelConnectResponse,
  type ReportIntegrationConnectionEventInput,
  type RuntimeConfig
} from "@memmy/local-api-contracts";
import { requestJson } from "../../../api/http.js";

export interface ChannelsClient {
  feishuOffice?(action: "state" | "start" | "cancel" | "disable", options?: OfficeIntegrationStartOptions): Promise<OfficeIntegrationState>;
  wecomOffice?(action: "state" | "start" | "cancel" | "disable", options?: OfficeIntegrationStartOptions): Promise<OfficeIntegrationState>;
  dingtalkOffice?(action: "state" | "start" | "cancel" | "disable", options?: OfficeIntegrationStartOptions): Promise<OfficeIntegrationState>;
  listDefinitions(): Promise<ChannelDefinitionsResponse>;
  listConnections(): Promise<ChannelConnectionsResponse>;
  connect(provider: ChannelProvider, input?: ConnectChannelInput): Promise<ConnectChannelResponse>;
  pollConnect(provider: ChannelProvider, pollToken: string): Promise<PollChannelConnectResponse>;
  cancelPendingConnect?(provider: ChannelProvider): Promise<void>;
  disconnect(provider: ChannelProvider): Promise<void>;
  reportConnectionEvent(input: ReportIntegrationConnectionEventInput): Promise<void>;
}

export const channelEndpointPaths = {
  listDefinitions: "/api/v1/channels/definitions",
  listConnections: "/api/v1/channels/connections",
  connect: (provider: ChannelProvider) => `/api/v1/channels/${encodeURIComponent(provider)}/connect`,
  pollConnect: (provider: ChannelProvider, pollToken: string) =>
    `/api/v1/channels/${encodeURIComponent(provider)}/connect/${encodeURIComponent(pollToken)}`,
  disconnect: (provider: ChannelProvider) => `/api/v1/channels/${encodeURIComponent(provider)}/disconnect`,
  reportConnectionEvent: "/api/v1/channels/connection-events"
};

/**
 * Creates the default message-channel client backed by the real local API.
 *
 * @param config Local API runtime config.
 * @returns A client that calls the local channels API.
 */
export function createHttpChannelsClient(config: RuntimeConfig): ChannelsClient {
  let qrCancellation: Promise<void> | undefined;
  return {
    async feishuOffice(action, options) {
      return requestJson({ config, path: `/api/v1/channels/feishu/office/${action}`, schema: OfficeIntegrationStateSchema,
        init: { method: "POST" }, body: options ?? {} });
    },
    async wecomOffice(action, options) {
      return requestJson({ config, path: `/api/v1/channels/wecom/office/${action}`, schema: OfficeIntegrationStateSchema,
        init: { method: "POST" }, body: options ?? {} });
    },
    async dingtalkOffice(action, options) {
      return requestJson({ config, path: `/api/v1/channels/dingtalk/office/${action}`, schema: OfficeIntegrationStateSchema,
        init: { method: "POST" }, body: options ?? {} });
    },
    async listDefinitions() {
      return requestJson({
        config,
        path: channelEndpointPaths.listDefinitions,
        schema: ChannelDefinitionsResponseSchema
      });
    },
    async listConnections() {
      return requestJson({
        config,
        path: channelEndpointPaths.listConnections,
        schema: ChannelConnectionsResponseSchema
      });
    },
    async connect(provider, input) {
      if (provider === "wecom") await qrCancellation;
      return requestJson({
        config,
        path: channelEndpointPaths.connect(provider),
        schema: ConnectChannelResponseSchema,
        init: { method: "POST" },
        body: input
      });
    },
    async pollConnect(provider, pollToken) {
      return requestJson({
        config,
        path: channelEndpointPaths.pollConnect(provider, pollToken),
        schema: PollChannelConnectResponseSchema
      });
    },
    async cancelPendingConnect(provider) {
      const cancellation = (qrCancellation ?? Promise.resolve()).then(async () => {
        await requestJson({ config, path: `/api/v1/channels/${encodeURIComponent(provider)}/cancel`, schema: OkResponseSchema, init: { method: "POST" } });
      });
      qrCancellation = cancellation;
      try { await cancellation; }
      finally { if (qrCancellation === cancellation) qrCancellation = undefined; }
    },
    async disconnect(provider) {
      await requestJson({
        config,
        path: channelEndpointPaths.disconnect(provider),
        schema: OkResponseSchema,
        init: { method: "POST" }
      });
    },
    async reportConnectionEvent(input) {
      const body = ReportIntegrationConnectionEventInputSchema.parse(input);
      await requestJson({
        config,
        path: channelEndpointPaths.reportConnectionEvent,
        schema: OkResponseSchema,
        init: { method: "POST" },
        body
      });
    }
  };
}

/**
 * Creates a placeholder channels client for use before the client is initialized.
 *
 * @param message The initialization error text.
 * @returns A ChannelsClient that only throws an initialization error.
 */
export function createUnavailableChannelsClient(message: string): ChannelsClient {
  const unavailable = () => {
    throw Object.assign(new Error(message), { code: "internal" as const });
  };

  return {
    listDefinitions: async () => unavailable(),
    listConnections: async () => unavailable(),
    connect: async () => unavailable(),
    pollConnect: async () => unavailable(),
    disconnect: async () => unavailable(),
    reportConnectionEvent: async () => unavailable()
  };
}
