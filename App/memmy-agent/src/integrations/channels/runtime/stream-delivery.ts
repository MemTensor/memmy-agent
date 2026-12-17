import { OutboundMessage } from "../../../core/runtime-messages/index.js";
import type { ChannelProvider } from "@memmy/local-api-contracts";
import type { ImOutboundMessage } from "./messages.js";
import { withMessageDelivery } from "../transport/network.js";

export function outboundMessage(message: OutboundMessage): ImOutboundMessage {
  const metadata = message.metadata ?? {};
  return {
    provider: (message.channel === "weixin" ? "wechat" : message.channel) as ChannelProvider,
    chatId: message.chatId,
    text: message.content,
    buttons: message.buttons,
    metadata,
    replyToMessageId: message.replyTo ?? metadata.message_id,
    ...(message.channel === "wecom" && metadata.wecomProactive === true ? { wecomProactive: true } : {}),
    threadKey: metadata.message_thread_id != null ? String(metadata.message_thread_id) : metadata.thread_id,
    media: message.media?.map(url => ({ url })),
  };
}

export interface StreamDelivery {
  send(message: ImOutboundMessage): Promise<void>;
  stream(message: ImOutboundMessage, key: string, finished: boolean): Promise<void>;
  stop(): void;
}

/** Accumulate runtime deltas into the full text expected by the channel connector. */
export class RuntimeStreamDelivery {
  private readonly lifecycle = new AbortController();
  private readonly snapshots = new Map<string, string>();
  constructor(private readonly connector: StreamDelivery, private readonly assertCurrent: () => void,
    private readonly report: (error: unknown) => void) {}

  async send(message: OutboundMessage): Promise<void> {
    await withMessageDelivery({ assertCurrent: this.assertCurrent, signal: this.lifecycle.signal }, () => this.connector.send(outboundMessage(message)));
  }

  async delta(message: OutboundMessage): Promise<void> {
    const key = JSON.stringify([message.chatId, message.metadata?.streamId ?? message.metadata?.message_id ?? "default"]);
    const text = message.metadata?.deliverySnapshot ? message.content : (this.snapshots.get(key) ?? "") + message.content;
    this.snapshots.set(key, text);
    const finished = Boolean(message.metadata?.streamEnd);
    const outbound = { ...outboundMessage(message), text };
    await withMessageDelivery({ assertCurrent: this.assertCurrent, signal: this.lifecycle.signal }, async () => {
      try { await this.connector.stream({ ...outbound, media: undefined }, key, finished); }
      catch (error) {
        this.assertCurrent();
        if (!finished) throw error;
        this.report(new Error(`${outbound.provider} stream update failed; sending final reply`));
        await this.connector.send({ ...outbound, media: undefined });
      }
      if (finished && outbound.media?.length) await this.connector.send({ ...outbound, text: "" });
    });
    if (finished) this.snapshots.delete(key);
  }

  retryMessage(message: OutboundMessage): OutboundMessage {
    const key = JSON.stringify([message.chatId, message.metadata?.streamId ?? message.metadata?.message_id ?? "default"]);
    if (!message.metadata?.streamEnd || !this.snapshots.has(key)) return message;
    return new OutboundMessage({ ...message, text: this.snapshots.get(key)!,
      metadata: { ...message.metadata, deliverySnapshot: true } });
  }

  stop(): void { this.lifecycle.abort(); this.connector.stop(); this.snapshots.clear(); }
}
