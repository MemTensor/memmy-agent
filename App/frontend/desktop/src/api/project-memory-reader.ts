import type { ProjectRecallReference, ProjectRecallScope, RuntimeConfig } from "@memmy/local-api-contracts";
import { z } from "zod";
import { requestJson } from "./http.js";

const users = z.array(z.string()).nullish().transform((value) => value ?? []);
const text = z.string().nullish().transform((value) => value ?? "");
const source = z.object({
  user_id: z.union([z.string(), z.array(z.string())]).nullish(),
  agent_id: z.union([z.string(), z.array(z.string())]).nullish(),
  conversation_id: z.string().nullish(),
  conversation_key: z.string().nullish(),
  source_title: z.string().nullish(),
  source_session_id: z.string().nullish(),
  source_last_active_at: z.string().nullish(),
  source_shared: z.boolean().nullish(),
  message_id: z.string().nullish(),
  chat_time: z.string().nullish(),
  role: z.string().nullish(),
  quote: z.string().nullish(),
  content: z.string().nullish()
});
const sources = z.array(source).nullish().transform((value) => value ?? []);
const optionalText = z.string().nullish();
// The algorithm has used a few names for the same experience fields; accept both current and older shapes.
const card = z.object({
  task: optionalText, problem: optionalText, apply_conditions: optionalText, failed_attempt: optionalText,
  apply_steps: optionalText, why: optionalText, validation: optionalText, anchors: z.array(z.string()).nullish(),
  task_intent: optionalText, technical_context: optionalText, failed_shape: optionalText, principle: optionalText,
  intent: optionalText, conditions: optionalText, failed: optionalText, method: optionalText, reason: optionalText
}).partial().nullish().transform((raw) => {
  if (!raw) return null;
  const value = (input?: string | null) => input?.trim() ?? "";
  const result = {
    task: value(raw.task) || value(raw.task_intent) || value(raw.intent),
    problem: value(raw.problem),
    conditions: value(raw.apply_conditions) || value(raw.conditions) || value(raw.technical_context),
    failed: value(raw.failed_attempt) || value(raw.failed) || value(raw.failed_shape),
    method: value(raw.apply_steps) || value(raw.method) || value(raw.principle),
    why: value(raw.why) || value(raw.reason),
    validation: value(raw.validation),
    anchors: (raw.anchors ?? []).map((item) => item.trim()).filter(Boolean)
  };
  return Object.values(result).some((item) => Array.isArray(item) ? item.length : item) ? result : null;
});
const entry = z.object({
  id: text, content: z.string(), time: text, user_ids: users, reason: text,
  sources: z.array(source).nullish(), source: source.nullish(), change_source: source.nullish(),
  ...source.pick({ conversation_id: true, conversation_key: true, source_title: true }).shape
});
const experience = entry.extend({
  card, task_intent: text, exp_status: text, lifecycle: text,
  confidence: z.number().nullish(), version: z.number().nullish()
});
const decision = entry.extend({
  subject: z.string().trim().nullish(),
  history: z.array(entry).nullish().transform((value) => value ?? []),
  conflicts: z.array(entry).nullish().transform((value) => value ?? [])
});
const sourceMessage = z.object({
  role: z.string(),
  content: z.string().or(z.array(z.unknown())).nullish(),
  chat_time: text,
  is_tool_call: z.boolean().nullish(),
  message_id: z.string().nullish(),
  id: z.string().nullish()
});
const sourceMessages = z.object({ message_detail_list: z.array(sourceMessage) });
const topic = z.object({
  id: z.string(), project_id: z.string(), topic_name: z.string(),
  topic_summary: text, topic_description: text, update_time: text,
  decisions: z.array(decision), experiences: z.array(experience), timeline: z.array(entry),
  sources
});
const preview = topic.extend({
  decisions: topic.shape.decisions.optional(),
  experiences: topic.shape.experiences.optional(),
  timeline: topic.shape.timeline.optional()
});
const page = z.object({
  topics: z.array(preview), total: z.number().int().nonnegative(), space_bound: z.boolean().optional()
});
const versions = page.extend({ topics: z.array(topic.pick({ id: true, project_id: true, update_time: true })) });

export type MemorySource = z.infer<typeof source>;
export type SourceMessage = z.infer<typeof sourceMessage>;
export type MemoryEntry = z.infer<typeof entry>;
export type MemoryExperience = z.infer<typeof experience>;
export type MemoryTopic = z.infer<typeof topic>;
export type MemoryTopicPreview = z.infer<typeof preview>;
export const MEMORY_TOPIC_PAGE_SIZE = 20;

export function createProjectMemoryReader(config: RuntimeConfig, projectId: string) {
  const params = new URLSearchParams({ project_id: projectId });
  const listPath = (pageNumber: number) => `/api/project-memory/topics?${params}&page=${pageNumber}&size=${MEMORY_TOPIC_PAGE_SIZE}`;
  return {
    async versions(pageNumber: number, signal: AbortSignal) {
      const result = await requestJson({ config, schema: versions, init: { signal }, path: listPath(pageNumber) + "&view=versions" });
      if (result.topics.some((item) => item.project_id !== projectId)) throw new Error("Project mismatch");
      return result;
    },
    async list(pageNumber: number, signal: AbortSignal) {
      const result = await requestJson({ config, schema: page, init: { signal },
        path: listPath(pageNumber) });
      if (result.topics.some((item) => item.project_id !== projectId)) throw new Error("Project mismatch");
      return result;
    },
    async detail(id: string, signal: AbortSignal) {
      const result = await requestJson({ config, schema: topic, init: { signal },
        path: `/api/project-memory/topics/${encodeURIComponent(id)}?${params}` });
      if (result.project_id !== projectId || result.id !== id) throw new Error("Topic mismatch");
      return result;
    },
    async removeTopic(id: string) {
      return requestJson({ config, schema: z.object({ ok: z.literal(true) }), init: { method: "DELETE" },
        path: `/api/project-memory/topics/${encodeURIComponent(id)}?${params}` });
    },
    async messages(conversationId: string, signal: AbortSignal) {
      const result = await requestJson({ config, schema: sourceMessages, init: { signal },
        path: "/api/project-memory/get/message", body: { project_id: projectId, conversation_id: conversationId } });
      return result.message_detail_list;
    },
  };
}

export type ProjectMemoryReader = ReturnType<typeof createProjectMemoryReader>;

export interface ProjectRecallDetail {
  title?: string;
  content: string;
  updatedAt?: string;
}

const recallItem = z.object({
  project_id: z.string(), memory_id: z.string(), kind: z.string(), content: z.unknown(), chat_time: z.string().nullish()
});
export const projectRecallKinds = {
  topics: "topic", decisions: "decision", experiences: "experience", timelines: "timeline",
  episodes: "episode", messages: "message"
} satisfies Record<ProjectRecallReference["kind"], string>;

export async function readProjectRecallItem(
  config: RuntimeConfig, scope: ProjectRecallScope, reference: ProjectRecallReference, signal?: AbortSignal
): Promise<ProjectRecallDetail> {
  const item = await requestJson({ config, schema: recallItem, path: "/api/project-memory/read", init: { signal }, body: {
    source: scope.source, conversation_id: scope.sessionId, turn_id: scope.turnId,
    project_id: reference.projectId, memory_id: reference.id,
    ...(reference.kind === "messages" && scope.query && scope.query.length <= 8192 ? { recall_query: scope.query } : {})
  } });
  if (item.project_id !== reference.projectId || item.memory_id !== reference.id || item.kind !== projectRecallKinds[reference.kind]) {
    throw new Error("Project recall item mismatch");
  }
  const value = item.content;
  const data = record(value);
  const card = record(data.card);
  const title = readableText(data.topic_name) || readableText(data.title) || readableText(card.task);
  const texts = [
    Array.isArray(value) || typeof value === "string" ? value : data.content,
    data.topic_summary, data.topic_description, data.summary, data.episode_text, data.reason, data.latest_progress,
    data.task_intent, card.problem, card.apply_conditions, card.apply_steps, card.failed_attempt, card.why, card.validation
  ].map(readableText).filter(Boolean);
  return {
    title: title || undefined,
    content: [...new Set(texts)].join("\n\n"),
    updatedAt: readableText(data.update_time ?? data.updated_at ?? data.chat_time ?? data.time ?? item.chat_time) || undefined
  };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function readableText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (!Array.isArray(value)) return "";
  return value.flatMap(block => {
    const text = typeof block === "string" ? block : record(block).text;
    return typeof text === "string" && text.trim() ? [text.trim()] : [];
  }).join("\n");
}
