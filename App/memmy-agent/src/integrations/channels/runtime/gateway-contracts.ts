// MemMate main 20074bb6 uses botSecret; Memmy's public API calls it secret.
export type { ChannelCapability, ChannelConnection, ChannelDefinition, ChannelProvider, ChannelRuntime, ChannelStatus, ConnectChannelResponse } from "@memmy/local-api-contracts";
export type ConnectChannelInput = Omit<import("@memmy/local-api-contracts").ConnectChannelInput, "secret"> & { botSecret?: string };
