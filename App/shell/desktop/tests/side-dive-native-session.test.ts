import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SideDiveSession } from "../src/main/side-dive/session.js";
import { SideDivePreferencesStore, dialogueLimit } from "../src/main/side-dive/preferences.js";
import { EventEmitter } from "node:events";
import { describe, it, expect, vi } from "vitest";
import { NativeCommands, oldestCaptureAgeMs } from "../src/main/side-dive/native-commands.js";
import { NativeSession } from "../src/main/side-dive/native-session.js";
import { NativeVoiceWork } from "../src/main/side-dive/native-work.js";
import { LiveVoice } from "../src/main/side-dive/voice.js";
import type { NativeBootstrap } from "../src/main/side-dive/native-context.js";
import { ModelError } from "../src/main/model-platform/error.js";
import { sideDiveModel } from "../src/main/side-dive/managed-model.js";
import { defaults } from "../src/main/side-dive/contract.js";
import type { DesktopObservation } from "../src/main/side-dive/desktop-vision.js";
import type { AppUpdate } from "../src/main/side-dive/app-events.js";
import type { RealtimeConnection, ModelAccess } from "../src/main/model-platform/managed-model.js";
vi.mock("electron", () => ({ BrowserWindow: vi.fn(), nativeImage: {} }));

function view(): DesktopObservation {
  const layout = {
    generation: 1,
    revision: 1,
    captureTime: 50,
    activeDisplayID: 7,
    size: [960, 640] as const,
    displays: [
      {
        displayID: 7,
        role: "main" as const,
        bounds: [0, 0, 960, 640] as const,
        imageRect: [0, 0, 960, 640] as const,
        available: true,
      },
    ],
  };
  return {
    image: "data:image/jpeg;base64,AA",
    layout,
    currentLayout: () => layout,
    current: () => true,
    boundary: { inputRevision: 5, keysDown: false, buttonsDown: false },
  };
}
const move = { type: "computer.move", x: { absolute: 480 }, y: { absolute: 320 } };
const click = { type: "computer.click", button: "left" };
const ready = (id: string, command: object): AppUpdate => ({
  op: "ready",
  command_id: id,
  input_video_capture_ntp_ms: 0,
  command: { ...command },
});
const batch = (seq: number, ...updates: AppUpdate[]) => ({ type: "computer.commands", batch_seq: seq, updates });
const frame = view();
const call = (call_id: string, args: unknown = { name: "Example Writer" }) =>
  ({ type: "tool.call", call_id, name: "open_app", arguments: args, input_video_capture_ntp_ms: 0 });
describe("native desktop command boundary", () => {
  it("rejects only dependent gestures on a held boundary, including early retries and late old frames", () => {
    const q = new NativeCommands(frame, true);
    const held = { ...frame, boundary: { ...frame.boundary, keysDown: true, inputRevision: 6 } };
    const released = { ...frame, layout: { ...frame.layout, captureTime: 52 },
      boundary: { ...held.boundary, keysDown: false, inputRevision: 7 } };
    q.accept(batch(1, ready("mouse", move), ready("click", click)), frame);
    q.accept(batch(2, ready("label", { type: "computer.label", at: [10, 20], text: "answer" })), frame);
    expect(q.expired(held)?.entries.map(e => e.ids)).toEqual([["mouse"], ["click"]]);
    expect(q.expired(held)).toBeUndefined();
    expect(q.take(held)?.ids).toEqual(["label"]);
    expect(q.acceptTool(call("early"), held, true, true)).toBe("user_input_changed");
    q.accept(batch(3, { op: "begin", command_id: "partial", command_type: "computer.text" }), held);
    q.published(released, Date.now());
    q.accept(batch(4, ready("partial", { type: "computer.text", text: "old" })), released);
    expect(q.expired(released)?.entries.map(e => e.ids)).toEqual([["partial"]]);
    q.published(released, Date.now());
    expect(q.needsPicture).toBe(true);
    const now = Date.now();
    q.published({ ...released, layout: { ...released.layout, captureTime: 53 } }, now);
    expect(q.needsPicture).toBe(false);
    expect(q.acceptTool({ ...call("before"), input_video_capture_ntp_ms: now + 2208988800000 - 50 },
      released, true, true)).toBe("stale_observation");
    expect(q.acceptTool(call("new"), released, true, true)).toBeUndefined();
    expect(q.take(released)?.toolCallID).toBe("new");
  });

  it("keeps withdrawal, shape validation and real input coordinates strict for memory sessions", () => {
    const q = new NativeCommands(frame, true);
    const label = { type: "computer.label", at: [15, 660], text: "answer" };
    expect(q.accept(batch(1, ready("bad", { ...label, text: "" })), frame, undefined, true)?.invalid).toBe("bad");
    expect(q.accept(batch(2, ready("outside", { ...move, x: { absolute: 970 } })), frame, undefined, true)?.invalid).toBe("outside");
    q.accept(batch(3, ready("gone", label)), frame);
    q.accept(batch(4, { op: "cancelled", command_id: "gone" }), frame);
    expect(q.available).toBe(false);
    q.accept(batch(5, ready("current", label)), frame);
    expect(q.take(frame)?.command).toMatchObject({ op: "mark", shape: label });
  });
  it("preserves the wire order and independent identity of application calls and gesture batches", () => {
    const q = new NativeCommands(frame);
    q.accept(batch(1, ready("first", move)), frame);
    expect(q.acceptTool(call("first"), frame, true, true)).toBeUndefined();
    q.accept(batch(2, ready("last", click)), frame);
    expect(q.take(frame)).toMatchObject({ ids: ["first"] });
    expect(q.take(frame)).toMatchObject({ toolCallID: "first", command: { op: "open_app", name: "Example Writer" } });
    expect(q.take(frame)).toMatchObject({ ids: ["last"] });
    expect(q.acceptTool(call("first"), frame, true, true)).toBe("duplicate");
    expect(q.available).toBe(false);
  });
  it("checks the current input boundary on delivery and respects a later stop", () => {
    const q = new NativeCommands(frame);
    q.acceptTool(call("a"), frame, true, true);
    expect(() => q.take({ ...frame, boundary: { ...frame.boundary!, inputRevision: 6 } })).toThrow();
    q.acceptTool(call("b"), frame, true, true);
    const entry = q.take(frame)!;
    q.accept(batch(1, ready("stop", { type: "computer.stop" })), frame);
    expect(q.current(entry)).toBe(false);
    expect(q.take(frame)?.command.op).toBe("stop");
  });
  it("checks application calls against the new utterance after takeover without rejecting a fresh call", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(50_000);
    try {
      const q = new NativeCommands(frame);
      const from = (id: string, ms: number) => ({ ...call(id), input_video_capture_ntp_ms: 2_208_988_800_000 + ms });
      clock.mockReturnValue(51_000);
      q.resumeAfterTakeover();
      clock.mockReturnValue(51_200);
      expect(q.acceptTool(from("old", 50_999), frame, true, true)).toBe("stale_observation");
      expect(q.available).toBe(false);
      expect(q.acceptTool(from("new", 51_000), frame, true, true)).toBeUndefined();
      expect(q.take(frame)).toMatchObject({ toolCallID: "new" });
    } finally {
      clock.mockRestore();
    }
  });
  it("refuses unnegotiated, stale, pre-speech, malformed and conflicting calls without advancing batch_seq", () => {
    const q = new NativeCommands(frame);
    expect(q.acceptTool(call("a"), frame, true, false)).toBe("unsupported_tool");
    expect(q.acceptTool(call("b"), frame, false, true)).toBe("before_input");
    expect(q.acceptTool(call("b"), frame, true, true)).toBe("duplicate");
    expect(q.acceptTool({ ...call("c"), name: "other" }, frame, true, true)).toBe("unsupported_tool");
    expect(q.acceptTool({ ...call("d"), input_video_capture_ntp_ms: 3 }, frame, true, true)).toBe("stale_observation");
    expect(q.acceptTool(call("e"), { ...frame, current: () => false }, true, true)).toBe("stale_observation");
    for (const [i, args] of [null, [], {}, { name: "-a" }, { name: "file:///a" }, { name: "/a/b" },
         { name: "Example", op: "click" }, { name: "Example", args: [] }].entries())
      expect(q.acceptTool(call("invalid" + i, args), frame, true, true)).toBe("invalid_arguments");
    q.accept(batch(1, ready("hold", { type: "computer.hold", key: "shift" })), frame);
    expect(q.acceptTool(call("hold"), frame, true, true)).toBe("unfinished_gesture");
    expect(q.available).toBe(false);
  });
  it.each(["computer.clear", "computer.annotations.clear"])("decodes %s as overlay-only clear", type => {
    const q = new NativeCommands(frame);
    q.accept(batch(1, ready("clear", { type })), frame);
    expect(q.take(frame)).toMatchObject({ command: { op: "clear" }, ids: ["clear"] });
    expect(q.available).toBe(false);
    expect(() => q.accept(batch(2, ready("bad", { type, x: 4 })), frame)).toThrow();
  });
  it("never skips an unsupported action inside a dependent batch", () => {
    const q = new NativeCommands(frame);
    expect(q.accept(batch(1, ready("x", {type: "computer.extension"}), ready("c", click)), frame,
      undefined, true)).toEqual({ ids: ["x", "c"], invalid: "x" });
    expect(q.available).toBe(false);
    expect(() => q.accept(batch(2, ready("stop", { type: "computer.stop", invalid: true }),
      ready("m", move)), frame, undefined, true)).toThrow();
  });
  it("declines malformed standalone inputs without carrying a failed movement into a click", () => {
    const q = new NativeCommands(frame);
    q.accept(batch(1, ready("valid", move)), frame);
    expect(q.take(frame)?.command.op).toBe("move");
    for (const [index, command] of [
      { ...move, x: { absolute: 960 } }, click, { type: "computer.press" },
      { type: "computer.line", from: [25, 25], to: [25, 25] },
      { type: "computer.label", text: "test", at: [90, 665] },
    ].entries()) {
      const id = String(index);
      expect(q.accept(batch(index + 2, ready(id, command)), frame, undefined, true)).toEqual({ ids: [id], invalid: id });
      expect(q.available).toBe(false);
    }
    q.accept(batch(7, ready("valid2", move)), frame, undefined, true);
    expect(q.take(frame)?.ids).toEqual(["valid2"]);
    expect(() => q.accept(batch(9, ready("gap", move)), frame, undefined, true)).toThrow();
  });
  it("rejects a complete expired sequence only on a fresh stable boundary", () => {
    const q = new NativeCommands(frame);
    const fresh = { ...frame, boundary: { ...frame.boundary!, inputRevision: 6 } };
    q.accept(batch(1, ready("old", move), ready("press", click)), frame);
    q.acceptTool(call("late"), frame, true, true);
    expect(q.expired(frame)).toBeUndefined();
    expect(q.expired({ ...fresh, boundary: { ...fresh.boundary, buttonsDown: true } })).toBeUndefined();
    expect(q.expired(fresh)).toMatchObject({ reason: "user_input_changed",
      entries: [{ ids: ["old"] }, { ids: ["press"] }, { toolCallID: "late" }] });
    expect(q.available).toBe(false);
    q.accept(batch(2, ready("old", move)), fresh);
    expect(q.available).toBe(false);
    q.accept(batch(3, ready("new", move)), fresh);
    expect(q.take(fresh)?.ids).toEqual(["new"]);
  });
  it("expires old in-session updates without rejecting a new proposal or admitting pre-roll", () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      const q = new NativeCommands(frame);
      const old = (id: string) => ({ ...ready(id, move), input_video_capture_ntp_ms: start + 2_208_988_800_000 });
      clock.mockReturnValue(start + 11_000);
      expect(q.declineBeforeInput(batch(1, old("before")))).toEqual(["before"]);
      expect(q.awaitingBoundary).toBe(false);
      q.accept(batch(2, old("expired"), ready("dependent", click)), frame);
      expect(q.expired(frame)).toMatchObject({ reason: "stale_observation",
        entries: [{ ids: ["expired"] }, { ids: ["dependent"] }] });
      q.accept(batch(3, old("expired"), ready("fresh", move)), frame);
      expect(q.expired(frame)).toBeUndefined();
      expect(q.take(frame)?.ids).toEqual(["fresh"]);
      expect(q.take(frame)).toBeUndefined();
    } finally { clock.mockRestore(); }
  });

  it("binds a fragmented text proposal to its first picture and never times out an idle stream", () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      const q = new NativeCommands(frame);
      const newer = { ...frame, boundary: { ...frame.boundary!, inputRevision: 6 } };
      q.accept(batch(1, { op: "begin", command_id: "t", command_type: "computer.text" }), frame);
      clock.mockReturnValue(start + 8000);
      q.accept(batch(2, { op: "delta", command_id: "t", field: "text", append: "a" }), newer);
      clock.mockReturnValue(start + 11000);
      expect(q.stalled).toBe(false);
      q.accept(batch(3, ready("t", { type: "computer.text", text: "abc" })), newer);
      expect(q.expired(newer)).toMatchObject({ reason: "user_input_changed", entries: [{ ids: ["t"] }] });
      clock.mockReturnValue(start + 1000000);
      expect(q.stalled).toBe(false);
      q.accept(batch(4, { op: "begin", command_id: "unfinished", command_type: "computer.text" }), newer);
      clock.mockReturnValue(start + 1010001);
      q.accept(batch(5, ready("t", { type: "computer.text", text: "abc" })), newer);
      expect(q.stalled).toBe(true);
    } finally { clock.mockRestore(); }
  });

  it("keeps coordinates and cancels the dependent click before release", () => {
    const q = new NativeCommands(frame);
    q.accept(batch(1, ready("m", move), ready("c", click)), frame);
    const item = q.take(frame)!;
    expect(item.command).toMatchObject({ op: "move", x: 480, y: 320 });
    q.accept(batch(2, { op: "cancelled", command_id: "m" }), frame);
    expect(q.current(item)).toBe(false);
    expect(q.take(frame)).toBeUndefined();
  });
  it("binds ready and release to the same grid and preserves all gesture ids", () => {
    const q = new NativeCommands(frame);
    q.accept(batch(1, ready("m", move), ready("d", { type: "computer.drag", button: "left" })), frame);
    q.take(frame);
    expect(q.available).toBe(false);
    q.accept(batch(2, ready("e", { ...move, x: { relative: 5 } }), ready("r", { type: "computer.release" })), frame);
    expect(q.take(frame)).toMatchObject({
      ids: ["d", "e", "r"],
      command: { op: "drag", from: [480, 320], to: [485, 320] },
    });
  });
  it("keeps native mouse down and up atomic even without an intermediate move", () => {
    const q = new NativeCommands(frame);
    q.accept(batch(1, ready("m", move), ready("d", { type: "computer.drag", button: "left" })), frame);
    expect(q.take(frame)?.command.op).toBe("move");
    expect(q.available).toBe(false);
    q.accept(batch(2, ready("up", {type:"computer.release"})), frame);
    expect(q.take(frame)).toMatchObject({ ids: ["d", "up"], command: {op:"click", x:480, y:320, button:"left"} });
  });
  it("never replays a terminal command", () => {
    const q = new NativeCommands(frame);
    const c = ready("t", { type: "computer.text", text: "once" });
    q.accept(batch(1, c), frame);
    expect(q.take(frame)?.command).toMatchObject({ op: "type", text: "once" });
    q.accept(batch(2, c), frame);
    expect(q.take(frame)).toBeUndefined();
  });
  it("accepts actual primary-colour labels and a recent NTP tick", () => {
    const q = new NativeCommands(frame);
    q.accept(
      batch(1, {
        ...ready("a", {
          type: "computer.label",
          text: "ready",
          at: [80, 90],
          style: { color: "primary", text_style: "title1" },
        }),
        input_video_capture_ntp_ms: Date.now() + 2208988800000,
      }),
      frame,
    );
    expect(q.take(frame)?.command).toMatchObject({ op: "mark", shape: { at: [80, 90], text: "ready" } });
  });
  it("rejects a stale picture, a downscaled raster, lost sequence or takeover", () => {
    expect(() =>
      new NativeCommands(frame).accept(batch(1, { ...ready("a", move), input_video_capture_ntp_ms: 400 }), frame),
    ).toThrow();
    expect(() => new NativeCommands(frame).accept(batch(1, ready("a", move)), frame, [360, 240])).toThrow();
    expect(() => new NativeCommands(frame).accept(batch(2, ready("a", move)), frame)).toThrow();
    const q = new NativeCommands(frame);
    q.accept(batch(1, ready("a", move)), frame);
    expect(() => q.take({ ...frame, boundary: { inputRevision: 6 } })).toThrow();
  });
  it("uses a distinct managed connection, with no fallback", () => {
    const model = { id: "one", apiModelId: "sd-fast", name: "Native", realtimeProtocol: "skydive-native" };
    const result = sideDiveModel({
      config: {
        agents: [{ id: "a" }],
        systemModels: { sky_dive_model_id: model },
        modelProxy: { baseUrl: "http://127.0.0.1:31472" },
      },
      agentId: "a",
    } as unknown as ModelAccess);
    expect(result.native?.protocol).toBe("skydive-native");
    expect(result.chat).toBeUndefined();
    expect(result.realtime).toBeUndefined();
  });
  it("opens a fresh peer for a typed request after a rejected grant, sending the text only once", async () => {
    const events: object[] = [{ type: "session.created", session: { id: "s" } }];
    const append = vi.fn(async (message: { type: string; event_id: string }) => {
      events.push({ type: "input.accepted", client_event_id: message.event_id }, batch(1, ready("first", move)));
    });
    const make = vi.fn(() => ({
      offer: async () => "offer", answer: vi.fn(), image: vi.fn(), audio: vi.fn(), close: vi.fn(),
      poll: async () => ({ failed: false, messages: events.splice(0).map(e => JSON.stringify(e)) }),
      send: append,
    }));
    const socket = Object.assign(new EventEmitter(), {
      resume() {}, terminate: vi.fn(),
      send() { socket.emit("message", Buffer.from(JSON.stringify({ type: "skydive.answer", sdp: "ok" })), false); },
    });
    const open = vi.fn().mockRejectedValueOnce(new ModelError("throttled", true)).mockResolvedValueOnce(socket);
    const session = new NativeSession({ current: () => true, open } as unknown as RealtimeConnection, async () => frame, make);
    const req = { desktop: frame, submissionID: "same", instruction: "move", conversation: [],
      preferences: defaults, en: true, guideOnly: false };
    const signal = new AbortController().signal;
    try {
      await expect(session.plan(req, signal).next()).rejects.toMatchObject({ reason: "throttled", notStarted: true });
      expect(append).not.toHaveBeenCalled();
      const next = await session.plan(req, signal).next();
      expect(next.value!.displayCommand?.op).toBe("move");
      expect(open).toHaveBeenCalledTimes(2);
      expect(make).toHaveBeenCalledTimes(2);
      expect(make.mock.results[0].value.close).toHaveBeenCalledOnce();
      expect(append).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "input.text.append", text: "move" }));
    } finally { session.close(); }
  });
  it("acknowledges only after delivery and closes on retirement", async () => {
    const events: object[] = [{ type: "session.created", session: { id: "s" } }];
    const peer = {
      offer: async () => "offer",
      answer: vi.fn(),
      image: vi.fn(),
      audio: vi.fn(),
      close: vi.fn(),
      poll: async () => ({ failed: false, messages: events.splice(0).map((v) => JSON.stringify(v)) }),
      send: vi.fn(async (e: any) => {
        if (e.type === "input.text.append")
          events.push(
            { type: "input.accepted", client_event_id: e.event_id },
            batch(1, ready("one", move), ready("two", click)),
          );
      }),
    };
    const socket = Object.assign(new EventEmitter(), {
      resume() {},
      terminate: vi.fn(),
      send() {
        socket.emit("message", Buffer.from(JSON.stringify({ type: "skydive.answer", sdp: "answer" })), false);
      },
    });
    const session = new NativeSession(
      { current: () => true, open: () => socket } as unknown as RealtimeConnection,
      async () => frame,
      () => peer,
    );
    const req = {
      desktop: frame,
      submissionID: "t",
      instruction: "click",
      conversation: [],
      preferences: defaults,
      en: true,
      guideOnly: false,
    };
    try {
      const entry = await session.plan(req, new AbortController().signal).next();
      const command = entry.value!.displayCommand!;
      expect(peer.send).toHaveBeenCalledTimes(1);
      expect(command.op).toBe("move");
      await session.receipt(command, true);
      expect(peer.send).toHaveBeenLastCalledWith(
        expect.objectContaining({
          type: "computer.command.results",
          results: [expect.objectContaining({ command_id: "one", status: "succeeded" })],
        }),
      );
      const next = await session.plan(req, new AbortController().signal).next();
      expect(next.value!.displayCommand).toMatchObject({ op: "click", x: 480, y: 320 });
      session.retire();
      expect(session.valid(next.value!.displayCommand!)).toBe(false);
      expect(peer.close).toHaveBeenCalledOnce();
      expect(peer.send).toHaveBeenCalledTimes(2);
    } finally {
      session.close();
    }
  });
});

it("attaches an explicit confirmation to the following input and withdraws it on stop", () => {
  const q = new NativeCommands(frame);
  q.accept(
    batch(
      1,
      ready("confirm", { type: "computer.confirm", ms: 2000, at: [12, 12], action: "send" }),
      ready("cmd", { type: "computer.press", key: "enter" }),
    ),
    frame,
  );
  const proposed = q.take(frame)!;
  expect(proposed).toMatchObject({ ids: ["confirm", "cmd"], command: { op: "key", confirm: "send" } });
  q.accept(batch(2, ready("stop", { type: "computer.stop" })), frame);
  expect(q.current(proposed)).toBe(false);
  expect(q.take(frame)?.command.op).toBe("stop");
});

describe("continuous native speech and desktop observation", () => {
  function directTest(rejections: Record<number, { code: string; message?: string; type?: string }> = {},
                      preferences = defaults, memory?: import("../src/main/side-dive/realtime-memory.js").RealtimeMemoryPort,
                      writeback?: import("../src/main/side-dive/memory.js").MemoryWriter,
                      capabilities = ["open_app", "recall_memory"]) {
    const offers: NativeBootstrap[] = [];
    function createPeer(n: number) {
      const events: (object | string)[] = [];
      const peer = {
        events, offer: async () => "offer", image: vi.fn(), audio: vi.fn(async (_pcm: Buffer) => {}),
        pauseMedia: vi.fn(async () => {}),
        close: vi.fn(), send: vi.fn(async (_event: object) => {}), failed: false,
        answer: async () => {
          const offer = offers[n];
          if (rejections[n]) {
            events.push(batch(1, ready("stale", click)), { type: "error", error: rejections[n] });
            return;
          }
          events.push({ type: "session.created", session: { id: "peer-" + n, history: offer.history,
            tools: capabilities,
            state_revision: offer.state_snapshot.revision } });
        },
        poll: async () => ({ failed: peer.failed,
          messages: events.splice(0).map(e => typeof e === "string" ? e : JSON.stringify(e)) }),
      };
      return peer;
    }
    const peers: ReturnType<typeof createPeer>[] = [];
    function make() {
      const peer = createPeer(peers.length);
      peers.push(peer);
      return peer;
    }
    const connection: RealtimeConnection = {
      model: "sd-fast", protocol: "skydive-native", current: () => true,
      open: () => { throw Error("unexpected relay"); },
      async negotiate(_sdp, _signal, bootstrap) {
        const id = offers.push(bootstrap) - 1;
        return { sdp: "answer", sessionID: "peer-" + id };
      },
    };
    const sample = vi.fn(async () => ({ ...frame, layout: { ...frame.layout, captureTime: performance.now() } }));
    const session = new NativeSession(connection, sample, make, memory, writeback);
    const execute = vi.fn<import("../src/main/side-dive/display-input.js").DisplayPort["execute"]>(
      async () => ({ dispatch: "not_sent" }));
    const draw = vi.fn(), desktopReply = vi.fn(() => true);
    const panel = new SideDiveSession({
      current: () => true, nativeSession: session, en: true, draw, desktopReply, changed() {},
      preferences: () => preferences, display: { next: sample, execute },
      feed: { clear() {}, active: vi.fn(), probe: vi.fn(), referenceWindow: vi.fn(), watch: vi.fn(), sample: vi.fn() },
      plan: session.plan.bind(session), endReview: () => session.retire(), endModel: () => session.retire(),
    });
    const control = new AbortController(), failed = vi.fn(), renew = vi.fn();
    panel.listening(true);
    const open = () => session.openVoice(panel, control.signal, failed, () => panel.state.listening, renew);
    const voice = (allowed: (paused?: boolean) => boolean) => new LiveVoice({
      onSessionInvalidated: () => () => {}, onEvent: () => () => {},
      start: vi.fn(), stop: vi.fn(), cancel: vi.fn(), pushAudio: vi.fn(),
    }, panel, vi.fn(), undefined, undefined, (signal, fail) =>
      session.openVoice(panel, signal, fail, paused => panel.state.listening && allowed(paused), renew));
    return { session, panel, control, failed, renew, peers, offers, execute, open, voice, sample, draw, desktopReply };
  }

  const combined = "open_app_and_recall_memory";
  const allTools = ["open_app", "recall_memory", combined];
  const pair = (id: string, args: unknown = { name: "Notes", query: "白云 周报", progress: "核对代号", progressAnchor: "wrong" }) =>
    ({ ...call(id, args), name: combined });
  const standalone = (id: string) => ({ ...call(id, { query: "白云 周报" }), name: "recall_memory" });

  async function openCombined(recall: import("../src/main/side-dive/realtime-memory.js").RealtimeMemoryPort["recall"],
    capabilities = allTools) {
    const feedback = vi.fn(), trace = vi.fn();
    const test = directTest({}, defaults, { lifetime: new AbortController().signal, recall, trace, feedback }, undefined, capabilities);
    test.sample.mockImplementation(async () => {
      const layout = { ...frame.layout, captureTime: performance.now() };
      return { ...frame, layout, currentLayout: () => layout };
    });
    const mic = (await test.open())!;
    const peer = test.peers[0];
    const results = (id: string) => peer.send.mock.calls.flatMap(([p]) =>
      "call_id" in p && p.call_id === id && "output" in p && "status" in p && "event_id" in p
        ? [{ output: JSON.parse(String(p.output)), status: p.status, event: p.event_id }] : []);
    const speak = async (assignTask = true) => {
      mic.push(Buffer.alloc(2560, 8));
      await vi.waitFor(() => expect(peer.audio).toHaveBeenCalled());
      if (!assignTask) return;
      peer.events.push({ type: "memory.update", update: { update_id: "task", base_revision: 0,
        next_task_id: 2, upsert_tasks: [{ id: 1, state: "active", title: "Task", source: "spoken_summary" }] } });
    };
    return { ...test, peer, feedback, trace, results, speak, close() {
      test.control.abort(); test.panel.close(); test.session.close();
    } };
  }

  it("keeps a combined lookup pageable across repeated active tasks without binding it to either task", async () => {
    const data = Array.from({ length: 8 }, (_, i) => "线索" + i + "x".repeat(720));
    const recall = vi.fn<import("../src/main/side-dive/realtime-memory.js").RealtimeMemoryPort["recall"]>(
      async (_q, _signal, report, page) => {
        const ids = page?.map(p => Number(p.id)) ?? data.map((_, i) => i);
        const meta: Record<string, string | number> = {};
        ids.forEach((id, i) => {
          const key = "hit" + (i + 1);
          Object.assign(meta, { [key + "Id"]: String(id), [key + "FieldType"]: "summary",
            [key + "Start"]: 0, [key + "End"]: data[id].length, [key + "Fingerprint"]: "a".repeat(64) });
        });
        report?.(meta);
        return ids.map(id => data[id]);
      });
    const { speak, peer, execute, results, trace, close } = await openCombined(recall);
    const update = (revision: number, request: string) => ({ type: "memory.update", update: {
      update_id: "update-" + revision, base_revision: revision, next_task_id: 3,
      upsert_tasks: [1, 2].map(id => ({ id, state: "active", source: "spoken_summary", title: "task " + id, request })),
    } });
    const more = (id: string) => ({ ...standalone(id), arguments: { query: "白云 周报", mode: "more" } });
    execute.mockResolvedValue({ dispatch: "sent", foreground: true, afterMs: 50 });
    try {
      await speak(false);
      peer.events.push(update(0, "private summary"), pair("first"));
      await vi.waitFor(() => expect(results("first")[0]?.output).toMatchObject({
        application: { foreground: true }, newEvidenceCount: 2, remainingRelevantCount: 6,
      }));
      peer.events.push(update(1, "private summary"), more("next"));
      await vi.waitFor(() => expect(results("next")[0]?.output).toMatchObject({
        historicalReference: [{ content: data[2] }, { content: data[3] }], remainingRelevantCount: 4,
      }));
      peer.events.push(update(2, "private correction"), more("late"));
      await vi.waitFor(() => expect(results("late")[0]?.output).toMatchObject({
        historicalReference: null, hasMoreRelevantEvidence: false,
      }));
      expect(execute).toHaveBeenCalledOnce();
      expect(recall).toHaveBeenCalledTimes(2);
      expect(recall.mock.calls[1][3]).toHaveLength(6);
      expect(recall.mock.calls[1][4]).toBeUndefined();
      expect(trace).toHaveBeenCalledWith(expect.objectContaining({ stage: "retrieved", call: "next",
        scope: "ambiguous", task: undefined, metrics: expect.objectContaining({ firstGuidance: 0, revalidated: 1 }) }));
      expect(JSON.stringify(trace.mock.calls)).not.toContain("private");
    } finally { close(); }
  });

  it.each(["app", "recall"])("dispatches both branches and sends one joined receipt when %s completes first", async first => {
    let finishLookup!: () => void, finishApp!: () => void;
    const recall = vi.fn(() => new Promise<string[]>(resolve => { finishLookup = () => resolve(["代号 M76"]); }));
    const { peer, execute, trace, feedback, speak, results, close } = await openCombined(recall);
    execute.mockImplementationOnce(async (mapped, _view, _signal, _id, _review, authorize) => {
      expect(mapped.step).toEqual({ op: "open_app", name: "Notes" });
      expect(authorize()).toBe(true);
      await new Promise<void>(resolve => { finishApp = resolve; });
      return { dispatch: "sent", foreground: true, afterMs: 50 };
    });
    try {
      await speak();
      peer.events.push(pair("p"), pair("p"), standalone("p"));
      await vi.waitFor(() => { expect(finishLookup).toBeDefined(); expect(finishApp).toBeDefined(); });
      expect(recall).toHaveBeenCalledWith("白云 周报", expect.any(AbortSignal), expect.any(Function), undefined, "spoken_summary");
      if (first === "app") finishApp(); else finishLookup();
      await vi.waitFor(() => expect(trace).toHaveBeenCalledWith(expect.objectContaining({
        stage: first === "app" ? "application_ready" : "lookup_ready", call: "p" })));
      expect(results("p")).toEqual([]);
      if (first === "app") finishLookup();
      else {
        await new Promise(resolve => setTimeout(resolve, 540));
        finishApp();
      }
      await vi.waitFor(() => expect(results("p")).toHaveLength(1));
      expect(results("p")[0]).toMatchObject({ status: "succeeded", output: { status: "found",
        application: { foreground: true }, historicalReference: [{ content: "代号 M76" }],
        nextAction: expect.stringMatching(/^For an action request/) } });
      expect(feedback.mock.calls.filter(([event]) => event.progress)).toEqual([[expect.objectContaining({ progress: "核对代号" })]]);
      peer.events.push({ type: "input.accepted", client_event_id: results("p")[0].event }, standalone("after"));
      await vi.waitFor(() => expect(results("after")[0]?.output.historicalReference).toBeNull());
      expect(trace).toHaveBeenCalledWith(expect.objectContaining({ stage: "result_accepted", task: 1, call: "p" }));
      expect(execute).toHaveBeenCalledOnce();
      expect(recall).toHaveBeenCalledOnce();
    } finally { close(); }
  });

  it("admits neither branch on bad arguments, an untrusted mode, or a pre-input call", async () => {
    const recall = vi.fn(async () => []);
    const { peer, execute, speak, results, close } = await openCombined(recall);
    try {
      peer.events.push(pair("early"));
      await vi.waitFor(() => expect(results("early")[0]?.output.reason).toBe("before_input"));
      await speak();
      const bad = [null, [], { name: "Notes" }, { query: "白云" }, { name: "../Notes" }, { progress: 1 }, { query: "白" },
        { query: "x".repeat(257) }, { mode: "search" }, { mode: "more" }, { inputSource: "typed" }, { extra: "unsafe" }];
      bad.forEach((extra, i) => peer.events.push(pair(String(i), i < 4 ? extra : { name: "Notes", query: "白云", ...extra })));
      await vi.waitFor(() => expect(bad.map((_, i) => results(String(i))[0]?.output.reason))
        .toEqual(bad.map(() => "invalid_arguments")));
      expect(execute).not.toHaveBeenCalled();
      expect(recall).not.toHaveBeenCalled();
    } finally { close(); }
  });

  it.each([["open_app", "recall_memory"], ["open_app", combined], ["recall_memory", combined]])(
    "preserves separate tools and disables combination with only %s plus %s", async (a, b) => {
      const recall = vi.fn(async () => ["独立证据"]);
      const { peer, execute, speak, results, close } = await openCombined(recall, [a, b]);
      try {
        await speak();
        peer.events.push(pair("p"));
        await vi.waitFor(() => expect(results("p")[0]?.output.reason).toBe("unsupported_tool"));
        expect(execute).not.toHaveBeenCalled();
        expect(recall).not.toHaveBeenCalled();
        if ([a, b].includes("recall_memory")) {
          peer.events.push(standalone("r"));
          await vi.waitFor(() => expect(results("r")[0]?.output.status).toBe("found"));
        }
      } finally { close(); }
    });

  it.each(["application_not_frontmost", "user_input_changed", "access_denied", "lookup_error", "both", "empty"])(
    "keeps independent results and never replays a combined launch after %s", async problem => {
      const recall = vi.fn(async () => {
        if (problem === "both" || problem === "lookup_error") throw Error("offline");
        return problem === "empty" ? [] : ["周报 M76"];
      });
      const { peer, execute, speak, results, close } = await openCombined(recall);
      const uncertain = problem === "application_not_frontmost";
      execute.mockImplementationOnce(async (_mapped, _view, _signal, _id, _review, authorize) => {
        if (problem === "lookup_error" || uncertain) {
          if (!authorize()) throw Error("not authorized");
          return uncertain ? { dispatch: "uncertain", reason: problem } : { dispatch: "sent", foreground: true, afterMs: 5 };
        }
        return { dispatch: "not_sent", reason: problem === "both" || problem === "empty" ? "application_not_found" : problem };
      });
      try {
        await speak();
        peer.events.push(pair("p"), pair("p"));
        await vi.waitFor(() => expect(results("p")).toHaveLength(1));
        const { output, status } = results("p")[0];
        expect(status).toBe(problem === "both" ? "failed" : "succeeded");
        expect(output.status).toBe(["both", "lookup_error"].includes(problem) ? "unavailable" : problem === "empty" ? "empty" : "found");
        if (uncertain) expect(output.application).toMatchObject({ foreground: false, launchMayHaveOccurred: true });
        if (problem === "lookup_error") expect(output.application.foreground).toBe(true);
        expect(execute).toHaveBeenCalledOnce();
        expect(recall).toHaveBeenCalledOnce();
      } finally { close(); }
    });

  it("uses the memory result on a stale frame and leaves the next ordinary app receipt free of references", async () => {
    const recall = vi.fn(async () => ["代号 M76"]);
    const { peer, execute, speak, results, close } = await openCombined(recall);
    execute.mockImplementationOnce(async (_m, _v, _s, _id, _review, authorize) =>
      ({ dispatch: authorize() ? "sent" : "not_sent", foreground: true, afterMs: 5 }));
    try {
      await speak();
      peer.events.push({ ...pair("badFrame"), input_video_capture_ntp_ms: 1 });
      await vi.waitFor(() => expect(results("badFrame")[0]?.output).toMatchObject({ status: "found",
        application: { reason: "stale_observation" } }));
      expect(execute).not.toHaveBeenCalled();
      peer.events.push(call("standalone"));
      await vi.waitFor(() => expect(results("standalone")[0]?.output).toEqual({ foreground: true }));
      expect(recall).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledOnce();
    } finally { close(); }
  });

  it("revokes an offered application and late evidence when its task ends during preflight", async () => {
    const recall = vi.fn(async () => ["作废的证据"]);
    const { peer, execute, speak, results, close, trace } = await openCombined(recall);
    let allow!: () => boolean, resume!: () => void;
    execute.mockImplementationOnce(async (_m, _v, _s, _id, _review, authorize) => {
      allow = authorize;
      await new Promise<void>(resolve => { resume = resolve; });
      return { dispatch: "not_sent", reason: "changed" };
    });
    try {
      await speak();
      peer.events.push(pair("p"));
      await vi.waitFor(() => expect(allow).toBeDefined());
      peer.events.push({ type: "memory.update", update: { update_id: "done", base_revision: 1,
        upsert_tasks: [{ id: 1, state: "done", title: "Task", source: "spoken_summary" }] } });
      await vi.waitFor(() => expect(trace).toHaveBeenCalledWith(expect.objectContaining({ stage: "task_done" })));
      expect(allow()).toBe(false);
      resume();
      await vi.waitFor(() => expect(results("p")[0]?.output).toMatchObject({ historicalReference: null, reason: "correction" }));
      peer.events.push(pair("late"));
      await vi.waitFor(() => expect(results("late")[0]?.status).toBe("failed"));
      expect(execute).toHaveBeenCalledOnce();
      expect(recall).toHaveBeenCalledOnce();
    } finally { resume?.(); close(); }
  });

  it("does not reconnect, reissue a launch or consume evidence on an explicit input limit rejection", async () => {
    const recall = vi.fn(async () => ["代号 M76"]);
    const { peer, execute, speak, results, peers, close, trace } = await openCombined(recall);
    execute.mockImplementationOnce(async (_m, _v, _s, _id, _review, authorize) =>
      ({ dispatch: authorize() ? "sent" : "not_sent", foreground: true, afterMs: 5 }));
    try {
      await speak();
      peer.events.push(pair("p"));
      await vi.waitFor(() => expect(results("p")).toHaveLength(1));
      peer.events.push({ type: "error", error: { code: "limit_exceeded", event_id: results("p")[0].event } },
        pair("p"), standalone("new"));
      await vi.waitFor(() => expect(results("new")[0]?.output).toMatchObject({
        newEvidenceCount: 1, nextAction: expect.stringMatching(/^For an action request/) }));
      expect(trace).toHaveBeenCalledWith(expect.objectContaining({ stage: "limit_exceeded", call: "p", task: 1 }));
      expect(peers).toHaveLength(1);
      expect(peer.close).not.toHaveBeenCalled();
      expect(execute).toHaveBeenCalledOnce();
    } finally { close(); }
  });

  it.each(["type", "move"])("never resumes %s with an uncertain delivery after physical input", async op => {
    const { panel, session, open, peers, execute, control, sample } = directTest({}, defaults,
      { lifetime: new AbortController().signal, recall: vi.fn(async () => []) });
    sample.mockImplementation(async () => {
      const layout = { ...frame.layout, captureTime: performance.now() };
      return { ...frame, layout, currentLayout: () => layout };
    });
    try {
      const mic = (await open())!;
      mic.push(Buffer.alloc(2560, 8));
      const peer = peers[0];
      const grants: boolean[] = [];
      execute.mockImplementationOnce(async (_mapped, _view, _signal, _id, _review, authorize) => {
        grants.push(authorize());
        panel.input("input", { kind: "input", edge: "down", inputRevision: 6, pointerInputAt: 2, inputAt: 2,
          keysDown: false, buttonsDown: true });
        return { dispatch: "uncertain", reason: "no_receipt" };
      });
      await vi.waitFor(() => expect(peer.audio).toHaveBeenCalled());
      peer.events.push(batch(1, ready("first", op === "type" ? { type: "computer.text", text: "example" } : move),
        ready("tail", op === "type" ? move : click)));
      await vi.waitFor(() => expect(grants).toEqual([true]));
      await vi.waitFor(() => expect(peer.close).toHaveBeenCalled());
      expect(execute).toHaveBeenCalledOnce();
      expect(peer.send.mock.calls.some(([v]) => "results" in v)).toBe(false);
    } finally { control.abort(); panel.close(); session.close(); }
  });

  it.each(["reservation", "refusal"])("preserves memory, replies and same-task authority after a physical %s", async phase => {
    const trace = vi.fn(), feedback = vi.fn(), recall = vi.fn(async () => ["青山配色为浅棕"]);
    const { panel, session, open, peers, execute, sample, control, failed, renew, draw, desktopReply } =
      directTest({}, defaults, { lifetime: new AbortController().signal, recall, trace, feedback });
    let held = false, revision = 5, late: (() => boolean) | undefined;
    sample.mockImplementation(async () => {
      const layout = { ...frame.layout, captureTime: performance.now() };
      return { ...frame, layout, currentLayout: () => layout,
        boundary: { inputRevision: revision, keysDown: held, buttonsDown: false } };
    });
    const key = (down: boolean) => {
      held = down;
      panel.input("key", { kind: "key", edge: down ? "down" : "up", inputRevision: ++revision,
        keyAt: revision, inputAt: revision, keysDown: down, buttonsDown: false });
    };
    const lookup = (id: string) => ({ type: "tool.call", name: "recall_memory", call_id: id,
      arguments: { query: "青山配色", progress: "正在查配色", progressAnchor: id === "q1" ? "300,201" : "999999,0" } });
    try {
      const mic = (await open())!;
      mic.push(Buffer.alloc(2560, 8));
      const peer = peers[0];
      const response = (id: string) => {
        const packet = peer.send.mock.calls.find(([v]) => "call_id" in v && v.call_id === id)?.[0];
        return packet && "output" in packet ? JSON.parse(String(packet.output)) : null;
      };
      const results = () => peer.send.mock.calls.flatMap(([v]) => "results" in v ?
        (v.results as { command_id: string; status: string }[]).map(r => [r.command_id, r.status]) : []);
      await vi.waitFor(() => expect(peer.audio).toHaveBeenCalled());
      peer.events.push({ type: "memory.update", update: { update_id: "first", base_revision: 0,
        next_task_id: 2, upsert_tasks: [{ id: 1, state: "active", title: "Task", source: "spoken_summary" }] } }, lookup("q1"));
      await vi.waitFor(() => expect(response("q1")).toMatchObject({ newEvidenceCount: 1 }));
      expect(feedback).toHaveBeenCalledWith(expect.objectContaining({ stage: "lookup", call: "q1",
        progress: "正在查配色", anchor: [300, 201], display: 7 }));
      execute.mockImplementationOnce(async (_mapped, _view, signal, _id, _review, authorize) => {
        late = authorize;
        if (phase === "reservation") await new Promise(resolve =>
          signal.addEventListener("abort", resolve, { once: true }));
        return { dispatch: "not_sent" as const, reason: "user_input_changed" };
      });
      peer.events.push(call("open"), batch(1, ready("tail", move)));
      await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
      key(true);
      await vi.waitFor(() => expect(response("open")).toMatchObject({ reason: "user_input_changed" }));
      expect(late!()).toBe(false);
      peer.events.push(lookup("q2"), call("blocked"), batch(2, ready("plain",
        { type: "computer.label", at: [10, 20], text: "answer" })), batch(3, ready("outside",
        { type: "computer.label", at: [90, 665], text: "unplaced" })));
      await vi.waitFor(() => expect(results()).toEqual([["tail", "failed"], ["plain", "succeeded"], ["outside", "succeeded"]]));
      expect(draw).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ label: "answer" })]));
      expect(desktopReply).toHaveBeenCalledWith("unplaced");
      expect(response("blocked")).toMatchObject({ reason: "user_input_changed" });
      expect(response("q2")).toMatchObject({ newEvidenceCount: 0 });
      expect(feedback).toHaveBeenCalledWith(expect.objectContaining({ stage: "lookup", call: "q2", task: 1, progress: "正在查配色" }));
      expect(feedback.mock.calls.find(([e]) => e.stage === "lookup" && e.call === "q2")?.[0]).not.toHaveProperty("anchor");
      expect(recall).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledOnce();
      const previous = peer.image.mock.calls.length;
      key(false);
      await vi.waitFor(() => expect(peer.image.mock.calls.length).toBeGreaterThan(previous));
      const grants: boolean[] = [];
      execute.mockImplementationOnce(async (_mapped, _view, _signal, _id, _review, authorize) => {
        grants.push(authorize());
        return { dispatch: "sent", foreground: true, afterMs: 1 };
      });
      peer.events.push(call("fresh"));
      await vi.waitFor(() => expect(response("fresh")).toMatchObject({ foreground: true }));
      expect(grants).toEqual([true]);
      peer.events.push({ type: "memory.update", update: { update_id: "end", base_revision: 1,
        upsert_tasks: [{ id: 1, state: "done", title: "Task", source: "spoken_summary" }] } }, call("late"));
      await vi.waitFor(() => expect(response("late")).toMatchObject({ reason: "before_input" }));
      expect(execute).toHaveBeenCalledTimes(2);
      expect(peer.close).not.toHaveBeenCalled();
      expect(renew).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
    } finally { control.abort(); panel.close(); session.close(); }
  });

  it.each(["ready", "cancel", "retry"])("distinguishes native capture from session readiness on %s", async mode => {
    const { panel, voice, sample, peers, session } = directTest(
      mode === "retry" ? { 0: { code: "history_already_started" } } : {},
      { ...defaults, connection: "realtime", realtimeAudio: true },
    );
    const mic = voice(() => true);
    try {
      let release!: () => void;
      const wait = new Promise<void>(resolve => { release = resolve; });
      const picture = sample.getMockImplementation()!;
      sample.mockImplementationOnce(async () => { await wait; return picture(); });
      const opening = mic.start("agent");
      expect(panel.state).toMatchObject({ listening: true, connecting: true });
      const first = Buffer.alloc(1280, 9);
      mic.push(first);
      if (mode === "cancel") mic.end();
      release();
      await opening;
      if (mode === "cancel") {
        expect(peers).toHaveLength(0);
        expect(panel.state.listening).toBe(false);
      } else {
        await vi.waitFor(() => expect(peers[mode === "retry" ? 1 : 0]?.audio).toHaveBeenCalledExactlyOnceWith(first));
        expect(panel.state.listening).toBe(true);
      }
      expect(panel.state.connecting).toBeUndefined();
      expect(panel.state.reconnecting).toBeUndefined();
    } finally { mic.dispose(); panel.close(); session.close(); }
  });

  it("recovers an already-started offer without replacing its conversation or admitting stale input", async () => {
    const { session, panel, control, open, offers, peers, failed, execute } = directTest({
      0: { code: "history_already_started" },
    });
    try {
      const mic = (await open())!;
      await vi.waitFor(() => expect(offers).toHaveLength(2));
      expect(offers[0].history.resume).toBe(false);
      expect(offers[1].history).toEqual({ ...offers[0].history, resume: true });
      expect(offers[1].state_snapshot).toEqual(offers[0].state_snapshot);
      const next = Buffer.alloc(2560, 9);
      mic.push(next);
      await vi.waitFor(() => expect(peers[1].audio).toHaveBeenCalledExactlyOnceWith(next));
      expect(failed).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    } finally { control.abort(); panel.close(); session.close(); }
  });

  it("downgrades only the rejected history format, with the same revision, items and task", async () => {
    const { session, panel, control, peers, offers, open, execute, failed } = directTest({
      1: { code: "invalid_session", message: "Unsupported field in session.history." },
      2: { code: "invalid_session" },
    });
    try {
      const mic = (await open())!;
      const task = { id: 1, state: "active", request: "earlier" };
      const item = { id: "session1/window0/item000042", revision: 1, kind: "command", created: 120, ciphertext: "opaque" };
      peers[0].events.push({ type: "memory.update", update: {
        update_id: "current", base_revision: 0, next_task_id: 2, upsert_tasks: [task], upsert_items: [item],
      } });
      await vi.waitFor(() => expect(peers[0].send).toHaveBeenCalledOnce());
      peers[0].failed = true;
      await vi.waitFor(() => expect(offers).toHaveLength(4), { timeout: 2300 });
      const first = offers[0].history;
      const base = { ...first, resume: true };
      expect(offers[1].history).toEqual({ ...base, remaining_items: 1, last_item_sequence: 42 });
      expect(offers[2].history).toEqual({ ...base, remaining_items: 1 });
      expect(offers[3].history).toEqual(base);
      for (const offer of offers.slice(1)) {
        expect(offer.state_snapshot).toMatchObject({ revision: 1, last_update_id: "current", tasks: [task],
          items: offer === offers[3] ? [item] : [] });
      }
      const next = Buffer.alloc(2560, 9);
      mic.push(next);
      await vi.waitFor(() => expect(peers[3].audio).toHaveBeenCalledExactlyOnceWith(next));
      expect(peers.slice(0, 3).every(peer => peer.close.mock.calls.length === 1)).toBe(true);
      expect(execute).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
    } finally { control.abort(); panel.close(); session.close(); }
  });

  it.each(["history_writer_fenced", "history_unavailable", "history_checkpoint_failed", "state_resync_required"])(
    "ends a rejected full-state handshake once on %s without starting an empty conversation", async code => {
      const { session, panel, control, peers, offers, open, execute, failed } = directTest({ 1: { code } });
      try {
        await open();
        peers[0].failed = true;
        await vi.waitFor(() => expect(failed).toHaveBeenCalledExactlyOnceWith("history"));
        expect(offers).toHaveLength(2);
        expect(offers[1].history.id).toBe(offers[0].history.id);
        expect(execute).not.toHaveBeenCalled();
      } finally { control.abort(); panel.close(); session.close(); }
    },
  );

  it.each([
    [{ code: "history_already_started", type: "permission_denied" }, "authorization"],
    [{ code: "history_already_started", type: "insufficient_quota" }, "limit"],
  ] as const)("honors an explicit refusal before trying another restore format (%s)", async (error, reason) => {
    const { session, panel, control, offers, open, failed } = directTest({ 0: error });
    try {
      expect(await open()).toBeUndefined();
      expect(failed).toHaveBeenCalledExactlyOnceWith(reason);
      expect(offers).toHaveLength(1);
    } finally { control.abort(); panel.close(); session.close(); }
  });

  it("keeps an idle peer across IME and typing without publishing the draft or reusing its previous input", async () => {
    const { voice, session, panel, peers, offers, execute, sample } = directTest();
    let composing = false;
    const live = voice(paused => !composing || !!paused);
    try {
      await live.start("test");
      live.push(Buffer.alloc(2560, 8));
      for (let i = 0; i < 15; i++) live.push(Buffer.alloc(1280));
      const peer = peers[0];
      peer.events.push(batch(1, ready("finish", { type: "computer.stop" })));
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledWith(expect.objectContaining({
        results: [expect.objectContaining({ command_id: "finish", status: "succeeded" })],
      })));
      const hangup = live.captureHangup();
      live.compositionStarted();
      composing = true;
      live.draft("unsent");
      expect(peer.pauseMedia).toHaveBeenCalledOnce();
      const sent = peer.audio.mock.calls.length, frames = sample.mock.calls.length;
      live.push(Buffer.alloc(2560, 9));
      peer.events.push(batch(2, ready("late", click)),
        { type: "memory.update", update: { update_id: "pending", base_revision: 0 } });
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledWith(expect.objectContaining({
        results: [expect.objectContaining({ command_id: "late", status: "failed" })],
      })));
      await new Promise(resolve => setTimeout(resolve, 270));
      expect(peer.audio).toHaveBeenCalledTimes(sent);
      expect(sample).toHaveBeenCalledTimes(frames);
      expect(peer.send).toHaveBeenCalledWith(expect.objectContaining({ type: "memory.updated", revision: 1 }));
      expect(peer.send.mock.calls.some(([e]) => "text" in e)).toBe(false);
      composing = false;
      live.typed("new instruction");
      hangup?.();
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledWith(expect.objectContaining({
        type: "input.text.append", text: "new instruction",
      })), { timeout: 2500 });
      const event = peer.send.mock.calls.find(([e]) => "text" in e)![0] as { event_id: string };
      peer.events.push({ type: "input.accepted", client_event_id: event.event_id },
        batch(3, ready("new", { type: "computer.clear" })));
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledWith(expect.objectContaining({
        results: [expect.objectContaining({ command_id: "new", status: "succeeded" })],
      })));
      expect(peer.image.mock.calls.length).toBeGreaterThan(1);
      expect(offers).toHaveLength(1);
      expect(execute).not.toHaveBeenCalled();
      expect(panel.state.listening).toBe(true);
    } finally { live.dispose(); panel.close(); session.close(); }
  });

  it.each(["connection", "limit", "mute"])("keeps the microphone and screen off during a draft after %s", async failure => {
    const { voice, session, panel, peers, offers, sample } = directTest();
    const live = voice(() => true);
    try {
      await live.start("test");
      const peer = peers[0];
      live.draft("draft");
      expect(peer.pauseMedia).toHaveBeenCalledOnce();
      const frames = sample.mock.calls.length;
      if (failure === "connection") peer.failed = true;
      if (failure === "limit") peer.events.push({ type: "error", error: { code: "insufficient_quota" } });
      if (failure === "mute") live.end();
      await vi.waitFor(() => expect(peer.close).toHaveBeenCalledOnce());
      live.push(Buffer.alloc(2560, 10));
      expect(offers).toHaveLength(1);
      expect(sample).toHaveBeenCalledTimes(frames);
      expect(peer.audio).not.toHaveBeenCalled();
      live.draft("");
      if (failure === "connection") {
        await vi.waitFor(() => expect(offers).toHaveLength(2));
        expect(offers[1].history).toMatchObject({ id: offers[0].history.id, resume: true });
        expect(peers[1].audio).not.toHaveBeenCalled();
      } else {
        expect(panel.state.listening).toBe(false);
        expect(offers).toHaveLength(1);
      }
    } finally { live.dispose(); panel.close(); session.close(); }
  });

  it.each([0, 1])("fails the whole group on an invalid coordinate at index %i without losing the operator", async index => {
    const { session, panel, control, open, peers, execute, renew } = directTest();
    try {
      const mic = (await open())!;
      mic.push(Buffer.alloc(2560, 8));
      const peer = peers[0];
      const bad = ready("bad", { ...move, x: { absolute: 1550 } });
      const ok = ready("ok", move);
      const group = [...(index ? [ok, bad] : [bad, ok]), ready("dependent", click)];
      peer.events.push(batch(1, ...group), batch(2, ...group), batch(3, ready("stale", click)));
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledTimes(2));
      expect(peer.send).toHaveBeenNthCalledWith(1, expect.objectContaining({
        results: group.map(({ command_id }) => expect.objectContaining({
          command_id, status: "failed", code: command_id === "bad" ? "invalid_command" : "execution_failed",
        })),
      }));
      expect(execute).not.toHaveBeenCalled();
      peer.events.push(batch(4, ready("next", { type: "computer.clear" })));
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledWith(expect.objectContaining({
        results: [expect.objectContaining({ command_id: "next", status: "succeeded" })],
      })));
      expect(execute).not.toHaveBeenCalled();
      expect(renew).not.toHaveBeenCalled();
      expect(peers).toHaveLength(1);
    } finally { control.abort(); panel.close(); session.close(); }
  });

  it("will not park unfinished speech or a turn still awaiting a response", async () => {
    const { session, panel, control, open, peers } = directTest();
    try {
      const mic = (await open())!;
      mic.push(Buffer.alloc(2560, 8));
      expect(mic.pauseForDraft()).toBeUndefined();
      for (let i = 0; i < 15; i++) mic.push(Buffer.alloc(1280));
      await vi.waitFor(() => expect(peers[0].audio).toHaveBeenCalledTimes(16));
      expect(mic.pauseForDraft()).toBeUndefined();
      expect(peers[0].pauseMedia).not.toHaveBeenCalled();
    } finally { control.abort(); panel.close(); session.close(); }
  });

  it.each([
    { speaking: false, saved: true },
    { speaking: false, saved: false },
    { speaking: true, saved: true },
    { speaking: true, saved: false },
  ])("distinguishes an unfinished action from a clipped utterance ($speaking, $saved)", async ({ speaking, saved }) => {
    const { session, panel, control, peers, offers, open, execute, failed } = directTest();
    const transport = vi.spyOn(panel, "voiceTransport");
    try {
      const mic = (await open())!;
      mic.push(Buffer.alloc(2560, 8));
      if (!speaking) for (let i = 0; i < 15; i++) mic.push(Buffer.alloc(1280));
      await vi.waitFor(() => expect(peers[0].audio).toHaveBeenCalledTimes(speaking ? 1 : 16));
      const task = { id: 1, state: "active", request: "prepare a comparison" };
      if (saved) peers[0].events.push({ type: "memory.update", update: {
        update_id: "stored", base_revision: 0, next_task_id: 2, upsert_tasks: [task],
      } });
      peers[0].events.push(
        batch(1, { op: "begin", command_id: "partial", command_type: "computer.text" }),
      );
      await vi.waitFor(() => expect(peers[0].events).toHaveLength(0));
      if (saved) await vi.waitFor(() => expect(peers[0].send).toHaveBeenCalledWith(expect.objectContaining({
        type: "memory.updated", revision: 1,
      })));
      peers[0].failed = true;
      await vi.waitFor(() => expect(offers).toHaveLength(2));
      expect(offers[1].history.resume).toBe(true);
      expect(offers[1].state_snapshot.tasks).toEqual(saved ? [task] : []);
      if (speaking) for (let i = 0; i < 14; i++) mic.push(Buffer.alloc(1280));
      await vi.waitFor(() => expect(transport).toHaveBeenLastCalledWith(false, speaking));
      expect(Boolean(panel.state.repeatSpeech)).toBe(speaking);
      expect(peers[1].audio).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
    } finally { control.abort(); panel.close(); session.close(); }
  });

  it("continues the measured quiet interval when a disconnect falls between two utterances", async () => {
    const { session, panel, control, peers, open } = directTest();
    try {
      const mic = (await open())!;
      mic.push(Buffer.alloc(2560, 8));
      for (let i = 0; i < 13; i++) mic.push(Buffer.alloc(1280));
      await vi.waitFor(() => expect(peers[0].audio).toHaveBeenCalledTimes(14));
      peers[0].failed = true;
      await vi.waitFor(() => expect(peers).toHaveLength(2));
      // 520 ms before the disconnect and 40 ms after it. A wall clock
      // timeout alone must never stand in for those silent samples.
      mic.push(Buffer.alloc(1280));
      const next = Buffer.alloc(2560, 13);
      mic.push(next);
      await vi.waitFor(() => expect(peers[1].audio).toHaveBeenCalledExactlyOnceWith(next));
    } finally { control.abort(); panel.close(); session.close(); }
  });

  it("rechecks freshness at authorization even when the close callback is still queued", async () => {
    const { open, session, events, control, submit } = voiceTest();
    let release!: () => void;
    submit.mockImplementation(() => new Promise<void>(resolve => { release = resolve; }));
    const clock = vi.spyOn(Date, "now");
    try {
      (await open())!.push(Buffer.alloc(2560, 7));
      events.push(batch(1, ready("m", move)));
      await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
      const req = { desktop: frame, submissionID: "check", fromVoice: true, instruction: "voice",
        conversation: [], preferences: defaults, en: true, guideOnly: false };
      const command = (await session.plan(req, control.signal).next()).value!.displayCommand!;
      expect(session.valid(command)).toBe(true);
      clock.mockReturnValue(Date.now() + 35000);
      expect(session.valid(command)).toBe(false);
      expect(await session.receipt(command, false, "input_cancelled")).toBe(true);
    } finally { clock.mockRestore(); control.abort(); session.close(); release?.(); }
  });

  it("keeps the same voice task, input grant and delivered evidence through an actual quality warning", async () => {
    const recall = vi.fn(async () => ["代号 M76"]);
    const { peer, speak, offers, results, execute, failed, feedback, trace, close } = await openCombined(recall);
    const clock = vi.spyOn(performance, "now");
    const changes = () => feedback.mock.calls.flatMap(([e]) => e.stage === "network_quality" ? [e.reason] : []);
    try {
      await speak();
      const stats = vi.fn(async () => ({ audioLoss: 0.24 }));
      Object.assign(peer, { transportStats: stats });
      const start = performance.now();
      clock.mockReturnValue(start + 2100);
      await vi.waitFor(() => expect(changes()).toEqual(["show"]));
      execute.mockResolvedValueOnce({ dispatch: "sent", foreground: true, afterMs: 50 });
      peer.events.push(pair("parallel"));
      await vi.waitFor(() => expect(results("parallel")[0]?.output.status).toBe("found"));
      peer.events.push({ type: "input.accepted", client_event_id: results("parallel")[0].event });
      for (const [i, audioLoss] of [0.7, 0.02, 0].entries()) {
        stats.mockResolvedValue({ audioLoss });
        const count = stats.mock.calls.length;
        clock.mockReturnValue(start + (i + 2) * 2100);
        await vi.waitFor(() => expect(stats.mock.calls.length).toBe(count + 1));
        expect(changes()).toEqual(i === 2 ? ["show", "hide"] : ["show"]);
      }
      peer.events.push(standalone("again"));
      await vi.waitFor(() => expect(results("again")[0]?.output.historicalReference).toBeNull());
      expect(trace.mock.calls.filter(([row]) => row.stage === "network_quality")).toHaveLength(2);
      expect(recall).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledOnce();
      expect(failed).not.toHaveBeenCalled();
      expect(peer.close).not.toHaveBeenCalled();
      expect(offers).toHaveLength(1);
    } finally { clock.mockRestore(); close(); }
  });

  it.each(["silent", "receipt", "physical", "speaking", "paused", "live_control"])(
    "only observes silence, without interrupting work, replaying or replacing the peer (%s)", async mode => {
      const trace = vi.fn();
      const { panel, session, open, peers, control, failed, offers, execute, sample } =
        directTest({}, defaults,
          { lifetime: new AbortController().signal, recall: vi.fn(async () => ["一段证据"]), trace });
      const clock = vi.spyOn(performance, "now");
      const task = { id: 1, state: "active", title: "Task", source: "spoken_summary" };
      const observed = (stage: string) => trace.mock.calls.some(([row]) => row.stage === stage);
      try {
        const mic = (await open())!;
        mic.push(Buffer.alloc(2560, 9));
        for (let i = 0; i < 15; i++) mic.push(Buffer.alloc(1280));
        const peer = peers[0];
        await vi.waitFor(() => expect(peer.audio).toHaveBeenCalledTimes(16));
        peer.events.push({ type: "memory.update", update: { update_id: "live", base_revision: 0,
          next_task_id: 2, upsert_tasks: [task] } });
        await vi.waitFor(() => expect(panel.state.caption).toBe(task.title));
        if (mode === "receipt") peer.send.mockImplementationOnce(() => new Promise<void>(() => {}));
        peer.events.push(batch(1, ready("one", { type: "computer.clear" })));
        await vi.waitFor(() => expect(observed(mode === "receipt" ? "receipt_started" : "receipt_sent")).toBe(true));
        const at = performance.now();
        clock.mockReturnValue(at + 6500);
        await vi.waitFor(() => expect(observed("stall_suspected")).toBe(true));
        clock.mockReturnValue(at + 10900);
        await vi.waitFor(() => expect(observed("stall_checked")).toBe(true));
        expect(offers).toHaveLength(1);
        if (mode === "speaking") {
          mic.push(Buffer.alloc(2560, 9));
          await vi.waitFor(() => expect(peer.audio).toHaveBeenCalledTimes(17));
        }
        if (mode === "paused") vi.spyOn(panel, "canContinueNativeWork").mockReturnValue(false);
        if (mode === "physical") {
          sample.mockImplementation(async () => ({ ...frame, layout: { ...frame.layout, captureTime: performance.now() },
            boundary: { ...frame.boundary!, inputRevision: 9 } }));
          const count = sample.mock.calls.length;
          await vi.waitFor(() => expect(sample.mock.calls.length).toBeGreaterThan(count));
        }
        const event = (stage: string) => trace.mock.calls.find(([row]) => row.stage === stage)?.[0];
        if (mode === "live_control") {
          clock.mockReturnValue(at + 14182);
          mic.push(Buffer.alloc(2560, 9));
          peer.events.push(...Array.from({ length: 17 }, () => ({ type: "test.control" })));
          await vi.waitFor(() => expect(peer.events).toHaveLength(0));
          clock.mockReturnValue(at + 15232);
          for (let i = 0; i < 15; i++) mic.push(Buffer.alloc(1280));
        }
        clock.mockReturnValue(at + 15242);
        await vi.waitFor(() => expect(observed("stall_observed")).toBe(true));
        if (mode === "live_control") {
          expect(event("stall_observed").metrics).toMatchObject({ controlGapMs: 1060, controlMessageCount: 17,
            otherPackets: 17, commandBatches: 0, activeTasks: 1, pendingCommands: 0, lastBusiness: "clear",
            speaking: 0, wouldRecover: 0, action: "observe_only" });
          expect(JSON.stringify(trace.mock.calls)).not.toContain("test.control");
          expect(observed("recovery_candidate")).toBe(false);
        }
        clock.mockReturnValue(at + 45000);
        await vi.waitFor(() => expect(observed("control_silent")).toBe(true));
        expect(event("stall_ongoing").metrics.action).toBe("observe_only");
        clock.mockReturnValue(at + 78000);
        await vi.waitFor(() => expect(observed("recovery_candidate")).toBe(true));
        const { metrics } = event("recovery_candidate");
        expect(metrics.action).toBe("observe_only");
        if (mode === "silent") expect(metrics.wouldRecover).toBe(1);
        if (mode === "physical") expect(metrics).toMatchObject({ physicalInputChanged: 1, blockedReason: "physical_input" });
        if (mode === "speaking") expect(metrics.blockedReason).toBe("speaking");
        if (mode === "paused") expect(metrics.blockedReason).toBe("not_authorized");
        if (mode === "receipt") {
          expect(metrics.blockedReason).toBe("receipt_unknown");
          expect(observed("receipt_pending")).toBe(true);
          expect(observed("receipt_failed")).toBe(false);
        } else {
          clock.mockReturnValue(at + 148000);
          peer.events.push({ type: "test.control" });
          await vi.waitFor(() => expect(observed("control_resumed")).toBe(true));
          expect(event("control_resumed").metrics).toMatchObject({ recoveredNaturally: 1, action: "observe_only" });
          expect(trace.mock.calls.filter(([row]) => row.stage === "recovery_candidate")).toHaveLength(1);
        }
        expect(peer.close).not.toHaveBeenCalled();
        expect(failed).not.toHaveBeenCalled();
        expect(offers).toHaveLength(1);
        expect(execute).not.toHaveBeenCalled();
      } finally { clock.mockRestore(); control.abort(); panel.close(); session.close(); }
    });

  it.each(["transport", "batch", "observed_transport"])("continues a confirmed live task after %s loss with a new proposal and no extra speech", async cause => {
    const { panel, session, open, peers, control, execute, failed, renew, offers } = directTest({}, defaults,
      cause === "observed_transport" ? { lifetime: new AbortController().signal, recall: vi.fn(async () => []) } : undefined);
    const task = { id: 1, state: "active", hidden: false, title: "Collecting results", source: "spoken_summary" };
    try {
      const mic = (await open())!;
      mic.push(Buffer.alloc(2560, 9));
      for (let i = 0; i < 15; i++) mic.push(Buffer.alloc(1280));
      peers[0].events.push({ type: "memory.update", update: { update_id: "live", base_revision: 0,
        next_task_id: 2, upsert_tasks: [task] } });
      await vi.waitFor(() => expect(panel.state.caption).toBe(task.title));
      expect(panel.state.busy).toBe(false);
      peers[0].failed = cause !== "batch";
      peers[0].events.push(batch(cause === "batch" ? 5 : 1, ready("retired", click)));
      await vi.waitFor(() => expect(offers).toHaveLength(2));
      await vi.waitFor(() => expect(panel.state.reconnecting).toBeFalsy());
      expect(panel.state.caption).toBe(task.title);
      expect(peers[1].audio).not.toHaveBeenCalled();
      peers[1].events.push(batch(1, ready("fresh", { type: "computer.clear" })));
      await vi.waitFor(() => expect(peers[1].send).toHaveBeenCalledWith(expect.objectContaining({
        results: [expect.objectContaining({ command_id: "fresh", status: "succeeded" })],
      })));
      await vi.waitFor(() => expect(panel.state.busy).toBe(false));
      expect(panel.state.caption).toBe(task.title);
      peers[1].events.push({ type: "memory.update", update: { update_id: "done", base_revision: 1,
        next_task_id: 2, upsert_tasks: [{ ...task, state: "done" }] } },
        batch(2, ready("finish", { type: "computer.stop" })));
      await vi.waitFor(() => expect(peers[1].send).toHaveBeenCalledWith(expect.objectContaining({
        results: [expect.objectContaining({ command_id: "finish", status: "succeeded" })],
      })));
      expect(panel.state.caption).not.toBe(task.title);
      peers[1].events.push(batch(3, ready("unsolicited", move)));
      await vi.waitFor(() => expect(peers[1].send).toHaveBeenCalledWith(expect.objectContaining({
        results: [expect.objectContaining({ command_id: "unsolicited", status: "failed" })],
      })));
      expect(execute).not.toHaveBeenCalled();
      expect(renew).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
      expect(panel.state.repeatSpeech).toBeUndefined();
    } finally { control.abort(); panel.close(); session.close(); }
  });

  it("allows foreground handoff on the same unified grid only after reconnect admission", () => {
    const work = new NativeVoiceWork(vi.fn());
    const desktop = { ...frame, layout: { ...frame.layout, topology: 4, size: [960, 1280] as const, displays: [
      { ...frame.layout.displays[0], imageRect: [0, 640, 960, 640] as const },
      { ...frame.layout.displays[0], role: "screen" as const, displayID: 12, bounds: [0, -640, 960, 640] as const },
    ] } };
    work.update({ tasks: [{ id: 1, state: "active" }], removed: [] }, true);
    work.suspend(desktop);
    const next = { ...desktop, layout: { ...desktop.layout, generation: 2, activeDisplayID: 12 } };
    expect(work.unchanged(next)).toBe(false);
    expect(work.unchanged(next, "following")).toBe(true);
    expect(work.unchanged({ ...next, boundary: { ...frame.boundary, inputRevision: 6 } }, "following")).toBe(false);
    expect(work.unchanged({ ...next, layout: { ...next.layout, topology: 5 } }, "following")).toBe(false);
    expect(work.unchanged({ ...next, layout: { ...next.layout, displays: next.layout.displays.slice(1) } }, "following")).toBe(false);
  });

  it.each(["resolution", "input_during_handshake", "topology", "held"])(
    "rechecks the original live task across a video grid replacement (%s)", async mode => {
      const recall = vi.fn(async () => ["reference"]);
      const trace = vi.fn();
      const { open, panel, session, control, peers, sample, offers, renew, execute } =
        directTest({}, defaults, { lifetime: new AbortController().signal, recall, trace });
      let resized = false;
      sample.mockImplementation(async () => {
        const size = (resized ? [720, 480] : [960, 640]) as [number, number];
        const layout = { ...frame.layout, topology: resized && mode === "topology" ? 2 : 1, size,
          displays: frame.layout.displays.map(d => ({ ...d, imageRect: [0, 0, ...size] as const })),
          captureTime: performance.now() };
        return { ...frame, layout, currentLayout: () => layout, boundary: {
          inputRevision: mode === "input_during_handshake" && offers.length > 1 ? 6 : 5,
          buttonsDown: resized && mode === "held", keysDown: false,
        } };
      });
      try {
        const mic = (await open())!;
        mic.push(Buffer.alloc(2560, 8));
        for (let i = 0; i < 15; i++) mic.push(Buffer.alloc(1280));
        peers[0].events.push({ type: "memory.update", update: { update_id: "live", base_revision: 0,
          next_task_id: 2, upsert_tasks: [{ id: 1, state: "active", title: "Task", source: "spoken_summary" }] } });
        await vi.waitFor(() => expect(panel.state.caption).toBe("Task"));
        resized = true;
        await vi.waitFor(() => expect(peers[0].close).toHaveBeenCalled());
        if (mode === "topology" || mode === "held") {
          expect(renew).toHaveBeenCalledOnce();
          expect(offers).toHaveLength(1);
          return;
        }
        await vi.waitFor(() => expect(offers).toHaveLength(2));
        const ok = mode === "resolution";
        await vi.waitFor(() => expect(trace).toHaveBeenCalledWith(expect.objectContaining({ stage: "registered",
          metrics: expect.objectContaining({ resumed: 1, continuing: Number(ok) }) })));
        peers[1].events.push(standalone("resume-query"), ...Array.from({ length: 7 }, (_, i) =>
          batch(i + 1, ready("fresh-" + i, { type: "computer.clear" }))));
        await vi.waitFor(() => expect(peers[1].send).toHaveBeenCalledWith(expect.objectContaining({
          results: [expect.objectContaining({ command_id: "fresh-6", status: ok ? "succeeded" : "failed" })],
        })));
        expect(recall).toHaveBeenCalledTimes(Number(ok));
        expect(execute).not.toHaveBeenCalled();
        expect(renew).not.toHaveBeenCalled();
      } finally { control.abort(); panel.close(); session.close(); }
    });

  it.each(["physical", "stopped", "hidden", "deleted", "unknown", "held"])(
    "does not inherit authority or a work label across a %s boundary", async mode => {
      const { panel, session, open, peers, control, execute, offers, sample } = directTest();
      try {
        const mic = (await open())!;
        mic.push(Buffer.alloc(2560, 9));
        for (let i = 0; i < 15; i++) mic.push(Buffer.alloc(1280));
        const task = { id: 1, state: "active", hidden: mode === "hidden", title: "Private title" };
        peers[0].events.push({ type: "memory.update", update: { update_id: "u", base_revision: 0,
          next_task_id: 2, upsert_tasks: [task] } });
        await vi.waitFor(() => expect(peers[0].send).toHaveBeenCalledWith(expect.objectContaining({ update_id: "u" })));
        if (mode === "hidden") expect(panel.state.caption).not.toBe(task.title);
        if (mode === "deleted") peers[0].events.push({ type: "memory.update",
          update: { update_id: "removed", base_revision: 1, next_task_id: 2, delete_task_ids: [1] } });
        if (mode === "physical" || mode === "unknown" || mode === "held") {
          sample.mockImplementation(async () => ({ ...frame, layout: { ...frame.layout, captureTime: performance.now() },
            boundary: mode === "unknown" ? undefined : { ...frame.boundary!, inputRevision: mode === "physical" ? 6 : 5, keysDown: mode === "held" } }));
        }
        if (mode === "stopped") { panel.stop("task"); mic.discard(); await open(); }
        else peers[0].failed = true;
        await vi.waitFor(() => expect(offers).toHaveLength(2));
        await vi.waitFor(() => expect(panel.state.reconnecting).toBeFalsy());
        expect(panel.state.caption).not.toBe(task.title);
        peers[1].events.push(batch(1, ready("forbidden", move)));
        await vi.waitFor(() => expect(peers[1].send).toHaveBeenCalledWith(expect.objectContaining({
          results: [expect.objectContaining({ command_id: "forbidden", status: "failed" })],
        })));
        expect(execute).not.toHaveBeenCalled();
      } finally { control.abort(); panel.close(); session.close(); }
    },
  );

  it.each(["batch", "transport"])("restores confirmed context after a failed %s without replaying actions", async cause => {
    const { session, panel, control, failed, renew, peers, offers, execute, open } = directTest();
    const task = { id: 1, state: "active", request: "prepare a comparison" };
    const data = { id: "session1/window0/item000007", kind: "command", created: 123, revision: 1,
      ciphertext: "opaque-record" };
    try {
      const mic = (await open())!;
      mic.push(Buffer.alloc(2560, 8));
      peers[0].failed = cause === "transport";
      // A pending click and a complete storage mutation can be in the
      // same poll as a sequence gap or a closing data channel.
      peers[0].events.push(
        batch(cause === "batch" ? 4 : 1, ready("m", move), ready("c", click)),
        { type: "memory.update", update: { update_id: "u", base_revision: 0, next_task_id: 2,
          upsert_tasks: [task], upsert_items: [data] } },
      );
      let next = mic;
      if (cause === "batch") {
        await vi.waitFor(() => expect(renew).toHaveBeenCalledOnce());
        next = (await open())!;
      }
      await vi.waitFor(() => expect(offers).toHaveLength(2));
      expect(offers[1].history).toMatchObject({ id: offers[0].history.id, resume: true,
        remaining_items: 1, last_item_sequence: 7 });
      expect(offers[1].state_snapshot).toMatchObject({ revision: 1, tasks: [task], items: [], last_update_id: "u" });
      expect(peers[1].audio).not.toHaveBeenCalled();
      peers[1].events.push({ type: "memory.history.request", stream: "json", origin_revision: 1, page_index: 0 },
        batch(1, ready("old", move)));
      await vi.waitFor(() => expect(peers[1].send).toHaveBeenCalledWith(expect.objectContaining({
        type: "memory.history.page", data: Buffer.from(JSON.stringify([data])).toString("base64"),
      })));
      await vi.waitFor(() => expect(peers[1].send).toHaveBeenCalledWith(expect.objectContaining({
        results: [expect.objectContaining({ command_id: "old", status: "failed" })],
      })));
      if (cause === "transport") {
        // A real disconnect during speech discards the remainder of the
        // interrupted utterance through a 560 ms boundary.
        next.push(Buffer.alloc(2560, 13));
        for (let i = 0; i < 14; i++) next.push(Buffer.alloc(1280));
        expect(peers[1].audio).not.toHaveBeenCalled();
      }
      next.push(Buffer.alloc(2560, 12));
      peers[1].events.push(batch(2, ready("new", { type: "computer.clear" })));
      await vi.waitFor(() => expect(peers[1].send).toHaveBeenCalledWith(expect.objectContaining({
        results: [expect.objectContaining({ command_id: "new", status: "succeeded" })],
      })));
      expect(peers[1].audio).toHaveBeenCalledOnce();
      expect(peers[1].audio.mock.calls[0][0].equals(Buffer.alloc(2560, 12))).toBe(true);
      expect(execute).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
      panel.stop("task");
      next.discard();
      await open();
      expect(offers[2].state_snapshot.tasks).toEqual([task]);
      panel.stop("session");
      panel.listening(true);
      await open();
      expect(offers[3].history.id).not.toBe(offers[0].history.id);
      expect(offers[3].state_snapshot).toMatchObject({ revision: 0, tasks: [], items: [] });
    } finally { control.abort(); panel.close(); session.close(); }
  });

  it.each(["malformed", "denied"])("keeps only the committed prefix before a %s packet", async cause => {
    const { session, panel, control, failed, peers, offers, execute, open } = directTest();
    try {
      const mic = (await open())!;
      mic.push(Buffer.alloc(2560, 8));
      const task = { id: 1, request: "pending", state: "active" };
      peers[0].events.push(
        batch(1, ready("stale", move)),
        { type: "memory.update", update: { update_id: "kept", base_revision: 0,
          upsert_tasks: [task], next_task_id: 2 } },
        cause === "malformed" ? '{"type":' : { type: "error", error: { code: "permission_denied" } },
        { type: "memory.update", update: { update_id: "late", base_revision: 1, delete_task_ids: [1] } },
      );
      await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce());
      if (cause === "denied") expect(failed).toHaveBeenCalledWith("authorization");
      expect(offers).toHaveLength(1);
      expect(execute).not.toHaveBeenCalled();
      await open();
      expect(offers[1].state_snapshot).toMatchObject({ revision: 1, tasks: [task], last_update_id: "kept" });
      expect(peers[1].audio).not.toHaveBeenCalled();
    } finally { control.abort(); panel.close(); session.close(); }
  });

  it("records task transitions and a pre-input app request without persisting the title or app name", async () => {
    const trace = vi.fn(), recall = vi.fn();
    const { session, panel, control, peers, open, execute } = directTest({}, defaults, {
      lifetime: new AbortController().signal, recall, trace,
    });
    try {
      await open();
      const update = (state: string, revision: number) => ({ type: "memory.update", update: {
        update_id: "update-" + revision, base_revision: revision, next_task_id: 2,
        upsert_tasks: [{ id: 1, state, hidden: state === "done", source: "spoken_summary",
          title: "private title", request: "private request" }],
      } });
      peers[0].events.push(update("queued", 0), update("active", 1), update("done", 2), call("app", { name: "private app" }));
      await vi.waitFor(() => expect(trace).toHaveBeenCalledWith(expect.objectContaining({
        stage: "open_app_requested", reason: "before_input", diskOnly: true,
      })));
      expect(trace.mock.calls.map(([e]) => e.stage).filter(s => s.startsWith("task_")))
        .toEqual(["task_queued", "task_active", "task_done"]);
      expect(JSON.stringify(trace.mock.calls)).not.toContain("private");
      expect(recall).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    } finally { control.abort(); panel.close(); session.close(); }
  });

  it("rejects late memory calls after a quiet task stop and admits the next speech on the same peer", async () => {
    const recall = vi.fn(async () => ["answer"]);
    const trace = vi.fn();
    const { session, panel, control, peers, open } = directTest({}, defaults, { lifetime: new AbortController().signal, recall, trace });
    const call = (id: string) => ({ type: "tool.call", name: "recall_memory", call_id: id, arguments: { query: "project" } });
    try {
      const mic = (await open())!;
      mic.push(Buffer.alloc(2560, 8));
      for (let i = 0; i < 20; i++) mic.push(Buffer.alloc(1280));
      const peer = peers[0];
      await vi.waitFor(() => expect(peer.audio).toHaveBeenCalledTimes(21));
      peer.events.push(call("current"));
      await vi.waitFor(() => expect(recall).toHaveBeenCalledOnce());
      peer.events.push(batch(1, ready("stop", { type: "computer.stop" })));
      await vi.waitFor(() => expect(trace).toHaveBeenCalledWith(expect.objectContaining({ stage: "task_finished" })));
      for (let i = 0; i < 9; i++) peer.events.push(call("late-" + i));
      await vi.waitFor(() => expect(trace.mock.calls.filter(([e]) => e.reason === "before_input")).toHaveLength(9));
      expect(trace.mock.calls.filter(([e]) => e.stage === "voice_quiet")).toHaveLength(1);
      const closed = peer.send.mock.calls.filter(([v]) => "call_id" in v && v.call_id.startsWith("late-"));
      expect(closed).toHaveLength(9);
      for (const [v] of closed) expect(JSON.parse((v as { output: string }).output))
        .toMatchObject({ retryable: false, reason: "before_input", gate: "task_ended" });
      expect(trace).toHaveBeenCalledWith(expect.objectContaining({ stage: "rejected", reason: "before_input",
        metrics: expect.objectContaining({ admitted: 1, betweenTurns: 1, speaking: 0, paused: 0, pendingText: 0 }) }));
      expect(recall).toHaveBeenCalledOnce();
      mic.push(Buffer.alloc(2560, 8));
      await vi.waitFor(() => expect(peer.audio).toHaveBeenCalledTimes(22));
      peer.events.push(call("next"));
      await vi.waitFor(() => expect(recall).toHaveBeenCalledTimes(2));
    } finally { control.abort(); panel.close(); session.close(); }
  });

  it("projects verified progress immediately and delivers a single non-retryable result on exhaustion", async () => {
    const feedback = vi.fn();
    const recall = vi.fn(async () => ["青山主图使用浅棕。"]);
    const { session, panel, control, peers, open } = directTest({}, defaults,
      { lifetime: new AbortController().signal, recall, feedback });
    const call = (id: string, query: string, progress?: string) => ({
      type: "tool.call", name: "recall_memory", call_id: id, arguments: { query, ...(progress && { progress }) },
    });
    try {
      const mic = (await open())!;
      mic.push(Buffer.alloc(2560, 8));
      const peer = peers[0];
      const response = (id: string) => {
        const packet = peer.send.mock.calls.find(([v]) => "call_id" in v && v.call_id === id)?.[0];
        return packet && "output" in packet ? JSON.parse(String(packet.output)) : null;
      };
      await vi.waitFor(() => expect(peer.audio).toHaveBeenCalled());
      peer.events.push(call("initial", "青山 主图"));
      await vi.waitFor(() => expect(response("initial")).toMatchObject({ newEvidenceCount: 1 }));
      const progress = "主图使用浅棕，正在查交接代号。";
      peer.events.push(call("next", "青山 交接", progress));
      await vi.waitFor(() => expect(response("next")).toMatchObject({ status: "no_new_evidence" }));
      expect(feedback).toHaveBeenCalledWith(expect.objectContaining({ stage: "lookup", progress }));
      peer.events.push(call("last", "青山 交接"));
      await vi.waitFor(() => expect(response("last")).toMatchObject({ status: "exhausted", retryable: false }));
      expect(recall).toHaveBeenCalledTimes(2);
    } finally { control.abort(); panel.close(); session.close(); }
  });

  it("preserves a pending voice lookup across speech until a model-confirmed correction", async () => {
    let finish!: (value: string[]) => void;
    const pending = new Promise<string[]>(resolve => { finish = resolve; });
    const recall = vi.fn(async (query: string, _signal: AbortSignal) => query === "first" ? pending : ["updated"]);
    const { session, panel, control, peers, offers, open, execute } = directTest({}, defaults, { lifetime: new AbortController().signal, recall });
    const call = (query: string) => ({ type: "tool.call", name: "recall_memory", call_id: query, arguments: { query } });
    try {
      const mic = (await open())!;
      mic.push(Buffer.alloc(2560, 8));
      for (let i = 0; i < 15; i++) mic.push(Buffer.alloc(1280));
      const peer = peers[0];
      await vi.waitFor(() => expect(peer.audio).toHaveBeenCalledTimes(16));
      peer.events.push(call("first"));
      await vi.waitFor(() => expect(recall).toHaveBeenCalledOnce());
      const first = recall.mock.calls[0]![1];
      expect(first.aborted).toBe(false);
      mic.push(Buffer.alloc(2560, 8));
      await vi.waitFor(() => expect(peer.audio).toHaveBeenCalledTimes(17));
      expect(first.aborted).toBe(false);
      peer.events.push({ ...call("second"), arguments: { query: "second", mode: "replace" } });
      await vi.waitFor(() => expect(first.aborted).toBe(true));
      finish(["stale"]);
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledWith(expect.objectContaining({
        call_id: "second", output: expect.stringContaining('"historicalReference":[{"content":"updated"}]'),
      })));
      expect(peer.send).toHaveBeenCalledWith(expect.objectContaining({
        call_id: "first", output: expect.stringContaining('"historicalReference":null'),
      }));
      expect(JSON.stringify(peer.send.mock.calls)).not.toContain("stale");
      expect(offers).toHaveLength(1);
      expect(execute).not.toHaveBeenCalled();
    } finally { control.abort(); panel.close(); session.close(); }
  });

  it("redelivers an ACKed nonce to a resumed voice peer before any new task notification, once", async () => {
    const nonce = "L-" + crypto.randomUUID();
    const trace = vi.fn(), recall = vi.fn(async () => [nonce]);
    const { session, panel, control, peers, offers, open, execute } =
      directTest({}, defaults, { lifetime: new AbortController().signal, recall, trace });
    const call = (id: string) => ({ type: "tool.call", name: "recall_memory", call_id: id, arguments: { query: "项目编号" } });
    try {
      const mic = (await open())!;
      mic.push(Buffer.alloc(2560, 9));
      for (let i = 0; i < 15; i++) mic.push(Buffer.alloc(1280));
      await vi.waitFor(() => expect(peers[0].audio).toHaveBeenCalledTimes(16));
      peers[0].events.push({ type: "memory.update", update: { update_id: "active", base_revision: 0,
        next_task_id: 5, upsert_tasks: [{ id: 4, title: "项目编号", source: "spoken_summary", state: "active" }] } }, call("old"));
      await vi.waitFor(() => expect(peers[0].send).toHaveBeenCalledWith(expect.objectContaining({
        call_id: "old", output: expect.stringContaining(nonce),
      })));
      const first = peers[0].send.mock.calls.find(([p]) => "call_id" in p && p.call_id === "old")![0] as { event_id: string };
      peers[0].events.push({ type: "input.accepted", client_event_id: first.event_id });
      await vi.waitFor(() => expect(trace).toHaveBeenCalledWith(expect.objectContaining({ stage: "result_accepted", call: "old" })));
      peers[0].failed = true;
      await vi.waitFor(() => expect(offers).toHaveLength(2));
      await vi.waitFor(() => expect(panel.state.reconnecting).toBeFalsy());
      expect(JSON.stringify(offers)).not.toContain(nonce);
      expect(peers[1].send).not.toHaveBeenCalled();
      peers[1].events.push(call("new"));
      await vi.waitFor(() => expect(peers[1].send).toHaveBeenCalledWith(expect.objectContaining({
        call_id: "new", output: expect.stringContaining(nonce),
      })));
      expect(trace).toHaveBeenCalledWith(expect.objectContaining({ stage: "sent", task: 4, scope: "task", call: "new",
        metrics: expect.objectContaining({ fresh: 0, redelivered: 1 }) }));
      peers[1].events.push(call("again"));
      await vi.waitFor(() => expect(peers[1].send).toHaveBeenCalledWith(expect.objectContaining({
        call_id: "again", output: expect.stringContaining('"historicalReference":null'),
      })));
      expect(recall).toHaveBeenCalledTimes(2);
      expect(execute).not.toHaveBeenCalled();
    } finally { control.abort(); panel.close(); session.close(); }
  });

  it("recalls twice on a shared peer, rejects unsolicited calls and never dispatches recall as a gesture", async () => {
    const recall = vi.fn(async (query: string) => [query === "兰亭" ? "first" : "second"]);
    const trace = vi.fn();
    const { session, panel, control, peers, offers, open, execute } = directTest({}, defaults, { lifetime: new AbortController().signal, recall, trace });
    const call = (id: string, query: string) => ({ type: "tool.call", name: "recall_memory", call_id: id, arguments: { query } });
    try {
      const opening = open(), typed = panel.submit("查项目代号");
      await opening;
      const peer = peers[0];
      peer.events.push(call("early", "兰亭"));
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledWith(expect.objectContaining({ type: "input.text.append" })), { timeout: 2500 });
      const event = peer.send.mock.calls.find(([value]) => "text" in value)![0] as { event_id: string };
      peer.events.push({ type: "input.accepted", client_event_id: event.event_id }, call("bad", " "), call("a", "兰亭"),
        call("a", "兰亭"), call("b", "河谷"));
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledWith(expect.objectContaining({
        call_id: "b", output: expect.stringContaining('"historicalReference":[{"content":"second"}]'),
      })));
      expect(peer.send).toHaveBeenCalledWith(expect.objectContaining({ call_id: "a", output: expect.stringContaining('"historicalReference":[{"content":"first"}]') }));
      const result = peer.send.mock.calls.find(([v]) => "call_id" in v && v.call_id === "a")![0] as { event_id: string };
      peer.events.push({ type: "input.accepted", client_event_id: result.event_id, delivery: "inference_transport" });
      await vi.waitFor(() => expect(trace).toHaveBeenCalledWith(expect.objectContaining({ stage: "result_accepted", call: "a" })));
      for (const id of ["early", "bad"]) expect(peer.send).toHaveBeenCalledWith(expect.objectContaining({ call_id: id, status: "failed" }));
      expect(recall).toHaveBeenCalledTimes(2);
      expect(offers).toHaveLength(1);
      expect(execute).not.toHaveBeenCalled();
      peer.events.push(batch(1, ready("end", { type: "computer.stop" })));
      await typed;
    } finally { control.abort(); panel.close(); session.close(); }
  });

  it("keeps recall live and writes only the original typed input and spoken summary after task completion", async () => {
    const lifetime = new AbortController().signal;
    const recall = vi.fn(async () => ["private historical reference"]);
    const complete = vi.fn();
    const { session, panel, control, peers, offers, open } = directTest(
      {}, { ...defaults, instructions: "private instruction" }, { lifetime, recall }, { lifetime, complete },
    );
    try {
      const opening = open(), typed = panel.submit("查项目代号");
      await opening;
      const peer = peers[0];
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledWith(expect.objectContaining({
        type: "input.text.append", text: "private instruction\n查项目代号",
      })), { timeout: 2500 });
      const append = peer.send.mock.calls.find(([p]) => "text" in p)![0] as { event_id: string; submission_id: string };
      peer.events.push({ type: "input.accepted", client_event_id: append.event_id },
        { type: "tool.call", name: "recall_memory", call_id: "lookup", arguments: { query: "代号" } });
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledWith(expect.objectContaining({
        call_id: "lookup", output: expect.stringContaining("private historical reference"),
      })));
      expect(complete).not.toHaveBeenCalled();
      peer.events.push({ type: "memory.update", update: { update_id: "finished", base_revision: 0, upsert_tasks: [
        { id: 1, state: "done", source: "typed", submission_id: append.submission_id, request: "model rewrite" },
        { id: 2, state: "done", source: "spoken_summary", request: "补充负责人" },
      ] } }, batch(1, ready("end", { type: "computer.stop" })));
      await typed;
      expect(complete.mock.calls).toEqual([
        [offers[0].history.id + ":1", "查项目代号", false],
        [offers[0].history.id + ":2", "补充负责人", true],
      ]);
      expect(recall).toHaveBeenCalledOnce();
    } finally { control.abort(); panel.close(); session.close(); }
  });

  it("shares one writer during a typed submission and an opening microphone, including a stop-only answer", async () => {
    const { session, panel, control, failed, renew, peers, offers, open } = directTest();
    try {
      const opening = open(), typed = panel.submit("Please keep the previous requirement.");
      await opening;
      await vi.waitFor(() => expect(peers[0].send).toHaveBeenCalledWith(expect.objectContaining({
        type: "input.text.append", text: "Please keep the previous requirement.",
      })), { timeout: 2000 });
      const append = peers[0].send.mock.calls[0][0] as { event_id: string };
      peers[0].events.push({ type: "input.accepted", client_event_id: append.event_id },
        { type: "memory.update", update: { update_id: "typed", base_revision: 0, next_task_id: 2,
          upsert_tasks: [{ id: 1, state: "done" }] } },
        batch(1, ready("end", { type: "computer.stop" })));
      await typed;
      expect(offers).toHaveLength(1);
      expect(peers[0].close).not.toHaveBeenCalled();
      expect(peers[0].send).toHaveBeenCalledWith(expect.objectContaining({
        results: [expect.objectContaining({ command_id: "end", status: "succeeded" })],
      }));
      expect(renew).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
      expect(panel.state.listening).toBe(true);
    } finally { control.abort(); panel.close(); session.close(); }
  });

  function voiceTest(sample: () => Promise<DesktopObservation | undefined> = async () => frame) {
    const events: object[] = [{ type: "session.created", session: { id: "s" } }];
    const peer = {
      offer: async () => "offer",
      answer: vi.fn(),
      image: vi.fn(),
      audio: vi.fn(async (_pcm: Buffer) => {}),
      close: vi.fn(),
      send: vi.fn(),
      poll: async () => ({ failed: false, messages: events.splice(0).map((e) => JSON.stringify(e)) }),
    };
    const socket = Object.assign(new EventEmitter(), {
      resume() {},
      terminate: vi.fn(),
      send() {
        socket.emit("message", Buffer.from(JSON.stringify({ type: "skydive.answer", sdp: "answer" })), false);
      },
    });
    const session = new NativeSession(
      { current: () => true, open: () => socket } as unknown as RealtimeConnection,
      sample,
      () => peer,
    );
    const control = new AbortController();
    const failed = vi.fn(), renew = vi.fn();
    const submit = vi.fn(async () => {});
    const open = () => session.openVoice(
      { acceptNativeCommands: submit } as unknown as Parameters<NativeSession["openVoice"]>[0],
      control.signal, failed, () => true, renew,
    );
    return { events, peer, session, control, failed, renew, submit, open };
  }

  it("dispatches native canvas, list and shapes in order without using a second planner or desktop input", async () => {
    const { session, events, control, peer, failed, renew } = voiceTest();
    const list = [{ canvas_id: "flow", status: "open" as const }];
    const command = vi.fn(async (step: { op: string }) => step.op === "canvasList" ? { canvases: list } : {});
    const run = vi.fn(), execute = vi.fn(), draw = vi.fn();
    const drawNative = vi.fn(async () => "applied" as const);
    const panel = new SideDiveSession({
      nativeSession: session, current: () => true, canvases: { command, drawNative, run },
      feed: { clear() {}, active: vi.fn(), probe: vi.fn(), referenceWindow: vi.fn(), watch: vi.fn(), sample: vi.fn() },
      display: { next: async () => frame, execute }, preferences: () => defaults, en: false, draw, changed() {},
      plan: session.plan.bind(session), endReview: () => session.retire(),
    });
    try {
      panel.listening(true);
      const mic = await session.openVoice(panel, control.signal, failed, () => panel.state.listening, renew);
      mic!.push(Buffer.alloc(2560, 7));
      events.push(batch(1,
        ready("open", { type: "computer.canvas", canvas_id: "flow", origin: [80, 30], size: [720, 480] }),
        ready("list", { type: "computer.canvas.list" }),
        ready("paint", { type: "computer.rect", drawing_id: "left", from: [210, 160], to: [330, 240], style: { fill: "blue" } }),
      ));
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledTimes(3));
      expect(command.mock.calls.map(([step]) => step.op)).toEqual(["canvas", "canvasList"]);
      expect(peer.send.mock.calls.map(([packet]) => packet.results)).toMatchObject([
        [{ command_id: "open", status: "succeeded" }],
        [{ command_id: "list", status: "succeeded", output: { canvases: list } }],
        [{ command_id: "paint", status: "succeeded" }],
      ]);
      expect(peer.send.mock.calls[1][0].results[0]).not.toHaveProperty("canvases");
      expect(drawNative).toHaveBeenCalledWith(expect.objectContaining({ drawingId: "left", fill: "#0088ff" }),
        expect.any(Symbol), expect.any(Function));
      expect(draw.mock.calls.some(([marks]) => marks?.length)).toBe(false);
      expect(run).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
    } finally { panel.close(); session.close(); }
  });

  it("keeps real dialogue and task evidence when a microphone stream delivers many command batches", async () => {
    const root = mkdtempSync(join(tmpdir(), "side-dive-commands-"));
    const store = new SideDivePreferencesStore(root, "fixture");
    const earlier = Array.from({ length: dialogueLimit - 4 }, (_, i) => ({
      speaker: i % 2 ? "assistant" as const : "user" as const, message: "earlier " + i,
    }));
    store.saveHistory(earlier);
    const save = vi.spyOn(store, "saveHistory");
    const { session, events, control, peer, failed, renew } = voiceTest();
    class Panel extends SideDiveSession {
      retained() {
        return { tasks: this.tasks.snapshot(), turns: this.journal.readingIndex(true),
          dialogue: this.history.filter(row => row.speaker !== "device") };
      }
    }
    let stream = false;
    const displayInput = vi.fn();
    const panel = new Panel({
      historyStore: store, nativeSession: session, current: () => true,
      feed: { clear() {}, active: vi.fn(), probe: vi.fn(), referenceWindow: vi.fn(), watch: vi.fn(), sample: vi.fn() },
      display: { next: async () => frame, execute: displayInput },
      preferences: () => defaults, en: false, draw() {}, changed() {}, endReview: () => session.retire(),
      async *plan(request, signal) {
        if (stream) yield* session.plan(request, signal);
        else yield { displayCommand: { op: "ask", text: "Reply" } };
      },
    });
    try {
      // These are literal typed and transcribed messages, including the old UI labels.
      await panel.submit("语音输入");
      await panel.submit("Voice input", true);
      const seeded = [...earlier, ...["语音输入", "Voice input"].flatMap(message => [
        { speaker: "user", message }, { speaker: "assistant", message: "Reply" },
      ])];
      expect(store.readHistory()).toEqual(seeded);
      const before = panel.retained();
      expect(before.turns.map(row => row.taskID)).toEqual([1, 2]);
      expect(before.tasks).toHaveLength(2);
      save.mockClear();
      stream = true;
      panel.listening(true);
      const mic = await session.openVoice(panel, control.signal, failed, () => panel.state.listening, renew);
      mic!.push(Buffer.alloc(2560, 7));
      for (let i = 1; i <= dialogueLimit + 2; i++) {
        events.push(batch(i, ready("cmd-" + i, { type: "computer.clear" })));
        await vi.waitFor(() => {
          expect(peer.send).toHaveBeenCalledTimes(i);
          expect(panel.state.busy).toBe(false);
        }, { interval: 5 });
        expect(peer.send.mock.calls[i - 1][0].results).toMatchObject([{ command_id: "cmd-" + i, status: "succeeded" }]);
      }
      expect(renew).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
      expect(displayInput).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(panel.retained()).toEqual(before);
      expect(new SideDivePreferencesStore(root, "fixture").readHistory()).toEqual(seeded);
      expect(new SideDivePreferencesStore(root, "another").readHistory()).toEqual([]);
    } finally {
      control.abort();
      panel.close();
      session.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["rate_limit_exceeded", "limit"],
    ["insufficient_quota", "limit"],
    ["model_budget_exceeded", "limit"],
    ["invalid_api_key", "authorization"],
    ["permission_denied", "authorization"],
  ])("returns %s on the first grant without reconnecting or exposing provider details", async (code, reason) => {
    const { events, peer, open, failed, renew, submit, session } = voiceTest();
    events.unshift({ type: "error", error: { code, message: "private provider detail" } });
    try {
      expect(await open()).toBeUndefined();
      expect(failed).toHaveBeenCalledExactlyOnceWith(reason);
      expect(peer.answer).toHaveBeenCalledOnce();
      expect(peer.close).toHaveBeenCalledOnce();
      expect(renew).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
    } finally { session.close(); }
  });

  it.each([true, false])("honors the final limit even with a pending action and a concurrent close (%s)", async closed => {
    const { events, peer, open, failed, renew, submit, session } = voiceTest();
    const poll = peer.poll;
    let disconnected = false;
    peer.poll = async () => ({ ...await poll(), failed: disconnected });
    try {
      const input = (await open())!;
      input.push(Buffer.alloc(3200, 5));
      events.push(batch(1, ready("held", move)), { type: "error", error: { type: "rate_limit_exceeded" } });
      disconnected = closed;
      await vi.waitFor(() => expect(failed).toHaveBeenCalledExactlyOnceWith("limit"), { timeout: 600 });
      input.push(Buffer.alloc(1280, 4));
      expect(peer.audio).toHaveBeenCalledOnce();
      expect(peer.answer).toHaveBeenCalledOnce();
      expect(peer.close).toHaveBeenCalledOnce();
      expect(renew).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
    } finally { session.close(); }
  });

  it("allows a fresh manual start after a limit without carrying over pending samples", async () => {
    const { events, peer, open, failed, session } = voiceTest();
    try {
      events.splice(0, 1, { type: "error", error: { code: "rate_limit_exceeded" } });
      expect(await open()).toBeUndefined();
      expect(failed).toHaveBeenCalledExactlyOnceWith("limit");
      events.push({ type: "session.created", session: { id: "fresh" } });
      const input = (await open())!;
      const pcm = Buffer.alloc(1280, 2);
      input.push(pcm);
      expect(peer.audio).toHaveBeenCalledExactlyOnceWith(pcm);
      expect(peer.answer).toHaveBeenCalledTimes(2);
      expect(failed).toHaveBeenCalledOnce();
    } finally { session.close(); }
  });

  it("returns a typed limit without sending a submission or retrying it as a transport error", async () => {
    const { events, session, peer } = voiceTest();
    events.unshift({ type: "error", error: { code: "rate_limit_exceeded", message: "private" } });
    const req = { desktop: frame, submissionID: "typed", instruction: "sample", conversation: [],
      preferences: defaults, en: true, guideOnly: false };
    try {
      await expect(session.plan(req, new AbortController().signal).next()).rejects.toMatchObject({
        reason: "limit", message: "limit",
      });
      expect(peer.answer).toHaveBeenCalledOnce();
      expect(peer.send).not.toHaveBeenCalled();
    } finally { session.close(); }
  });

  it.each([68, 248])("bounds unfinished audio writes and drains all %i packets in order without another microphone tick", async count => {
    const { open, session, peer, failed, renew } = voiceTest();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const received: Buffer[] = [];
    let inFlight = 0, peak = 0;
    peer.audio.mockImplementation(async pcm => {
      inFlight += pcm.length;
      peak = Math.max(peak, inFlight);
      await gate;
      received.push(pcm);
      inFlight -= pcm.length;
    });
    try {
      const input = (await open())!;
      const packets = Array.from({ length: count }, (_, i) => Buffer.alloc(1280, i % 4 ? i : 0));
      packets.push(Buffer.alloc(8192, 89));
      for (const pcm of packets) input.push(pcm);
      expect(peer.audio).toHaveBeenCalledTimes(5);
      expect(inFlight).toBe(6400);
      release();
      await vi.waitFor(() => expect(received.length).toBe(count + 2));
      expect(Buffer.concat(received).equals(Buffer.concat(packets))).toBe(true);
      expect(peak).toBe(6400);
      expect(inFlight).toBe(0);
      expect(renew).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
    } finally { release(); session.close(); }
  });

  it("does not release queued speech when an old writer completes after microphone revocation", async () => {
    const { open, session, peer, control, failed, renew } = voiceTest();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    peer.audio.mockImplementation(() => gate);
    try {
      const input = (await open())!;
      input.push(Buffer.alloc(6400, 1));
      input.push(Buffer.alloc(1280, 2));
      expect(peer.audio).toHaveBeenCalledOnce();
      control.abort();
      release();
      await gate;
      input.push(Buffer.alloc(1280, 3));
      expect(peer.audio).toHaveBeenCalledOnce();
      expect(peer.close).toHaveBeenCalledOnce();
      expect(renew).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
    } finally { release(); session.close(); }
  });

  it.each(["stale_observation", "input_cancelled"] as const)(
    "honors a provider withdrawal before %s while a background capture is blocked", async reason => {
      let release!: (view: DesktopObservation) => void;
      const gate = new Promise<DesktopObservation>(resolve => { release = resolve; });
      const sample = vi.fn(() => gate).mockResolvedValueOnce(frame);
      const { open, session, events, peer, control, submit, failed, renew } = voiceTest(sample);
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      submit.mockImplementation(() => pending);
      try {
        (await open())!.push(Buffer.alloc(2560, 7));
        await vi.waitFor(() => expect(sample).toHaveBeenCalledTimes(2));
        events.push(batch(1, ready("m", move), ready("dependent", click)));
        await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
        const req = { desktop: frame, submissionID: "poll", fromVoice: true, instruction: "voice",
          conversation: [], preferences: defaults, en: true, guideOnly: false };
        const cmd = (await session.plan(req, control.signal).next()).value!.displayCommand!;
        expect(session.valid(cmd)).toBe(true);
        events.push(batch(2, { op: "cancelled", command_id: "m" }));
        await vi.waitFor(() => expect(session.valid(cmd)).toBe(false));
        expect(await session.receipt(cmd, false, reason)).toBe(true);
        expect((await session.plan(req, control.signal).next()).value!.nativeIdle).toBeTruthy();
        expect(sample).toHaveBeenCalledTimes(2);
        expect(peer.send).not.toHaveBeenCalled();
        expect(failed).not.toHaveBeenCalled();
        expect(renew).not.toHaveBeenCalled();
        control.abort();
        release({ ...frame, image: "data:image/jpeg;base64,BB" });
        await gate;
        expect(peer.image).toHaveBeenCalledOnce();
      } finally { session.close(); finish(); release(frame); }
    });

  it("measures the oldest actual capture in a batch and keeps absent timestamps unknown", () => {
    const now = 1_797_947_000_000, ntp = now + 2_208_988_800_000;
    expect(oldestCaptureAgeMs([ready("a", move), { op: "cancelled", command_id: "b" }], now)).toBeUndefined();
    expect(oldestCaptureAgeMs([
      { ...ready("c", move), input_video_capture_ntp_ms: ntp - 12_345 },
      { ...ready("d", click), input_video_capture_ntp_ms: ntp - 25 },
    ], now)).toBe(12_345);
  });

  it("returns tool results only to their call and never replays a speculative tail after a miss", async () => {
    let time = 65;
    const { open, session, events, peer, control, submit, renew, failed } = voiceTest(async () =>
      ({ ...frame, layout: { ...frame.layout, captureTime: ++time } }));
    events[0] = { type: "session.created", session: { id: "s", tools: ["open_app"] } };
    const issued: string[] = [];
    submit.mockImplementation(async () => {
      const req = { desktop: frame, submissionID: "tools", fromVoice: true, instruction: "voice",
        conversation: [], preferences: defaults, en: true, guideOnly: false };
      const item = (await session.plan(req, control.signal).next()).value!.displayCommand!;
      issued.push(item.op);
      await session.receipt(item, issued.length > 1, "application_not_found");
      await session.plan(req, control.signal).next();
      session.retire();
    });
    try {
      const mic = await open();
      events.push(call("early"));
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledTimes(1));
      expect(submit).not.toHaveBeenCalled();
      mic!.push(Buffer.alloc(2560, 7));
      events.push(call("early"), call("a"), batch(1, ready("b", move), ready("press", click)), call("c"));
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledTimes(4));
      expect(issued).toEqual(["open_app"]);
      const tool = (call_id: string, reason: string) => expect.objectContaining({ type: "tool.result.submit",
        call_id, status: "failed", output: JSON.stringify({ reason }) });
      expect(peer.send.mock.calls).toEqual([[tool("early", "before_input")], [tool("a", "application_not_found")],
        [expect.objectContaining({ results: ["b", "press"].map(command_id => expect.objectContaining({ command_id, status: "failed" })) })],
        [tool("c", "prior_action_failed")]]);
      events.push(call("d"), call("d"));
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledTimes(5));
      expect(peer.send).toHaveBeenLastCalledWith(expect.objectContaining({ type: "tool.result.submit",
        call_id: "d", status: "succeeded", output: JSON.stringify({ foreground: true }) }));
      expect(issued).toEqual(["open_app", "open_app"]);
      expect(renew).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
    } finally { session.close(); }
  });

  it("consumes a withdrawal before dispatch without a receipt, replay or connection failure", async () => {
    const { open, session, events, peer, control, submit, failed, renew } = voiceTest();
    const observed: string[] = [];
    const errors: unknown[] = [];
    let idle = 0;
    submit.mockImplementation(async () => {
      try {
        const req = { desktop: frame, submissionID: String(idle), fromVoice: true, instruction: "voice",
          conversation: [], preferences: defaults, en: true, guideOnly: false };
        const item = (await session.plan(req, control.signal).next()).value!;
        const cmd = item.displayCommand!;
        observed.push(cmd.op);
        if (!idle) {
          events.push(batch(2, { op: "cancelled", command_id: "m" }));
          await vi.waitFor(() => expect(session.valid(cmd)).toBe(false));
          expect(await session.receipt(cmd, false, "stale_observation")).toBe(true);
        } else await session.receipt(cmd, true);
        const next = (await session.plan(req, control.signal).next()).value!;
        if (next.nativeIdle) idle++;
      } catch (error) { errors.push(error); }
      finally { session.retire(); }
    });
    try {
      (await open())!.push(Buffer.alloc(2560, 7));
      events.push(batch(1, ready("m", move), ready("dependent", click)));
      await vi.waitFor(() => expect(idle).toBe(1));
      expect(peer.send).not.toHaveBeenCalled();
      events.push(batch(3, ready("new", { type: "computer.clear" })));
      await vi.waitFor(() => expect(idle).toBe(2));
      expect(errors).toEqual([]);
      expect(observed).toEqual(["move", "clear"]);
      expect(peer.send).toHaveBeenCalledTimes(1);
      expect(renew).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
      expect(peer.close).not.toHaveBeenCalled();
    } finally { session.close(); }
  });

  it("renews a stalled fragment even before the first complete command, without a listener failure", async () => {
    const { open, session, events, peer, submit, failed, renew } = voiceTest();
    const initial = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(initial);
    try {
      (await open())!.push(Buffer.alloc(2560, 7));
      events.push(batch(1, { op: "begin", command_id: "a", command_type: "computer.text" }));
      await vi.waitFor(() => expect(events).toHaveLength(0));
      clock.mockReturnValue(initial + 10_001);
      await vi.waitFor(() => expect(renew).toHaveBeenCalledOnce());
      expect(peer.close).toHaveBeenCalledOnce();
      expect(failed).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
      expect(peer.send).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); session.close(); }
  });

  it("sends a failed receipt for stale proposals and stays on the same peer without replay", async () => {
    let revision = 5;
    let clock = 70;
    const fresh = () => ({ ...frame, layout: { ...frame.layout, captureTime: ++clock },
      boundary: { ...frame.boundary!, inputRevision: revision } });
    const { open, session, events, peer, control, submit, renew } = voiceTest(async () => fresh());
    const issued: string[] = [];
    submit.mockImplementation(async () => {
      revision = 6;
      const req = { desktop: fresh(), submissionID: "stale", fromVoice: true, instruction: "voice",
        conversation: [], preferences: defaults, en: true, guideOnly: false };
      const item = (await session.plan(req, control.signal).next()).value!;
      if (item.displayCommand) {
        issued.push(item.displayCommand.op);
        await session.receipt(item.displayCommand, true);
        await session.plan(req, control.signal).next();
      } else expect(item.nativeIdle).toEqual({ listening: true });
      session.retire();
    });
    try {
      (await open())!.push(Buffer.alloc(2560, 7));
      events.push(batch(1, ready("old", move), ready("press", click)));
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledTimes(1));
      expect(issued).toEqual([]);
      expect(peer.send).toHaveBeenCalledWith(expect.objectContaining({ results: ["old", "press"].map(command_id =>
        expect.objectContaining({command_id, status: "failed"})) }));
      events.push(batch(2, ready("fresh", move)));
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledTimes(2));
      expect(issued).toEqual(["move"]);
      expect(renew).not.toHaveBeenCalled();
      expect(peer.close).not.toHaveBeenCalled();
    } finally { session.close(); }
  });
  it.each(["reserved", "authorized"] as const)(
    "distinguishes a physical takeover during a %s input, including a late worker callback", async phase => {
      let revision = 5, clock = 20, held = false;
      const sample = async () => {
        const layout = { ...frame.layout, captureTime: ++clock };
        return { ...frame, layout, currentLayout: () => layout,
          boundary: { inputRevision: revision, buttonsDown: false, keysDown: held } };
      };
      const { session, events, peer, control, failed, renew } = voiceTest(sample);
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const permission: boolean[] = [];
      const execute = vi.fn(async (_step, _frame, _signal, _id, _review, authorize) => {
        if (phase === "authorized") permission.push(authorize());
        await pending;
        if (phase === "reserved") permission.push(authorize());
        return { dispatch: phase === "reserved" ? "not_sent" as const : "uncertain" as const };
      });
      const panel = new SideDiveSession({
        nativeSession: session, current: () => true,
        feed: { clear() {}, active: vi.fn(), probe: vi.fn(), referenceWindow: vi.fn(), watch: vi.fn(), sample: vi.fn() },
        display: { next: sample, execute }, preferences: () => defaults,
        en: true, draw() {}, changed() {}, endReview: () => session.retire(),
        endModel: () => session.retire(), plan: session.plan.bind(session),
      });
      const results = () => peer.send.mock.calls.flatMap(([packet]) =>
        packet.results.map((r: { command_id: string; status: string }) => [r.command_id, r.status]));
      try {
        panel.listening(true);
        const mic = (await session.openVoice(panel, control.signal, failed, () => panel.state.listening, renew))!;
        mic.push(Buffer.alloc(2560, 7));
        events.push(batch(1, ready("first", { type: "computer.text", text: "example" }), ready("dependent", move)));
        await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
        expect(session.interruptBeforeInput("different-submission")).toBe(false);
        held = true;
        panel.input("key", { kind: "key", edge: "down", inputRevision: ++revision,
          keyAt: 1, inputAt: 1, keysDown: true, buttonsDown: false });
        release();
        await vi.waitFor(() => expect(permission).toEqual([phase === "authorized"]));
        if (phase === "authorized") {
          await vi.waitFor(() => expect(renew).toHaveBeenCalledOnce());
          expect(peer.close).toHaveBeenCalledOnce();
          expect(results()).toEqual([]);
          return;
        }
        expect(results()).toEqual([["first", "failed"]]);
        events.push(batch(2, { op: "begin", command_id: "tail", command_type: "computer.text" }));
        await vi.waitFor(() => expect(events).toHaveLength(0));
        held = false;
        revision++;
        events.push(batch(3, ready("tail", { type: "computer.text", text: "stale" })));
        await vi.waitFor(() => expect(results()).toEqual([
          ["first", "failed"], ["dependent", "failed"], ["tail", "failed"],
        ]));
        events.push(batch(4, ready("old-retry", move)));
        await vi.waitFor(() => expect(results()).toContainEqual(["old-retry", "failed"]));
        for (let i = 0; i < 15; i++) mic.push(Buffer.alloc(1280));
        mic.push(Buffer.alloc(2560, 7));
        events.push(batch(5, ready("fresh", { type: "computer.clear" })));
        await vi.waitFor(() => expect(results()).toContainEqual(["fresh", "succeeded"]));
        expect(execute).toHaveBeenCalledOnce();
        expect(renew).not.toHaveBeenCalled();
        expect(failed).not.toHaveBeenCalled();
        expect(peer.close).not.toHaveBeenCalled();
      } finally {
        release();
        control.abort();
        panel.close();
        session.close();
      }
    },
  );

  it.each(["released", "unassigned", "unconfirmed", "lost", "old_picture", "held"])(
    "does not replay a partial drag or its tail, continuing only after a released drag and fresh picture (%s)", async mode => {
      const { close, speak, sample, peer, execute, renew, failed, trace } = await openCombined(async () => []);
      try {
        await speak(mode !== "unassigned");
        const picture = (time: number) => {
          const layout = { ...frame.layout, captureTime: time,
            displays: frame.layout.displays.map(d => ({ ...d, captureTime: time })) };
          return { ...frame, layout, currentLayout: () => layout };
        };
        sample.mockImplementation(async () => picture(performance.now()));
        let releaseTime = 0;
        execute.mockImplementation(async (mapped, _view, _signal, _id, _review, authorize) => {
          if (!authorize()) throw Error("not admitted");
          if (mapped.input.action === "move") return { dispatch: "sent", afterMs: 1 };
          if (mapped.input.action !== "drag") throw Error("unexpected dependent input");
          releaseTime = Math.floor(performance.now());
          if (mode === "old_picture" || mode === "held") sample.mockImplementation(async () => {
            return { ...picture(mode === "held" ? performance.now() : releaseTime),
              boundary: { ...frame.boundary!, buttonsDown: mode === "held" } };
          });
          return { dispatch: "uncertain", reason: mode === "lost" ? "no_receipt" : "drag_destination_changed",
            dragReleased: mode === "unconfirmed" ? undefined : true, afterMs: releaseTime };
        });
        peer.events.push(batch(1, ready("origin", move), ready("down", { type: "computer.drag", button: "left" }),
          ready("path", { ...move, x: { relative: 100 } }), ready("up", { type: "computer.release" }),
          ready("dependent", click)));
        await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
        if (mode === "released" || mode === "unassigned") {
          await vi.waitFor(() => expect(peer.send).toHaveBeenCalledWith(expect.objectContaining({
            results: ["down", "path", "up", "dependent"].map(command_id =>
              expect.objectContaining({ command_id, status: "failed", code: "execution_failed" })),
          })));
          expect(trace).toHaveBeenCalledWith(expect.objectContaining({ stage: "drag_released", reason: "fresh_picture" }));
          peer.events.push(batch(2, ready("continue", { type: "computer.clear" })));
          await vi.waitFor(() => expect(peer.send).toHaveBeenCalledWith(expect.objectContaining({
            results: [expect.objectContaining({ command_id: "continue", status: "succeeded" })],
          })));
          expect(renew).not.toHaveBeenCalled();
          expect(peer.close).not.toHaveBeenCalled();
        } else {
          await vi.waitFor(() => expect(peer.close).toHaveBeenCalled());
        }
        expect(execute).toHaveBeenCalledTimes(2);
        expect(failed).not.toHaveBeenCalled();
      } finally { close(); }
    });

  it("retires a cancelled native gesture and its dependent click without losing the live conversation", async () => {
    let revision = 5, captureTime = 60;
    const sample = async () => {
      const layout = { ...frame.layout, captureTime: ++captureTime };
      return { ...frame, layout, currentLayout: () => layout,
        boundary: { inputRevision: revision, buttonsDown: false, keysDown: false } };
    };
    const { session, events, peer, control, failed, renew } = voiceTest(sample);
    const execute = vi.fn(async () => {
      revision++;
      return { dispatch: "not_sent" as const, reason: "input_cancelled" };
    });
    const panel = new SideDiveSession({
      nativeSession: session, current: () => true,
      feed: { clear() {}, active: vi.fn(), probe: vi.fn(), referenceWindow: vi.fn(), watch: vi.fn(), sample: vi.fn() },
      display: { next: sample, execute }, preferences: () => defaults,
      en: true, draw() {}, changed() {}, endReview: () => session.retire(),
      endModel: () => session.retire(), plan: session.plan.bind(session),
    });
    try {
      panel.listening(true);
      const mic = (await session.openVoice(panel, control.signal, failed, () => panel.state.listening, renew))!;
      mic.push(Buffer.alloc(2560, 7));
      events.push(batch(1, ready("move", move), ready("click", click)));
      await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
      const results = () => peer.send.mock.calls.flatMap(([e]) => e.results.map((r: {command_id: string; status: string}) =>
        [r.command_id, r.status]));
      await vi.waitFor(() => expect(results()).toEqual([["move", "failed"], ["click", "failed"]]));
      expect(panel.state.phase).not.toBe("error");
      expect(peer.close).not.toHaveBeenCalled();
      expect(renew).not.toHaveBeenCalled();
      // The microphone still belongs to the user, including the rest of
      // their sentence. Finishing it must not authorize a dependent input.
      mic.push(Buffer.alloc(2560, 11));
      events.push(batch(2, ready("late", click)));
      await vi.waitFor(() => expect(results()).toContainEqual(["late", "failed"]));
      const previousCapture = 2_208_988_800_000 + Date.now() - 40;
      for (let i = 0; i < 15; i++) mic.push(Buffer.alloc(1280));
      mic.push(Buffer.alloc(2560, 7));
      // An old retry can arrive just after the next utterance starts.
      // Its source frame predates that utterance even though delivery does not.
      events.push(batch(3, { ...ready("retry", move), input_video_capture_ntp_ms: previousCapture }));
      await vi.waitFor(() => expect(results()).toContainEqual(["retry", "failed"]));
      events.push(batch(4, { ...ready("retry-click", click), input_video_capture_ntp_ms: previousCapture }));
      await vi.waitFor(() => expect(results()).toContainEqual(["retry-click", "failed"]));
      expect(execute).toHaveBeenCalledOnce();
      expect(peer.audio).toHaveBeenCalledTimes(18);
      events.push(batch(5, { ...ready("new", { type: "computer.clear" }),
        input_video_capture_ntp_ms: 2_208_988_800_000 + Date.now() }));
      await vi.waitFor(() => expect(results()).toContainEqual(["new", "succeeded"]));
      expect(peer.answer).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledOnce();
      expect(failed).not.toHaveBeenCalled();
      expect(renew).not.toHaveBeenCalled();
    } finally {
      control.abort();
      panel.close();
      session.close();
    }
  });

  it.each(["stream", "pressed", "after-offer"] as const)(
    "keeps listening after input changes with a pending %s and never dispatches its tail", async mode => {
      let revision = 5, time = 55, down = false;
      const fresh = () => ({ ...frame, layout: { ...frame.layout, captureTime: ++time },
        boundary: { inputRevision: revision, buttonsDown: down, keysDown: false } });
      const { open, session, events, peer, control, submit, renew, failed } = voiceTest(async () => fresh());
      const issued: string[] = [], errors: unknown[] = [];
      let run = 0, idle = 0;
      submit.mockImplementation(async () => {
        const req = { desktop: fresh(), submissionID: String(++run), fromVoice: true, instruction: "voice",
          conversation: [], preferences: defaults, en: true, guideOnly: false };
        if (run === 1 && mode !== "after-offer") {
          revision++;
          down = mode === "pressed";
          req.desktop = fresh();
        }
        try {
          while (true) {
            const item = (await session.plan(req, control.signal).next()).value!;
            if (item.nativeIdle) { idle++; return; }
            const cmd = item.displayCommand!;
            issued.push(cmd.op);
            if (run === 1 && mode === "after-offer") {
              revision++;
              if (!await session.receipt(cmd, false, "user_input_changed")) throw Error("lost after miss");
            } else await session.receipt(cmd, true);
          }
        } catch (e) { errors.push(e); }
        finally { session.retire(); }
      });
      try {
        const mic = (await open())!;
        mic.push(Buffer.alloc(2560, 7));
        const text: AppUpdate = { op: "begin", command_id: "text", command_type: "computer.text" };
        const delta: AppUpdate = { op: "delta", command_id: "text", field: "text", append: "a" };
        events.push(batch(1, ready("move", move), ready("click", click), ...(mode === "stream" ? [text, delta] : [])));
        await vi.waitFor(() => expect(submit).toHaveBeenCalled());
        if (mode === "stream") events.push(batch(2, ready("text", { type: "computer.text", text: "abc" })));
        down = false;
        expect(errors).toEqual([]);
        await vi.waitFor(() => expect(idle).toBe(1));
        if (mode === "after-offer") {
          for (let n = 0; n < 15; n++) mic.push(Buffer.alloc(1280));
          mic.push(Buffer.alloc(2560, 7));
        }
        events.push(batch(mode === "stream" ? 3 : 2, ready("fresh", { type: "computer.clear" })));
        await vi.waitFor(() => expect(idle).toBe(2));
        expect(issued).toEqual(mode === "after-offer" ? ["move", "clear"] : ["clear"]);
        const out = (peer.send.mock.calls as unknown as [{results: {command_id:string; status:string}[]}][])
          .flatMap(([p]) => p.results.map(row => [row.command_id, row.status]));
        expect(out).toEqual([["move","failed"],["click","failed"],
          ...(mode === "stream" ? [["text","failed"]] : []),["fresh","succeeded"]]);
        expect(renew).not.toHaveBeenCalled();
        expect(failed).not.toHaveBeenCalled();
        expect(peer.close).not.toHaveBeenCalled();
      } finally { session.close(); }
    },
  );

  it("reports the real foreground tile and keeps focus timeouts distinct from unknown launches", async () => {
    let clock = 70;
    const picture = () => ({ ...frame, layout: { ...frame.layout, topology: 4, captureTime: ++clock,
      size: [960, 1280] as const, displays: [
        { ...frame.layout.displays[0], imageRect: [0, 640, 960, 640] as const },
        { ...frame.layout.displays[0], role: "screen" as const, displayID: 12, bounds: [0, -640, 960, 640] as const },
      ] } });
    const { open, session, events, peer, control, submit, renew } = voiceTest(async () => picture());
    events[0] = { type: "session.created", session: { id: "s", tools: ["open_app"] } };
    let count = 0;
    submit.mockImplementation(async () => {
      const req = { desktop: picture(), submissionID: "app", fromVoice: true, instruction: "voice",
        conversation: [], preferences: defaults, en: true, guideOnly: false };
      const cmd = (await session.plan(req, control.signal).next()).value!.displayCommand!;
      if (!count++) await session.receipt(cmd, false, "application_not_frontmost");
      else await session.receipt(cmd, true, undefined, 7);
      await session.plan(req, control.signal).next();
      session.retire();
    });
    try {
      (await open())!.push(Buffer.alloc(2560, 7));
      events.push(call("obstructed"), batch(1, ready("tail", move)));
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledTimes(2));
      expect(JSON.parse(peer.send.mock.calls[0][0].output)).toEqual({
        reason: "application_not_frontmost", foreground: false, launchMayHaveOccurred: true });
      expect(peer.send.mock.calls[1][0].results[0]).toMatchObject({ command_id: "tail", status: "failed" });
      events.push(call("new"));
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledTimes(3));
      expect(JSON.parse(peer.send.mock.calls[2][0].output)).toEqual({
        foreground: true, foregroundDisplay: { primary: true, imageRect: [0, 640, 960, 640] } });
      expect(renew).not.toHaveBeenCalled();
    } finally { session.close(); }
  });

  it("streams silent pre-roll without authorizing a command or poisoning the first turn", async () => {
    const { open, session, events, peer, submit, failed } = voiceTest();
    try {
      const mic = await open();
      mic!.push(Buffer.alloc(3200));
      events.push(batch(1, ready("a", move), ready("b", click)));
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledOnce());
      expect(peer.send).toHaveBeenCalledWith(expect.objectContaining({ results: [
        expect.objectContaining({ command_id: "a", status: "failed" }),
        expect.objectContaining({ command_id: "b", status: "failed" }),
      ] }));
      expect(submit).not.toHaveBeenCalled();
      mic!.push(Buffer.alloc(2560, 7));
      events.push(batch(2, ready("b", click)), batch(3, ready("c", move)));
      await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
      expect(failed).not.toHaveBeenCalled();
    } finally { session.close(); }
  });

  it("acknowledges an idle stop once without replacing the live connection or resetting command IDs", async () => {
    const { open, session, events, peer, control, submit, renew, failed } = voiceTest();
    const delivered: string[] = [];
    submit.mockImplementation(async () => {
      const req = { desktop: frame, submissionID: "batch-" + delivered.length, fromVoice: true, instruction: "",
        conversation: [], preferences: defaults, en: true, guideOnly: false };
      const first = await session.plan(req, control.signal).next();
      const command = first.value!.displayCommand!;
      delivered.push(command.op);
      if (command.op !== "stop") {
        await session.receipt(command, true);
        await session.plan(req, control.signal).next();
      }
      session.retire();
    });
    try {
      const mic = await open();
      mic!.push(Buffer.alloc(2560, 7));
      const first = ready("first", { type: "computer.clear" });
      const done = ready("done", { type: "computer.stop" });
      events.push(batch(1, first));
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledOnce());
      events.push(batch(2, done), batch(3, done));
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledTimes(2));
      mic!.push(Buffer.alloc(2560, 8));
      events.push(batch(4, first), batch(5, ready("second", { type: "computer.clear" })));
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledTimes(3));
      expect(peer.send.mock.calls.map(([p]) => p.results.map((r: { command_id: string; status: string }) =>
        [r.command_id, r.status]))).toEqual([[["first", "succeeded"]], [["done", "succeeded"]], [["second", "succeeded"]]]);
      expect(delivered).toEqual(["clear", "clear"]);
      expect(peer.answer).toHaveBeenCalledOnce();
      expect(peer.close).not.toHaveBeenCalled();
      expect(renew).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
    } finally { session.close(); }
  });

  it.each(["hangup", "held", "queued", "confirm", "mixed", "partial"])(
    "keeps the cancellation path for %s at a task boundary", mode => {
      const q = new NativeCommands(frame);
      const finished = vi.fn();
      const stop = ready("end", { type: mode === "hangup" ? "computer.hangup" : "computer.stop" });
      let seq = 1;
      if (mode === "held") {
        q.accept(batch(seq++, ready("origin", move), ready("down", { type: "computer.drag", button: "left" })), frame);
        q.take(frame);
      }
      if (mode === "queued") q.accept(batch(seq++, ready("queued", move)), frame);
      if (mode === "confirm") q.accept(batch(seq++, ready("confirm", {
        type: "computer.confirm", action: "click", at: [10, 10], ms: 500,
      })), frame);
      if (mode === "partial")
        q.accept(batch(seq++, { op: "begin", command_id: "open", command_type: "computer.move" }), frame);
      q.accept(batch(seq, ...(mode === "mixed" ? [ready("move", move)] : []), stop), frame, undefined, true, finished);
      expect(finished).not.toHaveBeenCalled();
      expect(q.ended).toBe(true);
      expect(q.take(frame)?.command.op).toBe(mode === "hangup" ? "hangup" : "stop");
      expect(q.available).toBe(false);
    },
  );

  it("validates a stop and keeps the ordered stream checks across a completed task", () => {
    const finished = vi.fn();
    const invalid = new NativeCommands(frame);
    expect(() => invalid.accept(batch(1, ready("bad", { type: "computer.stop", extra: true })),
      frame, undefined, true, finished)).toThrow();
    expect(finished).not.toHaveBeenCalled();
    const q = new NativeCommands(frame);
    q.accept(batch(1, ready("end", { type: "computer.stop" })), frame, undefined, true, finished);
    expect(finished).toHaveBeenCalledExactlyOnceWith("end");
    expect(q.ended).toBe(false);
    expect(() => q.accept(batch(1, ready("replay", move)), frame)).toThrow();
    expect(q.available).toBe(false);
  });

  it("declines an unsupported extension once and processes a subsequent clear on the same stream", async () => {
    const { open, session, events, peer, control, submit, renew, failed } = voiceTest();
    const req = { desktop: frame, submissionID: "clear", fromVoice: true, instruction: "voice",
      conversation: [], preferences: defaults, en: true, guideOnly: false };
    submit.mockImplementation(async () => {
      const next = await session.plan(req, control.signal).next();
      expect(next.value!.displayCommand).toEqual({ op: "clear" });
      await session.receipt(next.value!.displayCommand!, true);
      session.retire();
    });
    try {
      const mic = await open();
      mic!.push(Buffer.alloc(2560, 7));
      const unknown = ready("unknown", { type: "computer.extension" });
      events.push(batch(1, unknown), batch(2, unknown), batch(3, ready("clear", { type: "computer.clear" })));
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledTimes(2));
      expect(peer.send).toHaveBeenNthCalledWith(1, expect.objectContaining({
        results: [expect.objectContaining({ command_id: "unknown", status: "failed", code: "execution_failed" })],
      }));
      expect(peer.send).toHaveBeenNthCalledWith(2, expect.objectContaining({
        results: [expect.objectContaining({ command_id: "clear", status: "succeeded" })],
      }));
      expect(submit).toHaveBeenCalledOnce();
      expect(renew).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
      expect(peer.close).not.toHaveBeenCalled();
    } finally { session.close(); }
  });

  it("reports the missed action and all unsent dependents, then accepts only a new batch on the same live peer", async () => {
    let clockMs = 60;
    const { open, session, events, peer, control, submit, renew, failed } = voiceTest(async () => ({
      ...frame, layout: { ...frame.layout, captureTime: ++clockMs },
    }));
    const issued: string[] = [];
    submit.mockImplementation(async () => {
      const req = { desktop: frame, submissionID: "new-picture", fromVoice: true, instruction: "voice",
        conversation: [], preferences: defaults, en: true, guideOnly: false };
      const item = (await session.plan(req, control.signal).next()).value!.displayCommand!;
      issued.push(item.op);
      const accepted = await session.receipt(item, item.op !== "hotkey");
      if (!accepted) throw Error("lost the active operator");
      await session.plan(req, control.signal).next();
      session.retire();
    });
    try {
      const mic = await open();
      mic!.push(Buffer.alloc(2560, 7));
      events.push(batch(1, ready("a", { type: "computer.hotkey", name: "space_left" }),
        ready("b", { type: "computer.text", text: "must not reach the desktop" }),
        ready("c", { type: "computer.press", key: "enter" })));
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledOnce());
      expect(issued).toEqual(["hotkey"]);
      expect(peer.image).toHaveBeenCalledTimes(2);
      expect(peer.image.mock.invocationCallOrder.at(-1)).toBeLessThan(peer.send.mock.invocationCallOrder[0]);
      expect(peer.send).toHaveBeenCalledWith(expect.objectContaining({
        results: ["a", "b", "c"].map(command_id => expect.objectContaining({
          command_id, status: "failed", code: "execution_failed",
        })),
      }));
      events.push(batch(2, ready("d", move)));
      await vi.waitFor(() => expect(peer.send).toHaveBeenCalledTimes(2));
      expect(issued).toEqual(["hotkey", "move"]);
      expect(peer.close).not.toHaveBeenCalled();
      expect(renew).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
    } finally { session.close(); }
  });

  it("rebases the cursor from the observed desktop and keeps terminal IDs after dropping a speculative move", () => {
    const q = new NativeCommands(frame);
    q.accept(batch(1, ready("a", move), ready("b", click)), frame);
    const item = q.take(frame)!;
    const observed = { ...frame, layout: { ...frame.layout, cursorPosition: [72, 59] as [number,number], cursorDisplayID: 7 } };
    expect(q.discardFollowing(item, observed)).toMatchObject([{ ids: ["b"] }]);
    expect(q.available).toBe(false);
    q.accept(batch(2, ready("c", click)), observed);
    expect(q.take(observed)).toMatchObject({ command: { op: "click", x: 72, y: 59 } });
    q.accept(batch(3, ready("b", click)), observed);
    expect(q.take(observed)).toBeUndefined();
  });

  it.each(["stale", "takeover", "unreleased", "cancelled", "held"] as const)(
    "never resumes a failed action across %s", mode => {
      const q = new NativeCommands(frame);
      q.accept(batch(1, ready("a", move), ready("b", click)), frame);
      const item = q.take(frame)!;
      const next = { ...frame, current: () => mode !== "stale",
        boundary: { inputRevision: mode === "takeover" ? 6 : 5, keysDown: mode === "held", buttonsDown: false } };
      if (mode === "cancelled") q.accept(batch(2, { op: "cancelled", command_id: "a" }), frame);
      if (mode === "unreleased") q.accept(batch(2, ready("hold", { type: "computer.hold", key: "shift" })), frame);
      expect(q.discardFollowing(item, next)).toBeUndefined();
    });

  it("handles a late batch on the same microphone without fabricating an ask", async () => {
    let clockMs = frame.layout.captureTime;
    const { open, session, events, peer, control, submit, renew, failed } = voiceTest(async () => ({
      ...frame, layout: { ...frame.layout, captureTime: ++clockMs },
    }));
    const delivered: string[] = [];
    const idle: unknown[] = [];
    submit.mockImplementation(async () => {
      const req = { desktop: frame, submissionID: String(delivered.length), fromVoice: true,
        instruction: "voice", conversation: [], preferences: defaults, en: true, guideOnly: false };
      const first = await session.plan(req, control.signal).next();
      const command = first.value!.displayCommand!;
      delivered.push(command.op);
      await session.receipt(command, command.op !== "click");
      const drained = await session.plan(req, control.signal).next();
      idle.push(drained.value);
      session.retire();
    });
    try {
      const mic = await open();
      mic!.push(Buffer.alloc(2560, 7));
      events.push(batch(1, ready("first", move)));
      await vi.waitFor(() => expect(idle).toHaveLength(1));
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60000);
      try {
        events.push(batch(2, ready("second", click)));
        await vi.waitFor(() => expect(idle).toHaveLength(2));
      } finally { clock.mockRestore(); }
      expect(peer.send).toHaveBeenLastCalledWith(expect.objectContaining({
        results: [expect.objectContaining({ command_id: "second", status: "failed", code: "execution_failed" })],
      }));
      events.push(batch(3, ready("third", move)));
      await vi.waitFor(() => expect(idle).toHaveLength(3));
      expect(delivered).toEqual(["move", "click", "move"]);
      for (const result of idle) expect(result).toEqual({ nativeIdle: { listening: true } });
      expect(renew).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
      expect(peer.close).not.toHaveBeenCalled();
    } finally { session.close(); }
  });

  it.each(["preflight", "not sent", "task stop", "muted", "closed"])("discards the full unconfirmed queue after %s", async mode => {
    const { events, peer, session, control, failed, renew, submit, open } = voiceTest();
    const issued: string[] = [];
    submit.mockImplementation(async () => {
      if (mode === "preflight") return;
      const task = session.plan({
        desktop: frame, submissionID: "turn", fromVoice: true, instruction: "voice",
        conversation: [], preferences: defaults, en: false, guideOnly: false,
      }, control.signal);
      const first = await task.next();
      issued.push(first.value!.displayCommand!.op);
      session.retire();
      if (mode === "task stop") session.retire(); // endReview and endModel can run in the same turn.
      if (mode === "muted") control.abort();
      if (mode === "closed") session.close();
    });
    try {
      const mic = await open();
      mic!.push(Buffer.alloc(2560, 7));
      events.push(batch(1, ready("first", move), ready("second", mode === "task stop" ? { type: "computer.stop" } : click)));
      await vi.waitFor(() => expect(peer.close).toHaveBeenCalledOnce());
      expect(issued).toEqual(mode === "preflight" ? [] : [mode === "task stop" ? "stop" : "move"]);
      expect(submit).toHaveBeenCalledOnce();
      expect(peer.send).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
      expect(renew).toHaveBeenCalledTimes(["muted", "closed"].includes(mode) ? 0 : 1);
    } finally {
      session.close();
    }
  });

  it.each(["signal", "peer", "setup", "slow"] as const)(
    "obtains a new grant after %s loss without replaying speech or a stale command", async mode => {
      const sockets: (EventEmitter & { terminate: ReturnType<typeof vi.fn> })[] = [];
      const peers: ReturnType<typeof make>[] = [];
      let offline = false;
      const control = new AbortController();
      let grants = 0;
      const connection = {
        current: () => true,
        open() {
          if (++grants === 1 && mode === "setup") throw new ModelError("connection");
          const socket = Object.assign(new EventEmitter(), {
            resume() {}, terminate: vi.fn(), send() {
              socket.emit("message", Buffer.from(JSON.stringify({ type: "skydive.answer", sdp: "ok" })), false);
            },
          });
          sockets.push(socket);
          return socket;
        },
      };
      function make() {
        const packets: object[] = [{ type: "session.created", session: { id: "new" } }];
        return {
          packets, offer: async () => "offer", answer: vi.fn(), send: vi.fn(), image: vi.fn(),
          audio: vi.fn(async (_pcm: Buffer) => {}), close: vi.fn(),
          poll: async () => {
            const failed = offline;
            offline = false;
            return { failed, messages: packets.splice(0).map(p => JSON.stringify(p)) };
          },
        };
      }
      let complete!: () => void;
      const gate = new Promise<void>(ok => { complete = ok; });
      const session = new NativeSession(connection as unknown as RealtimeConnection, async () => frame, () => {
        const peer = make();
        if (peers.length && mode === "slow") peer.offer = async () => { await gate; return "offer"; };
        peers.push(peer);
        return peer;
      });
      const failed = vi.fn(), renew = vi.fn(), voiceTransport = vi.fn(), submit = vi.fn(async () => {});
      try {
        const mic = await session.openVoice({ acceptNativeCommands: submit, voiceTransport } as unknown as
          Parameters<NativeSession["openVoice"]>[0], control.signal, failed, () => true, renew);
        if (mode !== "setup") {
          mic!.push(Buffer.alloc(2560, 7));
          if (mode === "peer") offline = true;
          else sockets[0].emit("close", 1006);
        }
        await vi.waitFor(() => expect(peers).toHaveLength(2));
        if (mode === "slow") {
          for (let i=0; i<140; i++) mic!.push(Buffer.alloc(1280, 9));
          complete();
        }
        await vi.waitFor(() => expect(grants).toBe(2));
        if (mode !== "setup") {
          mic!.push(Buffer.alloc(1280, 9));
          expect(peers[1].audio).not.toHaveBeenCalled();
          for (let i=0; i<14; i++) mic!.push(Buffer.alloc(1280));
          expect(voiceTransport).toHaveBeenLastCalledWith(false, true);
          peers[0].packets.push(batch(1, ready("old", click)));
          sockets[0].emit("error", Error("late"));
        }
        await vi.waitFor(() => expect(voiceTransport).toHaveBeenLastCalledWith(false, mode !== "setup"));
        mic!.push(Buffer.alloc(2560, 4));
        expect(peers[1].audio).toHaveBeenCalledExactlyOnceWith(Buffer.alloc(2560, 4));
        await new Promise(resolve => setTimeout(resolve, 60));
        expect(submit).not.toHaveBeenCalled();
        expect(grants).toBe(2);
        expect(failed).not.toHaveBeenCalled();
        expect(renew).not.toHaveBeenCalled();
        expect(peers[0].close).toHaveBeenCalledOnce();
        const stateChanges = voiceTransport.mock.calls.length;
        control.abort();
        sockets.at(-1)!.emit("close", 1006);
        expect(peers[1].close).toHaveBeenCalledOnce();
        expect(voiceTransport).toHaveBeenCalledTimes(stateChanges);
      } finally { complete(); control.abort(); session.close(); }
    },
  );

  it.each([[4402, "limit"], [4401, "authorization"], [4403, "authorization"]] as const)(
    "respects the proxy rejection %s before SDP is accepted", async (code, reason) => {
      const socket = Object.assign(new EventEmitter(), {
        resume() {}, terminate: vi.fn(), send() { socket.emit("close", code, Buffer.alloc(0)); },
      });
      const open = vi.fn().mockResolvedValueOnce(socket).mockRejectedValue(new ModelError("authorization"));
      const failed = vi.fn(), renew = vi.fn(), voiceTransport = vi.fn();
      const session = new NativeSession({ current: () => true, open } as unknown as RealtimeConnection,
        async () => frame, () => ({ offer: async () => "sdp", answer: vi.fn(), send: vi.fn(),
          image: vi.fn(), audio: vi.fn(), close: vi.fn(), poll: vi.fn() }));
      try {
        const input = await session.openVoice({ voiceTransport } as unknown as Parameters<NativeSession["openVoice"]>[0],
          new AbortController().signal, failed, () => true, renew);
        expect(input).toBeUndefined();
        expect(failed).toHaveBeenCalledExactlyOnceWith(reason);
        expect(open).toHaveBeenCalledOnce();
        expect(voiceTransport).not.toHaveBeenCalled();
        expect(renew).not.toHaveBeenCalled();
      } finally { session.close(); }
    },
  );

  it("does not reconnect after an authorization rejection", async () => {
    const open = vi.fn(async () => { throw new ModelError("authorization"); });
    const failed = vi.fn(), renew = vi.fn(), voiceTransport = vi.fn();
    const session = new NativeSession({ current: () => true, open } as unknown as RealtimeConnection,
      async () => frame, () => ({ offer: async () => "sdp", answer: vi.fn(), send: vi.fn(),
        image: vi.fn(), audio: vi.fn(), close: vi.fn(), poll: vi.fn() }));
    const input = await session.openVoice({ voiceTransport } as unknown as Parameters<NativeSession["openVoice"]>[0],
      new AbortController().signal, failed, () => true, renew);
    expect(input).toBeUndefined();
    expect(failed).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledOnce();
    expect(voiceTransport).not.toHaveBeenCalled();
    expect(renew).not.toHaveBeenCalled();
    session.close();
  });

  it("continues sending speech through transient capture misses without reopening", async () => {
    const sample = vi.fn(async () => frame as DesktopObservation | undefined)
      .mockResolvedValueOnce(frame).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
    const { open, session, peer, failed, renew } = voiceTest(sample);
    try {
      const mic = await open();
      mic!.push(Buffer.alloc(2560, 7));
      await vi.waitFor(() => expect(sample.mock.calls.length).toBeGreaterThanOrEqual(4));
      mic!.push(Buffer.alloc(2560, 7));
      expect(peer.audio).toHaveBeenCalledTimes(2);
      expect(peer.close).not.toHaveBeenCalled();
      expect(failed).not.toHaveBeenCalled();
      expect(renew).not.toHaveBeenCalled();
    } finally {
      session.close();
    }
  });

  it("reports a persistent loss of the desktop separately from a microphone failure", async () => {
    const { open, session, failed, peer } = voiceTest(async () => undefined);
    try {
      expect(await open()).toBeUndefined();
      expect(failed).toHaveBeenCalledWith("desktopUnavailable");
      expect(peer.send).not.toHaveBeenCalled();
      expect(peer.audio).not.toHaveBeenCalled();
    } finally {
      session.close();
    }
  });
});
