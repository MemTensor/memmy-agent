import { employeeChat } from "./managed-model-fixture.js";
import { describe, expect, it, vi } from "vitest";
import { defaults } from "../src/main/side-dive/contract.js";
import { ModelError, type Planner, type Request, type StreamItem } from "../src/main/side-dive/model.js";
import { commandFixture as planner } from "./side-dive-command-fixture.js";
import { receivedPlans } from "../src/main/side-dive/received-plans.js";
import { chunks } from "../src/main/model-platform/chat-stream.js";

const request: Request = {
  instruction: "Update the test page",
  preferences: defaults,
  submissionID: "one",
  captureTime: 9,
  guideOnly: false,
  en: true,
  conversation: [],
};
function gate() {
  let open!: () => void;
  const event = new Promise<void>((resolve) => { open = resolve; });
  return { event, open };
}
const click = (id: string): StreamItem => ({
  commandID: id,
  plan: { steps: [{ op: "click", index: "1" }] },
});
const batch = (seq: number, ...updates: unknown[]) => ({ type: "computer.commands", batch_seq: seq, updates });
const ready = (command: unknown, id: string) => ({
  op: "ready", command_id: id, input_video_capture_ntp_ms: 9, command,
});
const pause = { type: "computer.sleep", ms: 1000 };
const review = { type: "computer.confirm", action: "Review", ms: 1500, at:[42, 30] };
const key = { type: "computer.press", key: "a" };

function fixture() {
  const stopped = gate();
  let sink!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) { sink = c; },
    cancel() { stopped.open(); },
  });
  const response = new Response(body, { headers: { "content-type": "text/event-stream" } });
  const send = vi.fn(async () => response);
  const plan = planner(employeeChat(send));
  const put = (s: string) => sink.enqueue(new TextEncoder().encode(s));
  const emit = (data: unknown, split = false) => {
    const text = typeof data === "string" ? data : JSON.stringify(data);
    const wire = "data: " + JSON.stringify({ id: "reply1", choices: [{ delta: { content: text } }] }) + "\n\n";
    if (!split) put(wire);
    else for (const byte of new TextEncoder().encode(wire)) sink.enqueue(Uint8Array.of(byte));
  };
  return { plan, body, send, response, emit, stopped: stopped.event, end: () => put("data: [DONE]\n\n") };
}

describe("bounded intake independent of desktop execution", () => {
  it("only arms the receipt observer on an empty queue, including a synchronous invalidation", async () => {
    const controller = new AbortController(), buffered = gate(), late = gate();
    const first = click("first"), second = click("second");
    const queue = receivedPlans(async function* () {
      yield first;
      yield second;
      buffered.open();
      await late.event;
      yield click("retired");
    }, request, controller.signal, vi.fn());
    expect((await queue.next()).value).toBe(first);
    await buffered.event;
    const release = vi.fn(), change = new Error("new observation");
    queue.onWait = vi.fn(() => { controller.abort(change); return release; });
    expect((await queue.next()).value).toBe(second);
    expect(queue.onWait).not.toHaveBeenCalled();
    await expect(queue.next()).rejects.toBe(change);
    expect(queue.onWait).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    late.open();
    expect((await queue.next()).done).toBe(true);
  });

  it("retracts only an unconsumed ID when the producer outruns a blocked receiver", async () => {
    const f = fixture(), drained = gate(), interrupt = vi.fn();
    const source: Planner = async function* (...args) {
      yield* f.plan(...args);
      drained.open();
    };
    const queue = receivedPlans(source, request, new AbortController().signal, interrupt);
    const text = { type: "computer.text", text: "test" };
    f.emit(batch(1, ready(text, "sent")));
    expect((await queue.next()).value).toMatchObject({ commandID: "sent" });
    f.emit(batch(2, ready(text, "withdrawn"), ready(text, "kept")));
    f.emit(batch(3, { op: "cancelled", command_id: "withdrawn" }, { op: "cancelled", command_id: "sent" }));
    f.emit(batch(4, ready(text, "withdrawn"), ready(text, "next")));
    f.end();
    await drained.event;
    const ids = [];
    for await (const item of queue) ids.push(item.commandID);
    expect(ids).toEqual(["kept", "next"]);
    expect(interrupt).not.toHaveBeenCalled();
  });
  it("ignores a late withdrawal from a released reader", async () => {
    const blocked = gate(), release = gate(), done = gate();
    const source: Planner = async function* (_request, _signal, withdraw) {
      yield click("old");
      blocked.open();
      await release.event;
      withdraw?.(new Set(["new"]));
      done.open();
    };
    const retire = vi.fn();
    const queue = receivedPlans(source, request, new AbortController().signal, vi.fn(), retire);
    await queue.next();
    await blocked.event;
    await queue.return(undefined);
    release.open();
    await done.event;
    expect(retire).not.toHaveBeenCalled();
  });
  it("drains a verified stream while the consumer is busy and keeps command and receipt metadata in order", async () => {
    const controller = new AbortController(), resume = gate(), drained = gate();
    const first = click("same-control-1");
    const second = { ...click("same-control-2"), groupIDs: ["start", "same-control-2"] };
    const source: Planner = async function* () {
      yield first;
      await resume.event;
      yield second;
      yield { tokens: 17 };
      drained.open();
    };
    const queue = receivedPlans(source, request, controller.signal, vi.fn());
    expect((await queue.next()).value).toBe(first);
    resume.open();
    await drained.event;
    expect((await queue.next()).value).toBe(second);
    expect((await queue.next()).value).toEqual({ tokens: 17 });
    expect((await queue.next()).done).toBe(true);
    expect(controller.signal.aborted).toBe(false);
  });

  it("closes an abandoned read without aborting the owning submission or blocking on a late reply", async () => {
    const controller = new AbortController(), waiting = gate(), release = gate(), stopped = gate();
    const interrupt = vi.fn();
    let child: AbortSignal | undefined;
    const source: Planner = async function* (_, signal) {
      child = signal;
      try {
        yield click("first");
        waiting.open();
        await release.event;
        yield { cancelled: true };
      } finally { stopped.open(); }
    };
    const queue = receivedPlans(source, request, controller.signal, interrupt);
    await queue.next();
    await waiting.event;
    await queue.return(undefined);
    expect(child?.aborted).toBe(true);
    expect(controller.signal.aborted).toBe(false);
    release.open();
    await stopped.event;
    expect(interrupt).not.toHaveBeenCalled();
  });

  it("cancels a stalled SSE reader and releases its lock without waiting for another network byte", async () => {
    const f = fixture(), controller = new AbortController();
    const reading = chunks(f.response, controller.signal).next();
    expect(f.body.locked).toBe(true);
    controller.abort();
    await expect(reading).rejects.toMatchObject({name:"AbortError"});
    await f.stopped;
    expect(f.body.locked).toBe(false);
  });

  it("drops a backlog on a new observation even if the prior producer has finished", async () => {
    const controller = new AbortController(), drained = gate();
    const source: Planner = async function* () {
      yield click("first");
      yield click("old");
      drained.open();
    };
    const queue = receivedPlans(source, request, controller.signal, vi.fn());
    await queue.next();
    await drained.event;
    const changed = new Error("expired frame");
    controller.abort(changed);
    await expect(queue.next()).rejects.toBe(changed);
  });

  it("fails closed when the oldest-first buffer would overflow", async () => {
    const resume = gate(), released = gate();
    const source: Planner = async function* () {
      yield click("one");
      await resume.event;
      try {
        for (let i = 0; i < 1025; i++) yield click("queued-" + i);
      } finally { released.open(); }
    };
    const queue = receivedPlans(source, request, new AbortController().signal, vi.fn());
    await queue.next();
    resume.open();
    await released.event;
    await expect(queue.next()).rejects.toMatchObject({reason:"format"});
  });

  it("keeps the first delivered action and drops a queued tail on a decoder failure", async () => {
    const resume = gate(), invalid = gate();
    const source: Planner = async function* () {
      yield click("sent");
      await resume.event;
      yield click("not yet dispatched");
      invalid.open();
      throw new ModelError("format");
    };
    const queue = receivedPlans(source, request, new AbortController().signal, vi.fn());
    expect((await queue.next()).value).toMatchObject({commandID:"sent"});
    resume.open();
    await invalid.event;
    await Promise.resolve();
    await expect(queue.next()).rejects.toMatchObject({reason:"format"});
  });

  it.each(["computer.stop", "computer.hangup", "computer.confirm.cancel"])(
    "preempts a pending review on %s before the sender closes the stream", async (type) => {
      const f = fixture(), owner = new AbortController(), control = gate();
      const interrupt = vi.fn((_reason: "stop" | "review") => { owner.abort(); control.open(); });
      const queue = receivedPlans(f.plan, request, owner.signal, interrupt);
      const first = queue.next();
      f.emit(batch(1, ready(review, "review")));
      expect((await first).value).toMatchObject({commandID:"review"});
      f.emit(batch(2, ready(key, "too-early")));
      f.emit(batch(3, ready({ type }, "cancel")));
      await control.event;
      expect(interrupt).toHaveBeenCalledTimes(1);
      expect(interrupt.mock.calls[0]?.[0]).toBe(type === "computer.confirm.cancel" ? "review" : "stop");
      await f.stopped;
      await expect(queue.next()).rejects.toMatchObject({name:"AbortError"});
      expect(f.send).toHaveBeenCalledOnce();
    },
  );

  it("still reads a stop after a key without authorizing another key from the old observation", async () => {
    const f = fixture(), owner = new AbortController();
    const interrupt = vi.fn(() => owner.abort());
    const queue = receivedPlans(f.plan, request, owner.signal, interrupt);
    f.emit(key);
    expect((await queue.next()).value).toMatchObject({ plan: { steps: [{ op: "key" }] } });
    f.emit(key);
    f.emit({type:"computer.stop"});
    await f.stopped;
    expect(interrupt).toHaveBeenCalledTimes(1);
    await expect(queue.next()).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects invalid UTF-8 inside an otherwise complete text command", async () => {
    const encoder = new TextEncoder();
    const command = JSON.stringify({type:"computer.text",text:"X"});
    const wire = encoder.encode("data: "+JSON.stringify({choices:[{delta:{content:command}}]})+"\n\n");
    wire[wire.lastIndexOf(88)] = 255;
    const r = new Response(wire,{headers:{"content-type":"text/event-stream"}});
    await expect(chunks(r,new AbortController().signal).next()).rejects.toThrow();
  });

  it("only yields a complete ready update across JSON, UTF-8 and physical packet boundaries", async () => {
    const f = fixture();
    const queue = receivedPlans(f.plan, request, new AbortController().signal, vi.fn());
    f.emit(batch(1,{op:"begin",command_id:"a",command_type:"computer.text"}), true);
    f.emit(batch(2,{op:"delta",command_id:"a",field:"text",append:"门"}), true);
    const record=JSON.stringify(batch(3, ready({type:"computer.text",text:"门牌"},"a")));
    f.emit(record.slice(0,-3));
    f.emit(record.slice(-3), true);
    f.end();
    const packets=[];
    for await (const packet of queue) packets.push(packet);
    expect(packets).toEqual([{commandID:"a",plan:{steps:[{op:"type",text:"门牌"}]}}]);
  });

  it.each(["missing-ready","out-of-order","changed-ntp","broken-json"])(
    "withholds %s and does not regenerate the submitted stream", async (mode) => {
      const f=fixture(), interrupt=vi.fn();
      const queue=receivedPlans(f.plan, request, new AbortController().signal, interrupt);
      f.emit(batch(1,{op:"begin",command_id:"a",command_type:"computer.text"}));
      const command=ready({type:"computer.text",text:"门牌"},"a");
      if(mode==="out-of-order")f.emit(batch(3,command));
      if(mode==="changed-ntp")f.emit(batch(2,{...command,input_video_capture_ntp_ms:10}));
      if(mode==="broken-json")f.emit('{"type":"computer.commands"');
      f.end();
      await expect(queue.next()).rejects.toMatchObject({reason:"format"});
      expect(f.send).toHaveBeenCalledTimes(1);
      expect(interrupt).not.toHaveBeenCalled();
    },
  );
});
