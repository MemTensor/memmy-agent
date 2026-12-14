// Source: MemMate main 20074bb6, App/shell/desktop/src/main/im-gateway.ts.
import { markdownToTelegramHtml, FeishuMessageFormat } from "../transport/message-format.js";
import { ImTextStreams } from "./text-stream.js";
import { telegramMedia, feishuContent, weixinContent, downloadWeixinMedia, responseMedia, remoteInboundMedia, type InboundMedia } from "../transport/inbound-media.js";
import { guardedMessageFetch, withMessageDelivery, checkMessageDelivery, sendTelegramMessage, sendDiscordMessage, sendFeishuMessage, sendDingTalkMessage, sendDingTalkSessionReply, sendWeixinMedia, authorizeMessageNetwork, type DeliveryGuard } from '../transport/message.js';
import { FeishuRegistration } from "../providers/feishu/gateway-registration.js";
import { ImBotNames } from "../providers/feishu/bot-names.js";
import { WecomRegistration } from "../providers/wecom/registration.js";
import { DingtalkRegistration } from "../providers/dingtalk/registration.js";
import { WecomConnector, type WecomConnectorOptions, type WecomInboundHandoff, type WecomReplyReady, type WecomSendHooks, type WecomStreamReplies } from "../providers/wecom/connector.js";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import type { RawData } from "ws";
import QRCode from "qrcode";
import type {
  ChannelCapability, ChannelConnection, ChannelDefinition, ChannelProvider,
  ChannelRuntime, ChannelStatus, ConnectChannelInput, ConnectChannelResponse,
} from "./gateway-contracts.js";

const dynamicImport = (specifier: string): Promise<any> => import(specifier);

export interface ImInboundMessage {
  provider: ChannelProvider; runtimeChannel: ChannelRuntime; chatId: string; conversationId?: string;
  senderId?: string; senderName?: string; text: string; messageId?: string;
  threadKey?: string; timestamp: string; metadata?: Record<string, unknown>;
  media?: Array<{ url: string; type?: string; name?: string }>; raw?: unknown;
}
export interface ImOutboundMessage {
  buttons?: string[][];
  provider: ChannelProvider; chatId: string; conversationId?: string; text: string;
  replyToMessageId?: string; threadKey?: string; metadata?: Record<string, unknown>;
  media?: Array<{ url: string; type?: string; name?: string }>;
  wecomProactive?: boolean;
}
export interface ImGatewayOptions {
  /** Memmy boundary: bind the existing per-bot receipt store before transport creation. */
  onWecomConfig?: (config: ConnectChannelInput) => void;
  /** Memmy admits inbound messages asynchronously; acknowledge only after its bus accepts them. */
  admitWecomInbound?: (message: ImInboundMessage, handoff: WecomInboundHandoff) => Promise<void>;
  /** Explicitly provisioned product source; otherwise discover MEMMATE with compatibility fallback. */
  dingtalkRegistrationSource?: string;
  onInbound?: (message: ImInboundMessage) => void | Promise<void>;
  onStatus?: (connection: ChannelConnection) => void;
  onError?: (error: Error, provider?: ChannelProvider) => void;
  platform?: NodeJS.Platform;
  stateDirectory?: string | (() => string);
  loadConfig?: () => Promise<Partial<Record<ChannelProvider, ConnectChannelInput>>> | Partial<Record<ChannelProvider, ConnectChannelInput>>;
  saveConfig?: (configs: Partial<Record<ChannelProvider, ConnectChannelInput>>) => Promise<void> | void;
  /** Test/embedding alias for fetch. */
  fetchFn?: typeof globalThis.fetch;
  fetch?: typeof globalThis.fetch;
  logger?: Pick<Console, "error" | "warn">;
  registerFeishuApp?: typeof import("@larksuiteoapi/node-sdk").registerApp;
  createWecomWebSocket?: WecomConnectorOptions["createWebSocket"];
  wecomReplyStore?: WecomConnectorOptions["replyStore"];
}

type Config = ConnectChannelInput & { inlineKeyboards?: boolean; token?: string; domain?: string; baseUrl?: string; boundUserId?: string };
type Inbound = (message: ImInboundMessage, resolveMedia?: () => Promise<InboundMedia[]>) => Promise<void>;
type InboundListener = (message: ImInboundMessage) => boolean | void | Promise<void>;
interface Connector {
  start(): Promise<void>; stop(): Promise<void>; send(message: ImOutboundMessage, wecomHooks?: WecomSendHooks): Promise<void>;
  readonly running: boolean;
  stream?(message: ImOutboundMessage, key: string, finished: boolean): Promise<void>;
}
type RecordEntry = ChannelConnection & { config: Config; connector?: Connector };

const imessageEnabled = process.platform === "darwin";
const definitions: ChannelDefinition[] = [
  { id: "feishu", runtimeChannel: "feishu", name: "Feishu", authKind: "qrCode", enabled: true, capabilities: ["receiveText", "sendText", "receiveMedia", "sendMedia", "streaming"] as ChannelCapability[], fields: [{ key: "appId", label: "App ID", kind: "text", required: true }, { key: "appSecret", label: "App Secret", kind: "secret", required: true }] },
  { id: "dingtalk", runtimeChannel: "dingtalk", name: "DingTalk", authKind: "qrCode", enabled: true, capabilities: ["receiveText", "sendText", "receiveMedia", "sendMedia"] as ChannelCapability[], fields: [{ key: "clientId", label: "Client ID", kind: "text", required: true }, { key: "clientSecret", label: "Client Secret", kind: "secret", required: true }] },
  { id: "wecom", runtimeChannel: "wecom", name: "WeCom", authKind: "qrCode", enabled: true, capabilities: ["receiveText", "sendText", "receiveMedia", "sendMedia", "streaming"], fields: [{ key: "botId", label: "Bot ID", kind: "text", required: true }, { key: "botSecret", label: "Secret", kind: "secret", required: true }] },
  { id: "wechat", runtimeChannel: "weixin", name: "WeChat", authKind: "qrCode", enabled: true, capabilities: ["receiveText", "sendText", "receiveMedia", "sendMedia"] as ChannelCapability[], fields: [] },
  { id: "telegram", runtimeChannel: "telegram", name: "Telegram", authKind: "form", enabled: true, capabilities: ["receiveText", "sendText", "receiveMedia", "sendMedia", "streaming"] as ChannelCapability[], fields: [{ key: "token", label: "Bot Token", kind: "secret", required: true }] },
  { id: "discord", runtimeChannel: "discord", name: "Discord", authKind: "form", enabled: true, capabilities: ["receiveText", "sendText", "receiveMedia", "sendMedia", "streaming"] as ChannelCapability[], fields: [{ key: "token", label: "Bot Token", kind: "secret", required: true }] },
  { id: "imessage", runtimeChannel: "imessage", name: "iMessage", authKind: "local", enabled: imessageEnabled, capabilities: ["receiveText", "sendText"] as ChannelCapability[], fields: [] },
];
const runtimeMap: Record<ChannelProvider, ChannelRuntime> = { wechat: "weixin", feishu: "feishu", dingtalk: "dingtalk", telegram: "telegram", discord: "discord", imessage: "imessage", wecom: "wecom" };
const wxBase = "https://ilinkai.weixin.qq.com";
/** iLink application id used by the WeChat bot bridge (matches memmy-agent's WEIXIN_DEFAULT_APP_ID). */
const WECHAT_MEMMATE_APP_ID = "bot";
/** A WeChat context token older than this is refreshed before sending (memmy-agent CONTEXT_TOKEN_MAX_AGE_S). */
const WECHAT_CONTEXT_TOKEN_MAX_AGE_MS = 60 * 1000;
/** WeChat iLink QR codes last about five minutes. The desktop refreshes while the dialog stays open. */
export const WECHAT_QR_TTL_MS = 5 * 60 * 1000;
/** A connection acknowledgement, never an Agent/LLM task. */
export const IM_CONNECTION_HELLO = "Hi";

/** Main-process IM transports and provider-neutral callbacks for agent routing. */
export class ImGateway {
  private readonly records = new Map<ChannelProvider, RecordEntry>();
  private readonly providerGenerations = new Map<ChannelProvider, number>();
  private readonly login = new Map<string, { provider: ChannelProvider; epoch: number; expiresAt: number; config: Config; qrcodeId: string; pollBaseUrl: string; qrCodeDataUrl?: string }>();
  private readonly loginEpoch = new Map<ChannelProvider, number>();
  private readonly inboundListeners = new Set<InboundListener>();
  private readonly statusListeners = new Set<(connection: ChannelConnection) => void>();
  private readonly wecomReplyReadyListeners = new Set<(botId: string, target: WecomReplyReady) => void>();
  private readonly fetchImpl: typeof globalThis.fetch;
  private generation = 0;
  private readonly feishuRegistration: FeishuRegistration;
  private readonly botNames = new ImBotNames();
  private readonly feishuConnecting = new Map<string, Promise<ConnectChannelResponse>>();
  private readonly botRegistrations: { wecom: WecomRegistration; dingtalk: DingtalkRegistration };
  private readonly botConnecting = new Map<string, Promise<ConnectChannelResponse>>();
  private readonly wecomStreams = new Map<string, WecomStreamReplies>();
  private readonly wecomInboundReceipts = new Map<string, number>();
  constructor(private readonly options: ImGatewayOptions = {}) {
    this.feishuRegistration = new FeishuRegistration(options.registerFeishuApp);
    this.fetchImpl = guardedMessageFetch(options.fetchFn ?? options.fetch ?? globalThis.fetch.bind(globalThis), !options.fetchFn && !options.fetch);
    this.botRegistrations = { wecom: new WecomRegistration(this.fetchImpl), dingtalk: new DingtalkRegistration(this.fetchImpl, options.dingtalkRegistrationSource) };
  }

  async listDefinitions() { return { channels: definitions.map((d) => ({ ...d, fields: [...d.fields], capabilities: [...d.capabilities] })) }; }
  async listConnections() { return { connections: [...this.records.values()].map(({ config: _c, connector, ...c }) => ({ ...c, running: Boolean(connector?.running), status: c.status === "connected" && !connector?.running ? "restarting" as const : c.status })) }; }
  subscribeInbound(listener: InboundListener) { this.inboundListeners.add(listener); return () => this.inboundListeners.delete(listener); }
  subscribe(listener: (connection: ChannelConnection) => void) { this.statusListeners.add(listener); return () => this.statusListeners.delete(listener); }
  subscribeWecomReplyReady(listener: (botId: string, target: WecomReplyReady) => void) {
    this.wecomReplyReadyListeners.add(listener);
    return () => this.wecomReplyReadyListeners.delete(listener);
  }

  /** Main-process office adapters only. Credentials must never be returned through IPC. */
  async getConfigForOffice(provider: ChannelProvider): Promise<ConnectChannelInput | null> {
    const generation = this.generation;
    const providerGeneration = this.providerGenerations.get(provider);
    const current = this.records.get(provider)?.config ?? (await this.options.loadConfig?.())?.[provider];
    if (generation !== this.generation || providerGeneration !== this.providerGenerations.get(provider)) return null;
    return current ? { ...current } : null;
  }

  async restore(): Promise<void> {
    if (!this.options.loadConfig) return;
    const configs = await this.options.loadConfig();
    for (const provider of Object.keys(runtimeMap) as ChannelProvider[]) {
      const config = configs[provider];
      if (config) await this.connect(provider, config, false, storedBoundUser(provider, config)).catch((e) => this.report(e, provider));
    }
  }

  async connect(provider: ChannelProvider, input: ConnectChannelInput = {}, persist = true, registeredUserId?: string): Promise<ConnectChannelResponse> {
    const feishuEpoch = ["feishu", "wecom", "dingtalk"].includes(provider) ? this.invalidateLogin(provider) : undefined;
    if (provider === "feishu" && !input.appId && !input.appSecret) {
      await this.stopRecord(provider);
      if (this.loginEpoch.get(provider) !== feishuEpoch) return { status: "expired", connectionId: `channel-${provider}-local` };
      const directory = typeof this.options.stateDirectory === "function" ? this.options.stateDirectory() : this.options.stateDirectory;
      let naming: ReturnType<ImBotNames["prepare"]> | undefined;
      try { naming = this.botNames.prepare(directory); }
      catch { this.report(new Error("The saved Feishu bot name is unavailable. The default name will be used."), provider); }
      const pending = await this.feishuRegistration.start(naming?.name ?? "MemMate Bot", appId => {
        try { naming?.confirm(appId); }
        catch { this.report(new Error("The Feishu bot name could not be saved. Connection will continue."), provider); }
      });
      if (this.loginEpoch.get(provider) !== feishuEpoch) return { status: "expired", connectionId: `channel-${provider}-local` };
      const { credentials: _secret, ...safe } = pending;
      // Even if the SDK completed immediately, the next poll owns connector activation.
      return { ...safe, status: "pendingQr", connectionId: "channel-feishu-local" };
    }
    if ((provider === "wecom" && !input.botId && !input.botSecret) || (provider === "dingtalk" && !input.clientId && !input.clientSecret)) {
      await this.stopRecord(provider);
      if (this.loginEpoch.get(provider) !== feishuEpoch) return { status: "expired", connectionId: `channel-${provider}-local` };
      const { credentials: _secret, ...pending } = await this.botRegistrations[provider as "wecom" | "dingtalk"].start();
      if (this.loginEpoch.get(provider) !== feishuEpoch) return { status: "expired", connectionId: `channel-${provider}-local` };
      return { ...pending, status: "pendingQr", connectionId: `channel-${provider}-local` };
    }
    const config = normalizeConfig(provider, input);
    // Only trusted registration results and an unchanged, locally stored Bot binding
    // may supply the welcome target. Ignore extra fields on renderer input.
    let boundUser = validBoundUser(provider, registeredUserId);
    if (!boundUser && provider === "feishu") {
      const existing = this.records.get(provider)?.config ?? (await this.options.loadConfig?.())?.[provider];
      if (existing && sameBotCredentials(provider, config, existing)) boundUser = storedBoundUser(provider, existing);
    }
    if (boundUser) config.boundUserId = boundUser;
    if (feishuEpoch !== undefined && this.loginEpoch.get(provider) !== feishuEpoch) return { status: "expired", connectionId: `channel-${provider}-local` };
    await this.stopRecord(provider);
    if (feishuEpoch !== undefined && this.loginEpoch.get(provider) !== feishuEpoch) return { status: "expired", connectionId: `channel-${provider}-local` };
    if (provider === "imessage" && !imessageEnabled) return this.put(provider, config, "unsupported", false);
    if (provider === "wechat" && !config.token) return this.startWeixinLogin(config);
    const wechatEpoch = provider === "wechat" ? this.loginEpoch.get("wechat") ?? 0 : undefined;
    const entry = this.makeRecord(provider, config, "starting", false);
    this.records.set(provider, entry); this.emit(entry);
    try {
      entry.connector = this.createConnector(provider, config);
      await entry.connector.start();
      if ((wechatEpoch !== undefined && (this.loginEpoch.get("wechat") ?? 0) !== wechatEpoch)
        || (feishuEpoch !== undefined && this.loginEpoch.get(provider) !== feishuEpoch)) {
        await entry.connector.stop().catch(() => undefined);
        if (this.records.get(provider) === entry) this.records.delete(provider);
        return { status: "expired", connectionId: entry.id };
      }
      entry.running = entry.connector.running; entry.status = entry.running ? "connected" : "starting"; entry.lastError = null;
      if (persist && !await this.persistConfig(provider, config)) {
        await entry.connector.stop().catch(() => undefined);
        return { status: "expired", connectionId: entry.id };
      }
      this.emit(entry);
      if (persist && entry.running && provider === "feishu" && config.boundUserId) await this.sendConnectionHello(entry);
      return { status: entry.status, connectionId: entry.id };
    } catch (e) {
      await entry.connector?.stop().catch(() => undefined);
      if (feishuEpoch !== undefined && this.loginEpoch.get(provider) !== feishuEpoch) return { status: "expired", connectionId: entry.id };
      entry.status = "error"; entry.running = false; entry.lastError = errorText(e); this.emit(entry); this.report(e, provider); throw e;
    }
  }

  async pollConnect(provider: ChannelProvider, pollToken: string): Promise<ConnectChannelResponse> {
    if (provider === "feishu") {
      const activating = this.feishuConnecting.get(pollToken);
      if (activating) return activating;
      const { credentials, ...status } = this.feishuRegistration.poll(pollToken);
      if (status.status !== "connected" || !credentials) return { ...status, connectionId: "channel-feishu-local" };
      const connection = this.connect("feishu", credentials, true, credentials.boundUserId).finally(() => this.feishuConnecting.delete(pollToken));
      this.feishuConnecting.set(pollToken, connection);
      return connection;
    }
    if (provider === "wecom" || provider === "dingtalk") {
      const activating = this.botConnecting.get(pollToken); if (activating) return activating;
      const epoch = this.loginEpoch.get(provider);
      const connection = (async (): Promise<ConnectChannelResponse> => {
        let polled;
        try { polled = await this.botRegistrations[provider].poll(pollToken); }
        catch (error) { if (this.loginEpoch.get(provider) !== epoch) return { status: "expired", connectionId: `channel-${provider}-local` }; throw error; }
        if (this.loginEpoch.get(provider) !== epoch) return { status: "expired", connectionId: `channel-${provider}-local` };
        const { credentials, ...status } = polled as { credentials?: ConnectChannelInput; status: ChannelStatus; pollToken?: string; qrCodeDataUrl?: string; expiresAt?: string };
        if (status.status !== "connected" || !credentials) return { ...status, connectionId: `channel-${provider}-local` };
        return this.connect(provider, credentials);
      })().finally(() => { if (this.botConnecting.get(pollToken) === connection) this.botConnecting.delete(pollToken); });
      this.botConnecting.set(pollToken, connection); return connection;
    }
    const pending = this.login.get(pollToken);
    if (provider !== "wechat" || !pending || pending.expiresAt < Date.now() || !this.loginIsCurrent(pending)) {
      this.login.delete(pollToken);
      this.clearUnconfirmedRecord(provider);
      return { status: "expired", connectionId: `channel-${provider}-local` };
    }
    const url = new URL(`${pending.pollBaseUrl}/ilink/bot/get_qrcode_status`); url.searchParams.set("qrcode", pending.qrcodeId);
    const response = await this.fetchImpl(url, { headers: wechatHeaders(pending.config.appId) });
    if (!this.loginIsCurrent(pending)) return { status: "expired", connectionId: "channel-wechat-local" };
    const body = await jsonResponse(response, "WeChat QR status");
    if (!this.loginIsCurrent(pending)) return { status: "expired", connectionId: "channel-wechat-local" };
    const status = String(body.status ?? "wait").toLowerCase();
    if (status === "confirmed") {
      const token = String(body.bot_token ?? "");
      if (!token) throw new Error("WeChat QR login completed without a bot token");
      this.login.delete(pollToken);
      if (!this.loginIsCurrent(pending)) return { status: "expired", connectionId: "channel-wechat-local" };
      return this.connect("wechat", { ...pending.config, token, ...(body.baseurl ? { baseUrl: String(body.baseurl) } : {}) } as ConnectChannelInput);
    }
    if (status === "scaned_but_redirect") {
      const redirect = String(body.redirect_host ?? "").trim();
      if (redirect) pending.pollBaseUrl = /^https?:\/\//i.test(redirect) ? redirect : `https://${redirect}`;
    }
    if (status === "expired") {
      this.login.delete(pollToken);
      this.clearUnconfirmedRecord(provider);
      return { status: "expired", connectionId: "channel-wechat-local" };
    }
    return { status: "pendingQr", connectionId: "channel-wechat-local", pollToken, qrCodeDataUrl: pending.qrCodeDataUrl, expiresAt: new Date(pending.expiresAt).toISOString() };
  }

  /** Abandon a QR login. A channel that already reached `connected` is left running. */
  async cancelPendingConnect(provider: ChannelProvider): Promise<void> {
    this.invalidateLogin(provider);
    this.clearUnconfirmedRecord(provider);
  }

  async disconnect(provider: ChannelProvider): Promise<void> {
    this.invalidateLogin(provider);
    await this.stopRecord(provider);
    await this.persistConfig(provider, null);
  }
  async send(message: ImOutboundMessage, guard?: DeliveryGuard, wecomHooks?: WecomSendHooks): Promise<void> {
    const generation=this.generation;
    const record = this.records.get(message.provider);
    const connector = record?.connector;
    if (!connector || !record?.running) throw new Error(`${message.provider} is not connected`);
    if (message.provider === "wecom" && (message.wecomProactive || wecomHooks) && typeof message.metadata?.botId === "string" && message.metadata.botId !== record.config.botId) {
      throw Error("WeCom push belongs to a different bot.");
    }
    const assertCurrent = () => {
      guard?.assertCurrent();
      if (generation !== this.generation || this.records.get(message.provider) !== record || !record.running || !connector.running) throw Error("Message connector changed");
    };
    await withMessageDelivery({ ...guard, assertCurrent }, () => connector.send(message, wecomHooks));
  }
  supportsStreaming(provider: ChannelProvider): boolean { return Boolean(this.records.get(provider)?.connector?.stream); }
  async sendStream(message: ImOutboundMessage, key: string, finished: boolean, guard: DeliveryGuard): Promise<void> {
    const generation = this.generation; const record = this.records.get(message.provider);
    if (!record?.running || !record.connector?.stream) throw Error('IM streaming connector is not available');
    if (message.provider === "wecom" && typeof message.metadata?.botId === "string" && message.metadata.botId !== record.config.botId) {
      throw Error("WeCom reply belongs to a different bot.");
    }
    const assertCurrent = () => { guard.assertCurrent(); if (generation !== this.generation || this.records.get(message.provider) !== record || !record.connector?.running) throw Error('IM streaming connector changed'); };
    await withMessageDelivery({ ...guard, assertCurrent }, async () => {
      if (message.provider === "wecom") {
        await record.connector!.stream!(message, key, finished);
        return;
      }
      try { await record.connector!.stream!({ ...message, media: undefined }, key, finished); }
      catch (error) {
        assertCurrent();
        if (!finished) throw error;
        this.report(new Error(`${message.provider} stream update failed; sending final reply`), message.provider);
        await record.connector!.send({ ...message, media: undefined });
      }
      if (finished && message.media?.length) await record.connector!.send({ ...message, text: '' });
    });
  }
  async stop() {
    this.generation += 1;
    this.wecomStreams.clear();
    this.wecomInboundReceipts.clear();
    this.invalidateLogin("wechat");
    this.invalidateLogin("feishu");
    this.invalidateLogin("wecom");
    this.invalidateLogin("dingtalk");
    await Promise.all([...this.records.keys()].map((p) => this.stopRecord(p)));
    this.login.clear();
  }

  private async startWeixinLogin(config: Config): Promise<ConnectChannelResponse> {
    const epoch = this.invalidateLogin("wechat");
    this.clearUnconfirmedRecord("wechat");
    const response = await this.fetchImpl(`${wxBase}/ilink/bot/get_bot_qrcode?bot_type=3`, { headers: wechatHeaders(config.appId) });
    const body = await jsonResponse(response, "WeChat QR login");
    if ((this.loginEpoch.get("wechat") ?? 0) !== epoch) return { status: "expired", connectionId: "channel-wechat-local" };
    const qrcodeId = String(body.qrcode ?? ""); const qrText = String(body.qrcode_img_content ?? qrcodeId);
    if (!qrcodeId || !qrText) throw new Error("WeChat QR service returned an invalid login response");
    const qrCodeDataUrl = await qrDataUrl(qrText);
    const pollToken = `weixin-login-${randomUUID()}`;
    const pollBaseUrl = String(body.baseurl ?? wxBase);
    const expiresAt = Date.now() + WECHAT_QR_TTL_MS;
    this.login.set(pollToken, { provider: "wechat", epoch, expiresAt, config, qrcodeId, pollBaseUrl, qrCodeDataUrl });
    return { status: "pendingQr", connectionId: "channel-wechat-local", pollToken, qrCodeDataUrl, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** Invalidate every in-flight scan for this provider. Returns the new epoch. */
  private invalidateLogin(provider: ChannelProvider): number {
    if (provider === "feishu") { this.feishuRegistration.cancel(); this.feishuConnecting.clear(); }
    if (provider === "wecom" || provider === "dingtalk") this.botRegistrations[provider].cancel();
    const epoch = (this.loginEpoch.get(provider) ?? 0) + 1;
    this.loginEpoch.set(provider, epoch);
    for (const [id, pending] of this.login) if (pending.provider === provider) this.login.delete(id);
    return epoch;
  }

  private loginIsCurrent(pending: { provider: ChannelProvider; epoch: number }): boolean {
    return this.loginEpoch.get(pending.provider) === pending.epoch;
  }

  /** A scan that never reached `connected` must not stay on the channel card. */
  private clearUnconfirmedRecord(provider: ChannelProvider) {
    const record = this.records.get(provider);
    if (record && !record.running && record.status === "pendingQr") this.records.delete(provider);
  }
  private createConnector(provider: ChannelProvider, config: Config): Connector {
    const generation = this.generation;
    const providerGeneration = this.providerGenerations.get(provider) ?? 0;
    const seen = new Set<string>();
    const inbound = async (message: ImInboundMessage, resolveMedia?: () => Promise<InboundMedia[]>, handoff?: WecomInboundHandoff) => {
      const isCurrent = () => generation === this.generation && providerGeneration === this.providerGenerations.get(provider)
        && (handoff?.isCurrent() ?? true);
      const assertCurrent = () => { if (!isCurrent()) throw Error("IM inbound connector changed"); };
      try {
        assertCurrent();
        const messageKey = !handoff && message.messageId ? `${message.chatId}:${message.messageId}` : undefined;
        if (messageKey && seen.has(messageKey)) return;
        if (messageKey) { seen.add(messageKey); while (seen.size > 1000) seen.delete(seen.values().next().value!); }
        const guard = assertCurrent;
        if (resolveMedia) {
          try { message.media = await withMessageDelivery({ assertCurrent: guard }, resolveMedia); }
          catch {
            guard(); this.report(new Error(`${provider} attachment download failed`), provider);
            message.text = [message.text, "[Attachment could not be read. Send the attachment again.]"].filter(Boolean).join('\n');
          }
        }
        guard();
        await this.deliver(message, handoff);
      } catch (error) {
        if (!handoff || isCurrent()) this.report(error, provider);
      }
    };
    switch (provider) {
      case "telegram": return new TelegramConnector(config, inbound, this.fetchImpl);
      case "discord": return new DiscordConnector(config, inbound, this.fetchImpl);
      case "feishu": return new FeishuConnector(config, inbound, this.fetchImpl);
      case "dingtalk": return new DingTalkConnector(config, inbound, this.fetchImpl);
      case "wecom": {
        this.options.onWecomConfig?.(config);
        const botId = config.botId!;
        // A channel reconnect replaces the transport. Reply state is scoped to
        // the authenticated bot and cleared on an account-wide stop.
        let replies = this.wecomStreams.get(botId);
        if (!replies) { replies = new Map(); this.wecomStreams.set(botId, replies); }
        const store = this.options.wecomReplyStore;
        return new WecomConnector({ botId, botSecret: config.botSecret! }, inbound, this.fetchImpl, {
          createWebSocket: this.options.createWecomWebSocket,
          replyStore: store && {
            loadWecomReply: key => {
              try { return store.loadWecomReply(key); }
              catch (error) { this.report(error, "wecom"); throw error; }
            },
            saveWecomReply: (key, reply) => {
              if (generation !== this.generation) throw Error("WeCom reply owner changed.");
              store.saveWecomReply(key, reply);
            }
          },
          onStreamError: error => {
            if (generation !== this.generation || providerGeneration !== this.providerGenerations.get(provider)) return;
            this.report(error, provider);
          },
          onReplyReady: target => {
            if (generation !== this.generation || providerGeneration !== this.providerGenerations.get(provider)) return;
            for (const listener of this.wecomReplyReadyListeners) listener(botId, target);
          },
          onStatus: (status, error) => {
            if (generation !== this.generation || providerGeneration !== this.providerGenerations.get(provider)) return;
            const entry = this.records.get(provider); if (!entry) return;
            // connect() emits the initial ready event after activating the binding.
            if (status === "connected" && entry.status === "starting") return;
            entry.status = status; entry.running = status === "connected"; entry.lastError = error ?? null;
            entry.updatedAt = new Date().toISOString(); this.emit(entry);
          }
        }, replies, this.wecomInboundReceipts);
      }
      case "wechat": return new WeixinConnector(config, inbound, this.fetchImpl, this.options.stateDirectory);
      case "imessage": return new IMessageConnector(inbound);
    }
    throw new Error(`Unsupported IM provider: ${provider}`);
  }
  private async stopRecord(provider: ChannelProvider) {
    this.providerGenerations.set(provider, (this.providerGenerations.get(provider) ?? 0) + 1);
    const record = this.records.get(provider);
    if (record?.connector) await record.connector.stop().catch((e) => this.report(e, provider));
    this.records.delete(provider);
  }
  private async persistConfig(provider: ChannelProvider, config: ConnectChannelInput | null) {
    if (!this.options.saveConfig) return true;
    const generation = this.generation;
    const providerGeneration = this.providerGenerations.get(provider);
    const current = this.options.loadConfig ? await this.options.loadConfig() : {};
    if (generation !== this.generation || providerGeneration !== this.providerGenerations.get(provider)) return false;
    const next = { ...current };
    if (config) next[provider] = config;
    else delete next[provider];
    await this.options.saveConfig(next);
    return true;
  }
  private async sendConnectionHello(entry: RecordEntry): Promise<void> {
    const userId = validBoundUser(entry.provider, entry.config.boundUserId);
    if (!userId || this.records.get(entry.provider) !== entry || !entry.connector?.running) return;
    try {
      await this.send({ provider: entry.provider, chatId: userId, text: IM_CONNECTION_HELLO, metadata: { chatType: "single" } });
    } catch {
      // Missing permissions or an unknown delivery ACK must not undo a valid connection.
      // This user action gets one attempt; polling and startup never retry the greeting.
      if (this.records.get(entry.provider) === entry && entry.connector?.running) {
        entry.lastError = "Messaging is connected, but the connection notice could not be confirmed sent. You can still talk to the bot.";
        this.emit(entry);
      }
    }
  }
  private makeRecord(provider: ChannelProvider, config: Config, status: ChannelStatus, running: boolean): RecordEntry {
    const definition = definitions.find((d) => d.id === provider)!;
    return { id: `channel-${provider}-local`, provider, runtimeChannel: runtimeMap[provider], status, running, displayName: definition.name, lastError: null, updatedAt: new Date().toISOString(), config };
  }
  private put(provider: ChannelProvider, config: Config, status: ChannelStatus, running: boolean): ConnectChannelResponse {
    const entry = this.makeRecord(provider, config, status, running); this.records.set(provider, entry); this.emit(entry); return { status, connectionId: entry.id };
  }
  private emit(entry: RecordEntry) {
    const { config: _c, connector: _x, ...safe } = entry;
    this.options.onStatus?.(safe); for (const listener of this.statusListeners) listener(safe);
  }
  private async deliver(message: ImInboundMessage, handoff?: WecomInboundHandoff) {
    if (!message.conversationId) message.conversationId = message.chatId;
    if (handoff && this.options.admitWecomInbound) {
      await this.options.admitWecomInbound(message, handoff);
      return;
    }
    let admitted: boolean | undefined;
    for (const listener of this.inboundListeners) {
      const result = listener(message);
      if (typeof result === "boolean") admitted = Boolean(admitted || result);
      else void Promise.resolve(result).catch((e) => this.report(e, message.provider));
    }
    if (admitted !== false) handoff?.commit();
    void Promise.resolve(this.options.onInbound?.(message)).catch((e) => this.report(e, message.provider));
  }
  private report(error: unknown, provider?: ChannelProvider) { const e = error instanceof Error ? error : new Error(String(error)); this.options.logger?.error(e); this.options.onError?.(e, provider); }
}

function normalizeConfig(provider: ChannelProvider, input: ConnectChannelInput): Config {
  const value = Object.fromEntries(Object.entries(input).map(([k, v]) => [k, typeof v === "string" ? v.trim() : v])) as Config;
  delete value.boundUserId;
  if (provider === "wechat" && !value.appId) value.appId = WECHAT_MEMMATE_APP_ID;
  const required: Partial<Record<ChannelProvider, Array<keyof ConnectChannelInput>>> = { telegram: ["token"], discord: ["token"], feishu: ["appId", "appSecret"], dingtalk: ["clientId", "clientSecret"], wecom: ["botId", "botSecret"] };
  for (const key of required[provider] ?? []) if (!value[key]) throw new Error(`${provider} ${key} is required`);
  return value;
}
function validBoundUser(provider: ChannelProvider, value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim() || value.length > 512 || /[\r\n\0]/u.test(value) || value.startsWith("group:")) return undefined;
  if (provider === "feishu") return /^ou_[A-Za-z0-9_-]+$/u.test(value) ? value : undefined;
  return undefined;
}
function storedBoundUser(provider: ChannelProvider, config: ConnectChannelInput): string | undefined {
  return validBoundUser(provider, (config as Config).boundUserId);
}
function sameBotCredentials(provider: ChannelProvider, left: ConnectChannelInput, right: ConnectChannelInput): boolean {
  return provider === "feishu" && Boolean(left.appId && left.appSecret) && left.appId === right.appId && left.appSecret === right.appSecret
    && ((left as Config).domain ?? "feishu") === ((right as Config).domain ?? "feishu");
}
function errorText(error: unknown) { return error instanceof Error ? error.message : String(error); }
function splitText(text: string, maxLength: number): string[] {
  const chunks: string[] = [];
  for (let offset = 0; offset < text.length; offset += maxLength) chunks.push(text.slice(offset, offset + maxLength));
  return chunks;
}
function chatId(message: ImOutboundMessage): string { return message.chatId || message.conversationId || ""; }
function wechatHeaders(appId?: string): Record<string, string> {
  return {
    Accept: "application/json",
    AuthorizationType: "ilink_bot_token",
    "iLink-App-Id": appId?.trim() || WECHAT_MEMMATE_APP_ID,
    "iLink-App-ClientVersion": "131329",
    "X-WECHAT-UIN": wechatUin()
  };
}
/** iLink expects X-WECHAT-UIN as base64 of a random uint32's decimal string. */
function wechatUin(): string { return Buffer.from(String(randomBytes(4).readUInt32BE(0))).toString("base64"); }
async function jsonResponse(response: Response, label: string): Promise<Record<string, any>> {
  if (!response.ok) throw new Error(`${label} failed (${response.status})`);
  const body = await response.json() as Record<string, any>;
  if ((body.code !== undefined && body.code !== 0 && body.code !== "0")
    || (body.ret !== undefined && body.ret !== 0 && body.ret !== "0")
    || (body.errcode !== undefined && body.errcode !== 0 && body.errcode !== "0")) {
    throw new Error(`${label} failed: ${body.msg ?? body.message ?? body.errmsg ?? body.code ?? body.ret ?? body.errcode}`);
  }
  return body;
}
async function qrDataUrl(value: string): Promise<string> {
  if (/^data:image\//i.test(value)) return value;
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(value) && value.length >= 8) return `data:image/png;base64,${value}`;
  return QRCode.toDataURL(value, { errorCorrectionLevel: "M", margin: 1, scale: 8, type: "image/png" });
}

abstract class BaseConnector implements Connector {
  protected active = false;
  protected readonly streams = new ImTextStreams();
  protected readonly lifecycle = new AbortController();
  constructor(protected readonly onInbound: Inbound, protected readonly fetchImpl: typeof fetch) {}
  get running() { return this.active; }
  abstract start(): Promise<void>; abstract stop(): Promise<void>; abstract send(message: ImOutboundMessage): Promise<void>;
}

class TelegramConnector extends BaseConnector {
  private stopped = true; private offset = 0; private botId = ""; private botUsername = "";
  private readonly albums = new Map<string, { message: any; files: ReturnType<typeof telegramMedia>; ids: Set<string>; timer: NodeJS.Timeout }>();
  constructor(private readonly config: Config, inbound: Inbound, fetcher: typeof fetch) { super(inbound, fetcher); }
  async start() { const me = await this.call("getMe", {}); this.botId = String(me.result?.id ?? ""); this.botUsername = String(me.result?.username ?? "").toLowerCase(); this.stopped = false; this.active = true; void this.loop(); }
  async stop() { this.stopped = true; this.active = false; this.lifecycle.abort(); this.streams.stop(); for (const album of this.albums.values()) clearTimeout(album.timer); this.albums.clear(); }
  async send(m: ImOutboundMessage) { await sendTelegramMessage(m, this.config.token!, this.fetchImpl, this.config.inlineKeyboards === true); }
  async stream(message: ImOutboundMessage, key: string, finished: boolean) {
    const base = { chat_id: message.chatId, ...(message.threadKey && /^\d+$/.test(message.threadKey) ? { message_thread_id: Number(message.threadKey) } : {}) };
    await this.streams.update(key, message.text, finished, {
      limit: 4000, assertCurrent: () => { checkMessageDelivery(); if (!this.active) throw Error('Telegram stopped'); },
      create: async text => { const result = await this.call('sendMessage', { ...base, text: finished ? markdownToTelegramHtml(text) : text, ...(finished ? { parse_mode: 'HTML' } : {}), ...(message.replyToMessageId ? { reply_parameters: { message_id: message.replyToMessageId, allow_sending_without_reply: true } } : {}) }); return String(result.result?.message_id ?? ''); },
      edit: async (id, text) => {
        try { await this.call('editMessageText', { chat_id: message.chatId, message_id: id, text: finished ? markdownToTelegramHtml(text) : text, ...(finished ? { parse_mode: 'HTML' } : {}) }); }
        catch (error) {
          if (/message is not modified/i.test(errorText(error))) return;
          if (!finished) throw error;
          await this.call('editMessageText', { chat_id: message.chatId, message_id: id, text });
        }
      }
    });
  }
  private forBot(message: any): boolean {
    if ((message.chat?.type ?? 'private') === 'private') return true;
    if (this.botId && String(message.reply_to_message?.from?.id ?? '') === this.botId) return true;
    for (const [text, entities] of [[message.text, message.entities], [message.caption, message.caption_entities]]) {
      for (const entity of entities ?? []) {
        if (entity.type === 'text_mention' && this.botId && String(entity.user?.id) === this.botId) return true;
        const value = String(text ?? '').slice(entity.offset, entity.offset + entity.length).toLowerCase();
        if (this.botUsername && (entity.type === 'mention' && value === `@${this.botUsername}` || entity.type === 'bot_command' && value.endsWith(`@${this.botUsername}`))) return true;
      }
    }
    return false;
  }
  private async loop() {
    while (!this.stopped) {
      try {
        const data = await this.call("getUpdates", { offset: this.offset, timeout: 25, allowed_updates: ["message", "edited_message"] });
        for (const update of data.result ?? []) {
          if (this.stopped) break;
          this.offset = Math.max(this.offset, Number(update.update_id) + 1);
          const message = update.message ?? update.edited_message;
          if (!message?.chat?.id || !this.forBot(message)) continue;
          let files = telegramMedia(message);
          if (!files.length && message.reply_to_message) files = telegramMedia(message.reply_to_message);
          const text = String(message.text ?? message.caption ?? '');
          if (!text && !files.length) continue;
          if (message.media_group_id && files.length) this.bufferAlbum(message, files);
          else await this.emitMessage(message, files);
        }
      } catch { if (!this.stopped) await new Promise(resolve => setTimeout(resolve, 1500)); }
    }
  }
  private async emitMessage(message: any, files: ReturnType<typeof telegramMedia>): Promise<void> {
    if (this.stopped) return;
    const reply = message.reply_to_message;
    const replyText = String(reply?.text ?? reply?.caption ?? '').slice(0, 2000);
    const text = [replyText ? `[Reply to ${reply.from?.username ? `@${reply.from.username}` : reply.from?.first_name ?? 'message'}: ${replyText}]` : '', String(message.text ?? message.caption ?? '')].filter(Boolean).join('\n');
          await this.onInbound({ provider: 'telegram', runtimeChannel: 'telegram', chatId: String(message.chat.id), senderId: String(message.from?.id ?? ''), senderName: message.from?.username ?? message.from?.first_name,
            text, messageId: String(message.message_id), threadKey: message.message_thread_id ? String(message.message_thread_id) : undefined,
            timestamp: new Date(Number(message.date ?? Date.now() / 1000) * 1000).toISOString(), metadata: { chatType: message.chat.type ?? 'private', replyToMessageId: message.reply_to_message?.message_id, messageThreadId: message.message_thread_id }, raw: message },
            files.length ? async () => Promise.all(files.map(async file => {
              const result = await this.call('getFile', { file_id: file.fileId });
              const filePath = String(result.result?.file_path ?? '');
              if (!/^[\w./-]+$/.test(filePath) || filePath.split('/').includes('..')) throw Error('Telegram attachment path is invalid');
              return responseMedia(await this.fetchImpl(`https://api.telegram.org/file/bot${this.config.token}/${filePath}`, { redirect: 'error' }), file.type, file.name ?? filePath.split('/').at(-1));
            })) : undefined);
  }
  private bufferAlbum(message: any, files: ReturnType<typeof telegramMedia>): void {
    const key = `${message.chat.id}:${message.media_group_id}`;
    let album = this.albums.get(key);
    if (album?.ids.has(String(message.message_id))) return;
    if (album) {
      clearTimeout(album.timer); album.ids.add(String(message.message_id)); album.files.push(...files);
      const caption = String(message.text ?? message.caption ?? '');
      if (caption) album.message.caption = [album.message.caption, caption].filter(Boolean).join('\n');
    } else {
      album = { message: { ...message }, files: [...files], ids: new Set([String(message.message_id)]), timer: undefined as unknown as NodeJS.Timeout };
      this.albums.set(key, album);
    }
    album.timer = setTimeout(() => { this.albums.delete(key); if (!this.stopped) void this.emitMessage(album!.message, album!.files); }, 600);
    album.timer.unref?.();
  }
  private async call(method: string, body: Record<string, unknown>) { const r = await this.fetchImpl(`https://api.telegram.org/bot${this.config.token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: this.lifecycle.signal }); const data = await jsonResponse(r, `Telegram ${method}`); if (data.ok === false) throw new Error(data.description ?? `Telegram ${method} failed`); return data; }
}

class DiscordConnector extends BaseConnector {
  private ws?: WebSocket; private heartbeat?: NodeJS.Timeout; private reconnect?: NodeJS.Timeout;
  private sequence: number | null = null; private stopped = false; private botId = ''; private heartbeatAcknowledged = true;
  private readonly threadIds = new Set<string>();
  constructor(private readonly config: Config, inbound: Inbound, fetcher: typeof fetch) { super(inbound, fetcher); }
  async start() {
    if (this.stopped) return;
    const me = await this.rest('/users/@me', 'GET'); if (this.stopped) return; this.botId = String(me.id ?? '');
    const gateway = await this.rest('/gateway/bot', 'GET');
    if (this.stopped) return;
    await new Promise<void>((resolve, reject) => {
      const ws = this.ws = new WebSocket(`${gateway.url}?v=10&encoding=json`);
      let ready = false;
      const timeout = setTimeout(() => { reject(new Error('Discord gateway did not become ready')); ws.close(); }, 20_000);
      ws.once('error', error => { clearTimeout(timeout); reject(error); ws.close(); });
      ws.on('close', () => {
        clearTimeout(timeout);
        if (this.ws !== ws) return;
        this.active = false; if (this.heartbeat) clearInterval(this.heartbeat); this.heartbeat = undefined;
        if (!ready) reject(new Error('Discord gateway disconnected before ready'));
        this.scheduleReconnect();
      });
      ws.on('message', (raw: RawData) => {
        if (this.stopped || this.ws !== ws) return;
        let payload: any; try { payload = JSON.parse(raw.toString()); } catch { return; }
        if (payload.s != null) this.sequence = payload.s;
        if (payload.op === 10) {
          if (this.heartbeat) clearInterval(this.heartbeat); this.heartbeatAcknowledged = true;
          this.heartbeat = setInterval(() => {
            if (!this.heartbeatAcknowledged) { ws.close(); return; }
            this.heartbeatAcknowledged = false;
            try { ws.send(JSON.stringify({ op: 1, d: this.sequence })); } catch { ws.close(); }
          }, payload.d.heartbeat_interval);
          ws.send(JSON.stringify({ op: 2, d: { token: this.config.token, intents: 37377, properties: { os: process.platform, browser: 'memmate-desktop', device: 'memmate-desktop' } } }));
        }
        if (payload.op === 11) this.heartbeatAcknowledged = true;
        if (payload.op === 7 || payload.op === 9) { ws.close(); return; }
        if (payload.op === 0 && payload.t === 'READY') { clearTimeout(timeout); ready = true; this.active = true; resolve(); }
        if (payload.op === 0 && payload.t === 'GUILD_CREATE') for (const thread of payload.d.threads ?? []) this.threadIds.add(String(thread.id));
        if (payload.op === 0 && ['THREAD_CREATE', 'THREAD_UPDATE'].includes(payload.t)) this.threadIds.add(String(payload.d.id));
        if (payload.op !== 0 || payload.t !== 'MESSAGE_CREATE') return;
        const message = payload.d;
        if (message.author?.bot || !message.content && !message.attachments?.length) return;
        const isThread = this.threadIds.has(String(message.channel_id)) || Boolean(message.thread?.id);
        if (message.guild_id && !isThread && !message.mentions?.some((user: any) => String(user.id) === this.botId) && String(message.referenced_message?.author?.id ?? '') !== this.botId) return;
        void this.onInbound({ provider: 'discord', runtimeChannel: 'discord', chatId: String(message.channel_id), senderId: String(message.author?.id ?? ''), senderName: message.author?.global_name ?? message.author?.username, text: String(message.content ?? ''), messageId: String(message.id), threadKey: isThread ? String(message.channel_id) : undefined, timestamp: message.timestamp, metadata: { guildId: message.guild_id, messageReference: message.message_reference }, raw: message }, message.attachments?.length ? async () => Promise.all(message.attachments.map((attachment: any) => remoteInboundMedia({ url: attachment.url, type: attachment.content_type, name: attachment.filename }, this.fetchImpl))) : undefined);
      });
    });
  }
  private scheduleReconnect(): void {
    if (this.stopped || this.reconnect) return;
    this.reconnect = setTimeout(() => { this.reconnect = undefined; if (!this.stopped) void this.start().catch(() => this.scheduleReconnect()); }, 1500);
    this.reconnect.unref?.();
  }
  async stop() {
    this.stopped = true; this.active = false; this.streams.stop(); this.lifecycle.abort();
    if (this.heartbeat) clearInterval(this.heartbeat); if (this.reconnect) clearTimeout(this.reconnect); this.reconnect = undefined;
    this.ws?.close(); this.ws = undefined; this.threadIds.clear();
  }
  async send(m: ImOutboundMessage) { await sendDiscordMessage(m, this.config.token!, this.fetchImpl); }
  async stream(message: ImOutboundMessage, key: string, finished: boolean) {
    const route = `/channels/${encodeURIComponent(message.chatId)}/messages`;
    await this.streams.update(key, message.text, finished, {
      limit: 1900, assertCurrent: () => { checkMessageDelivery(); if (!this.active) throw Error('Discord stopped'); },
      create: async text => { const result = await this.rest(route, 'POST', { content: text, allowed_mentions: { parse: [] }, ...(message.replyToMessageId ? { message_reference: { message_id: message.replyToMessageId, fail_if_not_exists: false } } : {}) }); return String(result.id ?? ''); },
      edit: async (id, text) => { await this.rest(`${route}/${encodeURIComponent(id)}`, 'PATCH', { content: text, allowed_mentions: { parse: [] } }); }
    });
  }
  private async rest(path: string, method: string, body?: unknown) { const r = await this.fetchImpl(`https://discord.com/api/v10${path}`, { method, signal: this.lifecycle.signal, headers: { Authorization: `Bot ${this.config.token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }); return jsonResponse(r, `Discord ${path}`); }
}

class FeishuConnector extends BaseConnector {
  private client: any; private eventClient: any; private tenantToken = ""; private stopped = false;
  constructor(private readonly config: Config, inbound: Inbound, fetcher: typeof fetch) { super(inbound, fetcher); }
  async start() {
    if (!/^cli_[0-9a-fA-F]{16}$/u.test(String(this.config.appId ?? ""))) {
      throw new Error("Invalid Feishu App ID: use cli_ followed by 16 hexadecimal characters. Copy the App ID from Feishu Open Platform.");
    }
    const auth = await jsonResponse(await this.fetchImpl(`${this.config.domain === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn"}/open-apis/auth/v3/tenant_access_token/internal`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ app_id: this.config.appId, app_secret: this.config.appSecret }) }), "Feishu authentication");
    this.tenantToken = String(auth.tenant_access_token ?? ""); if (!this.tenantToken) throw new Error("Feishu authentication returned no tenant token");
    // Feishu event subscriptions use the official SDK's long-lived websocket client.
    const sdk = await dynamicImport("@larksuiteoapi/node-sdk"); this.stopped = false;
    this.client = new sdk.Client({ appId: this.config.appId, appSecret: this.config.appSecret, domain: this.config.domain === "lark" ? sdk.Domain.Lark : sdk.Domain.Feishu });
    const dispatcher = new sdk.EventDispatcher({}).register({ "im.message.receive_v1": async (event: any) => this.handleEvent(event) });
    this.eventClient = new sdk.WSClient({ appId: this.config.appId, appSecret: this.config.appSecret, domain: this.config.domain === "lark" ? sdk.Domain.Lark : sdk.Domain.Feishu, loggerLevel: sdk.LoggerLevel?.warn });
    await this.eventClient.start({ eventDispatcher: dispatcher }); this.active = true;
  }
  async stop() { this.stopped = true; this.active = false; this.streams.stop(); await this.eventClient?.close?.(); this.eventClient = undefined; this.client = undefined; }
  async send(m: ImOutboundMessage) { await sendFeishuMessage(m, this.client, this.fetchImpl, this.config.domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn'); }
  async stream(message: ImOutboundMessage, key: string, finished: boolean) {
    const domain = this.config.domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
    const content = (text: string) => JSON.stringify({ config: { wide_screen_mode: true }, elements: finished ? new FeishuMessageFormat().buildCardElements(text) : [{ tag: 'markdown', content: text }] });
    const check = (result: any) => { checkMessageDelivery(); if (result?.code && result.code !== 0) throw Error(`Feishu stream failed: ${result.msg ?? result.code}`); return result?.data ?? result; };
    await this.streams.update(key, message.text, finished, {
      limit: 20000, assertCurrent: () => { checkMessageDelivery(); if (!this.active) throw Error('Feishu stopped'); },
      create: async text => {
        const data = { msg_type: 'interactive', content: content(text) };
        if (message.replyToMessageId) {
          await authorizeMessageNetwork(`${domain}/open-apis/im/v1/messages/${encodeURIComponent(message.replyToMessageId)}/reply`);
          return String(check(await this.client.im.v1.message.reply({ path: { message_id: message.replyToMessageId }, data: { ...data, ...(message.threadKey ? { reply_in_thread: true } : {}) } }))?.message_id ?? '');
        }
        await authorizeMessageNetwork(`${domain}/open-apis/im/v1/messages`);
        return String(check(await this.client.im.v1.message.create({ params: { receive_id_type: message.chatId.startsWith('oc_') ? 'chat_id' : 'open_id' }, data: { ...data, receive_id: message.chatId } }))?.message_id ?? '');
      },
      edit: async (id, text) => {
        await authorizeMessageNetwork(`${domain}/open-apis/im/v1/messages/${encodeURIComponent(id)}`);
        check(await this.client.im.v1.message.patch({ path: { message_id: id }, data: { content: content(text) } }));
      }
    });
  }
  private async handleEvent(input: any) {
    const event = input?.event ?? input;
    const message = event?.message;
    if (!message || this.stopped || event.sender?.sender_type === 'bot') return;
    if (message.chat_type === 'group' && !String(message.content ?? '').includes('@_all') && !(message.mentions ?? []).some((mention: any) => mention.key === '@_all' || mention.id?.open_id === 'all' || String(mention.id?.open_id ?? mention.open_id ?? '').startsWith('ou_') && !mention.id?.user_id && !mention.user_id)) return;
    const parsed = feishuContent(message.content, message.message_type ?? 'text');
    for (const mention of message.mentions ?? []) if (mention.key) parsed.text = parsed.text.replaceAll(String(mention.key), `@${mention.name ?? mention.key}`);
    if (!parsed.text && !parsed.files.length) return;
    await this.onInbound({ provider: 'feishu', runtimeChannel: 'feishu', chatId: String(message.chat_id), senderId: String(event.sender?.sender_id?.open_id ?? event.sender?.sender_id?.user_id ?? ''), text: parsed.text,
      messageId: String(message.message_id), threadKey: message.thread_id ?? message.root_id, timestamp: new Date(Number(message.create_time ?? Date.now())).toISOString(), metadata: { chatType: message.chat_type, messageType: message.message_type }, raw: event },
      parsed.files.length ? async () => {
        const domain = this.config.domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
        // Refresh credentials for resource requests; never expose tenant tokens to the Host.
        const auth = await jsonResponse(await this.fetchImpl(`${domain}/open-apis/auth/v3/tenant_access_token/internal`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ app_id: this.config.appId, app_secret: this.config.appSecret }) }), 'Feishu authentication');
        return Promise.all(parsed.files.map(async file => responseMedia(await this.fetchImpl(`${domain}/open-apis/im/v1/messages/${encodeURIComponent(message.message_id)}/resources/${encodeURIComponent(file.key)}?type=${file.resourceType}`, { headers: { Authorization: `Bearer ${auth.tenant_access_token}` }, redirect: 'error' }), file.type, file.name)));
      } : undefined);
  }
}

class DingTalkConnector extends BaseConnector {
  private client: any; private stopped = false;
  constructor(private readonly config: Config, inbound: Inbound, fetcher: typeof fetch) { super(inbound, fetcher); }
  async start() {
    const sdk = await dynamicImport("dingtalk-stream"); const { DWClient, TOPIC_ROBOT } = sdk;
    this.client = new DWClient({ clientId: this.config.clientId, clientSecret: this.config.clientSecret, debug: false });
    this.client.registerCallbackListener(TOPIC_ROBOT ?? "/v1.0/im/bot/messages/get", async (message: any) => {
      try {
        const payload = typeof message?.data === "string" ? JSON.parse(message.data) : (message?.data ?? message);
        const data = payload?.data ?? payload;
        const content = data.text?.content ?? data.extensions?.content?.recognition ?? data.content?.recognition ?? (typeof data.content === 'string' ? data.content : '');
        const sender = String(data.senderStaffId ?? data.senderId ?? '');
        const download = data.content?.downloadCode ? { code: String(data.content.downloadCode), name: String(data.content.fileName ?? 'attachment'), type: data.content.contentType as string | undefined } : undefined;
        const conversationId = String(data.conversationId ?? data.openConversationId ?? "");
        const isGroup = String(data.conversationType ?? "") === "2" && Boolean(conversationId);
        await this.onInbound({ provider: "dingtalk", runtimeChannel: "dingtalk", chatId: isGroup ? `group:${conversationId}` : sender, senderId: sender, senderName: data.senderNick, text: String(content), messageId: String(data.msgId ?? data.messageId ?? message?.headers?.messageId ?? ""), threadKey: conversationId || undefined, timestamp: new Date(Number(data.createAt ?? Date.now())).toISOString(), metadata: { robotCode: data.robotCode, sessionWebhook: data.sessionWebhook, conversationType: data.conversationType }, raw: payload }, download ? async () => {
          const token = await this.accessToken();
          const result = await jsonResponse(await this.fetchImpl('https://api.dingtalk.com/v1.0/robot/messageFiles/download', { method: 'POST', headers: { 'content-type': 'application/json', 'x-acs-dingtalk-access-token': token }, body: JSON.stringify({ downloadCode: download.code, robotCode: data.robotCode ?? this.config.clientId }) }), 'DingTalk attachment');
          return [await remoteInboundMedia({ url: String(result.downloadUrl ?? ''), name: download.name, type: download.type }, this.fetchImpl)];
        } : undefined);
      } catch { /* MemMate acknowledges malformed events to avoid repeated delivery. */ }
      void this.client?.socketCallBackResponse?.(message?.headers?.messageId, {});
    });
    this.stopped = false; await this.client.start?.(); await this.client.connect?.(); this.active = true;
  }
  async stop() { this.stopped = true; this.active = false; await this.client?.disconnect?.(); this.client = undefined; }
  async send(m: ImOutboundMessage) {
    const webhook = String(m.metadata?.sessionWebhook ?? '');
    if (webhook && !m.media?.length && !m.buttons?.length) {
      await sendDingTalkSessionReply(webhook, m.text, this.fetchImpl);
      return;
    }
    await sendDingTalkMessage(m, this.config.clientId!, () => this.accessToken(), this.fetchImpl);
  }
  private async accessToken() { const r = await this.fetchImpl("https://api.dingtalk.com/v1.0/oauth2/accessToken", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ appKey: this.config.clientId, appSecret: this.config.clientSecret }) }); const b = await jsonResponse(r, "DingTalk authentication"); return String(b.accessToken); }
}

class WeixinConnector extends BaseConnector {
  private stopped = true; private cursor = "";
  private readonly contextTokens = new Map<string, string>();
  private readonly contextTokenAt = new Map<string, number>();
  private stateWrites: Promise<void> = Promise.resolve();
  private readonly stateFile?: string;
  constructor(private readonly config: Config, inbound: Inbound, fetcher: typeof fetch, stateDirectory?: string | (() => string)) {
    super(inbound, fetcher);
    // The store callback can change owner after stop; this connector keeps its original file.
    const directory = typeof stateDirectory === "function" ? stateDirectory() : stateDirectory;
    this.stateFile = directory ? join(directory, "weixin-state.json") : undefined;
  }
  async start() { if (!this.config.token) throw new Error("WeChat bot token is missing; scan the login QR code first"); await this.readState(); this.stopped = false; this.active = true; void this.poll(); }
  async stop() { this.stopped = true; this.active = false; this.lifecycle.abort(); await this.writeState(); }
  async send(m: ImOutboundMessage) {
    const recipient = chatId(m);
    // Prefer the connector's own token: it tracks the latest inbound message and any refresh.
    const contextToken = await this.freshContextToken(recipient, String(this.contextTokens.get(recipient) ?? m.metadata?.contextToken ?? ""));
    const text=[m.text,m.buttons?.map(row=>row.map(label=>`[${label}]`).join(" ")).join("\n")].filter(Boolean).join("\n\n");
    const chunks = text ? splitText(text, 4000) : [];
    for (const chunk of chunks) {
      const itemList = chunk ? [{ type: 1, text_item: { text: chunk } }] : [];
      const payload = { msg: { from_user_id: "", to_user_id: recipient, client_id: `memmate-${randomUUID().replace(/-/g, "").slice(0, 12)}`, message_type: 2, message_state: 2, ...(itemList.length ? { item_list: itemList } : {}), ...(contextToken ? { context_token: contextToken } : {}) }, base_info: { channel_version: "2.1.1" } };
      await jsonResponse(await this.fetchImpl(`${this.baseUrl}/ilink/bot/sendmessage`, { method: "POST", headers: this.headers(), body: JSON.stringify(payload) }), "WeChat send");
    }
    await sendWeixinMedia(m,contextToken,async(route,body)=>jsonResponse(await this.fetchImpl(`${this.baseUrl}/ilink/bot/${route}`,{method:'POST',headers:this.headers(),body:JSON.stringify(body)}),'WeChat media'),this.fetchImpl);
  }
  /** Scheduled pushes can arrive long after the user's last message; renew a stale token first. */
  private async freshContextToken(recipient: string, contextToken: string): Promise<string> {
    if (!contextToken || Date.now() - (this.contextTokenAt.get(recipient) ?? 0) < WECHAT_CONTEXT_TOKEN_MAX_AGE_MS) return contextToken;
    try {
      const body = await jsonResponse(await this.fetchImpl(`${this.baseUrl}/ilink/bot/getconfig`, { method: "POST", headers: this.headers(), body: JSON.stringify({ ilink_user_id: recipient, context_token: contextToken, base_info: { channel_version: "2.1.1" } }) }), "WeChat context refresh");
      checkMessageDelivery();
      const latest = this.contextTokens.get(recipient);
      if (latest && latest !== contextToken) return latest;
      const renewed = String(body.context_token ?? "");
      if (!renewed) return contextToken;
      this.contextTokens.set(recipient, renewed); this.contextTokenAt.set(recipient, Date.now());
      await this.writeState();
      return this.contextTokens.get(recipient) ?? renewed;
    } catch {
      return this.contextTokens.get(recipient) ?? contextToken;
    }
  }
  private get baseUrl() { return String(this.config.baseUrl ?? wxBase).replace(/\/+$/, ""); }
  private headers() { return { "content-type": "application/json", Authorization: `Bearer ${this.config.token}`, "X-WECHAT-UIN": wechatUin(), AuthorizationType: "ilink_bot_token", "iLink-App-Id": this.config.appId?.trim() || WECHAT_MEMMATE_APP_ID, "iLink-App-ClientVersion": "131329" }; }
  private async poll() {
    while (!this.stopped) {
      try {
        const body = await jsonResponse(await this.fetchImpl(`${this.baseUrl}/ilink/bot/getupdates`, { method: 'POST', headers: this.headers(), body: JSON.stringify({ get_updates_buf: this.cursor, base_info: { channel_version: '2.1.1' } }), signal: this.lifecycle.signal }), 'WeChat poll');
        this.cursor = String(body.get_updates_buf ?? this.cursor); await this.writeState();
        for (const item of body.msgs ?? []) {
          if (this.stopped || Number(item.message_type ?? 0) === 2) continue;
          const chat = String(item.from_user_id ?? ''); const parsed = weixinContent(item);
          if (!chat || !parsed.text && !parsed.files.length) continue;
          const contextToken = String(item.context_token ?? '');
          if (contextToken) { this.contextTokens.set(chat, contextToken); this.contextTokenAt.set(chat, Date.now()); await this.writeState(); }
          await this.onInbound({ provider: 'wechat', runtimeChannel: 'weixin', chatId: chat, senderId: chat, text: parsed.text, messageId: String(item.message_id ?? item.client_id ?? ''), threadKey: chat, timestamp: new Date(Number(item.create_time_ms ?? Date.now())).toISOString(), metadata: { ...(contextToken ? { contextToken } : {}) }, raw: item }, parsed.files.length ? async () => Promise.all(parsed.files.map(file => downloadWeixinMedia(file, this.fetchImpl))) : undefined);
        }
      } catch (error) { if (!this.stopped) { console.warn('WeChat receive loop failed', error); await new Promise(resolve => setTimeout(resolve, 1500)); } }
    }
  }
  private async readState() {
    const file = this.stateFile; if (!file) return;
    try {
      const state = JSON.parse(await readFile(file, "utf8"));
      this.cursor = String(state.cursor ?? "");
      if (state.baseUrl && !this.config.baseUrl) this.config.baseUrl = String(state.baseUrl);
      for (const [chat, token] of Object.entries(state.contextTokens ?? {})) {
        if (typeof token === "string" && token) this.contextTokens.set(chat, token);
      }
      for (const [chat, timestamp] of Object.entries(state.contextTokenTimestamps ?? {})) {
        if (typeof timestamp === "number" && Number.isFinite(timestamp)) this.contextTokenAt.set(chat, timestamp);
      }
    } catch { /* MemMate treats the persisted polling cursor as an optional cache. */ }
  }
  private async writeState() {
    const file = this.stateFile; if (!file) return;
    const state = JSON.stringify({ cursor: this.cursor, baseUrl: this.baseUrl, contextTokens: Object.fromEntries(this.contextTokens), contextTokenTimestamps: Object.fromEntries(this.contextTokenAt) });
    // Polling and scheduled sends both update this cache; keep their writes in order.
    this.stateWrites = this.stateWrites.then(async () => {
      try { await mkdir(join(file, ".."), { recursive: true }); await writeFile(file, state, "utf8"); } catch { /* Cache failures must not stop polling. */ }
    });
    await this.stateWrites;
  }
}

class IMessageConnector extends BaseConnector {
  private timer?: NodeJS.Timeout; private lastRowId = 0;
  constructor(inbound: Inbound) { super(inbound, fetch); }
  async start() {
    if (!imessageEnabled) throw new Error("iMessage is available only on macOS");
    this.active = true; this.lastRowId = await this.queryLastRowId(); this.timer = setInterval(() => void this.poll(), 2500);
  }
  async stop() { if (this.timer) clearInterval(this.timer); this.timer = undefined; this.active = false; }
  async send(m: ImOutboundMessage) { checkMessageDelivery(); if(m.media?.length)throw Error("iMessage does not support file delivery in this connector"); await execFileAsync("osascript", ["-e", `on run argv\ntell application "Messages"\nset s to 1st service whose service type is iMessage\nset b to buddy (item 1 of argv) of s\nsend (item 2 of argv) to b\nend tell\nend run`, chatId(m), m.text]); }
  private async poll() {
    try {
      const query = `SELECT message.ROWID, message.text, message.date, handle.id, chat.guid FROM message JOIN handle ON message.handle_id=handle.ROWID LEFT JOIN chat_message_join ON chat_message_join.message_id=message.ROWID LEFT JOIN chat ON chat.ROWID=chat_message_join.chat_id WHERE message.is_from_me=0 AND message.ROWID>${this.lastRowId} ORDER BY message.ROWID ASC LIMIT 50;`;
      const result = await execFileAsync("sqlite3", ["-json", join(homedir(), "Library/Messages/chat.db"), query]);
      const rows = JSON.parse(result || "[]") as Array<Record<string, any>>;
      for (const row of rows) { this.lastRowId = Math.max(this.lastRowId, Number(row.ROWID)); if (!row.text || (!row.id && !row.guid)) continue; this.onInbound({ provider: "imessage", runtimeChannel: "imessage", chatId: String(row.id ?? row.guid), conversationId: String(row.guid ?? row.id), senderId: String(row.id ?? ""), text: String(row.text), messageId: String(row.ROWID), timestamp: new Date(Number(row.date) / 1_000_000 + 978307200000).toISOString(), raw: row }); }
    } catch { /* Full Disk Access may be required; the connection status remains inspectable. */ }
  }
  private async queryLastRowId() { return Number(await execFileAsync("sqlite3", [join(homedir(), "Library/Messages/chat.db"), "SELECT COALESCE(MAX(ROWID),0) FROM message;"])) || 0; }
}

function execFileAsync(command: string, args: string[]) { return new Promise<string>((resolve, reject) => execFile(command, args, { timeout: 15_000, maxBuffer: 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout.trim()))); }
export const IM_CHANNEL_DEFINITIONS = definitions;
export const IM_CHANNEL_RUNTIME_MAP = runtimeMap;
export function createImGateway(options?: ImGatewayOptions) { return new ImGateway(options); }

export type { ChannelProvider, ChannelRuntime, ChannelStatus } from "./gateway-contracts.js";
