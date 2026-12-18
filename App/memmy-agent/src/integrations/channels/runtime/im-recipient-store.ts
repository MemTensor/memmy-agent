// MemMate main 736b9c212, im-channel-store.ts. Memmy binds local storage by account ID.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ChannelProviderSchema } from "@memmy/local-api-contracts";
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
