import { z } from "zod";

export const id = z.string().trim().min(1).max(1024);
export const message = z.object({
  role: z.enum(["user", "assistant", "tool", "system"]), content: z.string(), chat_time: z.iso.datetime({ offset: true }).optional(),
  tool_call_id: id.optional(),
  tool_calls: z.array(z.object({ id, type: z.literal("function"), function: z.object({ name: id, arguments: z.string() }) })).nonempty().optional(),
  message_id: id.optional(), role_id: id.optional(), role_name: id.optional()
}).strict();

export type LinkedMemoryTurn = { id: string; messages: z.infer<typeof message>[]; images?: string[] };
