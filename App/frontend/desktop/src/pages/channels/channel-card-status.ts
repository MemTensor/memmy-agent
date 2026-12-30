// Adapted from ClawForce-Desktop 20074bb6, im-connections-page.tsx.
import type { ChannelConnection, ChannelDefinition } from "@memmy/local-api-contracts";
import type { IntegrationConnection } from "../../integrations/connection-state.js";
import type { ChannelsClient } from "./api/channels-client.js";

type ChannelCardStatus = "connected" | "connecting" | "expired" | "error" | "disconnected" | "unsupported";

export const IM_CHANNEL_CARD_TEXT = {
  connected: { label: "cardConnected", action: "manageConnection", description: "cardStateManage" },
  pending: { label: "cardConnecting", action: "viewProgress", description: "cardStateConnecting" },
  expired: { label: "cardExpired", action: "reconnect", description: "cardStateExpired" },
  error: { label: "cardError", action: "retry", description: "cardStateError" },
  disconnected: { label: "cardNotConnected", action: "startConnection", description: "cardStateConnect" }
} as const;

export function channelCardStatus(
  definition: Pick<ChannelDefinition, "enabled">,
  connection: ChannelConnection | undefined
): ChannelCardStatus {
  if (!definition.enabled) return "unsupported";
  if (!connection || connection.status === "pendingQr" || connection.status === "disabled") return "disconnected";
  if (connection.status === "connected") return "connected";
  if (connection.status === "starting" || connection.status === "restarting") return "connecting";
  if (connection.status === "expired") return "expired";
  if (connection.status === "unsupported") return "unsupported";
  return "error";
}

export async function listChannelConnections(client: ChannelsClient): Promise<IntegrationConnection[]> {
  try {
    const response = await client.listConnections();
    return response.connections.flatMap((connection) => {
      const wecomStatus = connection.provider === "wecom" ? channelCardStatus({ enabled: true }, connection) : null;
      const status = wecomStatus
        ? wecomStatus === "connecting" ? "pending" : wecomStatus === "disconnected" || wecomStatus === "unsupported" ? null : wecomStatus
        : mapChannelStatus(connection.status);

      return status
        ? [
            {
              id: connection.id,
              toolkit: connection.provider,
              status,
              surface: "channel",
              lastError: connection.lastError ?? null
            }
          ]
        : [];
    });
  } catch (error) {
    console.warn("[tools] channel connection state unavailable:", error);
    return [];
  }
}

function mapChannelStatus(status: string): string | null {
  switch (status) {
    case "connected":
      return "connected";
    case "pendingQr":
    case "starting":
    case "restarting":
      return "pending";
    case "expired":
      return "expired";
    case "error":
      return "error";
    default:
      return null;
  }
}
