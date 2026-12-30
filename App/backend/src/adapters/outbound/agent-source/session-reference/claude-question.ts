/**
 * Whether one Claude Code row is a question a person asked.
 *
 * <p>Claude Code writes one row per event, and a tool result is also a `type: user` row, so a user row alone says
 * nothing. From 2.1.183 on it marks what a person typed with `origin.kind = "human"` (or `promptSource`); sessions
 * written before that carry no mark at all. Judging by the mark alone therefore drops whole tasks that still open
 * fine in Claude Code, which is why the collaboration side reads a row by its own evidence: an explicit non-human
 * origin (a background notification, a teammate message, an auto-continuation) is trusted, and a missing one falls
 * back to the row's content.</p>
 *
 * <p>This lives here rather than in the memory module because the collaboration list and the upload both go through
 * this reader; the memory module keeps its stricter rule.</p>
 */
import { isRecord, text } from "@memmy/agent-source-core";
import { isInternalUserMessage } from "./session-shape.js";

/** The origins Claude Code sets itself for turns nobody typed. */
const UNTYPED_ORIGINS = new Set(["unclassified"]);

/**
 * `promptSource` values that are not a person's input. Everything else counts: measured on this machine, 995 rows
 * say `sdk` (the desktop app drives Claude through the SDK), and the rest carry no value at all.
 */
const UNTYPED_PROMPT_SOURCES = new Set(["system"]);

/** Text the harness writes into a user row: command output, caveats, continuation notices, cross-session messages. */
const HARNESS_TEXT = [
  /^<local-command-/iu,
  /^<command-name>/iu,
  /^<command-message>/iu,
  /^Caveat:/iu,
  /^This session is being continued/iu,
  /^Another Claude session sent a message/iu,
  /^<agent-message/iu,
  /^<teammate-message/iu
] as const;

/**
 * The question text of one row, or `""` when the row is not something a person typed.
 *
 * <p>A prompt typed while the agent was still working is written as a `queued_command` attachment rather than a user
 * row; it is a question all the same, so it is read from there.</p>
 */
export function claudeQuestionText(record: Record<string, unknown>): string {
  const type = text(record.type);
  if (type === "attachment") {
    const attachment = isRecord(record.attachment) ? record.attachment : undefined;
    if (text(attachment?.type) !== "queued_command") return "";
    if (!allowsHuman(record.origin) || !allowsHuman(attachment?.origin)) return "";
    return usableQuestion(text(attachment?.prompt));
  }
  if (type !== "user") return "";
  // Rows from a subagent branch never join the main conversation.
  if (record.isSidechain === true) return "";
  if (record.isMeta === true) return "";
  if (!allowsHuman(record.origin)) return "";
  const promptSource = text(record.promptSource);
  if (promptSource && UNTYPED_PROMPT_SOURCES.has(promptSource)) return "";
  return usableQuestion(userRowText(record));
}

/**
 * Whether the row's own provenance lets it be a person's input. A missing `origin` counts as unknown, not as no:
 * that is the case every file written before 2.1.183 is in.
 */
function allowsHuman(origin: unknown): boolean {
  if (!isRecord(origin)) return true;
  const kind = text(origin.kind);
  if (!kind) return true;
  // Background notifications, teammate and channel messages, scheduled runs and unclassified synthetic turns are
  // all written as user rows without anyone typing them.
  if (kind === "human") return true;
  return !UNTYPED_ORIGINS.has(kind) && kind !== "task-notification" && kind !== "coordinator"
    && kind !== "channel" && kind !== "peer" && kind !== "auto-continuation";
}

/** What the row's `message.content` says, flattened: a string, or the text blocks of an array. */
function userRowText(record: Record<string, unknown>): string {
  const message = isRecord(record.message) ? record.message : undefined;
  if (typeof message?.content === "string") return message.content;
  const blocks = Array.isArray(message?.content) ? message.content.filter(isRecord) : [];
  const parts: string[] = [];
  for (const block of blocks) {
    // A tool result carries `tool_result` instead of `text`: it is the agent's own output, not a question.
    if (text(block.type) !== "text") continue;
    const value = text(block.text);
    if (value) parts.push(value);
  }
  return parts.join("\n");
}

/** Rejects the text the harness wrote itself; `isInternalUserMessage` covers the shared cases. */
function usableQuestion(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || isInternalUserMessage(trimmed)) return "";
  if (HARNESS_TEXT.some((pattern) => pattern.test(trimmed))) return "";
  return value;
}
