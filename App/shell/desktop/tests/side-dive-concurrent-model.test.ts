import { EventEmitter } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import type WebSocket from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { managedChat } from "../src/main/model-platform/managed-model.js";
import { employeeAccess } from "./managed-model-fixture.js";
import { createConcurrentModel, type ConcurrentInput } from "../src/main/side-dive/concurrent-model.js";

const active = () => new AbortController().signal;
const sample: ConcurrentInput = {
  instruction: "move the blue card", submissionID: "turn-a", phase: "executing", op: "click",
  before: "data:image/jpeg;base64,YQ==", image: "data:image/jpeg;base64,Yg==",
};
const point = '{"unique":true,"target":"blue card","x":250,"y":720}';
const auth = managedChat(employeeAccess());
const models = new Set<ReturnType<typeof createConcurrentModel>>();
function create(options: Partial<Parameters<typeof createConcurrentModel>[0]> = {}) {
  const instance = createConcurrentModel({
    fast: () => true, current: () => true, connect: async () => auth, ...options,
  });
  models.add(instance);
  return instance;
}
afterEach(() => {
  for (const model of models) model.close();
  models.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("SideDive independent observation reader", () => {
  it("never forwards a superseded submission's authorized pixels into its replacement", async () => {
    const release: ((r: Response) => void)[] = [];
    const send = vi.fn((_url: URL, _init: RequestInit) => new Promise<Response>(done => release.push(done)));
    vi.stubGlobal("fetch", send);
    const model = create();
    const first = model.review(sample, active());
    await tick();
    const second = model.review({ ...sample, submissionID: "turn-b", instruction: "next task" }, active());
    await tick();
    expect(await first).toBeUndefined();
    expect(send.mock.calls[0][1].signal?.aborted).toBe(true);
    expect(String(send.mock.calls[1][1].body)).not.toContain(sample.instruction);
    for (const resolve of release) resolve(Response.json({
      choices: [{ message: { content: '{"decision":"continue"}' }, finish_reason: "stop" }],
      usage: { total_tokens: 16 },
    }));
    expect(await second).toEqual({ decision: "continue", tokens: 16 });
  });

  it("uses the managed route, isolated HTTP request and the same speed setting", async () => {
    const connect = vi.fn(async () => auth);
    const send = vi.fn(async (_url: URL, _init: RequestInit) => Response.json({
      choices: [{ message: { content: '{"decision":"reobserve"}' }, finish_reason: "stop" }],
      usage: { total_tokens: 9 },
    }));
    vi.stubGlobal("fetch", send);
    const model = create({ connect });
    model.prepare(sample.submissionID);
    expect(connect).not.toHaveBeenCalled();
    expect(await model.review(sample, active())).toEqual({ decision: "reobserve", tokens: 9 });
    expect(connect.mock.calls).toEqual([[]]);
    const [url, init] = send.mock.calls[0];
    expect(url.href).toBe("https://managed.invalid/v1/a/main/e/memmy/chat/completions");
    expect(init.redirect).toBe("error");
    const body = JSON.parse(String(init.body));
    expect(body).toMatchObject({ model: "auto", enable_thinking: false });
    expect(body.messages[0].content).not.toContain(sample.instruction);
    expect(body.messages[1].content.slice(1).map((p: { image_url: { url: string } }) => p.image_url.url))
      .toEqual([sample.before, sample.image]);
  });

  it.each([
    '{"decision":"stop","op":"click"}', '{"op":"done","text":"stop"}', '{"decision":"other"}',
    '{"decision":"continue","decision":"stop"}', '{"decision":"stop"}\n{"op":"click"}',
    '{"decision":"continue"}{"decision":"stop"}', 'prefix {"decision":"continue"}',
  ])("never issues or repairs a non-verdict %s", async content => {
    const send = vi.fn(async () => Response.json({ choices: [{ message: { content } }] }));
    vi.stubGlobal("fetch", send);
    expect(await create().review(sample, active())).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("does not accept a complete JSON prefix when the managed stream was interrupted", async () => {
    const data = JSON.stringify({ choices: [{ delta: { content: '{"decision":"stop"}' } }] });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("data: " + data + "\n\n", {
      headers: { "content-type": "text/event-stream" },
    })));
    expect(await create().review(sample, active())).toBeUndefined();
  });

  it("does not borrow the main session and lets only the platform retry a rejected ticket", async () => {
    const stream = vi.fn(async function* () { yield { text: '{"decision":"stop"}' }; });
    expect(await create({ connect: async () => ({ stream }) }).review(sample, active())).toBeUndefined();
    expect(stream).not.toHaveBeenCalled();
    const connect = vi.fn(async () => auth);
    const send = vi.fn(async () => new Response("", { status: 401 }));
    vi.stubGlobal("fetch", send);
    expect(await create({ connect }).review(sample, active())).toBeUndefined();
    expect(connect.mock.calls).toEqual([[]]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("detaches a pending ticket on cancellation and never forwards stale pixels", async () => {
    let release!: (value: typeof auth) => void;
    const connect = vi.fn(() => new Promise<typeof auth>(resolve => { release = resolve; }));
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    const abort = new AbortController();
    const pending = create({ connect }).review(sample, abort.signal);
    await tick();
    abort.abort();
    expect(await pending).toBeUndefined();
    release(auth);
    await tick();
    expect(send).not.toHaveBeenCalled();
  });
});

type Fault = "model" | "ack" | "wrong-tool" | "extra" | "incomplete" | "mismatch" | "hold" | "hold-context";
class Socket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: { type: string; image?: string; audio?: string; item?: { output?: string; call_id?: string; content?: { text: string }[] } }[] = [];
  generation = 0;
  tool = "review_frame";
  location = point;
  review = '{"decision":"stop"}';
  release?: () => void;
  constructor(readonly fault?: Fault) {
    super();
    queueMicrotask(() => this.emitPacket("session.created", { session: { id: "test", model: "qwen" } }));
  }
  emitPacket(type: string, data = {}) {
    this.emit("message", Buffer.from(JSON.stringify({ ...data, type })), false);
  }
  close() { this.readyState = 3; this.emit("close"); }
  send(raw: string) {
    const item = JSON.parse(raw);
    this.sent.push(item);
    if (item.type === "session.update") {
      this.tool = item.session.tools[0].function.name;
      if (this.fault === "hold-context") {
        this.release = () => this.emitPacket("session.updated", { session: { id: "test", model: "qwen" } });
        return;
      }
      this.emitPacket("session.updated", {
        session: { id: "test", model: this.fault === "model" ? "other" : "qwen" },
      });
    }
    if (item.type === "input_audio_buffer.commit") this.emitPacket("input_audio_buffer.committed");
    if (item.type === "conversation.item.create") this.emitPacket("conversation.item.created", {
      item: { ...item.item, status: "completed",
        ...(this.fault === "ack" ? { content: [{ type: "input_text", text: "unrelated" }] } : {}) },
    });
    if (item.type !== "response.create") return;
    const n = ++this.generation, id = "response-" + n;
    const name = this.fault === "wrong-tool" ? "propose" : this.tool;
    const args = this.tool === "locate_target" ? this.location : this.review;
    const fn = { type: "function_call", name, call_id: "call-" + n, arguments: args };
    this.emitPacket("response.created", { response: { id } });
    this.emitPacket("response.function_call_arguments.done", { ...fn, response_id: id });
    const output = this.fault === "extra" ? [fn, fn] :
      this.fault === "mismatch" ? [{ ...fn, arguments: '{"decision":"continue"}' }] : [fn];
    const done = () => this.emitPacket("response.done", { response: { id, output,
      status: this.fault === "incomplete" ? "incomplete" : "completed", usage: { total_tokens: 5 },
    } });
    if (this.fault === "hold") this.release = done;
    else done();
  }
}
function realtime(fault?: Fault) {
  const sockets: Socket[] = [];
  let allowed = true;
  const connect = vi.fn(async () => auth);
  const model = create({ connect, realtime: {
    protocol: "qwen-omni-realtime", model: "qwen", current: () => allowed,
    open() {
      const socket = new Socket(fault);
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  } });
  return { model, connect, sockets, revoke() { allowed = false; } };
}

describe("SideDive Qwen concurrent observer", () => {
  it("primes only a content-free handshake without a dummy inference", async () => {
    const { model, sockets } = realtime();
    model.prime("");
    model.prime(" ");
    expect(sockets).toHaveLength(0);
    model.prepare(sample.submissionID);
    await tick();
    const socket = sockets[0];
    expect(socket.generation).toBe(0);
    model.prime(sample.submissionID);
    model.prime(sample.submissionID);
    await tick();
    expect(socket.sent.map(e => e.type)).toEqual(["session.update"]);
    expect(JSON.stringify(socket.sent)).not.toContain(sample.submissionID);
    expect(JSON.stringify(socket.sent)).not.toContain(sample.instruction);
    expect(socket.generation).toBe(0);
    model.prime(sample.submissionID);
    expect(await model.review(sample, active())).toEqual({ decision: "stop", tokens: 5 });
    model.prime(sample.submissionID);
    expect(await model.review(sample, active())).toEqual({ decision: "stop", tokens: 5 });
    expect(sockets).toHaveLength(1);
    expect(socket.generation).toBe(2);
    expect(socket.sent.flatMap(e => e.item ? [e.item.call_id] : [])).toEqual([undefined, "call-1"]);
  });

  it("shares in-flight context across cold start and a replaced first frame", async () => {
    const { model, sockets } = realtime("hold-context");
    model.prime(sample.submissionID);
    const abort = new AbortController();
    const stale = model.review({ ...sample, instruction: "old task words" }, abort.signal);
    await tick();
    const socket = sockets[0];
    expect(socket.release).toBeDefined();
    abort.abort();
    expect(await stale).toBeUndefined();
    model.prime(sample.submissionID);
    const latest = model.review(sample, active());
    await tick();
    expect(socket.generation).toBe(0);
    expect(socket.sent.some(e => e.item || e.image)).toBe(false);
    socket.release!();
    expect(await latest).toEqual({ decision: "stop", tokens: 5 });
    expect(JSON.stringify(socket.sent)).not.toContain("old task words");
    expect(socket.sent.filter(e => e.image).map(e => e.image)).toEqual(["Yg=="]);
    expect(socket.generation).toBe(1);
    expect(sockets).toHaveLength(1);
  });

  it.each(["switch", "close", "revoke"] as const)("retires the empty context on %s before sharing a frame", async cause => {
    const { model, sockets, revoke } = realtime("hold-context");
    model.prime(sample.submissionID);
    const pending = model.review(sample, active());
    await tick();
    if (cause === "switch") model.prepare("replacement");
    if (cause === "close") model.close();
    if (cause === "revoke") revoke();
    sockets[0].release!();
    expect(await pending).toBeUndefined();
    expect(sockets[0].readyState).toBe(3);
    expect(sockets[0].sent.some(e => e.item || e.image)).toBe(false);
    if (cause === "switch") expect(sockets[1].generation).toBe(0);
  });

  it("does not compete with an active verdict or start non-realtime inference", async () => {
    const { model, sockets } = realtime("hold");
    const pending = model.review(sample, active());
    await tick();
    model.prime(sample.submissionID);
    sockets[0].release!();
    expect(await pending).toEqual({ decision: "stop", tokens: 5 });
    expect(sockets[0].generation).toBe(1);
    const connect = vi.fn(async () => auth);
    create({ connect }).prime(sample.submissionID);
    expect(connect).not.toHaveBeenCalled();
  });

  it("prepares only an empty socket, then reuses the same review call chain until the submission changes", async () => {
    const { model, connect, sockets } = realtime();
    model.prepare("");
    expect(sockets).toHaveLength(0);
    model.prepare(sample.submissionID);
    await tick();
    const { sent } = sockets[0];
    expect(sent.map(e => e.type)).toEqual(["session.update"]);
    expect(JSON.stringify(sent)).not.toContain(sample.instruction);
    expect(await model.review(sample, active())).toEqual({ decision: "stop", tokens: 5 });
    expect(await model.review({ ...sample, phase: "thinking" }, active())).toEqual({ decision: "stop", tokens: 5 });
    expect(sockets).toHaveLength(1);
    expect(sent.filter(e => e.image).map(e => e.image)).toEqual(["Yg==", "Yg=="]);
    const calls = sent.flatMap(e => e.item ? [e.item] : []);
    expect(calls.map(e => e.call_id)).toEqual([undefined, "call-1"]);
    expect(JSON.parse(calls[1].output!)).toMatchObject({ instruction: sample.instruction, phase: "thinking", frames: 1 });
    expect(sockets[0].generation).toBe(2);
    model.prepare("turn-b");
    expect(sockets[0].readyState).toBe(3);
    expect(sockets).toHaveLength(2);
    expect(connect).not.toHaveBeenCalled();
  });

  it("retains only an empty handshake when cancelled before startup", async () => {
    const { model, sockets } = realtime();
    const abort = new AbortController();
    const pending = model.review(sample, abort.signal);
    abort.abort();
    expect(await pending).toBeUndefined();
    expect(sockets[0].sent.map(item => item.type)).toEqual(["session.update"]);
    expect(await model.review(sample, active())).toEqual({ decision: "stop", tokens: 5 });
    expect(sockets).toHaveLength(1);
  });

  it.each(["model", "ack", "wrong-tool", "extra", "incomplete", "mismatch"] as const)(
    "drops invalid or unpaired Qwen output without retry on %s", async fault => {
      const { model, sockets } = realtime(fault);
      expect(await model.review(sample, active())).toBeUndefined();
      expect(sockets).toHaveLength(1);
      expect(sockets[0].readyState).toBe(3);
      if (fault === "model") expect(sockets[0].sent.some(e => e.image)).toBe(false);
      if (fault === "ack") expect(sockets[0].generation).toBe(0);
    },
  );

  it.each(["abort", "close", "revoke"] as const)("retires a delayed verdict on %s", async cause => {
    const { model, sockets, revoke } = realtime("hold");
    const abort = new AbortController();
    const pending = model.review(sample, abort.signal);
    await tick();
    expect(sockets[0].release).toBeDefined();
    if (cause === "abort") abort.abort();
    if (cause === "close") model.close();
    if (cause === "revoke") revoke();
    sockets[0].release!();
    expect(await pending).toBeUndefined();
    expect(sockets[0].readyState).toBe(3);
  });

  it("drops idle readers and never prepares with a revoked authorization", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { model, sockets, revoke } = realtime();
    model.prepare("turn-a");
    await Promise.resolve();
    vi.advanceTimersByTime(15_001);
    expect(sockets[0].readyState).toBe(3);
    revoke();
    model.prepare("turn-b");
    expect(sockets).toHaveLength(1);
  });
});

describe("SideDive in-flight proposal", () => {
  const executing: ConcurrentInput = { ...sample, allowNext: true, completed: ["click", "scroll"] };
  const click = { op: "click", x: 0, y: 1000 };
  const propose = (next: unknown) => JSON.stringify({ decision: "continue", next });
  const managed = (content: string) => {
    const send = vi.fn(async (_url: URL, _init: RequestInit) =>
      Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] }));
    vi.stubGlobal("fetch", send);
    return send;
  };

  it.each([
    click, { op: "click", x: 625.25, y: 45 }, { op: "done", text: 'Code "Y": 321' },
    ...["up", "down", "left", "right"].map(direction => ({ op: "scroll", direction })),
  ])("receives one strict managed candidate together with the verdict %j", async next => {
    const send = managed(propose(next));
    const verdict = await create().review(executing, active());
    expect(verdict).toEqual({ decision: "continue", next });
    expect(send).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(send.mock.calls[0][1].body));
    expect(JSON.parse(body.messages[1].content[0].text))
      .toMatchObject({ phase: "executing", allowNext: true, completed: ["click", "scroll"] });
    expect(body.messages[0].content).not.toContain(sample.instruction);
  });

  it("accepts the old one-field response even if planning was requested", async () => {
    managed('{"decision":"continue"}');
    expect(await create().review(executing, active())).toEqual({ decision: "continue" });
  });

  it.each(["stop", "reobserve"])("never lets a candidate override %s", async decision => {
    managed(JSON.stringify({ decision, next: { op: "type", text: "not allowed" } }));
    expect(await create().review(executing, active())).toEqual({ decision });
  });

  it.each([sample, { ...executing, allowNext: false }, { ...executing, phase: "thinking" as const }])(
    "keeps the existing observation-only contract outside an opted-in ticket", async input => {
      const send = managed(propose(click));
      expect(await create().review(input, active())).toEqual({ decision: "continue" });
      const body = JSON.parse(String(send.mock.calls[0][1].body));
      expect(JSON.parse(body.messages[1].content[0].text)).not.toHaveProperty("allowNext");
      expect(JSON.parse(body.messages[1].content[0].text)).not.toHaveProperty("completed");
      expect(body.messages[0].content).not.toContain("allowNext");
    },
  );

  it("omits empty dispatch history", async () => {
    const send = managed('{"decision":"continue"}');
    await create().review({ ...executing, completed: [] }, active());
    const body = JSON.parse(String(send.mock.calls[0][1].body));
    expect(JSON.parse(body.messages[1].content[0].text)).not.toHaveProperty("completed");
  });

  it.each([
    propose({ ...click, x: -1 }), propose({ ...click, y: 1001 }), propose({ ...click, x: "123" }),
    propose({ ...click, count: 2 }), propose({ ...click, index: "4" }), propose({ op: "click", index: 2 }),
    propose({ op: "scroll", direction: "pixels" }), propose({ op: "scroll", direction: "up", pages: 2 }),
    propose({ op: "done", text: " " }), propose({ op: "done", text: "a".repeat(161) }),
    propose({ op: "done", text: "computer.click" }), propose({ op: "done", text: 'one\n{"op":"click"}' }),
    propose({ op: "key", key: "return" }), propose([click]), propose(JSON.stringify(click)),
    '{"decision":"continue","next":{"op":"click","x":1,"x":2,"y":3}}',
    '{"decision":"continue","next":{"op":"click","x":1,"\\u0078":2,"y":3}}',
    '{"decision":"continue","next":{},"next":{"op":"scroll","direction":"up"}}',
    '{"decision":"continue","allowNext":true,"next":{"op":"click","x":1,"y":3}}',
    propose(click) + '\n{"op":"click","x":1,"y":3}',
  ])("drops invalid, ambiguous or unauthorized proposals without another call %s", async content => {
    const send = managed(content);
    expect(await create().review(executing, active())).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("drains the managed SSE turn before exposing a candidate and its usage", async () => {
    const next = { op: "scroll", direction: "left" };
    const text = propose(next);
    const chunks = [text.slice(0, -2), text.slice(-2)].map(content => ({
      id: "turn-id", choices: [{ delta: { content } }],
    }));
    const frames = [...chunks, { choices: [{ delta: {}, finish_reason: "stop" }], usage: { total_tokens: 19 } }];
    const send = vi.fn(async (_url: URL, _init: RequestInit) => new Response(
      frames.map(item => "data: " + JSON.stringify(item) + "\n\n").join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    ));
    vi.stubGlobal("fetch", send);
    const completed = ["click"] as Array<ConcurrentInput["op"]>;
    const pending = create().review({ ...executing, completed }, active());
    completed.push("scroll");
    expect(await pending).toEqual({ decision: "continue", next, tokens: 19 });
    expect(send).toHaveBeenCalledTimes(1);
    const context = JSON.parse(String(send.mock.calls[0][1].body)).messages[1];
    expect(JSON.parse(context.content[0].text)).toMatchObject({ completed: ["click"] });
  });

  it("reuses the verified Qwen socket and reevaluates eligibility on each image", async () => {
    const { model, sockets } = realtime();
    const pending = model.review(executing, active());
    const socket = sockets[0];
    socket.review = propose(click);
    expect(await pending).toEqual({ decision: "continue", next: click, tokens: 5 });
    expect(await model.review(sample, active())).toEqual({ decision: "continue", tokens: 5 });
    expect(await model.review({ ...executing, phase: "thinking" }, active()))
      .toEqual({ decision: "continue", tokens: 5 });
    const calls = socket.sent.flatMap(e => e.item ? [JSON.parse(e.item.output ?? e.item.content![0].text)] : []);
    expect(calls.map(e => e.allowNext)).toEqual([true, undefined, undefined]);
    expect(calls.map(e => e.completed)).toEqual([["click", "scroll"], undefined, undefined]);
    expect(socket.sent.filter(e => e.image).map(e => e.image)).toEqual(["Yg==", "Yg==", "Yg=="]);
    expect(socket.generation).toBe(3);
    expect(sockets).toHaveLength(1);
    expect(socket.sent[0]).toMatchObject({
      session: { tools: [{ function: { name: "review_frame",
        parameters: { required: ["decision"], properties: { next: { type: "object" } } },
      } }] },
    });
  });

  it("discards a late Qwen candidate after the ticket was withdrawn", async () => {
    const { model, sockets } = realtime("hold");
    const abort = new AbortController();
    const pending = model.review(executing, abort.signal);
    sockets[0].review = propose(click);
    await tick();
    abort.abort();
    sockets[0].release!();
    expect(await pending).toBeUndefined();
  });

  it("does not expose a candidate from a provisional voice location", async () => {
    const { model, sockets } = realtime();
    const pending = model.locate(executing, active());
    sockets[0].location = JSON.stringify({ ...JSON.parse(point), next: click });
    expect(await pending).toBeUndefined();
  });
});

describe("SideDive read-only speech targeting", () => {
  it("binds a partial utterance to one image and returns only the point", async () => {
    const { model, sockets, connect } = realtime();
    expect(await model.locate(sample, active())).toEqual({ x: 250, y: 720, tokens: 5 });
    const { sent } = sockets[0];
    expect(sockets[0].tool).toBe("locate_target");
    expect(sent.flatMap(item => item.image ? [item.image] : [])).toEqual(["Yg=="]);
    expect(JSON.parse(sent.find(item => item.item)!.item!.content![0].text))
      .toEqual({ instruction: sample.instruction, frames: 1 });
    expect(JSON.stringify(sent[0])).not.toContain(sample.instruction);
    expect(JSON.stringify(sent[0])).not.toContain("propose");
    expect(connect).not.toHaveBeenCalled();
    expect(await model.review(sample, active())).toEqual({ decision: "stop", tokens: 5 });
    expect(sockets).toHaveLength(2);
    expect(sockets[0].readyState).toBe(3);
    expect(sockets[1].tool).toBe("review_frame");
  });

  it.each([
    '{"unique":false}', '{"unique":false,"target":"blue card","x":100,"y":50}',
    '{"unique":true,"target":"red card","x":200,"y":30}', '{"x":100,"y":50}',
    '{"unique":true,"target":"blue card","x":1001,"y":0}',
    '{"unique":true,"target":"blue card","x":1,"y":-1}',
    '{"unique":true,"target":"blue card","x":"1","y":0}',
    '{"unique":true,"target":"blue card","x":1,"y":0,"op":"click"}',
    '{"unique":true,"target":"blue card","x":1,"y":0,"text":"done"}',
    '{"unique":false,"unique":true,"target":"blue card","x":1,"y":0}',
    '{"unique":true,"target":"blue card","x":1,"y":0}{"op":"click"}',
  ])("suppresses missing, unbound or unsafe locations %s", async invalid => {
    const { model, sockets } = realtime();
    const pending = model.locate(sample, active());
    sockets[0].location = invalid;
    expect(await pending).toBeUndefined();
    expect(sockets[0].generation).toBe(1);
  });

  it("keeps the original review live if a provisional locator competes", async () => {
    const { model, sockets } = realtime("hold");
    const pending = model.review(sample, active());
    await tick();
    expect(await model.locate({ ...sample, submissionID: "partial" }, active())).toBeUndefined();
    expect(sockets).toHaveLength(1);
    expect(sockets[0].readyState).toBe(1);
    sockets[0].release!();
    expect(await pending).toEqual({ decision: "stop", tokens: 5 });
  });

  it("withdraws an in-flight point on changed speech and ignores the late coordinates", async () => {
    const { model, sockets } = realtime("hold");
    const control = new AbortController();
    const pending = model.locate(sample, control.signal);
    await tick();
    control.abort();
    sockets[0].release!();
    expect(await pending).toBeUndefined();
    expect(sockets[0].readyState).toBe(3);
    expect(sockets[0].sent.some(e => e.type === "response.cancel")).toBe(true);
  });

  it("does not send partial speech when cancelled, empty, invalid or revoked", async () => {
    const { model, sockets, revoke } = realtime();
    expect(await model.locate(sample, AbortSignal.abort())).toBeUndefined();
    expect(await model.locate({ ...sample, instruction: " " }, active())).toBeUndefined();
    expect(await model.locate({ ...sample, image: "https://example.invalid/" }, active())).toBeUndefined();
    revoke();
    expect(await model.locate(sample, active())).toBeUndefined();
    expect(sockets).toHaveLength(0);
  });
});
