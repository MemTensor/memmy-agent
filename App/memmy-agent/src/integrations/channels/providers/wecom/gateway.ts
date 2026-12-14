import type { ChannelConnection, ConnectChannelResponse } from "@memmy/local-api-contracts";
import type { ImInboundMessage, ImOutboundMessage } from "../../runtime/messages.js";
import { guardedMessageFetch, withMessageDelivery, type DeliveryGuard } from "../../transport/message.js";
import { WecomConnector, type WecomConnectorOptions, type WecomInboundHandoff, type WecomReplyReady, type WecomStreamReplies } from "./connector.js";
import { WecomRegistration, type WecomCredentials } from "./registration.js";
import type { WecomReplyStore } from "./reply-store.js";

type GatewayOptions = {
  fetch?: typeof fetch;
  createWebSocket?: WecomConnectorOptions["createWebSocket"];
  bindBot(credentials: WecomCredentials): WecomReplyStore;
  saveCredentials(credentials: WecomCredentials | null): void;
  onInbound(message: ImInboundMessage, handoff: WecomInboundHandoff): Promise<void>;
  onReplyReady(target: WecomReplyReady): void;
  onStatus(connection: ChannelConnection): void;
  onError(error: unknown): void;
};

type Connection = { state: ChannelConnection; botId: string; connector?: WecomConnector };
const connectionId = "channel-wecom-local";
const expired = (): ConnectChannelResponse => ({ status: "expired", connectionId });

/** Owns the WeCom registration and socket lifecycle for one Memmy account. */
export class WecomGateway {
  private readonly fetcher: typeof fetch;
  private readonly registration: WecomRegistration;
  private readonly polls = new Map<string, Promise<ConnectChannelResponse>>();
  private readonly replies = new Map<string, WecomStreamReplies>();
  private readonly inboundReceipts = new Map<string, number>();
  private loginEpoch = 0;
  private current?: Connection;

  constructor(private readonly options: GatewayOptions) {
    this.fetcher = guardedMessageFetch(options.fetch ?? globalThis.fetch.bind(globalThis), !options.fetch);
    this.registration = new WecomRegistration(this.fetcher);
  }

  get connection(): ChannelConnection | undefined {
    const record = this.current;
    if (!record) return undefined;
    const running = record.connector?.running ?? false;
    const status = record.state.status === "connected" && !running ? "restarting" : record.state.status;
    return { ...record.state, running, status };
  }

  async connect(input: Partial<WecomCredentials>, persist = true): Promise<ConnectChannelResponse> {
    this.cancelPendingConnect();
    const epoch = this.loginEpoch;
    if (!input.botId && !input.botSecret) {
      await this.closeConnection();
      if (epoch !== this.loginEpoch) return expired();
      try {
        const { credentials: _credentials, ...pending } = await this.registration.start();
        return epoch === this.loginEpoch ? { ...pending, status: "pendingQr", connectionId } : expired();
      } catch (error) {
        if (epoch !== this.loginEpoch) return expired();
        throw error;
      }
    }
    const botId = input.botId?.trim();
    const botSecret = input.botSecret?.trim();
    if (!botId) throw new Error("wecom botId is required");
    if (!botSecret) throw new Error("wecom botSecret is required");
    await this.closeConnection();
    if (epoch !== this.loginEpoch) return expired();
    const record: Connection = {
      botId,
      state: { id: connectionId, provider: "wecom", runtimeChannel: "wecom", displayName: "WeCom",
        status: "starting", running: false, lastError: null, updatedAt: new Date().toISOString() },
    };
    this.current = record;
    this.options.onStatus({ ...record.state });
    try {
      record.connector = this.createConnector(record, { botId, botSecret });
      await record.connector.start();
      if (epoch !== this.loginEpoch) {
        if (this.current === record) await this.closeConnection();
        return expired();
      }
      if (persist) this.options.saveCredentials({ botId, botSecret });
      this.setStatus(record, record.connector.running ? "connected" : "starting");
      return { status: record.state.status, connectionId };
    } catch (error) {
      await record.connector?.stop().catch(this.options.onError);
      if (epoch !== this.loginEpoch) {
        if (this.current === record) this.current = undefined;
        return expired();
      }
      this.setStatus(record, "error", error instanceof Error ? error.message : String(error));
      this.options.onError(error);
      throw error;
    }
  }

  pollConnect(token: string): Promise<ConnectChannelResponse> {
    const existing = this.polls.get(token);
    if (existing) return existing;
    const polling = this.pollRegistration(token, this.loginEpoch).finally(() => {
      if (this.polls.get(token) === polling) this.polls.delete(token);
    });
    this.polls.set(token, polling);
    return polling;
  }

  private async pollRegistration(token: string, epoch: number): Promise<ConnectChannelResponse> {
    try {
      const result = await this.registration.poll(token);
      if (epoch !== this.loginEpoch) return expired();
      if (!("credentials" in result)) return { ...result, connectionId };
      const { credentials, ...status } = result;
      return credentials ? this.connect(credentials) : { ...status, connectionId };
    } catch (error) {
      if (epoch !== this.loginEpoch) return expired();
      throw error;
    }
  }

  cancelPendingConnect(): void {
    this.loginEpoch++;
    this.registration.cancel();
  }

  async disconnect(): Promise<void> {
    this.cancelPendingConnect();
    const epoch = this.loginEpoch;
    await this.closeConnection();
    if (epoch === this.loginEpoch) this.options.saveCredentials(null);
  }

  async stop(): Promise<void> {
    this.cancelPendingConnect();
    this.replies.clear();
    this.inboundReceipts.clear();
    await this.closeConnection();
  }

  private async closeConnection(): Promise<void> {
    const previous = this.current;
    this.current = undefined;
    await previous?.connector?.stop().catch(this.options.onError);
  }

  private setStatus(record: Connection, status: ChannelConnection["status"], error?: string): void {
    record.state = { ...record.state, status, running: status === "connected", lastError: error ?? null, updatedAt: new Date().toISOString() };
    this.options.onStatus({ ...record.state });
  }

  private createConnector(record: Connection, credentials: WecomCredentials): WecomConnector {
    const replyStore = this.options.bindBot(credentials);
    let replies = this.replies.get(credentials.botId);
    if (!replies) {
      replies = new Map();
      this.replies.set(credentials.botId, replies);
    }
    return new WecomConnector(credentials, async (message, download, handoff) => {
      const current = () => this.current === record && handoff.isCurrent();
      const assertCurrent = () => { if (!current()) throw new Error("IM inbound connector changed"); };
      try {
        assertCurrent();
        if (download) {
          try { message.media = await withMessageDelivery({ assertCurrent }, download); }
          catch {
            assertCurrent();
            this.options.onError(new Error("wecom attachment download failed"));
            message.text = [message.text, "[Attachment could not be read. Send the attachment again.]"].filter(Boolean).join("\n");
          }
        }
        assertCurrent();
        message.conversationId ||= message.chatId;
        await this.options.onInbound(message, handoff);
      } catch (error) {
        if (current()) this.options.onError(error);
      }
    }, this.fetcher, {
      createWebSocket: this.options.createWebSocket,
      replyStore,
      onStreamError: error => { if (this.current === record) this.options.onError(error); },
      onReplyReady: target => { if (this.current === record) this.options.onReplyReady(target); },
      onStatus: (status, error) => {
        if (this.current !== record || (record.state.status === "starting" && status === "connected")) return;
        this.setStatus(record, status, error);
      },
    }, replies, this.inboundReceipts);
  }

  async send(message: ImOutboundMessage, guard: DeliveryGuard): Promise<void> {
    const record = this.current;
    if (message.provider !== "wecom" || !record?.state.running || !record.connector) throw new Error(`${message.provider} is not connected`);
    if (message.wecomProactive && typeof message.metadata?.botId === "string" && message.metadata.botId !== record.botId) {
      throw new Error("WeCom push belongs to a different bot.");
    }
    const connector = record.connector;
    await withMessageDelivery({ ...guard, assertCurrent: () => {
      guard.assertCurrent();
      if (this.current !== record || !record.state.running || !connector.running) throw new Error("Message connector changed");
    } }, () => connector.send(message));
  }

  async sendStream(message: ImOutboundMessage, key: string, finished: boolean, guard: DeliveryGuard): Promise<void> {
    const record = this.current;
    if (message.provider !== "wecom" || !record?.state.running || !record.connector) throw new Error("IM streaming connector is not available");
    if (typeof message.metadata?.botId === "string" && message.metadata.botId !== record.botId) {
      throw new Error("WeCom reply belongs to a different bot.");
    }
    const connector = record.connector;
    await withMessageDelivery({ ...guard, assertCurrent: () => {
      guard.assertCurrent();
      if (this.current !== record || !connector.running) throw new Error("IM streaming connector changed");
    } }, () => connector.stream(message, key, finished));
  }
}
