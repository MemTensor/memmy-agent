import { pairSourceToolCalls, redactSecrets, type SourceTurn } from "@memmy/agent-source-core";
import type { LinkedMemoryTurn } from "../../../../shared/project-memory-message.js";

type Message = LinkedMemoryTurn["messages"][number];

export function memoryChatTime(time: string): string | undefined {
  const value = Date.parse(time);
  return Number.isFinite(value) ? new Date(value).toISOString() : undefined;
}

export function memoryToolCall(id: string, name: string, input: unknown, time: string): Message {
  return {
    role: "assistant", content: "", chat_time: memoryChatTime(time),
    tool_calls: [{ id, type: "function", function: {
      name: redactSecrets(name), arguments: redactSecrets(typeof input === "string" ? input : JSON.stringify(input ?? {}))
    } }]
  };
}

export function memoryToolResult(id: string, output: unknown, time: string): Message {
  return {
    role: "tool", tool_call_id: id, chat_time: memoryChatTime(time),
    content: redactSecrets(typeof output === "string" ? output : JSON.stringify(output ?? ""))
  };
}

export function nativeMemoryTurn(turn: SourceTurn): LinkedMemoryTurn {
  const tools = pairSourceToolCalls(turn.toolCalls, turn.toolResults).flatMap((call, index) => {
    const id = call.id || `${turn.turnId}:tool:${index}`;
    const output = call.output ?? call.error;
    return [memoryToolCall(id, call.name, call.input, turn.completedAt),
      ...(output === undefined ? [] : [memoryToolResult(id, output, turn.completedAt)])];
  });
  return { id: turn.turnId, ...(turn.projectImages?.length ? { images: turn.projectImages } : {}), messages: [
    { role: "user", content: redactSecrets(turn.query), chat_time: memoryChatTime(turn.startedAt) },
    ...tools,
    { role: "assistant", content: redactSecrets(turn.answer), chat_time: memoryChatTime(turn.completedAt) }
  ] };
}
