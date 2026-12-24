import { EventEmitter } from "node:events";
import type WebSocket from "ws";
import { describe, expect, it, vi } from "vitest";
import { VenusDuplex } from "../src/main/model-platform/venus-duplex.js";

const grant = { id: "voice-session", capabilities: {
  implementation_level: "model_native_duplex", supports_input_append: true, chunk_period_ms: 1000,
  tool_mode: "delegate_only", function_call_output_continuation: "automatic",
  optional_input_modalities: ["video"],
} };
class Provider extends EventEmitter {
  sent: Record<string, unknown>[] = [];
  readyState = 1;
  bufferedAmount = 0;
  constructor(private readonly accepted = grant) { super(); }
  send(raw: string) {
    const packet = JSON.parse(raw);
    this.sent.push(packet);
    if (packet.type === "session.update") this.emitEvent("session.created", { session: this.accepted });
  }
  close() { this.readyState = 3; }
  emitEvent(type: string, event: object) {
    this.emit("message", Buffer.from(JSON.stringify({ type, ...event })), false);
  }
  request(callId: string) {
    const item = { type: "function_call", name: "delegate", call_id: callId, id: "item-" + callId,
      arguments: JSON.stringify({ question: "Open the draft" }) };
    this.emitEvent("response.output_item.added", { response_id: "response-" + callId, item });
    this.emitEvent("response.function_call_arguments.done", { response_id: "response-" + callId,
      item_id: item.id, call_id: callId, arguments: item.arguments });
  }
}

function setup(delegate: (question: string, picture: string, signal: AbortSignal) => Promise<string>, socket = new Provider()) {
  const signal = new AbortController();
  const client = new VenusDuplex({
    protocol: "vllm-venus-duplex", model: "venus", current: () => !signal.signal.aborted,
    open: () => socket as unknown as WebSocket,
  }, { instructions: "Desktop test", picture: () => ({ jpeg: "/9j/2Q==", source: "verified-window" }),
    delegate, closed() {} });
  const pushAudioUnit = () => {
    for (let n = 0; n < 25; n++) client.push(Buffer.alloc(1280, 29));
  };
  return { client, signal, socket, pushAudioUnit };
}

describe("Venus native desktop tool relay", () => {
  it("dispatches a complete tool while microphone and video continue with no end-of-turn event", async () => {
    let settle!: (text: string) => void;
    const action = vi.fn(() => new Promise<string>(resolve => { settle = resolve; }));
    const { client, signal, socket, pushAudioUnit } = setup(action);
    await client.open(signal.signal);
    try {
      pushAudioUnit();
      socket.request("first");
      await vi.waitFor(() => expect(action).toHaveBeenCalledWith("Open the draft", "verified-window", expect.any(AbortSignal)));
      expect(socket.sent.at(-1)).toMatchObject({ type: "input_audio_buffer.append", video_frames: ["/9j/2Q=="] });
      pushAudioUnit();
      expect(socket.sent.filter(packet => Array.isArray(packet.video_frames))).toHaveLength(2);
      settle("Draft opened");
      await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({ type: "conversation.item.create",
        item: { type: "function_call_output", call_id: "first", output: "Draft opened" } }));
      socket.request("first");
      expect(action).toHaveBeenCalledTimes(1);
      expect(socket.sent.every(packet => packet.type !== "input_audio_buffer.commit" && packet.type !== "response.create")).toBe(true);
    } finally { client.close(); }
  });

  it("retires in-flight actions when the model cancels, and discards late results", async () => {
    let settle!: (text: string) => void;
    const action = vi.fn((_question: string, _picture: string, _signal: AbortSignal) =>
      new Promise<string>(resolve => { settle = resolve; }));
    const { client, signal, socket, pushAudioUnit } = setup(action);
    await client.open(signal.signal);
    try {
      pushAudioUnit();
      socket.request("first");
      await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(1));
      socket.emitEvent("duplex.function_call.settled", { event: { call_id: "first", state: "cancelled" } });
      expect(action.mock.calls[0][2].aborted).toBe(true);
      settle("Late result");
      await Promise.resolve();
      expect(socket.sent.some(packet => packet.type === "conversation.item.create")).toBe(false);
    } finally { client.close(); }
  });

  it("withholds media from a server missing native delegate capability", async () => {
    const socket = new Provider({ ...grant, capabilities: { ...grant.capabilities, tool_mode: "none" } });
    const { client, signal, pushAudioUnit } = setup(vi.fn(), socket);
    await expect(client.open(signal.signal)).rejects.toThrow();
    pushAudioUnit();
    expect(socket.sent.map(packet => packet.type)).toEqual(["session.update"]);
  });
});
