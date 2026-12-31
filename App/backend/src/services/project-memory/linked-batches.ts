import { createHash } from "node:crypto";
import type { Tiktoken } from "tiktoken";
import type { ProjectAdd } from "./contracts.js";

// Leave headroom below the gateway's 40k input limit.
export const ADD_TOKEN_LIMIT = 38_000;
type Message = Omit<ProjectAdd["messages"][number], "message_id"> & { id: string };
type Envelope = { source: string; project_ids: string[]; conversation_id: string; submission_id: string; domains?: string[] };
type Size = (message: Message) => number;

let encoder: Promise<(value: string) => number> | undefined;
export function addEncoder() {
  return encoder ??= import("tiktoken").then(({ get_encoding }) => {
    // MemOS uses o200k with a cl100k fallback. Load the vocabularies only
    // when the cheap UTF-8 upper bound cannot establish that the turn fits.
    let tokenizers: Tiktoken[] | undefined;
    return (value: string) => {
      tokenizers ??= [get_encoding("o200k_base"), get_encoding("cl100k_base")];
      let total = 0;
      // Bound BPE work on very long unbroken runs of text.
      for (let start = 0; start < value.length;) {
        let end = Math.min(start + 8192, value.length);
        if (end < value.length) {
          // Prefer a word boundary. Cutting ordinary prose mid-word on every
          // chunk can overcount enough to reject a valid history message.
          const space = value.slice(end - 128, end).lastIndexOf(" ");
          if (space >= 0) end = end - 128 + space;
          else {
            if (/[\uDC00-\uDFFF]/u.test(value[end]!)) end--;
            total += 2;
          }
        }
        const section = value.slice(start, end);
        total += Math.max(...tokenizers.map(t => t.encode(section, [], []).length));
        if (total > ADD_TOKEN_LIMIT) break;
        start = end;
      }
      return total;
    };
  });
}

// MemOS parses image_url attachments separately. Keep their structure in
// the text budget without encoding Base64 or changing the original payload.
export function measuredJson(value: unknown) {
  return JSON.stringify(value, (key, item) => key === "image_url" ? { url: "" } : item);
}

function shortId(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
}

// The gateway rejects full SHA-256 message IDs. Measure the same ID we send,
// keeping the original in the local queue for digest checks on retries.
export function wireMessage(message: Record<string, unknown>) {
  return typeof message.id === "string" && /^[a-f0-9]{64}$/i.test(message.id)
    ? { ...message, id: shortId(message.id) } : message;
}

function tooLarge(): never {
  throw Object.assign(new Error("Project memory metadata exceeds the Add token budget"), { code: "invalid_argument" });
}

// Split the original string, never decoded token slices (a token can end inside
// a Unicode code point). Keep numbered image references intact.
function splitText(value: string, user: boolean): [string, string] {
  let mid = Math.floor(value.length / 2);
  if (user) {
    const start = value.lastIndexOf("[image ", mid);
    const marker = start >= 0 && start < mid && /^\[image \d+\]/.exec(value.slice(start));
    if (marker && start + marker[0].length > mid) mid = start || marker[0].length;
  }
  if (mid && /[\uDC00-\uDFFF]/u.test(value[mid]!)) mid--;
  if (!mid || mid === value.length) tooLarge();
  return [value.slice(0, mid), value.slice(mid)];
}

function splitContent({ content, role }: Message): [Message["content"], Message["content"]] {
  if (typeof content === "string") return splitText(content, role === "user");
  // A prepared query has one text block followed by its numbered attachments.
  // Send those attachments once, on the first fragment. Preserve the order of
  // arbitrary interleaved text/image blocks supplied to the desktop Add API.
  const first = content[0];
  if (first?.type === "text" && content.slice(1).every(part => part.type === "image_url")) {
    const [left, right] = splitText(first.text, true);
    if (content.length > 1 && !/\[image \d+\]/.test(first.text)) {
      return [left, [{ type: "text", text: right }, ...content.slice(1)]];
    }
    return [[{ type: "text", text: left }, ...content.slice(1)], right];
  }
  const mid = Math.floor(content.length / 2);
  if (!mid) tooLarge();
  return [content.slice(0, mid), content.slice(mid)];
}

function fragments(message: Message, size: Size, budget: number): Message[] {
  const pending = [message];
  const result: Message[] = [];
  while (pending.length) {
    // A short caller-supplied message ID can grow when replaced by a fragment ID.
    const m = { ...pending.pop()!, id: shortId([message.id, "fragment", result.length]) };
    if (size(m) <= budget) {
      result.push(m);
      continue;
    }
    const calls = m.tool_calls ?? [];
    if (calls.length > 1) {
      const mid = Math.floor(calls.length / 2);
      pending.push({ ...m, content: "", tool_calls: calls.slice(mid) }, { ...m, tool_calls: calls.slice(0, mid) });
      continue;
    }
    const call = calls[0];
    if (call && call.function.arguments.length > m.content.length) {
      const [left, right] = splitText(call.function.arguments, false);
      const slice = (v: string) => [{ ...call, function: { ...call.function, arguments: v } }];
      pending.push({ ...m, content: "", tool_calls: slice(right) }, { ...m, tool_calls: slice(left) });
    } else {
      const [left, right] = splitContent(m);
      pending.push({ ...m, content: right, tool_calls: undefined }, { ...m, content: left });
    }
  }
  return result;
}

function isTool(message: Message) {
  return message.role === "tool" || !!message.tool_calls?.length;
}

/** Preserve complete calls with their results, including overlapping parallel
 * calls. Only break a group when the group itself cannot fit in a request. */
function toolBatches(entries: Message[], size: Size, budget: number): Message[][] {
  const replies = new Map<string, number>();
  entries.forEach((message, i) => {
    if (message.tool_call_id) replies.set(message.tool_call_id, i);
  });
  const batches: Message[][] = [];
  let used = 0;
  const append = (group: Message[], cost: number) => {
    if (!batches.length || used + cost > budget) { batches.push([]); used = 0; }
    batches.at(-1)!.push(...group);
    used += cost;
  };
  for (let start = 0; start < entries.length;) {
    let end = start;
    for (let i = start; i <= end; i++) {
      for (const call of entries[i]!.tool_calls ?? []) end = Math.max(end, replies.get(call.id) ?? i);
    }
    const group = entries.slice(start, end + 1);
    const cost = group.reduce((sum, item) => sum + size(item), 0);
    if (cost <= budget) append(group, cost);
    else {
      for (const item of group) {
        const pieces = size(item) <= budget ? [item] : fragments(item, size, budget);
        for (const piece of pieces) append([piece], size(piece));
      }
    }
    start = end + 1;
  }
  return batches;
}

/** Both linked and ordinary Adds arrive here with cleaned, wire-ready messages. */
export function addBatches(body: Envelope & { messages: Message[] }, count: (value: string) => number) {
  const { messages } = body;
  const payload = measuredJson({ ...body, messages: messages.map(wireMessage) });
  if (Buffer.byteLength(payload) <= ADD_TOKEN_LIMIT || count(payload) <= ADD_TOKEN_LIMIT) return [messages];
  // Each part gets a different SHA-256 submission ID. Allow for all 64 hex
  // characters, independently of how the tokenizer compressed the original ID.
  const budget = ADD_TOKEN_LIMIT - count(measuredJson({ ...body, submission_id: "", messages: [] })) - 64;
  if (budget <= 0) tooLarge();
  const costs = new Map<Message, number>();
  const size: Size = message => {
    let n = costs.get(message);
    if (n === undefined) {
      n = count(measuredJson(wireMessage(message))) + 2;
      costs.set(message, n);
    }
    return n;
  };
  const batches: Message[][] = [];
  for (let i = 0; i < messages.length;) {
    const message = messages[i]!;
    if (isTool(message)) {
      const start = i++;
      while (i < messages.length && isTool(messages[i]!)) i++;
      batches.push(...toolBatches(messages.slice(start, i), size, budget));
    } else {
      const pieces = size(message) <= budget ? [message] : fragments(message, size, budget);
      for (const piece of pieces) batches.push([piece]);
      i++;
    }
  }
  return batches;
}
