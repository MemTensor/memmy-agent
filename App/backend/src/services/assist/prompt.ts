/**
 * What the executor's Agent is told for an assist request, plus how its reply is turned into "results".
 *
 * <p>The request itself is a card-style brief: who is investigating what, and what is needed. This only
 * writes it as one passage and agrees that the end of the reply carries an item-by-item result section, which
 * the executor's Memmy fills the results table from. The agreement is deliberately loose: without that section
 * the whole reply still works as the result body.</p>
 */
export interface AssistPromptInput {
  /** The requester's name, used to address them in the reply. */
  requesterName: string;
  /** The project name, so the Agent knows which part of the work this is. */
  projectName: string;
  /** Title of what needs to be done. */
  title: string;
  /** Background: why this other computer is being asked for help. */
  reason?: string;
  /** The individual things to do. */
  items: readonly string[];
  /** Conclusions from earlier runs of the same investigation, so a continuation need not re-explain them. */
  earlier?: readonly string[];
  /**
   * Text and scripts sent with the request: before execution they are placed in a directory the executor's
   * Agent can read, and this carries that directory, the file names, and the usage notes the requester wrote.
   * Scripts must run as given, so the prompt says not to rewrite their contents.
   */
  attachments?: readonly AssistPromptAttachment[];
  /**
   * Directory (absolute path) the attachments live in: the prompt names it so the executor's Agent knows where the
   * files are.
   */
  attachmentsDirectory?: string;
  /**
   * Execution boundary: which sensitive operations are allowed this time and what must be avoided otherwise
   * (see assistBoundaryPrompt in `./safety`). It goes after the request body and before the result format; the
   * request body itself is not rewritten. An empty string omits the whole section.
   */
  boundary?: string;
}

/** An attachment already written to disk: the path is the one the executor's Agent can actually read. */
export interface AssistPromptAttachment {
  name: string;
  path: string;
  /**
   * Usage note written by the requester: what this file is and how to use it. Older requests lack it, so a generic line
   * is chosen by file type.
   */
  note?: string;
  /** Script-like: the prompt says to run it as given and not rewrite its contents. */
  executable?: boolean;
}

/**
 * The result format. External Agents write it at the end of the request body; when Memmy executes, it does not
 * appear in the task but is handed to the model as hidden context (the runtime puts it in the system prompt),
 * so the task page shows only the request itself.
 */
export const ASSIST_RESULT_FORMAT = [
  "请直接在这台电脑上完成请求里的事，然后把查到的内容整理成结果。",
  "结论用中文写，最后另起一段，以「结果：」开头，逐项写成一行的「- 名称：内容」，不要写别的格式。"
].join("\n");

/**
 * When Memmy executes, the request body is wrapped in this tag: the task page uses it to show a request card instead of
 * one long passage.
 */
export interface AssistEnvelope {
  requestId: string;
  via: string;
  attempt: number;
}

/**
 * The instruction written for the executor's Agent. When an {@link AssistEnvelope} is given (executed by Memmy),
 * the body is wrapped in `<memmy_assist_request>` and the result format is omitted — that section reaches the
 * model as hidden context via {@link ASSIST_RESULT_FORMAT}.
 */
export function assistPrompt(input: AssistPromptInput, options: { envelope?: AssistEnvelope } = {}): string {
  const body = requestBody(input);
  const boundary = input.boundary ? ["", ...input.boundary.split("\n")] : [];
  const envelope = options.envelope;
  if (!envelope) return [...body, ...boundary, "", ASSIST_RESULT_FORMAT].join("\n");
  const attrs = [
    `request="${attr(envelope.requestId)}"`,
    `from="${attr(input.requesterName)}"`,
    `via="${attr(envelope.via)}"`,
    `attempt="${envelope.attempt}"`
  ].join(" ");
  // The execution boundary is wrapped in the tag too: the task page shows it as a short section outside the request
  // card, and it appears nowhere outside the user message.
  return [`<memmy_assist_request ${attrs}>`, ...body, ...boundary, "</memmy_assist_request>"].join("\n");
}

/** Values inside tag attributes: quotes and angle brackets are stripped so the tag cannot be broken. */
function attr(value: string): string {
  return value.replace(/["<>\n\r]/gu, " ").trim();
}

function requestBody(input: AssistPromptInput): string[] {
  const lines: string[] = [];
  lines.push(`${input.requesterName}正在排查一个问题，需要这台电脑上的信息。`);
  if (input.projectName) lines.push(`这件事发生在协作项目「${input.projectName}」里。`);
  if (input.reason) pushFolded(lines, "背景：", input.reason);
  lines.push("");
  pushFolded(lines, "要做的事：", input.title);
  for (const item of input.items) pushFolded(lines, "- ", item);
  // Attachments come right after the things to do: a file mentioned in the items is described immediately, what it is
  // and how to use it.
  if (input.attachments?.length) {
    lines.push("");
    const directory = input.attachmentsDirectory ?? directoryOf(input.attachments[0]!.path);
    lines.push(`随请求附带的 ${input.attachments.length} 个文件已放在 ${directory}：`);
    for (const attachment of input.attachments) lines.push(`- ${attachment.name}：${attachmentLine(attachment)}`);
  }
  if (input.earlier?.length) {
    lines.push("");
    lines.push("同一次排查里，前面已经完成的几次：");
    for (const summary of input.earlier) pushFolded(lines, "- ", summary);
    lines.push("这次接着上次的结果继续，不必重复前面的步骤。");
  }
  return lines;
}

/**
 * A line appended to every script: the requester supplied a script to have that exact one run, not to have the Agent
 * read the intent and write its own.
 */
const SCRIPT_AS_IS = "运行时直接用这个文件，不要改写内容，也不要另写一份代替它。";

/**
 * How one attachment is described in the prompt: the requester's usage note, plus "run as given" for scripts.
 * Older requests without a note get a generic line by type so the reader looks for usage in the things to do.
 * The description is written on one line: the UI does not read continuation lines in the attachment section.
 */
function attachmentLine(attachment: AssistPromptAttachment): string {
  const note = attachment.note?.replace(/\s+/gu, " ").trim();
  const what = note
    ? sentence(note)
    : attachment.executable
      ? "发起方附带的脚本，用法见上面要做的事。"
      : "发起方附带的资料，用法见上面要做的事。";
  return attachment.executable ? `${what}${SCRIPT_AS_IS}` : what;
}

/** Add a sentence-ending mark: "run this file as given…" is appended after it. */
function sentence(value: string): string {
  return /[。！？.!?]$/u.test(value) ? value : `${value}。`;
}

/**
 * Multi-line content follows the protocol the UI understands: the first line carries the prefix and the rest are
 * indented two spaces. The UI (`collab-assist-protocol`) checks leading whitespace before trimming and folds
 * indented lines back into the previous entry; without this, a multi-line item would show only its first line
 * on the card once the body was relaxed.
 */
function pushFolded(lines: string[], prefix: string, value: string): void {
  const [first = "", ...rest] = value.split(/\r?\n/u);
  lines.push(`${prefix}${first}`);
  for (const line of rest) lines.push(`  ${line}`);
}

/** Take the directory from an attachment path: only a fallback for older callers that omit attachmentsDirectory. */
function directoryOf(path: string): string {
  const at = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return at > 0 ? path.slice(0, at) : path;
}

/** Pull the "results" section out of the reply: the item-by-item `- name: content` description. */
export function parseResultItems(reply: string): Array<{ key: string; value: string }> {
  const items: Array<{ key: string; value: string }> = [];
  const lines = reply.split(/\r?\n/u);
  const start = lines.findIndex((line) => line.trim().startsWith("结果：") || line.trim() === "结果:");
  const region = start >= 0 ? lines.slice(start + 1) : lines;
  for (const line of region) {
    const match = /^\s*[-*]\s*([^：:]{1,40})[：:]\s*(.+)$/u.exec(line);
    if (!match) continue;
    items.push({ key: match[1]!.trim(), value: match[2]!.trim() });
    if (items.length >= 20) break;
  }
  return items;
}

/**
 * Strip the "results" section from the body: the body is the explanation for a human reader and the items have
 * their own table, so it need not be repeated. When the section is absent the reply is returned unchanged.
 */
export function replyWithoutItems(reply: string): string {
  const at = reply.search(/^\s*结果[：:]\s*$/mu);
  return (at >= 0 ? reply.slice(0, at) : reply).trim();
}