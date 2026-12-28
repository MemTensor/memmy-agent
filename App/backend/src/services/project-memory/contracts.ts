import { z } from "zod";
import { isAbsolute } from "node:path";
import { normalizeProjectImageUrl } from "@memmy/agent-source-core/project-image";
import { id, message } from "../../shared/project-memory-message.js";

export { id };
const folder = z.string().max(8192).refine(value => isAbsolute(value) && !value.includes("\0"), "Expected an absolute folder path");
export const project = z.object({ project_id: id });
export const topicDelete = project.extend({ topic_id: z.string().trim().min(1).max(128) }).strict();
export const conversationRead = project.extend({ conversation_id: id }).strict();
export const bindings = project.extend({ workspace_ids: z.array(id), folder_paths: z.array(folder) }).strict();
export const session = z.object({
  source: id, conversation_id: id, workspace_id: id.optional(), cwd: folder.optional(),
  native_conversation_id: id.optional(),
  workspace_roots: z.array(folder).optional()
});
export const codexHookSession = z.strictObject({
  conversation_id: id.refine(value => value !== "default" && !isAbsolute(value) && !value.includes("\0")),
  cwd: folder.optional()
});
export const codexHookPrompt = codexHookSession.extend({ turn_id: id, query: z.string().trim().min(1).max(8000) });
export const index = session.extend({ size: z.number().int().min(1).max(50).default(8) });
export const validateRecall = session.extend({ turn_ids: z.array(id).min(1).max(128) }).strict();
export const search = session.extend({
  turn_id: id, query: z.string().trim().min(1),
  limit: z.number().int().min(1).max(30).default(10),
  include_index: z.boolean().optional()
}).strict();
const imageUrl = z.string().transform((value, ctx) => {
  const url = normalizeProjectImageUrl(value);
  if (url) return url;
  ctx.addIssue({ code: "custom", message: "Expected an inline PNG, JPEG, GIF or WebP image" });
  return z.NEVER;
});
const userParts = z.array(z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text"), text: z.string() }),
  z.strictObject({ type: z.literal("image_url"), image_url: z.strictObject({ url: imageUrl }) })
])).nonempty().refine(parts => parts.some(part => part.type === "image_url" || part.text.trim()));
const addMessage = message.extend({ content: z.union([z.string(), userParts]) });
const validMessage = (m: z.infer<typeof addMessage>) => {
  if (Array.isArray(m.content)) return m.role === "user" && !m.tool_call_id && !m.tool_calls;
  if (m.role === "tool") return !!m.tool_call_id && !m.tool_calls;
  return !m.tool_call_id && (m.role === "assistant" && m.tool_calls ? true : !!m.content.trim() && !m.tool_calls);
};
export const sourceRead = z.object({
  message_id: id, source_path: z.string().regex(/^\/(?:content|tool_calls\/(?:0|[1-9]\d{0,7})\/function\/arguments)$/),
  start: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(8192).default(1024)
}).strict();
export type SourceRead = z.infer<typeof sourceRead>;
export const turnRead = session.extend({
  turn_id: id, memory_id: id, project_id: id.optional(), source_read: sourceRead.optional(),
  recall_query: z.string().trim().min(1).max(8192).optional()
});
export type TurnRead = z.infer<typeof turnRead>;
export const workspaceRead = z.object({
  source: id, conversation_id: id.optional(), turn_id: id.optional(), cwd: folder,
  memory_id: id, project_id: id.optional()
}).strict();
export type WorkspaceRead = z.infer<typeof workspaceRead>;
export const workspaceSearch = workspaceRead.pick({ source: true, conversation_id: true, cwd: true })
  .extend({ query: search.shape.query, limit: search.shape.limit }).strict();
export type WorkspaceSearch = z.infer<typeof workspaceSearch>;
export const add = session.extend({
  turn_id: id, submission_id: id, messages: z.array(addMessage.refine(validMessage, "Invalid project message")).nonempty(), domains: z.array(id).nonempty().optional()
}).strict();
export const manualAdd = z.object({
  source: id, conversation_id: id.optional(), cwd: folder, memory_id: id,
  chat_time: z.iso.datetime({ offset: true }), content: z.union([z.string().trim().min(1), userParts])
}).strict();
export const historyImport = session.extend({
  confirmed: z.literal(true), submission_id: id, project_ids: z.array(id).nonempty(),
  messages: z.array(message.extend({ chat_time: z.iso.datetime({ offset: true }), message_id: id }).refine(validMessage, "Invalid project message")).nonempty(),
  domains: z.array(id).nonempty().optional()
}).strict();
export type HistoryImport = z.infer<typeof historyImport>;
export const page = project.extend({ page: z.coerce.number().int().positive().default(1), size: z.coerce.number().int().min(1).max(50).default(20) });
export type Session = z.infer<typeof session>;
export type ProjectSearch = z.infer<typeof search>;
export type ProjectAdd = z.infer<typeof add>;
export type ManualProjectAdd = z.infer<typeof manualAdd>;
export type { LinkedMemoryTurn } from "../../shared/project-memory-message.js";
export const record = z.record(z.string(), z.unknown());
export const records = z.array(record);
