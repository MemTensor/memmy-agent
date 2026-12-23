// A gateway may forward a length limit or filter result followed by [DONE].
// Never publish a partial message from a failed completion.
export class IncompleteReply extends Error {}

export async function* chunks(response: Response, signal: AbortSignal, terminal?: (end: "stop" | "done") => void) {
  signal.throwIfAborted();
  if (!response.body) throw Error("Missing response body");
  let finished = false;
  function finish(reason: unknown, complete: boolean) {
    if (reason != null && reason !== "stop") throw new IncompleteReply();
    if (complete || reason === "stop") {
      finished = true;
      terminal?.(reason === "stop" ? "stop" : "done");
    }
  }
  if (!response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
    const data = (await response.json()) as {
      id?: unknown;
      type?: unknown;
      error?: unknown;
      choices?: { message?: { content?: string }; finish_reason?: string }[];
      usage?: { total_tokens?: number };
    };
    signal.throwIfAborted();
    if (data.error != null || data.type === "error") throw Error("Upstream interrupted");
    // A full non-streaming message can omit optional finish metadata.
    finish(data.choices?.[0]?.finish_reason, true);
    yield { responseID: data.id, text: data.choices?.[0]?.message?.content ?? "", tokens: data.usage?.total_tokens };
    return;
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  // A wrapped response stream need not inherit fetch's abort listener.
  // Wake a blocked read even when no further SSE bytes will arrive.
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "",
    data = "",
    event = "",
    bytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      signal.throwIfAborted();
      if (next.value) {
        bytes += next.value.byteLength;
        if (bytes > 4_000_000) throw Error("Reply too large");
      }
      buffer += next.done ? decoder.decode() + "\n\n" : decoder.decode(next.value, { stream: true });
      for (let i = buffer.search(/[\r\n]/); i >= 0; i = buffer.search(/[\r\n]/)) {
        // A CRLF separator can straddle two network reads.
        if (!next.done && buffer[i] === "\r" && i + 1 === buffer.length) break;
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + (buffer[i] === "\r" && buffer[i + 1] === "\n" ? 2 : 1));
        if (line.startsWith("data:")) {
          data += (data ? "\n" : "") + line.slice(5).trimStart();
          continue;
        }
        if (line.startsWith("event:")) event = line.slice(6).trim();
        if (line) continue;
        const kind = event;
        event = "";
        if (!data) continue;
        if (kind === "error") throw Error("Upstream interrupted");
        if (data.trim() === "[DONE]") {
          if (!finished) terminal?.("done");
          return;
        }
        const part = JSON.parse(data) as {
          id?: unknown;
          type?: unknown;
          choices?: { delta?: { content?: unknown }; finish_reason?: string }[];
          usage?: { total_tokens?: number };
          error?: unknown;
        };
        data = "";
        if (part.error != null || part.type === "error") throw Error("Upstream interrupted");
        const text = part.choices?.[0]?.delta?.content;
        if (finished && text) throw new IncompleteReply();
        finish(part.choices?.[0]?.finish_reason, kind === "message_stop" || part.type === "message_stop");
        if (typeof text === "string" || part.usage)
          yield { responseID: part.id, text: typeof text === "string" ? text : "", tokens: part.usage?.total_tokens };
      }
      if (next.done) {
        if (!finished) throw new IncompleteReply();
        return;
      }
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!signal.aborted) cancel();
    reader.releaseLock();
  }
}
