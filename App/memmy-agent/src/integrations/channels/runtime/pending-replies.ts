import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { getDataDir } from "../../../config/paths.js";
import { OutboundMessage } from "../../../core/runtime-messages/index.js";
import { createLocalCredentialEncryption } from "./credential-encryption.js";

const entrySchema = z.object({
  key: z.string(), identity: z.string(),
  message: z.object({ channel: z.string(), chatId: z.string(), content: z.string(),
    metadata: z.record(z.string(), z.unknown()), media: z.array(z.string()), buttons: z.array(z.array(z.string())),
    replyTo: z.string().nullable() }),
});
type Entry = z.infer<typeof entrySchema>;

/** MemMate rechecks unfinished delivery on host snapshots; Memmy uses outbound runtime events. */
export class PendingImReplies {
  private entries?: Map<string, Entry>;
  private root?: string;
  private load(): Map<string, Entry> {
    if (this.entries) return this.entries;
    this.root = getDataDir();
    const file = path.join(this.root, "im-channels", "pending-replies.local.bin");
    const values = existsSync(file) ? z.array(entrySchema).parse(JSON.parse(
      createLocalCredentialEncryption(this.root).decryptString(readFileSync(file)))) : [];
    return this.entries = new Map(values.map(entry => [entry.key, entry]));
  }
  static identity(config: unknown): string {
    return createHash("sha256").update(JSON.stringify(config)).digest("hex");
  }
  static key(message: OutboundMessage): string | undefined {
    const metadata = message.metadata;
    const turn = metadata?.streamId ?? metadata?.turnId ?? metadata?.message_id ?? metadata?.originMessageId;
    if (!turn || metadata?.agentProgress || metadata?.reasoning || metadata?.reasoningDelta || metadata?.reasoningEnd ||
      metadata?.streamed || (metadata?.streamDelta && !metadata?.streamEnd)) return undefined;
    return JSON.stringify([message.channel, message.chatId, turn]);
  }
  list(): Entry[] { return [...this.load().values()]; }
  remember(message: OutboundMessage, config: unknown): void {
    const key = PendingImReplies.key(message);
    if (!key) return;
    const entry = entrySchema.parse({ key, identity: PendingImReplies.identity(config), message });
    this.load().set(key, entry); this.write();
  }
  forget(key: string | undefined): void {
    if (key && this.load().delete(key)) this.write();
  }
  private write(): void {
    const directory = path.join(this.root!, "im-channels");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, "pending-replies.local.bin");
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      const encrypted = createLocalCredentialEncryption(this.root!).encryptString(JSON.stringify([...this.entries!.values()]));
      writeFileSync(temporary, encrypted, { mode: 0o600 }); renameSync(temporary, file);
    } finally { rmSync(temporary, { force: true }); }
  }
}
