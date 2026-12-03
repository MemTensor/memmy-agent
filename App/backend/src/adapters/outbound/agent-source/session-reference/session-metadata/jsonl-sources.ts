/**
 * How each JSONL-backed agent's rows become listable facts.
 *
 * <p>Every profile below reads the agent's own record format and reports the three things the list needs: what a
 * person typed, when the conversation last moved, and the title the agent gave it. Discovery comes from the same
 * functions the scan uses, so both paths see the same files in the same order.</p>
 */
import { basename, dirname, join } from "node:path";
import { discoverClaudeCodeSessions } from "@memmy/agent-source-readers/adapters/claude-code/project-discovery";
import { discoverCodexSessions } from "@memmy/agent-source-readers/adapters/codex/session-discovery";
import { readJsonlObjects } from "@memmy/agent-source-readers/adapters/jsonl-lines";
import { readJsonlSessionTitle } from "@memmy/agent-source-readers/adapters/jsonl-session-title";
import { stat } from "node:fs/promises";
import type { FileTitleCache } from "./file-facts-cache.js";
import { claudeQuestionText } from "../claude-question.js";
import { extractWorkbuddyMessage } from "@memmy/agent-source-readers/adapters/workbuddy/history-reader";
import { discoverWorkbuddySessions } from "@memmy/agent-source-readers/adapters/workbuddy/session-discovery";
import type { SourceAdapter } from "@memmy/agent-source-readers/adapters/types";
import { iso, redactSecrets, text } from "@memmy/agent-source-core";
import { readLastLineWhere } from "./file-window.js";
import type { FactSink, JsonlMetadataSource, JsonlSessionFile, ObserverContext, RowObserver } from "./jsonl-facts.js";

const CLAUDE_CODE_SOURCE_ID = "claude_code";
const WORKBUDDY_SOURCE_ID = "workbuddy";
const CODEX_SOURCE_ID = "codex";

/** What one JSONL source needs to be listed: the files to read and the rules that read them. */
export interface JsonlMetadataPlan {
  source: JsonlMetadataSource;
  files: JsonlSessionFile[];
}

/**
 * Returns how to list this agent's sessions from metadata, or `null` when it has no such path.
 *
 * @param titles Titles read last time; when given, only sessions whose file changed have their title read again.
 */
export async function planJsonlSessions(
  adapter: SourceAdapter,
  window: number,
  titles?: FileTitleCache
): Promise<JsonlMetadataPlan | null> {
  switch (adapter.descriptor.sourceId) {
    case CLAUDE_CODE_SOURCE_ID:
      return planClaudeCode(adapter, window, titles);
    case WORKBUDDY_SOURCE_ID:
      return planWorkbuddy(adapter, window, titles);
    case CODEX_SOURCE_ID:
      return planCodex(adapter, window);
    default:
      return null;
  }
}

/**
 * Session titles, cached by the state of the file they were read from.
 *
 * <p>The title sits at the end of the session file (Claude Code writes `custom-title`, WorkBuddy writes
 * `ai-title`), and reading it once means scrolling up to 1MB; re-reading that for 122 files on every scan is over
 * a hundred megabytes. An unchanged file keeps its title — titles are appended as well.</p>
 */
async function readTitleCached(filePath: string, titles: FileTitleCache | undefined): Promise<string | null> {
  if (!titles) return readJsonlSessionTitle(filePath);
  let size = 0;
  let mtimeMs = 0;
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return readJsonlSessionTitle(filePath);
    size = info.size;
    mtimeMs = info.mtimeMs;
  } catch {
    return readJsonlSessionTitle(filePath);
  }
  const cached = titles.get(filePath);
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs) {
    return cached.title;
  }
  const title = await readJsonlSessionTitle(filePath);
  titles.set(filePath, { size, mtimeMs, title });
  return title;
}

async function planClaudeCode(adapter: SourceAdapter, window: number, titles?: FileTitleCache): Promise<JsonlMetadataPlan> {
  const sessions = await discoverClaudeCodeSessions({
    root: adapter.descriptor.dataPath,
    order: "recent_first",
    maxSessions: window
  });
  const files = await Promise.all(sessions.map(async (session) => ({
    sessionFilePath: session.sessionFilePath,
    workspacePath: session.workspacePath,
    // The name a person sees in Claude Code lives in its own title record, read the way the scan reads it.
    title: await readTitleCached(session.sessionFilePath, titles)
  })));
  return {
    source: {
      sourceId: CLAUDE_CODE_SOURCE_ID,
      createObserver: createClaudeObserver,
      // A question a person asked needs its content; assistant rows and turn-ending rows decide the last activity
      // time and are parsed too (the full scan only updates time for the messages they produce). Attachment, request,
      // bookkeeping and title rows produce no message in the full scan at all, so they are neither parsed nor timed.
      wantsParse: (line) => line.includes('"type":"user"') || line.includes('"type": "user"')
        || line.includes('"type":"assistant"') || line.includes('"type": "assistant"')
        || line.includes('"type":"system"') || line.includes('"type": "system"')
    },
    files
  };
}

async function planWorkbuddy(adapter: SourceAdapter, window: number, titles?: FileTitleCache): Promise<JsonlMetadataPlan> {
  const sessions = await discoverWorkbuddySessions({
    projectsRoot: adapter.descriptor.dataPath,
    order: "recent_first",
    maxSessions: window
  });
  // WorkBuddy rewrites its name as the work changes and the last one is the name a person sees. That row can sit a
  // few megabytes before the end, so it is searched for by its marker instead of being looked for in a window.
  const files = await Promise.all(sessions.map(async (session) => ({
    sessionFilePath: session.sessionFilePath,
    workspacePath: session.workspacePath,
    title: await readWorkbuddyTitleCached(session.sessionFilePath, titles)
  })));
  return {
    source: {
      sourceId: WORKBUDDY_SOURCE_ID,
      createObserver: createWorkbuddyObserver,
      // WorkBuddy's message kind is decided by type and role together: message rows carry a role, tool and
      // reasoning rows carry only a type. The full scan produces a message for all of them and advances the last
      // activity time, so they all get parsed; ai-title decides the title. Only rows that clearly produce no message
      // are skipped.
      wantsParse: (line) => {
        if (line.includes('"ai-title"')) return true;
        if (line.includes('"role"')) return true;
        return line.includes('"type":"message"') || line.includes('"type":"function_call"')
          || line.includes('"type":"function_call_result"') || line.includes('"type":"reasoning"');
      }
    },
    files
  };
}

/** WorkBuddy titles are cached by file state too: they are likewise only appended. */
async function readWorkbuddyTitleCached(filePath: string, titles: FileTitleCache | undefined): Promise<string> {
  if (!titles) return readWorkbuddyTitle(filePath);
  const cached = titles.get(filePath);
  try {
    const info = await stat(filePath);
    if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
      return cached.title ?? "";
    }
    const title = await readWorkbuddyTitle(filePath);
    titles.set(filePath, { size: info.size, mtimeMs: info.mtimeMs, title });
    return title;
  } catch {
    return readWorkbuddyTitle(filePath);
  }
}

/** The newest name WorkBuddy wrote for a conversation, or "" when it has not named one. */
async function readWorkbuddyTitle(filePath: string): Promise<string> {
  return (await readLastLineWhere(filePath, "ai-title", (line) => {
    try {
      const record: unknown = JSON.parse(line);
      return isRecord(record) && record.type === "ai-title" ? workbuddyTitle(record) || null : null;
    } catch {
      return null;
    }
  })) ?? "";
}

async function planCodex(adapter: SourceAdapter, window: number): Promise<JsonlMetadataPlan> {
  const sessions = await discoverCodexSessions({
    root: adapter.descriptor.dataPath,
    order: "recent_first",
    maxSessions: window
  });
  const titles = await readCodexThreadTitles(adapter.descriptor.dataPath);
  return {
    source: {
      sourceId: CODEX_SOURCE_ID,
      // Codex names its threads in one index beside the session files, keyed by thread id.
      createObserver: createCodexObserver((conversationId) => titles.get(conversationId)),
      // Whether a turn was started by the user is written above its rows (the model in turn_context), so the file
      // must be read forwards.
      tailScan: "forward",
      // Bookkeeping records (which file this is, turn start and end, the model) and human messages are parsed;
      // tool output and assistant text only serve to advance the time.
      wantsParse: (line) => {
        if (line.includes('"type":"session_meta"') || line.includes('"type":"turn_context"')
          || line.includes('"type":"event_msg"')) return true;
        return line.includes('"type":"response_item"') && line.includes('"role":"user"');
      }
    },
    files: sessions.map((session) => ({ sessionFilePath: session.sessionFilePath, workspacePath: session.workspacePath }))
  };
}

/**
 * Rows Claude Code writes for its own bookkeeping. `last-prompt` in particular is only a snapshot of the latest
 * input, so it must never be read as a question.
 */
const CLAUDE_IGNORED_ROW_TYPES = new Set([
  "attachment", "file-history-snapshot", "mode", "permission-mode", "atis-latch", "last-prompt", "cost-state"
]);

/**
 * Claude Code writes one row per event, and a tool result is also a `type: user` row. Whether a row is a question is
 * decided by {@link claudeQuestionText}: an explicit non-human origin is skipped, a missing one still counts when the
 * row reads like something a person typed, which is the case for every file written before Claude marked prompts.
 */
function createClaudeObserver(_filePath: string, context: ObserverContext): RowObserver {
  let conversationId = context.seedConversationId;
  /**
   * Claude stages rows only once a turn is open, so rows before the file's first question belong to no
   * conversation. A tail read starts after that question, so everything it sees is staged.
   */
  let open = context.backward;
  return (record, sink) => {
    conversationId = text(record.sessionId) || conversationId;
    const type = text(record.type);
    if (!type || record.isSidechain === true) {
      return;
    }
    // A turn_duration row closes a turn; it carries no message of its own.
    if (type === "system") {
      return;
    }
    const createdAt = iso(record.timestamp);
    // A prompt typed while the agent was working is written as an attachment; it is still a question.
    const question = type === "attachment" ? claudeQuestionText(record) : "";
    if (question) {
      open = true;
      if (conversationId) {
        sink.user(conversationId, redactSecrets(question), createdAt);
      }
      return;
    }
    if (CLAUDE_IGNORED_ROW_TYPES.has(type)) {
      return;
    }
    const message = isRecord(record.message) ? record.message : undefined;
    const blocks = Array.isArray(message?.content) ? message.content.filter(isRecord) : [];
    let assistantText = "";
    let hasTool = false;
    for (const block of blocks) {
      const kind = text(block.type);
      if (kind === "text" && type === "assistant") {
        const value = text(block.text);
        assistantText = assistantText ? `${assistantText}\n${value}` : value;
      } else if (kind === "tool_use" || kind === "tool_result") {
        hasTool = true;
      }
    }
    if (type === "user") {
      const userQuestion = claudeQuestionText(record);
      if (userQuestion) {
        open = true;
        if (conversationId) {
          sink.user(conversationId, redactSecrets(userQuestion), createdAt);
        }
        return;
      }
    }
    if (open && conversationId && (assistantText || hasTool)) {
      sink.message(conversationId, createdAt);
    }
  };
}

/** WorkBuddy writes roles, tool events and its own title record into one file; the extractor is the scan's own. */
function createWorkbuddyObserver(filePath: string, _context: ObserverContext): RowObserver {
  const fallbackConversationId = basename(filePath, ".jsonl");
  let lineNumber = 0;
  return (record, sink) => {
    lineNumber += 1;
    if (record.type === "ai-title") {
      sink.title(null, workbuddyTitle(record));
      return;
    }
    const message = extractWorkbuddyMessage(record, fallbackConversationId, lineNumber);
    if (!message) {
      return;
    }
    if (message.role === "user") {
      sink.user(message.conversationId, redactSecrets(message.content), message.createdAt);
    }
    sink.message(message.conversationId, message.createdAt);
  };
}

function workbuddyTitle(record: Record<string, unknown>): string {
  const value = [record.aiTitle, record.title].find(
    (item): item is string => typeof item === "string" && item.trim().length > 0
  );
  return value ?? "";
}

/** Codex runs its own auxiliary prompts as ordinary messages; those turns are Codex talking to itself. */
const INTERNAL_CODEX_MODELS = new Set(["codex-auto-review"]);

/** The trigger Codex records for a turn it started on its own to review the thread. */
const GUARDIAN_REVIEW_TRIGGER = "guardian_review";

/** The trigger written on the turn's own opening record, when it carries one. */
function turnTrigger(payload: Record<string, unknown>): string {
  const attribution = payload.turn_attribution;
  return isRecord(attribution) ? text(attribution.turn_trigger) : "";
}

/** The one content kind that carries what the person actually typed. */
const USER_CONTENT_ITEM_KIND = "user.text";

const CODEX_TOOL_EVENTS = new Set([
  "function_call", "custom_tool_call", "web_search_call", "function_call_output", "custom_tool_call_output"
]);

/**
 * Codex records a turn as events around its response items. A user message counts only when the turn was the
 * person's own, and a finished turn also leaves a record that moves the conversation's time.
 */
function createCodexObserver(titleOf: (conversationId: string) => string | undefined): (filePath: string, context: ObserverContext) => RowObserver {
  return (_filePath, context) => createCodexReader(titleOf, context.seedConversationId, context.resume);
}

function createCodexReader(titleOf: (conversationId: string) => string | undefined, seedConversationId: string, resume?: unknown): RowObserver {
  const carried = isRecord(resume) ? resume : undefined;
  let conversationId = seedConversationId || text(carried?.conversationId);
  let turnModel = text(carried?.turnModel);
  let turnInternal = carried?.turnInternal === true;
  let titleReported = "";
  const observer: RowObserver = (record, sink) => {
    const payload = isRecord(record.payload) ? record.payload : {};
    const type = text(record.type);
    const timestamp = iso(record.timestamp);
    if (type === "session_meta") {
      conversationId = text(payload.session_id) || text(payload.id) || conversationId;
      reportTitle(sink);
      return;
    }
    if (type === "turn_context" || (type === "event_msg" && text(payload.type) === "task_started")) {
      // Whether a turn was started by Codex itself is written at the start of the turn: the name of its auxiliary
      // model, or the trigger marker of the review turn it opened. Both are read, since the line that was read may
      // not always yield the model name.
      const model = text(payload.model);
      const trigger = turnTrigger(payload);
      if (model) {
        turnInternal = INTERNAL_CODEX_MODELS.has(model);
        turnModel = model;
      }
      if (trigger) {
        turnInternal = trigger === GUARDIAN_REVIEW_TRIGGER;
      }
      return;
    }
    if (type === "event_msg" && text(payload.type) === "task_complete") {
      // The scan adds a system message for this one, and its time counts toward the session's last activity time.
      if (conversationId) {
        sink.message(conversationId, timestamp);
      }
      return;
    }
    if (type !== "response_item" || !conversationId || turnInternal || INTERNAL_CODEX_MODELS.has(turnModel)) {
      return;
    }
    const payloadType = text(payload.type);
    if (payloadType === "message") {
      const role = text(payload.role);
      if (role !== "user" && role !== "assistant" && role !== "developer" && role !== "system") {
        return;
      }
      const content = messageContent(payload, role);
      if (!content) {
        return;
      }
      if (role === "user") {
        sink.user(conversationId, redactSecrets(content), timestamp);
      } else {
        sink.message(conversationId, timestamp);
      }
      return;
    }
    if (CODEX_TOOL_EVENTS.has(payloadType)) {
      sink.message(conversationId, timestamp);
    }
  };

  function messageContent(payload: Record<string, unknown>, role: string): string {
    if (!Array.isArray(payload.content)) {
      return "";
    }
    const kinds = role === "user" ? contentItemKinds(payload) : undefined;
    return payload.content
      .map((item, index) => (isRecord(item) && keepsUserContentItem(kinds, index) ? text(item.text) : ""))
      .filter(Boolean)
      .join("\n");
  }

  function reportTitle(sink: FactSink): void {
    const title = conversationId ? titleOf(conversationId) : undefined;
    if (title && title !== titleReported) {
      titleReported = title;
      sink.title(conversationId, title);
    }
  }

  // Turn ownership and the current turn's model are written in records near the front of the file, and a resuming
  // window has to inherit them, or review turns are taken for questions a person asked.
  observer.resume = () => ({ conversationId, turnModel, turnInternal });
  return observer;
}

/** Codex labels every content item it packs into a message, so the injected ones can be dropped. */
function contentItemKinds(payload: Record<string, unknown>): string[] | undefined {
  const meta = payload.internal_chat_message_metadata_passthrough;
  if (!isRecord(meta) || !Array.isArray(meta.content_item_kinds)) {
    return undefined;
  }
  return meta.content_item_kinds.map((kind) => text(kind));
}

function keepsUserContentItem(kinds: string[] | undefined, index: number): boolean {
  if (!kinds) {
    return true;
  }
  const kind = kinds[index];
  return kind === undefined || kind === "" || kind === USER_CONTENT_ITEM_KIND;
}

/** Codex keeps the names it generated in one index next to the session files, by thread id. */
async function readCodexThreadTitles(sessionsRoot: string): Promise<ReadonlyMap<string, string>> {
  const titles = new Map<string, string>();
  try {
    for await (const record of readJsonlObjects(join(dirname(sessionsRoot), "session_index.jsonl"))) {
      const id = text(record.id).trim();
      const title = text(record.thread_name).replace(/\s+/gu, " ").trim();
      if (id && title) {
        titles.set(id, title);
      }
    }
  } catch {
    // Older Codex versions have no such index, so the title falls back to the first question a person asked.
  }
  return titles;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}