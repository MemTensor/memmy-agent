import { createHash, randomBytes } from "node:crypto";
import { storeToolImageArtifact } from "../utils/artifacts.js";
import { LLMResponse } from "./base.js";

// Aligned with MemMate e75b6e88: only successful, older tool observations may be omitted.
export const MAX_MODEL_REQUEST_BYTES = 32 * 1024 * 1024;
const receiptKey = "memmyToolImageReceipt";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
type Message = Record<string, any>;
type Receipt = { callId: string; digest: string; path: string; completedIn?: string };

export class ModelRequestTooLargeError extends Error {
  response(): LLMResponse {
    return new LLMResponse({ content: this.message, finishReason: "error", errorStatusCode: 413,
      errorKind: "invalid_request", errorCode: "RESOURCE_MODEL_REQUEST_TOO_LARGE", errorShouldRetry: false });
  }
  constructor() {
    super("模型请求超过 32 MiB 上限，请减少图片或附件，或在新会话中继续。");
  }
}

/** Per execution turn; receipts never grant authority based on a user-uploaded image. */
export class ToolImageHistory {
  private readonly receipts = new Map<string, Receipt>();

  prepare(callId: string, content: unknown): unknown {
    if (!Array.isArray(content)) return content;
    return content.map(block => {
      const url = block?.type === "image_url" ? block.image_url?.url : undefined;
      const match = typeof url === "string" ? /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/]+={0,2})$/iu.exec(url) : null;
      if (!match) return block;
      try {
        const path = typeof block.meta?.path === "string" && block.meta.path
          ? block.meta.path : storeToolImageArtifact(match[2], match[1]).path;
        const token = randomBytes(24).toString("hex");
        this.receipts.set(token, { callId, path, digest: hash(url) });
        return { ...block, meta: { ...block.meta, path, source: "tool", toolCallId: callId, [receiptKey]: token } };
      } catch {
        // An image without a durable reference remains inline and cannot be omitted.
        return block;
      }
    });
  }

  project(messages: Message[]) {
    if (!this.receipts.size) return { messages, candidates: [], complete() {} };
    const request = hash(JSON.stringify(messages));
    const projected = structuredClone(messages);
    const matched = new Set<Receipt>();
    const candidates: Array<() => void> = [];
    const calls = new Map<string, number>();
    for (const message of projected) if (message.role === "assistant") {
      for (const call of message.tool_calls ?? []) calls.set(call.id, (calls.get(call.id) ?? 0) + 1);
    }
    for (const message of projected) {
      if (!Array.isArray(message.content)) continue;
      for (const [index, block] of message.content.entries()) {
        const token = block?.meta?.[receiptKey];
        if (block?.meta) delete block.meta[receiptKey];
        if (message.role !== "tool" || block?.type !== "image_url") continue;
        const receipt = this.receipts.get(token);
        if (!receipt || receipt.callId !== message.tool_call_id || calls.get(receipt.callId) !== 1
          || typeof block.image_url?.url !== "string" || hash(block.image_url.url) !== receipt.digest) continue;
        matched.add(receipt);
        if (receipt.completedIn && receipt.completedIn !== request) candidates.push(() => {
          message.content[index] = { type: "text", text: `[image: ${receipt.path}] (earlier tool image; already observed)` };
        });
      }
    }
    return { messages: projected, candidates, complete: () => {
      for (const receipt of matched) receipt.completedIn ??= request;
    } };
  }
}

export type ModelImageRequest = { history: ToolImageHistory; complete?: () => void };
type RequestArgs = { messages: Message[]; modelImageRequest?: ModelImageRequest };

/** Measure the final provider body, including tools, protocol conversion and extra parameters. */
export function buildBudgetedModelRequest<T extends RequestArgs>(args: T, build: (args: T) => Message,
  limit = MAX_MODEL_REQUEST_BYTES): Message {
  const state = args.modelImageRequest;
  if (state) state.complete = undefined;
  const projection = state?.history.project(args.messages);
  const projectedArgs = projection ? { ...args, messages: projection.messages } : args;
  let body = build(projectedArgs);
  let size = Buffer.byteLength(JSON.stringify(body));
  for (const omit of projection?.candidates ?? []) {
    if (size <= limit) break;
    omit();
    body = build(projectedArgs);
    size = Buffer.byteLength(JSON.stringify(body));
  }
  if (size > limit) throw new ModelRequestTooLargeError();
  if (state) state.complete = projection?.complete;
  return body;
}
