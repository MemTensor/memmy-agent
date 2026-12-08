/**
 * The protocol for member assist messages: how the two kinds of message Memmy writes into a task are recognized and
 * parsed.
 *
 * The text inside the tags is protocol text for the agent, matching the local backend's `assistPrompt` and
 * `assistResultMessage` word for word (cause:, what to do:, result:, items:). This parser only splits it into
 * the fields the UI cards need; the strings shown in the UI all live in i18n.
 */
export interface AssistEnvelope {
  kind: "request" | "result";
  attrs: Record<string, string>;
  lines: string[];
}

const ENVELOPE = /^\s*<memmy_assist_(request|result)\b([^>]*)>\n?([\s\S]*?)\n?<\/memmy_assist_\1>\s*$/u;

/** Recognize an assist message; returns null otherwise and the message renders as an ordinary one. */
export function parseAssistEnvelope(content: string): AssistEnvelope | null {
  if (!content.includes("<memmy_assist_")) return null;
  const match = ENVELOPE.exec(content);
  if (!match) return null;
  const attrs: Record<string, string> = {};
  for (const pair of match[2]!.matchAll(/([a-z]+)="([^"]*)"/gu)) attrs[pair[1]!] = pair[2]!;
  return { kind: match[1] as "request" | "result", attrs, lines: match[3]!.split(/\r?\n/u) };
}

/**
 * The prefix of "skipped last time: {title}" in the executor's check verdict, matching what the local backend's
 * `assist/safety.ts` writes. The UI recognizes it and shows it as is, without wrapping another "needs your
 * confirmation:".
 */
export const SKIPPED_PREFIX = "上次跳过了：";

/**
 * Continuation lines are indented by two spaces in the protocol: strip those two spaces and keep the rest of the
 * indentation.
 */
const CONTINUATION = /^ {2}/u;
/** Anything after the itemized entries (earlier verdicts, attachment notes) is not part of what to do this time. */
const TRAILER_PREFIXES = ["同一次排查里，前面已经完成的几次", "随请求附带的"] as const;

/**
 * The background, what to do and the itemized entries in the request body.
 *
 * <p>Multi-line items are written as "`- content` on the first line, continuation lines indented by two spaces",
 * so check the leading whitespace before trimming: a line starting with two or more spaces continues the
 * previous item (an indented `- ` counts as a continuation too, so nested lists are not split into sibling
 * items). With bodies allowed up to 4000 characters and line breaks preserved, this step decides whether the
 * card shows more than the first line of each item.</p>
 */
export function readAssistRequestBody(lines: readonly string[]): { reason: string; title: string; items: string[] } {
  let reason = "";
  let title = "";
  const items: string[] = [];
  let inTrailer = false;
  /** Where a continuation attaches: the current multi-line item, multi-line background, multi-line title, or nothing. */
  let target: "item" | "reason" | "title" | null = null;
  for (const raw of lines) {
    // Check the leading whitespace first: the continuation test cannot wait until after trim.
    const continuation = CONTINUATION.test(raw);
    const line = raw.trim();
    if (continuation && !inTrailer) {
      // Drop the shared two-space prefix and keep the rest of the indentation; blank lines inside a paragraph (two
      // spaces only) are kept too.
      const content = raw.replace(CONTINUATION, "");
      if (target === "item" && items.length) {
        items[items.length - 1] += `\n${content}`;
        continue;
      }
      if (target === "reason") {
        reason += `\n${content}`;
        continue;
      }
      if (target === "title") {
        title += `\n${content}`;
        continue;
      }
    }
    if (!line) continue;
    // Nothing after this point is what to do: the check runs before attaching, so attachment and earlier entries are
    // never treated as sibling items.
    if (TRAILER_PREFIXES.some((prefix) => line.startsWith(prefix))) {
      inTrailer = true;
      target = null;
      continue;
    }
    // "Background:" is the current marker; "cause:" is the older one, and messages already written into tasks must
    // still parse.
    if (line.startsWith("背景：")) {
      reason = line.slice(3).trim();
      target = "reason";
    } else if (line.startsWith("起因：")) {
      reason = line.slice(3).trim();
      target = "reason";
    } else if (line.startsWith("要做的事：")) {
      title = line.slice(5).trim();
      inTrailer = false;
      target = "title";
    } else if (line.startsWith("- ") && !inTrailer) {
      items.push(line.slice(2).trim());
      target = "item";
    }
  }
  return { reason, title, items };
}

/** Result body: description, items and files. */
export function readAssistResultBody(lines: readonly string[]): { reply: string; items: Array<{ key: string; value: string }> } {
  const start = lines.findIndex((line) => line.trim() === "结果：");
  if (start < 0) {
    // When it did not finish there is only one reason, after "did not finish:".
    const line = lines.find((item) => item.includes("没有完成：")) ?? lines[0] ?? "";
    return { reply: line.slice(line.indexOf("没有完成：") >= 0 ? line.indexOf("没有完成：") + 5 : 0).trim(), items: [] };
  }
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.trim().startsWith("请结合这份结果"));
  const body = end >= 0 ? rest.slice(0, end) : rest;
  // Itemized results start after "items:"; lists inside the body stay in the body.
  const split = body.findIndex((line) => line.trim() === "逐项：");
  const reply = split >= 0 ? body.slice(0, split) : body;
  const items: Array<{ key: string; value: string }> = [];
  for (const raw of split >= 0 ? body.slice(split + 1) : []) {
    const match = /^-\s*([^：:]{1,40})[：:]\s*(.+)$/u.exec(raw.trim());
    if (match) items.push({ key: match[1]!.trim(), value: match[2]!.trim() });
  }
  return { reply: reply.join("\n").trim(), items };
}