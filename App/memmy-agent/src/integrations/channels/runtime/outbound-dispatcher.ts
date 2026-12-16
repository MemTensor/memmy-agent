import crypto from "node:crypto";
import { OutboundMessage, type MessageBus } from "../../../core/runtime-messages/index.js";
import type { BaseChannel } from "./base-channel.js";
import { PendingImReplies } from "./pending-replies.js";

const SEND_RETRY_DELAYS = [1, 2, 4];
const PERSISTENT_REPLY_CHANNELS = new Set(["telegram", "discord", "feishu", "dingtalk", "wecom", "weixin", "imessage"]);

function sleep(seconds: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, seconds * 1000);
    timer.unref?.();
  });
}

type DispatchRuntime = {
  channels: Record<string, BaseChannel>;
  bus: MessageBus;
  config?: { channels?: { sendMaxRetries?: number } };
};

export class OutboundDispatcher {
  private readonly pendingImReplies = new PendingImReplies();
  originReplyFingerprints = new Map<string, string>();

  constructor(private readonly runtime: DispatchRuntime) {}

  async dispatch(message: OutboundMessage): Promise<void> {
    const channel = this.runtime.channels[message.channel];
    if (!channel) throw new Error(`Channel ${message.channel} is not available`);
    if (PERSISTENT_REPLY_CHANNELS.has(message.channel)) await OutboundDispatcher.sendOnce(channel, message);
    else await this.sendWithRetry(channel, message);
  }

  shouldSendProgress(
    channelName: string,
    { toolHint = false }: { toolHint?: boolean } = {},
  ): boolean {
    const channel = this.runtime.channels[channelName];
    if (!channel) return false;
    return toolHint ? channel.sendToolHints : channel.sendProgress;
  }

  static fingerprintContent(content: string): string {
    const normalized = content.split(/\s+/).filter(Boolean).join(" ");
    return normalized ? crypto.createHash("sha1").update(normalized).digest("hex") : "";
  }

  fingerprintContent(content: string): string {
    return OutboundDispatcher.fingerprintContent(content);
  }

  shouldSuppressOutbound(msg: OutboundMessage): boolean {
    if (msg.metadata?.agentProgress) return false;
    const fingerprint = this.fingerprintContent(msg.content);
    if (!fingerprint) return false;
    const origin = msg.metadata?.originMessageId;
    if (typeof origin === "string" && origin) {
      const key = `${msg.channel}\0${msg.chatId}\0${origin}`;
      if (this.originReplyFingerprints.get(key) === fingerprint) return true;
      this.originReplyFingerprints.set(key, fingerprint);
    }
    const messageId = msg.metadata?.message_id;
    if (typeof messageId === "string" && messageId) {
      const key = `${msg.channel}\0${msg.chatId}\0${messageId}`;
      this.originReplyFingerprints.set(key, fingerprint);
    }
    return false;
  }

  coalesceStreamDeltas(firstMsg: OutboundMessage): [OutboundMessage, OutboundMessage[]] {
    const targetKey = `${firstMsg.channel}\0${firstMsg.chatId}`;
    let combined = firstMsg.content;
    const finalMetadata = { ...(firstMsg.metadata ?? {}) };
    const pending: OutboundMessage[] = [];
    while (true) {
      const next = this.runtime.bus.outbound.getNowait();
      if (!next) break;
      const sameTarget = `${next.channel}\0${next.chatId}` === targetKey;
      const sameStream = next.metadata?.streamId === firstMsg.metadata?.streamId
        && next.metadata?.wecomReqId === firstMsg.metadata?.wecomReqId;
      const isDelta = Boolean(next.metadata?.streamDelta);
      const isEnd = Boolean(next.metadata?.streamEnd);
      if (sameTarget && sameStream && isDelta && !finalMetadata.streamEnd) {
        combined += next.content;
        if (isEnd) {
          finalMetadata.streamEnd = true;
          break;
        }
      } else {
        pending.push(next);
        break;
      }
    }
    return [
      new OutboundMessage({
        channel: firstMsg.channel,
        chatId: firstMsg.chatId,
        content: combined,
        metadata: finalMetadata,
      }),
      pending,
    ];
  }

  static async sendOnce(channel: BaseChannel, msg: OutboundMessage): Promise<void> {
    if (msg.metadata?.reasoningEnd) await channel.sendReasoningEnd(msg.chatId, msg.metadata);
    else if (msg.metadata?.reasoningDelta)
      await channel.sendReasoningDelta(msg.chatId, msg.content, msg.metadata);
    else if (msg.metadata?.reasoning) await channel.sendReasoning(msg);
    else if (msg.metadata?.streamDelta || msg.metadata?.streamEnd)
      await channel.sendDelta(msg.chatId, msg.content, msg.metadata);
    else if (!msg.metadata?.streamed) await channel.send(msg);
  }

  async sendWithRetry(channel: BaseChannel, msg: OutboundMessage): Promise<void> {
    if (PERSISTENT_REPLY_CHANNELS.has(msg.channel)) {
      // Attempt each update once. WeCom stores its own delivery receipts.
      try {
        await OutboundDispatcher.sendOnce(channel, msg);
      }
      catch (error) {
        if (error instanceof Error && (error.name === "AbortError" || error.name === "CancelledError")) throw error;
        channel.lastError = error instanceof Error ? error.message : String(error);
        if (msg.channel !== "wecom") {
          try { this.pendingImReplies.remember(channel.deliveryRetryMessage(msg), channel.config); }
          catch (storageError) { channel.lastError += `; pending reply storage failed: ${String(storageError)}`; }
        }
        return;
      }
      if (msg.channel !== "wecom") {
        try { this.pendingImReplies.forget(PendingImReplies.key(msg)); channel.lastError = null; }
        catch (error) { channel.lastError = `Pending reply receipt could not be saved: ${String(error)}`; }
      }
      return;
    }
    const maxAttempts = Math.max(Number(this.runtime.config?.channels?.sendMaxRetries ?? 3), 1);
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        await OutboundDispatcher.sendOnce(channel, msg);
        return;
      } catch (err) {
        if (err instanceof Error && (err.name === "AbortError" || err.name === "CancelledError"))
          throw err;
        if (attempt === maxAttempts - 1) return;
        await sleep(SEND_RETRY_DELAYS[Math.min(attempt, SEND_RETRY_DELAYS.length - 1)]);
      }
    }
  }

  async retryPendingReplies(): Promise<void> {
    if (!Object.values(this.runtime.channels).some(channel => channel.isRunning && PERSISTENT_REPLY_CHANNELS.has(channel.name) && channel.name !== "wecom")) return;
    let entries;
    try { entries = this.pendingImReplies.list(); }
    catch (error) {
      for (const channel of Object.values(this.runtime.channels)) if (PERSISTENT_REPLY_CHANNELS.has(channel.name)) {
        channel.lastError = `Pending reply storage could not be read: ${String(error)}`;
      }
      return;
    }
    for (const entry of entries) {
      const channel = this.runtime.channels[entry.message.channel];
      if (!channel?.isRunning) continue;
      try {
        if (entry.identity !== PendingImReplies.identity(channel.config)) {
          this.pendingImReplies.forget(entry.key);
          continue;
        }
        await OutboundDispatcher.sendOnce(channel, new OutboundMessage(entry.message));
        this.pendingImReplies.forget(entry.key);
        channel.lastError = null;
      } catch (error) {
        channel.lastError = error instanceof Error ? error.message : String(error);
      }
    }
  }

  async dispatchOutbound(): Promise<void> {
    const pending: OutboundMessage[] = [];
    await this.retryPendingReplies();
    while (true) {
      let msg = pending.length ? pending.shift()! : await this.runtime.bus.consumeOutbound();
      await this.retryPendingReplies();
      if (msg.metadata?.reasoningDelta || msg.metadata?.reasoningEnd || msg.metadata?.reasoning) {
        const channel = this.runtime.channels[msg.channel];
        if (channel?.showReasoning) await this.sendWithRetry(channel, msg);
        continue;
      }
      if (msg.metadata?.agentProgress) {
        if (msg.metadata?.toolHint && !this.shouldSendProgress(msg.channel, { toolHint: true }))
          continue;
        if (!msg.metadata?.toolHint && !this.shouldSendProgress(msg.channel)) continue;
      }
      if (msg.metadata?.retryWait && msg.channel !== "websocket") continue;
      if (
        msg.metadata?.runtimeModelUpdated &&
        msg.channel === "websocket" &&
        !this.runtime.channels.websocket
      )
        continue;
      if (msg.metadata?.streamDelta && !msg.metadata?.streamEnd) {
        const [merged, extraPending] = this.coalesceStreamDeltas(msg);
        msg = merged;
        pending.push(...extraPending);
      }
      const channel = this.runtime.channels[msg.channel];
      if (!channel) continue;
      if (!msg.metadata?.streamDelta && !msg.metadata?.streamEnd && !msg.metadata?.streamed) {
        if (this.shouldSuppressOutbound(msg)) continue;
      }
      await this.sendWithRetry(channel, msg);
    }
  }
}
