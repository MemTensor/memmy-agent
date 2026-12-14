import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { OutboundMessage, MessageBus } from "../../../../core/runtime-messages/index.js";
import { getMediaDir } from "../../../../config/paths.js";
import { BaseChannel } from "../../runtime/base-channel.js";
import { DingTalkConnector, type ImInboundMessage } from "./connector.js";
import {
  checkMessageDelivery,
  guardedMessageFetch,
  withMessageDelivery,
} from "../../transport/message.js";
import type { InboundMedia } from "../../transport/inbound-media.js";

/** DingTalk permission-error keywords for both API shapes: code/message and errcode/errmsg. */
const DINGTALK_PERMISSION_PATTERN =
  /forbidden|access[\s._-]*denied|no[\s._-]*permission|not[\s._-]*(granted|authorized)|unauthorized|permission[\s._-]*denied|scope|无权限|没有权限|权限不足|未授权|尚未开通/i;

/**
 * If the error is a DingTalk application-permission failure, return a Chinese
 * user-action hint that can be displayed directly; otherwise return null.
 *
 * Common DingTalk pitfall: after enabling capabilities such as enterprise robot
 * message sending in the developer console, a new version must be published from
 * Version Management and Release before the permissions take effect. Enabling
 * without publishing still reports permission errors, so the hint explicitly
 * reminds users about this step and keeps the original error details.
 */
export function dingtalkPermissionHint(error: any): string | null {
  const data = error?.response?.data ?? error ?? {};
  const code = data.code ?? data.errcode ?? error?.code;
  const msg = String(data.message ?? data.errmsg ?? data.msg ?? error?.message ?? "");
  const denied =
    DINGTALK_PERMISSION_PATTERN.test(String(code ?? "")) || DINGTALK_PERMISSION_PATTERN.test(msg);
  if (!denied) return null;
  return (
    "钉钉机器人权限不足：请在钉钉开发者后台为该应用开通「企业内机器人发消息权限」等所需权限，" +
    "并在【版本管理与发布】发布新版本后生效。原始提示：" +
    (msg || String(code ?? "") || "无")
  );
}

export class DingtalkConfig {
  enabled = false;
  clientId = "";
  clientSecret = "";
  allowFrom: string[] = [];
  constructor(init: Partial<DingtalkConfig> = {}) {
    Object.assign(this, init);
  }
}

/** Memmy bus/lifecycle adapter; the DingTalk protocol is copied from MemMate. */
export class DingtalkChannel extends BaseChannel {
  override name = "dingtalk";
  override displayName = "DingTalk";
  declare config: DingtalkConfig;
  private connector?: DingTalkConnector;
  private lifecycle = new AbortController();
  private seen = new Set<string>();

  static override defaultConfig(): Record<string, any> {
    return new DingtalkConfig();
  }
  constructor(config: Partial<DingtalkConfig> = {}, bus?: MessageBus) {
    super("dingtalk", new DingtalkConfig(config), bus);
  }
  override async start(): Promise<void> {
    if (!this.config.clientId || !this.config.clientSecret)
      throw new Error("DingTalk credentials are required");
    this.lifecycle = new AbortController();
    this.seen.clear();
    const lifecycle = this.lifecycle;
    const connector = new DingTalkConnector(
      this.config,
      (message, download) =>
        withMessageDelivery(
          { signal: lifecycle.signal, assertCurrent: () => lifecycle.signal.throwIfAborted() },
          () => this.receive(message, download),
        ),
      guardedMessageFetch(fetch, true),
    );
    this.connector = connector;
    try {
      await connector.start();
      lifecycle.signal.throwIfAborted();
      this.running = connector.running;
    } catch (error) {
      await connector.stop();
      if (this.connector === connector) this.connector = undefined;
      throw error;
    }
  }
  override async stop(): Promise<void> {
    this.running = false;
    this.lifecycle.abort();
    const connector = this.connector;
    this.connector = undefined;
    await connector?.stop();
  }
  override permissionErrorHint(error: unknown): string | null {
    return dingtalkPermissionHint(error);
  }
  override async send(message: OutboundMessage): Promise<void> {
    const connector = this.connector;
    if (!connector) throw new Error("DingTalk is not connected");
    await withMessageDelivery(
      {
        signal: this.lifecycle.signal,
        assertCurrent: () => {
          if (this.connector !== connector) throw new Error("DingTalk connection changed");
        },
      },
      () =>
        connector.send({
          provider: "dingtalk",
          chatId: message.chatId,
          text: message.content,
          metadata: message.metadata,
          media: message.media.map((url) => ({ url })),
        }),
    );
  }
  private async receive(
    message: ImInboundMessage,
    download?: () => Promise<InboundMedia[]>,
  ): Promise<void> {
    // Apply Memmy's sender policy before fetching attachments or exposing them to the agent.
    if (!this.isAllowed(message.senderId ?? "")) return;
    const messageKey = message.messageId ? `${message.chatId}:${message.messageId}` : undefined;
    if (messageKey && this.seen.has(messageKey)) return;
    if (messageKey) {
      this.seen.add(messageKey);
      while (this.seen.size > 1000) this.seen.delete(this.seen.values().next().value!);
    }
    const media: string[] = [];
    try {
      for (const item of (await download?.()) ?? []) {
        const filename = path.basename(item.name ?? "attachment").replace(/[\\/\0\r\n]/g, "_");
        const dest = path.join(getMediaDir("dingtalk"), `${randomUUID()}-${filename}`);
        await fs.writeFile(dest, Buffer.from(item.url.slice(item.url.indexOf(",") + 1), "base64"), {
          mode: 0o600,
        });
        media.push(dest);
      }
    } catch {
      checkMessageDelivery();
      message.text = [message.text, "[Attachment could not be read. Send the attachment again.]"]
        .filter(Boolean)
        .join("\n");
    }
    checkMessageDelivery();
    await this.handleMessage({
      senderId: message.senderId,
      chatId: message.chatId,
      content: message.text,
      media,
      metadata: {
        ...message.metadata,
        senderName: message.senderName,
        message_id: message.messageId,
        threadKey: message.threadKey,
        platform: "dingtalk",
      },
      isDm: !message.chatId.startsWith("group:"),
    });
  }
}
