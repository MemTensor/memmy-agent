import { EventEmitter } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import type WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ManualRealtimeToolModel, type RealtimeOptions } from "../src/main/side-dive/realtime.js";
import { type Request as PlanRequest, type LocalTurn } from "../src/main/side-dive/model.js";
import { commandFixture as planner } from "./side-dive-command-fixture.js";
import { createSerialInference } from "../src/main/side-dive/task-inference.js";
import { commandSummary, confirmed } from "../src/main/side-dive/feedback.js";
import { beforeInput } from "../src/main/side-dive/context.js";
import { defaults, type View } from "../src/main/side-dive/contract.js";

const answer = '{"op":"done","text":"Result"}';
const firstImage = "data:image/jpeg;base64,QUFB";
const nextImage = "data:image/jpeg;base64,QkJC";
const input = (text = "confirmed", image?: string) => [
  { role: "system", content: "commands" },
  { role: "user", content: [{ type: "text", text },
    ...(image ? [{ type: "image_url", image_url: { url: image } }] : [])] },
];
type Item = {
  id: string; type: string; role?: string; call_id?: string; output?: string;
  content?: Array<{ type: string; text?: string; image_url?: string }>;
};
type Sent = { type: string; session?: object; item?: Item; response?: object; audio?: string };
type Fault = "model" | "session" | "vad" | "tools" | "generation" | "call" | "item" |
  "changed" | "duplicate" | "multiple" | "incomplete" | "text-id" | "text-value" |
  "image-id" | "report-id" | "report-call" | "report-value" | "legacy" | "audio-id";

// The wire is simulated at the socket boundary. Session negotiation, item
// receipts, proposal decoding, scheduling and planner recovery are real.
class Socket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: Sent[] = [];
  turns = 0;
  command = answer;
  assistant = false;
  hold?: "image" | "text" | "report" | "final" | "setup";
  release?: () => void;
  constructor(public fault?: Fault) {
    super();
    queueMicrotask(() => this.packet("session.created", { session: { id: "s", model: "resolved" } }));
  }
  packet(type: string, data: object) {
    this.emit("message", Buffer.from(JSON.stringify({ type, ...data })), false);
  }
  close() { this.readyState = 3; this.emit("close"); }
  private ack(item: Item) {
    this.packet(this.fault === "legacy" ? "conversation.item.created" : "conversation.item.added",
      { item: { ...item, status: "completed" } });
    this.packet("conversation.item.done", { item: { ...item, status: "completed" } });
  }
  private finish(stage: NonNullable<Socket["hold"]>, fn: () => void) {
    if (this.hold === stage) this.release = fn;
    else fn();
  }
  send(raw: string) {
    const sent: Sent = JSON.parse(raw);
    this.sent.push(sent);
    const fault = this.fault;
    if (sent.type === "session.update") {
      this.finish("setup", () => this.packet("session.updated", { session: {
        ...sent.session, id: fault === "session" ? "other" : "s", model: fault === "model" ? "changed" : "resolved",
        ...(fault === "vad" ? { audio: { input: { format: { type: "audio/pcm", rate: 24000 },
          turn_detection: { type: "server_vad" } } } } : {}),
        ...(fault === "tools" ? { tools: [{ type: "function", name: "desktop" }] } : {}),
      } }));
    } else if (sent.type === "conversation.item.create") {
      const item = structuredClone(sent.item!);
      const stage = item.type === "function_call_output" ? "report" :
        item.content?.[0].type === "input_image" ? "image" : "text";
      if (fault === stage + "-id") item.id = "foreign-id";
      if (fault === "text-value" && stage === "text") item.content![0].text = "other instruction";
      if (fault === "report-call" && stage === "report") item.call_id = "other-call";
      if (fault === "report-value" && stage === "report") item.output = "different receipt";
      this.finish(stage, () => this.ack(item));
    } else if (sent.type === "input_audio_buffer.commit") {
      this.packet("input_audio_buffer.committed", { item_id: "spoken" });
      this.ack({ id: fault === "audio-id" ? "other" : "spoken", role: "user",
        type: "message", content: [{ type: "input_audio" }] });
    } else if (sent.type === "response.create") {
      const n = ++this.turns, id = "response_" + n, item = "output_" + n, call = "call_" + n;
      this.packet("response.created", { response: { id } });
      const metadata = { response_id: fault === "generation" ? "expired" : id, item_id: item, output_index: 0 };
      let output: object;
      if (this.assistant) {
        this.packet("response.output_text.delta", { ...metadata, delta: this.command });
        this.packet("response.output_text.done", { ...metadata, text: this.command });
        output = { type: "message", id: item, role: "assistant", status: "completed",
          content: [{ type: "output_text", text: this.command }] };
      } else {
        const tool = { type: "function_call", id: item, name: "propose", call_id: call };
        this.packet("response.output_item.added", { response_id: id, output_index: 0, item: tool });
        const args = JSON.stringify({ commands: this.command });
        for (const delta of [args.slice(0, 10), args.slice(10)])
          this.packet("response.function_call_arguments.delta", { ...metadata, call_id: call, delta });
        const final = () => this.packet("response.function_call_arguments.done", {
          ...metadata, call_id: call, arguments: args,
        });
        final();
        if (fault === "duplicate") final();
        output = { ...tool, status: "completed", arguments: fault === "changed" ? "{}" : args,
          id: fault === "item" ? "other-item" : item, call_id: fault === "call" ? "other-call" : call };
      }
      this.finish("final", () => this.packet("response.done", { response: {
        id, status: fault === "incomplete" ? "incomplete" : "completed",
        output: fault === "multiple" ? [output, output] : [output], usage: { total_tokens: 12 },
      } }));
    }
  }
  get items() { return this.sent.flatMap(e => e.item ? [e.item] : []); }
  get images() { return this.items.filter(i => i.content?.[0].type === "input_image"); }
  get reports() { return this.items.filter(i => i.type === "function_call_output"); }
}
const owned: ManualRealtimeToolModel[] = [];
afterEach(() => { for (const model of owned.splice(0)) model.close(); });
function fixture(init: (ws: Socket) => void = () => {}) {
  let current = true;
  const sockets: Socket[] = [];
  const options: RealtimeOptions = {
    protocol: "openai-realtime", model: "deployment", current: () => current,
    open() {
      const ws = new Socket();
      init(ws);
      sockets.push(ws);
      return ws as unknown as WebSocket;
    },
  };
  function create(extra?: Partial<RealtimeOptions>) {
    const model = new ManualRealtimeToolModel({ ...options, ...extra });
    owned.push(model);
    return model;
  }
  const model = create();
  const socket = () => sockets.at(-1)!;
  const run = async (messages = input(), turn: LocalTurn = { submissionID: "task" },
    signal = new AbortController().signal, preview = false) => {
    const replies = [];
    for await (const part of model.stream(messages, false, signal, turn, preview)) replies.push(part);
    return replies;
  };
  return { create, model, socket, sockets, run, expire: () => { current = false; } };
}

describe("managed OpenAI realtime connection", () => {
  it("prepares only the requested tool, without user data or generation", async () => {
    const f = fixture();
    await f.model.prepare();
    await f.model.warm();
    expect(f.sockets).toHaveLength(1);
    expect(f.socket().sent).toEqual([expect.objectContaining({
      type: "session.update", session: expect.objectContaining({
        type: "realtime", output_modalities: ["text"],
        audio: { input: { format: { type: "audio/pcm", rate: 24000 }, turn_detection: null } },
        tools: [expect.objectContaining({ type: "function", name: "propose" })],
      }),
    })]);
    expect(f.socket().sent[0].session).not.toHaveProperty("model");
    await expect(f.run()).resolves.toEqual([{ text: answer + "\n", tokens: 12, responseID: "response_1" }]);
    expect(f.socket().sent.map(e => e.type)).toEqual(["session.update", "conversation.item.create", "response.create"]);
    expect(f.socket().sent.at(-1)?.response).toEqual({
      output_modalities: ["text"], tool_choice: { type: "function", name: "propose" },
    });
  });

  it.each(["model", "session", "vad", "tools"] as const)("rejects a mismatched %s before sending evidence", async fault => {
    const f = fixture(ws => { ws.fault = fault; });
    await expect(f.run(input("private", firstImage))).rejects.toMatchObject({ reason: "connection" });
    expect(f.socket().sent.map(e => e.type)).toEqual(["session.update"]);
    expect(f.socket().readyState).toBe(3);
  });

  it.each(["text", "image"] as const)("waits for the exact %s receipt independently, without silent audio", async hold => {
    const f = fixture(ws => { ws.hold = hold; });
    const pending = f.run(input("requested", firstImage));
    await tick();
    const ws = f.socket();
    expect(ws.items.map(i => i.content?.[0].type)).toEqual(["input_image", "input_text"]);
    expect(ws.images[0].content?.[0].image_url).toBe(firstImage);
    expect(new Set(ws.items.map(i => i.id)).size).toBe(2);
    expect(ws.sent.some(e => e.type.startsWith("input_audio_buffer."))).toBe(false);
    expect(ws.turns).toBe(0);
    ws.release!();
    await expect(pending).resolves.toHaveLength(1);
    expect(ws.turns).toBe(1);
  });

  it.each(["text-id", "text-value", "image-id", "legacy"] as const)("rejects an invalid %s acknowledgement", async fault => {
    const f = fixture(ws => { ws.fault = fault; });
    await expect(f.run(input("private", firstImage))).rejects.toMatchObject({ reason: "format" });
    expect(f.socket().turns).toBe(0);
    expect(f.sockets).toHaveLength(1);
  });

  it.each(["generation", "call", "item", "changed", "duplicate", "multiple", "incomplete"] as const)(
    "never publishes a partial, replayed or mismatched %s reply", async fault => {
      const f = fixture(ws => { ws.fault = fault; });
      await expect(f.run()).rejects.toMatchObject({ reason: "format" });
      expect(f.model.pendingResult("task")).toBeUndefined();
      expect(f.socket().readyState).toBe(3);
    });

  it.each([answer, '{"op":"ask","text":"Which control?"}'])("decodes a native terminal assistant reply %s", async command => {
    const f = fixture(ws => { ws.assistant = true; ws.command = command; });
    await expect(f.run()).resolves.toEqual([expect.objectContaining({ text: command + "\n" })]);
    expect(f.model.pendingResult("task")).toBeUndefined();
  });

  it.each(['{"op":"click","index":"2"}', answer + "\n" + answer, "private"])(
    "cannot send commands or unverified prose through assistant messages (%s)", async command => {
      const f = fixture(ws => { ws.assistant = true; ws.command = command; });
      await expect(f.run()).rejects.toMatchObject({ reason: "format" });
    });

  it("transfers an empty preparation only once between identical owners", async () => {
    const f = fixture();
    await f.model.prepare();
    expect(f.create({ protocol: "qwen-omni-realtime" }).adoptPreparation(f.model)).toBe(false);
    expect(f.create({ model: "other" }).adoptPreparation(f.model)).toBe(false);
    const canvas = f.create({ purpose: "canvas" });
    expect(canvas.adoptPreparation(f.model)).toBe(false);
    expect(() => canvas.speech()).toThrow();
    await canvas.prepare();
    expect(f.socket().items).toEqual([]);
    expect(f.socket().sent[0].session).not.toEqual(f.sockets[0].sent[0].session);
    const other = f.create();
    expect(other.adoptPreparation(f.model)).toBe(true);
    expect(f.create().adoptPreparation(other)).toBe(false);
    f.model.close();
    expect(f.sockets[0].readyState).toBe(1);
    f.expire();
    await expect(other.stream(input(), false, new AbortController().signal).next()).rejects.toThrow();
    expect(f.sockets[0].items).toEqual([]);
  });
});

describe("retained realtime proposal ownership", () => {
  it("retains a single verified connection over twenty refreshes and correlates every report", async () => {
    const f = fixture();
    await f.run(input("first"));
    const prior = f.model.pendingResult("task");
    expect(prior).toBeTypeOf("symbol");
    for (let i = 0; i < 20; ++i) {
      const continuation = vi.fn(() => input("receipt-" + i));
      await f.run(input("full task"), { submissionID: "task", continuation });
      expect(continuation).toHaveBeenCalledOnce();
      const report = f.socket().reports[i];
      expect(report.call_id).toBe("call_" + (i + 1));
      expect(JSON.parse(report.output!).context).toEqual(["receipt-" + i]);
      expect(f.model.pendingResult("task")).not.toBe(prior);
    }
    f.model.acknowledge("different", { dispatch: "sent" });
    expect(f.socket().reports).toHaveLength(20);
    f.model.acknowledge("task", { dispatch: "sent" });
    f.model.acknowledge("task", { dispatch: "sent" });
    await tick();
    expect(f.socket().reports.at(-1)).toMatchObject({ call_id: "call_21", output: '{"dispatch":"sent"}' });
    expect(f.socket().reports).toHaveLength(21);
    expect(f.socket().turns).toBe(21);
    expect(f.sockets).toHaveLength(1);
    expect(f.socket().readyState).toBe(3);
  });

  it.each(["report-call", "report-id", "report-value"] as const)("never sends pixels or retries after a wrong %s", async fault => {
    const f = fixture();
    await f.run();
    f.socket().fault = fault;
    await expect(f.run(input("result", nextImage))).rejects.toMatchObject({ reason: "format" });
    expect(f.socket().images).toEqual([]);
    expect(f.socket().turns).toBe(1);
  });

  it("requires a matching tool result before releasing post-action images", async () => {
    const f = fixture();
    await f.run();
    const ws = f.socket();
    ws.hold = "report";
    const pending = f.run(input("receipt", nextImage));
    await tick();
    expect(ws.reports[0].call_id).toBe("call_1");
    expect(ws.images).toEqual([]);
    ws.release!();
    await pending;
    expect(ws.images[0].content?.[0].image_url).toBe(nextImage);
    expect(ws.turns).toBe(2);
  });

  it("restores the full confirmed task after a provisional observation without fabricating a receipt", async () => {
    const f = fixture();
    const turn = { submissionID: "task", continuation: vi.fn(() => input("shortcut")) };
    await f.run(input("draft"), turn, undefined, true);
    expect(f.model.pendingResult("task")).toBeUndefined();
    f.model.acknowledge("task", { dispatch: "sent" });
    expect(f.socket().reports).toEqual([]);
    await f.run(input("confirmed", nextImage), turn);
    expect(turn.continuation).not.toHaveBeenCalled();
    expect(JSON.parse(f.socket().reports[0].output!)).toMatchObject({
      context: ["confirmed", { frame: 1 }], observation: { provisional: false },
    });
  });

  it("never publishes an uncompleted command after replacement, even if the final packet arrives late", async () => {
    const f = fixture();
    await f.model.prepare();
    const old = f.socket();
    old.hold = "final";
    const pending = f.run(input("obsolete", firstImage)).then(() => "published", () => "cancelled");
    await tick();
    expect(old.turns).toBe(1);
    expect(f.model.pendingResult("task")).toBeUndefined();
    const continuation = vi.fn(() => input("old context"));
    await f.run(input("corrected", nextImage), { submissionID: "task", freshVisual: true, continuation });
    old.release!();
    expect(await pending).toBe("cancelled");
    expect(old.sent.at(-1)).toMatchObject({ type: "response.cancel", response_id: "response_1" });
    expect(continuation).not.toHaveBeenCalled();
    expect(f.sockets).toHaveLength(2);
    expect(JSON.stringify(f.socket().items)).not.toMatch(/obsolete|QUFB|old context/);
  });

  it.each(["stop", "logout", "close"] as const)("retires a held generation during %s", async action => {
    const f = fixture(ws => { ws.hold = "final"; });
    const controller = new AbortController();
    const result = f.run(input(), { submissionID: "task" }, controller.signal).then(() => "sent", () => "discarded");
    await tick();
    if (action === "stop") controller.abort();
    if (action === "logout") f.expire();
    if (action === "close") f.model.close();
    f.socket().release!();
    expect(await result).toBe("discarded");
    expect(f.model.pendingResult("task")).toBeUndefined();
    expect(f.socket().readyState).toBe(3);
    expect(f.sockets).toHaveLength(1);
  });

  it("does not open a channel when already cancelled or send evidence after a cancelled handshake", async () => {
    const f = fixture(ws => { ws.hold = "setup"; });
    await expect(f.run(input(), undefined, AbortSignal.abort())).rejects.toThrow();
    expect(f.sockets).toHaveLength(0);
    const controller = new AbortController();
    const pending = f.run(input("private", firstImage), undefined, controller.signal);
    await tick();
    controller.abort();
    f.socket().release!();
    await expect(pending).rejects.toThrow();
    expect(f.socket().items).toEqual([]);
    expect(f.socket().turns).toBe(0);
  });

  it("uses the full transcript and its own microphone buffer only after confirmation", async () => {
    const f = fixture();
    const mic = f.model.speech();
    const samples = Buffer.alloc(8);
    [0, 300, 600, 900].forEach((x, i) => samples.writeInt16LE(x, 2 * i));
    mic.push(samples.subarray(0, 2));
    mic.push(samples.subarray(2));
    const speechID = mic.seal();
    expect(speechID).toBeTruthy();
    await tick();
    expect(f.socket().turns).toBe(0);
    await expect(f.run(input("other"), { submissionID: "other", speechID: "other" })).rejects.toThrow();
    await f.run(input("confirmed", nextImage), { submissionID: "task", speechID });
    const pcm = Buffer.concat(f.socket().sent.flatMap(s => s.audio ? [Buffer.from(s.audio, "base64")] : []));
    expect(Array.from({ length: pcm.length / 2 }, (_, i) => pcm.readInt16LE(i * 2))).toEqual([0, 200, 400, 600, 800, 900]);
    expect(f.socket().sent.filter(s => s.type === "input_audio_buffer.commit")).toHaveLength(1);
    expect(f.socket().turns).toBe(1);
  });

  it("rejects speech with an unrelated audio item even when the typed text was accepted", async () => {
    const f = fixture(ws => { ws.fault = "audio-id"; });
    const mic = f.model.speech();
    mic.push(Buffer.alloc(800));
    await expect(f.run(input(), { submissionID: "task", speechID: mic.seal() })).rejects.toMatchObject({ reason: "format" });
    expect(f.socket().turns).toBe(0);
  });
});

describe("read-only later pictures", () => {
  it("begins sampling during setup but waits for both picture receipts before a single generation", async () => {
    const f = fixture(ws => { ws.hold = "setup"; });
    const later = Object.assign(vi.fn(async () => ({ image: nextImage, afterMs: 2000 })),
      { isCurrent: () => true, remainingMs: () => 2000 });
    const pending = f.run(input("compare", firstImage), { submissionID: "task", later });
    await tick();
    expect(later).toHaveBeenCalledOnce();
    expect(f.socket().items).toEqual([]);
    f.socket().release!();
    await expect(pending).resolves.toHaveLength(1);
    expect(f.socket().images.map(i => i.content?.[0].image_url)).toEqual([firstImage, nextImage]);
    expect(JSON.parse(f.socket().items.at(-1)!.content![0].text!).media).toMatchObject({ frames: 2, afterMs: 2000 });
    expect(f.socket().turns).toBe(1);
    expect(f.model.pendingResult("task")).toBeUndefined();
  });

  it.each([0, 1.5, 1900, 20901])("refuses a missing or invalid sample at %s ms without a first-picture decision", async afterMs => {
    const f = fixture();
    const later = Object.assign(async () => ({ image: nextImage, afterMs }), { remainingMs: () => 2000 });
    await expect(f.run(input("compare", firstImage), { submissionID: "task", later })).rejects.toThrow();
    expect(f.socket().turns).toBe(0);
  });

  it.each(['{"op":"click","index":"2"}', answer + "\n" + answer, '{"op":"done"}'])(
    "rejects a non-terminal or multiple comparison result (%s)", async command => {
      const f = fixture(ws => { ws.command = command; });
      const later = async () => ({ image: nextImage, afterMs: 2000 });
      await expect(f.run(input("compare", firstImage), { submissionID: "task", later })).rejects.toMatchObject({ reason: "format" });
    });

  it("aborts a pending sample and does not use the first picture on stop", async () => {
    const f = fixture();
    const controller = new AbortController();
    let sample!: AbortSignal;
    const later = async (signal: AbortSignal) => {
      sample = signal;
      return new Promise<undefined>(() => {});
    };
    const pending = f.run(input("watch", firstImage), { submissionID: "task", later }, controller.signal);
    await tick();
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(sample.aborted).toBe(true);
    expect(f.socket().turns).toBe(0);
  });
});

describe("terminal correction after delivery", () => {
  const click = { op: "click", index: "2" } as const;
  const view: View = {
    app: "test.window", pid: 18, window: 27, observation: "old", rect: [0, 0, 100, 100],
    elements: { "2": [1, 1, 8, 8] }, text: "Initial state",
    imageSize: [100, 100], image: "data:image/jpeg;base64,QUFB",
  };
  const submissionID = "active";
  const before = beforeInput(view, submissionID);
  const receipt = { dispatch: "sent" } as const;
  const command = confirmed(1, click, view, 2, receipt, undefined, undefined, before);
  const first: PlanRequest = {
    submissionID, instruction: "Use the active control", en: true, preferences: defaults,
    conversation: [], guideOnly: false, view, pixels: true,
  };
  const next: PlanRequest = {
    ...first, preceding: before, recentCommands: [command],
    view: { ...view, observation: "new", text: "State after dispatch",
      image: "data:image/jpeg;base64,QkJC", receipt },
  };

  it("keeps unconfirmed speech and unsettled actions out of the serial planner, including during a real request", async () => {
    const f = fixture(ws => { ws.hold = "final"; ws.command = JSON.stringify(click); });
    const task = createSerialInference({ current: () => true, primary: f.model, connect: async () => f.model, planner });
    const read = async (request: PlanRequest) => {
      const seen = [];
      for await (const item of task.plan(request, new AbortController().signal))
        if (item.plan) seen.push(...item.plan.steps.map(x => x.op));
      return seen;
    };
    const running = read(first);
    await tick();
    const ws = f.socket();
    for (const r of [{ ...first, partialSpeech: true as const, fromVoice: true },
      { ...first, previousInputPending: true as const },
      { ...first, pendingAction: { revision: 1, sequence: 1, command: commandSummary(click) } }])
      expect(await read(r)).toEqual([]);
    expect(ws.turns).toBe(1);
    expect(ws.readyState).toBe(1);
    ws.release!();
    expect(await running).toEqual(["click"]);
    task.retire();
  });

  it("starts fresh for a different window after leaving an earlier command in its original scope", async () => {
    const f = fixture(ws => { ws.command = JSON.stringify(click); });
    const task = createSerialInference({ current: () => true, primary: f.model, connect: async () => f.model, planner });
    for (const r of [first, { ...first, view: { ...view, window: 28, text: "different window", image: nextImage } }]) {
      const plans = [];
      for await (const item of task.plan(r, new AbortController().signal)) if (item.plan) plans.push(item.plan);
      expect(plans).toHaveLength(1);
    }
    expect(f.sockets).toHaveLength(2);
    expect(f.sockets[0].readyState).toBe(3);
    expect(f.socket().reports).toEqual([]);
    expect(JSON.stringify(f.socket().items)).not.toContain("Initial state");
    task.retire();
  });

  async function setup(reply: string, mode = "ok", bad = '{"op":"done"}') {
    const f = fixture(ws => { ws.command = JSON.stringify(click); });
    let count = 0;
    const plan = planner(async () => {
      if (++count > 1) {
        if (count === 3 && mode === "lost-context") {
          f.model.close();
          await f.model.prepare();
        }
        f.socket().command = count === 2 ? bad : reply;
        if (mode === "missing-end") f.socket().hold = "final";
      }
      return f.model;
    });
    const controller = new AbortController();
    const seen: string[] = [];
    const collect = async (request: PlanRequest) => {
      for await (const item of plan(request, controller.signal)) {
        if (item.cancelled) seen.push("cancel");
        for (const step of item.plan?.steps ?? []) seen.push(step.op);
      }
    };
    await collect(first);
    expect(seen).toEqual(["click"]);
    const turns = () => f.sockets.flatMap(ws => ws.items.flatMap(item =>
      item.output ?? item.content?.[0].text ?? []));
    return { f, controller, seen, turns, run: () => collect(next) };
  }

  it.each(["done", "ask"])("retains a drained thread for a missing %s answer without resending evidence", async op => {
    const t = await setup(JSON.stringify({ op, text: "Result" }), "ok", JSON.stringify({ op }));
    await t.run();
    expect(t.seen).toEqual(["click", op]);
    expect(t.turns()).toHaveLength(3);
    expect(t.f.sockets).toHaveLength(1);
    const inputs = t.turns();
    expect(inputs[1]).toContain("State after dispatch");
    expect(inputs[1]).toContain("computer.command.results");
    expect(inputs[2]).toContain("latest observation");
    expect(inputs[2]).not.toMatch(/command.results|State after dispatch|image\/jpeg|Use the active control/);
  });

  it.each([JSON.stringify(click), '{"op":"done"}', '{"op":"done","text":" "}',
    '{"op":"done","text":"ok"}\n{"op":"click","index":"2"}',
    '{"type":"computer.press","key":"enter"}'])("never dispatches a correction or accepts a malformed reply (%s)", async bad => {
    const t = await setup(bad);
    await expect(t.run()).rejects.toMatchObject({ reason: "format" });
    expect(t.seen).toEqual(["click"]);
    expect(t.turns()).toHaveLength(3);
  });

  it("does not let a missing question become a success", async () => {
    const t = await setup(answer, "ok", '{"op":"ask"}');
    await expect(t.run()).rejects.toMatchObject({ reason: "format" });
    expect(t.seen).toEqual(["click"]);
  });

  it("keeps overlong repairs outside the command decoder", async () => {
    const t = await setup('{"op":"done",' + " ".repeat(40000) + '"text":"ok"}');
    await expect(t.run()).rejects.toMatchObject({ reason: "format" });
    expect(t.seen).toEqual(["click"]);
  });

  it("honors a stop in place of the correction", async () => {
    const t = await setup('{"type":"computer.stop"}');
    await t.run();
    expect(t.seen).toEqual(["click", "cancel"]);
  });

  it("resends real evidence if the connection was retired before correction", async () => {
    const t = await setup('{"op":"ask","text":"Which control?"}', "lost-context");
    await t.run();
    expect(t.seen).toEqual(["click", "ask"]);
    expect(t.f.sockets).toHaveLength(2);
    expect(t.turns()[2]).toContain("State after dispatch");
    expect(t.turns()[2]).toContain("computer.command.results");
    expect(t.f.socket().images.some(item => item.content?.[0].image_url === nextImage)).toBe(true);
  });

  it("requires a completed turn before correcting and stops during drain", async () => {
    const t = await setup(answer, "missing-end");
    const result = t.run().then(() => "complete", () => "cancelled");
    await tick();
    expect(t.f.socket().turns).toBe(2);
    t.controller.abort();
    t.f.socket().release!();
    expect(await result).toBe("cancelled");
    expect(t.turns()).toHaveLength(2);
    expect(t.seen).toEqual(["click"]);
  });
});
