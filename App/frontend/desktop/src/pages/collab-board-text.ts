/**
 * Text on the board that concerns people: the summary for a task row.
 *
 * These summaries come from Cursor / Codex: both write notifications such as "task done" into the session as a
 * round, and the cloud used to store the last round as the summary, so task rows showed strings of `<timestamp>`
 * and `<system_notification>` tags. The cloud now skips those rounds when generating a summary; this covers records
 * uploaded before that change — on recognizing a notification it returns an empty string, and the caller falls back
 * to the title or shows nothing.
 */
import { withoutDemoGuideHint } from "../lib/demo-guide-hint.js";

const NOTIFICATION_TURN_PREFIXES = ["<timestamp>", "<system_notification>", "<task>"];

/** A readable task summary; returns an empty string when the whole message is an agent notification. */
export function readableSummary(lastQuestion: string): string {
  // The second guide step sends a line with an execution prompt for the agent appended: keep only the sentence the
  // person wrote.
  // Codex prepends selected response excerpts to the actual request. A clipped
  // preview may end before the closing tag, in which case hide the excerpts.
  const question = lastQuestion.trim();
  if (/^# (?:Files mentioned by the user|Response annotations):/iu.test(question) && !/## My request:/iu.test(question)) return "";
  const text = visibleQuestion(question);

  if (!text) return "";
  const head = text.toLowerCase();

  return NOTIFICATION_TURN_PREFIXES.some((prefix) => head.startsWith(prefix)) ? "" : text;
}

/**
 * Cursor stores the host envelope in the user bubble. The person typed the `<user_query>` body;
 * a bubble that is only a system notification has nothing to show.
 */
export function visibleQuestion(text: string): string {
  if (/^# (?:Files mentioned by the user|Response annotations):/iu.test(text.trim())) {
    text = text.trim().replace(/^[\s\S]*?## My request:\s*/iu, "").replace(/(?:\s*\[image \d+\])+\s*$/iu, "");
  }
  const queries = [...text.matchAll(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/giu)]
    .map((match) => match[1]?.trim() ?? "")
    .filter((query) => query.length > 0);
  // The sentence of guide step two is followed by the executor hint given to the Agent (command line and arguments), which the copy a member sees must not contain.
  return withoutDemoGuideHint(withoutInterruptionMarkers(
    withoutSkillDump(withoutCursorTaskFollowup(stripHostEnvelope(queries.length > 0 ? queries.join("\n\n") : text)))
  ));
}

/**
 * Some Agents also write "loading a skill" as a user message, dragging the whole skill body in (starting with `Base directory for this skill:`).
 * That is the Agent's internal context, not a question anyone asked: everything from that line on is dropped, and kept when a real question precedes it.
 * The read rules already filter such records out on write; this covers tasks uploaded before the upgrade.
 */
function withoutSkillDump(text: string): string {
  const marker = text.search(/base directory for this skill:/iu);
  return marker < 0 ? text : text.slice(0, marker).trim();
}

/**
 * Qoder and Claude Code also write "the user interrupted" as a user message (`[Request interrupted by user...]`).
 * That is not a question, and keeping it only adds an empty turn to the conversation.
 */
function withoutInterruptionMarkers(text: string): string {
  return text.replace(/\[Request interrupted by user[^\]]*\]/giu, "").trim();
}

/** Drops a host envelope that leaked into an answer. The answer itself stays. */
export function visibleReply(text: string): string {
  return stripHostEnvelope(text);
}

function stripHostEnvelope(text: string): string {
  return text
    .replace(/<(timestamp|system_notification|system[_-]reminder|image_files|open_and_recently_viewed_files)\b[^>]*>[\s\S]*?<\/\1>/giu, "")
    .trim();
}

/** Cursor writes this into `<user_query>` when a background task ends. It is not something the person typed. */
function withoutCursorTaskFollowup(text: string): string {
  return text
    .replace(/briefly inform the user about the task result and perform any follow-up actions \(if needed\)\.\s*if there['’]s no follow-ups needed, don['’]t explicitly say that\.?/giu, "")
    .trim();
}
