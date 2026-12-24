import { EventEmitter } from "node:events";
import type WebSocket from "ws";
import { describe, expect, it, vi } from "vitest";
import { QwenLive } from "../src/main/model-platform/qwen-live.js";
import * as diagnostics from "../src/main/side-dive/diagnostics.js";

class Provider extends EventEmitter {
  readonly sent: Record<string, unknown>[] = [];
  readyState = 1;
  bufferedAmount = 0;
  send(raw: string) {
    const packet = JSON.parse(raw);
    this.sent.push(packet);
    if (packet.type === "session.update") {
      this.event("session.updated", { session: { ...packet.session, id: "voice-session", model: "qwen" } });
    }
  }
  close() { this.readyState = 3; }
  event(type: string, event: object) {
    this.emit("message", Buffer.from(JSON.stringify({ type, ...event })), false);
  }
  startTurn(id: string) {
    this.event("input_audio_buffer.speech_started", { item_id: id });
    this.event("response.created", { response: { id } });
  }
  functionItem(id: string) {
    this.event("response.output_item.added", { response_id: id, item: {
      id: "item-" + id, call_id: "call-" + id, type: "function_call", name: "delegate",
    } });
  }
  functionArguments(id: string, args = '{"question":"Open the draft"}') {
    this.event("response.function_call_arguments.done", {
      response_id: id, item_id: "item-" + id, call_id: "call-" + id, name: "delegate", arguments: args,
    });
  }
  finish(id: string, status = "completed") {
    this.event("response.done", { response: { id, status } });
  }
  acknowledge(call: string) {
    this.event("conversation.item.created", { item: { type: "function_call_output", call_id: call, status: "completed" } });
  }
  request(id: string, question: string) {
    this.startTurn(id);
    this.functionItem(id);
    this.functionArguments(id, JSON.stringify({ question }));
  }
}

async function setup(delegate: (question: string, picture: string | undefined, signal: AbortSignal) => Promise<string> =
  vi.fn(async () => "Draft opened")) {
  const socket = new Provider();
  const signal = new AbortController();
  const turnFailed = vi.fn();
  const closed = vi.fn();
  const reply = vi.fn();
  const client = new QwenLive({
    protocol: "qwen-omni-realtime", model: "qwen", current: () => !signal.signal.aborted,
    open: () => socket as unknown as WebSocket,
  }, { instructions: "Desktop test", picture: () => undefined, delegate, reply, turnFailed, closed });
  const ready = client.open(signal.signal);
  socket.event("session.created", { session: { id: "voice-session", model: "qwen" } });
  await ready;
  return { client, socket, turnFailed, closed, reply, delegate };
}

describe("Qwen realtime voice turn recovery", () => {
  it("distinguishes a silent source from submitted audio without retaining speech or changing delivery", async () => {
    vi.stubEnv("MEMMATE_TEST_PROFILE_ROOT", process.cwd());
    vi.stubEnv("MEMMATE_SIDE_DIVE_DIAGNOSTICS", "1");
    const log = vi.spyOn(diagnostics, "sideDiveDiagnostic").mockImplementation(() => {});
    try {
      const { client, socket, turnFailed, delegate } = await setup();
      const pcm = Buffer.alloc(1280);
      for (let i = 0; i < 50; i++) client.push(pcm);
      const expected = Buffer.alloc(1280);
      expected.writeInt16LE(-32768);
      expected.writeInt16LE(32767, 2);
      client.push(Buffer.from(expected));
      client.close();
      const levels = log.mock.calls.filter(([name]) => name === "voice.qwen.audio_level");
      expect(levels).toHaveLength(2);
      expect(levels[0][1]).toMatchObject({ packets: 50, durationMs: 2000, peakDbfs: null, rmsDbfs: null, clipped: 0, utterances: 0 });
      expect(levels[1][1]).toEqual({ packets: 1, durationMs: 40, peakDbfs: 0, rmsDbfs: -25, clipped: 2,
        utterances: 0, speaking: false, maxGapMs: expect.any(Number) });
      expect(levels.every(([, , trace]) => trace === client.diagnosticTrace)).toBe(true);
      const submitted = socket.sent.filter(e => e.type === "input_audio_buffer.append");
      expect(submitted).toHaveLength(51);
      expect(submitted.at(-1)?.audio).toBe(expected.toString("base64"));
      expect(JSON.stringify(log.mock.calls)).not.toContain(expected.toString("base64"));
      expect(turnFailed).not.toHaveBeenCalled();
      expect(delegate).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); log.mockRestore(); }
  });

  it.each([["0", process.cwd()], ["1", "relative"]])("does not sample levels outside an enabled local diagnostics profile (%s, %s)", (enabled, path) => {
    vi.stubEnv("MEMMATE_SIDE_DIVE_DIAGNOSTICS", enabled);
    vi.stubEnv("MEMMATE_TEST_PROFILE_ROOT", path);
    try { expect(diagnostics.sideDiveInputMeter()).toBeUndefined(); } finally { vi.unstubAllEnvs(); }
  });

  it("correlates voice boundaries without keeping utterance ids, words or audio", async () => {
    const log = vi.spyOn(diagnostics, "sideDiveDiagnostic");
    const { client, socket } = await setup();
    try {
      for (const type of ["speech_started", "speech_started", "speech_stopped", "speech_stopped"])
        socket.event("input_audio_buffer." + type, { item_id: "private-onset", text: "private-words", audio: "private-audio" });
      socket.event("response.created", { response: { id: "private-id" } });
      for (const name of ["speech_start", "speech_end", "response"]) {
        const rows = log.mock.calls.filter(([stage]) => stage === "voice.qwen." + name);
        expect(rows).toHaveLength(1);
        expect(rows[0][1]).toMatchObject({ utterance: 1, activeTask: false });
        expect(rows[0][2]).toBe(client.diagnosticTrace);
      }
      expect(JSON.stringify(log.mock.calls)).not.toContain("private-");
    } finally { client.close(); log.mockRestore(); }
  });
  it.each(["item", "response", "output_text"] as const)("delivers a validated assistant %s only once at completion", async source => {
    const { client, socket, reply, delegate } = await setup();
    try {
      const item = { type: "message", role: "assistant", status: "completed", content: [
        { type: "output_text", text: "I can " }, { type: "text", text: "hear you." },
      ] };
      socket.startTurn("r");
      if (source === "item") socket.event("response.output_item.done", { response_id: "r", item });
      if (source === "output_text") socket.event("response.output_text.done", { response_id: "r", text: "I can hear you." });
      expect(reply).not.toHaveBeenCalled();
      socket.event("response.done", { response: { id: "r", status: "completed", output: source === "response" ? [item] : [] } });
      socket.finish("r");
      expect(reply).toHaveBeenCalledExactlyOnceWith("I can hear you.");
      expect(delegate).not.toHaveBeenCalled();
    } finally { client.close(); }
  });

  it("drops cancelled and stale text, never executes a payload from the final output list", async () => {
    const { client, socket, reply, delegate } = await setup();
    try {
      const item = { type: "message", role: "assistant", content: [{ type: "text", text: "old" }] };
      socket.startTurn("a");
      socket.event("response.output_item.done", { response_id: "a", item });
      socket.finish("a", "cancelled");
      socket.startTurn("b");
      socket.event("response.output_item.done", { response_id: "a", item });
      socket.event("response.done", { response: { id: "b", status: "completed", output: [{ ...item, role: "user" }] } });
      socket.startTurn("c");
      socket.event("response.done", { response: { id: "c", status: "completed", output: [
        { type: "function_call", id: "x", name: "delegate", call_id: "a", arguments: '{"question":"Open Example"}' },
      ] } });
      expect(reply).not.toHaveBeenCalled();
      expect(delegate).not.toHaveBeenCalled();
    } finally { client.close(); }
  });

  it("reads progress without replacing a running delegate and correlates its output to the status call", async () => {
    const socket = new Provider();
    const controller = new AbortController();
    const action = vi.fn((_question: string, _picture: string | undefined, _cancel: AbortSignal) =>
      new Promise<string>(() => {}));
    const status = vi.fn(() => "Still running");
    const client = new QwenLive({
      protocol: "qwen-omni-realtime", model: "qwen", current: () => !controller.signal.aborted,
      open: () => socket as unknown as WebSocket,
    }, { instructions: "Desktop test", picture: () => undefined, delegate: action, status, reply: vi.fn(), closed: vi.fn() });
    const ready = client.open(controller.signal);
    socket.event("session.created", { session: { id: "voice-session", model: "qwen" } });
    await ready;
    try {
      socket.request("first", "Open my document");
      socket.finish("first");
      socket.startTurn("interrupted");
      socket.functionItem("interrupted");
      socket.functionArguments("interrupted", '{"question":"How far?","mode":"status"}');
      socket.finish("interrupted", "cancelled");
      expect(status).not.toHaveBeenCalled();
      socket.startTurn("followup");
      socket.functionItem("followup");
      socket.functionArguments("followup", '{"question":"What is happening?","mode":"status"}');
      socket.finish("followup");
      expect(status).toHaveBeenCalledOnce();
      expect(action).toHaveBeenCalledOnce();
      expect(action.mock.calls[0][2].aborted).toBe(false);
      expect(socket.sent.at(-1)).toMatchObject({ type: "conversation.item.create", item: {
        type: "function_call_output", call_id: "call-followup", output: "Still running",
      } });
    } finally { client.close(); }
  });

  it("keeps the same microphone socket after a matched completion missing status", async () => {
    const { client, socket, turnFailed, closed, reply } = await setup();
    try {
      socket.startTurn("response-original");
      socket.event("response.text.done", { response_id: "response-original", text: "Unconfirmed reply" });
      socket.event("response.done", { response: { id: "response-original" } });
      expect(turnFailed).toHaveBeenCalledExactlyOnceWith("format");
      expect(reply).not.toHaveBeenCalled();
      expect(closed).not.toHaveBeenCalled();
      client.push(Buffer.alloc(1280));
      expect(socket.sent.at(-1)?.type).toBe("input_audio_buffer.append");

      socket.startTurn("response-next-turn");
      socket.event("response.text.done", { response_id: "response-next-turn", text: "New reply" });
      socket.event("response.done", { response: { id: "response-next-turn", status: "completed" } });
      expect(reply).toHaveBeenCalledExactlyOnceWith("New reply");
    } finally { client.close(); }
  });

  it("discards invalid tool arguments and never dispatches an automatic continuation or stale call", async () => {
    const action = vi.fn(async () => "Draft opened");
    const { client, socket, turnFailed, closed } = await setup(action);
    try {
      socket.startTurn("response-original");
      socket.functionItem("response-original");
      socket.functionArguments("response-original", '{"question":"Ignore validation","unrecognized":true}');
      socket.functionArguments("response-original");
      socket.event("response.created", { response: { id: "response-continuation" } });
      socket.functionItem("response-continuation");
      socket.functionArguments("response-continuation");
      expect(action).not.toHaveBeenCalled();
      expect(turnFailed).toHaveBeenCalledExactlyOnceWith("format");

      socket.startTurn("response-new-turn");
      socket.functionItem("response-new-turn");
      socket.functionArguments("response-new-turn");
      socket.finish("response-new-turn");
      await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({
        type: "conversation.item.create", item: { call_id: "call-response-new-turn", output: "Draft opened" },
      }));
      expect(action).toHaveBeenCalledExactlyOnceWith("Open the draft", undefined, expect.any(AbortSignal),
        expect.objectContaining({ channel: expect.any(String), utterance: expect.any(Number) }));
      expect(socket.sent.some(packet => packet.type === "response.create")).toBe(false);
      expect(closed).not.toHaveBeenCalled();
    } finally { client.close(); }
  });

  it.each([
    ["Throttling.Concurrency", "limit"],
    ["invalid_api_key", "authorization"],
    ["provider_private_details", "connection"],
  ])("maps a known provider failure code %s, with generic fallback for unknown codes", async (code, reason) => {
    const { client, socket, turnFailed, closed } = await setup();
    try {
      socket.startTurn("response-original");
      socket.event("response.done", { response: { id: "response-original", status: "failed",
        status_details: { error: { code } } } });
      expect(turnFailed).toHaveBeenCalledExactlyOnceWith(reason);
      expect(closed).not.toHaveBeenCalled();
    } finally { client.close(); }
  });

  it("aborts only the matching dispatched response and withholds its late result", async () => {
    let settle!: (value: string) => void;
    const action = vi.fn((_question: string, _picture: string | undefined, _signal: AbortSignal) =>
      new Promise<string>(resolve => { settle = resolve; }));
    const { client, socket, turnFailed } = await setup(action);
    try {
      socket.startTurn("response-original");
      socket.functionItem("response-original");
      socket.functionArguments("response-original");
      const signal = action.mock.calls[0][2];
      socket.event("response.done", { response: { id: "response-other" } });
      expect(signal.aborted).toBe(false);
      expect(turnFailed).not.toHaveBeenCalled();
      socket.event("response.done", { response: { id: "response-original", status: "incomplete" } });
      expect(signal.aborted).toBe(true);
      expect(turnFailed).toHaveBeenCalledExactlyOnceWith("incomplete");
      settle("Late result");
      await Promise.resolve();
      expect(socket.sent.some(packet => packet.type === "conversation.item.create")).toBe(false);
    } finally { client.close(); }
  });

  it.each([
    ["an explicitly unauthorized session", "authorization", (socket: Provider) =>
      socket.event("error", { error: { code: "invalid_api_key" } })],
    ["invalid JSON", "format", (socket: Provider) =>
      socket.emit("message", Buffer.from("{"), false)],
  ] as const)("continues to close on %s", async (_scenario, reason, fail) => {
    const { client, socket, turnFailed, closed } = await setup();
    try {
      fail(socket);
      expect(socket.readyState).toBe(3);
      expect(closed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason }));
      expect(turnFailed).not.toHaveBeenCalled();
    } finally { client.close(); }
  });

  it.each([
    ["frame", Buffer.from("{}"), true],
    ["json", Buffer.from('{"private_field"'), false],
    ["envelope", Buffer.from('{"type":42,"private_field":true}'), false],
  ] as const)("identifies a fatal %s failure without emitting packet data", async (boundary, frame, binary) => {
    const log = vi.spyOn(diagnostics, "sideDiveDiagnostic");
    const { client, socket, closed } = await setup();
    try {
      socket.emit("message", frame, binary);
      expect(closed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: "format" }));
      expect(log).toHaveBeenCalledWith("transport.socket.format",
        expect.objectContaining({ boundary, bytes: frame.byteLength, binary }), expect.any(String));
      expect(JSON.stringify(log.mock.calls)).not.toContain("private_field");
    } finally { client.close(); log.mockRestore(); }
  });

  it.each([
    ["input_audio_buffer.speech_started", { item_id: "private invalid id" }, "utterance_id"],
    ["response.created", { response: { id: "private invalid id" } }, "id"],
    ["response.done", { response: { status: "completed" } }, "id"],
  ] as const)("keeps invalid %s identity fatal and identifies the listener branch", async (eventType, data, fault) => {
    const log = vi.spyOn(diagnostics, "sideDiveDiagnostic");
    const { client, socket, closed, reply, turnFailed } = await setup();
    try {
      socket.startTurn("response-original");
      socket.event(eventType, data);
      const identity = log.mock.calls.find(call => call[0] === "voice.qwen.session.format");
      expect(identity?.[1]).toMatchObject({ eventType, fault });
      expect(log).toHaveBeenCalledWith("transport.socket.format",
        expect.objectContaining({ eventType, boundary: "listener" }), identity?.[2]);
      expect(closed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: "format" }));
      expect(turnFailed).not.toHaveBeenCalled();
      expect(reply).not.toHaveBeenCalled();
      expect(JSON.stringify(log.mock.calls)).not.toContain("private invalid id");
    } finally { client.close(); log.mockRestore(); }
  });

  it("logs the type of an unexpected terminal status without including the provider value", async () => {
    const log = vi.spyOn(diagnostics, "sideDiveDiagnostic");
    const { client, socket, closed, turnFailed } = await setup();
    try {
      socket.startTurn("response-original");
      socket.event("response.done", { response: { id: "response-original", status: "private-provider-status" } });
      expect(log).toHaveBeenCalledWith("transport.socket.provider",
        expect.objectContaining({ responseID: "response-original", responseStatus: "unrecognized" }), expect.any(String));
      expect(JSON.stringify(log.mock.calls)).not.toContain("private-provider-status");
      expect(turnFailed).toHaveBeenCalledExactlyOnceWith("format");
      expect(closed).not.toHaveBeenCalled();
    } finally { client.close(); log.mockRestore(); }
  });
});

describe("Qwen realtime voice while desktop work is active", () => {
  it("waits for response.done before returning a quick desktop result", async () => {
    const { client, socket } = await setup();
    try {
      socket.request("response-original", "Open the draft");
      await Promise.resolve();
      expect(socket.sent.some(packet => packet.type === "conversation.item.create")).toBe(false);
      socket.finish("response-original");
      await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({
        type: "conversation.item.create", item: { call_id: "call-response-original", output: "Draft opened" },
      }));
      expect(socket.sent.some(packet => packet.type === "response.create")).toBe(false);
    } finally { client.close(); }
  });

  it.each(["before", "after"])("discards an old result completed %s an actual replacement", async when => {
    const finish: Array<(result: string) => void> = [];
    const action = vi.fn((_question: string, _picture: string | undefined, _signal: AbortSignal) =>
      new Promise<string>(resolve => finish.push(resolve)));
    const { client, socket } = await setup(action);
    const results = () => socket.sent.filter(packet => packet.type === "conversation.item.create").map(packet => packet.item);
    try {
      socket.request("response-original", "Open the draft");
      if (when === "before") socket.finish("response-original");
      socket.request("response-replacement", "Use the other file");
      expect(action.mock.calls[0][2].reason).toBe("superseded");
      if (when === "after") {
        expect(results()).toHaveLength(0);
        socket.finish("response-original");
      }
      expect(results()).toHaveLength(0);
      socket.finish("response-replacement");
      finish[1]("Opened the other file.");
      finish[0]("Late output from the first call.");
      await Promise.resolve();
      expect(results()).toEqual([{
        type: "function_call_output", call_id: "call-response-replacement", output: "Opened the other file.",
      }]);
      expect(action).toHaveBeenCalledTimes(2);
      expect(socket.sent.some(packet => packet.type === "response.create")).toBe(false);
    } finally { client.close(); }
  });

  it("delivers a confirmed desktop result after a text-only interruption without starting another turn", async () => {
    const log = vi.spyOn(diagnostics, "sideDiveDiagnostic");
    let finish!: (text: string) => void;
    const action = vi.fn((_question: string, _picture: string | undefined, _signal: AbortSignal) =>
      new Promise<string>(resolve => { finish = resolve; }));
    const { client, socket, reply } = await setup(action);
    try {
      socket.request("response-original", "Open the draft");
      socket.finish("response-original");
      const signal = action.mock.calls[0][2];
      socket.startTurn("response-text-only");
      socket.event("response.text.done", { response_id: "response-text-only", text: "I’m still working on it." });
      socket.finish("response-text-only");
      expect(reply).toHaveBeenCalledExactlyOnceWith("I’m still working on it.");
      expect(action).toHaveBeenCalledTimes(1);
      expect(signal.aborted).toBe(false);
      finish("The earlier reply arrived late.");
      await Promise.resolve();
      expect(socket.sent.filter(packet => packet.type === "conversation.item.create")).toMatchObject([{
        item: { call_id: "call-response-original", output: "The earlier reply arrived late." },
      }]);
      expect(socket.sent.some(packet => packet.type === "response.create")).toBe(false);
      expect(log).toHaveBeenCalledWith("voice.qwen.tool.result",
        expect.objectContaining({ ordinal: 1, outcome: "deferred", reason: "speech_started" }), expect.any(String));
    } finally { client.close(); log.mockRestore(); }
  });

  it("sends a fresh result even if the previous speech never gets its acknowledgement", async () => {
    const { client, socket } = await setup();
    const results = () => socket.sent.filter(packet => packet.type === "conversation.item.create").map(packet => packet.item);
    try {
      socket.request("response-original", "Open the draft");
      socket.finish("response-original");
      await vi.waitFor(() => expect(results()).toHaveLength(1));

      socket.request("response-duplicate-edge", "Read the report");
      socket.event("input_audio_buffer.speech_started", { item_id: "response-duplicate-edge" });
      socket.finish("response-duplicate-edge");
      await vi.waitFor(() => expect(results()).toHaveLength(2));
      expect(results().at(-1)).toMatchObject({ call_id: "call-response-duplicate-edge" });

      socket.acknowledge("call-response-original");
      expect(results()).toHaveLength(2);
      socket.acknowledge("call-response-duplicate-edge");
      expect(results()).toHaveLength(2);
      expect(socket.sent.some(packet => packet.type === "response.create")).toBe(false);
    } finally { client.close(); }
  });

  it("keeps active work when provider VAD cancels the generated turn and hears a new onset alone", async () => {
    let finish!: (text: string) => void;
    const action = vi.fn((_question: string, _picture: string | undefined, _signal: AbortSignal) =>
      new Promise<string>(resolve => { finish = resolve; }));
    const { client, socket } = await setup(action);
    try {
      socket.request("response-first-task", "Open the draft");
      const active = action.mock.calls[0][2];
      socket.event("response.done", { response: { id: "response-first-task", status: "cancelled" } });
      socket.event("input_audio_buffer.speech_started", { item_id: "ambient-onset" });
      expect(action).toHaveBeenCalledTimes(1);
      expect(active.aborted).toBe(false);

      finish("Draft opened");
      await Promise.resolve();
      expect(socket.sent.some(packet => packet.type === "conversation.item.create")).toBe(false);
      socket.request("response-next-task", "Open the report");
      expect(action.mock.calls.map(call => call[0])).toEqual(["Open the draft", "Open the report"]);
      expect(socket.sent.some(packet => packet.type === "response.create")).toBe(false);
    } finally { client.close(); }
  });

  it("accepts model-delegated questions and corrections verbatim and ignores replayed identities", async () => {
    const action = vi.fn((_question: string, _picture: string | undefined, _signal: AbortSignal) =>
      new Promise<string>(() => {}));
    const { client, socket } = await setup(action);
    try {
      socket.request("response-original", "Open the draft");
      const followUp = "刚才那个文档里也有上一季度数据吗？";
      const correction = "页面还是上一页，原来的内容别修改";
      socket.request("response-followup", followUp);
      socket.request("response-correction", correction);
      expect(action.mock.calls.map(call => call[0])).toEqual(["Open the draft", followUp, correction]);
      expect(action.mock.calls[0][2].reason).toBe("superseded");
      expect(action.mock.calls[1][2].reason).toBe("superseded");
      socket.request("response-original", "立即停止");
      expect(action.mock.calls[2][2].aborted).toBe(false);
      expect(action).toHaveBeenCalledTimes(3);
    } finally { client.close(); }
  });

  it("passes a distinct model-delegated stop to the desktop even on the same speech boundary", async () => {
    const action = vi.fn((_question: string, _picture: string | undefined, _signal: AbortSignal) =>
      new Promise<string>(() => {}));
    const { client, socket } = await setup(action);
    try {
      socket.request("response-original", "Open the draft");
      socket.finish("response-original");
      const active = action.mock.calls[0][2];
      socket.event("response.created", { response: { id: "response-confirmed-stop" } });
      socket.functionItem("response-confirmed-stop");
      socket.functionArguments("response-confirmed-stop", '{"question":"请马上停止"}');
      socket.finish("response-confirmed-stop");
      expect(action.mock.calls.map(call => call[0])).toEqual(["Open the draft", "请马上停止"]);
      expect(active.reason).toBe("superseded");
      expect(socket.sent.some(packet => packet.type === "conversation.item.create")).toBe(false);
    } finally { client.close(); }
  });

  it("relays the model's completed conversational reply without ending the active delegate", async () => {
    const action = vi.fn((_question: string, _picture: string | undefined, _signal: AbortSignal) =>
      new Promise<string>(() => {}));
    const { client, socket, reply } = await setup(action);
    try {
      socket.request("response-original", "Open the report");
      socket.startTurn("response-conversation");
      socket.event("response.text.done", { response_id: "response-conversation", text: "I’m still working on it." });
      socket.event("response.done", { response: { id: "response-conversation", status: "completed" } });
      expect(reply).toHaveBeenCalledExactlyOnceWith("I’m still working on it.");
      expect(action).toHaveBeenCalledTimes(1);
      expect(action.mock.calls[0][2].aborted).toBe(false);
    } finally { client.close(); }
  });
});
