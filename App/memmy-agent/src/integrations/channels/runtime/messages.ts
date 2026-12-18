import type { ChannelProvider, ChannelRuntime } from "@memmy/local-api-contracts";

export interface ImAttachment {
  url: string;
  type?: string;
  name?: string;
}

export interface ImInboundMessage {
  provider: ChannelProvider;
  runtimeChannel: ChannelRuntime;
  chatId: string;
  conversationId?: string;
  senderId?: string;
  senderName?: string;
  text: string;
  messageId?: string;
  threadKey?: string;
  timestamp: string;
  metadata?: Record<string, unknown>;
  media?: ImAttachment[];
  raw?: unknown;
}

/** Connector route kept out of the agent transcript, including IM reply credentials. */
export type ImInboundRoute = Pick<ImInboundMessage, "chatId" | "conversationId" | "threadKey" | "metadata">;

export interface ImOutboundMessage {
  provider: ChannelProvider;
  chatId: string;
  conversationId?: string;
  text: string;
  buttons?: string[][];
  replyToMessageId?: string;
  threadKey?: string;
  metadata?: Record<string, unknown>;
  media?: ImAttachment[];
  wecomProactive?: boolean;
}
