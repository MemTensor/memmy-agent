/**
 * Reads one Claude Code transcript into what the collaboration side needs: the questions a person asked and
 * everything the agent did between them.
 *
 * <p>The memory module's scan is the usual reader, but it only opens a turn when Claude marked the prompt as human,
 * a mark the file format gained in 2.1.183. A task older than that reads as empty there, so the picker never offers
 * it and an upload of it fails with "not found". This reader takes the same rows and judges each one by its own
 * evidence (see {@link claudeQuestionText}), then finishes the session through the same rules as every other path,
 * so a session shows and uploads the same way whichever reader opened it.</p>
 */
import { basename } from "node:path";
import { readJsonlObjects } from "@memmy/agent-source-readers/adapters/jsonl-lines";
import { readJsonlSessionTitle } from "@memmy/agent-source-readers/adapters/jsonl-session-title";
import type { ConversationMessage, SourceAdapter } from "@memmy/agent-source-readers/adapters/types";
import { iso, text } from "@memmy/agent-source-core";
import { claudeQuestionText } from "./claude-question.js";
import type { LocalSession } from "./local-session-reader.js";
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
  conversationId: string,
  filePath: string
): Promise<LocalSession | null> {
  const builder: SessionBuilder = { workspacePath: null, updatedAt: "", turns: [], nativeTitle: "" };
  // Tool names arrive with the call and are needed again when its result is written; keeping them makes a step read
  // as the tool it was rather than as "tool".
  const toolNames = new Map<string, string>();
  // Calls this read already listed, so their results do not repeat the step.
  const called = new Set<string>();
  const fallbackConversationId = conversationId || basename(filePath, ".jsonl");
  let ordinal = 0;
  let sessionId = fallbackConversationId;
  // The row being read: its time and directory are what the message it produces belongs to.
  let currentAt = "";
  let currentDirectory: string | null = null;
  try {
    for await (const record of readJsonlObjects(filePath)) {
      if (typeof record !== "object" || record === null || Array.isArray(record)) continue;
      const row = record as Record<string, unknown>;
      sessionId = text(row.sessionId) || sessionId;
      if (row.isSidechain === true) continue;
      ordinal += 1;
      currentAt = iso(row.timestamp);
      currentDirectory = text(row.cwd) || currentDirectory;
      const message = isPlainRecord(row.message) ? row.message : undefined;
      const blocks = Array.isArray(message?.content) ? message.content.filter(isPlainRecord) : [];
      const question = claudeQuestionText(row);
      if (question) {
        emit({ role: "user", content: question });
        continue;
      }
      const type = text(row.type);
      if (IGNORED_ROWS.has(type)) continue;
      for (const block of blocks) {
        const kind = text(block.type);
        if (kind === "text" && type === "assistant") {
          emit({ role: "assistant", content: text(block.text) });
        } else if (kind === "tool_use") {
          const id = text(block.id);
          const name = text(block.name) || "tool";
          if (id) {
            toolNames.set(id, name);
            called.add(id);
          }
          emit({ role: "tool", content: `Tool: ${name}`, toolName: name });
        } else if (kind === "tool_result") {
          // The call already stepped once; repeating it would list the same tool twice in a row. A result whose call
          // was written before this read (a resumed window, a file that starts mid-turn) still names its step.
          const id = text(block.tool_use_id);
          if (id && called.has(id)) continue;
          emit({ role: "tool", content: `Tool: ${toolNames.get(id) ?? "tool"}`, toolName: toolNames.get(id) ?? "tool" });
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
  function emit(parts: { role: ConversationMessage["role"]; content: string; toolName?: string }): void {
    if (!parts.content.trim()) return;
    appendMessage(builder, {
      messageId: `${sessionId}:${ordinal}`,
      sourceId: adapter.descriptor.sourceId,
      conversationId: sessionId,
      role: parts.role,
      content: parts.content,
      createdAt: currentAt,
      workspacePath: currentDirectory,
      gitRoot: null,
      rawMeta: parts.toolName ? { toolName: parts.toolName } : {},
      ordinal
    });
  }

  const session = finishSession(adapter, grouper, sessionId, builder);
  if (!session) return null;
  // The name Claude Code shows may sit in a title record at the end of the file; it wins over the first question.
  const nativeTitle = builder.nativeTitle || (await readJsonlSessionTitle(filePath).catch(() => "")) || "";
  return nativeTitle ? { ...session, title: shorten(nativeTitle) } : session;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Titles are shown on one line; the picker cuts longer ones itself, this only removes line breaks. */
function shorten(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}
