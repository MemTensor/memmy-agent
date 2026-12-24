import { createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { ModelError } from "../model-platform/error.js";
import { sideDiveDiagnostic } from "./diagnostics.js";

const compress = promisify(gzip);
const chunkBytes = 32 * 1024;
const snapshotLimit = 7 * 1024 * 1024;
const updateLimit = 8 * 1024 * 1024;
const archiveLimit = 64 * 1024 * 1024;
// The record page size is independent of the size of the task snapshot.
const pageLimit = 256 * 1024;

type Message = Record<string, unknown>;
export type NativeTaskChanges = { tasks: Message[]; removed: number[] };
type Row = { value: Message; bytes: number };
type Parts = { id: string; count: number; size: number; buffers: Buffer[] };
type Write = (packet: Message | Buffer) => Promise<void>;

export type NativeBootstrap = {
  /** Opt-in for this connection only. Never persisted in history. */
  realtimeMemory?: boolean;
  /** Read once at offer serialization. Never persisted in a state snapshot. */
  readMemory?(): string | undefined;
  history: {
    id: string; number: number; resume: boolean; retention_days: number;
    remaining_items: number; last_item_sequence?: number;
  };
  state_snapshot: {
    version: 1; revision: number; last_update_id?: string; next_task_id: number;
    tasks: Message[]; files: Message[]; items: Message[];
  };
};

function valid(condition: unknown): asserts condition {
  if (!condition) throw new ModelError("format");
}
function object(value: unknown) {
  valid(value && typeof value === "object" && !Array.isArray(value));
  return value as Message;
}
function ordinal(value: unknown) {
  valid(typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
  return value;
}
function identifier(value: unknown) {
  valid(typeof value === "string" && value.length && value.length <= 256);
  return value;
}
function array(value: unknown): unknown[] {
  if (value == null) return [];
  valid(Array.isArray(value));
  return value;
}

// One panel and one signed-in provider account. This is only the provider's
// versioned conversation. No PCM, local screen captures, live input tickets
// or command queue are carried to the replacement peer. History entries
// (including sealed entries) are data and never enter the action decoder.
export class NativeContext {
  private id = randomUUID();
  private confirmed = false;
  private retry?: "resume" | "paged" | "complete";
  private revision = 0;
  private lastUpdate?: string;
  private nextTask = 1;
  private lastSequence = 0;
  private bytes = 0;
  private taskBytes = 0;
  private records = new Map<string, Row>();
  private commits = new Map<string, { revision: number; digest: string }>();
  private writer?: NativeContextStream;
  private typed = new Map<string, string>();
  private recorded = new Set<number>();

  constructor(private memory?: import("./memory.js").SideDiveMemory) {}

  submitted(id: string | undefined, text: string) {
    if (!this.memory || !id) return;
    if (this.typed.size >= 32) this.typed.delete(this.typed.keys().next().value!);
    this.typed.set(id, text);
  }

  private completed(tasks: Message[]) {
    if (!this.memory) return;
    for (const task of tasks) {
      const id = task.id as number; // validated during commit
      if (task.state !== "done" || this.recorded.has(id)) continue;
      const typed = task.source === "typed" && typeof task.submission_id === "string" && task.submission_id;
      const text = typed ? this.typed.get(typed) : task.source === "spoken_summary" && task.request;
      if (typeof text !== "string" || !text) continue;
      if (typed) this.typed.delete(typed);
      this.recorded.add(id);
      this.memory.complete(this.id + ":" + id, text, !typed);
    }
  }

  open(send: Write, fail: (error: unknown) => void) {
    const memoryLife = this.memory?.lifetime;
    // A late poll or a compression callback from a retired writer cannot
    // mutate this version or send a history page to its successor.
    this.writer?.close();
    const tasks: Message[] = [], files: Message[] = [], items: Row[] = [];
    const now = Date.now() / 1000;
    for (const [key, row] of this.records) {
      if (key.startsWith("task/")) tasks.push(row.value);
      else if (key.startsWith("file/")) files.push(row.value);
      else if (typeof row.value.expires_at !== "number" || row.value.expires_at > now) items.push(row);
    }
    // The original archive selects records by created DESC, id ASC.
    // Arrival order may differ, especially after edits to older records.
    tasks.sort((a, b) => Number(a.id) - Number(b.id));
    items.sort(({ value: a }, { value: b }) => Number(b.created) - Number(a.created) ||
      (String(a.id) < String(b.id) ? -1 : 1));
    // PrimaryTaskArchive pages even a single record. Use a full snapshot
    // only when the provider explicitly rejects the paged restore.
    const complete = this.retry === "complete";
    const sequence = !complete && this.retry !== "paged" && this.lastSequence;
    if (complete && items.reduce((total, row) => total + row.bytes, 0) > snapshotLimit)
      throw new ModelError("history");
    const offer: NativeBootstrap = {
      history: {
        id: this.id, number: 1, resume: this.confirmed || !!this.retry, retention_days: 30,
        // The exact number of rows OUTSIDE this snapshot, not a storage quota.
        remaining_items: complete ? 0 : items.length,
        ...(sequence && { last_item_sequence: sequence }),
      },
      state_snapshot: {
        version: 1, revision: this.revision, next_task_id: this.nextTask,
        ...(this.lastUpdate && { last_update_id: this.lastUpdate }),
        tasks, files, items: complete ? items.map(row => row.value) : [],
      },
    };
    if (Buffer.byteLength(JSON.stringify(offer.state_snapshot)) > snapshotLimit)
      throw new ModelError(complete ? "history" : "size");
    return this.writer = new NativeContextStream(offer, complete ? [] : items, send, fail,
      () => { this.confirmed = true; this.retry = undefined; }, update => this.commit(update), () => {
        let tasks = 0, files = 0;
        for (const name of this.records.keys()) {
          if (name.startsWith("task/")) tasks++;
          else if (name.startsWith("file/")) files++;
        }
        return { tasks, files, items: this.records.size - tasks - files };
      }, tasks => { if (!memoryLife?.aborted) this.completed(tasks); });
  }

  // A lost session.created can leave the server ahead of this writer.
  // Only the current, unconfirmed offer can change its restore format.
  // Each retry advances once, preserving the identity and every record.
  rejected(stream: NativeContextStream, error: { code?: unknown; message?: unknown }) {
    if (this.writer !== stream || !stream.opening) return;
    const { history } = stream.offer;
    if (error.code === "history_already_started" && !history.resume) {
      this.retry = "resume";
    } else if (error.code === "invalid_session" && history.resume) {
      if (history.last_item_sequence != null && error.message === "Unsupported field in session.history.")
        this.retry = "paged";
      else if (this.retry === "paged") this.retry = "complete";
      else return new ModelError("history");
    } else return;
    sideDiveDiagnostic("native.context_retry", { mode: this.retry, revision: this.revision });
    return new ModelError("connection", true);
  }

  close() {
    this.writer?.close();
    this.writer = undefined;
    this.records.clear();
    this.typed.clear();
    this.recorded.clear();
    this.commits.clear();
    this.id = randomUUID();
    this.confirmed = false;
    this.retry = undefined;
    this.revision = this.lastSequence = this.bytes = this.taskBytes = 0;
    this.lastUpdate = undefined;
    this.nextTask = 1;
  }

  private commit(update: Message) {
    const id = identifier(update.update_id);
    const digest = createHash("sha256").update(JSON.stringify(update)).digest("hex");
    const prior = this.commits.get(id);
    if (prior) {
      valid(prior.digest === digest);
      return prior.revision;
    }
    valid(ordinal(update.base_revision) === this.revision);
    const next = ordinal(update.next_task_id ?? this.nextTask);
    valid(next >= this.nextTask);
    for (const key of Object.keys(update)) {
      if (/^(delete|upsert)_/.test(key))
        valid(/^(delete_(task|item|file)_ids|upsert_(tasks|items|files))$/.test(key));
    }
    // Stage just the delta. An invalid later record cannot partly advance
    // the state or acknowledge a revision that we couldn't restore.
    const changes = new Map<string, Row | undefined>();
    let sequence = this.lastSequence;
    for (const kind of ["task", "file", "item"]) {
      const key = (v: unknown) => kind + "/" + (kind === "task" ? ordinal(v) : identifier(v));
      for (const value of array(update["delete_" + kind + "_ids"])) changes.set(key(value), undefined);
      for (const value of array(update["upsert_" + kind + "s"])) {
        const row = object(value), name = key(row.id);
        const previous = this.records.get(name)?.value;
        if (kind === "file" && (row.revision != null || previous?.revision != null)) {
          const revision = ordinal(row.revision);
          if (previous?.revision != null) valid(revision > ordinal(previous.revision));
        }
        if (kind === "item") {
          valid(typeof row.created === "number" && Number.isFinite(row.created));
          valid(row.expires_at == null || (typeof row.expires_at === "number" && Number.isFinite(row.expires_at)));
          identifier(row.kind);
          ordinal(row.revision);
          const suffix = /^item\/session1\/window0\/item(\d{6})$/.exec(name);
          if (suffix) sequence = Math.max(sequence, Number(suffix[1]));
          if (previous) valid(row.kind === previous.kind && row.created === previous.created &&
            ordinal(row.revision) > ordinal(previous.revision));
        }
        const bytes = Buffer.byteLength(JSON.stringify(row)) + 1;
        if (bytes >= updateLimit) throw new ModelError("size");
        changes.set(name, { value: row, bytes });
      }
    }
    let bytes = this.bytes, taskBytes = this.taskBytes;
    for (const [name, row] of changes) {
      const delta = (row?.bytes ?? 0) - (this.records.get(name)?.bytes ?? 0);
      bytes += delta;
      if (!name.startsWith("item/")) taskBytes += delta;
    }
    if (bytes > archiveLimit || taskBytes > snapshotLimit - 4096) throw new ModelError("size");
    for (const [name, row] of changes) {
      if (row) this.records.set(name, row);
      else this.records.delete(name);
    }
    this.bytes = bytes;
    this.taskBytes = taskBytes;
    this.lastSequence = sequence;
    this.nextTask = next;
    this.lastUpdate = id;
    this.commits.set(id, { revision: ++this.revision, digest });
    if (this.commits.size > 128) this.commits.delete(this.commits.keys().next().value!);
    return this.revision;
  }
}

// Incomplete mutations and page readers belong to a single ordered channel.
// Only completed updates survive connection loss. The old rows referenced
// by a page are pinned before any newer updates on the new channel.
export class NativeContextStream {
  private parts?: Parts;
  private closed = false;
  private confirmed = false;
  private pages?: Row[][];
  private sending = Promise.resolve();
  private pending = 0;
  private latest?: number;
  constructor(
    readonly offer: NativeBootstrap,
    private pinned: Row[],
    private send: Write,
    private fail: (error: unknown) => void,
    private confirm: () => void,
    private commit: (update: Message) => number,
    private counts: () => { tasks: number; files: number; items: number },
    private completed: (tasks: Message[]) => void,
  ) {}

  created(session: Message, answerID: string) {
    const { history, state_snapshot } = this.offer;
    const restored = object(session.history);
    valid(!this.closed && !this.confirmed && identifier(session.id) === identifier(answerID) &&
      restored.id === history.id && restored.number === history.number && restored.resume === history.resume &&
      session.state_revision === state_snapshot.revision);
    this.confirmed = true;
    this.confirm();
    sideDiveDiagnostic("native.context_ready", { resumed: history.resume, revision: state_snapshot.revision,
      tasks: state_snapshot.tasks.length, files: state_snapshot.files.length,
      items: state_snapshot.items.length, remaining: this.pinned.length });
  }

  close() {
    if (this.closed) return;
    if (this.confirmed) sideDiveDiagnostic("native.context_closed", {
      revision: this.latest ?? this.offer.state_snapshot.revision, incomplete: !!this.parts,
      pending: this.pending, ...this.counts(),
    });
    this.closed = true;
    this.parts = this.pages = undefined;
    this.pinned = [];
  }

  get opening() { return !this.confirmed && !this.closed; }
  get editing() { return !!this.parts; }

  receive(packet: Message): NativeTaskChanges | undefined {
    if (this.closed) return;
    valid(this.confirmed);
    if (packet.type === "memory.history.request") {
      const origin = ordinal(packet.origin_revision), index = ordinal(packet.page_index);
      const stream = packet.stream;
      valid(origin === this.offer.state_snapshot.revision && this.pinned.length &&
        (stream == null || stream === "json" || stream === "gzip-binary-v1"));
      this.enqueue(() => this.page(origin, index, stream === "gzip-binary-v1"));
      return;
    }
    if (packet.type === "memory.attachment.request") {
      // We never resolve an attachment ID to a local recording or file.
      const transfer_id = identifier(packet.transfer_id), attachment_id = identifier(packet.attachment_id);
      this.enqueue(() => this.send({ type: "memory.attachment.unavailable", event_id: randomUUID(),
        transfer_id, attachment_id }));
      return;
    }
    const update = this.assemble(packet);
    if (!update) return;
    // Install the delta synchronously in wire order, even when the next
    // packet retires this peer before the asynchronous ack can drain.
    const previous = this.latest ?? this.offer.state_snapshot.revision;
    const revision = this.commit(update);
    this.latest = Math.max(this.latest ?? this.offer.state_snapshot.revision, revision);
    this.enqueue(() => this.send({ type: "memory.updated", event_id: randomUUID(),
      update_id: update.update_id, outcome: "committed", revision }));
    if (revision <= previous) return;
    // Only the validated, committed mutation can affect ongoing work.
    const tasks = array(update.upsert_tasks) as Message[];
    const removed = array(update.delete_task_ids) as number[];
    if (tasks.length) this.completed(tasks);
    if (tasks.length || removed.length) return { tasks, removed };
  }

  private enqueue(send: () => Promise<void>) {
    if (++this.pending > 256) throw new ModelError("size");
    this.sending = this.sending.then(async () => {
      if (!this.closed) await send();
    }).catch(error => {
      if (!this.closed) {
        this.close();
        this.fail(error);
      }
    }).finally(() => { this.pending--; });
  }

  private assemble(packet: Message) {
    valid((packet.update != null) !== (packet.chunk != null));
    if (packet.update != null) {
      valid(!this.parts);
      return object(packet.update);
    }
    const chunk = object(packet.chunk);
    const id = identifier(chunk.update_id), index = ordinal(chunk.index), count = ordinal(chunk.count);
    valid(index < count && count <= 1024);
    if (!index) {
      valid(!this.parts);
      this.parts = { id, count, size: 0, buffers: [] };
    }
    const parts = this.parts;
    valid(parts && parts.id === id && parts.count === count && index === parts.buffers.length);
    valid(typeof chunk.data === "string" && chunk.data.length && chunk.data.length <= 65536);
    const data = Buffer.from(chunk.data, "base64");
    valid(data.toString("base64") === chunk.data);
    if ((parts.size += data.length) > updateLimit) throw new ModelError("size");
    parts.buffers.push(data);
    if (parts.buffers.length < count) return;
    this.parts = undefined;
    const decoded = object(JSON.parse(Buffer.concat(parts.buffers).toString("utf8")));
    const update = object(decoded.update ?? decoded);
    valid(update.update_id === id);
    return update;
  }

  private async page(origin: number, index: number, binary: boolean) {
    if (!this.pages) {
      this.pages = [];
      let size = 1;
      for (const row of this.pinned) {
        if (!this.pages.length || size + row.bytes > pageLimit) {
          this.pages.push([]);
          size = 1;
        }
        this.pages.at(-1)!.push(row);
        size += row.bytes;
      }
    }
    const pages = this.pages;
    valid(index < pages.length);
    // Binary streaming continues to the end of the requested archive.
    // JSON readers request each page separately.
    for (let i = index; !this.closed && i < pages.length; i++) {
      const raw = Buffer.from(JSON.stringify(pages[i].map(row => row.value)));
      const data = binary ? await compress(raw, { level: 1 }) : raw;
      const count = Math.ceil(data.length / chunkBytes);
      for (let j = 0; !this.closed && j < count; j++) {
        const chunk = data.subarray(j * chunkBytes, (j + 1) * chunkBytes);
        if (binary) {
          const header = Buffer.alloc(24);
          header.writeBigUInt64BE(BigInt(origin));
          header.writeBigUInt64BE(BigInt(i), 8);
          header.writeUInt32BE(j, 16);
          header.writeUInt32BE(count, 20);
          await this.send(Buffer.concat([header, chunk]));
        } else {
          await this.send({ type: "memory.history.page", event_id: randomUUID(), origin_revision: origin,
            page_index: i, chunk_index: j, chunk_count: count, data: chunk.toString("base64") });
        }
      }
      if (!this.closed) sideDiveDiagnostic("native.context_page", { origin, index: i, binary, items: pages[i].length, count });
      if (!binary) break;
    }
  }
}
