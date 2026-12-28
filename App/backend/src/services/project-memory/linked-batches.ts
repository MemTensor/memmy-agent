import { createHash } from "node:crypto";
import { prepareProjectQuery } from "@memmy/agent-source-core";
import { projectUserContent } from "@memmy/agent-source-core/project-image";
import type { Tiktoken } from "tiktoken";
import type { LinkedMemoryTurn } from "./contracts.js";

export const ADD_TOKEN_LIMIT = 40_000;
type Message = Omit<LinkedMemoryTurn["messages"][number], "message_id"> & { id: string };
type Entry = { message: Message; images?: readonly string[] };
type Envelope = { source: string; project_ids: string[]; conversation_id: string; submission_id: string };
type Size = (entry: Entry) => number;

let encoder: Promise<(value: string) => number> | undefined;
export function linkedEncoder() {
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
        if (end < value.length && /[\uDC00-\uDFFF]/u.test(value[end]!)) end--;
        const section = value.slice(start, end);
        total += Math.max(...tokenizers.map(t => t.encode(section, [], []).length));
        if (total > ADD_TOKEN_LIMIT) break;
        start = end;
      }
      return total;
    };
  });
}

function wire({ message, images }: Entry, measure = false) {
  if (!images?.length) return message;
  return { ...message, content: projectUserContent(message.content, measure ? images.map(() => "") : images) };
}

function fragmentId(id: string, index: number) {
  return createHash("sha256").update(JSON.stringify([id, "fragment", index])).digest("hex").slice(0, 32);
}

// Split the original string, never decoded token slices (a token can end inside
// a Unicode code point). Each fragment is independently addressable evidence.
function fragments(entry: Entry, size: Size, budget: number): Entry[] {
  const { message } = entry;
  const pending = [entry];
  const result: Entry[] = [];
  while (pending.length) {
    const part = pending.pop()!;
    const m = part.message;
    if (size(part) <= budget) {
      result.push({ ...part, message: { ...m, id: fragmentId(message.id, result.length) } });
      continue;
    }
    const calls = m.tool_calls ?? [];
    if (calls.length > 1) {
      const mid = Math.floor(calls.length / 2);
      pending.push({ message: { ...m, content: "", tool_calls: calls.slice(mid) } },
        { message: { ...m, tool_calls: calls.slice(0, mid) } });
      continue;
    }
    const call = calls[0];
    const args = call?.function.arguments ?? "";
    const splitArgs = args.length > m.content.length;
    const value = splitArgs ? args : m.content;
    let mid = Math.floor(value.length / 2);
    if (m.role === "user") {
      // Never put the two halves of a numbered image reference in different Adds.
      const start = value.lastIndexOf("[image ", mid);
      const marker = start >= 0 && start < mid && /^\[image \d+\]/.exec(value.slice(start));
      if (marker && start + marker[0].length > mid) mid = start || marker[0].length;
    }
    if (mid && /[\uDC00-\uDFFF]/u.test(value[mid]!)) mid--;
    if (!mid || mid === value.length) throw new Error("Project memory message metadata exceeds the Add limit");
    if (call && splitArgs) {
      const slice = (v: string) => [{ ...call, function: { ...call.function, arguments: v } }];
      pending.push({ message: { ...m, content: "", tool_calls: slice(value.slice(mid)) } },
        { message: { ...m, tool_calls: slice(value.slice(0, mid)) } });
    } else {
      pending.push({ message: { ...m, content: value.slice(mid), tool_calls: undefined } },
        { ...part, message: { ...m, content: value.slice(0, mid) } });
    }
  }
  return result;
}

function isTool({ message }: Entry) {
  return message.role === "tool" || !!message.tool_calls?.length;
}

/** Preserve complete calls with their results, including overlapping parallel
 * calls. Only break a group when the group itself cannot fit in a request. */
function toolBatches(entries: Entry[], size: Size, budget: number): Entry[][] {
  const replies = new Map<string, number>();
  entries.forEach(({ message }, i) => {
    if (message.tool_call_id) replies.set(message.tool_call_id, i);
  });
  const batches: Entry[][] = [];
  let used = 0;
  const append = (group: Entry[], cost: number) => {
    if (!batches.length || used + cost > budget) { batches.push([]); used = 0; }
    batches.at(-1)!.push(...group);
    used += cost;
  };
  for (let start = 0; start < entries.length;) {
    let end = start;
    for (let i = start; i <= end; i++) {
      for (const call of entries[i]!.message.tool_calls ?? []) end = Math.max(end, replies.get(call.id) ?? i);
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

export function linkedBatches(envelope: Envelope, messages: Message[], images: string[] | undefined, count: (value: string) => number) {
  const entries = messages.map((message, index): Entry => {
    if (message.role !== "user") return { message };
    const query = prepareProjectQuery(message.content, index === 0 ? images : undefined);
    return { message: { ...message, content: query.text }, images: query.images };
  });
  // MemOS parses image_url attachments separately from text. Include part
  // metadata and the request envelope, never tokenize the Base64 as prose.
  const payload = { ...envelope, messages: entries.map(item => wire(item, true)) };
  if (Buffer.byteLength(JSON.stringify(payload)) <= ADD_TOKEN_LIMIT) return [entries.map(entry => wire(entry))];
  const budget = ADD_TOKEN_LIMIT - count(JSON.stringify({ ...envelope, messages: [] }));
  const costs = new Map<Entry, number>();
  const size: Size = entry => {
    let n = costs.get(entry);
    if (n === undefined) {
      n = count(JSON.stringify(wire(entry, true))) + 2;
      costs.set(entry, n);
    }
    return n;
  };
  const batches: Entry[][] = [];
  if (entries.reduce((sum, item) => sum + size(item), 0) <= budget) {
    batches.push(entries);
  } else {
    for (let i = 0; i < entries.length;) {
      const entry = entries[i]!;
      if (isTool(entry)) {
        const start = i++;
        while (i < entries.length && isTool(entries[i]!)) i++;
        batches.push(...toolBatches(entries.slice(start, i), size, budget));
      } else {
        const pieces = size(entry) <= budget ? [entry] : fragments(entry, size, budget);
        for (const piece of pieces) batches.push([piece]);
        i++;
      }
    }
  }
  return batches.map(batch => batch.map(entry => wire(entry)));
}
