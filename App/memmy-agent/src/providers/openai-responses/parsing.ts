import { createProviderAbortError, LLMResponse, ToolCallRequest } from "../base.js";
import { classifyQuotaExhaustion } from "../provider-error-classifier.js";
import { parseToolArguments } from "../tool-json.js";

export const FINISH_REASON_MAP: Record<string, string> = {
  completed: "stop",
  incomplete: "length",
  failed: "error",
  cancelled: "error",
};

export function mapFinishReason(status?: string | null): string {
  if (!status) return "stop";
  return FINISH_REASON_MAP[status] ?? "stop";
}

export async function* iterSse(response: Response, preserveChatDone = false): AsyncGenerator<any> {
  const emit = async function* (eventText: string): AsyncGenerator<any> {
    const dataLines = eventText
      .split(/\r?\n/)
      .filter((line) => line.trimStart().startsWith("data:"))
      .map((line) => line.slice(line.indexOf("data:") + 5).trim());
    const payload = dataLines.join("\n");
    if (!payload) return;
    if (payload === "[DONE]") {
      if (preserveChatDone) yield { type: "memmy.chat.done" };
      return;
    }
    try {
      const value = JSON.parse(payload);
      yield preserveChatDone && /^event:\s*error\s*$/mu.test(eventText) ? { error: value } : value;
    } catch (error) {
      if (dataLines.length <= 1) throw error;
      for (const linePayload of dataLines) {
        if (!linePayload || linePayload === "[DONE]") continue;
        yield JSON.parse(linePayload);
      }
    }
  };

  if (!response.body) {
    for await (const event of emit(await response.text())) yield event;
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split(/\r?\n\r?\n/);
    buffer = parts.pop() ?? "";
    for (const part of parts) {
      for await (const event of emit(part)) {
        yield event;
        if (preserveChatDone && event.type === "memmy.chat.done") {
          await reader.cancel().catch(() => {});
          return;
        }
      }
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    for await (const event of emit(buffer)) yield event;
  }
}

export function parseResponseOutput(
  response: any,
  provider: string | null = null,
  scope?: string,
): LLMResponse {
  const data =
    typeof response?.toJSON === "function"
      ? response.toJSON()
      : response;
  const output = Array.isArray(data?.output) ? data.output : [];
  const text = output
    .filter((item: any) => item.type === "message")
    .flatMap((item: any) => item.content ?? [])
    .filter((c: any) => c.type === "output_text" || c.type === "refusal" || c.text)
    .map((c: any) => c.text ?? c.refusal ?? "")
    .join("");
  const reasoning = output
    .filter((item: any) => item.type === "reasoning")
    .flatMap((item: any) => [...(item.summary ?? []), ...(item.content ?? [])])
    .map((item: any) => item.text ?? "")
    .join("");
  const calls = output
    .filter((item: any) => item.type === "function_call")
    .map((item: any) => {
      const args = parseToolArguments(item.arguments);
      return new ToolCallRequest({ id: `${item.call_id ?? "call_0"}|${item.id ?? "fc_0"}`, name: item.name, arguments: args });
    });
  const usageRaw = data.usage ?? {};
  const usage = {
    prompt_tokens: usageRaw.prompt_tokens ?? usageRaw.input_tokens ?? 0,
    completion_tokens: usageRaw.completion_tokens ?? usageRaw.output_tokens ?? 0,
    total_tokens: usageRaw.total_tokens ?? 0,
    ...Object.fromEntries(
      Object.entries(usageRaw).filter(([key]) => !["prompt_tokens", "input_tokens", "completion_tokens", "output_tokens", "total_tokens"].includes(key)),
    ),
  };
  const error = data.error && typeof data.error === "object" ? data.error : {};
  const errorType = normalizeResponseErrorToken(error.type ?? data.type);
  const errorCode = normalizeResponseErrorToken(error.code ?? data.code);
  const isError = !["completed", "incomplete"].includes(data.status) || !Array.isArray(data.output) || !!data.error;
  const errorCategory = isError
    ? classifyQuotaExhaustion({
        provider,
        httpStatus: null,
        errorType,
        errorCode,
        metadataErrorType: null,
        baseRespStatusCode: null,
      })
    : null;
  return new LLMResponse({
    content: text || null,
    toolCalls: calls,
    finishReason: isError ? "error" : mapFinishReason(data.status),
    usage,
    reasoningContent: reasoning || null,
    protocolState: scope && Array.isArray(output) ? { version: 1, protocol: "responses", scope, items: output } : null,
    errorType: isError ? errorType : null,
    errorCode: isError ? errorCode : null,
    errorCategory,
  });
}

function normalizeResponseErrorToken(value: unknown): string | null {
  if (value == null) return null;
  const normalized = String(value).trim().toLowerCase();
  return normalized || null;
}

function errorSummary(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    const summary = record.message ?? record.code ?? record.type;
    if (summary != null) return String(summary);
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }
  return String(error ?? "unknown error");
}

export async function consumeSse(response: Response): Promise<LLMResponse> {
  let last: any = null;
  for await (const event of iterSse(response)) last = event;
  return parseResponseOutput(last ?? {});
}

export async function consumeSdkStream(
  stream: AsyncIterable<any>,
  callbacks: {
    onContentDelta?: (delta: string) => Promise<void> | void;
    onThinkingDelta?: (delta: string) => Promise<void> | void;
    onToolCallDelta?: (delta: Record<string, any>) => Promise<void> | void;
    signal?: AbortSignal | null;
  } = {},
): Promise<[string, ToolCallRequest[], string, Record<string, any>, string | null, Record<string, any>[]]> {
  let text = "";
  let finish = "stop";
  let usage: Record<string, any> = {};
  let reasoning: string | null = null;
  let terminal = false;
  let output: Record<string, any>[] | null = null;
  const rawItems = new Map<number, Record<string, any>>();
  const toolItems = new Map<string, any>();
  const toolAliases = new Map<string, string>();
  const toolItemFor = (event: any): any => {
    const metadata = event.item ?? event;
    const callId = metadata.call_id;
    const itemId = metadata.id ?? event.item_id;
    const aliases = [
      callId ? `call:${callId}` : null,
      itemId ? `item:${itemId}` : null,
      Number.isInteger(event.output_index) ? `index:${event.output_index}` : null,
    ].filter((alias): alias is string => alias !== null);
    const key = aliases.map((alias) => toolAliases.get(alias)).find(Boolean) ?? aliases[0];
    if (!key) throw new RuntimeError("Response function call is missing an identifier");
    const item = toolItems.get(key) ?? { arguments: "", name: "" };
    if (callId) item.call_id = callId;
    if (itemId) item.id = itemId;
    if (metadata.name) item.name = metadata.name;
    toolItems.set(key, item);
    for (const alias of aliases) toolAliases.set(alias, key);
    return item;
  };
  const contentCb = callbacks.onContentDelta;
  const toolCb = callbacks.onToolCallDelta;
  const signal = callbacks.signal ?? null;
  const completeArguments = async (item: any, argumentsValue: unknown) => {
    if (signal?.aborted) throw createProviderAbortError();
    const finalArguments = String(argumentsValue ?? item.arguments ?? "");
    const previous = String(item.arguments ?? "");
    if (!finalArguments.startsWith(previous)) {
      throw new RuntimeError("Final function arguments differ from streamed arguments");
    }
    item.arguments = finalArguments;
  };
  for await (const event of stream) {
    if (signal?.aborted) throw createProviderAbortError();
    const type = event.type;
    if (terminal) throw new RuntimeError("Responses stream continued after its terminal event");
    if (type === "response.output_item.done" && event.item && Number.isInteger(event.output_index)) {
      rawItems.set(event.output_index, structuredClone(event.item));
    }
    if (type === "error" || type === "response.failed") {
      const error = event.error ?? event.response?.error ?? event.message ?? "unknown error";
      throw new RuntimeError(`Response failed: ${errorSummary(error)}`, error);
    }
    if (type === "response.output_text.delta" || type === "response.refusal.delta") {
      text += event.delta ?? "";
      if (contentCb && !signal?.aborted) await contentCb(event.delta ?? "");
    } else if (type === "response.reasoning_text.delta" || type === "response.reasoning_summary_text.delta") {
      reasoning = (reasoning ?? "") + (event.delta ?? "");
      await callbacks.onThinkingDelta?.(event.delta ?? "");
    } else if (type === "response.output_item.added" && event.item?.type === "function_call") {
      const item = toolItemFor(event);
      await completeArguments(item, event.item.arguments);
    } else if (type === "response.function_call_arguments.delta") {
      const item = toolItemFor(event);
      item.arguments = `${item.arguments ?? ""}${event.delta ?? ""}`;
    } else if (type === "response.function_call_arguments.done") {
      const item = toolItemFor(event);
      await completeArguments(item, event.arguments);
    } else if (type === "response.output_item.done" && event.item?.type === "function_call") {
      const item = toolItemFor(event);
      await completeArguments(item, event.item.arguments);
    } else if (type === "response.completed" || type === "response.incomplete") {
      terminal = true;
      if (!["completed", "incomplete"].includes(event.response?.status) || event.response?.error) {
        throw new RuntimeError("Response did not complete", event.response?.error ?? event.response);
      }
      if (type === "response.incomplete" && event.response?.incomplete_details?.reason !== "max_output_tokens") {
        throw new RuntimeError("Response did not complete", event.response);
      }
      output = Array.isArray(event.response?.output) ? event.response.output : null;
      finish = mapFinishReason(event.response?.status);
      const u = event.response?.usage;
      if (u) {
        usage = {
          prompt_tokens: u.prompt_tokens ?? u.input_tokens ?? 0,
          completion_tokens: u.completion_tokens ?? u.output_tokens ?? 0,
          total_tokens: u.total_tokens ?? 0,
          ...Object.fromEntries(
            Object.entries(u).filter(([key]) => !["prompt_tokens", "input_tokens", "completion_tokens", "output_tokens", "total_tokens"].includes(key)),
          ),
        };
      }
      const summaries = (event.response?.output ?? [])
        .filter((item: any) => item.type === "reasoning")
        .flatMap((item: any) => [...(item.summary ?? []), ...(item.content ?? [])])
        .map((item: any) => item.text ?? "")
        .join("");
      reasoning = summaries || reasoning;
    }
  }
  if (!terminal) throw new RuntimeError("Responses stream ended before its terminal event");
  if (!output?.length) output = [...rawItems.entries()].sort(([a], [b]) => a - b).map(([, item]) => item);
  const finalText = output.filter(item => item.type === "message")
    .flatMap(item => item.content ?? []).map(block => block.text ?? block.refusal ?? "").join("");
  if (finalText.startsWith(text) && finalText.length > text.length) {
    await contentCb?.(finalText.slice(text.length));
    text = finalText;
  }
  for (const item of output) {
    if (item.type === "function_call") {
      const tracked = toolItemFor({ item });
      await completeArguments(tracked, item.arguments);
      Object.assign(tracked, item);
    }
  }
  const calls = (finish === "stop" ? [...toolItems.values()] : []).map((item) => {
    let args: Record<string, any>;
    try {
      args = JSON.parse(item.arguments);
      if (!item.name || !item.call_id || !args || typeof args !== "object" || Array.isArray(args)) throw new Error("invalid call");
    } catch {
      throw new RuntimeError("Model returned invalid function arguments", { code: "MODEL_TOOL_CALL_INVALID" });
    }
    return new ToolCallRequest({ id: `${item.call_id}|${item.id ?? "fc_0"}`, name: item.name, arguments: args });
  });
  for (const call of calls) {
    if (signal?.aborted) throw createProviderAbortError();
    await toolCb?.({ call_id: call.id.split("|")[0], name: call.name, arguments_delta: JSON.stringify(call.arguments) });
  }
  return [text, calls, finish, usage, reasoning, output];
}

export class RuntimeError extends Error {
  body: unknown;

  constructor(message: string, body: unknown = null) {
    super(message);
    this.name = "RuntimeError";
    this.body = body;
  }
}
