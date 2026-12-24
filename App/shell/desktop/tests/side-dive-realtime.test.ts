import { EventEmitter } from "node:events";
import { setImmediate as tick } from "node:timers/promises";
import type WebSocket from "ws";
import { describe, expect, it, vi } from "vitest";
import { ModelError } from "../src/main/model-platform/error.js";
import { InterruptedDisplayRead } from "../src/main/side-dive/model-protocol.js";
import { RealtimeAdmission } from "../src/main/model-platform/realtime-admission.js";
import { RealtimeChannel } from "../src/main/model-platform/realtime-channel.js";
import { RealtimeToolModel, ManualRealtimeToolModel, NativeRealtimeToolModel } from "../src/main/side-dive/realtime.js";
import { interpretVoice } from "../src/main/side-dive/voice-disposition.js";
import { commandSummary, confirmed } from "../src/main/side-dive/feedback.js";
import { parsePlan, type Request, type LocalTurn } from "../src/main/side-dive/model.js";
import { commandFixture as planner } from "./side-dive-command-fixture.js";
import { defaults, isInput, planSchema } from "../src/main/side-dive/contract.js";
import { createTaskInference } from "../src/main/side-dive/task-inference.js";
import { createPanelInference } from "../src/main/side-dive/panel-inference.js";

const text = (value: string) => ({ type: "text", text: JSON.stringify({ instruction: value }) });
const image = (encoded: string) => ({ type: "image_url", image_url: { url: "data:image/jpeg;base64," + encoded } });
const prompt = (...content: unknown[]) => [{ role: "system", content: "commands" }, { role: "user", content }];
const question = prompt(text("original"));
const model = "test-realtime";
type Item = { type: string; audio?: string; item?: { type: string; call_id?: string; output?: string; content?: { text: string }[] }; image?: string };
type Fault = "duplicate" | "mismatched-session" | "model" | "old-id" | "old-call" | "extra" | "malformed" |
  "missing-output" | "wrong-output" | "unfinished-output" | "text" | "text-input" | "text-late" |
  "text-different" | "text-with-action" | "text-prefix" | "text-extra" | "text-no-final" |
  "unknown" | "late" | "error" | "changed" | "closed" | "binary" | "no-final";

class Socket extends EventEmitter {
  readonly sent: Item[] = [];
  readyState = 1;
  bufferedAmount = 0;
  turns = 0;
  command = '{"op":"done","text":"ok"}';
  release?: () => void;
  tool = "propose";
  constructor(public fault?: Fault) {
    super();
    queueMicrotask(() => this.packet("session.created", { session: { model, id: "session" } }));
  }
  packet(type: string, value = {}) {
    this.emit("message", Buffer.from(JSON.stringify({ type, ...value })), false);
  }
  close() { this.readyState = 3; this.emit("close"); }
  remoteClose(code: number) { this.readyState = 3; this.emit("close", code, Buffer.alloc(0)); }
  send(raw: string) {
    const item = JSON.parse(raw);
    this.sent.push(item);
    if (item.type === "session.update") this.packet("session.updated", {
      session: { id: this.fault === "mismatched-session" ? "another" : "session", model: this.fault === "model" ? "other" : model },
    });
    if (item.type === "conversation.item.create") {
      if (this.fault === "missing-output") { this.packet("response.created"); return; }
      this.packet("conversation.item.created", { item: {
        ...item.item, status: this.fault === "unfinished-output" ? "in_progress" : "completed",
        ...(this.fault === "wrong-output" ? { call_id: "different" } : {}),
      } });
    }
    if (item.type === "input_audio_buffer.commit") this.packet("input_audio_buffer.committed");
    if (item.type !== "response.create") return;
    // The transport's opaque identifiers need not start with the generation count.
    const n = 1 + ++this.turns, fault = this.fault;
    const id = fault === "old-id" ? "r2" : "r" + n;
    const name = fault === "unknown" ? "send" : this.tool;
    const args = fault === "malformed" ? "{" : name === "evaluate" ? this.command : JSON.stringify({ commands: this.command });
    const tool = { type: "function_call", call_id: fault === "old-call" ? "c2" : "c" + n, arguments: args, name };
    this.packet("response.created", { response: { id } });
    if (fault?.startsWith("text")) {
      const text = fault === "text-input" ? '{"op":"click","index":1}' :
        fault === "text-with-action" ? this.command + '\n{"op":"key","key":"cmd+s"}' :
        fault === "text-prefix" ? "Done " + this.command : this.command;
      const msg = { type: "message", role: "assistant", status: "completed",
        content: [{ type: "text", text: fault === "text-different" ? "{}" : text }] };
      this.packet("response.text.done", { response_id: fault === "text-late" ? "r1" : id, text });
      const finish = () => this.packet("response.done", { response: {
        id, status: "completed", output: fault === "text-extra" ? [msg, tool] : [msg],
      } });
      if (fault === "text-no-final") this.release = finish;
      else finish();
      return;
    }
    if (fault === "binary") return this.emit("message", Buffer.from("private"), true);
    if (fault === "error") return this.packet("error", { message: "private" });
    if (fault === "closed") return this.close();
    const commit = () => this.packet("response.done", { response: {
      id, status: "completed", output: fault === "extra" ? [tool, tool] : [{ ...tool, arguments: fault === "changed" ? "{}" : args }],
      usage: { total_tokens: 17 },
    } });
    const proposal = () => this.packet("response.function_call_arguments.done", {
      call_id: tool.call_id, name, arguments: args, response_id: fault === "late" ? "r1" : id,
    });
    proposal();
    if (fault === "duplicate") proposal();
    if (fault === "no-final") this.release = commit;
    else commit();
  }
}
function setup(fault?: Fault, manual = false) {
  let allowed = true;
  const sockets: Socket[] = [];
  const jpeg = vi.fn(() => "SU1BR0U=");
  const Client = manual ? ManualRealtimeToolModel : RealtimeToolModel;
  const client = new Client({
    protocol: "qwen-omni-realtime" as const, model, jpeg, current: () => allowed,
    open() {
      const socket = new Socket(fault);
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  async function run(messages = question, signal = new AbortController().signal, submissionID = "one",
                     continuation?: () => unknown[]) {
    const output = [];
    for await (const reply of client.stream(messages, false, signal, { submissionID, continuation })) output.push(reply);
    return output;
  }
  return { client, run, sockets, jpeg, deny() { allowed = false; } };
}

describe("independent desktop review", () => {
  it.each([true, false])("distinguishes a dropped standalone display read, desktop=%s", async desktop => {
    const socket = new Socket("error");
    const client = new ManualRealtimeToolModel({
      protocol: "qwen-omni-realtime", purpose: "display", model, current: () => true,
      open: () => socket as unknown as WebSocket,
    });
    const take = async () => {
      for await (const _ of client.stream(question, false, new AbortController().signal, {
        submissionID: "test", ...(desktop && { displayPlanner: true, desktopOverview: true }),
      })) throw Error("An interrupted read cannot deliver a command");
    };
    try {
      const error = await take().catch(e => e);
      expect(error).toMatchObject({ reason: "connection", notStarted: false });
      expect(error instanceof InterruptedDisplayRead).toBe(desktop);
    } finally { client.close(); }
  });
  function reviewer(answer: object, pictures = question,
    evidenceSheet?: (frames: readonly string[]) => { jpeg: string; columns: number; rows: number }) {
    const sockets: Socket[] = [];
    const modelClient = new ManualRealtimeToolModel({
      protocol: "qwen-omni-realtime", purpose: "display", model, current: () => true, evidenceSheet,
      open() {
        const socket = new Socket();
        if (sockets.length === 1) {
          socket.command = JSON.stringify(answer);
          socket.tool = "evaluate";
        }
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });
    async function step(review: boolean, source: "observations" | "dialogue" | "lookup" = "observations") {
      const packets = [];
      for await (const part of modelClient.stream(pictures, false, new AbortController().signal,
        { submissionID: "same", displayPlanner: true, ...(review && { displayReview: source }) }))
        packets.push(part.text.trim());
      return packets.map(item => JSON.parse(item));
    }
    return { modelClient, sockets, step };
  }

  it("presents a before/after pair as one ordered picture on a short audio carrier", async () => {
    const sheet = vi.fn(() => ({ jpeg: "Yw==", columns: 1, rows: 2 }));
    const pair = prompt(text("Compare"), image("YQ=="), image("Yg=="));
    const { modelClient, sockets, step } = reviewer({
      op: "assess", remaining: ["Finish"], paragraphs: [],
    }, pair, sheet);
    try {
      await modelClient.prepare();
      expect(await step(true)).toMatchObject([{ op: "assess", remaining: ["Finish"] }]);
      expect(sheet).toHaveBeenCalledWith([image("YQ==").image_url.url, image("Yg==").image_url.url]);
      const sent = sockets[1].sent;
      expect(sent.filter(e => e.image).map(e => e.image)).toEqual(["Yw=="]);
      const sentText = sent.find(e => e.item?.content?.[0]?.text)?.item?.content?.[0]?.text;
      expect(JSON.parse(sentText!)).toMatchObject({
        evidenceLayout: { columns: 1, rows: 2, pictures: 2 },
        context: [{ instruction: "Compare" }, { frame: 1 }, { frame: 2 }],
      });
    } finally { modelClient.close(); }
  });
  it("never changes the current pointer grid or sends it through the comparison renderer", async () => {
    const sheet = vi.fn(() => ({ jpeg: "Yw==", columns: 1, rows: 2 }));
    const { modelClient, sockets, step } = reviewer({}, prompt(text("Point"), image("YQ==")), sheet);
    try {
      await modelClient.prepare();
      await step(false);
      expect(sheet).not.toHaveBeenCalled();
      expect(sockets[0].sent.filter(e => e.image).map(e => e.image)).toEqual(["YQ=="]);
    } finally { modelClient.close(); }
  });

  it("separates a read-only tool from both the prewarmed and the next acting session", async () => {
    const answer = { op: "assess", remaining: ["Write the second paragraph"] };
    const { modelClient, sockets, step } = reviewer({ ...answer, basis: [], paragraphs: [] });
    try {
      await modelClient.prepare();
      expect(await step(true)).toEqual([answer]);
      expect(await step(false)).toEqual([{ op: "done", text: "ok" }]);
      expect(sockets.map(socket => socket.turns)).toEqual([0, 1, 1]);
      expect(sockets.slice(0, 2).map(socket => socket.readyState)).toEqual([3, 3]);
      for (const [index, socket] of sockets.entries()) {
        const init = socket.sent[0] as Item & { session: { tools: { function: { name: string } }[] } };
        expect(init.session.tools.map(t => t.function.name)).toEqual([index === 1 ? "evaluate" : "propose"]);
        if (index === 1) expect(init.session.tools[0].function).toMatchObject({
          parameters: { required: ["op", "paragraphs", "remaining"] },
        });
      }
      const evidence = sockets[1].sent.find(item => item.item?.content)?.item?.content?.[0].text;
      expect(JSON.parse(evidence!)).toMatchObject({ criteria: "commands", output: { tool: "evaluate" } });
      expect(evidence).not.toContain("propose");
      expect(JSON.stringify(sockets[2].sent)).not.toContain("second paragraph");
    } finally { modelClient.close(); }
  });

  it("overlaps only the matching task's empty review handshake with the next capture", async () => {
    const answer = { op: "assess", remaining: [], basis: ["view"] };
    const lines = [String.raw`The path is C:\notes\new.`, 'Keep the literal JSON {"op":"click"}'];
    const { modelClient, sockets, step } = reviewer({ ...answer, paragraphs: lines });
    try {
      await step(false);
      await modelClient.prepareReview("stale");
      expect(sockets).toHaveLength(1);
      expect(sockets[0].readyState).toBe(1);
      await modelClient.prepareReview("same");
      expect(sockets[0].readyState).toBe(3);
      expect(sockets[1].sent.map(packet => packet.type)).toEqual(["session.update"]);
      expect(await step(true)).toEqual([{ ...answer, text: lines.join("\n") }]);
      expect(sockets.map(s => s.turns)).toEqual([1, 1]);
    } finally { modelClient.close(); }
  });

  it.each([
    [{ op: "needs_input", missing: "target account", paragraphs: ["Which account?", "Keep the folder name."] },
      { op: "ask", text: "Which account?\nKeep the folder name." }],
    [{ op: "needs_input", missing: "account", paragraphs: ["Which account?"], ids: [], remaining: [], basis: [] },
      { op: "ask", text: "Which account?" }],
    [{ op: "assess", paragraphs: ["Confirmed observation"], basis: ["view"] },
      { op: "assess", remaining: [], basis: ["view"], text: "Confirmed observation" }],
    [{ op: "read_history", query: { taskID: 3, text: "previous", from: 4 }, remaining: [], paragraphs: [] },
      { op: "read_history", taskID: 3, text: "previous", from: 4 }],
    [{ op: "assess", remaining: [], paragraphs: ["Result"], basis: ["view"], missing: "", ids: [] },
      { op: "assess", remaining: [], basis: ["view"], text: "Result" }],
    [{ op: "recall", ids: [4, 2], missing: "picture", paragraphs: ["Draft"], remaining: ["open"], basis: [] },
      { op: "recall", ids: [4, 2] }],
    [{ op: "recall", ids: [4, 2] }, { op: "recall", ids: [4, 2] }],
    [{ op: "recall", ids: [3], paragraphs: [] }, { op: "recall", ids: [3] }],
    [{ op: "assess", remaining: ["Check input"], paragraphs: "Unverified text" },
      { op: "assess", remaining: ["Check input"] }],
    [{ op: "assess", remaining: [], paragraphs: "First\nSecond", basis: ["view"] },
      { op: "assess", remaining: [], text: "First\nSecond", basis: ["view"] }],
    [{ op: "assess", remaining: ["Check input"], paragraphs: ["Unverified assistant claim"] },
      { op: "assess", remaining: ["Check input"] }],
  ])("distinguishes review questions and recall (%j)", async (result, decoded) => {
    const { modelClient, step } = reviewer(result);
    try {
      await modelClient.prepare();
      expect(await step(true)).toEqual([decoded]);
    } finally { modelClient.close(); }
  });

  it.each(["observations", "lookup", "dialogue"] as const)(
    "offers a reply lookup only for withheld wording (%s)", async source => {
      const { modelClient, sockets, step } = reviewer({ op: "answers", paragraphs: [] });
      try {
        await step(false);
        await modelClient.prepareReview("same", source);
        if (source === "lookup") expect(await step(true, source)).toEqual([{ op: "answers" }]);
        else await expect(step(true, source)).rejects.toMatchObject({ reason: "format" });
        expect(sockets).toHaveLength(2);
        const schema = JSON.parse(JSON.stringify(sockets[1].sent[0])).session;
        const choices = schema.tools[0].function.parameters.properties.op.enum;
        expect(choices.includes("answers")).toBe(source === "lookup");
        expect(schema.instructions.includes("answers")).toBe(source === "lookup");
        expect(choices).toEqual(expect.arrayContaining(["recall", "assess", "needs_input"]));
      } finally { modelClient.close(); }
    },
  );

  it.each([
    { paragraphs: [], remaining: [], basis: [], ids: [], missing: "" },
    { paragraphs: ["Unverified draft"], remaining: ["Type something"], missing: "earlier words", basis: ["view"] },
    { paragraphs: null, remaining: null, basis: null, ids: null, missing: null },
  ])("projects the shared envelope onto a single read-only request for earlier replies (%j)", async slots => {
    const { modelClient, step } = reviewer({ op: "answers", ...slots });
    try {
      await modelClient.prepare();
      expect(await step(true, "lookup")).toEqual([{ op: "answers" }]);
    } finally { modelClient.close(); }
  });

  it.each([
    { op: "answers", command: "click" }, { op: "answers", ids: [1] },
    { op: "answers", paragraphs: [{}] }, { op: "recall", remaining: [] },
    { op: "assess", paragraphs: ["No support"] },
    { op: "assess", basis: ["view"], paragraphs: [] },
    { op: "assess", missing: "a required choice", remaining: [], paragraphs: ["Finished"] },
    { op: "needs_input", missing: "a name", paragraphs: ["Which name?"], remaining: ["type"] },
  ])("rejects undeclared fields or a conflicting disposition (%j)", async result => {
    const { modelClient, step } = reviewer(result);
    try {
      await modelClient.prepare();
      await expect(step(true, "lookup")).rejects.toMatchObject({ reason: "format" });
    } finally { modelClient.close(); }
  });

  it("renegotiates a prepared review if the evidence changed before the frame arrived", async () => {
    const { modelClient, sockets, step } = reviewer({ op: "answers", paragraphs: [] });
    try {
      await step(false);
      await modelClient.prepareReview("same", "lookup");
      // Socket 3 deliberately returns a propose tool which an evaluator must refuse.
      await expect(step(true, "dialogue")).rejects.toMatchObject({ reason: "format" });
      expect(sockets.map(s => s.turns)).toEqual([1, 0, 1]);
      expect(sockets[1].readyState).toBe(3);
      expect(JSON.stringify(sockets[1].sent[0])).toContain("answers");
      expect(JSON.stringify(sockets[2].sent[0])).not.toContain("answers");
    } finally { modelClient.close(); }
  });

  it.each([
    { op: "ask", paragraphs: ["Previous wording"] },
    { op: "needs_input", paragraphs: ["Previous wording"] },
    { op: "needs_input", missing: " ", paragraphs: ["Which one?"] },
    { op: "needs_input", missing: "destination", paragraphs: [] },
  ])("requires both a missing fact and the actual question to wait for a user (%j)", async answer => {
    const { modelClient, step } = reviewer(answer);
    try {
      await modelClient.prepare();
      await expect(step(true, "dialogue")).rejects.toMatchObject({ reason: "format" });
      expect(await step(false)).toEqual([{ op: "done", text: "ok" }]);
    } finally { modelClient.close(); }
  });

  it.each(["click", "pause", "hangup"])("never yields a %s from the read-only tool", async op => {
    const { modelClient, step } = reviewer({ op });
    try {
      await modelClient.prepare();
      await expect(step(true)).rejects.toMatchObject({ reason: "format" });
      expect(await step(false)).toEqual([{ op: "done", text: "ok" }]);
    } finally { modelClient.close(); }
  });
});

describe("SideDive realtime transport closes", () => {
  function dispositionSockets(outage: "setup" | "turn" | "limit" | "authorization", signal: AbortSignal) {
    const sockets: Socket[] = [];
    const decision = interpretVoice({
      protocol: "qwen-omni-realtime", model, current: () => !signal.aborted,
      open() {
        const socket = new Socket();
        socket.command = '{"mode":"attention"}';
        if (!sockets.length) {
          const send = socket.send.bind(socket);
          socket.send = raw => {
            const item = JSON.parse(raw);
            if (item.type !== (outage === "turn" ? "response.create" : "session.update")) return send(raw);
            socket.sent.push(item);
            socket.remoteClose(outage === "limit" ? 4402 : outage === "authorization" ? 4401 : 4429);
          };
        }
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    }, "Can you hear me?", "ready", signal, [{ utterance: 1, transcript: "Earlier fragment" }]);
    return { sockets, decision };
  }

  it("waits through a throttled empty handshake and submits one intact voice interpretation", async () => {
    const { sockets, decision } = dispositionSockets("setup", new AbortController().signal);
    const success = expect(decision).resolves.toEqual({ mode: "attention" });
    await tick();
    expect(sockets).toHaveLength(1);
    await success;
    expect(sockets).toHaveLength(2);
    expect(sockets[0].sent.map(e => e.type)).toEqual(["session.update"]);
    expect(sockets[1].turns).toBe(1);
    expect(sockets[1].sent.filter(e => e.type === "input_audio_buffer.append")).toHaveLength(0);
    const sent = JSON.stringify(sockets[1].sent);
    expect(sent).toContain("Can you hear me?");
    expect(sent).toContain("Earlier fragment");
  });

  it("cancels a waiting interpretation when the microphone owner withdraws it", async () => {
    const owner = new AbortController();
    const { sockets, decision } = dispositionSockets("setup", owner.signal);
    const cancelled = expect(decision).rejects.toMatchObject({ name: "AbortError" });
    await tick();
    owner.abort();
    await cancelled;
    expect(sockets).toHaveLength(1);
    expect(sockets[0].sent.map(e => e.type)).toEqual(["session.update"]);
  });

  it.each([["turn", "throttled"], ["limit", "limit"], ["authorization", "authorization"]] as const)(
    "does not reopen a %s rejection as a fresh voice decision", async (outage, reason) => {
      const { sockets, decision } = dispositionSockets(outage, new AbortController().signal);
      await expect(decision).rejects.toMatchObject({ reason });
      expect(sockets).toHaveLength(1);
    });

  it.each([
    [4400, "invalid_request"],
    [4429, "throttled"],
    [1006, "connection"],
  ] as const)("reports Qwen socket close %i as %s and starts a fresh exchange next", async (code, reason) => {
    const { client, run, sockets } = setup(undefined, true);
    try {
      await client.prepare();
      const original = sockets[0];
      original.fault = "no-final";
      original.command = '{"op":"done","text":"stale reply"}';
      const result = run();
      const rejected = expect(result).rejects.toMatchObject({ reason });
      await tick();
      expect(original.turns).toBe(1);
      original.remoteClose(code);
      await rejected;
      await expect(result).rejects.toBeInstanceOf(ModelError);
      expect(sockets).toHaveLength(1);
      expect(client.pendingResult("one")).toBeUndefined();

      original.release!();
      const next = prompt(text("fresh request"));
      await expect(run(next)).resolves.toEqual([
        { text: '{"op":"done","text":"ok"}\n', tokens: 17, responseID: "r2" },
      ]);
      expect(sockets).toHaveLength(2);
      const replacement = sockets[1];
      expect(replacement.sent[0].type).toBe("session.update");
      expect(replacement.sent.find(packet => packet.item)?.item?.content?.[0].text).toContain("fresh request");
      expect(original.turns).toBe(1);
    } finally { client.close(); }
  });

  it("rotates only the self-contained Qwen display planner before the ninth image commit", async () => {
    const { client, sockets } = setup(undefined, true);
    try {
      for (let i = 1; i <= 10; i++) {
        const packets = [];
        const turn: LocalTurn = { submissionID: "one", displayPlanner: true, desktopOverview: true };
        for await (const part of client.stream(prompt(text("current " + i), image("YQ==")), false,
          new AbortController().signal, turn)) packets.push(part);
        expect(packets.length).toBeGreaterThan(0);
      }
      expect(sockets.map(socket => socket.turns)).toEqual([8, 2]);
      expect(sockets[0].readyState).toBe(3);
      expect(sockets[1].sent.find(packet => packet.item)?.item?.content?.[0].text).toContain("current 9");
    } finally { client.close(); }
  });

  it("delays only after explicit throttling and coalesces a single rejection wave", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const gate = new RealtimeAdmission();
      for (let i = 0; i < 100; i++) expect(gate.wait()).toBeUndefined();
      gate.throttle();
      const seen: number[] = [];
      const pending = [1, 2].map(n => gate.wait()!.then(() => seen.push(n)));
      const stop = new AbortController();
      const cancelled = expect(gate.wait(stop.signal)).rejects.toBe("discard");
      stop.abort("discard");
      await cancelled;
      await vi.advanceTimersByTimeAsync(500);
      gate.throttle();
      await vi.advanceTimersByTimeAsync(499);
      expect(seen).toEqual([]);
      expect(new RealtimeAdmission().wait()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(seen).toEqual([1]);
      gate.throttle();
      await vi.advanceTimersByTimeAsync(1999);
      expect(seen).toEqual([1]);
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all(pending);
      expect(seen).toEqual([1, 2]);
      await vi.advanceTimersByTimeAsync(12000);
      expect(gate.wait()).toBeUndefined();
      gate.throttle();
      const resumed = gate.wait();
      await vi.advanceTimersByTimeAsync(1000);
      await resumed;
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it.each([4400, 4429])("does not interpret OpenAI socket close %i as a Qwen condition", code => {
    const socket = new Socket();
    const channel = new RealtimeChannel({
      protocol: "openai-realtime", model, current: () => true,
      open: () => socket as unknown as WebSocket,
    });
    const closed = vi.fn();
    channel.start({ event: vi.fn(), closed });
    socket.remoteClose(code);
    expect(closed).toHaveBeenCalledExactlyOnceWith(expect.any(ModelError));
    expect(closed.mock.calls[0][0]).toHaveProperty("reason", "connection");
  });
});

describe("SideDive realtime tool sessions", () => {
  it("prepares only the empty wire for a spare and admits a text-only ASR draft without microphone content", async () => {
    const { client, sockets } = setup(undefined, true);
    const primary = setup();
    const task = createTaskInference({
      current: () => true, voiceAllowed: () => true, primary: primary.client,
      fork: () => client, connect: async () => primary.client, planner,
    });
    try {
      await task.prepareSpeech();
      expect(sockets[0].sent.map(p => p.type)).toEqual(["session.update"]);
      sockets[0].command = '{"op":"observe"}';
      const output = [];
      const draft: Request = { submissionID: "one", fromVoice: true, partialSpeech: true,
        instruction: "another choice", conversation: [], en: true, preferences: defaults, guideOnly: false };
      for await (const packet of task.replan(draft, new AbortController().signal))
        if (packet.speechProposal) output.push(packet.speechProposal);
      expect(output).toMatchObject([{ steps: [{ op: "observe" }] }]);
      expect(sockets).toHaveLength(1);
      expect(sockets[0].sent.find(p => p.item)?.item?.content?.[0].text).toContain("another choice");
      expect(sockets[0].sent.flatMap(p => p.audio ? [p.audio] : [])).toEqual([]);
      expect(sockets[0].sent.some(p => p.image)).toBe(false);
      expect(primary.sockets).toHaveLength(0);
    } finally { task.retire(); primary.client.close(); client.close(); }
  });
  it("updates a live task twice before receipt and resumes on the same wire with the actual result", async () => {
    const { client, sockets } = setup();
    const fork = vi.fn(() => setup().client);
    const task = createTaskInference({
      current: () => true, voiceAllowed: () => true, primary: client, fork,
      connect: async () => client, planner,
    });
    const view = { app: "Window", window: 4, pid: 12, observation: "first",
      rect: [0, 0, 80, 60], pictureSize: [80, 60], imageSize: [80, 60],
      image: "data:image/jpeg;base64,YQ==", videoPicture: true, text: "old label",
      elements: { "1": [1, 2, 3, 4] } } satisfies NonNullable<Request["view"]>;
    const first: Request = { submissionID: "one", instruction: "Continue", conversation: [],
      en: true, preferences: defaults, guideOnly: false, pixels: true, view };
    const click = { op: "click", index: "1" } as const;
    const during = (sequence: number, data: string): Request => ({
      ...first, freshVisual: true, captureTime: sequence,
      view: { ...view, image: "data:image/jpeg;base64," + data },
      pendingAction: { command: commandSummary(click), revision: 0, sequence },
    });
    const next = async (input: Request, signal = new AbortController().signal) => {
      const results = [];
      for await (const output of (input.pendingAction ? task.replan : task.plan)(input, signal))
        if (output.plan) results.push(output.plan.steps[0]);
      return results;
    };
    try {
      await client.prepare();
      const wire = sockets[0];
      wire.command = JSON.stringify(click);
      expect(await next(first)).toEqual([click]);
      const old = new AbortController();
      wire.command = '{"op":"observe"}';
      expect(await next(during(1, "Yg=="), old.signal)).toMatchObject([{ op: "observe" }]);
      expect(await next(during(2, "Yw=="))).toMatchObject([{ op: "observe" }]);
      old.abort();
      const receipt = confirmed(1, click, view, 147, { dispatch: "sent" }, "device-one");
      // Never settle the last preview call with the *previous* action's result.
      client.acknowledge("one", { command_id: "device-one" });
      expect(wire.readyState).toBe(1);
      expect(wire.sent.filter(p => p.item)).toHaveLength(3);
      wire.command = '{"op":"done","text":"ok"}';
      expect(await next({ ...first, recentCommands: [receipt],
        view: { ...view, observation: "final", image: "data:image/jpeg;base64,ZA==" } }))
        .toMatchObject([{ op: "done" }]);
      expect(fork).not.toHaveBeenCalled();
      expect(sockets).toHaveLength(1);
      const outputs = wire.sent.flatMap(pkt => pkt.item ? [pkt.item] : []);
      expect(outputs.map(o => o.call_id)).toEqual([undefined, "c2", "c3", "c4"]);
      expect(wire.sent.flatMap(pkt => pkt.image ? [pkt.image] : [])).toEqual(["YQ==", "Yg==", "Yw==", "ZA=="]);
      expect(outputs[1].output).toContain("pendingAction");
      expect(outputs[2].output).not.toContain("old label");
      expect(outputs[3].output).toContain("device-one");
      expect(outputs[3].output).toContain("Continue");
      expect(outputs[3].output).not.toContain('"pendingAction":{');
    } finally { task.retire(); client.close(); }
  });

  it("keeps screen and user data out of system instructions and sends only committed frames", async () => {
    const { client, sockets, run } = setup();
    await Promise.all([client.prepare(), client.prepare()]);
    const response = await run(prompt(image("YQ=="), text("draft"), image("Yg==")));
    expect(response).toEqual([{ text: '{"op":"done","text":"ok"}\n', responseID: "r2", tokens: 17 }]);
    expect(sockets).toHaveLength(1);
    const { sent } = sockets[0];
    expect(sent.map(e => e.type)).toEqual([
      "session.update", "input_audio_buffer.append", "input_image_buffer.append", "input_image_buffer.append",
      "input_audio_buffer.commit", "conversation.item.create", "response.create",
    ]);
    expect(JSON.stringify(sent[0])).not.toContain("draft");
    expect(sent[5].item).toMatchObject({ type: "message", role: "user" });
    expect(JSON.parse(sent[5].item!.content![0].text).context).toEqual([{ frame: 1 }, { instruction: "draft" }, { frame: 2 }]);
    expect(sent.filter(s => s.image).map(s => s.image)).toEqual(["YQ==", "Yg=="]);
    client.close();
  });

  it("publishes the actual input fields before planning without accepting unknown fields", async () => {
    const { run, sockets, client } = setup();
    await run(prompt(text("draft")));
    const tools = JSON.parse(JSON.stringify(sockets[0].sent[0])).session.tools;
    const proposal = tools.find((t: { function: { name: string } }) => t.function.name === "propose");
    const { description } = proposal.function.parameters.properties.commands;
    for (const schema of planSchema.shape.steps.element.options) {
      const op = schema.shape.op.value;
      if (!isInput({ op })) continue;
      const fields = Object.keys(schema.shape).filter(key => key !== "op");
      expect(description).toContain(JSON.stringify({ [op]: fields }).slice(1, -1));
    }
    expect(() => parsePlan('{"op":"scroll","target":"other","direction":"down"}')).toThrow();
    expect(() => parsePlan('{"op":"type","text":"hello","target":"other"}')).toThrow();
    client.close();
  });
  it("places the generic command format inside the proposal tool contract on every observation", async () => {
    const { run, sockets, client } = setup();
    await run(prompt(text("draft")));
    const packet = sockets[0].sent.find(item => item.type === "conversation.item.create")!;
    const payload = JSON.parse(packet.item!.content![0].text);
    expect(payload).toMatchObject({
      commands: "commands",
      context: [{ instruction: "draft" }],
      output: { tool: "propose", field: "commands" },
    });
    expect(JSON.parse(JSON.stringify(sockets[0].sent[0])).session.instructions).toContain("propose.commands");
    client.close();
  });

  it("accepts a bound non-acting reply and starts the next decision with complete context", async () => {
    const { run, sockets, client } = setup("text");
    expect(await run()).toMatchObject([{ text: '{"op":"done","text":"ok"}\n', responseID: "r2" }]);
    expect(sockets[0].readyState).toBe(3);
    const compact = vi.fn(() => prompt(text("second")));
    await run(question, new AbortController().signal, "one", compact);
    expect(sockets).toHaveLength(2);
    expect(compact).not.toHaveBeenCalled();
    client.close();
  });

  it("drops retained visual context on a fresh observation of the same submission", async () => {
    const { client, sockets, run } = setup();
    const continuation = vi.fn(() => prompt(text("stale")));
    await run(prompt(image("YQ=="), text("old")));
    for await (const _reply of client.stream(prompt(image("Yg=="), text("current")), false,
        new AbortController().signal, { submissionID: "one", continuation, freshVisual: true })) { /* drain */ }
    expect(continuation).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(2);
    expect(sockets[0].readyState).toBe(3);
    expect(JSON.stringify(sockets[1].sent)).not.toContain("YQ==");
    expect(JSON.stringify(sockets[1].sent)).toContain("Yg==");
    client.close();
  });

  it("restores the desktop checkpoint after eight display commits, a fresh revision and a task change", async () => {
    const { client, sockets } = setup();
    const delta = vi.fn(() => prompt(image("Yg=="), text("continuation")));
    const step = async (submissionID: string, freshVisual?: true) => {
      for await (const _ of client.stream(prompt(image("YQ=="), text("checkpoint")), false,
          new AbortController().signal, { submissionID, displayPlanner: true, desktopOverview: true, continuation: delta, freshVisual })) {
        // The response must be complete before the next visual message.
      }
    };
    try {
      for (let i = 0; i < 8; i++) await step("original");
      expect(delta).toHaveBeenCalledTimes(7);
      expect(sockets).toHaveLength(1);
      await step("original");
      await step("original", true);
      await step("new");
      expect(sockets).toHaveLength(4);
      expect(delta).toHaveBeenCalledTimes(7);
      for (const socket of sockets.slice(1)) {
        expect(JSON.stringify(socket.sent)).toContain("checkpoint");
        expect(JSON.stringify(socket.sent)).not.toContain("continuation");
      }
    } finally { client.close(); }
  });

  it("uses compact context only on the same live submission and drops it on reset", async () => {
    const { client, run, sockets } = setup();
    const continuation = vi.fn(() => prompt(text("continued")));
    await run(question, undefined, "one", continuation);
    await run(question, undefined, "one", continuation);
    await run(question, undefined, "two", continuation);
    client.close();
    await run(question, undefined, "two", continuation);
    expect(continuation).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(2);
    expect(sockets[0].sent.filter(e => e.item).map(e => e.item!.call_id)).toEqual([undefined, "c2", "c3"]);
    expect(sockets[1].sent.find(e => e.item)?.item?.content?.[0].text).toContain("original");
    client.close();
  });

  it.each<Fault>(["mismatched-session", "model", "old-id", "old-call", "malformed", "unknown", "duplicate", "late",
    "extra", "changed", "error", "closed", "binary", "missing-output", "wrong-output", "unfinished-output",
    "text-input", "text-late", "text-different", "text-with-action", "text-prefix", "text-extra"])("rejects %s and closes the exchange", async fault => {
      const { run, sockets } = setup(fault);
      if (fault === "old-id" || fault === "old-call") await run();
      await expect(run()).rejects.toMatchObject({ reason: expect.stringMatching(/format|connection/) });
      expect(sockets[0].readyState).toBe(3);
    });
  it.each(["abort", "revoke", "stop"])("retires a complete proposal before its terminal event on %s", async mode => {
    const { run, sockets, client, deny } = setup("no-final");
    const controller = new AbortController();
    const result = run(question, controller.signal);
    await tick();
    const first = sockets[0];
    expect(first.turns).toBe(1);
    if (mode === "abort") controller.abort();
    if (mode === "stop") client.close();
    if (mode === "revoke") deny();
    first.release!();
    await expect(result).rejects.toBeDefined();
    expect(first.readyState).toBe(3);
    if (mode !== "revoke") expect(first.sent.at(-1)?.type).toBe("response.cancel");
  });

  it("refuses unbound data and oversized images before sending any user content", async () => {
    const { run, sockets, jpeg } = setup();
    await expect(run(prompt({ type: "image_url", image_url: { url: "https://example.test/private" } })))
      .rejects.toMatchObject({ reason: "format" });
    jpeg.mockReturnValueOnce("x".repeat(256001));
    await expect(run(prompt(image("A".repeat(256004))))).rejects.toMatchObject({ reason: "size" });
    expect(sockets.flatMap(s => s.sent).some(e => e.item || e.image)).toBe(false);
  });

  it("accepts a single plain answer only on a verified continuation in the normal planner", async () => {
    const { client, sockets } = setup();
    try {
      await client.prepare();
      const plan = planner(async () => client);
      const view = { app: "Gallery", window: 8, pid: 123, observation: "v1", rect: [0, 0, 120, 80],
        imageSize: [120, 80], text: "1 button Details", elements: { "1": [2, 2, 10, 10] } } satisfies NonNullable<Request["view"]>;
      const request = { instruction: "Show the details and read back the status", submissionID: "a",
        conversation: [], preferences: defaults, guideOnly: false, en: true, view };
      async function read(input: Request) {
        const result = [];
        for await (const part of plan(input, new AbortController().signal)) if (part.plan) result.push(...part.plan.steps);
        return result;
      }
      const socket = sockets[0];
      const click = { op: "click", index: "1" } as const;
      socket.command = JSON.stringify(click);
      expect(await read(request)).toMatchObject([click]);
      socket.fault = "text";
      socket.command = "The status is ready.";
      const sent = confirmed(1, click, view, 147, { dispatch: "sent" });
      const after = { ...view, observation: "v2", text: "1 button Details\n2 label Ready" };
      expect(await read({ ...request, view: after, recentCommands: [sent] }))
        .toEqual([{ op: "done", text: socket.command }]);
      expect(socket.readyState).toBe(3);
    } finally { client.close(); }
  });

  it.each(["wrong turn", "no history", "no delivery", "tool", "multiple", "structured", "command", "control", "size"])(
    "rejects unbound or non-prose assistant output with %s", async mode => {
      const { client, sockets, run } = setup();
      try {
        await run();
        const socket = sockets[0];
        socket.fault = mode === "multiple" ? "text-extra" : "text";
        socket.command = mode === "tool" ? "computer.click(1)" : mode === "structured" ? 'ok {"op":"click"}' :
          mode === "command" ? '{"op":"key","key":"cmd+s"}' : mode === "control" ? "part\u0000two" :
          mode === "size" ? "x".repeat(2001) : "Ready";
        const attempt = async () => {
          const output = [];
          for await (const packet of client.stream(question, false, new AbortController().signal, {
            submissionID: mode === "wrong turn" ? "two" : "one",
            continuation: mode === "no history" ? undefined : () => question,
            allowAssistantText: mode === "no delivery" ? undefined : true,
          })) output.push(packet);
          return output;
        };
        await expect(attempt()).rejects.toMatchObject({ reason: "format" });
      } finally { client.close(); }
    },
  );

  it("feeds the normal planner, never a second dispatcher", async () => {
    const { client, sockets } = setup();
    await client.prepare();
    sockets[0].command = '{"op":"key","key":"cmd+c"}';
    const output = [];
    const plan = planner(async () => client);
    for await (const x of plan({ instruction: "复制", submissionID: "a", conversation: [], preferences: defaults,
      guideOnly: false, en: false }, new AbortController().signal)) output.push(x);
    expect(output.some(item => item.plan?.steps[0]?.op === "key")).toBe(true);
    client.close();
  });
});

const comparison = prompt(text("compare"), image("YQ=="));
const laterImage = { afterMs: 1200, image: "data:image/jpeg;base64,Yg==" };
function readTurn(client: Pick<RealtimeToolModel, "stream">, turn: Partial<LocalTurn>, signal = new AbortController().signal) {
  return client.stream(comparison, false, signal, { submissionID: "watch", ...turn }).next();
}

describe("SideDive duplex input and response ownership", () => {
  it.each(["early user", "late user"])("commits speech and both pictures as one user item: %s", async order => {
    const { client, sockets } = setup(undefined, true);
    await client.prepare();
    const socket = sockets[0];
    const send = socket.send.bind(socket);
    const user = () => socket.packet("conversation.item.created", {
      item: { id: "mic", type: "message", role: "user" },
    });
    socket.send = raw => {
      const event = JSON.parse(raw) as Item;
      if (event.type === "input_audio_buffer.commit") {
        socket.sent.push(event);
        socket.packet("input_audio_buffer.committed", { item_id: "mic" });
      } else send(raw);
    };
    const speech = client.speech();
    const packets = [Buffer.alloc(1280, 4), Buffer.alloc(1280, 9)];
    speech.push(packets[0]);
    await tick();
    if (order === "early user") user();
    speech.push(packets[1]);
    const speechID = speech.seal();
    expect(speechID).toBeTruthy();
    let deliver!: (result: typeof laterImage) => void;
    const output = readTurn(client, { speechID, later: () => new Promise(resolve => { deliver = resolve; }) });
    await tick();
    const before = socket.sent.slice(1);
    expect(before.map(x => x.type)).toEqual([
      "input_audio_buffer.append", "input_audio_buffer.append", "input_image_buffer.append",
    ]);
    expect(before.slice(0, 2).map(x => x.audio)).toEqual(packets.map(p => p.toString("base64")));
    expect(socket.turns).toBe(0);
    deliver(laterImage);
    if (order === "late user") {
      await tick();
      expect(socket.sent.at(-1)?.type).toBe("conversation.item.create");
      expect(socket.turns).toBe(0);
      user();
    }
    expect((await output).value).toMatchObject({ responseID: "r2" });
    expect(socket.sent.slice(4).map(x => x.type)).toEqual([
      "input_image_buffer.append", "input_audio_buffer.commit", "conversation.item.create", "response.create",
    ]);
    expect(socket.sent.filter(e => e.image).map(e => e.image)).toEqual(["YQ==", "Yg=="]);
    const report = socket.sent.find(x => x.item)!.item!;
    expect(report.type).toBe("message");
    expect(JSON.parse(report.content![0].text)).toMatchObject({
      context: [{ instruction: "compare" }, { frame: 1 }, { frame: 2, afterMs: 1200 }],
      media: { frames: 2, spoken: true, afterMs: 1200 },
    });
    client.close();
  });

  it.each(["wrong item", "assistant", "unmatched tool", "duplicate user"])(
    "does not associate a stray %s with a microphone turn", async mode => {
      const { client, sockets } = setup(undefined, true);
      await client.prepare();
      const socket = sockets[0];
      const send = socket.send.bind(socket);
      socket.send = raw => {
        const event = JSON.parse(raw) as Item;
        if (event.type !== "input_audio_buffer.commit") return send(raw);
        socket.packet("input_audio_buffer.committed", { item_id: "audio" });
        const item = mode === "unmatched tool" ? { type: "function_call_output", call_id: "c1", status: "completed" } :
          { type: "message", role: mode === "assistant" ? "assistant" : "user", id: mode === "wrong item" ? "old" : "audio" };
        socket.packet("conversation.item.created", { item });
        if (mode === "duplicate user") socket.packet("conversation.item.created", { item });
      };
      const speech = client.speech();
      speech.push(Buffer.alloc(40, 1));
      await expect(readTurn(client, { speechID: speech.seal() })).rejects.toMatchObject({ reason: "format" });
      expect(socket.turns).toBe(0);
      expect(socket.sent.some(x => x.item)).toBe(false);
      expect(socket.readyState).toBe(3);
    },
  );

  it("does not lend live audio to a stale submission", async () => {
    const { client, sockets } = setup(undefined, true);
    await client.prepare();
    const input = client.speech();
    input.push(Buffer.alloc(640, 1));
    const speechID = input.seal();
    await expect(readTurn(client, { speechID: "unrelated" })).rejects.toMatchObject({ reason: "connection" });
    expect((await readTurn(client, { speechID })).value).toMatchObject({ responseID: "r2" });
    expect(sockets).toHaveLength(1);
    expect(sockets[0].sent.filter(x => x.audio)).toHaveLength(1);
    client.close();
  });

  it.each(["no picture", "no time", "too early", "invalid data", "revoked", "after horizon"])(
    "never asks for a first-frame-only response: %s", async mode => {
      const { client, sockets } = setup();
      await client.prepare();
      let current = true;
      const later = Object.assign(async () => {
        if (mode === "revoked") current = false;
        if (mode === "no picture") return;
        return {
          image: mode === "invalid data" ? "file:///unused" : laterImage.image,
          afterMs: mode === "no time" ? 0 : mode === "too early" ? 120 : mode === "after horizon" ? 21000 : 1200,
        };
      }, { isCurrent: () => current, remainingMs: () => 1000 });
      await expect(readTurn(client, { later })).rejects.toBeDefined();
      const socket = sockets[0];
      expect(socket.turns).toBe(0);
      expect(socket.sent.filter(x => x.type === "input_audio_buffer.commit")).toHaveLength(0);
      expect(socket.readyState).toBe(3);
    },
  );

  it("starts authorized capture while the session warms and guards an uncooperative source on stop", async () => {
    const { client, sockets } = setup();
    let observed: AbortSignal | undefined;
    let release!: (frame: typeof laterImage) => void;
    const later = Object.assign((signal: AbortSignal) => {
      observed = signal;
      expect(sockets[0].turns).toBe(0);
      return new Promise<typeof laterImage>(resolve => { release = resolve; });
    }, { isCurrent: () => true });
    const c = new AbortController();
    const output = readTurn(client, { later }, c.signal);
    await tick();
    expect(sockets[0].sent.at(-1)?.image).toBe("YQ==");
    c.abort();
    await expect(output).rejects.toHaveProperty("name", "AbortError");
    expect(observed?.aborted).toBe(true);
    const before = sockets[0].sent.length;
    release(laterImage);
    await tick();
    expect(sockets[0].sent).toHaveLength(before);
    expect(sockets[0].turns).toBe(0);
    expect(sockets[0].readyState).toBe(3);
  });

  it.each(['{"op":"click","index":"1"}', '{"op":"done","text":"ok","action":"click"}',
    '{"op":"ask","text":"which?"}\n{"op":"key","key":"cmd+v"}', 'plain answer'])(
    "rejects anything except a single structured observation reply: %s", async command => {
      const { client, sockets } = setup();
      await client.prepare();
      sockets[0].command = command;
      await expect(readTurn(client, { later: async () => laterImage, allowAssistantText: true }))
        .rejects.toMatchObject({ reason: "format" });
      expect(sockets[0].readyState).toBe(3);
    },
  );

  it.each(["text", "tool"])("permits one completed ask on a paired %s response", async mode => {
    const { client, sockets } = setup(mode === "text" ? "text" : undefined);
    await client.prepare();
    const command = '{"op":"ask","text":"Which section?"}';
    sockets[0].command = command;
    const output = await readTurn(client, { later: async () => laterImage });
    expect(output.value).toMatchObject({ text: command + "\n", responseID: "r2" });
    client.close();
  });

  it("retires a proposed command before starting a replacement and ignores its late final", async () => {
    const { client, sockets } = setup();
    await client.prepare();
    const first = sockets[0];
    first.fault = "no-final";
    first.command = '{"op":"click","index":"2"}';
    const retired = readTurn(client, {});
    await tick();
    const rejected = expect(retired).rejects.toBeDefined();
    const replacement = readTurn(client, { submissionID: "replacement" });
    first.release!();
    await rejected;
    expect((await replacement).value).toMatchObject({ text: '{"op":"done","text":"ok"}\n' });
    expect(first.sent.at(-1)?.type).toBe("response.cancel");
    expect(sockets).toHaveLength(2);
    client.close();
  });

  it.each(["valid", "wrong fragment", "other call", "other response", "role"])(
    "binds streamed argument fragments to one completed output: %s", async mode => {
      const { client, sockets, run } = setup();
      await client.prepare();
      const socket = sockets[0];
      const packet = socket.packet.bind(socket);
      socket.packet = (type, value: Record<string, unknown> = {}) => {
        if (type === "response.function_call_arguments.done") {
          const item = { type: "function_call", id: "item2", name: "propose", call_id: "c2",
            ...(mode === "role" ? { role: "user" } : {}) };
          packet("response.output_item.added", { response_id: "r2", item });
          packet("conversation.item.created", { item });
          const body = String(value.arguments);
          for (const delta of [body.slice(0, 5), mode === "wrong fragment" ? "bad" : body.slice(5)]) {
            packet("response.function_call_arguments.delta", {
              response_id: mode === "other response" ? "r1" : "r2", item_id: "item2",
              call_id: mode === "other call" ? "c0" : "c2", delta,
            });
          }
        }
        packet(type, value);
      };
      if (mode === "valid") expect(await run()).toMatchObject([{ responseID: "r2" }]);
      else await expect(run()).rejects.toMatchObject({ reason: "format" });
      client.close();
    },
  );
});

class VoiceSocket extends Socket {
  private manual = false;
  private first = "propose";
  constructor(private allowManual = false) { super(); }
  override send(raw: string) {
    const e = JSON.parse(raw);
    if (e.type === "session.update") {
      if (e.session.turn_detection) this.first = e.session.tools[0].function.name;
      else if (!this.allowManual) { this.packet("error"); return; }
      else { this.manual = true; }
      super.send(raw);
    } else if (this.manual) super.send(raw);
    else this.sent.push(e);
  }
  start() {
    this.packet("input_audio_buffer.speech_started", { item_id: "voice" });
    this.packet("conversation.item.created", { item: { type: "message", id: "voice", role: "user" } });
  }
  finish(value: unknown = { op: "done", text: "answer" }, hold = false) {
    this.packet("input_audio_buffer.speech_stopped", { item_id: "voice" });
    this.packet("input_audio_buffer.committed", { item_id: "voice" });
    this.packet("response.created", { response: { id: "native" } });
    const args = { name: this.first, call_id: "first", arguments: JSON.stringify(value) };
    const tool = { type: "function_call", ...args };
    this.packet("response.function_call_arguments.done", { ...args, response_id: "native" });
    const finish = () => this.packet("response.done", {
      response: { id: "native", status: "completed", output: [tool] },
    });
    if (hold) this.release = finish;
    else finish();
  }
}
const firstImage = image("YQ==").image_url.url;

function voicePanel(enabled = true) {
  const prefs = { ...defaults, connection: "realtime" as const, realtimeAudio: enabled };
  const grant = { current: true, microphone: true };
  const sockets: VoiceSocket[] = [];
  const current = () => grant.current;
  const panel = createPanelInference({
    current, preferences: () => prefs, voiceAllowed: () => grant.microphone, resetHistory() {},
    employee: async () => undefined, planner,
    realtime: {
      commitOnTranscript: false, protocol: "qwen-omni-realtime" as const, model, current, open() {
        const s = new VoiceSocket(true);
        sockets.push(s);
        return s as unknown as WebSocket;
      },
    },
  });
  const native = () => sockets.filter(s => s.sent.some(p => p.type === "session.update" &&
    JSON.stringify(p).includes("observe_current") && JSON.stringify(p).includes("server_vad")));
  const speak = () => panel.openVoice({ openSpeech: () => panel.ports.openSpeech?.() }, "microphone");
  return { panel, sockets, prefs, grant, native, speak };
}

describe("Panel microphone connection lifetime", () => {
  it("keeps only an empty live-speech handshake when a navigation lease ends", async () => {
    const sockets: Socket[] = [];
    const panel = createPanelInference({
      current: () => true, preferences: () => defaults, voiceAllowed: () => true, resetHistory() {},
      employee: async () => undefined, planner, duplexVoice: true,
      realtime: { protocol: "qwen-omni-realtime", model, current: () => true, open() {
        const socket = new Socket();
        sockets.push(socket);
        return socket as unknown as WebSocket;
      } },
    });
    try {
      panel.setListening(true);
      panel.ports.prepareRealtime?.("voice");
      await tick();
      panel.ports.endReview?.();
      expect(sockets).toHaveLength(1);
      expect(sockets[0].readyState).toBe(1);
      expect(sockets[0].sent.map(x => x.type)).toEqual(["session.update"]);
      const client = await panel.connect();
      if (!client || !("stream" in client)) throw Error("Missing planner");
      const output = [];
      for await (const event of client.stream(question, false, new AbortController().signal, { submissionID: "actual" })) output.push(event);
      expect(output.length).toBeGreaterThan(0);
      expect(sockets).toHaveLength(1);
      panel.ports.endReview?.();
      expect(sockets[0].readyState).toBe(3);
      panel.ports.prepareRealtime?.("voice");
      await tick();
      panel.setListening(false);
      expect(sockets[1].readyState).toBe(3);
    } finally { panel.ports.endModel?.(); }
  });
  it.each(["mute", "commit"] as const)("uses at most one blank transport across a spoken handoff and %s", async mode => {
    const sockets: Socket[] = [];
    const panel = createPanelInference({
      current: () => true, preferences: () => ({ ...defaults, connection: "realtime", realtimeAudio: true }),
      voiceAllowed: () => true, resetHistory() {}, employee: async () => undefined, planner, duplexVoice: true,
      realtime: { protocol: "qwen-omni-realtime", model, current: () => true, open() {
        const socket = new Socket();
        sockets.push(socket);
        return socket as unknown as WebSocket;
      } },
    });
    try {
      panel.ports.prepareRealtime?.("handoff");
      expect(sockets).toHaveLength(0);
      panel.setListening(true);
      panel.ports.prepareRealtime?.("handoff");
      panel.ports.prepareRealtime?.("handoff");
      await tick();
      if (mode === "commit") panel.ports.prepareRealtime?.("display");
      panel.setListening(false);
      await tick();
      expect(sockets).toHaveLength(1);
      expect(sockets[0].sent.map(event => event.type)).toEqual(["session.update"]);
      expect(sockets[0].readyState).toBe(mode === "commit" ? 1 : 3);
      panel.ports.endReview?.();
      expect(sockets[0].readyState).toBe(3);
    } finally { panel.ports.endModel?.(); }
  });

  it("overlaps an empty transport with a committed capture, releasing it if the capture is cancelled", async () => {
    const sockets: Socket[] = [];
    const panel = createPanelInference({
      current: () => true, preferences: () => defaults, voiceAllowed: () => false, resetHistory() {},
      employee: async () => undefined, planner, duplexVoice: true,
      realtime: { protocol: "qwen-omni-realtime", model, current: () => true, open() {
        const socket = new Socket();
        sockets.push(socket);
        return socket as unknown as WebSocket;
      } },
    });
    try {
      panel.ports.prepareRealtime?.("voice");
      expect(sockets).toHaveLength(0);
      panel.ports.prepareRealtime?.("display");
      panel.ports.prepareRealtime?.("display");
      await tick();
      expect(sockets).toHaveLength(1);
      expect(sockets[0].sent.map(event => event.type)).toEqual(["session.update"]);
      panel.ports.endReview?.();
      expect(sockets[0].readyState).toBe(3);
    } finally { panel.ports.endModel?.(); }
  });

  it("only leases a duplex Qwen planner while a task is active and retires it independently", async () => {
    const sockets: Socket[] = [];
    const panel = createPanelInference({
      current: () => true, preferences: () => defaults, voiceAllowed: () => true, resetHistory() {},
      employee: async () => undefined, planner, duplexVoice: true,
      realtime: { protocol: "qwen-omni-realtime", model, current: () => true, open() {
        const socket = new Socket();
        sockets.push(socket);
        return socket as unknown as WebSocket;
      } },
    });
    try {
      await panel.prepare();
      await panel.warmVoice();
      panel.setListening(true);
      panel.ports.prepareRealtime?.();
      await tick();
      expect(sockets).toHaveLength(0);
      for (const submissionID of ["task1", "task2"]) {
        const client = await panel.connect();
        if (!client || !("stream" in client)) throw Error("Missing planner");
        const output = [];
        for await (const event of client.stream(question, false, new AbortController().signal, { submissionID })) output.push(event);
        expect(output.length).toBeGreaterThan(0);
        expect(sockets.filter(x => x.readyState === 1)).toHaveLength(1);
        panel.ports.endReview?.();
        expect(sockets.filter(x => x.readyState === 1)).toHaveLength(0);
      }
      expect(sockets).toHaveLength(2);
    } finally { panel.ports.endModel?.(); }
  });
  it("warms only an empty VAD channel once listening, then awaits the provider onset for its first image", async () => {
    const { panel, sockets, native, speak } = voicePanel();
    try {
      await panel.prepare();
      await panel.warmVoice();
      expect(sockets).toHaveLength(0);
      panel.setListening(true);
      await tick();
      panel.setListening(true);
      await panel.warmVoice();
      expect(native()).toHaveLength(1);
      for (const s of sockets) expect(s.sent.map(p => p.type)).toEqual(["session.update"]);
      const s = native()[0];
      const input = speak()!;
      input.push(Buffer.alloc(1280, 3));
      input.frame!(firstImage, () => true);
      await tick();
      expect(native()).toEqual([s]);
      expect(s.sent.map(p => p.type)).toEqual(["session.update", "input_audio_buffer.append"]);
      s.start();
      expect(s.sent.at(-1)?.image).toBe("YQ==");
      panel.setListening(false);
      input.push(Buffer.alloc(1280, 4));
      expect(input.seal()).toBeUndefined();
      expect(s.sent.filter(e => e.audio)).toHaveLength(1);
      expect(sockets.every(wire => wire.readyState === 3)).toBe(true);
    } finally { panel.ports.endModel!(); }
  });

  it.each(["opt out", "account", "microphone", "mute"])(
    "does not flush queued media if the handshake outlives the grant: %s", async reason => {
      const { panel, grant, sockets, speak, prefs } = voicePanel();
      try {
        panel.setListening(true);
        const input = speak()!;
        input.push(Buffer.alloc(1280, 7));
        input.frame!(firstImage, () => true);
        if (reason === "account") grant.current = false;
        if (reason === "microphone") grant.microphone = false;
        if (reason === "opt out") prefs.realtimeAudio = false;
        if (reason === "mute") panel.setListening(false);
        await tick();
        expect(input.seal()).toBeUndefined();
        expect(sockets.some(s => s.sent.some(p => p.audio || p.image))).toBe(false);
        expect(speak()).toBeUndefined();
        expect(sockets.every(socket => socket.readyState === 3)).toBe(true);
      } finally { panel.ports.endModel!(); }
    },
  );

  it("never opens an audio session in transcript-only mode", async () => {
    const { panel, native, sockets } = voicePanel(false);
    try {
      panel.setListening(true);
      await tick();
      expect(panel.ports.openSpeech).toBeUndefined();
      expect(native()).toHaveLength(0);
      expect(sockets.some(s => s.sent.some(p => p.audio || p.image))).toBe(false);
    } finally { panel.ports.endModel!(); }
  });

  it("a delayed handshake from a muted session cannot close the next listener", async () => {
    const { panel, sockets, native, speak } = voicePanel();
    try {
      panel.setListening(true);
      const retired = sockets.slice();
      panel.setListening(false);
      panel.setListening(true);
      await tick();
      expect(retired.every(s => s.readyState === 3 && !s.sent.length)).toBe(true);
      const input = speak()!;
      const chunk = Buffer.alloc(1280, 2);
      for (const socket of retired) socket.packet("error");
      input.push(chunk);
      await tick();
      expect(native()).toHaveLength(1);
      expect(native()[0].sent.filter(p => p.audio).map(p => p.audio)).toEqual([chunk.toString("base64")]);
    } finally { panel.ports.endModel!(); }
  });

  it("expires an unused handshake without renewal and consumes a pending handshake only once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { panel, native, speak } = voicePanel();
    try {
      panel.setListening(true);
      await tick();
      const first = native()[0];
      await vi.advanceTimersByTimeAsync(14_900);
      panel.setListening(true);
      await panel.warmVoice();
      await vi.advanceTimersByTimeAsync(100);
      expect(first.readyState).toBe(3);
      await vi.advanceTimersByTimeAsync(45_000);
      expect(native()).toHaveLength(1);
      panel.setListening(false);
      panel.setListening(true);
      const input = speak()!;
      input.push(Buffer.alloc(1280, 1));
      await tick();
      expect(native()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(15_100);
      expect(native()[1].readyState).toBe(1);
      panel.ports.endModel!();
      expect(native()[1].readyState).toBe(3);
    } finally { panel.ports.endModel!(); vi.useRealTimers(); }
  });

  it("reserves a fresh correction handshake, never an old utterance or frame", async () => {
    const { panel, native, speak, prefs } = voicePanel();
    try {
      panel.setListening(true);
      await tick();
      const first = speak()!;
      first.bindSurface!(() => true);
      first.frame!(firstImage, () => true);
      first.push(Buffer.alloc(1280, 5));
      await tick();
      const old = native()[0];
      old.start();
      old.finish();
      const request: Request = { submissionID: "first", fromVoice: true, speechID: first.seal(),
        instruction: "first", conversation: [], preferences: prefs, en: true, guideOnly: false };
      const controller = new AbortController();
      const decisions = [];
      for await (const item of panel.ports.plan(request, controller.signal)) if (item.plan) decisions.push(item.plan);
      expect(decisions).toHaveLength(1);
      expect(old.sent.find(p => p.item)?.item?.call_id).toBe("first");
      await tick();
      expect(native()).toHaveLength(2);
      const fresh = native()[1];
      expect(fresh.sent.map(p => p.type)).toEqual(["session.update"]);
      const next = speak()!;
      first.discard();
      expect(old.readyState).toBe(3);
      old.packet("error");
      const chunk = Buffer.alloc(1280, 8);
      next.push(chunk);
      await tick();
      fresh.start();
      expect(fresh.sent.filter(e => e.audio).map(e => e.audio)).toEqual([chunk.toString("base64")]);
      expect(fresh.sent.some(e => e.image || e.item)).toBe(false);
      next.frame!(laterImage.image, () => true);
      expect(fresh.sent.filter(e => e.image)).toHaveLength(1);
      expect(native()).toHaveLength(2);
    } finally { panel.ports.endModel!(); }
  });
});

describe("Native observation before confirmed text", () => {
  it.each(["ready", "waiting"])("sends only after server speech starts, image %s", async timing => {
    let socket!: VoiceSocket;
    const client = new NativeRealtimeToolModel({ protocol: "qwen-omni-realtime" as const, model, current: () => true,
      open: () => (socket = new VoiceSocket()) as unknown as WebSocket });
    await client.prepare();
    expect(socket.sent.map(e => e.type)).toEqual(["session.update"]);
    expect(JSON.stringify(socket.sent)).not.toContain("read_context");
    const input = client.speech();
    if (timing === "ready") input.frame!(firstImage, () => true);
    input.push(Buffer.alloc(1280, 1));
    await tick();
    expect(socket.sent.some(e => e.image)).toBe(false);
    socket.start();
    if (timing === "waiting") input.frame!(firstImage, () => true);
    expect(socket.sent.at(-1)?.image).toBe("YQ==");
    socket.finish();
    const output = await readTurn(client, { speechID: input.seal(), guideOnly: true });
    expect(output.value).toMatchObject({ responseID: "native", text: '{"op":"done","text":"answer"}\n' });
    expect(socket.sent.map(e => e.type)).toEqual(["session.update", "input_audio_buffer.append", "input_image_buffer.append"]);
    client.close();
  });

  it.each(["no permission", "other image", "same bytes other owner", "unsealed", "action", "context", "no onset"])(
    "cannot release native output with %s", async mode => {
      let socket!: VoiceSocket, permitted = true;
      const client = new NativeRealtimeToolModel({ protocol: "qwen-omni-realtime" as const, model, current: () => true,
        open: () => (socket = new VoiceSocket()) as unknown as WebSocket });
      await client.prepare();
      const input = client.speech();
      input.frame!(mode === "other image" ? laterImage.image : firstImage, () => permitted);
      input.push(Buffer.alloc(1280, 1));
      await tick();
      if (mode !== "no onset") socket.start();
      socket.finish(mode === "action" ? { op: "click", index: "1" } : undefined);
      if (mode === "same bytes other owner") permitted = false;
      await expect(readTurn(client, {
        speechID: mode === "unsealed" ? undefined : input.seal(),
        guideOnly: mode === "no permission" ? undefined : true,
        allowAssistantText: mode === "context" ? true : undefined,
      })).rejects.toBeDefined();
      client.close();
    },
  );

  it.each(["no authority", "candidate action", "ordinary observation"])(
    "automatically selects full planning or a bound direct answer: %s", async mode => {
      let socket!: VoiceSocket;
      const sockets: Socket[] = [];
      const client = new RealtimeToolModel({ protocol: "qwen-omni-realtime" as const, model, current: () => true,
        open() {
          const s = sockets.length ? new Socket() : (socket = new VoiceSocket());
          sockets.push(s);
          return s as unknown as WebSocket;
        },
      });
      const input = client.speech();
      input.frame!(firstImage, () => true);
      input.push(Buffer.alloc(1280, 1));
      await tick();
      socket.start();
      const invalid = mode === "candidate action";
      socket.finish(invalid ? { op: "key", key: "cmd+s" } : undefined, invalid);
      if (invalid) {
        // Tool arguments alone are not a completed response. Once the
        // provider finishes, reject a write before ASR can seal anything.
        expect(socket.readyState).toBe(1);
        socket.release!();
        expect(socket.readyState).toBe(3);
        expect(sockets).toHaveLength(1);
      }
      const speechID = input.seal();
      if (invalid) {
        expect(speechID).toBeUndefined();
        await expect(readTurn(client, {})).rejects.toMatchObject({ reason: "connection" });
        // LiveVoice explicitly releases an unsealable wire before
        // submitting the independent final transcript.
        input.discard();
      }
      const reply = await readTurn(client, {
        speechID, guideOnly: mode === "no authority" ? undefined : true,
      });
      if (mode === "ordinary observation") {
        expect(sockets).toHaveLength(1);
        expect(reply.value).toMatchObject({ responseID: "native" });
      } else {
        expect(sockets).toHaveLength(2);
        expect(reply.value).toMatchObject({ responseID: "r2", text: '{"op":"done","text":"ok"}\n' });
        expect(sockets[1].sent.find(x => x.item)?.item?.content?.[0].text).toContain("compare");
        expect(socket.readyState).toBe(3);
      }
      client.close();
    },
  );

  it("does not fall back to a new decision after interruption", async () => {
    let socket!: VoiceSocket;
    const open = vi.fn(() => (socket = new VoiceSocket()) as unknown as WebSocket);
    const client = new RealtimeToolModel({ protocol: "qwen-omni-realtime" as const, model, current: () => true, open });
    const input = client.speech();
    input.frame!(firstImage, () => true);
    input.push(Buffer.alloc(1280, 1));
    await tick();
    socket.start();
    socket.finish(undefined, true);
    const control = new AbortController();
    const out = readTurn(client, { speechID: input.seal(), guideOnly: true }, control.signal);
    await tick();
    control.abort();
    socket.release!();
    await expect(out).rejects.toHaveProperty("name", "AbortError");
    expect(socket.sent.at(-1)?.type).toBe("response.cancel");
    expect(open).toHaveBeenCalledTimes(1);
    client.close();
  });
});

describe("Read-only imagery during a desktop action", () => {
  it.each(["plain", "passive image"])("acknowledges one pending proposal without generating: %s", async mode => {
    const { client, sockets, run } = setup();
    await client.prepare();
    const s = sockets[0];
    s.command = '{"op":"click","index":"1"}';
    await run();
    if (mode === "passive image") expect(client.observe(firstImage, () => true)).toBe(true);
    const before = s.sent.length;
    const report = { type: "computer.command.results", result: "sent" };
    client.acknowledge("other", report);
    expect(s.sent).toHaveLength(before);
    client.acknowledge("one", report);
    client.acknowledge("one", report);
    await tick();
    expect(s.sent.slice(before)).toMatchObject([
      { type: "conversation.item.create", item: { call_id: "c2", output: JSON.stringify(report) } },
      // This read-only picture has an uncommitted audio carrier. It is
      // cleared once when the session retires, never committed or run.
      ...(mode === "passive image" ? [{ type: "input_audio_buffer.clear" }] : []),
    ]);
    expect(s.readyState).toBe(3);
    expect(sockets).toHaveLength(1);
    await run();
    expect(sockets).toHaveLength(2);
    client.close();
  });
  it("ignores acknowledgements during generation and does not consume a pending microphone turn", async () => {
    const { client, sockets, run } = setup();
    await client.prepare();
    const s = sockets[0];
    s.fault = "no-final";
    const pending = run();
    await tick();
    client.acknowledge("one", { ignored: true });
    expect(s.readyState).toBe(1);
    expect(s.sent.at(-1)?.type).toBe("response.create");
    s.release!();
    await pending;
    const input = client.speech();
    input.push(Buffer.alloc(1280, 10));
    await tick();
    client.acknowledge("one", { ignored: true });
    await expect(readTurn(client, {})).rejects.toMatchObject({ reason: "connection" });
    expect(sockets[1].readyState).toBe(1);
    expect(sockets[1].sent.some(e => e.item)).toBe(false);
    expect(input.seal()).toBeTruthy();
    input.discard();
    client.close();
  });
  it("a delayed receipt cannot close a newer decision and never starts another request", async () => {
    const { client, sockets, run } = setup();
    await client.prepare();
    const old = sockets[0];
    old.command = '{"op":"click","index":"1"}';
    await run();
    old.send = raw => { old.sent.push(JSON.parse(raw)); };
    client.acknowledge("one", { completed: true });
    expect(old.sent.at(-1)?.item?.call_id).toBe("c2");
    await run(question, undefined, "new");
    const fresh = sockets[1];
    expect(old.readyState).toBe(1);
    old.packet("conversation.item.created", { item: {
      type: "function_call_output", call_id: "c2", status: "completed",
    } });
    await tick();
    expect(old.readyState).toBe(3);
    expect(old.turns).toBe(1);
    expect(fresh.readyState).toBe(1);
    expect(fresh.sent.some(e => e.item?.content?.[0].text.includes("completed"))).toBe(false);
    client.close();
  });
  it("never generates on a passive frame and requires an acknowledged current view", async () => {
    const { client, sockets, run } = setup();
    await client.prepare();
    const s = sockets[0];
    expect(client.observe(firstImage, () => true)).toBe(false);
    s.command = '{"op":"click","index":"1"}';
    await run();
    const at = s.sent.length;
    expect(client.observe(firstImage, () => true)).toBe(true);
    expect(client.observe(firstImage, () => true)).toBe(false);
    expect(s.sent.slice(at).map(e => e.type)).toEqual(["input_audio_buffer.append", "input_image_buffer.append"]);
    expect(s.turns).toBe(1);
    s.command = '{"op":"done","text":"ok"}';
    await run(prompt(text("current"), image("Yg==")));
    expect(s.sent.slice(at).map(e => e.type)).toEqual(["input_audio_buffer.append", "input_image_buffer.append",
      "input_image_buffer.append", "input_audio_buffer.commit", "conversation.item.create", "response.create"]);
    const receipt = s.sent.at(-2)!.item!;
    expect(receipt.call_id).toBe("c2");
    expect(JSON.parse(receipt.output!)).toMatchObject({
      context: [{ instruction: "current" }, { frame: 2 }], media: { readOnlyDuringAction: 1, currentFrame: 2 },
    });
    expect(client.observe(firstImage, () => true)).toBe(false);
    client.close();
  });

  it.each(["observer revoked", "different request", "missing final frame", "speech"])(
    "retires the entire uncommitted buffer on %s", async mode => {
      const { client, sockets, run } = setup();
      await client.prepare();
      const s = sockets[0];
      s.command = '{"op":"key","key":"cmd+c"}';
      await run();
      let current = true;
      expect(client.observe(firstImage, () => current)).toBe(true);
      if (mode === "observer revoked") current = false;
      if (mode === "speech") client.speech().discard();
      else await run(mode === "missing final frame" ? question : comparison, undefined, mode === "different request" ? "two" : "one");
      expect(s.readyState).toBe(3);
      expect(s.sent.slice(-2).map(item => item.type)).toEqual([
        "input_image_buffer.append", "input_audio_buffer.clear",
      ]);
      expect(sockets).toHaveLength(2);
      client.close();
    },
  );
});

describe("Native observation followed by approved desktop planning", () => {
  it.each(["provider", "recognizer"])("keeps the VAD interpretation private when %s finishes first", async first => {
    let s!: VoiceSocket;
    const open = vi.fn(() => (s = new VoiceSocket(true)) as unknown as WebSocket);
    const client = new RealtimeToolModel({ protocol: "qwen-omni-realtime" as const, model, current: () => true, open });
    const input = client.speech();
    const surface = vi.fn(() => true);
    input.bindSurface!(surface);
    input.push(Buffer.alloc(1280, 9));
    input.frame!(firstImage, () => true);
    await tick();
    s.start();
    s.finish({ op: "ask", text: "tentative question" }, true);
    surface.mockClear();
    const before = ["session.update", "input_audio_buffer.append", "input_image_buffer.append"];
    if (first === "provider") {
      s.release!();
      // The completed automatic response was already checked against its
      // own surface. No local speech ID or planning turn exists yet.
      expect(surface).toHaveBeenCalled();
      await tick();
      expect(s.sent.map(e => e.type)).toEqual(before);
    }
    const pending = readTurn(client, { speechID: input.seal() });
    if (first === "recognizer") {
      await tick();
      expect(s.sent.map(e => e.type)).toEqual(before);
      s.release!();
    }
    const result = await pending;
    expect(result.value).toMatchObject({ text: s.command + "\n", responseID: "r2" });
    expect(open).toHaveBeenCalledOnce();
    expect(s.sent.map(e => e.type)).toEqual([...before, "session.update", "conversation.item.create",
      "input_audio_buffer.append", "input_image_buffer.append", "input_audio_buffer.commit", "response.create"]);
    expect(s.sent[4].item?.call_id).toBe("first");
    expect(s.sent[4].item?.output).toContain("compare");
    expect(JSON.stringify(s.sent)).not.toContain("tentative question");
    expect(JSON.stringify(s.sent[3])).toContain("observe_current");
    expect(JSON.stringify(s.sent[3])).toContain("待核验");
    client.close();
  });

  it("rotates a draining recognizer before server VAD while retaining only the new PCM", async () => {
    const sockets: VoiceSocket[] = [];
    const client = new RealtimeToolModel({
      protocol: "qwen-omni-realtime" as const, model, current: () => true, open() {
        const s = new VoiceSocket(true);
        sockets.push(s);
        return s as unknown as WebSocket;
      },
    });
    const input = client.speech();
    const before = Buffer.alloc(1280, 10), after = Buffer.alloc(1280, 20);
    input.push(before);
    await tick();
    sockets[0].start();
    input.resume!(true);
    input.push(after);
    input.frame!(firstImage, () => true);
    await tick();
    expect(sockets).toHaveLength(2);
    expect(sockets[0].readyState).toBe(3);
    expect(sockets[1].sent.filter(x => x.audio).map(x => x.audio)).toEqual([after.toString("base64")]);
    sockets[0].finish();
    sockets[1].start();
    sockets[1].finish();
    const output = await readTurn(client, { speechID: input.seal(), guideOnly: true });
    expect(output.value?.responseID).toBe("r2");
    expect(sockets[1].sent.find(x => x.item)?.item?.output).toContain("compare");
    client.close();
  });
  it("an authorized audio-only preview is handed to the full planner with the actual final frame", async () => {
    let s!: VoiceSocket;
    const open = vi.fn(() => (s = new VoiceSocket(true)) as unknown as WebSocket);
    const client = new RealtimeToolModel({ protocol: "qwen-omni-realtime" as const, model, current: () => true, open });
    const input = client.speech();
    input.bindSurface!(() => true);
    input.push(Buffer.alloc(1280, 11));
    await tick();
    s.start();
    s.finish({ op: "done", text: "untrusted preview" });
    expect(s.sent.some(e => e.image)).toBe(false);
    const output = await readTurn(client, { speechID: input.seal() });
    expect(output.value?.responseID).toBe("r2");
    expect(open).toHaveBeenCalledOnce();
    expect(s.sent.find(e => e.item)?.item?.output).toContain("compare");
    expect(s.sent.find(e => e.item)?.item?.output).not.toContain("untrusted preview");
    expect(s.sent.filter(e => e.image).map(e => e.image)).toEqual(["YQ=="]);
    client.close();
  });
  it("hands the original call to the full planner on the same session and retains subsequent receipts", async () => {
    let s!: VoiceSocket;
    const open = vi.fn(() => (s = new VoiceSocket(true)) as unknown as WebSocket);
    const client = new RealtimeToolModel({ protocol: "qwen-omni-realtime" as const, model, current: () => true, open });
    const input = client.speech();
    input.frame!(firstImage, () => true);
    input.push(Buffer.alloc(1280, 1));
    await tick();
    expect(JSON.stringify(s.sent[0])).toContain("observe_current");
    expect(JSON.stringify(s.sent[0])).not.toContain("read_context");
    s.start();
    s.finish({ op: "done", text: "provisional understanding" });
    const speechID = input.seal();
    s.command = '{"op":"click","index":"1"}';
    const issued = await readTurn(client, { speechID });
    expect(issued.value).toMatchObject({ text: s.command + "\n", responseID: "r2" });
    expect(s.sent.filter(e => e.type === "session.update")).toHaveLength(2);
    const receipt = s.sent.find(e => e.item)!.item!;
    expect(receipt.call_id).toBe("first");
    const context = JSON.parse(receipt.output!);
    expect(context.context).toEqual([{ instruction: "compare" }, { frame: 1 }]);
    expect(receipt.output).not.toContain("provisional understanding");
    expect(s.sent.filter(e => e.type === "response.create")).toHaveLength(1);
    input.discard(); // a late recognizer cleanup must not close the transferred wire
    s.command = '{"op":"done","text":"confirmed"}';
    const next = await readTurn(client, { speechID });
    expect(next.value).toMatchObject({ text: s.command + "\n", responseID: "r3" });
    expect(s.sent.filter(e => e.item).map(e => e.item!.call_id)).toEqual(["first", "c2"]);
    expect(open).toHaveBeenCalledTimes(1);
    client.close();
  });

  it("does not retry after the controlled generation has started", async () => {
    let socket!: VoiceSocket;
    const open = vi.fn(() => (socket = new VoiceSocket(true)) as unknown as WebSocket);
    const client = new RealtimeToolModel({ protocol: "qwen-omni-realtime" as const, model, current: () => true, open });
    const input = client.speech();
    input.frame!(firstImage, () => true);
    input.push(Buffer.alloc(320, 1));
    await tick();
    socket.start();
    socket.finish();
    socket.fault = "closed";
    await expect(readTurn(client, { speechID: input.seal() })).rejects.toBeDefined();
    expect(open).toHaveBeenCalledTimes(1);
    expect(socket.sent.filter(e => e.type === "response.create")).toHaveLength(1);
    client.close();
  });
});

describe("Employee endpoint on the panel's realtime connection", () => {
  function microphone(initialCommand?: string) {
    const sockets: Socket[] = [];
    const grant = { current: true, microphone: true, surface: true };
    const options = {
      protocol: "qwen-omni-realtime" as const, model, current: () => grant.current, voiceAllowed: () => grant.microphone,
      open() {
        const s = new Socket();
        if (initialCommand) s.command = initialCommand;
        sockets.push(s);
        return s as unknown as WebSocket;
      },
    };
    const prefs = { ...defaults, connection: "realtime" as const, realtimeAudio: true };
    const panel = createPanelInference({
      current: options.current, preferences: () => prefs, voiceAllowed: options.voiceAllowed, resetHistory() {},
      employee: async () => undefined, planner, realtime: options,
    });
    panel.setListening(true);
    const begin = () => {
      const input = panel.openVoice({ openSpeech: () => panel.ports.openSpeech?.() }, "microphone")!;
      input.bindSurface!(() => grant.surface);
      return input;
    };
    const submit = async (speechID: string, signal = new AbortController().signal) => {
      const q: Request = { submissionID: "one", fromVoice: true, speechID, instruction: "confirmed phrase",
        conversation: [], en: true, preferences: prefs, guideOnly: false, pixels: true,
        view: { app: "Window", window: 4, pid: 12, observation: "current",
          rect: [0, 0, 80, 60], pictureSize: [80, 60], imageSize: [80, 60],
          image: laterImage.image, videoPicture: true, text: "current label", elements: {} },
      };
      const results = [];
      for await (const item of panel.ports.plan(q, signal)) if (item.plan) results.push(item.plan.steps);
      return results;
    };
    return { grant, sockets, prefs, panel, begin, submit };
  }
  const word = Buffer.alloc(1280, 61);
  it("plans a replaceable spoken hypothesis before it commits the microphone item", async () => {
    const { sockets, prefs, panel, begin, submit } = microphone('{"op":"observe"}');
    try {
      const input = begin();
      input.push(word);
      input.frame!(firstImage, () => true);
      await tick();
      const media = sockets.find(socket => socket.sent.some(event => event.audio))!;
      const request: Request = {
        submissionID: "speech-draft", instruction: "find the field", conversation: [],
        en: true, fromVoice: true, guideOnly: false, partialSpeech: true, preferences: prefs, pixels: true,
        view: { app: "Window", pid: 12, window: 4, observation: "", text: "", elements: {},
          rect: [0, 0, 80, 60], pictureSize: [80, 60], imageSize: [80, 60],
          image: firstImage, videoPicture: true },
      };
      const cancelled = new AbortController();
      const stale = panel.ports.planSpeech!(request, cancelled.signal)[Symbol.asyncIterator]().next();
      cancelled.abort();
      await expect(stale).rejects.toThrow();
      const proposals = [];
      for await (const packet of panel.ports.planSpeech!(request, new AbortController().signal))
        proposals.push(packet);
      const preview = sockets.find(socket => socket !== media && socket.turns > 0)!;
      expect(preview.sent.find(event => event.item)?.item?.content?.[0].text).toContain("find the field");
      expect(preview.sent.some(event => event.audio === word.toString("base64"))).toBe(false);
      expect(proposals).toMatchObject([{ speechProposal: { steps: [{ op: "observe" }] } }]);
      expect(proposals.every(item => !item.plan)).toBe(true);
      expect(media.turns).toBe(0);
      expect(media.sent.some(event => event.type === "input_audio_buffer.commit")).toBe(false);
      const id = input.seal("confirmed phrase")!;
      media.command = '{"op":"key","key":"right"}';
      expect(await submit(id)).toMatchObject([[{ op: "key", key: "right" }]]);
      expect(media.turns).toBe(1);
    } finally { panel.ports.endModel!(); }
  });
  it.each([true, false])("commits the formal frame with the utterance before issuing the first response (preview %s)", async preview => {
    const { sockets, panel, begin, submit } = microphone();
    try {
      await tick();
      for (const socket of sockets) expect(socket.sent.map(e => e.type)).toEqual(["session.update"]);
      const input = begin();
      if (preview) input.frame!(firstImage, () => true);
      input.push(word);
      await tick();
      const s = sockets.find(socket => socket.sent.some(e => e.audio))!;
      expect(s.turns).toBe(0);
      expect(s.sent.some(e => e.item)).toBe(false);
      expect(s.sent.slice(1)).toMatchObject([
        { audio: word.toString("base64") }, ...(preview ? [{ image: "YQ==" }] : []),
      ]);
      const id = input.seal("confirmed phrase")!;
      await tick();
      expect(s.turns).toBe(0);
      expect(s.sent.filter(e => e.type === "input_audio_buffer.commit")).toHaveLength(0);
      const beforeSubmit = s.sent.length;
      s.command = '{"op":"key","key":"right"}';
      expect(await submit(id)).toMatchObject([[{ op: "key", key: "right" }]]);
      expect(s.turns).toBe(1);
      expect(s.sent.slice(beforeSubmit).map(e => e.type)).toEqual([
        "input_image_buffer.append", "input_audio_buffer.commit", "conversation.item.create", "response.create",
      ]);
      expect(s.sent.filter(e => e.audio).map(e => e.audio)).toEqual([word.toString("base64")]);
      const report = s.sent.find(e => e.item)!.item!;
      expect(report.type).toBe("message");
      expect(report.content![0].text).toContain("confirmed phrase");
      const currentFrame = preview ? 2 : 1;
      const { media, context } = JSON.parse(report.content![0].text);
      expect(media).toMatchObject({ spoken: true, frames: currentFrame,
        readOnlyDuringSpeech: Number(preview), currentFrame });
      expect(context).toContainEqual({ frame: currentFrame });
      expect(s.sent.flatMap(e => e.image ?? [])).toEqual(preview ? ["YQ==", "Yg=="] : ["Yg=="]);
      input.discard();
      expect(s.readyState).toBe(1);
      panel.ports.acknowledge!("one", { dispatch: "sent" });
      await tick();
      expect(s.sent.at(-1)?.item?.call_id).toBe("c2");
      expect(s.turns).toBe(1);
    } finally { panel.ports.endModel!(); }
  });
  describe.each(["media", "text"])("while waiting for the %s receipt", stage => {
    it.each(["valid receipt", "correction", "stop", "mute", "mute then reopen", "opt-out", "microphone", "surface", "account", "invalid receipt"])(
      "advances only when the receipt matches and the original authorization still holds (%s)", async mode => {
        const { grant, sockets, prefs, panel, begin, submit } = microphone();
        try {
          const input = begin();
          input.push(word);
          input.frame!(firstImage, () => true);
          await tick();
          const s = sockets.find(socket => socket.sent.some(e => e.audio))!;
          const send = s.send.bind(s);
          let release: (() => void) | undefined;
          s.send = raw => {
            const event = JSON.parse(raw) as Item;
            const step = event.type === "input_audio_buffer.commit" ? "media"
              : event.type === "conversation.item.create" ? "text" : undefined;
            if (step !== stage) return send(raw);
            s.sent.push(event);
            const invalid = mode === "invalid receipt";
            if (stage === "text") {
              release = () => s.packet("conversation.item.created", { item: {
                ...event.item, status: "completed",
                ...(invalid ? { content: [{ type: "input_text", text: "different" }] } : {}),
              } });
            } else {
              // A commit with an item id still needs its matching user item.
              s.packet("input_audio_buffer.committed", { item_id: stage });
              release = () => s.packet("conversation.item.created", { item: {
                type: "message", role: "user", id: invalid ? "wrong" : stage,
              } });
            }
          };
          const stop = new AbortController();
          const pending = submit(input.seal("confirmed phrase")!, stop.signal);
          await tick();
          expect(release).toBeDefined();
          expect(s.turns).toBe(0);
          expect(s.sent.some(e => e.item)).toBe(true);
          expect(s.sent.some(e => e.image === "Yg==")).toBe(true);
          const count = s.sent.length;
          if (mode === "correction") begin();
          if (mode === "stop") stop.abort();
          if (mode === "mute") panel.setListening(false);
          if (mode === "mute then reopen") {
            panel.setListening(false);
            panel.setListening(true);
          }
          if (mode === "opt-out") prefs.realtimeAudio = false;
          if (mode === "microphone") grant.microphone = false;
          if (mode === "surface") grant.surface = false;
          if (mode === "account") grant.current = false;
          release!();
          if (mode === "valid receipt") {
            expect(await pending).toMatchObject([[{ op: "done", text: "ok" }]]);
            expect(s.turns).toBe(1);
            return;
          }
          const result = await pending.catch(error => {
            if (error.name !== "AbortError" && !["format", "connection"].includes(error.reason)) throw error;
            return [];
          });
          expect(result).toEqual([]);
          expect(s.readyState).toBe(3);
          expect(s.sent).toHaveLength(count);
          expect(sockets.filter(other => other !== s).flatMap(other => other.sent)
            .filter(e => e.item || e.image || e.audio === word.toString("base64"))).toEqual([]);
        } finally { panel.ports.endModel!(); }
      },
    );
  });
  it.each([true, false])("does not drop a bound voice item to repair malformed JSON (bound %s)", async bound => {
    const sockets: Socket[] = [];
    const client = new RealtimeToolModel({
      protocol: "qwen-omni-realtime" as const, model, commitOnTranscript: true, current: () => true, voiceAllowed: () => true,
      open() {
        const socket = new Socket(sockets.length ? undefined : "malformed");
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });
    try {
      const input = bound ? client.speech() : undefined;
      input?.push(word);
      const plan = planner(async () => client);
      const request: Request = {
        submissionID: "one", fromVoice: true, speechID: input?.seal("confirmed phrase"),
        instruction: "confirmed phrase", en: true, conversation: [], preferences: defaults, guideOnly: false,
      };
      const submit = async () => {
        const steps = [];
        for await (const item of plan(request, new AbortController().signal))
          if (item.plan) steps.push(...item.plan.steps);
        return steps;
      };
      if (bound) {
        await expect(submit()).rejects.toMatchObject({ reason: "format" });
        expect(sockets).toHaveLength(1);
      } else {
        // A transcript-only request has no one-use media item to preserve.
        expect(await submit()).toMatchObject([{ op: "done", text: "ok" }]);
        expect(sockets).toHaveLength(2);
      }
    } finally { client.close(); }
  });
  it.each(["cancel", "account", "mute", "surface", "opt-out", "permission", "disconnect"])(
    "discards all unconfirmed media without generating a proposal on %s", async mode => {
      const { grant, sockets, prefs, panel, begin } = microphone();
      try {
        const source = begin();
        source.push(word);
        source.frame!(firstImage, () => true);
        await tick();
        const s = sockets.find(socket => socket.sent.some(e => e.audio))!;
        if (mode === "cancel") source.discard();
        if (mode === "account") grant.current = false;
        if (mode === "permission") grant.microphone = false;
        if (mode === "surface") grant.surface = false;
        if (mode === "mute") panel.setListening(false);
        if (mode === "opt-out") prefs.realtimeAudio = false;
        if (mode === "disconnect") s.close();
        source.push(word);
        expect(source.seal()).toBeUndefined();
        await tick();
        expect(s.sent.filter(e => e.audio === word.toString("base64"))).toHaveLength(1);
        expect(s.sent.filter(e => e.item)).toHaveLength(0);
        expect(s.turns).toBe(0);
      } finally { panel.ports.endModel!(); }
    },
  );

  it("invalidates an old recognizer segment on correction, with no PCM or preview replay", async () => {
    const { sockets, panel, begin, submit } = microphone();
    try {
      const input = begin();
      input.push(word);
      input.frame!(firstImage, () => true);
      await tick();
      const old = sockets.find(socket => socket.sent.some(e => e.audio))!;
      input.resume!(true);
      const correction = Buffer.alloc(1280, 33);
      input.push(correction);
      input.frame!(laterImage.image, () => true);
      await tick();
      const fresh = sockets.find(socket => socket.sent.some(e => e.audio) && socket !== old)!;
      expect(old.readyState).toBe(3);
      expect(old.sent.some(e => e.item)).toBe(false);
      expect(fresh.sent.filter(e => e.audio === word.toString("base64") || e.image === "YQ==")).toHaveLength(0);
      expect(fresh.sent.some(e => e.audio === correction.toString("base64"))).toBe(true);
      fresh.command = '{"op":"key","key":"left"}';
      expect(await submit(input.seal("confirmed phrase")!)).toMatchObject([[{ op: "key", key: "left" }]]);
    } finally { panel.ports.endModel!(); }
  });
  it("never accepts a final from an earlier utterance or a delayed completion after Stop", async () => {
    const { sockets, panel, begin, submit } = microphone();
    try {
      const old = begin();
      old.push(word);
      const stale = old.seal("old")!;
      const input = begin();
      input.push(word);
      await tick();
      const fresh = sockets.find(socket => socket.sent.some(e => e.audio) && socket.readyState === 1)!;
      const id = input.seal("confirmed phrase")!;
      await expect(submit(stale)).rejects.toMatchObject({ reason: "connection" });
      fresh.fault = "no-final";
      fresh.command = '{"op":"key","key":"up"}';
      const stop = new AbortController();
      const pending = submit(id, stop.signal).catch(() => []);
      await tick();
      expect(fresh.turns).toBe(1);
      stop.abort();
      fresh.release!();
      expect(await pending).toEqual([]);
      expect(fresh.readyState).toBe(3);
    } finally { panel.ports.endModel!(); }
  });
  it("refuses a sealed ID after the user clears it, even if the next text has the same words", async () => {
    const { panel, begin, sockets, submit } = microphone();
    try {
      const input = begin();
      input.push(word);
      await tick();
      const id = input.seal("confirmed phrase")!;
      input.discard();
      await expect(submit(id)).rejects.toMatchObject({ reason: "connection" });
      expect(sockets.flatMap(s => s.sent.filter(e => e.item))).toHaveLength(0);
    } finally { panel.ports.endModel!(); }
  });
  it.each([0, 2])("retains a single media item with %i formal pictures", async count => {
    const s = new Socket();
    const client = new RealtimeToolModel({
      protocol: "qwen-omni-realtime" as const, model, commitOnTranscript: true, current: () => true, voiceAllowed: () => true,
      open: () => s as unknown as WebSocket,
    });
    try {
      const input = client.speech();
      input.bindSurface!(() => true);
      input.push(word);
      input.frame!(image("Yw==").image_url.url, () => true);
      await tick();
      const speechID = input.seal("confirmed phrase")!;
      const images = [image("YQ=="), image("Yg==")].slice(0, count);
      const messages = prompt(text("confirmed phrase"), ...images);
      const output = await client.stream(messages, false, new AbortController().signal,
        { submissionID: "one", speechID }).next();
      expect(output.value?.responseID).toBe("r2");
      expect(s.sent.flatMap(e => e.image ?? [])).toEqual(["Yw==", ...images.map(i => i.image_url.url.split(",")[1])]);
      expect(s.sent.filter(e => e.type === "input_audio_buffer.commit")).toHaveLength(1);
      expect(s.sent.slice(-3).map(e => e.type)).toEqual([
        "input_audio_buffer.commit", "conversation.item.create", "response.create",
      ]);
      const { media } = JSON.parse(s.sent.at(-2)!.item!.content![0].text);
      expect(media.frames).toBe(count + 1);
      expect(media.currentFrame).toBe(count ? count + 1 : undefined);
      expect(media.currentFrameAfterReport).toBeUndefined();
    } finally { client.close(); }
  });
  it.each([true, false])("streams changing frames throughout speech and numbers the final picture (shared %s)", async shared => {
    const s = new Socket();
    const open = vi.fn(() => s as unknown as WebSocket);
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    const client = new RealtimeToolModel({
      protocol: "qwen-omni-realtime", model, commitOnTranscript: true, current: () => true, voiceAllowed: () => true, open,
    });
    const observed = Array.from({ length: 7 }, (_, index) => Buffer.from(`view ${index}`).toString("base64"));
    const superseded = image("YQ==").image_url.url;
    const sentImages = () => s.sent.flatMap(event => event.image ?? []);
    try {
      const input = client.speech();
      input.bindSurface!(() => true);
      await tick();
      input.frame!(image(observed[0]).image_url.url, () => true);
      expect(sentImages()).toEqual([]);
      input.push(word);
      for (const encoded of observed.slice(1)) {
        now += 900;
        input.frame!(superseded, () => true);
        now += 50;
        input.frame!(image(encoded).image_url.url, () => true);
        expect(sentImages()).not.toContain(encoded);
        now += 50;
        input.push(word);
      }
      now += 1000;
      input.frame!(image(observed.at(-1)!).image_url.url, () => true);
      expect(sentImages()).toEqual(observed);
      expect(s.sent.some(event => event.type === "input_audio_buffer.commit" || event.item)).toBe(false);
      expect(s.turns).toBe(0);

      const final = shared ? observed.at(-1)! : "Yg==";
      const speechID = input.seal("confirmed phrase")!;
      const messages = prompt(text("confirmed phrase"), image(final));
      const result = await client.stream(messages, false, new AbortController().signal,
        { submissionID: "one", speechID }).next();
      expect(result.value?.responseID).toBe("r2");
      expect(open).toHaveBeenCalledOnce();
      expect(sentImages()).toEqual(shared ? observed : [...observed, final]);
      expect(s.sent.filter(event => event.type === "input_audio_buffer.commit")).toHaveLength(1);
      const report = JSON.parse(s.sent.find(event => event.item)!.item!.content![0].text);
      const currentFrame = observed.length + Number(!shared);
      expect(report.context).toContainEqual({ frame: currentFrame });
      expect(report.media).toMatchObject({ spoken: true, frames: currentFrame,
        currentFrame, readOnlyDuringSpeech: currentFrame - 1 });
    } finally { clock.mockRestore(); client.close(); }
  });
  it("keeps the later frame indexed after the authorized spoken preview in a timed comparison", async () => {
    const s = new Socket();
    const client = new RealtimeToolModel({
      protocol: "qwen-omni-realtime" as const, model, commitOnTranscript: true, current: () => true, voiceAllowed: () => true,
      open: () => s as unknown as WebSocket,
    });
    try {
      const source = client.speech();
      source.bindSurface!(() => true);
      source.push(word);
      source.frame!(image("Yw==").image_url.url, () => true);
      await tick();
      const speechID = source.seal("compare")!;
      const result = await readTurn(client, { speechID, later: async () => laterImage, guideOnly: true });
      expect(result.value?.responseID).toBe("r2");
      const report = JSON.parse(s.sent.find(e => e.item)!.item!.content![0].text);
      expect(report.context).toEqual([{ instruction: "compare" }, { frame: 2 }, { frame: 3, afterMs: 1200 }]);
      expect(report.media).toMatchObject({ frames: 3, readOnlyDuringSpeech: 1, currentFrame: 3 });
      expect(report.media.currentFrameAfterReport).toBeUndefined();
      expect(s.sent.slice(-5).map(e => e.type)).toEqual([
        "input_image_buffer.append", "input_image_buffer.append", "input_audio_buffer.commit",
        "conversation.item.create", "response.create",
      ]);
    } finally { client.close(); }
  });
});
