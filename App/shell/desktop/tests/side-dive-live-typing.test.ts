
import { describe, expect, it } from "vitest";
import { AppEventQueue } from "../src/main/side-dive/app-events.js";
import { LiveTyping, type TypingBinding } from "../src/main/side-dive/live-typing.js";
import { chunks, IncompleteReply } from "../src/main/model-platform/chat-stream.js";
import { CommandDecoder } from "../src/main/side-dive/stream.js";

const scope: TypingBinding = { submissionID: "s", revision: 0, target: Symbol(), displayTime: 501 };
const id = { command_id: "c" };
const start = { ...id, op: "begin", command_type: "computer.text" };
const delta = (append: string) => ({ ...id, op: "delta", field: "text", append });
const ready = (text: string) => ({ ...id, op: "ready", command: { type: "computer.text", text } });
const cancel = { ...id, op: "cancelled" };

function begin(text = "") {
  const t = new LiveTyping(start, scope);
  if (text) t.accept(delta(text));
  return t;
}

describe("live typing", () => {
  it("respects full batch validation, sequence and same-batch withdrawal before releasing a part", () => {
    const queue = new AppEventQueue();
    const packet = { type: "computer.commands", batch_seq: 1, updates: [start, delta("撤销")] };
    expect(() => queue.accept({ ...packet, batch_seq: 2 })).toThrow();
    expect(queue.accept(packet)).toEqual([]);
    const t = new LiveTyping(packet.updates[0], scope);
    t.accept(packet.updates[1]);
    const pending = t.take(scope, true)!;
    const tail = { ...packet, batch_seq: 2, updates: [ready("撤销"), cancel] };
    const released = queue.accept(tail, ids => {
      if (ids.has(pending.commandID)) t.accept(cancel);
    });
    expect(released).toEqual([]);
    expect(t.isCurrent(pending, scope)).toBe(false);
    expect(t.take(scope, true)).toBeUndefined();
  });

  it("does not conflate the ordinary ready-only queue's extended prefix with live typing", () => {
    const updates = [start, delta("首"), ready("首尾")];
    const released = new AppEventQueue().accept({ type: "computer.commands", batch_seq: 1, updates });
    expect(released).toHaveLength(1);
    const t = new LiveTyping(updates[0], scope);
    t.accept(updates[1]);
    t.accept(updates[2]);
    expect(t.status).toBe("invalid_command");
  });

  it("waits for complete events at any JSON chunk boundary, including inside a surrogate pair", () => {
    const text = '合"}\\\n🌐并';
    const packet = JSON.stringify({ type: "computer.commands", batch_seq: 1, updates: [delta(text)] });
    for (let i = 1; i < packet.length; i++) {
      const decoder = new CommandDecoder();
      const t = begin();
      expect([...decoder.push(packet.slice(0, i))]).toEqual([]);
      expect(t.take(scope, true)).toBeUndefined();
      for (const body of decoder.push(packet.slice(i))) t.accept(JSON.parse(body).updates[0]);
      expect(t.take(scope, true)?.text).toBe(text.slice(0, -1));
    }
  });

  it("handles bytewise SSE without releasing a truncated ready or a raw JSON string", async () => {
    const t = begin();
    const decoder = new CommandDecoder();
    const text = "中文😃";
    const payload = JSON.stringify(delta(text)) + JSON.stringify(ready(text)).slice(0, -1);
    const data = "data: " + JSON.stringify({ choices: [{ delta: { content: payload } }] }) + "\n\n";
    const response = new Response(new ReadableStream({
      start(controller) {
        for (const byte of Buffer.from(data)) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    }), { headers: { "content-type": "text/event-stream" } });
    const read = async () => {
      for await (const part of chunks(response, new AbortController().signal))
        for (const object of decoder.push(part.text)) t.accept(JSON.parse(object));
    };
    await expect(read()).rejects.toBeInstanceOf(IncompleteReply);
    expect(decoder.complete).toBe(false);
    expect(t.take(scope)).toBeUndefined();
    t.end();
    expect(t.status).toBe("truncated");
    expect(t.take(scope, true)).toBeUndefined();
    const raw = begin();
    raw.accept(JSON.stringify(delta(text)));
    expect(raw.status).toBe("invalid_command");
  });

  it("requires opt-in before ready and may drain a complete ready after transport end", () => {
    const t = begin("可以");
    expect(t.take(scope)).toBeUndefined();
    t.accept(ready("可以"));
    t.end();
    const item = t.take(scope)!;
    expect(item).toEqual({ commandID: "c", text: "可以", partial: false, sentBytes: 0 });
    expect(t.status).toBe("ready");
    t.settle(item, "sent", scope);
    expect(t.sentBytes).toBe(6);
    expect(t.status).toBe("sent");
    expect(t.take(scope)).toBeUndefined();
  });

  it.each([
    ["e", "\u0301"], ["👩", "🏿", "\u200d", "💻"], ["🇨", "🇳"], ["\r", "\n"], ["7", "\uFE0F", "\u20E3"],
  ])("holds the entire growing cluster starting with %s", (...pieces) => {
    const t = begin();
    for (const value of pieces) {
      t.accept(delta(value));
      expect(t.take(scope, true)).toBeUndefined();
    }
    t.accept(delta("后"));
    const grapheme = pieces.join("");
    const first = t.take(scope, true)!;
    expect(first.text).toBe(grapheme);
    expect(first.partial).toBe(true);
    t.settle(first, "sent", scope);
    expect(t.take(scope, true)).toBeUndefined();
    t.accept(ready(grapheme + "后"));
    const last = t.take(scope)!;
    expect(last).toEqual({ commandID: "c", text: "后", partial: false, sentBytes: Buffer.byteLength(grapheme) });
    t.settle(last, "sent", scope);
    expect(t.sentBytes).toBe(Buffer.byteLength(grapheme) + 3);
  });

  it("accumulates deltas in order while awaiting the one real part receipt", () => {
    const t = begin("苹果");
    const first = t.take(scope, true)!;
    expect(first.text).toBe("苹");
    t.accept(delta("、"));
    t.accept(delta("香蕉"));
    t.settle({ ...first }, "sent", scope);
    expect(t.sentBytes).toBe(0);
    expect(t.take(scope, true)).toBeUndefined();
    t.settle(first, "sent", scope);
    const second = t.take(scope, true)!;
    expect(second).toMatchObject({ sentBytes: 3, text: "果、香" });
    t.settle(first, "sent", scope);
    expect(t.sentBytes).toBe(3);
    t.accept(ready("苹果、香蕉"));
    expect(t.take(scope, true)).toBeUndefined();
    t.settle(second, "sent", scope);
    const last = t.take(scope)!;
    expect(last).toMatchObject({ sentBytes: 12, text: "蕉", partial: false });
    t.settle(last, "sent", scope);
    t.accept(ready("苹果、香蕉"));
    expect(t.sentBytes).toBe(15);
    expect(t.take(scope, true)).toBeUndefined();
  });

  it("preserves every byte over all Unicode scalar splits of a mixed literal", () => {
    const text = "我爱🇨🇳e\u0301👩🏿‍💻\r\n结束";
    const scalars = Array.from(text);
    for (let i = 0; i <= scalars.length; i++) {
      const t = begin();
      let emitted = "";
      for (const slice of [scalars.slice(0, i), ...scalars.slice(i).map(s => [s])]) {
        t.accept(delta(slice.join("")));
        const item = t.take(scope, true);
        if (item) {
          expect(item.sentBytes).toBe(Buffer.byteLength(emitted));
          emitted += item.text;
          t.settle(item, "sent", scope);
        }
      }
      t.accept(ready(text));
      const last = t.take(scope)!;
      expect(emitted + last.text).toBe(text);
      t.settle(last, "sent", scope);
      expect(t.sentBytes).toBe(Buffer.byteLength(text));
    }
  });

  it("limits the full UTF-8 command, including held bytes and the five-byte prefix", () => {
    const text = "字".repeat(2729);
    const t = begin(text);
    t.accept(ready(text));
    expect(Buffer.byteLength(t.take(scope)!.text)).toBe(8187);
    const over = begin(text);
    over.accept(delta("!"));
    expect(over.status).toBe("invalid_command");
    expect(over.take(scope, true)).toBeUndefined();
    const split = begin("🙂".repeat(2046));
    split.settle(split.take(scope, true)!, "sent", scope);
    split.accept(delta("🙂"));
    expect(split.status).toBe("invalid_command");
    expect(split.sentBytes).toBe(8180);
  });

  it("requires exact UTF-8 equality, not canonical equivalence or an extended prefix", () => {
    for (const changed of ["é", "e\u0301补充", "e", ""]) {
      const t = begin("e\u0301");
      t.accept(ready(changed));
      expect(t.status).toBe("invalid_command");
      expect(t.take(scope, true)).toBeUndefined();
    }
  });

  it("compares the complete wire picture independently of newer observation timestamps", () => {
    const at = { input_video_capture_ntp_ms: 501 };
    expect(() => new LiveTyping({ ...start, ...at }, { ...scope, displayTime: 502 })).toThrow();
    for (const u of [ready("文字"), { ...ready("文字"), input_video_capture_ntp_ms: 502 }]) {
      const t = new LiveTyping({ ...start, ...at }, scope);
      t.accept(delta("文字"));
      t.accept(u);
      expect(t.status).toBe("invalid_command");
    }
    const t = new LiveTyping({ ...start, ...at }, scope);
    t.accept(delta("文字"));
    t.accept({ ...ready("文字"), ...at });
    expect(t.take(scope)?.text).toBe("文字");
  });

  it("rejects mismatched, malformed and out-of-order updates before offering text", () => {
    expect(() => new LiveTyping({ ...start, command_type: "computer.press" }, scope)).toThrow();
    expect(() => new LiveTyping(start, { ...scope, target: "wire" as unknown as symbol })).toThrow();
    for (const value of [
      start, { ...delta("输入"), field: "points" }, { ...delta("输入"), command_id: "different" },
      { ...delta("输入"), command_type: "computer.click" }, { ...delta("输入"), input_video_capture_ntp_ms: 501 },
      { ...delta("输入"), extra: true }, { ...ready("输入"), command: { type: "computer.press", text: "输入" } },
      delta("\ud800"), delta("\udc00"), ready("输入"),
    ]) {
      const t = begin();
      t.accept(value);
      expect(t.status).toBe("invalid_command");
      expect(t.take(scope, true)).toBeUndefined();
    }
  });

  it.each(["refused", "interrupted", "not_sent", "uncertain", "unreported"] as const)(
    "never retries or replays after %s",
    outcome => {
      const t = begin("边写");
      const first = t.take(scope, true)!;
      t.settle(first, outcome, scope);
      t.accept(ready("边写"));
      t.settle(first, "sent", scope);
      expect(t.sentBytes).toBe(0);
      expect(t.status).toBe(outcome);
      expect(t.take(scope, true)).toBeUndefined();
    },
  );

  it("invalidates a prepared part on cancellation, interruption, EOF or bad ready", () => {
    for (const reason of ["cancelled", "interrupted", "truncated", "invalid_command"]) {
      const t = begin("正在");
      const part = t.take(scope, true)!;
      if (reason === "cancelled") { t.accept(ready("正在")); t.accept(cancel); }
      if (reason === "interrupted") t.interrupt();
      if (reason === "truncated") t.end();
      if (reason === "invalid_command") t.accept(ready("已经"));
      expect(t.isCurrent(part, scope)).toBe(false);
      t.settle(part, "sent", scope);
      t.accept(ready("正在"));
      expect(t.status).toBe(reason);
      expect(t.take(scope, true)).toBeUndefined();
    }
  });

  it("never revives an old lease after local input, display, submission or focus changes", () => {
    for (const changed of [{ target: Symbol() }, { revision: 1 }, { displayTime: 502 }, { submissionID: "s2" }]) {
      const current = { ...scope };
      const t = new LiveTyping(start, current);
      t.accept(delta("一二"));
      const part = t.take(current, true)!;
      Object.assign(current, changed);
      expect(t.isCurrent(part, current)).toBe(false);
      t.settle(part, "sent", scope);
      expect(t.status).toBe("interrupted");
      expect(t.take(scope, true)).toBeUndefined();
    }
  });
});
