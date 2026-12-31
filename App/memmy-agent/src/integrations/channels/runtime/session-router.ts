import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { ChannelProviderSchema, type ChannelProvider } from "@memmy/local-api-contracts";
import type { ImInboundRoute, ImOutboundMessage } from "./messages.js";
import { ImRecipientStore, migrateLegacyRecipients, type StoredImRecipient } from "./im-recipient-store.js";
import { InboundMessage, OutboundMessage } from "../../../core/runtime-messages/index.js";
import { SessionManager, type Session } from "../../../core/session/manager.js";
import { createLocalCredentialEncryption } from "./credential-encryption.js";

// MemMate main 736b9c212, im-agent-router.ts.
/** P0: an IM chat starts a new Session after `/new` or a gap of at least 60 minutes. */
export const IM_SESSION_IDLE_MS = 60 * 60 * 1000;
const CHANNEL_LABELS: Record<ChannelProvider, string> = {
  wechat: "WeChat", feishu: "Feishu", dingtalk: "DingTalk", wecom: "WeCom",
  telegram: "Telegram", discord: "Discord", imessage: "iMessage",
};
const NEW_SESSION_REPLY = "A new session has started. Following messages will use the new conversation.";
export function isNewSessionCommand(text: string): boolean {
  return /^\/new(?:@\S+)?$/iu.test(text.trim());
}

const bindingSchema = z.object({
  sessionId: z.string().min(1),
  lastInboundAt: z.number().finite().optional(),
  direct: z.boolean().optional(),
});
type Binding = z.infer<typeof bindingSchema>;

export class ImSessionRouter {
  readonly #owners = new Map<ChannelProvider, StoredImRecipient>();
  readonly #wecomNewSessionReplies = new Set<string>();
  #ownerKey: string | null = null;
  #store: ImRecipientStore | null = null;
  readonly #routes = new Map<string, Binding>();
  readonly #inFlight = new Map<string, Promise<InboundMessage | null>>();
  #loaded = false;
  readonly #file: string;
  constructor(private readonly sessions: SessionManager, private readonly now = Date.now,
    private readonly createSession: (key: string) => Session | Promise<Session> = key => sessions.getOrCreate(key),
    private readonly accountId: () => string = () => "") {
    this.#file = path.join(sessions.root, "im-channels", "routes.local.bin");
  }

  scheduleRecipient(provider: string): string | null {
    return this.scheduleRoute(provider)?.chatId ?? null;
  }

  scheduleRoute(provider: string): StoredImRecipient | null {
    const account = this.accountId();
    if (!account) return null;
    this.#bindOwner(account);
    const channel = ChannelProviderSchema.safeParse(provider);
    return channel.success ? this.#owners.get(channel.data) ?? null : null;
  }

  async sendToOwner(
    provider: ChannelProvider, text: string, send: (message: ImOutboundMessage) => Promise<void>,
  ): Promise<void> {
    const account = this.accountId();
    if (!account) throw new Error("IM router owner changed");
    this.#bindOwner(account);
    const route = this.#owners.get(provider);
    if (!route) {
      const label = CHANNEL_LABELS[provider];
      throw new Error(`No message from you has been received by the bot in ${label}, so the push recipient is unknown. Send the bot a message in ${label} first.`);
    }
    await send({
      provider: route.provider, chatId: route.chatId, conversationId: route.chatId, text,
      ...(route.provider === "wecom" ? { wecomProactive: true } : {}),
      ...(route.threadKey ? { threadKey: route.threadKey } : {}),
      ...(route.metadata ? { metadata: route.metadata } : {}),
    });
  }

  #bindOwner(account: string): void {
    if (account === this.#ownerKey) return;
    this.#load();
    this.#owners.clear();
    this.#wecomNewSessionReplies.clear();
    this.#ownerKey = account;
    this.#store = new ImRecipientStore(this.sessions.root, account);
    for (const saved of Object.values(this.#store.loadRecipients())) this.#owners.set(saved.provider, saved);
  }

  #rememberOwner(route: StoredImRecipient): void {
    this.#owners.set(route.provider, route);
    this.#store!.saveRecipients(Object.fromEntries(this.#owners));
  }

  route(
    message: InboundMessage, reply: (message: OutboundMessage) => Promise<void>,
    direct?: boolean, imRoute?: ImInboundRoute | null,
  ): Promise<InboundMessage | null> {
    const provider = message.channel === "weixin" ? "wechat" : message.channel;
    const chatId = message.chatId || message.metadata.conversationId || message.senderId || "";
    const sessionThread = message.metadata.message_thread_id ?? message.metadata.thread_id ?? message.sessionKeyOverride ?? "";
    const legacyKey = `${provider}\u0000${chatId}\u0000${sessionThread}`;
    const accountId = this.accountId();
    const channel = ChannelProviderSchema.safeParse(provider);
    const route = channel.success && imRoute !== null ? recipientRoute(channel.data, message, imRoute) : null;
    const key = accountId ? `${accountId}\u0000${legacyKey}` : legacyKey;
    const previous = this.#inFlight.get(key) ?? Promise.resolve(null);
    const current = previous.catch(() => null).then(() => this.#handle(key, legacyKey, accountId, message, reply, direct, route));
    this.#inFlight.set(key, current);
    void current.finally(() => {
      if (this.#inFlight.get(key) === current) this.#inFlight.delete(key);
    }).catch(() => {});
    return current;
  }

  #isLive(sessionId: string): boolean { return this.sessions.get(sessionId) !== null; }
  #now(): number { return this.now(); }

  async #handle(
    key: string, legacyKey: string, accountId: string, message: InboundMessage,
    reply: (message: OutboundMessage) => Promise<void>, direct: boolean | undefined, route: StoredImRecipient | null,
  ): Promise<InboundMessage | null> {
    if (message.internal) return message;
    const chatId = message.chatId || route?.chatId;
    if ((!message.content.trim() && !message.media.length) || !chatId || accountId !== this.accountId()) return null;
    this.#load();
    // Older bindings were shared across accounts; migrate only a proven owner.
    if (accountId && !this.#routes.has(key)) {
      const legacy = this.#routes.get(legacyKey);
      if (legacy && this.sessions.get(legacy.sessionId)?.metadata.modelSelection?.ownerAccountId === accountId) {
        this.#routes.set(key, legacy);
        this.#routes.delete(legacyKey);
      }
    }
    const resetSession = isNewSessionCommand(message.content) && !message.media.length;
    const botId = route?.metadata?.botId;
    const messageId = message.metadata.message_id ?? message.metadata.messageId;
    const resetKey = resetSession && route?.provider === "wecom" && typeof botId === "string" && messageId
      ? JSON.stringify([botId, route.chatId, messageId]) : undefined;
    if (accountId && route) {
      this.#bindOwner(accountId);
      if (resetKey && this.#wecomNewSessionReplies.has(resetKey)) return null;
      this.#rememberOwner(route);
    }
    const now = this.#now();
    if (resetSession) {
      this.#routes.delete(key);
      this.#save();
      if (accountId && resetKey) this.#wecomNewSessionReplies.add(resetKey);
      await reply(new OutboundMessage({ channel: message.channel, chatId,
        content: NEW_SESSION_REPLY, metadata: message.metadata }));
      return null;
    }
    const binding = this.#routes.get(key);
    let sessionId = binding && this.#isLive(binding.sessionId) && now - (binding.lastInboundAt ?? now) < IM_SESSION_IDLE_MS ? binding.sessionId : undefined;
    if (!sessionId) {
      sessionId = `${message.channel}:${randomUUID()}`;
      const session = await this.createSession(sessionId);
      session.metadata.imRoute = { channel: message.channel, chatId };
      this.sessions.save(session, { fsync: true });
    }
    this.#routes.set(key, { sessionId, lastInboundAt: now, direct });
    this.#save();
    message.sessionKeyOverride = sessionId;
    return message;
  }

  #load(): void {
    if (this.#loaded) return;
    if (existsSync(this.#file)) {
      const value = createLocalCredentialEncryption(this.sessions.root).decryptString(readFileSync(this.#file));
      const data = JSON.parse(value);
      const routes = z.record(z.string(), bindingSchema).parse(data.version === 2 || data.version === 3 ? data.routes : data);
      for (const [key, binding] of Object.entries(routes)) this.#routes.set(key, binding);
      if (data.version !== 3) {
        const recipients = data.version === 2 ? data.recipients : this.#legacyRecipients();
        migrateLegacyRecipients(this.sessions.root, recipients, this.#routes);
        this.#save();
      }
    }
    this.#loaded = true;
  }

  // Before v2 only live, account-scoped direct bindings were valid recipients.
  #legacyRecipients() {
    const recipients: Record<string, unknown> = {};
    for (const [key, binding] of this.#routes) {
      const [owner, provider, chatId, threadKey] = key.split("\u0000");
      if (!owner || !provider || !chatId || threadKey === undefined) continue;
      if (!binding.direct || !this.#isLive(binding.sessionId)) continue;
      recipients[key] = { chatId, threadKey: threadKey || undefined, metadata: {} };
    }
    return recipients;
  }

  #save(): void {
    mkdirSync(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    const encrypted = createLocalCredentialEncryption(this.sessions.root).encryptString(JSON.stringify({
      version: 3, routes: Object.fromEntries(this.#routes),
    }));
    const temporary = `${this.#file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, encrypted, { mode: 0o600 });
      renameSync(temporary, this.#file);
    } finally { rmSync(temporary, { force: true }); }
  }
}

function recipientRoute(provider: ChannelProvider, message: InboundMessage, imRoute?: ImInboundRoute): StoredImRecipient | null {
  const source = imRoute ?? message.metadata;
  const chatId = (imRoute ? imRoute.chatId : message.chatId) || source.conversationId || message.senderId;
  if (!chatId) return null;
  const threadKey = imRoute ? imRoute.threadKey
    : message.metadata.threadKey ?? message.metadata.message_thread_id ?? message.metadata.thread_id ?? message.metadata.root_id;
  const metadata = { ...(imRoute ? imRoute.metadata : message.metadata) };
  if (!imRoute) {
    // Legacy channels put envelope fields on metadata. Do not reply to the inbound message.
    for (const key of ["message_id", "messageId", "wantsStream", "threadKey", "message_thread_id", "thread_id"]) delete metadata[key];
  }
  return {
    provider, chatId, ...(threadKey ? { threadKey: String(threadKey) } : {}),
    ...(imRoute?.metadata || Object.keys(metadata).length ? { metadata } : {}),
  };
}
