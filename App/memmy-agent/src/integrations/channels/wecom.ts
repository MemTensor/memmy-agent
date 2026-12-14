import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { OutboundMessage, type MessageBus } from "../../core/runtime-messages/index.js";
import { getDataDir, getMediaDir } from "../../config/paths.js";
import { BaseChannel } from "./base.js";
import { WecomReplyWriteError, type WecomConnectorOptions, type WecomInboundHandoff } from "./memmate-delivery/wecom-connector.js";
import { outboundMessage } from "./memmate-delivery/runtime-adapter.js";
import { WecomDeliveryStore } from "./memmate-delivery/wecom-delivery-store.js";
import { ImGateway, type ImInboundMessage, type ImOutboundMessage } from "./memmate-delivery/im-gateway.js";
import { mutateRuntimeConfigSync } from "@memmy/migrations";
import { getConfigPath, loadConfig } from "../../config/loader.js";
import { readChannelSection } from "../../config/schema.js";
import type { ChannelConnection, ConnectChannelInput } from "@memmy/local-api-contracts";

export const WECOM_AVAILABLE = true;
const WECOM_REPLY_WRITE_RETRY_DELAYS = [250, 1000, 3000];

export class WecomConfig {
  enabled = false;
  streaming = true;
  botId = "";
  secret = "";
  allowFrom: string[] = [];
  welcomeMessage = "";
  constructor(init: Partial<WecomConfig> = {}) { Object.assign(this, init); }
}

/** MemMate owns connection lifecycle; Memmy adapts config storage and agent messages. */
export class WecomChannel extends BaseChannel {
  override name = "wecom";
  override displayName = "WeCom";
  declare config: WecomConfig;
  private readonly gateway: ImGateway;
  connection?: ChannelConnection;
  private readonly owner: string;
  private store?: WecomDeliveryStore;
  private generation = 0;
  private readonly snapshots = new Map<string, string>();
  private readonly pending = new Map<string, ImOutboundMessage>();
  private readonly sending = new Map<string, Promise<void>>();
  private readonly retries = new Map<string, { attempts: number; timer?: NodeJS.Timeout }>();
  static override defaultConfig(): Record<string, any> { return new WecomConfig(); }
  constructor(config: Partial<WecomConfig> = {}, bus?: MessageBus,
    private readonly options: { createWebSocket?: WecomConnectorOptions["createWebSocket"]; dataDir?: string; fetch?: typeof fetch } = {}) {
    super("wecom", new WecomConfig(config), bus);
    this.owner = String(loadConfig().app.userId || "local-user");
    this.gateway = new ImGateway({
      createWecomWebSocket: options.createWebSocket, fetchFn: options.fetch,
      stateDirectory: options.dataDir ?? getDataDir(),
      loadConfig: () => {
        this.assertOwner();
        const section = readChannelSection(loadConfig().channels, "wecom");
        return section?.enabled ? { wecom: { botId: section.botId, botSecret: section.secret } } : {};
      },
      saveConfig: configs => {
        this.assertOwner();
        const credentials = configs.wecom;
        mutateRuntimeConfigSync(getConfigPath(), current => {
          const sections = (current.channels ??= {}) as Record<string, any>;
          if (credentials) sections.wecom = { ...sections.wecom, enabled: true, botId: credentials.botId, secret: credentials.botSecret, allowFrom: sections.wecom?.allowFrom ?? ["*"] };
          else delete sections.wecom;
        });
        this.config = credentials
          ? new WecomConfig({ ...this.config, enabled: true, botId: credentials.botId, secret: credentials.botSecret, allowFrom: this.config.allowFrom.length ? this.config.allowFrom : ["*"] })
          : new WecomConfig();
      },
      onWecomConfig: credentials => {
        this.assertOwner();
        if (this.config.botId !== credentials.botId || !this.store) {
          this.pending.clear();
          this.store = new WecomDeliveryStore(options.dataDir ?? getDataDir(), credentials.botId!);
          for (const { key, message } of this.store.listPending()) this.pending.set(key, message);
        }
        Object.assign(this.config, { botId: credentials.botId, secret: credentials.botSecret });
      },
      wecomReplyStore: {
        loadWecomReply: key => this.store?.loadWecomReply(key),
        saveWecomReply: (key, reply) => {
          this.assertOwner();
          if (!this.store) throw Error("WeCom reply storage is unavailable.");
          this.store.saveWecomReply(key, reply);
        },
      },
      onStatus: connection => {
        this.connection = connection;
        this.running = connection.running;
        this.lastError = connection.lastError ?? null;
        if (this.running) this.resume();
      },
      onError: error => this.report(error),
      admitWecomInbound: (message, handoff) => this.receive(message, handoff),
    });
    this.gateway.subscribeWecomReplyReady((_botId, target) => this.resume(
      "turnKey" in target ? target.turnKey : undefined, "requestId" in target ? target.requestId : undefined));
  }
  private assertOwner(): void {
    if (String(loadConfig().app.userId || "local-user") !== this.owner) throw Error("WeCom account changed. Reconnect with the current account.");
  }
  listConnections() { return this.gateway.listConnections(); }
  private async syncConnection(): Promise<void> {
    this.connection = (await this.gateway.listConnections()).connections.find(connection => connection.provider === "wecom");
    this.running = this.connection?.running ?? false;
    this.lastError = this.connection?.lastError ?? null;
  }
  async connect(input: ConnectChannelInput = {}) {
    this.assertOwner();
    try { return await this.gateway.connect("wecom", { botId: input.botId, botSecret: input.secret }); }
    finally { await this.syncConnection(); }
  }
  async pollConnect(token: string) {
    this.assertOwner();
    try { return await this.gateway.pollConnect("wecom", token); }
    finally { await this.syncConnection(); }
  }
  async cancelPendingConnect(): Promise<void> {
    await this.gateway.cancelPendingConnect("wecom");
    await this.syncConnection();
  }
  async disconnect(): Promise<void> {
    this.assertOwner();
    await this.gateway.disconnect("wecom");
    await this.syncConnection();
  }
  override async start(): Promise<void> {
    this.assertOwner();
    if (!this.config.botId || !this.config.secret) throw Error("WeCom requires Bot ID and Secret.");
    try { await this.gateway.connect("wecom", { botId: this.config.botId, botSecret: this.config.secret }, false); }
    finally { await this.syncConnection(); }
  }
  override async stop(): Promise<void> {
    ++this.generation; this.running = false; this.connection = undefined;
    for (const retry of this.retries.values()) if (retry.timer) clearTimeout(retry.timer);
    this.retries.clear(); this.snapshots.clear(); this.pending.clear(); this.sending.clear();
    await this.gateway.stop();
  }
  private report(error: unknown): void { this.lastError = error instanceof Error ? error.message : String(error); }
  private key(message: OutboundMessage): string {
    return JSON.stringify([message.chatId, message.metadata?.streamId ?? message.metadata?.turnId ?? message.metadata?.wecomReqId ?? message.metadata?.message_id ?? randomUUID()]);
  }
  override async send(message: OutboundMessage): Promise<void> {
    const outbound = outboundMessage(message);
    if (message.metadata?.agentProgress || !(message.metadata?.wecomReqId || message.metadata?.message_id || message.metadata?.turnId)) {
      await this.gateway.send(outbound, { assertCurrent: () => this.assertOwner() });
      return;
    }
    await this.deliver(this.key(message), outbound);
  }
  override async sendDelta(chatId: string, delta: string, metadata: Record<string, any> = {}): Promise<void> {
    const message = new OutboundMessage({ channel: this.name, chatId, content: delta, metadata });
    const key = this.key(message);
    const text = (this.snapshots.get(key) ?? "") + delta;
    this.snapshots.set(key, text);
    const outbound = { ...outboundMessage(message), text };
    if (metadata.streamEnd) {
      await this.deliver(key, outbound);
      this.snapshots.delete(key);
    } else {
      await this.gateway.sendStream(outbound, key, false, { assertCurrent: () => this.assertOwner() });
    }
  }
  private deliver(key: string, message: ImOutboundMessage): Promise<void> {
    const inFlight = this.sending.get(key);
    if (inFlight) return inFlight;
    this.pending.set(key, message);
    const generation = this.generation;
    const run = async () => {
      try {
        const store = this.store;
        if (!store) throw Error("WeCom is not connected.");
        try { store.savePending(key, message); } catch (error) { throw new WecomReplyWriteError(error); }
        await this.gateway.sendStream(message, key, true, { assertCurrent: () => {
          this.assertOwner();
          if (generation !== this.generation) throw Error("Message connector changed");
        } });
        store.removePending(key);
        this.pending.delete(key);
        this.lastError = null;
        const retry = this.retries.get(key);
        if (retry?.timer) clearTimeout(retry.timer);
        this.retries.delete(key);
      } catch (error) {
        if (generation === this.generation) {
          this.report(error);
          if (error instanceof WecomReplyWriteError) this.retryWrite(key, generation);
        }
        throw error;
      }
    };
    const promise = run().finally(() => { if (this.sending.get(key) === promise) this.sending.delete(key); });
    this.sending.set(key, promise);
    return promise;
  }
  private retryWrite(key: string, generation: number): void {
    const retry = this.retries.get(key) ?? { attempts: 0 };
    const delay = WECOM_REPLY_WRITE_RETRY_DELAYS[retry.attempts];
    if (retry.timer || delay === undefined) return;
    retry.attempts += 1;
    retry.timer = setTimeout(() => {
      retry.timer = undefined;
      if (generation === this.generation) this.resume(key);
    }, delay);
    retry.timer.unref?.();
    this.retries.set(key, retry);
  }
  private resume(key?: string, requestId?: string): void {
    for (const [pendingKey, message] of this.pending) {
      if (key && pendingKey !== key) continue;
      if (requestId && message.metadata?.wecomReqId !== requestId) continue;
      void this.deliver(pendingKey, message).catch(() => {});
    }
  }
  private async receive(message: ImInboundMessage, handoff: WecomInboundHandoff): Promise<void> {
    if (!handoff.isCurrent() || !this.isAllowed(message.senderId ?? "")) return;
    const generation = this.generation;
    const media: string[] = [];
    for (const item of message.media ?? []) {
      this.assertOwner();
      if (generation !== this.generation || !handoff.isCurrent()) return;
      const filename = path.basename(item.name ?? "attachment").replace(/[\\/\0\r\n]/g, "_");
      const target = path.join(getMediaDir(this.name), `${randomUUID()}-${filename}`);
      await writeFile(target, Buffer.from(item.url.slice(item.url.indexOf(",") + 1), "base64"), { mode: 0o600 });
      media.push(target);
    }
    if (generation !== this.generation || !handoff.isCurrent()) return;
    this.assertOwner();
    await this.handleMessage({ senderId: message.senderId, chatId: message.chatId, content: message.text, media,
      metadata: { ...message.metadata, message_id: message.messageId }, isDm: message.metadata?.chatType !== "group" });
    handoff.commit();
  }
}
