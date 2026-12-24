import { createHash } from "node:crypto";
import { join } from "node:path";
import { createRotatingWriter } from "./rotating-log-file.js";
import type { RecallEvent, IndexStatus } from "./realtime-memory.js";

export const traceChannel = "memmy:side-dive:memory-debug";
export type TraceRow = RecallEvent & { at: number; seq: number; count?: number };
export type TraceView = {
  session: string;
  index?: IndexStatus;
  events: TraceRow[];
  tool: string;
};

function scrub(text: string): string {
  if (/password|密码|口令|密钥|api[_ -]?key|token|cookie|authorization|bearer|sk-[\w-]{8,}|BEGIN .*KEY/i.test(text)) return "[敏感查询已隐藏]";
  return text.slice(0, 256).replace(/https?:\/\/\S+|\S+@\S+|\d{7,}|[a-zA-Z0-9_-]{24,}/g, "•••");
}
const fields = new Set(["queryMs", "dim", "keywords", "stored", "dense", "eligible", "local", "scored",
  "storageError", "dbMs", "rerankMs", "totalMs", "fallback"]);

// Disk only. Offsets are [start, end) in the normalized source text.
function loggedHits(metrics: RecallEvent["metrics"], count: number) {
  if (!metrics || !count) return;
  return ["hit1", "hit2"].slice(0, count).flatMap(key => {
    const id = metrics[key + "Id"], source = metrics[key + "Source"], createdAt = metrics[key + "CreatedAt"];
    const start = metrics[key + "Start"], end = metrics[key + "End"], length = metrics[key + "Length"];
    if (typeof id !== "string" || !/^[\w-]{1,96}$/.test(id) ||
        typeof source !== "string" || !/^[\w.-]{1,48}$/.test(source) ||
        typeof createdAt !== "string" || !/^\d{4}-\d\d-\d\dT[\d:.+Z-]{8,24}$/.test(createdAt) ||
        typeof start !== "number" || typeof end !== "number" || typeof length !== "number" ||
        !(start >= 0 && end > start && end <= length)) return [];
    return [{ id, source, createdAt, start, end, length }];
  });
}

export function publicRow(row: TraceRow) {
  const { references: _raw, ...safe } = row;
  return safe;
}

export class MemoryTrace {
  readonly view: TraceView;
  private writer;
  private seq = 0;
  private queue: string[] = [];
  private closed = false;
  private lastProgress = "";
  constructor(directory: string, session: string) {
    this.view = { session, events: [], tool: "waiting" };
    this.writer = createRotatingWriter({ filePath: join(directory, "side-dive-memory.jsonl"),
      maxFiles: 3, maxSize: 2 * 1024 * 1024, mode: 0o600 });
  }
  record(event: RecallEvent) {
    if (this.closed) return;
    const { stage, peer, turn, query, call, reason, elapsedMs, references, index } = event;
    if (index) {
      this.view.index = index;
      const progress = [index.state, Math.floor(index.indexed / 500), index.total, index.persistent].join("-");
      if (progress === this.lastProgress) return;
      this.lastProgress = progress;
    }
    const metrics = event.metrics && Object.fromEntries(Object.entries(event.metrics)
      .filter(([k, v]) => fields.has(k) && (typeof v === "number" || (k === "fallback" && /^[a-z_]{1,32}$/.test(v)))));
    const row: TraceRow = {
      seq: ++this.seq, at: Date.now(), stage, peer, turn, elapsedMs, reason, index, metrics,
      call: call && createHash("sha256").update(call).digest("hex").slice(0, 16),
      query: query && scrub(query), count: references?.length, references,
    };
    if (["registered", "registering", "tool_unavailable", "peer_closed", "peer_error"].includes(stage)) this.view.tool = stage;
    if (stage === "invalidated") this.view.events = [];
    if (!index) {
      this.view.events.push(row);
      if (this.view.events.length > 100) this.view.events.shift();
    }
    const hits = loggedHits(event.metrics, row.count ?? 0);
    const line = JSON.stringify({ time: new Date(row.at).toISOString(), session: this.view.session,
      model: "Xenova/all-MiniLM-L6-v2", provider: "local", ...publicRow(row), hits });
    this.queue.push(line + "\n");
    if (this.queue.length === 1) setImmediate(() => this.flush());
  }
  private flush() {
    if (this.queue.length) this.writer.write(this.queue.splice(0).join(""));
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.flush();
    this.writer.close();
    this.view.events = [];
  }
}
