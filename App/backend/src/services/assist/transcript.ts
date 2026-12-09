/**
 * The full execution process of an assist session: the executor Agent's explanations, its thinking and every
 * tool call, in the order they happened. The requester-side record (origin before the request, followup after
 * it arrives) uses the same structure, plus {@code user} for what the user said in the requester Agent.
 *
 * <p>This is exactly what both sides see when they open an assist in the project board. The limits are
 * applied here: 16KB per text part (explanation, command or arguments, output), 1MB per request in total
 * (1MB for each of the two requester-side records), and 64KB each for the prompt and the content the requester
 * receives. The cloud (memmy-backend's {@code CollabLimits}) enforces the same numbers as a backstop; this
 * machine clips first so that every push is not truncated again by the cloud.</p>
 */

export type AssistTranscriptItem =
  | { kind: "text"; text: string; truncated?: boolean }
  | { kind: "thinking"; text: string; truncated?: boolean }
  /** What the user said in the requester record; {@code delivery} marks it as the result message delivered
   * into the Memmy task rather than something the user said. */
  | { kind: "user"; text: string; truncated?: boolean; delivery?: boolean }
  /**
   * {@code delivery} only appears in the requester record: this step first received the terminal result.
   * {@code skipped} means it was not executed under the assist rules (see `./safety`): the step is kept in the
   * process so both sides can see that it was skipped.
   */
  | { kind: "tool"; name: string; input: string; output: string; status: "running" | "done" | "failed" | "skipped"; truncated?: boolean; delivery?: boolean }
  | { kind: "omitted"; count: number };

/** Upper bound on a single text part: explanation, command or arguments and output are each at most 16KB. */
export const ASSIST_TRANSCRIPT_PART_BYTES = 16 * 1024;
/** The whole execution process of one request is at most 1MB. */
export const ASSIST_TRANSCRIPT_BYTES = 1024 * 1024;
/** The prompt and the hidden format requirements given by the executor Agent: 64KB each. */
export const ASSIST_PROMPT_BYTES = 64 * 1024;
/** The content the requester receives and the requester Agent's reply: 64KB each. */
export const ASSIST_DELIVERY_BYTES = 64 * 1024;

const encoder = new TextEncoder();

function byteLength(value: string): number {
  return encoder.encode(value).length;
}

/** Clip to a byte budget in UTF-8, keeping line breaks and cutting only on character boundaries; a clipped
 * value gets a "(truncated)" note at the end. */
export function clipBytes(value: string, maxBytes: number): string {
  if (byteLength(value) <= maxBytes) return value;
  const suffix = "\n…（已截断）";
  const budget = Math.max(0, maxBytes - byteLength(suffix));
  let bytes = 0;
  let end = 0;
  for (const char of value) {
    const size = byteLength(char);
    if (bytes + size > budget) break;
    bytes += size;
    end += char.length;
  }
  return `${value.slice(0, end)}${suffix}`;
}

/** Each part of an item is clipped to 16KB, and a clipped item is marked with {@code truncated}. */
export function clipItem(item: AssistTranscriptItem): AssistTranscriptItem {
  if (item.kind === "omitted") return item;
  if (item.kind === "text" || item.kind === "thinking" || item.kind === "user") {
    const text = clipBytes(item.text, ASSIST_TRANSCRIPT_PART_BYTES);
    return {
      ...item,
      text,
      ...(item.truncated || text !== item.text ? { truncated: true } : {})
    } as AssistTranscriptItem;
  }
  const input = clipBytes(item.input, ASSIST_TRANSCRIPT_PART_BYTES);
  const output = clipBytes(item.output, ASSIST_TRANSCRIPT_PART_BYTES);
  const truncated = item.truncated || input !== item.input || output !== item.output;
  return {
    kind: "tool",
    name: item.name,
    input,
    output,
    status: item.status,
    ...(truncated ? { truncated: true } : {}),
    ...(item.delivery ? { delivery: true } : {})
  };
}

function stepCount(item: AssistTranscriptItem): number {
  return item.kind === "omitted" ? item.count : 1;
}

/**
 * When the total exceeds 1MB, keep roughly the first quarter and the most recent part, and mark the middle with
 * an {@code omitted} item that says how many steps were left out.
 */
export function fitTranscript(items: readonly AssistTranscriptItem[], maxBytes: number = ASSIST_TRANSCRIPT_BYTES): AssistTranscriptItem[] {
  const clipped = items.map(clipItem);
  const sizes = clipped.map((item) => byteLength(JSON.stringify(item)) + 1);
  const total = sizes.reduce((sum, size) => sum + size, 0);
  if (total <= maxBytes) return clipped;
  const budget = maxBytes - 128;
  const headBudget = Math.floor(budget / 4);
  let head = 0;
  let used = 0;
  while (head < clipped.length && used + sizes[head]! <= headBudget) used += sizes[head++]!;
  let tail = clipped.length;
  while (tail > head && used + sizes[tail - 1]! <= budget) used += sizes[--tail]!;
  const omitted = clipped.slice(head, tail).reduce((sum, item) => sum + stepCount(item), 0);
  return [...clipped.slice(0, head), { kind: "omitted", count: omitted }, ...clipped.slice(tail)];
}

/**
 * The reply body is displayed separately: explanation text at the end of the execution process that repeats the
 * reply (the Agent's final answer) is no longer listed in the process.
 */
export function withoutFinalReply(items: readonly AssistTranscriptItem[], reply: string): AssistTranscriptItem[] {
  const result = [...items];
  const target = reply.trim();
  if (!target) return result;
  while (result.length) {
    const last = result[result.length - 1]!;
    if (last.kind !== "text") break;
    const text = last.text.trim();
    if (!text || !(target === text || target.endsWith(text) || text.endsWith(target))) break;
    result.pop();
  }
  return result;
}

/** Summary steps (the assist row on the task page, the command line) are derived from the full process: only
 * tool calls are taken, and the output is flattened to one line. */
export function stepsFromTranscript(items: readonly AssistTranscriptItem[]): Array<{ text: string; output?: string }> {
  const steps: Array<{ text: string; output?: string }> = [];
  for (const item of items) {
    if (item.kind !== "tool") continue;
    const output = item.output.replace(/\s+/gu, " ").trim().slice(0, 1_500);
    const status = item.status === "skipped" ? "未执行（按协助规则跳过）" : "";
    steps.push({
      text: item.name || "执行了一步",
      ...(output ? { output: item.status === "failed" ? `${output}（失败）` : item.status === "skipped" ? `${status}：${output}` : output } : status ? { output: status } : {})
    });
  }
  return steps.slice(-60);
}

/** Converts the execution process returned by the cloud into the local structure; unknown items are dropped. */
export function toTranscript(value: unknown): AssistTranscriptItem[] {
  if (!Array.isArray(value)) return [];
  const items: AssistTranscriptItem[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const truncated = item.truncated === true ? { truncated: true } : {};
    const delivery = item.delivery === true ? { delivery: true } : {};
    if (item.kind === "text" && typeof item.text === "string") items.push({ kind: "text", text: item.text, ...truncated });
    else if (item.kind === "thinking" && typeof item.text === "string") items.push({ kind: "thinking", text: item.text, ...truncated });
    else if (item.kind === "user" && typeof item.text === "string") items.push({ kind: "user", text: item.text, ...truncated, ...delivery });
    else if (item.kind === "tool") {
      const status = item.status === "running" || item.status === "failed" || item.status === "skipped"
        ? item.status : "done";
      items.push({
        kind: "tool",
        name: typeof item.name === "string" ? item.name : "",
        input: typeof item.input === "string" ? item.input : "",
        output: typeof item.output === "string" ? item.output : "",
        status,
        ...truncated,
        ...delivery
      });
    } else if (item.kind === "omitted" && typeof item.count === "number") items.push({ kind: "omitted", count: item.count });
  }
  return items;
}
