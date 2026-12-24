import { z } from "zod";

export const StoredWecomReplySchema = z.object({
  botId: z.string(), chatId: z.string(),
  callback: z.object({ reqId: z.string(), at: z.number() }).optional(),
  chunks: z.array(z.object({ id: z.string(), at: z.number(), closed: z.boolean(),
    final: z.enum(["unknown", "delivered", "expired"]).optional() })),
  textRejection: z.number().int().optional(),
  parts: z.record(z.string(), z.union([z.enum(["unknown", "delivered"]), z.number().int()]))
});
export type StoredWecomReply = z.infer<typeof StoredWecomReplySchema>;

export interface WecomReplyStore {
  loadWecomReply(turnKey: string): StoredWecomReply | undefined;
  saveWecomReply(turnKey: string, reply: StoredWecomReply): void;
}
