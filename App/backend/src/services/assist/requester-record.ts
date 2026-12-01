/**
 * The requester-side record: the requester's messages, the Agent's thinking, descriptions and tool calls in the
 * turn that sent this assist request.
 *
 * <p>The assist session shows both sides the full chain: raw content in the requester's Agent → the request sent
 * → the executor's run → the result the requester received → what happened after receiving it and any reply. The
 * executor's part is uploaded by the executor; this file slices the requester's two parts out of the Agent record
 * on the requester's machine in event order:</p>
 *
 * <ul>
 *   <li><b>origin</b> (before sending): from the start of the turn that sent this request (or from the step of
 *       this request when the same turn already sent another one) up to just before the first terminal result,
 *       including {@code assist ask} itself and the intermediate "not finished yet" {@code assist wait}
 *       calls. When the terminal result arrives in a later turn, turns that waited for this request are
 *       included whole and unrelated turns are skipped.</li>
 *   <li><b>followup</b> (after receiving): from the step of the first terminal result (that step is marked
 *       {@code delivery}) to the end of that turn; when another request is sent in the same turn, cut just
 *       before that request starts. When the terminal result is in another turn, start at that turn's user
 *       message.</li>
 * </ul>
 *
 * <p>Only the turns this assist involves are provided and earlier history is never included; host-injected
 * context in user messages (memory, knowledge base, project background, runtime info) is stripped, skill bodies
 * are not shown, and all text goes through redaction. Two record formats are read: Memmy tasks
 * ({@code websocket_<id>.jsonl}) and DeepSeek Harness sessions ({@code session.v4.jsonl.zstd}, with events
 * carrying a seq).</p>
 */
import { readFile } from "node:fs/promises";

import { loadDeepseekHarnessEvents, redactSecrets } from "@memmy/agent-source-core";

import { isInternalUserMessage, stripInjectedContext } from "../../adapters/outbound/agent-source/session-reference/local-session-reader.js";
import { fitTranscript, type AssistTranscriptItem } from "./transcript.js";

/** The two Agents whose requester records can be read. */
export type RequesterSource = "memmy" | "deepseek_harness";

/**
 * One entry in the record, in the order it happened. {@code turn} is the turn number (starting at 0) and {@code step}
 * is an id shared by entries produced by the same model reply.
 */
export type RecordEntry =
  | { type: "user"; text: string; turn: number; step: number; resultFor?: string }
  | { type: "thinking" | "text"; text: string; turn: number; step: number }
  | {
    type: "tool";
    name: string;
    input: string;
    output: string;
    status: "running" | "done" | "failed";
    turn: number;
    step: number;
    /** The raw command of a command-line tool call: used to recognize those memmy-project assist invocations. */
    command: string;
    /** Skill body: output is not shown. */
    skill?: boolean;
  };

export interface RequesterRecord {
  entries: RecordEntry[];
  /** Turns that have already ended. */
  ended: Set<number>;
}

export interface RequesterSlice {
  /**
   * Whether this request's {@code assist ask} was found in the record: when it is missing (not yet written to disk, or
   * sent from elsewhere) neither part is uploaded.
   */
  found: boolean;
  origin: AssistTranscriptItem[];
  /** null until a terminal result has been obtained. */
  followup: AssistTranscriptItem[] | null;
  /** The turn the followup is in has ended (or was cut off by the next request): no more content will follow. */
  complete: boolean;
}

/** Read one requester record; returns null when the file is missing or unreadable. */
export async function readRequesterRecord(source: RequesterSource, path: string): Promise<RequesterRecord | null> {
  if (source === "deepseek_harness") {
    const events = await loadDeepseekHarnessEvents(path).catch(() => null);
    return events ? parseDeepseekRecord(events as unknown as Array<Record<string, unknown>>) : null;
  }
  const content = await readFile(path, "utf8").catch(() => null);
  return content === null ? null : parseMemmyRecord(content);
}

/**
 * Memmy task record: the first line is metadata, followed in order by user (the start of a turn), assistant
 * ({@code content}, {@code reasoning_content}, {@code tool_calls}), and tool (output for the matching
 * {@code tool_call_id}). Memmy has no end-of-turn marker: a turn ends when the last entry is a reply with no
 * tool calls, or when a following turn has already begun.
 */
export function parseMemmyRecord(content: string): RequesterRecord {
  const entries: RecordEntry[] = [];
  const ended = new Set<number>();
  const tools = new Map<string, Extract<RecordEntry, { type: "tool" }>>();
  let turn = -1;
  let step = 0;
  let finalReply = false;
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    let raw: Record<string, unknown>;
    try {
      raw = record(JSON.parse(line));
    } catch {
      continue;
    }
    if (text(raw.recordType) === "metadata") continue;
    const role = text(raw.role);
    if (role === "user") {
      if (turn >= 0) ended.add(turn);
      turn += 1;
      step += 1;
      finalReply = false;
      const body = messageText(raw.content);
      const resultFor = /^\s*<memmy_assist_result\s+request="([^"]+)"/u.exec(body)?.[1];
      entries.push({ type: "user", text: body, turn, step, ...(resultFor ? { resultFor } : {}) });
      continue;
    }
    if (turn < 0) turn = 0;
    if (role === "assistant") {
      step += 1;
      const reasoning = text(raw.reasoning_content).trim();
      if (reasoning) entries.push({ type: "thinking", text: reasoning, turn, step });
      const reply = messageText(raw.content).trim();
      if (reply) entries.push({ type: "text", text: reply, turn, step });
      const calls = Array.isArray(raw.tool_calls) ? raw.tool_calls.map(record) : [];
      for (const call of calls) {
        const fn = record(call.function);
        const name = text(fn.name) || text(call.name) || "tool";
        const entry = toolEntry(name, parseArguments(fn.arguments ?? call.arguments), turn, step);
        entries.push(entry);
        const id = text(call.id);
        if (id) tools.set(id, entry);
      }
      finalReply = calls.length === 0 && Boolean(reply);
      continue;
    }
    if (role === "tool") {
      const entry = tools.get(text(raw.tool_call_id));
      const output = messageText(raw.content);
      if (entry) {
        entry.output = output;
        entry.status = "done";
      } else {
        entries.push({ ...toolEntry(text(raw.name) || "tool", {}, turn, step), output, status: "done" });
      }
    }
  }
  if (turn >= 0 && finalReply) ended.add(turn);
  return { entries, ended };
}

/**
 * DeepSeek Harness session events: {@code turn/start} begins a turn, and only {@code user/message} entries whose
 * {@code source.kind === "user"} are what the user actually said (memory, project instructions, runtime info and
 * the skill directory are also injected as user/message and are not shown); {@code assistant/message} content
 * blocks carry reasoning and text, and tool calls are taken from the {@code tool/call} / {@code tool/result}
 * events; {@code turn/end} ends a turn.
 */
export function parseDeepseekRecord(events: ReadonlyArray<Record<string, unknown>>): RequesterRecord {
  const entries: RecordEntry[] = [];
  const ended = new Set<number>();
  const tools = new Map<string, Extract<RecordEntry, { type: "tool" }>>();
  const ordered = [...events].sort((left, right) => num(left.seq) - num(right.seq));
  let turn = 0;
  for (const event of ordered) {
    const type = text(event.type);
    const data = record(event.data);
    const eventTurn = typeof data.turn === "number" ? data.turn : turn;
    if (type === "turn/start") {
      turn = eventTurn;
      continue;
    }
    if (type === "turn/end") {
      ended.add(eventTurn);
      continue;
    }
    // Step numbers restart at 1 inside each turn: adding the turn maps them to a globally unique id.
    const step = (typeof data.step === "number" ? data.step : 0) + eventTurn * 10_000;
    if (type === "user/message") {
      if (text(record(data.source).kind) !== "user") continue;
      const body = contentText(data.content);
      if (body.trim()) entries.push({ type: "user", text: body, turn, step: turn * 10_000 });
      continue;
    }
    if (type === "assistant/message") {
      const message = record(data.message);
      for (const block of Array.isArray(message.content) ? message.content.map(record) : []) {
        const kind = text(block.type);
        const body = text(block.text).trim();
        if (kind === "reasoning" && body) entries.push({ type: "thinking", text: body, turn: eventTurn, step });
        else if (kind === "text" && body) entries.push({ type: "text", text: body, turn: eventTurn, step });
      }
      continue;
    }
    if (type === "tool/call") {
      const entry = toolEntry(text(data.name) || "tool", parseArguments(data.arguments), eventTurn, step);
      entries.push(entry);
      const id = text(data.callId);
      if (id) tools.set(id, entry);
      continue;
    }
    if (type === "tool/result") {
      const message = record(data.message);
      const id = text(record(message.source).callId) || text(message.toolCallId);
      const entry = tools.get(id);
      if (!entry) continue;
      entry.output = contentText(message.content);
      entry.status = message.isError === true ? "failed" : "done";
    }
  }
  return { entries, ended };
}

/**
 * One tool call: a command-line tool takes the command as its argument and the description (or the command's first line
 * when absent) as its name; file readers and the like take the path as their name.
 */
function toolEntry(name: string, args: Record<string, unknown>, turn: number, step: number): Extract<RecordEntry, { type: "tool" }> {
  const command = typeof args.command === "string" ? args.command
    : typeof args.cmd === "string" ? args.cmd
      : Array.isArray(args.command) ? args.command.filter((part) => typeof part === "string").join(" ") : "";
  const path = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : "";
  const skill = name === "skill" || /(^|\/)SKILL\.md$/u.test(path);
  const label = command
    ? text(args.description).trim() || firstLine(command)
    : path ? `${name} ${path}` : typeof args.name === "string" && args.name ? `${name} ${args.name}` : name;
  const input = command || (Object.keys(args).length ? JSON.stringify(args, null, 2) : "");
  return { type: "tool", name: label, input, output: "", status: "running", turn, step, command, ...(skill ? { skill: true } : {}) };
}

const ASSIST_COMMAND = /\bassist\s+(ask|wait|status)\b/u;

/** Whether this step is a memmy-project assist invocation; if so, its subcommand is returned. */
function assistAction(entry: RecordEntry): "ask" | "wait" | "status" | null {
  if (entry.type !== "tool" || !entry.command || !/memmy-project/u.test(entry.command)) return null;
  const match = ASSIST_COMMAND.exec(entry.command);
  return match ? match[1] as "ask" | "wait" | "status" : null;
}

/** Which request {@code assist wait|status <id>} is waiting on: the short id or full id written on the command line. */
function targetOf(entry: Extract<RecordEntry, { type: "tool" }>): string {
  const match = /\bassist\s+(?:wait|status)\s+["']?([A-Za-z0-9-]+)/u.exec(entry.command);
  return match?.[1] ?? "";
}

/**
 * The command-line output patterns that mark this request as finished (see resultText in collab-assist-service).
 * Agents often pipe the command through {@code | head} / {@code | tail}, so one pattern is checked at the start
 * and one at the end: the start form is "done: X's … ran on X's computer" and the end form is
 * "…assist ask --continue <short id> was sent". A "not finished yet" output also contains a standalone "done:"
 * line (listing the steps already completed), and that one does not count.
 */
const TERMINAL_OUTPUT = /(^|\n)\s*已完成：[^\s]|assist\s+ask\s+--continue\s+[0-9A-Za-z-]+\s*发出|不要自动重发|这次请求已撤回|这次请求已过期/u;

function isTerminalOutput(output: string): boolean {
  return !/(^|\n)\s*还没结束：/u.test(output) && TERMINAL_OUTPUT.test(output);
}

function sameRequest(token: string, requestId: string, short: string): boolean {
  if (!token) return false;
  return token.toUpperCase() === short || token.toLowerCase() === requestId.toLowerCase();
}

/** Anchors in the record: which request was sent at which step, and at which step its terminal result arrived. */
interface Anchor {
  index: number;
  requestId: string | null;
  kind: "ask" | "wait" | "result";
  terminal: boolean;
}

/** The {@code assist ask} output states which request was sent: "assist request <short id> sent". */
function askedShortId(entry: Extract<RecordEntry, { type: "tool" }>): string {
  return /已发送协助请求\s+([0-9A-Za-z-]+)/u.exec(entry.output)?.[1]?.toUpperCase() ?? "";
}

/**
 * Slice origin and followup for this request. {@code shortId} is the 6-character short id shown on the command line.
 */
export function sliceRequesterRecord(recordValue: RequesterRecord, requestId: string, short: string): RequesterSlice {
  const { entries, ended } = recordValue;
  const anchors: Anchor[] = [];
  entries.forEach((entry, index) => {
    if (entry.type === "user" && entry.resultFor) {
      anchors.push({ index, requestId: entry.resultFor, kind: "result", terminal: true });
      return;
    }
    const action = assistAction(entry);
    if (!action || entry.type !== "tool") return;
    if (action === "ask") {
      const asked = askedShortId(entry);
      const id = asked && sameRequest(asked, requestId, short) ? requestId : asked || null;
      anchors.push({ index, requestId: id, kind: "ask", terminal: Boolean(asked) && isTerminalOutput(entry.output) });
      return;
    }
    const target = targetOf(entry);
    anchors.push({
      index,
      requestId: sameRequest(target, requestId, short) ? requestId : target || null,
      kind: "wait",
      terminal: isTerminalOutput(entry.output)
    });
  });
  const ask = anchors.find((anchor) => anchor.kind === "ask" && anchor.requestId === requestId);
  if (!ask) return { found: false, origin: [], followup: null, complete: false };
  const terminal = anchors.find((anchor) => anchor.index >= ask.index && anchor.requestId === requestId && anchor.terminal) ?? null;
  const others = anchors.filter((anchor) => anchor.requestId !== requestId);

  const turnOf = (index: number) => entries[index]!.turn;
  const turnStart = (turn: number) => entries.findIndex((entry) => entry.turn === turn);
  const turnEnd = (turn: number) => {
    let last = -1;
    entries.forEach((entry, index) => {
      if (entry.turn === turn) last = index;
    });
    return last + 1;
  };
  /**
   * Where the step of one ask begins: thinking and descriptions from the same model reply count, and so does the step
   * that wrote the request file.
   */
  const boundary = (askIndex: number): number => {
    const entry = entries[askIndex] as Extract<RecordEntry, { type: "tool" }>;
    const turn = entry.turn;
    const start = turnStart(turn);
    const stepStart = (index: number) => {
      let first = index;
      while (first - 1 >= start && entries[first - 1]!.step === entries[index]!.step) first -= 1;
      return first;
    };
    let result = stepStart(askIndex);
    const file = /--file\s+["']?([^\s"']+)/u.exec(entry.command)?.[1];
    if (file) {
      for (let index = result - 1; index >= start; index -= 1) {
        if (anchors.some((anchor) => anchor.index === index)) break;
        const candidate = entries[index]!;
        if (candidate.type === "tool" && candidate.input.includes(file)) {
          result = stepStart(index);
          break;
        }
      }
    }
    return result;
  };
  /** Start of another request after {@code after} in the same turn: this segment is cut just before it. */
  const nextAskBoundary = (after: number, turn: number): number | null => {
    const next = others.find((anchor) => anchor.kind === "ask" && anchor.index > after && turnOf(anchor.index) === turn);
    return next ? Math.max(after + 1, boundary(next.index)) : null;
  };

  // origin: from the start of the turn that sent it, or from the step of this request when the same turn already sent
  // another one.
  const askTurn = turnOf(ask.index);
  const askTurnStart = turnStart(askTurn);
  const ownBoundary = boundary(ask.index);
  const earlier = anchors.some((anchor) => anchor.index >= askTurnStart && anchor.index < ownBoundary && anchor.requestId !== requestId);
  const originStart = earlier ? ownBoundary : askTurnStart;
  const ranges: Array<[number, number]> = [];
  if (terminal && turnOf(terminal.index) === askTurn) {
    ranges.push([originStart, terminal.index]);
  } else {
    const cut = nextAskBoundary(ask.index, askTurn);
    ranges.push([originStart, cut ?? turnEnd(askTurn)]);
    // The terminal result came in a later turn: turns that waited for this request are included whole, and
    // unrelated turns are skipped.
    const lastTurn = terminal ? turnOf(terminal.index) : Number.POSITIVE_INFINITY;
    const waited = new Set(anchors
      .filter((anchor) => anchor.requestId === requestId && anchor.kind === "wait" && !anchor.terminal)
      .map((anchor) => turnOf(anchor.index))
      .filter((turn) => turn > askTurn && turn < lastTurn));
    for (const turn of [...waited].sort((left, right) => left - right)) ranges.push([turnStart(turn), turnEnd(turn)]);
  }
  const origin = toItems(ranges.flatMap(([from, to]) => entries.slice(from, to)), null);

  if (!terminal) return { found: true, origin, followup: null, complete: false };
  const resultTurn = turnOf(terminal.index);
  let followStart = terminal.index;
  if (resultTurn !== askTurn) {
    const start = turnStart(resultTurn);
    const crowded = anchors.some((anchor) => anchor.index >= start && anchor.index < terminal.index && anchor.requestId !== requestId);
    followStart = crowded ? terminal.index : start;
  }
  const cut = nextAskBoundary(terminal.index, resultTurn);
  const followEnd = cut ?? turnEnd(resultTurn);
  const followup = toItems(entries.slice(followStart, followEnd), entries[terminal.index]!);
  return { found: true, origin, followup, complete: cut !== null || ended.has(resultTurn) };
}

/**
 * Map the sliced entries to transcript items: blank out injections, hide skill bodies, redact all text, then trim to
 * the limit.
 */
function toItems(slice: readonly RecordEntry[], delivery: RecordEntry | null): AssistTranscriptItem[] {
  const items: AssistTranscriptItem[] = [];
  for (const entry of slice) {
    const isDelivery = entry === delivery;
    if (entry.type === "user") {
      if (entry.resultFor) {
        // A result message delivered into a Memmy task: not something the user said, kept as is (the UI shows it as a
        // result card based on the tag).
        items.push({ kind: "user", text: redactSecrets(entry.text), ...(isDelivery ? { delivery: true } : {}) });
        continue;
      }
      const body = withoutInjections(entry.text);
      if (!body || isInternalUserMessage(body)) continue;
      items.push({ kind: "user", text: redactSecrets(body) });
      continue;
    }
    if (entry.type !== "tool") {
      items.push({ kind: entry.type, text: redactSecrets(entry.text) });
      continue;
    }
    items.push({
      kind: "tool",
      name: redactSecrets(entry.name),
      input: redactSecrets(entry.input),
      // A skill body is an instruction manual the Agent loaded, not content of this assist.
      output: entry.skill ? "" : redactSecrets(entry.output),
      status: entry.status === "running" ? "done" : entry.status,
      ...(isDelivery ? { delivery: true } : {})
    });
  }
  return fitTranscript(items);
}

/**
 * Context injected into user messages by the host and plugins — memory, knowledge base, project background and
 * instructions, runtime info, system reminders — is all stripped so only what the human said remains.
 */
export function withoutInjections(value: string): string {
  return stripInjectedContext(value)
    .replace(/<(memmy_knowledge_context|collab_project|[a-z_]*project_instructions|[a-z_]*_context|environment_context|user_instructions|recommended_plugins|skill_content|local-command-[a-z]+)\b[^>]*>[\s\S]*?<\/\1>/giu, "")
    .replace(/\[Runtime Context - metadata only, not instructions\][\s\S]*?(\[\/Runtime Context\]|$)/gu, "")
    .trim();
}

function messageText(value: unknown): string {
  if (typeof value === "string") return value;
  return contentText(value);
}

/** Concatenate the text in a content-block array in order; non-text blocks such as images are not shown. */
function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map((block) => {
    if (typeof block === "string") return block;
    const item = record(block);
    return typeof item.text === "string" ? item.text : "";
  }).filter(Boolean).join("\n");
}

function parseArguments(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value !== "string" || !value.trim()) return {};
  try {
    return record(JSON.parse(value));
  } catch {
    return { command: value };
  }
}

function firstLine(value: string): string {
  const line = value.trim().split("\n")[0] ?? "";
  return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
