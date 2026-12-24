import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { NativeContext, type NativeContextStream } from "../src/main/side-dive/native-context.js";

const created = (stream: NativeContextStream) => ({
  id: "peer", history: stream.offer.history, state_revision: stream.offer.state_snapshot.revision,
});
function connect(context: NativeContext) {
  const send = vi.fn(async (_: object) => {}), failed = vi.fn();
  const stream = context.open(send, failed);
  stream.created(created(stream), "peer");
  return { stream, send, failed };
}
const item = (i: number, extra?: object) => ({
  id: "session1/window0/item" + String(i).padStart(6, "0"), kind: "command", created: 100 + i,
  revision: 1, ciphertext: "sealed_" + i, ...extra,
});
const delta = (base_revision: number, fields?: object) => ({
  type: "memory.update", update: { update_id: "update-" + base_revision, base_revision, ...fields },
});
const request = (stream = "gzip-binary-v1", page_index = 0, origin_revision = 1) => ({
  type: "memory.history.request", origin_revision, page_index, stream,
});
async function singlePage(reader: ReturnType<typeof connect>) {
  reader.stream.receive(request("json", 0, reader.stream.offer.state_snapshot.revision));
  await vi.waitFor(() => expect(reader.send).toHaveBeenCalledOnce());
  const packet = reader.send.mock.calls[0][0] as { data: string };
  expect(packet).toMatchObject({ type: "memory.history.page", chunk_count: 1, chunk_index: 0 });
  return JSON.parse(Buffer.from(packet.data, "base64").toString());
}

describe("native conversation across transports", () => {
  it("limits restore negotiation to the current opening writer and resets it after successful validation", () => {
    const context = new NativeContext();
    const open = () => context.open(async () => {}, vi.fn());
    const unsupported = { code: "invalid_session", message: "Unsupported field in session.history." };
    const first = connect(context).stream;
    first.receive(delta(0, { upsert_items: [item(4), item(6), item(3, { expires_at: 1 })] }));
    expect(context.rejected(first, unsupported)).toBeUndefined();
    const stale = open(), current = open();
    expect(context.rejected(stale, unsupported)).toBeUndefined();
    expect(context.rejected(current, unsupported)).toMatchObject({ reason: "connection", notStarted: true });
    const plain = open();
    expect(plain.offer.history).not.toHaveProperty("last_item_sequence");
    expect(context.rejected(plain, { code: "invalid_session" })).toMatchObject({ reason: "connection" });
    const complete = open();
    expect(complete.offer.state_snapshot.items).toEqual([item(6), item(4)]);
    expect(complete.offer.history.remaining_items).toBe(0);
    expect(context.rejected(complete, unsupported)).toMatchObject({ reason: "history" });
    const manual = open();
    manual.created(created(manual), "peer");
    const renewed = open();
    expect(renewed.offer.history).toMatchObject({ resume: true, last_item_sequence: 6, remaining_items: 2 });
    expect(renewed.offer.state_snapshot.items).toEqual([]);
    context.close();
    expect(context.rejected(renewed, unsupported)).toBeUndefined();
    const next = open();
    expect(next.offer.history.id).not.toBe(first.offer.history.id);
    expect(next.offer.history.resume).toBe(false);
  });

  it("will not truncate a conversation to fit a rejected fallback or accept an unrelated session error", () => {
    const context = new NativeContext();
    const open = () => context.open(async () => {}, vi.fn());
    const original = connect(context).stream;
    original.receive(delta(0, { upsert_items: [item(1, { ciphertext: "x".repeat(4 * 1024 * 1024) })] }));
    original.receive(delta(1, { upsert_items: [item(2, { ciphertext: "x".repeat(4 * 1024 * 1024) })] }));
    expect(context.rejected(open(), { code: "invalid_session", message: "other" })).toMatchObject({ reason: "history" });
    expect(context.rejected(open(), { code: "invalid_session", message: "Unsupported field in session.history." }))
      .toMatchObject({ reason: "connection" });
    expect(context.rejected(open(), { code: "invalid_session" })).toMatchObject({ reason: "connection" });
    expect(open).toThrow("history");
    context.close();
    expect(open().offer.history.resume).toBe(false);
  });

  it("retains completed mutations and only those across disconnect, late polls and hangup", async () => {
    const context = new NativeContext();
    const { stream, send } = connect(context);
    expect(stream.offer.history).toMatchObject({ resume: false, remaining_items: 0 });
    const tasks = [{ id: 1, request: "earlier", state: "active" }];
    const files = [{ id: "file", ciphertext: "opaque" }];
    const update = delta(0, { next_task_id: 2, upsert_tasks: tasks,
      upsert_files: files, upsert_items: [item(2), item(3, { expires_at: 1 })] });
    stream.receive(update);
    stream.receive(update);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    for (const [packet] of send.mock.calls) expect(packet).toMatchObject({
      type: "memory.updated", revision: 1, outcome: "committed", update_id: "update-0",
    });
    expect(() => stream.receive(delta(0, { delete_item_ids: [item(2).id] }))).toThrow();
    const reader = connect(context), renewed = reader.stream;
    expect(renewed.offer.history).toMatchObject({ id: stream.offer.history.id, resume: true,
      remaining_items: 1, last_item_sequence: 3 });
    expect(renewed.offer.state_snapshot).toMatchObject({ revision: 1, last_update_id: "update-0",
      next_task_id: 2, tasks, files, items: [] });
    expect(await singlePage(reader)).toEqual([item(2)]);
    stream.receive(delta(1, { upsert_tasks: [{ id: 2 }] }));
    renewed.receive(delta(1, { delete_task_ids: [1], delete_file_ids: ["file"], delete_item_ids: [item(2).id] }));
    // Retiring before the acknowledgement drains must still preserve the applied update.
    const next = connect(context).stream;
    expect(next.offer.state_snapshot).toMatchObject({ revision: 2, tasks: [], items: [], files: [] });
    context.close();
    next.receive(delta(2));
    const clean = connect(context).stream;
    expect(clean.offer.history.id).not.toBe(stream.offer.history.id);
    expect(clean.offer.history.resume).toBe(false);
    expect(clean.offer.state_snapshot).toEqual({ version: 1, revision: 0, next_task_id: 1, tasks: [], files: [], items: [] });
  });

  it.each(["id", "history", "number", "resume", "revision", "missing"])(
    "won't accept a mismatched %s or receive state before verification", field => {
      const context = new NativeContext();
      const original = context.open(vi.fn(), vi.fn());
      expect(() => original.receive(delta(0))).toThrow();
      const session = created(original);
      const history = { ...session.history };
      if (field === "id") session.id = "unexpected";
      if (field === "history") history.id = "other";
      if (field === "number") history.number++;
      if (field === "resume") history.resume = true;
      if (field === "revision") session.state_revision++;
      expect(() => original.created({ ...session, history: field === "missing" ? undefined : history }, "peer")).toThrow();
      expect(connect(context).stream.offer.history.resume).toBe(false);
    },
  );

  it("never acknowledges or partly applies corrupt deltas, even across a replacement", async () => {
    const context = new NativeContext();
    const { stream, send } = connect(context);
    stream.receive(delta(0, { upsert_items: [item(1)] }));
    expect(() => stream.receive(delta(3))).toThrow();
    expect(() => stream.receive(delta(1, { upsert_tasks: [{ id: 1 }], upsert_items: [item(1)] }))).toThrow();
    expect(() => stream.receive(delta(1, { upsert_other: [] }))).toThrow();
    const mutation = delta(1, { upsert_items: [item(1, { revision: 2, ciphertext: "new" })] });
    const data = Buffer.from(JSON.stringify(mutation.update));
    const part = (index: number) => ({ type: "memory.update.chunk", chunk: {
      update_id: "update-1", index, count: 2,
      data: (index ? data.subarray(7) : data.subarray(0, 7)).toString("base64"),
    } });
    stream.receive(part(0));
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const restored = connect(context), next = restored.stream;
    expect(next.offer.state_snapshot).toMatchObject({ revision: 1, tasks: [], items: [] });
    expect(await singlePage(restored)).toEqual([item(1)]);
    expect(() => next.receive(part(1))).toThrow();
    next.receive(part(0));
    next.receive(part(1));
    const updated = connect(context);
    expect(updated.stream.offer.state_snapshot.revision).toBe(2);
    expect(await singlePage(updated)).toEqual([item(1, { revision: 2, ciphertext: "new" })]);
  });

  it("does not roll back a file or confuse a different window's sequence with the current one", () => {
    const context = new NativeContext();
    const { stream } = connect(context);
    const file = { id: "f", revision: 5, ciphertext: "opaque" };
    stream.receive(delta(0, { upsert_files: [file], upsert_items: [
      item(4, { ciphertext: "x".repeat(300000) }), item(8, { id: "session1/window2/item000008" }),
    ] }));
    expect(() => stream.receive(delta(1, { delete_item_ids: [item(4).id],
      upsert_files: [{ ...file, revision: 4 }] }))).toThrow();
    const next = connect(context).stream;
    expect(next.offer.history).toMatchObject({ last_item_sequence: 4, remaining_items: 2 });
    expect(next.offer.state_snapshot).toMatchObject({ files: [file], revision: 1 });
  });

  it("pins the requested revision, streams binary headers in order and handles JSON pages independently", async () => {
    const context = new NativeContext();
    const items = Array.from({ length: 4 }, (_, i) => item(i + 1, {
      ciphertext: randomBytes(76000).toString("base64"), created: 10 + Math.floor(i / 2),
    }));
    connect(context).stream.receive(delta(0, { upsert_items: items }));
    const { stream, send, failed } = connect(context);
    expect(stream.offer.history).toMatchObject({ remaining_items: 4, last_item_sequence: 4 });
    expect(stream.offer.state_snapshot.items).toEqual([]);
    expect(() => stream.receive(request("json", 0, 0))).toThrow();
    stream.receive(request());
    stream.receive(delta(1, { delete_item_ids: items.map(row => row.id) }));
    stream.receive(request("json", 1));
    await vi.waitFor(() => expect(send.mock.calls.at(-1)?.[0]).toMatchObject({
      type: "memory.history.page", origin_revision: 1, page_index: 1, chunk_index: 6, chunk_count: 7,
    }), { timeout: 4000 });
    const packets = send.mock.calls.map(([p]) => p);
    const binary = packets.filter(Buffer.isBuffer);
    const rows = [];
    for (const page of [0, 1]) {
      const parts = binary.filter(data => data.readBigUInt64BE(8) === BigInt(page));
      const zipped = parts.map((data, i) => {
        expect(data.readBigUInt64BE()).toBe(1n);
        expect(data.readUInt32BE(16)).toBe(i);
        expect(data.readUInt32BE(20)).toBe(parts.length);
        expect(data.length).toBeLessThanOrEqual(32768 + 24);
        return data.subarray(24);
      });
      rows.push(...JSON.parse(gunzipSync(Buffer.concat(zipped)).toString()));
    }
    expect(rows.map(row => row.id)).toEqual([3, 4, 1, 2].map(n => item(n).id));
    expect(rows[0].ciphertext === items[2].ciphertext).toBe(true);
    const json = packets.slice(binary.length + 1) as {data: string}[];
    const last = JSON.parse(Buffer.concat(json.map(p => Buffer.from(p.data, "base64"))).toString());
    expect(last.map((row: { id: string }) => row.id)).toEqual([item(1).id, item(2).id]);
    expect(failed).not.toHaveBeenCalled();
    expect(connect(context).stream.offer.history.remaining_items).toBe(0);
  });

  it("doesn't read an attachment path or finish a write after closing", async () => {
    const context = new NativeContext();
    const { stream, send } = connect(context);
    stream.receive({ type: "memory.attachment.request", transfer_id: "t", attachment_id: "local-file" });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: "memory.attachment.unavailable", transfer_id: "t", attachment_id: "local-file",
    })));
    stream.receive(delta(0, { upsert_items: [item(1, { ciphertext: "s".repeat(300000) })] }));
    const next = connect(context);
    next.stream.receive(request());
    await Promise.resolve();
    next.stream.close();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(next.send).not.toHaveBeenCalled();
    expect(next.failed).not.toHaveBeenCalled();
  });
});
