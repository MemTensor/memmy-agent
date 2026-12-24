// MemMate main 736b9c212, im-channel-store.ts. Memmy binds local storage by account ID.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ChannelProviderSchema, type ChannelProvider } from "@memmy/local-api-contracts";
import { z } from "zod";
import { createLocalCredentialEncryption } from "./credential-encryption.js";

const StoredRecipientsSchema = z.record(z.string().min(1), z.object({
  provider: ChannelProviderSchema,
  chatId: z.string().min(1),
  threadKey: z.string().min(1).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
}).strict());
export type StoredImRecipient = z.infer<typeof StoredRecipientsSchema>[string];

/** Closing a session must not forget the channel's most recent inbound route. */
export class ImRecipientStore {
  readonly #safeStorage;
  readonly #file: string;

  constructor(root: string, accountId: string) {
    this.#safeStorage = createLocalCredentialEncryption(root);
    const directory = createHash("sha256").update(accountId).digest("hex");
    this.#file = path.join(root, "im-channels", directory, "recipients.local.bin");
  }

  loadRecipients(): Record<string, StoredImRecipient> {
    if (!existsSync(this.#file)) return {};
    try {
      const raw = readFileSync(this.#file);
      if (!this.#safeStorage.isEncryptionAvailable()) return {};
      const decoded = this.#safeStorage.decryptString(raw);
      const parsed = StoredRecipientsSchema.safeParse(JSON.parse(decoded));
      return parsed.success ? parsed.data : {};
    } catch {
      return {};
    }
  }

  saveRecipients(recipients: Record<string, StoredImRecipient>): void {
    const value = StoredRecipientsSchema.parse(recipients);
    if (!this.#safeStorage.isEncryptionAvailable()) return;
    mkdirSync(path.dirname(this.#file), { recursive: true, mode: 0o700 });
    const temporary = `${this.#file}.tmp`;
    writeFileSync(temporary, this.#safeStorage.encryptString(`${JSON.stringify(value)}\n`), { mode: 0o600 });
    renameSync(temporary, this.#file);
  }
}

const legacyRecipientSchema = z.object({
  chatId: z.string().min(1),
  threadKey: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()),
});

// v1 keyed by thread and v2 by chat. Use the inbound clock for repeated contacts,
// never the order in which the encrypted object happened to be serialized.
export function migrateLegacyRecipients(
  root: string, value: unknown, routes: ReadonlyMap<string, { lastInboundAt?: number }>,
): void {
  const old = z.record(z.string(), legacyRecipientSchema).parse(value);
  type TimedRoute = { route: StoredImRecipient | null; at: number };
  const accounts = new Map<string, Map<ChannelProvider, TimedRoute>>();
  for (const [key, recipient] of Object.entries(old)) {
    const [account, provider] = key.split("\u0000");
    const channel = ChannelProviderSchema.safeParse(provider);
    if (!account || !channel.success) continue;
    const at = routes.get(key)?.lastInboundAt
      ?? routes.get(`${key}\u0000${recipient.threadKey ?? ""}`)?.lastInboundAt
      ?? routes.get(`${key}\u0000`)?.lastInboundAt ?? 0;
    const owners = accounts.get(account) ?? new Map<ChannelProvider, TimedRoute>();
    const previous = owners.get(channel.data);
    if (!previous || previous.at < at) {
      owners.set(channel.data, { at, route: { provider: channel.data, ...recipient } });
    } else if (previous.at === at) {
      // v2 had no timestamp for /new. A tie cannot identify which chat was last.
      previous.route = null;
    }
    accounts.set(account, owners);
  }
  for (const [account, owners] of accounts) {
    const store = new ImRecipientStore(root, account);
    const current = store.loadRecipients();
    for (const [provider, owner] of owners) {
      if (owner.route) current[provider] ??= owner.route;
    }
    store.saveRecipients(current);
  }
}
