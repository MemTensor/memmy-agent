/**
 * ACP (Agent Client Protocol) client: drives an agent over stdio, opening a session, sending a prompt,
 * streaming progress, answering permission requests and resuming a session.
 *
 * <p>The protocol is JSON-RPC 2.0 with one message per line. The assist flow only needs a few methods:
 * {@code initialize}, {@code session/new} and {@code session/prompt}; resuming uses {@code session/load} to
 * reconnect to the same session. Approval requests raised mid-run are always granted automatically — the
 * executor authorized this assist, which is taken to mean the agent may do its usual work with its own
 * capabilities, so she is not interrupted item by item.</p>
 *
 * <p>No file or terminal proxying happens here: the client declares neither fs nor terminal capabilities,
 * so the agent reads and writes local files with its own tools, and failures or out-of-scope access are
 * its own business. Whatever it produced ends up in its reply.</p>
 */

import { shellLaunch } from "./executables.js";
import { ASSIST_TRANSCRIPT_PART_BYTES, clipBytes, type AssistTranscriptItem } from "./transcript.js";

/** One step of the run: what was done and what came back. */
export interface AssistStep {
  text: string;
  output?: string;
}

export interface AcpRunOptions {
  /** Resolved executable path or command name. */
  command: string;
  args: readonly string[];
  /** The agent's working directory: the project folder. */
  cwd: string;
  env?: Readonly<Record<string, string>>;
  /** The prompt for this run. */
  prompt: string;
  /** Resume an existing session; a new one opens when empty. Used for follow-up runs. */
  sessionId?: string;
  /** Called as each step happens: the executor's Memmy uses it for live display. */
  onStep?: (step: AssistStep) => void;
  /** Called with the whole transcript whenever it changes: narration and tool calls in order. */
  onTranscript?: (items: AssistTranscriptItem[]) => void;
  /** Called once the session is established: record the id and reuse it on the next request. */
  onSession?: (sessionId: string) => void;
  /** Stop the run: kills the child process and ends the prompt as cancelled. */
  signal?: AbortSignal;
  /** Longest single request. Without it this run has no limit: ./runner defaults an assist run to 30 minutes. */
  timeoutMs?: number;
  /** Agent name, used only when composing reasons for people to read (e.g. a "… returned an error: …" line);
   *  defaults to "Agent". */
  agentName?: string;
  /**
   * Upper bound for the authenticate call when sign-in is needed; 15 seconds by default. Some agents' sign-in
   * methods never respond (QwenWork was still silent after 120 seconds in testing), so we cannot wait with them.
   */
  authTimeoutMs?: number;
  /**
   * Session options to set once the session exists (ACP {@code session/set_config_option}): configId → value.
   * Values match an option's value exactly first, then its display name case-insensitively; when the agent does
   * not support the option or the call fails, the run proceeds anyway.
   */
  sessionConfig?: Readonly<Record<string, string>>;
  /**
   * How to answer the agent's approval requests during this run: `deny` refuses everything (the run that started
   * automatically under a time-limited grant), `allow` grants once (the run she clicked allow for in the
   * authorization dialog). Defaults to `deny`: without knowing how she started it, nothing is granted.
   */
  approval?: AssistApproval;
  /**
   * Mode applied once the session exists: which session option to set, and what to fall back to when it cannot
   * be set (see `sessionMode` in `./recipes`). It makes the agent's own approval behavior take effect instead of
   * inheriting her usual settings.
   */
  sessionMode?: AssistSessionMode;
  /** Operations skipped by the assist rules: a one-line title, with the command or path as detail. Delivered back
   *  with the result. */
  onSkipped?: (skipped: { title: string; detail?: string }) => void;
}

/** Policy for the agent's approval requests during a run: refuse and record the skipped operation, or grant once. */
export type AssistApproval = "deny" | "allow";

/**
 * Session mode: after the session is created set {@code configId} to {@code value}; when that cannot be set
 * (adapters fall back to a nearby tier when the model does not support one), read the current value back and
 * switch to {@code fallback} if it is not {@code value}. With neither available, leave everything as is.
 */
export interface AssistSessionMode {
  configId: string;
  value: string;
  fallback?: string;
}

export interface AcpRunResult {
  reply: string;
  steps: AssistStep[];
  /** Full transcript: the agent's narration (agent_message_chunk), thinking (agent_thought_chunk) and tool calls
   *  (tool_call / tool_call_update). */
  transcript: AssistTranscriptItem[];
  /** Operations skipped by the assist rules and never executed (the ones refused when the agent asked approval). */
  skipped: Array<{ title: string; detail?: string }>;
  sessionId: string | null;
}

/**
 * Builds the full transcript from ACP session/update events: narration chunks are appended to the same entry,
 * while a tool call starts a new one; tool calls merge later updates by toolCallId and their output keeps the
 * original line breaks.
 */
export class AcpTranscriptCollector {
  readonly items: AssistTranscriptItem[] = [];
  private readonly tools = new Map<string, Extract<AssistTranscriptItem, { kind: "tool" }>>();

  /** Returns whether this update changed the transcript. */
  consume(update: Record<string, unknown>): boolean {
    const kind = String(update.sessionUpdate ?? "");
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      // Narration and thinking each append chunks to the same entry; when they alternate a new entry starts so
      // the order is kept.
      const itemKind = kind === "agent_thought_chunk" ? "thinking" : "text";
      const content = update.content as { type?: string; text?: string } | undefined;
      if (content?.type !== "text" || !content.text) return false;
      const last = this.items[this.items.length - 1];
      if (last && last.kind === itemKind) {
        if (last.truncated) return false;
        const joined = clipBytes(`${last.text}${content.text}`, ASSIST_TRANSCRIPT_PART_BYTES);
        if (joined !== `${last.text}${content.text}`) last.truncated = true;
        last.text = joined;
      } else {
        this.items.push({ kind: itemKind, text: clipBytes(content.text, ASSIST_TRANSCRIPT_PART_BYTES) });
      }
      return true;
    }
    if (kind !== "tool_call" && kind !== "tool_call_update") return false;
    const id = typeof update.toolCallId === "string" ? update.toolCallId : "";
    let item = id ? this.tools.get(id) : undefined;
    if (!item) {
      item = { kind: "tool", name: "执行了一步", input: "", output: "", status: "running" };
      if (id) this.tools.set(id, item);
      this.items.push(item);
    }
    if (typeof update.title === "string" && update.title.trim()) item.name = update.title.trim();
    if (update.rawInput !== undefined && !item.input) item.input = clipBytes(formatInput(update.rawInput), ASSIST_TRANSCRIPT_PART_BYTES);
    const output = readFullToolOutput(update.content) || formatRaw(update.rawOutput);
    if (output) {
      const clipped = clipBytes(output, ASSIST_TRANSCRIPT_PART_BYTES);
      if (clipped !== output) item.truncated = true;
      item.output = clipped;
    }
    const status = typeof update.status === "string" ? update.status : "";
    if (status === "completed") item.status = "done";
    else if (status === "failed") item.status = "failed";
    return true;
  }

  /** Wraps up: tool calls still running settle according to how this run ended. */
  settle(succeeded: boolean): AssistTranscriptItem[] {
    for (const item of this.items) {
      if (item.kind === "tool" && item.status === "running") item.status = succeeded ? "done" : "failed";
    }
    return this.snapshot();
  }

  snapshot(): AssistTranscriptItem[] {
    return this.items.map((item) => ({ ...item }));
  }
}

/** Tool call input: command-line tools pass the raw command, everything else is formatted as JSON. */
function formatInput(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    for (const key of ["command", "cmd"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return value;
      if (Array.isArray(value) && value.every((part) => typeof part === "string")) return value.join(" ");
    }
  }
  return formatRaw(raw);
}

function formatRaw(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw === "string") return raw;
  try {
    return JSON.stringify(raw, null, 2);
  } catch {
    return "";
  }
}

/** Full tool call output: text from content blocks is joined as is, and a diff block becomes a line naming the
 *  edited path. */
function readFullToolOutput(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const block = item as { type?: string; content?: { text?: string }; text?: string; path?: string; newText?: string };
    if (block.type === "content" && block.content?.text) parts.push(block.content.text);
    else if (block.type === "text" && block.text) parts.push(block.text);
    else if (block.type === "diff" && block.path) parts.push(`修改 ${block.path}${block.newText ? `\n${block.newText}` : ""}`);
  }
  return parts.join("\n");
}

/** Fails to start, needs sign-in, fails midway, times out: each carries one reason line the two sides can read
 *  directly. */
export class AcpError extends Error {
  /** Transcript recorded before a midway failure: a failed run still has to show both sides how far it got. */
  transcript?: AssistTranscriptItem[];
  /** Operations skipped by the rules before the midway failure. */
  skipped?: Array<{ title: string; detail?: string }>;
  /** JSON-RPC error code: only needed to decide whether sign-in is required (some agents use -32000 for
   *  authentication). */
  code?: number;
  constructor(
    message: string,
    readonly kind: "unavailable" | "failed" | "timeout" | "cancelled" | "unauthenticated"
  ) {
    super(message);
    this.name = "AcpError";
  }
}

/**
 * Whether this error means sign-in comes first: the JSON-RPC error mentions authentication, or it uses the generic
 * server error code -32000 (QwenWork returns "Authentication required" with it, Cursor uses it for authentication
 * too). It separates "the agent itself is broken" from "signing in would make it work", and the layer above
 * starts sign-in for the latter.
 */
export function isAuthenticationError(error: unknown): boolean {
  if (!(error instanceof AcpError)) return false;
  if (/auth|authenticat|unauthor|login|log in|登录/iu.test(error.message)) return true;
  return error.code === -32000;
}

/**
 * Some agents report errors as normal answers: when Cursor's account is misconfigured it still ends with
 * {@code end_turn}, and the reply is just {@code Error: I: WritableIterable is closed}, which hides the real cause.
 * Such a reply must be treated as a failure rather than handed to the requester as an answer. It matches only a
 * reply that starts with Error:, has no line breaks, is short, and comes with no tool calls in this run; a normal
 * answer that mentions Error: is not treated as a failure.
 */
export const REPLY_ERROR_MAX_CHARS = 400;

export function assistReplyError(reply: string, toolCalls: number, agentName = "Agent"): string | null {
  const text = reply.trim();
  if (!text.startsWith("Error:") && !QUOTA_REPLY.test(text)) return null;
  // Work happened even though it failed; the process itself is worth showing, so use the normal path.
  if (toolCalls > 0) return null;
  // Several lines or a long passage reads more like a real answer (an explanation of a log containing errors, say).
  if (text.includes("\n") || text.length > REPLY_ERROR_MAX_CHARS) return null;
  return `${agentName} 返回错误：${text}`;
}

/**
 * Replies about quota or billing: when the model quota runs out, Cursor also ends with {@code end_turn} and the
 * reply is a single line, either "Upgrade your plan to continue" or "You have an unpaid invoice …". These are
 * treated as failures just like the Error: case above.
 */
const QUOTA_REPLY = /^(?:upgrade your plan|you have an unpaid invoice|you(?:'ve| have) (?:hit|reached) your usage limit)/iu;

/**
 * Cursor's ACP appends a line {@code Error: RetriableError: WritableIterable is closed} to the end of the reply when
 * a run finishes, even for normal answers (verified 2026-11-05 with version 2026.11.05). That line is not part of
 * this run's content and is removed from the reply.
 */
const TRAILING_STREAM_NOISE = /(?:^|\n)\s*Error:[^\n]*WritableIterable is closed\.?\s*$/u;

/** Removes the trailing stream-closed error line; returns the input unchanged when it is absent. */
export function stripTrailingStreamNoise(text: string): string {
  let current = text;
  while (TRAILING_STREAM_NOISE.test(current)) current = current.replace(TRAILING_STREAM_NOISE, "");
  return current;
}

/** Upper bound for a single request: 30 minutes at most. A timeout counts as a failure and tells the requester. */
export const ACP_TIMEOUT_MS = 30 * 60 * 1000;

/** Upper bound for authenticate when sign-in is needed: QwenWork's method never responds, so do not wait with it. */
export const AUTH_TIMEOUT_MS = 15_000;

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/** JSON-RPC connection with one message per line. */
class JsonRpcConnection {
  private buffer = "";
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();

  constructor(
    private readonly write: (line: string) => void,
    private readonly onNotification: (method: string, params: unknown) => void,
    private readonly onRequest: (id: number, method: string, params: unknown) => void
  ) {}

  request(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  notify(method: string, params: unknown): void {
    this.write(JSON.stringify({ jsonrpc: "2.0", method, params }));
  }

  reply(id: number, result: unknown): void {
    this.write(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }

  fail(id: number, message: string): void {
    this.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message } }));
  }

  /** Feeds child process output in; returning false means the line is not JSON and the caller can ignore it. */
  receive(chunk: string): void {
    this.buffer += chunk;
    let at: number;
    while ((at = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, at).trim();
      this.buffer = this.buffer.slice(at + 1);
      if (line) this.handle(line);
    }
  }

  /** When the child exits, fails every request still waiting so callers never hang. */
  close(message: string): void {
    for (const [, pending] of this.pending) pending.reject(new AcpError(message, "failed"));
    this.pending.clear();
  }

  private handle(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof message.method === "string") {
      if (message.id === undefined) {
        this.onNotification(message.method, message.params);
        return;
      }
      // The agent is calling back into the client (approval, for instance): a reply is mandatory or it waits forever.
      this.onRequest(Number(message.id), message.method, message.params);
      return;
    }
    const id = Number(message.id);
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    if (message.error) {
      const detail = message.error as { message?: string; code?: number };
      const error = new AcpError(detail.message || "Agent 返回错误", "failed");
      // Keep the code: it is needed to decide whether sign-in is required (see {@link isAuthenticationError}).
      if (typeof detail.code === "number") error.code = detail.code;
      pending.reject(error);
      return;
    }
    pending.resolve(message.result);
  }
}

/**
 * Picks the one stderr line that actually explains what happened when the agent exits abnormally.
 *
 * <p>After a Node crash the last line is only a version number (`Node.js v22.23.1`), so using it as the reason
 * would produce "the agent interrupted this run: Node.js v22.23.1" and neither side would know what happened.
 * Version lines are filtered out first, then the lines are scanned backwards for an error line (`Error:` /
 * `error:` / `failed`), and if none matches the last non-version line is used.</p>
 */
export function assistFailureReason(stderr: string): string | null {
  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !isVersionLine(line));
  if (lines.length === 0) return null;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (/(?:^|\s)(?:[A-Za-z]*Error|error)\s*:|\bfail(?:ed|ure)\b/iu.test(line)) return line;
  }
  return lines[lines.length - 1]!;
}

/** `Node.js v22.23.1` or a bare `v22.23.1`: these are only runtime version numbers, not reasons. */
function isVersionLine(line: string): boolean {
  return /^Node\.js v\d/iu.test(line) || /^v\d+\.\d+\.\d+$/u.test(line);
}

/** Extracts one step of progress from a session/update notification: body chunks are joined, tool calls recorded
 *  one by one. */
function readUpdate(update: Record<string, unknown>): { text?: string; step?: AssistStep } {
  const kind = String(update.sessionUpdate ?? "");
  if (kind === "agent_message_chunk") {
    const content = update.content as { type?: string; text?: string } | undefined;
    return content?.type === "text" && content.text ? { text: content.text } : {};
  }
  if (kind === "tool_call") {
    const title = String(update.title ?? "执行了一步");
    return { step: { text: title } };
  }
  if (kind === "tool_call_update") {
    const title = typeof update.title === "string" ? update.title : "";
    const status = typeof update.status === "string" ? update.status : "";
    const output = readToolOutput(update.content);
    if (!title && !output) return {};
    return {
      step: {
        text: title || "执行了一步",
        ...(output ? { output } : {}),
        // Status only decides whether this step is running or finished; display follows the latest update.
        ...(status === "failed" ? { output: output ? `${output}（失败）` : "失败" } : {})
      }
    };
  }
  return {};
}

/** Tool call output may be an array of content blocks: take their text and flatten it into one line. */
function readToolOutput(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const block = item as { type?: string; content?: { text?: string }; text?: string };
    if (block.type === "content" && block.content?.text) parts.push(block.content.text);
    else if (block.type === "text" && block.text) parts.push(block.text);
  }
  return parts.join(" ").replace(/\s+/gu, " ").trim().slice(0, 1_500);
}

/**
 * Runs one round in the background: starts the agent, opens or resumes a session, sends the prompt, and collects
 * the reply and every step. A failure midway throws {@link AcpError}, which the caller turns into a failure reason
 * both sides can read.
 */
export async function runAcpAgent(options: AcpRunOptions): Promise<AcpRunResult> {
  const { spawn } = await import("node:child_process");
  const steps: AssistStep[] = [];
  const transcript = new AcpTranscriptCollector();
  /** Operations skipped by the rules and never executed: delivered back with the result on both finish and failure. */
  const skippedSteps: Array<{ title: string; detail?: string }> = [];
  let reply = "";
  let sessionId: string | null = options.sessionId ?? null;
  let settled = false;
  /**
   * The prompt for this run has been sent. On resume, {@code session/load} replays the whole session history as
   * {@code session/update} first (that is what ACP specifies); those events belong to earlier requests and must not
   * count toward this run's transcript or reply, so only updates after the prompt are collected.
   */
  let prompting = false;

  // Most npm-installed CLIs on Windows only ship `.cmd`, and spawning it from Node directly gives ENOENT;
  // cmd.exe interprets it instead. On other platforms shellLaunch returns the input unchanged, so launching stays
  // exactly as it was.
  const launch = shellLaunch(options.command, [...options.args]);
  const child = spawn(launch.command, launch.args, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    stdio: ["pipe", "pipe", "pipe"],
    ...(launch.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
  });

  const finish = (error?: AcpError, result?: AcpRunResult) => {
    if (settled) return;
    settled = true;
    cleanup();
    transcript.settle(!error);
    if (error) rejectRun(Object.assign(error, { transcript: transcript.snapshot(), skipped: [...skippedSteps] }));
    else resolveRun(result ?? { reply, steps, transcript: transcript.snapshot(), skipped: [...skippedSteps], sessionId });
  };

  let resolveRun: (value: AcpRunResult) => void = () => undefined;
  let rejectRun: (error: Error) => void = () => undefined;
  const done = new Promise<AcpRunResult>((resolve, reject) => {
    resolveRun = resolve;
    rejectRun = reject;
  });

  const connection = new JsonRpcConnection(
    // Do not write to stdin once the run is settled: the child's stream is closed, and writing only throws
    // ERR_STREAM_WRITE_AFTER_END.
    (line) => {
      if (settled || child.stdin.destroyed || !child.stdin.writable) return;
      child.stdin.write(`${line}\n`);
    },
    (method, params) => {
      if (method !== "session/update") return;
      const payload = params as { sessionId?: string; update?: Record<string, unknown> };
      if (payload.sessionId) sessionId = payload.sessionId;
      if (!prompting) return;
      const update = payload.update ?? {};
      const read = readUpdate(update);
      if (transcript.consume(update)) options.onTranscript?.(transcript.snapshot());
      if (read.text) reply += read.text;
      if (read.step) {
        steps.push(read.step);
        options.onStep?.(read.step);
      }
    },
    (id, method, params) => {
      if (method === "session/request_permission") {
        // The agent is asking approval for one step. Either this run started automatically under a time-limited
        // grant, or the agent judged it risky: nothing is granted, and the step is recorded as a skipped operation
        // so the requester can see what was not done. Only the run she approved in the dialog is granted, and only
        // once.
        const payload = params as {
          toolCall?: { title?: string; rawInput?: unknown };
          options?: Array<{ optionId?: string; kind?: string }>;
        };
        const approve = options.approval === "allow";
        const choice = approve ? pickAllowOption(payload.options) : pickRejectOption(payload.options);
        if (approve && choice) {
          connection.reply(id, { outcome: { outcome: "selected", optionId: choice } });
          return;
        }
        if (!approve) {
          recordSkippedStep(payload.toolCall);
          if (choice) {
            connection.reply(id, { outcome: { outcome: "selected", optionId: choice } });
            return;
          }
          // It offered no refusing option: cancel the step outright and never grant it.
          connection.reply(id, { outcome: { outcome: "cancelled" } });
          return;
        }
        connection.reply(id, { outcome: { outcome: "cancelled" } });
        return;
      }
      // No other client capability (file access, terminal) is declared, so tell the other side it is unsupported.
      connection.fail(id, `${method} 不在支持范围内`);
    }
  );

  /**
   * Records the step the agent asked approval for as a skipped operation: the matching tool entry in the transcript
   * is marked skipped (the latest still-running entry with the same title), and a new one is added when nothing
   * matches. The title comes from {@code toolCall.title}, the detail from the command or path in {@code rawInput},
   * clipped to 300 characters.
   */
  const recordSkippedStep = (toolCall: { title?: string; rawInput?: unknown } | undefined): void => {
    const title = typeof toolCall?.title === "string" && toolCall.title.trim() ? toolCall.title.trim() : "一项操作";
    const detail = skippedDetail(toolCall?.rawInput);
    const skipped = { ...(detail ? { title, detail } : { title }) };
    skippedSteps.push(skipped);
    const items = transcript.items;
    const existing = [...items].reverse().find((item) =>
      item.kind === "tool" && item.status === "running" && (item.name === title || !detail));
    if (existing && existing.kind === "tool") {
      existing.status = "skipped";
      if (detail && !existing.input) existing.input = detail;
    } else {
      items.push({ kind: "tool", name: title, input: detail, output: "按协助规则没有执行", status: "skipped" });
    }
    options.onTranscript?.(transcript.snapshot());
    options.onSkipped?.(skipped);
  };

  let stderrTail = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => connection.receive(chunk));
  child.stderr.on("data", (chunk: string) => {
    stderrTail = `${stderrTail}${chunk}`.slice(-2_000);
  });

  const timer = options.timeoutMs === undefined ? null : setTimeout(() => {
    finish(new AcpError("这次执行超过了 30 分钟，已停止", "timeout"));
    child.kill("SIGTERM");
  }, options.timeoutMs);

  const onAbort = () => {
    if (sessionId) connection.notify("session/cancel", { sessionId });
    finish(new AcpError("执行已停止", "cancelled"));
    child.kill("SIGTERM");
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  // Pausing or stopping may have happened before the agent was started (this is an async function and the event
  // already fired): catch up here so the request never waits forever.
  if (options.signal?.aborted) onAbort();

  function cleanup(): void {
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    if (!child.stdin.destroyed && child.stdin.writable) {
      child.stdin.on("error", () => undefined);
      child.stdin.end();
    }
    if (!child.killed) child.kill("SIGTERM");
  }

  child.on("error", (error: NodeJS.ErrnoException) => {
    finish(new AcpError(error.code === "ENOENT"
      ? "这个 Agent 还没有安装，或者它的启动命令不在这台电脑上"
      : `无法启动这个 Agent：${error.message}`, "unavailable"));
  });

  child.on("exit", (code) => {
    connection.close(`Agent 退出了（${code ?? "unknown"}）`);
    if (settled) return;
    const reason = assistFailureReason(stderrTail);
    finish(new AcpError(reason ? `Agent 中断了这次执行：${reason}` : "Agent 中断了这次执行", "failed"));
  });

  void (async () => {
    try {
      const initialized = await connection.request("initialize", {
        protocolVersion: 1,
        // No fs or terminal declared: file access and commands are carried out by the agent itself.
        clientCapabilities: {}
      }) as { authMethods?: Array<{ id?: string; name?: string }> } | undefined;
      const authMethods = (initialized?.authMethods ?? [])
        .map((method) => method?.id)
        .filter((id): id is string => typeof id === "string" && id.length > 0);

      /** Session options the agent reported when the session opened (model, mode, and so on), used to look up
       *  values for {@link AcpRunOptions.sessionConfig}. */
      let configOptions: AcpConfigOption[] = [];

      /** Resumes the existing session; when it cannot be resumed (or there is none) a new one is opened. */
      const openSession = async (): Promise<string> => {
        if (sessionId) {
          try {
            const loaded = await connection.request("session/load", { sessionId, cwd: options.cwd, mcpServers: [] }) as
              { configOptions?: AcpConfigOption[] } | null | undefined;
            configOptions = Array.isArray(loaded?.configOptions) ? loaded.configOptions : [];
            return sessionId;
          } catch {
            // This agent cannot resume that session (version changed, session cleaned up): open a new one and
            // continue as usual.
          }
        }
        const session = await connection.request("session/new", { cwd: options.cwd, mcpServers: [] }) as {
          sessionId?: string;
          configOptions?: AcpConfigOption[];
        };
        if (typeof session.sessionId !== "string") throw new AcpError("Agent 没有给我们一个会话", "failed");
        configOptions = Array.isArray(session.configOptions) ? session.configOptions : [];
        return session.sessionId;
      };

      /**
       * Only calls authenticate when sign-in is actually needed. It used to be called unconditionally after
       * initialize, and QwenWork's sign-in method never responds (still silent after 120 seconds in testing), which
       * blocked sessions that would otherwise have worked. A short timeout applies here; on timeout sign-in counts as
       * incomplete and the layer above starts the browser sign-in.
       */
      const authenticate = async (): Promise<void> => {
        const methodId = authMethods[0]!;
        await withTimeout(
          connection.request("authenticate", { methodId }),
          options.authTimeoutMs ?? AUTH_TIMEOUT_MS,
          () => new AcpError("Agent 要求登录，但它的登录方法没有回应", "unauthenticated")
        );
      };

      const unauthenticated = (error: unknown): AcpError => {
        const reason = error instanceof Error ? error.message.trim() : "";
        return new AcpError(reason ? `这个 Agent 需要先登录：${reason}` : "这个 Agent 需要先登录", "unauthenticated");
      };

      let opened: string;
      try {
        opened = await openSession();
      } catch (error) {
        if (!isAuthenticationError(error)) throw error;
        // It requires sign-in. With no sign-in method it cannot be authenticated here, but the error still means
        // signing in would make it work, so let the layer above prompt for sign-in.
        if (authMethods.length === 0) throw unauthenticated(error);
        // Try its first sign-in method once, then open the session again if that succeeds.
        try {
          await authenticate();
        } catch (authFailure) {
          // The sign-in method itself failed and the conclusion is still "sign-in required": the session already
          // said so explicitly, and this was only a convenience attempt. With Codex the first method is an API key,
          // and without one configured it returns -32603 "CODEX_API_KEY or OPENAI_API_KEY is not set", which does not
          // mention sign-in; throwing that as is would stop the layer above from starting browser sign-in and leave
          // an unintelligible failure. Only a cancelled run keeps its own error.
          if (authFailure instanceof AcpError && authFailure.kind === "cancelled") throw authFailure;
          throw unauthenticated(error);
        }
        try {
          opened = await openSession();
        } catch (retry) {
          throw isAuthenticationError(retry) ? unauthenticated(retry) : retry;
        }
      }
      sessionId = opened;
      options.onSession?.(opened);

      // Session options the recipe asks for (Cursor uses the Auto model throughout, for example): if they cannot be
      // set, the agent runs with its own settings rather than letting this step block the run.
      for (const [configId, wanted] of Object.entries(options.sessionConfig ?? {})) {
        const value = resolveConfigValue(configOptions, configId, wanted);
        if (value === null) continue;
        await connection.request("session/set_config_option", { sessionId, configId, value }).catch(() => undefined);
      }
      // The mode used for assisted runs: it makes the agent's own approval behavior take effect instead of
      // inheriting her usual settings.
      if (options.sessionMode) await applySessionMode(connection, sessionId, options.sessionMode, configOptions);

      prompting = true;
      try {
        await connection.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: options.prompt }]
        });
      } catch (error) {
        // Some agents report no sign-in method at initialize and only return authentication required once they
        // actually start working.
        if (isAuthenticationError(error)) throw unauthenticated(error);
        throw error;
      }
      // The stream-closed error Cursor appends is not run content: strip it from the reply and from the last
      // narration entry in the transcript.
      const rawReply = reply;
      reply = stripTrailingStreamNoise(reply);
      const lastText = [...transcript.items].reverse().find((item) => item.kind === "text");
      if (lastText && lastText.kind === "text") lastText.text = stripTrailingStreamNoise(lastText.text);
      const toolCalls = transcript.items.filter((item) => item.kind === "tool").length;
      // Cursor treats "account problem" and "quota exhausted" as a normal finish, with the reply being a single
      // Error: … or Upgrade your plan … line. The same holds when only the stream-closed line remains: the agent
      // accomplished nothing, and such a reply cannot pass as an answer.
      const replyError = assistReplyError(reply.trim() ? reply : rawReply, toolCalls, options.agentName ?? "Agent");
      if (replyError) throw new AcpError(replyError, "failed");
      finish(undefined, {
        reply: reply.trim(),
        steps,
        transcript: transcript.settle(true),
        skipped: [...skippedSteps],
        sessionId
      });
    } catch (error) {
      finish(error instanceof AcpError ? error : new AcpError(
        error instanceof Error ? error.message : "Agent 执行失败", "failed"));
    }
  })();

  return done;
}

/** Adds a timeout to a request: expiry throws the caller's error, and a later failure of the request never becomes
 *  an unhandled rejection. */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout: () => AcpError): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new AcpError(String(error), "failed"));
      }
    );
  });
}

/** Which option to answer with: prefer "allow once", then any other allow; `allow_always` is never used, since it
 *  must not leave her a standing grant. */
export function pickAllowOption(options: Array<{ optionId?: string; kind?: string }> | undefined): string | null {
  const usable = (options ?? []).filter((option) => option.optionId && option.kind !== "allow_always");
  return usable.find((option) => option.kind === "allow_once")?.optionId
    ?? usable.find((option) => (option.kind ?? "").startsWith("allow"))?.optionId
    ?? null;
}

/**
 * Which option to answer a refusal with: prefer "reject once", then any reject other than `allow*`; never grant and
 * never use `*_always`. A null result means it offered no refusing option, and the caller replies `cancelled`.
 */
export function pickRejectOption(options: Array<{ optionId?: string; kind?: string }> | undefined): string | null {
  const rejects = (options ?? []).filter((option) =>
    option.optionId && (option.kind ?? "").startsWith("reject") && !(option.kind ?? "").endsWith("_always"));
  return rejects.find((option) => option.kind === "reject_once")?.optionId ?? rejects[0]?.optionId ?? null;
}

/** Detail of the skipped step: the command or path in `rawInput`, clipped to 300 characters. */
export function skippedDetail(rawInput: unknown): string {
  if (rawInput === undefined || rawInput === null) return "";
  let value = "";
  if (typeof rawInput === "string") value = rawInput;
  else if (rawInput && typeof rawInput === "object") {
    const record = rawInput as Record<string, unknown>;
    for (const key of ["command", "cmd", "path", "file_path", "target", "url"]) {
      const candidate = record[key];
      if (typeof candidate === "string" && candidate.trim()) {
        value = candidate;
        break;
      }
      if (Array.isArray(candidate) && candidate.every((part) => typeof part === "string")) {
        value = candidate.join(" ");
        break;
      }
    }
    if (!value) {
      try {
        value = JSON.stringify(rawInput);
      } catch {
        value = "";
      }
    }
  }
  return value.replace(/\s+/gu, " ").trim().slice(0, 300);
}

/**
 * Sets the session to the mode assisted runs need and confirms it took effect: when the agent (or the model behind
 * it) does not support that tier, it falls back to a nearby one, in which case {@code fallback} (the stricter tier)
 * is applied instead. When the current value cannot be read, or it already is the wanted tier, nothing changes.
 */
export async function applySessionMode(
  connection: { request(method: string, params: unknown): Promise<unknown> },
  sessionId: string,
  mode: AssistSessionMode,
  configOptions: readonly AcpConfigOption[]
): Promise<void> {
  const value = resolveConfigValue(configOptions, mode.configId, mode.value) ?? mode.value;
  const applied = await withDeadline(connection.request("session/set_config_option", {
    sessionId,
    configId: mode.configId,
    value
  }), SESSION_MODE_TIMEOUT_MS, () => null) as { configOptions?: AcpConfigOption[] } | null | undefined;
  if (!mode.fallback) return;
  const updated = applied?.configOptions ?? configOptions;
  const current = updated.find((option) => option.id === mode.configId)?.currentValue;
  // When the current value cannot be read (most adapters return no option list), assume it took effect; when it can
  // be read but differs from what was just set, fall back to the stricter tier.
  if (current === undefined || current === value) return;
  const fallback = resolveConfigValue(updated, mode.configId, mode.fallback) ?? mode.fallback;
  await withDeadline(connection.request("session/set_config_option", {
    sessionId,
    configId: mode.configId,
    value: fallback
  }), SESSION_MODE_TIMEOUT_MS, () => null).catch(() => undefined);
}

/**
 * Upper bound for setting the mode: some adapters return no session options and never answer this request at all.
 * If it cannot be set, the agent runs with its own settings rather than letting this step hold up the whole run.
 */
export const SESSION_MODE_TIMEOUT_MS = 10_000;

/** Puts a deadline on a request: expiry resolves with the fallback, and a later failure never becomes an unhandled
 *  rejection. */
function withDeadline<T, F>(promise: Promise<T>, timeoutMs: number, fallback: () => F): Promise<T | F> {
  return new Promise<T | F>((resolve) => {
    const timer = setTimeout(() => resolve(fallback()), timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback());
      }
    );
  });
}

/** The fields of an ACP session option (the {@code configOptions} returned by {@code session/new}) that are used
 *  here. */
export interface AcpConfigOption {
  id?: string;
  currentValue?: string;
  options?: Array<{ value?: string; name?: string }>;
}

/**
 * The value to set for a session option: an exact match on value first, then a case-insensitive match on the display
 * name. When the agent does not offer this option (resuming an old session returns no option list, for example) the
 * wanted value is tried as is; when it is offered but nothing matches, it is left alone so that a value the agent
 * does not recognize never gets written.
 *
 * <p>The value is set even when the reported current value already equals it: Cursor reports the current model from
 * {@code ~/.cursor/acp-config.json} while execution uses the model in {@code cli-config.json}, and the two can
 * disagree (verified 2026-11-05: it reported {@code default[]} but ran kimi-k3 and answered "Upgrade your plan to
 * continue").</p>
 */
export function resolveConfigValue(configOptions: readonly AcpConfigOption[], configId: string, wanted: string): string | null {
  const option = configOptions.find((candidate) => candidate.id === configId);
  if (!option) return wanted;
  const choices = option.options ?? [];
  const lower = wanted.toLowerCase();
  const match = choices.find((choice) => choice.value === wanted)
    ?? choices.find((choice) => (choice.name ?? "").toLowerCase() === lower);
  return match?.value || null;
}
