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
  const text = withoutDemoGuideHint(lastQuestion).trim();

  if (!text) return "";
  const head = text.toLowerCase();

  return NOTIFICATION_TURN_PREFIXES.some((prefix) => head.startsWith(prefix)) ? "" : text;
}
