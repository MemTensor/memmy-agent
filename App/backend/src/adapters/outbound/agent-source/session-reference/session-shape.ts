/**
 * The four fields the association picker shows, and the rules that decide them.
 *
 * <p>Two paths read the agents' stores: the scan path streams every message of a session, and the metadata
 * path reads only the ends of a session file. Both must produce the same title, last question, directory and
 * time for the same conversation, otherwise a session would read one way in the list and another after it is
 * uploaded. The rules therefore live here, once, and both paths finish a session through {@link finishSession}.</p>
 */
import type { ConversationMessage, SourceAdapter } from "@memmy/agent-source-readers/adapters/types";
import { hasStagedSourceTurn, projectQuestionText, redactSecrets, sourceTurnFromMessages } from "@memmy/agent-source-core";
import type { LocalSession, LocalSessionTurn } from "./local-session-reader.js";
import { memoryChatTime, nativeMemoryTurn } from "./linked-memory-turn.js";
import { directoryName } from "./session-group.js";
import type { SessionGrouper } from "./session-group.js";

export const TITLE_MAX_CHARS = 40;

/** What one conversation collected while its store was read. */
export interface SessionBuilder {
  workspacePath: string | null;
  updatedAt: string;
  turns: LocalSessionTurn[];
  /** A fork's copied context, excluded from its title, activity and eligibility. */
  inheritedTurns?: LocalSessionTurn[];
  /** The title the agent generated; the last one seen wins, since an agent may retitle as the work changes. */
  nativeTitle: string;
  /** A full-store index only needs the title and activity, never accumulated replies or tools. */
  summaryOnly?: boolean;
  captureProjectMemory?: boolean;
  memoryTarget?: LocalSessionTurn;
  memorySourceTurnId?: unknown;
}

/**
 * Records one message into the builder of the session it belongs to.
 *
 * <p>All three read paths share this rule: the full scan, the metadata read that only touches both ends of a file,
 * and the decompression of old archives. Whichever path a session is read through, its questions, replies and tool
 * steps should come out the same.</p>
 */
export function appendMessage(builder: SessionBuilder, message: ConversationMessage): void {
  builder.workspacePath ??= message.workspacePath;
  if (message.createdAt > builder.updatedAt) {
    builder.updatedAt = message.createdAt;
  }
  const nativeTitle = message.sessionTitle?.trim();
  if (nativeTitle) {
    builder.nativeTitle = nativeTitle;
  }
  if (message.role === "user") {
    builder.memoryTarget = undefined;
    builder.memorySourceTurnId = undefined;
    // What the host and the agent itself write into a user message does not count as a question: interrupt markers,
    // workspace descriptions, skill bodies.
    if (isInternalUserMessage(message.content)) return;
    const question = stripInjectedContext(projectQuestionText(message.content));
    const turn: LocalSessionTurn = { question, reply: "", steps: [], startedAt: message.createdAt };
    if (builder.captureProjectMemory && question) {
      builder.memoryTarget = turn;
      builder.memorySourceTurnId = message.rawMeta.sourceTurnId;
      if (!hasStagedSourceTurn(message)) {
        turn.projectMemory = { id: message.messageId, messages: [
          { role: "user", content: redactSecrets(question), chat_time: memoryChatTime(message.createdAt) }
        ] };
      }
    }
    if (builder.summaryOnly) {
      if (!question) return;
      if (builder.turns.length > 1) builder.turns.pop();
    }
    builder.turns.push(turn);
    return;
  }
  if (builder.summaryOnly) return;
  let turn = builder.turns.at(-1);
  // Codex puts the completed turn on a synthetic system marker. Read its metadata
  // before discarding the marker, without displaying it or creating an empty turn.
  if (turn && builder.memoryTarget === turn && hasStagedSourceTurn(message)
    && (message.role !== "system" || message.sourceId === "codex")) {
    const native = sourceTurnFromMessages([message]);
    if (native?.status === "succeeded" && native.turnId === builder.memorySourceTurnId) {
      turn.projectMemory = nativeMemoryTurn(native);
    }
  }
  if (message.role === "system") return;
  if (!turn) {
    turn = { question: "", reply: "", steps: [], startedAt: message.createdAt };
    builder.turns.push(turn);
  }
  if (message.role === "assistant") {
    const text = message.content.trim();
    if (text) {
      turn.reply = turn.reply ? `${turn.reply}\n\n${text}` : text;
      if (builder.memoryTarget === turn && turn.projectMemory && !hasStagedSourceTurn(message)) turn.projectMemory.messages.push({
        role: "assistant", content: redactSecrets(text), chat_time: memoryChatTime(message.createdAt)
      });
    }
    return;
  }
  turn.steps.push(toolName(message));
}

/**
 * Tool steps keep only the tool name: the step content adds no incremental value and would bloat a shared copy
 * several times over.
 */
function toolName(message: ConversationMessage): string {
  const fromMeta = message.rawMeta?.toolName;
  if (typeof fromMeta === "string" && fromMeta.trim()) {
    return fromMeta.trim();
  }
  return /^Tool:\s*(\S+)/u.exec(message.content)?.[1] ?? "tool";
}

/**
 * The listed fields of one conversation, or `null` when nobody asked anything in it: an empty record or a
 * background-derived one never reaches the picker.
 */
export function finishSession(
  adapter: SourceAdapter,
  grouper: SessionGrouper,
  conversationId: string,
  builder: SessionBuilder
): LocalSession | null {
  const asked = builder.turns.filter((turn) => turn.question);
  if (!asked.length) {
    return null;
  }
  const questions = asked.map((turn) => cleanQuestion(turn.question)).filter((text) => text.length > 0);
  return {
    sourceId: adapter.descriptor.sourceId,
    agentName: adapter.descriptor.displayName,
    conversationId,
    title: builder.nativeTitle ? oneLine(builder.nativeTitle, TITLE_MAX_CHARS) : pickTitle(questions, adapter, builder.workspacePath, builder.updatedAt),
    lastQuestion: oneLine(questions.at(-1) ?? asked.at(-1)!.question, 120),
    workspacePath: builder.workspacePath,
    group: grouper({ workspacePath: builder.workspacePath, conversationId }),
    updatedAt: builder.updatedAt,
    turns: builder.inheritedTurns?.length ? [...builder.inheritedTurns, ...builder.turns] : builder.turns
  };
}

/**
 * The first user message of a task is often context the host injected (AGENTS.md, recommended plugins, environment
 * description, file list), and using it as a title produces many duplicated, meaningless entries. This strips that
 * away and keeps the sentence the person actually asked.
 */
export function cleanQuestion(text: string): string {
  let value = text;
  // Whole blocks the host injected: known tags plus any paired tag, with or without attributes
  value = value.replace(/<(recommended_plugins|environment_context|user_instructions|system[_-]reminder|pasted_content|local-command-[a-z]+)(?:\s[^>]*)?>[\s\S]*?<\/\1>/giu, " ");
  // HTML comments and quote prefixes: when agents reference each other's tasks they leave markers such as
  // `<!-- reply 2 --> > original text`, which should not appear in a title
  value = value.replace(/<!--[\s\S]*?-->/gu, " ");
  value = value.replace(/(^|[\n。！？；：])\s*>\s*/gu, "$1 ");
  // Automation: keep the task name only, dropping the ID and the memory path
  const automation = /^Automation:\s*([^\n]+?)\s*(?:Automation ID|$)/iu.exec(value.trim());
  if (automation) {
    value = automation[1] ?? value;
  }
  const lines = value
    .split("\n")
    // The `> ` quote prefix is formatting only; the original text starts after it
    .map((line) => line.replace(/^\s*>\s?/u, ""))
    // Markdown heading style file descriptions, file list headers, and code fences
    .filter((line) => {
      const trimmed = line.trim();
      if (/^```/u.test(trimmed)) return false;
      if (/^#\s*(AGENTS\.md|CLAUDE\.md|Files mentioned by the user|Relevant code)/iu.test(trimmed)) return false;
      if (/^<\/?[a-z_-]+>/iu.test(trimmed)) return false;
      return true;
    })
    .join(" ");
  return collapse(lines);
}

/**
 * Some content appears in user messages without anybody having said it:
 * - `[Request interrupted by user for tool use]`: a line the host adds when the stop key is pressed;
 * - `Repository: … / Branch: …` plus a whole directory tree: the workspace description the host puts at the front;
 * - `Base directory for this skill:`: the agent writes the skill body in when it loads a skill.
 * None of them should become a question, nor be used as a task title.
 */
export function isInternalUserMessage(text: string): boolean {
  const trimmed = text.trim();
  // The line the host adds when the stop key is pressed: it writes an interrupt marker first, and sometimes writes
  // only this instruction
  if (/^\[Request interrupted by user[^\]]*\]/iu.test(trimmed)) return true;
  if (/^Do not call any more tools\./iu.test(trimmed)) return true;
  if (/^Base directory for this skill:/iu.test(trimmed)) return true;
  // Workspace and module descriptions: a block of tags plus a whole directory tree
  if (/^Repository:[^\n]*\nBranch:[^\n]*/iu.test(trimmed) && /==\s*Root-level Directory Tree/iu.test(trimmed)) return true;
  return /^Module: [^\n]*\nSlug:/iu.test(trimmed) && /Directory tree for this module/iu.test(trimmed);
}

/**
 * Whether a user message reads like something a person actually asked, rather than a template injected by the host or
 * an automation.
 */
export function isHumanQuestion(text: string): boolean {
  if (text.length < 4 || !/[\p{L}\p{N}]/u.test(text)) {
    return false;
  }
  // A bare link or a bare path
  if (/^(https?:\/\/\S+|\/\S+|@\S+)$/u.test(text)) {
    return false;
  }
  // Openings of common injected templates
  if (/^(你现在的任务是|你的任务是|You are an? (AI|assistant)|Your task is|You MUST follow|Please follow these steps|Target file this round|Current (file|working))/iu.test(text)) {
    return false;
  }
  // Document headings, leftover tags, messages starting with a link: none of these is "the sentence a person asked"
  if (/^#/u.test(text) || /^<\/?[a-z]/iu.test(text) || /^https?:\/\//u.test(text)) {
    return false;
  }
  // A fragment starting with punctuation or a code fence
  if (/^[.。,、:：\-–—]\s*/u.test(text) && !/[一-龥]/u.test(text.slice(0, 4))) {
    return false;
  }
  // Links make up most of the content
  const urlChars = text.match(/https?:\/\/\S+/gu)?.join("").length ?? 0;
  if (urlChars > 0 && urlChars / text.length > 0.6) {
    return false;
  }
  // A long markdown listing of files
  if ((text.match(/\n#/gu)?.length ?? 0) >= 2) {
    return false;
  }
  return true;
}

/** Drops context that memory plugins and hosts inject into the prompt, keeping what the person typed. */
export function stripInjectedContext(text: string): string {
  return text
    .replace(/<(system[_-]reminder|[a-z_]*memory_context|memmy_reference|project_context)\b[^>]*>[\s\S]*?<\/\1>/giu, "")
    .trim();
}

function collapse(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

/**
 * Picks a title that represents the task: the person's first question when there is one, otherwise the directory or
 * the time.
 */
function pickTitle(
  questions: readonly string[],
  adapter: SourceAdapter,
  workspacePath: string | null,
  updatedAt: string
): string {
  const usable = questions.find((question) => isHumanQuestion(question.trim()));
  if (usable) {
    return oneLine(usable, TITLE_MAX_CHARS);
  }
  const folder = directoryName(workspacePath ?? "");
  const date = Number.isNaN(Date.parse(updatedAt))
    ? ""
    : new Date(updatedAt).toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" });
  return oneLine([folder || adapter.descriptor.displayName, date].filter(Boolean).join(" · "), TITLE_MAX_CHARS);
}

function oneLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/gu, " ").trim();
  return collapsed.length > maxChars ? `${collapsed.slice(0, maxChars - 1)}…` : collapsed;
}
