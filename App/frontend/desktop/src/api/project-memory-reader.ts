import type { RuntimeConfig } from "@memmy/local-api-contracts";
import { z } from "zod";
import { requestJson } from "./http.js";

const users = z.array(z.string()).nullish().transform((value) => value ?? []);
const text = z.string().nullish().transform((value) => value ?? "");
const entry = z.object({ id: text, content: z.string(), time: text, user_ids: users, reason: text });
const decision = entry.extend({
  history: z.array(entry).nullish().transform((value) => value ?? []),
  conflicts: z.array(entry).nullish().transform((value) => value ?? [])
});
const topic = z.object({
  id: z.string(), project_id: z.string(), topic_name: z.string(),
  topic_summary: text, topic_description: text, update_time: text,
  decisions: z.array(decision), experiences: z.array(entry), timeline: z.array(entry),
  sources: z.array(z.object({
    user_id: z.union([z.string(), z.array(z.string())]).nullish(),
    agent_id: z.union([z.string(), z.array(z.string())]).nullish(),
    source_session_id: z.string().nullish(),
    source_title: z.string().nullish()
  })).nullish().transform((value) => value ?? [])
});
const preview = topic.extend({
  decisions: topic.shape.decisions.optional(),
  experiences: topic.shape.experiences.optional(),
  timeline: topic.shape.timeline.optional()
});
const page = z.object({
  topics: z.array(preview), total: z.number().int().nonnegative(), space_bound: z.boolean().optional()
});

export type MemoryEntry = z.infer<typeof entry>;
export type MemoryTopic = z.infer<typeof topic>;
export type MemoryTopicPreview = z.infer<typeof preview>;
export const MEMORY_TOPIC_PAGE_SIZE = 20;

export function createProjectMemoryReader(config: RuntimeConfig, projectId: string) {
  const params = new URLSearchParams({ project_id: projectId });
  return {
    async list(pageNumber: number, signal: AbortSignal) {
      const result = await requestJson({ config, schema: page, init: { signal },
        path: `/api/project-memory/topics?${params}&page=${pageNumber}&size=${MEMORY_TOPIC_PAGE_SIZE}` });
      if (result.topics.some((item) => item.project_id !== projectId)) throw new Error("Project mismatch");
      return result;
    },
    async detail(id: string, signal: AbortSignal) {
      const result = await requestJson({ config, schema: topic, init: { signal },
        path: `/api/project-memory/topics/${encodeURIComponent(id)}?${params}` });
      if (result.project_id !== projectId || result.id !== id) throw new Error("Topic mismatch");
      return result;
    }
  };
}

export type ProjectMemoryReader = ReturnType<typeof createProjectMemoryReader>;
