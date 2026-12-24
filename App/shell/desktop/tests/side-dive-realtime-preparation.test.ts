import { EventEmitter } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import type WebSocket from "ws";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  ManualRealtimeToolModel, RealtimeToolModel, type RealtimeOptions,
} from "../src/main/side-dive/realtime.js";
import type { LocalModel } from "../src/main/side-dive/model.js";

const commands = '{"op":"done","text":"ok"}';
const messages = [
  { role: "system", content: "commands" },
  { role: "user", content: [{ type: "text", text: "confirmed request" }] },
];
const initial = ["session.update"];
type Sent = { type: string; audio?: string; item?: { type: string; content: { text: string }[] } };

// Leave each model response pending until the test explicitly releases it.
// No conversation item or generation belongs to an unused handshake.
class Socket extends EventEmitter {
  readonly sent: Sent[] = [];
  readonly session = { model: "test-realtime", id: "session" };
  readyState = 1;
  bufferedAmount = 0;
  get types() { return this.sent.map(item => item.type); }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close");
  }
  packet(type: string, fields = {}) {
    this.emit("message", Buffer.from(JSON.stringify({ type, ...fields })), false);
  }
  async start(hold = false) {
    this.hold = hold;
    this.packet("session.created", { session: this.session });
    await tick();
  }
  private hold = false;
  confirm() { this.packet("session.updated", { session: this.session }); }
  send(raw: string) {
    const sent: Sent = JSON.parse(raw);
    this.sent.push(sent);
    if (sent.type === "session.update" && !this.hold) this.confirm();
    if (sent.type === "input_audio_buffer.commit") this.packet("input_audio_buffer.committed");
    if (sent.type === "conversation.item.create") this.packet("conversation.item.created", {
      item: { ...sent.item, status: "completed" },
    });
  }
  answer(name: "propose") {
    expect(this.types.at(-1)).toBe(this.readyState === 3 ? "response.cancel" : "response.create");
    const id = "response-" + name;
    const call = { name, call_id: "call-" + name, arguments: JSON.stringify({ commands }) };
    this.packet("response.created", { response: { id } });
    this.packet("response.function_call_arguments.done", { response_id: id, ...call });
    this.packet("response.done", { response: { id, status: "completed", output: [{ type: "function_call", ...call }] } });
  }
}

function pair() {
  const sockets: Socket[] = [];
  let sourceCurrent = true, recipientCurrent = true;
  const options: RealtimeOptions = {
    protocol: "qwen-omni-realtime", model: "test-realtime", current: () => sourceCurrent, voiceAllowed: () => true, commitOnTranscript: true,
    open() {
      const socket = new Socket();
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  };
  const source = new ManualRealtimeToolModel(options);
  const primary = new RealtimeToolModel({ ...options, current: () => recipientCurrent });
  const other = (change: Partial<RealtimeOptions> = {}) => {
    const model = new RealtimeToolModel({ ...options, ...change });
    onTestFinished(() => model.close());
    return model;
  };
  onTestFinished(() => { source.close(); primary.close(); });
  async function prepare() {
    const ready = source.prepare();
    const wire = sockets[0];
    await wire.start();
    await ready;
    return wire;
  }
  function revoke(side: "source" | "recipient") {
    if (side === "source") sourceCurrent = false;
    else recipientCurrent = false;
  }
  return { source, primary, sockets, options, other, prepare, revoke };
}

async function run(model: LocalModel, signal = new AbortController().signal, identified = true) {
  const output = [];
  for await (const packet of model.stream(messages, false, signal, identified ? { submissionID: "one" } : undefined))
    output.push(packet.text.trim());
  return output;
}

describe("SideDive realtime preparation ownership", () => {
  it.each(["handshake", "updating", "ready"])("moves an unused preparation once at %s", async stage => {
    const { source, primary, other, sockets } = pair();
    const ready = source.prepare();
    const wire = sockets[0];
    if (stage !== "handshake") await wire.start(stage === "updating");
    if (stage === "ready") await ready;
    expect(primary.adoptPreparation(source)).toBe(true);
    expect(other().adoptPreparation(source)).toBe(false);
    source.close();
    expect(wire.readyState).toBe(1);
    const reply = run(primary);
    if (stage === "handshake") await wire.start();
    if (stage === "updating") { expect(wire.types).toEqual(initial); wire.confirm(); }
    await ready;
    await tick();
    expect(sockets).toHaveLength(1);
    expect(wire.types).toEqual([...initial, "conversation.item.create", "response.create"]);
    expect(wire.sent.some(e => e.audio)).toBe(false);
    expect(wire.sent[1].item?.type).toBe("message");
    expect(JSON.parse(wire.sent[1].item!.content[0].text).context).toEqual(["confirmed request"]);
    wire.answer("propose");
    expect(await reply).toEqual([commands]);
    primary.close();
    expect(wire.readyState).toBe(3);
  });

  it("permits only a clean manual warm-up and rejects unprepared, closed or non-manual sources", async () => {
    const { primary, source, sockets, other } = pair();
    expect(primary.adoptPreparation(other())).toBe(false);
    expect(primary.adoptPreparation(source)).toBe(false);
    const warm = source.warm();
    await sockets[0].start();
    await warm;
    expect(sockets[0].types).toEqual(initial);
    expect(primary.adoptPreparation(source)).toBe(true);
    primary.close();
    expect(other().adoptPreparation(source)).toBe(false);
  });

  it("requires the same connection factory, model and live authorization without consuming the source", async () => {
    const { primary, source, other, options, prepare, revoke } = pair();
    const wire = await prepare();
    expect(other({ open: () => options.open() }).adoptPreparation(source)).toBe(false);
    expect(other({ model: "other" }).adoptPreparation(source)).toBe(false);
    expect(other({ protocol: "openai-realtime" }).adoptPreparation(source)).toBe(false);
    revoke("recipient");
    expect(primary.adoptPreparation(source)).toBe(false);
    expect(wire.types).toEqual(initial);
    expect(other().adoptPreparation(source)).toBe(true);
  });

  it.each(["empty", "sealed", "discarded"])("refuses a source with a %s microphone handle", async stage => {
    const { source, primary, prepare } = pair();
    await prepare();
    const input = source.speech();
    if (stage !== "empty") {
      input.push(Buffer.alloc(640, 3));
      expect(input.seal()).toBeTruthy();
    }
    if (stage === "discarded") input.discard();
    expect(primary.adoptPreparation(source)).toBe(false);
  });

  it.each([true, false])("refuses an active or used stream even when submissionID is absent (identified=%s)", async identified => {
    const { source, primary, prepare } = pair();
    const wire = await prepare();
    const reply = run(source, undefined, identified);
    expect(primary.adoptPreparation(source)).toBe(false);
    await tick();
    expect(wire.types).toContain("conversation.item.create");
    expect(primary.adoptPreparation(source)).toBe(false);
    wire.answer("propose");
    expect(await reply).toEqual([commands]);
    expect(primary.adoptPreparation(source)).toBe(false);
  });

  it.each(["preparation", "speech"])("does not replace a primary with its own %s", async kind => {
    const { source, primary, prepare, sockets } = pair();
    const unused = await prepare();
    const input = kind === "speech" ? primary.speech() : undefined;
    const ready = input ? undefined : primary.prepare();
    const occupied = sockets[1];
    expect(primary.adoptPreparation(source)).toBe(false);
    await occupied.start();
    await ready;
    expect(primary.adoptPreparation(source)).toBe(false);
    expect(occupied.readyState).toBe(1);
    expect(unused.types).toEqual(initial);
    input?.discard();
  });

  it("never displaces an active or settled primary tool call", async () => {
    const { source, primary, prepare, sockets } = pair();
    const unused = await prepare();
    const reply = run(primary);
    const occupied = sockets[1];
    await occupied.start();
    await tick();
    expect(primary.adoptPreparation(source)).toBe(false);
    occupied.answer("propose");
    expect(await reply).toEqual([commands]);
    expect(primary.adoptPreparation(source)).toBe(false);
    expect(primary.canUpdate("one")).toBe(true);
    expect(unused.types).toEqual(initial);
  });

  it("refuses a source whose own stream is waiting for readiness, even after cancellation", async () => {
    const { source, primary, sockets } = pair();
    const ready = source.prepare();
    const controller = new AbortController();
    const results = Promise.allSettled([ready, run(source, controller.signal)]);
    expect(primary.adoptPreparation(source)).toBe(false);
    controller.abort();
    expect((await results).map(r => r.status)).toEqual(["rejected", "rejected"]);
    expect(primary.adoptPreparation(source)).toBe(false);
    expect(sockets[0].readyState).toBe(3);
    expect(sockets[0].types).toEqual([]);
  });

  it("aborts an adopted in-flight preparation and ignores a late session acknowledgement", async () => {
    const { source, primary, sockets } = pair();
    const ready = source.prepare();
    const wire = sockets[0];
    await wire.start(true);
    expect(primary.adoptPreparation(source)).toBe(true);
    const controller = new AbortController();
    const reply = run(primary, controller.signal);
    controller.abort();
    const results = await Promise.allSettled([ready, reply]);
    expect(results.map(r => r.status)).toEqual(["rejected", "rejected"]);
    expect(wire.readyState).toBe(3);
    wire.confirm();
    await tick();
    expect(wire.types).toEqual(initial);
    expect(sockets).toHaveLength(1);
  });

  it.each(["source", "recipient"] as const)("rechecks the %s grant before reporting user data on a late session acknowledgement", async side => {
    const { source, primary, sockets, revoke } = pair();
    const ready = source.prepare();
    const wire = sockets[0];
    await wire.start(true);
    expect(primary.adoptPreparation(source)).toBe(true);
    const results = Promise.allSettled([ready, run(primary)]);
    revoke(side);
    wire.confirm();
    await tick();
    expect(wire.types).not.toContain("conversation.item.create");
    expect(wire.readyState).toBe(3);
    expect((await results)[1].status).toBe("rejected");
  });
});

describe("speech-directed desktop media", () => {
  it.each(["match", "different pixels", "revoke", "cancel"] as const)(
    "uploads one uncommitted image and verifies its owner before generation (%s)", async mode => {
      const { other, sockets, revoke } = pair();
      const source = other({ purpose: "display", commitOnTranscript: false });
      const model = other({ purpose: "display", commitOnTranscript: false });
      const warm = source.prepare();
      const socket = sockets[0];
      await socket.start();
      await warm;
      expect(model.adoptPreparation(source)).toBe(true);
      const life = new AbortController();
      const image = "data:image/jpeg;base64,YWJj";
      await model.stage("gesture", image, life.signal);
      expect(socket.types).toEqual(["session.update", "input_audio_buffer.append", "input_image_buffer.append"]);
      expect(model.emptyPreparation).toBe(false);
      expect(other({ purpose: "display" }).adoptPreparation(model)).toBe(false);
      if (mode === "revoke") revoke("source");
      if (mode === "cancel") life.abort();
      const send = async () => {
        const turn = { submissionID: "gesture", desktopOverview: true as const, displayPlanner: true as const,
          freshVisual: true as const };
        const input = [messages[0], { role: "user", content: [
          { type: "text", text: "complete request" },
          { type: "image_url", image_url: { url: mode === "different pixels" ? "data:image/jpeg;base64,YWJk" : image } },
        ] }];
        const result = [];
        for await (const row of model.stream(input, false, life.signal, turn)) result.push(row.text.trim());
        return result;
      };
      if (mode === "match") {
        const reply = send();
        await tick();
        expect(socket.types).toEqual(["session.update", "input_audio_buffer.append", "input_image_buffer.append",
          "input_audio_buffer.commit", "conversation.item.create", "response.create"]);
        socket.answer("propose");
        expect(await reply).toEqual([commands]);
      } else {
        await expect(send()).rejects.toBeDefined();
        expect(socket.types).not.toContain("response.create");
      }
      expect(sockets).toHaveLength(1);
    });
});
