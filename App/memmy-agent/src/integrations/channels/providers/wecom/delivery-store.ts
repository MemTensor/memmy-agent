import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { createLocalCredentialEncryption } from "../../runtime/credential-encryption.js";
import { StoredWecomReplySchema, type WecomReplyStore, type StoredWecomReply } from "./reply-store.js";
import type { ImOutboundMessage } from "../../runtime/messages.js";

const pendingSchema = z.object({
  key: z.string().min(1),
  message: z.object({
    provider: z.literal("wecom"), chatId: z.string().min(1), text: z.string(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    media: z.array(z.object({ url: z.string(), type: z.string().optional(), name: z.string().optional() })).optional(),
  }),
});

/** Memmy's runtime owns its data directory; reuse MemMate's encrypted receipt format. */
export class WecomDeliveryStore implements WecomReplyStore {
  private readonly encryption;
  private readonly directory: string;
  constructor(root: string, botId: string) {
    this.encryption = createLocalCredentialEncryption(root);
    this.directory = path.join(root, "im-channels", "wecom-replies", createHash("sha256").update(botId).digest("hex"));
  }
  private file(key: string, kind: "receipt" | "message"): string {
    return path.join(this.directory, `${createHash("sha256").update(key).digest("hex")}.${kind}.local.bin`);
  }
  private read(file: string): unknown {
    return JSON.parse(this.encryption.decryptString(readFileSync(file)));
  }
  private write(file: string, value: unknown): void {
    if (!this.encryption.isEncryptionAvailable()) throw Error("WeCom reply storage is unavailable.");
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, this.encryption.encryptString(JSON.stringify(value)), { mode: 0o600 });
      renameSync(temporary, file);
    } finally { rmSync(temporary, { force: true }); }
  }
  loadWecomReply(key: string): StoredWecomReply | undefined {
    const file = this.file(key, "receipt");
    return existsSync(file) ? z.object({ reply: StoredWecomReplySchema }).parse(this.read(file)).reply : undefined;
  }
  saveWecomReply(key: string, reply: StoredWecomReply): void {
    this.write(this.file(key, "receipt"), { reply: StoredWecomReplySchema.parse(reply) });
  }
  savePending(key: string, message: ImOutboundMessage): void {
    this.write(this.file(key, "message"), pendingSchema.parse({ key, message }));
  }
  removePending(key: string): void { rmSync(this.file(key, "message"), { force: true }); }
  listPending(): Array<{ key: string; message: ImOutboundMessage }> {
    if (!existsSync(this.directory)) return [];
    return readdirSync(this.directory).filter(name => name.endsWith(".message.local.bin"))
      .map(name => pendingSchema.parse(this.read(path.join(this.directory, name))));
  }
}
