// Development fixture for desktop project-memory integration. All data is process-local.
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import Fastify from "fastify";
import { PROJECT_MEMORY_MAX_REQUEST_BYTES } from "@memmy/agent-source-core/project-image";

export function createMockProjectGateway() {
  const app = Fastify({ bodyLimit: PROJECT_MEMORY_MAX_REQUEST_BYTES });
  const accounts = new Map();
  app.all("/api/memmy/project-memory/*", async (req, res) => {
    const bearer = req.headers.authorization;
    if (!bearer?.startsWith("Bearer ")) return res.code(401).send({ code: 401, message: "Sign in" });
    const owner = createHash("sha256").update(bearer).digest("hex");
    if (!accounts.has(owner)) accounts.set(owner, { submissions: new Map(), topics: [], windows: [], messages: [], tasks: new Map() });
    const state = accounts.get(owner);
    const [operation, id] = req.params["*"].split("/");
    const b = req.body ?? {}, q = req.query;
    const projects = b.project_ids ?? [];
    const visible = state.topics.filter(t => projects.includes(t.project_id));
    let data;
    switch (operation) {
      case "add": {
        const existing = state.submissions.get(b.submission_id);
        const digest = createHash("sha256").update(JSON.stringify(b)).digest("hex");
        if (existing && existing.digest !== digest) return res.code(409).send({ code: 409 });
        if (existing) { data = existing.data; break; }
        // Raw evidence and search results expose only the text portions of image messages.
        const messages = b.messages.map(m => Array.isArray(m.content)
          ? { ...m, content: m.content.filter(part => part.type === "text").map(part => part.text).join("\n") } : m);
        const first = messages[0], last = messages.at(-1);
        const topic = {
          project_id: projects[0], space_id: "space_" + projects[0],
          id: "topic_" + b.submission_id, topic_name: Array.from(first.content).slice(0, 20).join(""),
          topic_summary: Array.from(last.content).slice(0, 80).join(""), topic_description: "",
          decisions: [], experiences: [], timeline: [], create_time: first.chat_time, update_time: last.chat_time,
          sources: [{
            conversation_id: b.conversation_id ?? null,
            user_id: [...new Set(messages.filter(m => m.role === "user" && m.role_id).map(m => m.role_id))],
            agent_id: b.agent_id ?? null,
          }],
        };
        data = { task_id: "task_" + b.submission_id, status: "running" };
        state.topics.unshift(topic);
        state.messages.push(...messages.map(m => ({ ...m, project_id: projects[0], conversation_key: b.conversation_id })));
        const toolCalls = new Map(messages.flatMap(m => (m.tool_calls ?? []).map((call, index) => [call.id, { call, index, id: m.id }])));
        for (const m of messages) {
          if (!m.content || m.role === "system") continue;
          const tool = toolCalls.get(m.tool_call_id);
          state.windows.push({ project_id: projects[0], window_key: "w-" + m.id, conversation_key: b.conversation_id,
            content: tool ? `${tool.call.function.name} ${tool.call.function.arguments}\n${m.content}` : m.content,
            source_refs: [
              ...(tool && tool.call.function.arguments.length ? [{ message_id: tool.id, source_path: `/tool_calls/${tool.index}/function/arguments`,
                start: 0, end: Array.from(tool.call.function.arguments).length }] : []),
              { message_id: m.id, source_path: "/content", start: 0, end: Array.from(m.content).length }
            ], score: 1 });
        }
        state.tasks.set(data.task_id, {
          task_id: data.task_id,
          status: "completed",
          memory_views: { added: 0, updated: 1, deleted: 0, project: { memory_ids: [topic.id], open_episode_messages: 0 } },
        });
        state.submissions.set(b.submission_id, { digest, data });
        break;
      }
      case "submissions": data = state.submissions.get(id)?.data ?? { status: "not_accepted" }; break;
      case "status": data = state.tasks.get(id); break;
      case "index": data = { projects: projects.map(project_id => ({ project_id, topics: visible.filter(t => t.project_id === project_id).slice(0,b.size) })) }; break;
      case "search": {
        data = {
          project_mem: {
            topics: visible.filter(t => (t.topic_name + t.topic_summary).includes(b.query)).slice(0, b.limit)
              .map(t => ({
                id: t.id, project_id: t.project_id, space_id: t.space_id, topic_name: t.topic_name,
                topic_description: t.topic_description, content: t.topic_summary,
                create_time: t.create_time, update_time: t.update_time, relativity: 1,
                user_ids: [...new Set(t.sources.flatMap(s => s.user_id))],
                sources: t.sources.map(({ conversation_id }) => ({ conversation_id })),
              })),
            decisions: [], experiences: [], timelines: [], episodes: [],
            messages: state.messages.filter(m => projects.includes(m.project_id) &&
              m.role !== "system" && m.content?.includes(b.query)).slice(0, b.limit)
              .map(m => ({ project_id: m.project_id, conversation_id: m.conversation_key,
                message_id: m.id, content: m.content, relativity: 1 })),
          },
        };
        break;
      }
      case "topics": {
        if (id) data = state.topics.find(t => t.project_id === q.project_id && t.id === id);
        else {
          const topics = state.topics.filter(t => t.project_id === b.project_id);
          data = { topic_detail_list: topics.slice((b.page-1)*b.size,b.page*b.size), total: topics.length };
        }
        break;
      }
      case "read-message": {
        const message = state.messages.find(m => m.id === b.message_id && m.project_id === b.project_id && m.conversation_key === b.conversation_key);
        const tool = /^\/tool_calls\/(\d+)\/function\/arguments$/.exec(b.source_path);
        const value = b.source_path === "/content" ? message?.content : tool ? message?.tool_calls?.[Number(tool[1])]?.function?.arguments : undefined;
        if (typeof value !== "string") break;
        const chars = Array.from(value), end = Math.min(chars.length, b.start + b.limit);
        data = { conversation_key: b.conversation_key, content: chars.slice(b.start, end).join(""),
          source_ref: { message_id: b.message_id, source_path: b.source_path, start: b.start, end },
          next_start: end < chars.length ? end : null };
        break;
      }
      case "items": {
        if (q.kind === "message") {
          const messages = state.messages.filter(m => m.id === id && m.project_id === q.project_id &&
            (!q.source_conversation_id || q.source_conversation_id === m.conversation_key));
          if (messages.length > 1) return res.code(409).send({ code: 409, message: "Ambiguous message" });
          const message = messages[0];
          if (message) data = { project_id: q.project_id, memory_id: id, kind: "message",
            conversation_key: message.conversation_key, content: message.content };
          break;
        }
        const topic = state.topics.find(t => t.id === id && t.project_id === q.project_id);
        const windows = state.windows.filter(w => w.window_key === id && w.project_id === q.project_id &&
          (!q.source_conversation_id || q.source_conversation_id === w.conversation_key));
        if (windows.length > 1) return res.code(409).send({ code: 409, message: "Ambiguous window" });
        const item = q.kind === "window" ? windows[0] : topic ?? windows[0];
        if (item) data = item.window_key
          ? { project_id: q.project_id, memory_id: id, kind: "window", content: item }
          : item;
        break;
      }
    }
    return data ? { code: 0, data } : res.code(404).send({ code: 404, message: "Not found" });
  });
  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = await createMockProjectGateway().listen({ host: "127.0.0.1", port: Number(process.env.PORT ?? 4198) });
  console.log("Mock project-memory gateway listening at " + url);
}
