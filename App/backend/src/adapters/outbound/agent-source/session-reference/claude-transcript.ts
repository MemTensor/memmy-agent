/**
 * Reads one Claude Code transcript into what the collaboration side needs: the questions a person asked and
 * everything the agent did between them.
 *
 * The collaboration reader opens the selected file only. A fork includes the copy of its parent's history written
 * into that file, never turns from the live parent. The fork's own turns alone determine its title and activity.
 */
import { readJsonlObjects } from "@memmy/agent-source-readers/adapters/jsonl-lines";
import type { ConversationMessage, SourceAdapter } from "@memmy/agent-source-readers/adapters/types";
import { iso, redactSecrets, text } from "@memmy/agent-source-core";
import { claudeQuestionText } from "./claude-question.js";
import { claudeFileSessionId, trackClaudeFileScope, trackClaudeFileTitle } from "./claude-session-file.js";
import type { LocalSession } from "./local-session-reader.js";
import { memoryToolCall, memoryToolResult } from "./linked-memory-turn.js";
import { appendMessage, finishSession, type SessionBuilder } from "./session-shape.js";
import type { SessionGrouper } from "./session-group.js";

/** Row types that carry no conversation of their own. */
const IGNORED_ROWS = new Set([
  "system", "attachment", "file-history-snapshot", "mode", "permission-mode", "atis-latch", "last-prompt",
  "cost-state", "queue-operation", "agent-setting", "summary"
]);

/**
 * Reads one session file, or `null` when nobody asked anything in it.
 *
 * @param filePath The session's own file; its name is the conversation id Claude uses everywhere.
 */
export async function readClaudeSessionFile(
  adapter: SourceAdapter,
  grouper: SessionGrouper,
  filePath: string,
  workspacePath: string | null = null,
  captureProjectMemory?: boolean
): Promise<LocalSession | null> {
  const conversationId = claudeFileSessionId(filePath);
  const titles = trackClaudeFileTitle();
  const scope = trackClaudeFileScope(conversationId);
  const own: SessionBuilder = { workspacePath, updatedAt: "", turns: [], nativeTitle: "", captureProjectMemory };
  const inherited: SessionBuilder = { workspacePath: null, updatedAt: "", turns: [], nativeTitle: "", captureProjectMemory };
  // Tool names arrive with the call and are needed again when its result is written; keeping them makes a step read
  // as the tool it was rather than as "tool".
  const toolNames = new Map<string, string>();
  // Calls this read already listed, so their results do not repeat the step.
  const called = new Set<string>();
  let ordinal = 0;
  // The row being read: its time and directory are what the message it produces belongs to.
  let currentAt = "";
  let currentId = "";
  let currentDirectory = workspacePath;
  try {
    for await (const record of readJsonlObjects(filePath)) {
      if (!isPlainRecord(record)) continue;
      const row: Record<string, unknown> = record;
      const images = captureProjectMemory ? [] as string[] : undefined;
      const question = claudeQuestionText(row, images);
      const rowScope = scope.observe(row, Boolean(question));
      if (rowScope === "skip") continue;
      const builder = rowScope === "own" ? own : inherited;
      if (rowScope === "own") {
        const title = titles.observe(row);
        if (title) own.nativeTitle = title;
      }
      ordinal += 1;
      currentAt = iso(row.timestamp);
      currentId = (captureProjectMemory ? text(row.uuid) : "") || `${conversationId}:${ordinal}`;
      currentDirectory = text(row.cwd) || currentDirectory;
      if (question) {
        emit(builder, { role: "user", content: question });
        const turn = builder.memoryTarget?.projectMemory;
        if (turn && images?.length) turn.images = images;
        continue;
      }
      const type = text(row.type);
      if (!builder.turns.length || IGNORED_ROWS.has(type)) continue;
      const message = isPlainRecord(row.message) ? row.message : undefined;
      const blocks = Array.isArray(message?.content) ? message.content.filter(isPlainRecord) : [];
      for (const block of blocks) {
        const kind = text(block.type);
        if (kind === "text" && type === "assistant") {
          emit(builder, { role: "assistant", content: text(block.text) });
        } else if (kind === "tool_use") {
          const id = text(block.id);
          const name = text(block.name) || "tool";
          if (id) {
            toolNames.set(id, name);
            called.add(id);
          }
          if (id) builder.memoryTarget?.projectMemory?.messages.push(memoryToolCall(id, name, block.input, currentAt));
          emit(builder, { role: "tool", content: `Tool: ${name}`, toolName: name });
        } else if (kind === "tool_result") {
          // The call already stepped once; repeating it would list the same tool twice in a row. A result whose call
          // was written before this read (a resumed window, a file that starts mid-turn) still names its step.
          const id = text(block.tool_use_id);
          if (id && called.has(id)) {
            const messages = builder.memoryTarget?.projectMemory?.messages;
            if (messages?.some(message => message.tool_calls?.some(call => call.id === id))) {
              const output = Array.isArray(block.content)
                ? block.content.filter(isPlainRecord).map(part => text(part.text)).filter(Boolean).join("\n")
                : block.content;
              messages.push(memoryToolResult(id, output, currentAt));
            }
            continue;
          }
          emit(builder, { role: "tool", content: `Tool: ${toolNames.get(id) ?? "tool"}`, toolName: toolNames.get(id) ?? "tool" });
        }
      }
    }
  } catch {
    return null;
  }

  /**
   * Adds one message to the builder inside the loop's scope; empty content is a row with nothing to say. The time and
   * directory always come from the row that produced the message, because a session's rows span one run.
   */
  function emit(builder: SessionBuilder, parts: { role: ConversationMessage["role"]; content: string; toolName?: string }): void {
    if (!parts.content.trim()) return;
    appendMessage(builder, {
      messageId: currentId,
      sourceId: adapter.descriptor.sourceId,
      conversationId,
      role: parts.role,
      content: redactSecrets(parts.content),
      createdAt: currentAt,
      workspacePath: currentDirectory,
      gitRoot: null,
      rawMeta: parts.toolName ? { toolName: parts.toolName } : {},
      ordinal
    });
  }

  own.inheritedTurns = inherited.turns;
  return finishSession(adapter, grouper, conversationId, own);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
