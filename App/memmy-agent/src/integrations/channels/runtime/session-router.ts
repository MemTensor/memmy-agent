import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { InboundMessage, OutboundMessage } from "../../../core/runtime-messages/index.js";
import { SessionManager, type Session } from "../../../core/session/manager.js";
import { createLocalCredentialEncryption } from "./credential-encryption.js";

// Session policy copied from ClawForce-Desktop main 13267488c9ec6a6180e180e350c0397c76a8e05d, im-agent-router.ts.
/** P0: an IM chat starts a new Session after `/new` or a gap of at least 60 minutes. */
export const IM_SESSION_IDLE_MS = 60 * 60 * 1000;
const NEW_SESSION_REPLY = "A new session has started. Following messages will use the new conversation.";
export function isNewSessionCommand(text: string): boolean {
  return /^\/new(?:@\S+)?$/iu.test(text.trim());
}

const recipientSchema = z.object({
  chatId: z.string().min(1),
  threadKey: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()),
});
type Recipient = z.infer<typeof recipientSchema>;

const bindingSchema = z.object({
  sessionId: z.string().min(1),
  lastInboundAt: z.number().finite().optional(),
  direct: z.boolean().optional(),
});
type Binding = z.infer<typeof bindingSchema>;

export class ImSessionRouter {
  readonly #recipients = new Map<string, Recipient>();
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

  // Kept independently of the active session, including after /new or idle expiry.
  scheduleRoute(provider: string): Recipient | null {
    this.#load();
    const account = this.accountId();
    if (!account) return null;
    const prefix = `${account}\u0000${provider}\u0000`;
    const recipients = [...this.#recipients].filter(([key]) => key.startsWith(prefix));
    // An ambiguous private recipient must never be guessed from a group message.
    return recipients.length === 1 ? recipients[0][1] : null;
  }

  route(message: InboundMessage, reply: (message: OutboundMessage) => Promise<void>, direct?: boolean): Promise<InboundMessage | null> {
    const provider = message.channel === "weixin" ? "wechat" : message.channel;
    const chatId = message.chatId || message.senderId || "";
    const threadKey = message.metadata.message_thread_id ?? message.metadata.thread_id ?? message.sessionKeyOverride ?? "";
    const legacyKey = `${provider}\u0000${chatId}\u0000${threadKey}`;
    const accountId = this.accountId();
    const key = accountId ? `${accountId}\u0000${legacyKey}` : legacyKey;
    const previous = this.#inFlight.get(key) ?? Promise.resolve(null);
    const current = previous.catch(() => null).then(() => this.#handle(key, legacyKey, accountId, message, reply, direct));
    this.#inFlight.set(key, current);
    void current.finally(() => {
      if (this.#inFlight.get(key) === current) this.#inFlight.delete(key);
    }).catch(() => {});
    return current;
  }

  #isLive(sessionId: string): boolean { return this.sessions.get(sessionId) !== null; }
  #now(): number { return this.now(); }

  async #handle(key: string, legacyKey: string, accountId: string, message: InboundMessage, reply: (message: OutboundMessage) => Promise<void>, direct?: boolean): Promise<InboundMessage | null> {
    if (message.internal) return message;
    if ((!message.content.trim() && !message.media.length) || !message.chatId) return null;
    this.#load();
    // Older bindings were shared across accounts; migrate only a proven owner.
    if (accountId && !this.#routes.has(key)) {
      const legacy = this.#routes.get(legacyKey);
      if (legacy && this.sessions.get(legacy.sessionId)?.metadata.modelSelection?.ownerAccountId === accountId) {
        this.#routes.set(key, legacy);
        this.#routes.delete(legacyKey);
      }
    }
    if (direct && accountId) {
      const [provider, chatId, threadKey] = legacyKey.split("\u0000");
      const metadata = Object.fromEntries(["botId", "robotCode", "sessionWebhook", "conversationType", "chatType", "threadKey"]
        .filter(field => message.metadata[field] != null).map(field => [field, message.metadata[field]]));
      this.#recipients.set(`${accountId}\u0000${provider}\u0000${chatId}`, {
        chatId, threadKey: String(message.metadata.threadKey ?? threadKey ?? "") || undefined, metadata,
      });
    }
    const resetSession = isNewSessionCommand(message.content) && !message.media.length;
    const now = this.#now();
    if (resetSession) {
      this.#routes.delete(key);
      this.#save();
      await reply(new OutboundMessage({ channel: message.channel, chatId: message.chatId,
        content: NEW_SESSION_REPLY, metadata: message.metadata }));
      return null;
    }
    const binding = this.#routes.get(key);
    let sessionId = binding && this.#isLive(binding.sessionId) && now - (binding.lastInboundAt ?? now) < IM_SESSION_IDLE_MS ? binding.sessionId : undefined;
    if (!sessionId) {
      sessionId = `${message.channel}:${randomUUID()}`;
      const session = await this.createSession(sessionId);
      session.metadata.imRoute = { channel: message.channel, chatId: message.chatId };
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
      const routes = z.record(z.string(), bindingSchema).parse(data.version === 2 ? data.routes : data);
      if (data.version === 2) {
        const recipients = z.record(z.string(), recipientSchema).parse(data.recipients);
        for (const [key, recipient] of Object.entries(recipients)) this.#recipients.set(key, recipient);
      }
      for (const [key, binding] of Object.entries(routes)) {
        this.#routes.set(key, binding);
        if (data.version === 2 || !binding.direct || !this.#isLive(binding.sessionId)) continue;
        const [owner, provider, chatId, threadKey] = key.split("\u0000");
        if (owner && provider && chatId && threadKey !== undefined) {
          this.#recipients.set([owner, provider, chatId].join("\u0000"), { chatId, threadKey: threadKey || undefined, metadata: {} });
        }
      }
    }
    this.#loaded = true;
  }

  #save(): void {
    mkdirSync(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    const encrypted = createLocalCredentialEncryption(this.sessions.root).encryptString(JSON.stringify({
      version: 2, routes: Object.fromEntries(this.#routes), recipients: Object.fromEntries(this.#recipients),
    }));
    const temporary = `${this.#file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, encrypted, { mode: 0o600 });
      renameSync(temporary, this.#file);
    } finally { rmSync(temporary, { force: true }); }
  }
}
