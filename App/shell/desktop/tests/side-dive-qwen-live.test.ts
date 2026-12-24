import { createScopeReader } from "../src/main/side-dive/task-brief.js";
import { EventEmitter, getEventListeners } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import { openSideDiveDuplex } from "../src/main/side-dive/duplex-voice.js";
import * as diagnostics from "../src/main/side-dive/diagnostics.js";
import { sideDiveDuplexVoice } from "../src/main/side-dive/managed-model.js";
import { desktopInterpretation, speechExcerpts } from "../src/main/side-dive/voice-interpretation.js";
import { voiceNavigator } from "../src/main/side-dive/voice-navigation.js";
import { interpretVoice } from "../src/main/side-dive/voice-disposition.js";
import { LiveVoice } from "../src/main/side-dive/voice.js";
import { defaults, type PanelState } from "../src/main/side-dive/contract.js";
import { SideDiveSession } from "../src/main/side-dive/session.js";
import type { ReadSteering } from "../src/main/side-dive/voice-steering.js";
import { waitForTranscripts } from "../src/main/model-platform/qwen-live.js";
import { employeeAccess } from "./managed-model-fixture.js";

import { RealtimeSession } from "../src/main/model-platform/realtime-session.js";
import { ModelError } from "../src/main/model-platform/error.js";
import type { DesktopObservation } from "../src/main/side-dive/desktop-vision.js";

const model = "qwen3.8-omni-flash-realtime";
class Provider extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: Record<string, unknown>[] = [];
  send(raw: string) { this.sent.push(JSON.parse(raw)); }
  close() { this.readyState = 3; }
  disconnect(code: number) { this.close(); this.emit("close", code); }
  packet(type: string, fields: object) {
    this.emit("message", Buffer.from(JSON.stringify({ type, ...fields })), false);
  }
  created(response: string) {
    this.packet("response.created", { response: { id: response } });
    this.packet("response.output_item.added", { response_id: response, item: {
      type: "function_call", id: "item-" + response, name: "delegate", call_id: "call-" + response, arguments: "",
    } });
  }
  done(response: string, question: string, call = "call-" + response) {
    this.packet("response.function_call_arguments.done", { response_id: response, item_id: "item-" + response,
      name: "delegate", call_id: call, arguments: JSON.stringify({ question }) });
  }
  finishRequest(id: string) {
    this.packet("input_audio_buffer.speech_stopped", { item_id: id });
    this.created(id);
    this.done(id, "Request " + id);
    this.packet("response.done", { response: { id, status: "completed" } });
  }
  outputs() { return this.sent.filter(packet => packet.type === "conversation.item.create"); }
}

function ready(p: Provider) {
  p.packet("session.created", { session: { id: "replacement", model } });
  p.packet("session.updated", { session: { ...p.sent[0].session as object, id: "replacement", model } });
}

const cleanups: (() => void)[] = [];
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
  vi.useRealTimers();
});

function prepare(replacement?: Provider, desktop?: () => Promise<DesktopObservation | undefined>,
  interpret?: Parameters<typeof openSideDiveDuplex>[0]["interpret"], ownsVoiceTask = false) {
  const evidence = vi.fn();
  const release = vi.fn();
  const access = employeeAccess();
  access.config.systemModels = { sky_dive_model_id: {
    id: "primary", name: "Omni", apiModelId: model, realtimeProtocol: "qwen-omni-realtime",
  } };
  const provider = new Provider();
  const connection = sideDiveDuplexVoice(access)!;
  const open = vi.fn<() => WebSocket>(() => { throw Error("Unexpected extra connection"); });
  open.mockReturnValueOnce(provider as unknown as WebSocket);
  if (replacement) open.mockReturnValueOnce(replacement as unknown as WebSocket);
  const asr = { onEvent: vi.fn(), onSessionInvalidated: () => () => {}, start: vi.fn(),
    cancel: vi.fn(), stop: vi.fn(), pushAudio: vi.fn() };
  const target = { app: "fixture", name: "Fixture", pid: 7 };
  const frame = { pid: 7, window: 4, launch: 8, revision: 1, generation: 2, captureTime: 150,
    time: 1, capturedAt: 0.98, rect: [0, 0, 80, 60] as [number, number, number, number],
    inputRevision: 0, buttonsDown: false, keysDown: false, jpeg: "/9j/2Q==" };
  const feed = {
    target, streaming: true, change: frame, active: async () => target, clear() {},
    referenceWindow: vi.fn(async () => ({ ...target, window: 4, launch: 8, ok: true as const })),
    probe: async () => ({ pid: 7, launch: 8, capture: true, accessibility: true }),
    watch: async () => frame, sampleStream: async () => frame, sample: vi.fn(),
  };
  const state = { listening: false, busy: false, caption: "Finished" } as PanelState;
  const runner = {
    ownsVoiceTask, state, prime() {}, listening(enabled: boolean) { state.listening = enabled; },
    submit: vi.fn<SideDiveSession["submit"]>(async () => {}), voiceReply: vi.fn(), voiceTurnFailed: vi.fn(),
    voiceBegan: vi.fn(), partial: vi.fn(), stop: vi.fn(), holdVoiceInput: vi.fn(() => release),
    voiceDraft: vi.fn<SideDiveSession["voiceDraft"]>(), voiceTransport: vi.fn(), voiceStatus: vi.fn(() => "Working"), voiceControl: vi.fn(() => "Stopped"),
  };
  const silence = vi.fn();
  let lease: AbortSignal;
  const voice = new LiveVoice(asr, runner, silence, undefined, undefined,
    (signal, failed) => {
      lease = signal;
      return openSideDiveDuplex({
        connection: { ...connection, open }, runner, feed, signal, failed, desktop, interpret, evidence,
        current: () => state.listening, jpeg: data => data.split(",")[1], watchInvalidation: () => () => {},
      });
    });
  cleanups.push(() => voice.dispose());
  return { provider, voice, runner, feed, open, silence, evidence, release, asr, lease: () => lease };
}

async function start(turnMode = "server_vad", replacement?: Provider, desktop?: () => Promise<DesktopObservation | undefined>,
  interpret?: Parameters<typeof openSideDiveDuplex>[0]["interpret"], ownsVoiceTask = false) {
  const fixture = prepare(replacement, desktop, interpret, ownsVoiceTask);
  const { provider, voice, asr } = fixture;
  const opening = voice.start("main");
  voice.push(new Uint8Array(1280).fill(17));
  provider.packet("session.created", { session: { id: "session", model } });
  const update = provider.sent[0];
  expect(update).toMatchObject({ type: "session.update", session: {
    turn_detection: { type: "server_vad" }, input_audio_transcription: { model: "qwen3-asr-flash-realtime" },
    tools: [{ type: "function", function: { name: "delegate" } }],
  } });
  await vi.advanceTimersByTimeAsync(0);
  expect(provider.sent).toHaveLength(1);
  provider.packet("session.updated", { session: { ...update.session as object, model, id: "session",
    turn_detection: { type: turnMode } } });
  await opening;
  expect(asr.start).not.toHaveBeenCalled();
  expect(asr.onEvent).not.toHaveBeenCalled();
  return fixture;
}

describe("independent navigation review", () => {
  it("observes a resumed microphone before the next transcript without inventing words or a task", async () => {
    const { runner, voice, provider, evidence } = await start("server_vad", undefined, async () => undefined,
      async () => ({ mode: "request" }), true);
    const packet = (value: number) => voice.push(new Uint8Array(1280).fill(value));
    provider.packet("input_audio_buffer.speech_started", { item_id: "a", audio_start_ms: 0 });
    packet(23);
    packet(23);
    const words = (text: string) =>
      provider.packet("conversation.item.input_audio_transcription.delta", { item_id: "a", text });
    words("first");
    const draft = () => runner.voiceDraft.mock.calls.at(-1)![0];
    const first = draft().onset!;
    expect(first.at).toBe(first.current());
    packet(0);
    packet(0);
    packet(23); // a single loud packet followed by quiet
    packet(0);
    packet(0);
    expect(first.current()).toBe(first.at);
    packet(28);
    expect(first.current()).toBe(first.at);
    packet(28);
    expect(first.current()).toBe(first.at + 1);
    expect(draft().text).toBe("first");
    words("first then second");
    expect(draft().onset!.at).toBe(first.current());
    expect(evidence.mock.calls[0][0]).not.toHaveProperty("onset");
    expect(provider.sent.some(s => s.type === "input_audio_buffer.commit")).toBe(false);
    expect(runner.submit).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps the audio version on a stable prefix and late context (earlier clause=%s)", async earlier => {
    const { runner, voice, provider } = await start("server_vad", undefined, async () => undefined,
      async () => ({ mode: "request" }), true);
    if (earlier) {
      provider.packet("input_audio_buffer.speech_started", { item_id: "prior" });
      provider.packet("input_audio_buffer.speech_stopped", { item_id: "prior" });
    }
    provider.packet("input_audio_buffer.speech_started", { item_id: "one", audio_start_ms: 0 });
    const packets = (value: number) => {
      for (let i = 0; i < 2; ++i) voice.push(new Uint8Array(1280).fill(value));
    };
    const words = "Select the row";
    const update = (text: string, stash = "") => {
      provider.packet("conversation.item.input_audio_transcription.delta", { item_id: "one", text, stash });
      return runner.voiceDraft.mock.calls.at(-1)![0];
    };
    packets(20);
    const first = update("", words);
    packets(0);
    packets(20);
    const onset = first.onset!;
    expect(onset.current()).toBe(onset.at + 1);
    if (earlier) {
      provider.packet("conversation.item.input_audio_transcription.completed", { item_id: "prior", transcript: "Context" });
      const filled = runner.voiceDraft.mock.calls.at(-1)![0];
      expect(filled.preceding).toEqual([{ utterance: 1, transcript: "Context" }]);
      expect(filled.onset?.at).toBe(onset.at);
    }
    const stable = update(words);
    expect(stable).toMatchObject({ text: words, stable: words.length, onset: { at: onset.at } });
    expect(stable.signal).toBe(first.signal);
    expect(stable.signal.aborted).toBe(false);
    const revised = update(words, " below");
    expect(revised.text).toBe(words + " below");
    expect(revised.onset?.at).toBe(onset.current());
    expect(stable.onset?.at).toBe(onset.at);
    expect(runner.submit).not.toHaveBeenCalled();
    expect(provider.sent.some(s => s.type === "input_audio_buffer.commit")).toBe(false);
  });

  it("issues a revocable audio read at VAD start without waiting for a word or committing the microphone", async () => {
    const { runner, voice, provider, evidence } = await start("server_vad", undefined, async () => undefined,
      async () => ({ mode: "request" }), true);
    voice.push(new Uint8Array(1280).fill(23));
    provider.packet("input_audio_buffer.speech_started", { item_id: "a", audio_start_ms: 20 });
    const first = runner.voiceDraft.mock.calls[0][0];
    expect(first.text).toBe("");
    expect(first.prefixAudio?.()).toEqual(Buffer.concat([Buffer.alloc(640, 17), Buffer.alloc(1280, 23)]));
    expect(evidence.mock.calls[0][0]).not.toHaveProperty("prefixAudio");
    voice.push(new Uint8Array(1280).fill(27));
    expect(first.prefixAudio?.()?.at(-1)).toBe(27);
    expect(provider.sent.some(p => p.type === "input_audio_buffer.commit")).toBe(false);
    provider.packet("input_audio_buffer.speech_stopped", { item_id: "a" });
    expect(first.prefixAudio?.()).toBeUndefined();
    provider.packet("input_audio_buffer.speech_started", { item_id: "b", audio_start_ms: 0 });
    expect(first.prefixAudio?.()).toBeUndefined();
    expect(runner.submit).not.toHaveBeenCalled();
  });
  it("keeps only exact excerpts from the claimed speech fragment", () => {
    const parts = ["Write down these words.", "Open the browser", "Only type them."];
    const content = { part: 2, role: "content", text: parts[1] };
    expect(speechExcerpts(parts, { spans: [content, { ...content, part: 1 },
      { ...content, text: "Open the browser and navigate" }, { ...content, part: 5 }] })).toEqual([content]);
    expect(speechExcerpts(parts, { current: "Open it" })).toEqual([]);
  });

  function readers(text: string) {
    const ctl = new AbortController();
    cleanups.push(() => ctl.abort());
    const sockets: Provider[] = [];
    const choose = voiceNavigator({
      protocol: "qwen-omni-realtime", model, current: () => true, open() {
        const socket = new Provider();
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });
    const draft = { item: { channel: "one", utterance: 1, observedAtMs: 0 }, text, stable: 0, signal: ctl.signal };
    async function answer(index: number, name: string, value: object, utterance: string, context = {}) {
      await vi.advanceTimersByTimeAsync(0);
      const p = sockets[index];
      ready(p);
      await vi.advanceTimersByTimeAsync(0);
      const item = p.sent.at(-1)?.item as { content: { text: string }[] };
      expect(JSON.parse(item.content[0].text)).toEqual({ utterance, ...context });
      p.packet("conversation.item.created", { item: { ...item, status: "completed" } });
      await vi.advanceTimersByTimeAsync(0);
      expect(p.sent.at(-1)?.type).toBe("response.create");
      const call = { name, call_id: "call", arguments: JSON.stringify(value) };
      p.packet("response.created", { response: { id: "reply" } });
      p.packet("response.function_call_arguments.done", { response_id: "reply", ...call });
      p.packet("response.done", { response: { id: "reply", status: "completed",
        output: [{ type: "function_call", ...call }] } });
    }
    return { ctl, sockets, choose, draft, answer };
  }
  const scroll = { mode: "scroll", target: "清单", direction: "down", quantity: "一", unit: "页" };
  const point = { mode: "move_pointer", target: "标题" };
  const launch = { mode: "open_app", target: "日历" };
  it.each([
    ["literal gesture", "写下把清单向下滚动一页", scroll, { action: "other" }, undefined],
    ["direction change", "清单向下翻一页", scroll, { action: "scroll", direction: "up" }, undefined],
    ["incomplete review", "清单向下翻一页", scroll, { action: "scroll" }, undefined],
    ["disagreeing panes", "清单向下翻一页", scroll, { action: "scroll", direction: "down", pane: "正文" }, undefined],
    ["unidentified pane", "清单向下翻一页", scroll, { action: "scroll", direction: "down" }, undefined],
    ["reading", "清单向下翻一页", scroll, { action: "scroll", direction: "down", pane: "清单" }, "scroll"],
    ["quoted pointer", "输入鼠标指向标题", point, { action: "other" }, undefined],
    ["pointer", "鼠标指向标题", point, { action: "point" }, "point"],
    ["unspoken suffix", "打开 ABC 辅助我", { mode: "workspace", target: "ABC Studio" },
      { action: "workspace", name: "ABC" }, undefined],
    ["different app", "打开日历", launch, { action: "launch", name: "地图" }, undefined],
    ["reported", "有人让我打开日历", launch, { actor: "reported", action: "launch", name: "日历" }, undefined],
    ["literal app", "请写下日历", launch, { action: "other" }, undefined],
    ["speaker", "我今天打开日历", launch, { actor: "speaker", action: "launch", name: "日历" }, undefined],
    ["activation", "打开日历", launch, { action: "launch", name: "日历" }, "open_app"],
  ] as const)("compares independent judgments for %s", async (_, text, proposal, review, expected) => {
    const { ctl, sockets, choose, draft, answer } = readers(text);
    const current = { ...draft, text: text + "，接着听我说" };
    const result = choose({ ...draft, latest: () => current }, ctl.signal);
    await answer(0, "navigate", proposal, text);
    if (proposal.mode === "workspace" && !current.text.includes(proposal.target)) {
      expect(await result).toBeUndefined();
      expect(sockets.map(socket => socket.readyState)).toEqual([3, 3]);
      const next = choose({ ...draft, text: current.text, stable: text.length }, ctl.signal);
      expect(sockets).toHaveLength(4);
      await answer(2, "navigate", { mode: "workspace", target: "ABC" }, current.text);
      await answer(3, "classify", { actor: "assistant", content: "", verb: "打开", ...review }, current.text);
      expect(await next).toMatchObject({ mode: "open_app", target: "ABC" });
      expect(sockets.every(p => p.readyState === 3)).toBe(true);
      return;
    }
    await answer(1, "classify", { actor: "assistant", content: "", verb: text.slice(0, 1), ...review }, current.text);
    expect((await result)?.mode).toBe(expected);
    expect(sockets.map(socket => socket.readyState)).toEqual([3, 3]);
  });

  it.each([
    ["在左侧的记录列表往下翻一屏", "左侧的记录列表", "记录列表", "一", "屏"],
    ["Scroll the active pane down one page", "pane", "active pane", "one", "page"],
    ["看顶端的清单，下方的清单往下翻一页", "清单", "下方的清单", "一", "页"],
    ["在左栏向下翻两页", "左栏", "右栏", "两", "页"],
    ["Scroll the red stack down 3 lines", "stack", "blue stack", "3", "lines"],
  ] as const)("does not expand or replace one reader's reference in %s", async (text, target, pane, quantity, unit) => {
    const { choose, draft, ctl, answer } = readers(text);
    const decision = choose(draft, ctl.signal);
    await answer(1, "classify", { actor: "assistant", action: "scroll", direction: "down", pane }, text);
    await answer(0, "navigate", { ...scroll, target, quantity, unit }, text);
    expect(await decision).toBeUndefined();
  });

  it.each(["K L R", "KLR", "天 青 A Q", "École 27", "N.A."])(
    "delivers the exact same name to both readers and the receiver for %s", async name => {
      const text = "Switch to " + name;
      const { choose, draft, ctl, answer } = readers(text);
      const decision = choose({ ...draft, stable: text.length }, ctl.signal);
      await answer(1, "classify", { actor: "assistant", action: "launch", name }, text);
      await answer(0, "navigate", { mode: "open_app", target: name }, text);
      expect(await decision).toMatchObject({ mode: "open_app", target: name, reviewed: text });
    });

  const dragText = "把蓝色卡片拖到右侧归档区";
  const drag = { action: "drag", source: "蓝色卡片", verb: "拖到", target: "右侧归档区" };
  const click = { action: "click", verb: "点击", target: "左侧标签" };
  const direct = { actor: "assistant" };
  const origin = { action: "drag", verb: undefined, target: "左边的便签" };
  const sourceReview = { action: "drag", source: "左边的便签" };
  const unfinished = "把左边的便签拖到右侧的";
  it.each([
    ["Drag the pinned note to the", { action: "drag", verb: "Drag", target: "pinned note" },
      { source: "pinned note" }, "pinned note", true],
    [unfinished, { ...origin, source: origin.target }, sourceReview, origin.target, false],
    [unfinished, origin, sourceReview, origin.target, true],
    ["点击左侧标签", click, { target: click.target }, click.target, false],
    [unfinished + origin.target, origin, sourceReview, origin.target, false],
    [unfinished + origin.target, origin, { ...sourceReview, target: origin.target }, origin.target, true],
    ["Click the recent tab", { action: "click", verb: "Click", target: "recent tab" },
      { target: "recent tab" }, "recent tab", true],
  ] as const)("independent approach binds only the agreed first contact in %s (%#)", async (text, proposal, review, target, navFirst) => {
    const { ctl, sockets, choose, draft, answer } = readers(text);
    const look = vi.fn(), prepare = vi.fn(), resolved = vi.fn();
    const result = choose({ ...draft, look, prepare }, ctl.signal);
    void result.then(resolved);
    const nav = () => answer(0, "navigate", { mode: "approach", ...proposal }, text);
    const check = () => answer(1, "classify", { ...direct, action: proposal.action, verb: proposal.verb, ...review }, text);
    await (navFirst ? nav() : check());
    await vi.advanceTimersByTimeAsync(0);
    expect(resolved).not.toHaveBeenCalled();
    await (navFirst ? check() : nav());
    expect(await result).toEqual({ mode: "approach", action: proposal.action, target, reviewed: text });
    expect(look).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(sockets.map(p => p.readyState)).toEqual([3, 3]);
  });
  it.each([
    ["unspoken origin", unfinished, { target: "右边的便签" }, {}],
    ["drop as origin", unfinished, { target: "右侧" }, {}],
    ["conflicting source", unfinished, { source: "右侧" }, {}],
    ["different noun", unfinished, {}, { source: "右侧" }],
    ["missing source", unfinished, {}, { source: undefined, target: "左边的便签" }],
    ["shorter reference", unfinished, {}, { source: "便签" }],
    ["longer reference", unfinished, { target: "便签" }, sourceReview],
    ["no actor", unfinished, {}, { actor: "unknown" }],
    ["for another person", "请同事" + unfinished, {}, { actor: "third_party" }],
    ["dictation", "输入" + unfinished, {}, { action: "other" }],
    ["reported", "同事说" + unfinished, {}, { actor: "reported" }],
    ["correction", unfinished + "，不对", {}, { action: "other" }],
    ["negation", "不要" + unfinished, {}, { action: "other" }],
    ["different action", unfinished, {}, { action: "point" }],
    ["ambiguous shorter span", unfinished + "便签上", {}, { source: "便签" }],
    ["click with origin", unfinished, { action: "click", source: origin.target }, { action: "click", source: undefined, target: origin.target }],
    ["extra field", unfinished, { complete: true }, {}],
  ] as const)("independent approach declines %s", async (_, text, proposal, review) => {
    const { ctl, sockets, choose, draft, answer } = readers(text);
    const result = choose(draft, ctl.signal);
    await answer(1, "classify", { ...direct, ...sourceReview, ...review }, text);
    await answer(0, "navigate", { mode: "approach", ...origin, ...proposal }, text);
    expect(await result).toBeUndefined();
    expect(sockets.map(p => p.readyState)).toEqual([3, 3]);
  });
  it.each(["handled", "previous", "preceding", "revision", "withdrawn", "failed", "delegated", "new utterance"] as const)(
    "independent approach cannot borrow authority from %s", async mode => {
      const { ctl, choose, draft, answer } = readers(unfinished);
      const prior = { utterance: 0, transcript: "Earlier" };
      const context = mode === "handled" ? { handled: prior.transcript } :
        mode === "preceding" ? { precedingSpeech: [prior] } : {};
      const current = { ...draft };
      const result = choose({ ...draft,
        ...(mode === "handled" && { handled: prior.transcript, text: prior.transcript + unfinished }),
        ...(mode === "previous" && { previous: [{ ...draft.item, ...prior }] }),
        ...(mode === "preceding" && { preceding: [prior] }),
        latest: () => undefined,
        ...(["revision", "new utterance"].includes(mode) && { latest: () => current }),
      }, ctl.signal);
      await answer(1, "classify", { ...direct, ...sourceReview }, unfinished, context);
      if (mode === "revision") current.text += "，先别动";
      if (mode === "new utterance") current.item = { ...draft.item, utterance: 2 };
      if (mode === "withdrawn") Object.assign(draft.item, { withdrawn: true });
      if (mode === "failed") Object.assign(draft.item, { failed: true });
      if (mode === "delegated") Object.assign(draft.item, { outcome: "delegate" });
      await answer(0, "navigate", { mode: "approach", ...origin }, unfinished, context);
      expect(await result).toBeUndefined();
    });
  it.each([
    [dragText, drag],
    ["点击左侧标签", click],
    ["将图标拖到图标栏", { action: "drag", source: "图标", target: "图标栏" }],
    ["Drag Photo onto Photo", { action: "drag", source: "Photo", target: "Photo" }],
  ] as const)("requires two independent decisions about the same gesture for %s", async (text, action) => {
    const { ctl, sockets, choose, draft, answer } = readers(text);
    const look = vi.fn(), resolved = vi.fn();
    const result = choose({ ...draft, stable: text.length, look }, ctl.signal);
    void result.then(resolved);
    await answer(0, "navigate", { mode: "gesture", ...action }, text);
    await vi.advanceTimersByTimeAsync(0);
    expect(look).toHaveBeenCalledWith({ mode: "look", action: action.action, complete: true });
    expect(resolved).not.toHaveBeenCalled();
    await answer(1, "classify", { ...direct, ...action }, text);
    expect(await result).toEqual({ mode: "gesture", action: action.action, target: action.target,
      source: "source" in action ? action.source : undefined, reviewed: text });
    expect(sockets.map(socket => socket.readyState)).toEqual([3, 3]);
  });
  it.each([
    ["negation", "不要" + dragText, { action: "other", verb: "拖到" }],
    ["reported speech", "他让我" + dragText, { ...drag, actor: "reported" }],
    ["dictated gesture", "输入“" + dragText + "”", { action: "other" }],
    ["different action", dragText, { ...drag, action: "click" }],
    ["different source", dragText, { ...drag, source: "卡片" }],
    ["different destination", dragText, { ...drag, target: "归档区" }],
    ["missing destination", dragText, { action: "drag", verb: "拖到", source: "蓝色卡片" }],
    ["missing source", dragText, { action: "drag", verb: "拖到", target: "右侧归档区" }],
  ] as const)("withholds the gesture after independent review of %s", async (_, text, review) => {
    const { ctl, sockets, choose, draft, answer } = readers(text);
    const result = choose({ ...draft, stable: text.length }, ctl.signal);
    await answer(1, "classify", { ...direct, ...review }, text);
    await answer(0, "navigate", { mode: "gesture", ...drag }, text);
    expect(await result).toBeUndefined();
    expect(sockets.map(socket => socket.readyState)).toEqual([3, 3]);
  });
  it.each(["，先别动", "，改成左边"])("withdraws a pending gesture on an appended revision %s", async suffix => {
    const { ctl, choose, draft, answer } = readers(dragText);
    const current = { ...draft, stable: dragText.length };
    const look = vi.fn();
    const result = choose({ ...current, latest: () => current, look }, ctl.signal);
    await answer(0, "navigate", { mode: "gesture", ...drag }, dragText);
    await vi.advanceTimersByTimeAsync(0);
    expect(look).toHaveBeenCalledWith({ mode: "look", action: "drag", complete: true });
    current.text += suffix;
    await answer(1, "classify", { ...direct, ...drag }, dragText);
    expect(await result).toBeUndefined();
  });
  it.each([
    ["wait", { mode: "wait" }, "wait"],
    ["listen", { mode: "listen" }, "listen"],
    ["read-only", { mode: "look", verb: "Find", action: "find", complete: false }, "look"],
    ["malformed gesture", { mode: "gesture", verb: "Find", target: "SecretLabel" }, "invalid"],
    ["unknown mode", { mode: "SecretLabel" }, "invalid"],
  ] as const)("records the parsed navigation separately from device eligibility (%s)", async (_, reply, mode) => {
    const text = "Find SecretLabel";
    const { ctl, sockets, choose, draft, answer } = readers(text);
    const look = vi.fn();
    const log = vi.spyOn(diagnostics, "sideDiveDiagnostic");
    try {
      const pending = choose({ ...draft, stable: 4, look }, ctl.signal);
      await answer(0, "navigate", reply, text);
      await vi.advanceTimersByTimeAsync(0);
      if (mode !== "invalid") {
        const item = sockets[0].sent.at(-1)?.item as object;
        sockets[0].packet("conversation.item.created", { item: { ...item, status: "completed" } });
      }
      expect((await pending)?.mode).toBe(mode === "listen" ? "listen" : undefined);
      expect(look).toHaveBeenCalledTimes(mode === "look" ? 1 : 0);
      const calls = log.mock.calls.filter(([name]) => name.startsWith("voice.navigation."));
      expect(calls.map(([name]) => name)).toEqual(["voice.navigation.snapshot", "voice.navigation.reply"]);
      expect(calls[0][1]).toMatchObject({ chars: text.length, stable: 4, utterance: 1 });
      expect(calls[1][1]).toMatchObject({ mode, utterance: 1 });
      if (mode === "look") expect(calls[1][1]).toMatchObject({ action: "find", complete: false });
      expect(JSON.stringify(calls)).not.toContain("SecretLabel");
      expect(log.mock.calls.some(([name]) => name === "transport.socket.generate")).toBe(true);
    } finally { log.mockRestore(); }
  });

  it.each(["reuse", "listen", "abort", "disconnected", "stopped"] as const)(
    "independent approach only prepares an empty review connection for the same utterance (%s)", async mode => {
      const { ctl, sockets, choose, draft, answer } = readers("请把");
      Object.assign(draft.item, { offersScope: true, stoppedAtMs: mode === "stopped" ? 100 : undefined });
      const result = choose(draft, ctl.signal);
      await answer(0, "navigate", { mode: mode === "listen" ? "listen" : "wait" }, draft.text);
      await vi.advanceTimersByTimeAsync(0);
      const report = sockets[0].sent.at(-1)?.item as object;
      sockets[0].packet("conversation.item.created", { item: { ...report, status: "completed" } });
      expect(await result).toEqual(mode === "listen" ? { mode } : undefined);
      expect(sockets[1].readyState).toBe(3);
      if (mode === "stopped") return expect(sockets).toHaveLength(2);
      ready(sockets[2]);
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets[2].sent.map(p => p.type)).toEqual(["session.update"]);
      if (mode !== "abort") {
        if (mode === "disconnected") sockets[2].disconnect(1000);
        const next = choose({ ...draft, text: unfinished }, ctl.signal).catch(() => undefined);
        await vi.advanceTimersByTimeAsync(0);
        if (mode === "disconnected") ready(sockets[3]);
        await vi.advanceTimersByTimeAsync(0);
        expect(sockets).toHaveLength(mode === "disconnected" ? 4 : 3);
        const item = sockets.at(-1)!.sent.at(-1)!.item as { content: { text: string }[] };
        expect(JSON.parse(item.content[0].text)).toEqual({ utterance: unfinished });
        ctl.abort();
        await next;
      } else ctl.abort();
      expect(sockets.every(s => s.readyState === 3)).toBe(true);
    });

  it("keeps a complete look read-only even when the other reader reports a direct drag", async () => {
    const { ctl, sockets, choose, draft, answer } = readers(dragText);
    const look = vi.fn();
    const result = choose({ ...draft, stable: dragText.length, look }, ctl.signal);
    await answer(1, "classify", { ...direct, ...drag }, dragText);
    const observation = { mode: "look", action: "drag", verb: "拖到", complete: true };
    await answer(0, "navigate", observation, dragText);
    await vi.advanceTimersByTimeAsync(0);
    expect(look).toHaveBeenCalledWith(observation);
    const report = sockets[0].sent.at(-1)?.item as object;
    expect(report).toMatchObject({ type: "function_call_output", call_id: "call" });
    sockets[0].packet("conversation.item.created", { item: { ...report, status: "completed" } });
    expect(await result).toBeUndefined();
  });
});

describe("Qwen single-input delegation", () => {
  it.each([[true, 560], [false, 620]] as const)(
    "selects the microphone pause for a desktop that owns task continuity (%s)", async (owns, expected) => {
      const { provider } = await start("server_vad", undefined, async () => undefined, async () => ({ mode: "request" }), owns);
      expect(provider.sent[0]).toMatchObject({ session: {
        turn_detection: { type: "server_vad", silence_duration_ms: expected },
      } });
    });

  const question = "Click the left tab";
  async function microphone(ownsVoiceTask = true) {
    const interpret = vi.fn(async () => ({ mode: "request" as const }));
    const fixture = await start("server_vad", undefined, async () => undefined, interpret, ownsVoiceTask);
    const { provider, evidence } = fixture;
    function speak(item_id: string, transcript?: string, stopped = true) {
      provider.packet("input_audio_buffer.speech_started", { item_id });
      const item = evidence.mock.calls.at(-1)![0];
      if (stopped) provider.packet("input_audio_buffer.speech_stopped", { item_id });
      if (transcript) provider.packet("conversation.item.input_audio_transcription.completed", { item_id, transcript });
      return item;
    }
    function delegate(args: object) {
      provider.created("a");
      provider.packet("response.function_call_arguments.done", { response_id: "a", item_id: "item-a",
        name: "delegate", call_id: "call-a", arguments: JSON.stringify({ question, ...args }) });
    }
    return { ...fixture, interpret, speak, delegate };
  }

  async function duringTask() {
    const mic = await microphone();
    const read = Object.assign(vi.fn<ReadSteering>(async () => "amend"), { warmSteering: vi.fn() });
    // Keep an active desktop owner without a window, model call or input.
    const panel = new SideDiveSession({
      feed: mic.feed, en: true, preferences: () => defaults, changed() {}, draw() {}, steerSpeech: read,
      async *plan() { throw Error("Unexpected plan"); },
      display: {
        next: signal => new Promise(resolve => signal.addEventListener("abort", () => resolve(undefined), { once: true })),
        async execute() { throw Error("Unexpected input"); },
      },
    });
    cleanups.push(() => panel.close());
    panel.listening(true);
    void panel.submit("Original");
    mic.runner.submit.mockImplementation((...args) => panel.submit(...args));
    const final = (item_id: string, transcript: string) =>
      mic.provider.packet("conversation.item.input_audio_transcription.completed", { item_id, transcript });
    const fail = (item_id: string) =>
      mic.provider.packet("conversation.item.input_audio_transcription.failed", { item_id });
    return { ...mic, panel, read, final, fail };
  }

  it("reads late ASR once in speech order, preserving repeated words and the distinct audio reading", async () => {
    const { speak, delegate, read, final } = await duringTask();
    speak("one");
    speak("two");
    speak("three");
    delegate({ question: "Audio reading", mode: "request" });
    await vi.advanceTimersByTimeAsync(20);
    expect(read.warmSteering).toHaveBeenCalledOnce();
    final("three", "Tail");
    final("two", "Again");
    final("two", "Duplicate callback");
    final("unrelated", "Other");
    await vi.advanceTimersByTimeAsync(20);
    expect(read).not.toHaveBeenCalled();
    final("one", "Again");
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0][0]).toMatchObject({
      active: "Original", spoken: "Again\nAgain\nTail", alternative: "Audio reading", provisional: false,
    });
  });

  it.each(["ready", "already failed", "late failure", "lost"] as const)(
    "waits only for outstanding ASR, with one deadline across all fragments (%s)", async state => {
      const { speak, delegate, read, final, fail } = await duringTask();
      speak("one");
      if (state === "ready") final("one", "A");
      if (state === "already failed") fail("one");
      if (state === "lost") speak("missing");
      speak("last", "B");
      delegate({ question: "B", mode: "request" });
      await vi.advanceTimersByTimeAsync(0);
      if (state === "late failure" || state === "lost") {
        expect(read).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(150);
        fail("one");
        if (state === "lost") {
          await vi.advanceTimersByTimeAsync(449);
          expect(read).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
        } else await vi.advanceTimersByTimeAsync(0);
      } else expect(read.warmSteering).not.toHaveBeenCalled();
      expect(read).toHaveBeenCalledOnce();
      expect(read.mock.calls[0][0].spoken).toBe(state === "ready" ? "A\nB" : "B");
      expect(read.mock.calls[0][0].alternative).toBeUndefined();
      final("missing", "Too late");
      await vi.advanceTimersByTimeAsync(800);
      expect(read).toHaveBeenCalledOnce();
    });

  it.each(["stop", "disconnect", "provider failure"] as const)(
    "releases an unresolved utterance immediately on %s without applying a stale decision", async cause => {
      const { speak, delegate, panel, read, final, voice, runner, provider } = await duringTask();
      speak("first");
      speak("second");
      delegate({ question: "Audio reading", mode: "request" });
      const settled = vi.fn();
      void runner.submit.mock.results[0].value.then(settled);
      await vi.advanceTimersByTimeAsync(20);
      expect(settled).not.toHaveBeenCalled();
      if (cause === "stop") panel.voiceControl("stop");
      else if (cause === "disconnect") voice.dispose();
      else provider.packet("response.done", { response: { id: "a", status: "failed" } });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toHaveBeenCalledOnce();
      final("first", "Obsolete");
      final("second", "Revision");
      await vi.advanceTimersByTimeAsync(700);
      expect(read).not.toHaveBeenCalled();
      if (cause === "stop") expect(panel.state).toMatchObject({ listening: true, busy: false });
    });

  it("sends a live receipt-based status without replacing the task or asking the planner", async () => {
    const { speak, panel, read, provider, delegate, runner } = await duringTask();
    runner.voiceStatus.mockImplementation(() => panel.voiceStatus());
    speak("one", "How is it going?");
    delegate({ question: "How is it going?", mode: "status" });
    expect(panel.state.reply).toBeUndefined();
    provider.packet("response.done", { response: { id: "a", status: "completed" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(panel.state.busy).toBe(true);
    expect(panel.state.reply?.text).toContain("No desktop input");
    expect(provider.outputs()).toMatchObject([{ item: { call_id: "call-a", output: panel.state.reply!.text } }]);
    expect(read).not.toHaveBeenCalled();
    expect(runner.submit).not.toHaveBeenCalled();
  });

  it("does not display a late answer from a cancelled task", async () => {
    const { speak, panel, read, delegate } = await duringTask();
    const reply = Promise.withResolvers<{ mode: "progress"; answer: string }>();
    read.mockImplementationOnce(() => reply.promise);
    speak("one", "What did I ask for?");
    delegate({ question: "What did I ask for?", mode: "request" });
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledOnce();
    panel.voiceControl("stop");
    reply.resolve({ mode: "progress", answer: "A stale answer" });
    await vi.advanceTimersByTimeAsync(0);
    expect(panel.state.busy).toBe(false);
    expect(panel.state.reply?.text).not.toBe("A stale answer");
  });

  it("keeps the original task, amendments and the most recent spoken answer distinct across follow-ups", async () => {
    const { speak, panel, read, provider } = await duringTask();
    const change = "Limit it to two.", question = "What did I ask for first?", answer = "Your initial request was Original.";
    read.mockResolvedValueOnce("amend").mockResolvedValueOnce({ mode: "progress", answer })
      .mockResolvedValueOnce({ mode: "progress", answer: "You then asked for two." });
    const say = async (id: string, text: string) => {
      speak(id, text);
      provider.created(id);
      provider.done(id, text);
      provider.packet("response.done", { response: { id, status: "completed" } });
      await vi.advanceTimersByTimeAsync(0);
    };
    await say("one", change);
    await say("two", question);
    expect(panel.state).toMatchObject({ listening: true, busy: true, reply: { text: answer } });
    await say("three", "And after that?");
    expect(read).toHaveBeenCalledTimes(3);
    expect(read.mock.calls[2][0]).toMatchObject({
      active: "Original\n" + change, original: "Original", changes: [change],
      lastExchange: { question, answer }, spoken: "And after that?", provisional: false,
    });
    expect(panel.state).toMatchObject({ busy: true, reply: { text: "You then asked for two." } });
  });

  it("overlaps queued ASR waits and keeps two revisions in delegation order", async () => {
    const { speak, delegate, read, provider, final } = await duringTask();
    speak("one");
    delegate({ question: "A", mode: "request" });
    provider.packet("response.done", { response: { id: "a", status: "completed" } });
    await vi.advanceTimersByTimeAsync(10);
    speak("two");
    provider.created("b");
    provider.done("b", "B");
    await vi.advanceTimersByTimeAsync(590);
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0][0].spoken).toBe("A");
    await vi.advanceTimersByTimeAsync(10);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1][0]).toMatchObject({ spoken: "B", active: "Original\nA" });
    final("two", "Old B");
    final("one", "Old A");
    await vi.advanceTimersByTimeAsync(700);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("withdraws the entire wait on a non-task disposition even if a prior fragment is missing", async () => {
    const { speak, delegate, runner } = await microphone();
    const items = [speak("first"), speak("second")];
    const lease = new AbortController();
    const released = vi.fn();
    const pending = waitForTranscripts(items, lease.signal);
    expect(pending).toBeDefined();
    void pending?.then(released);
    delegate({ mode: "ignore" });
    await vi.advanceTimersByTimeAsync(0);
    expect(items[1].withdrawn).toBe(true);
    expect(released).toHaveBeenCalledOnce();
    expect(getEventListeners(lease.signal, "abort")).toHaveLength(0);
    expect(runner.submit).not.toHaveBeenCalled();
  });

  it.each([
    ["move", "Point to the heading"],
    ["click", question],
    ["drag", "Drag the first card below the last"],
  ])("passes an explicit same-utterance %s hint to the desktop before response.done", async (singleInput, transcript) => {
    const { provider, runner, interpret, speak, delegate } = await microphone();
    expect(provider.sent[0].session).toMatchObject({ tools: [{ function: { parameters: {
      required: ["question", "mode"], properties: { singleInput: { enum: ["move", "click", "drag", "other"] } },
    } } }] });
    const item = speak("one", transcript);
    expect(item.offersScope).toBe(true);
    expect(item.singleInput).toBeUndefined();
    delegate({ question: transcript, mode: "request", singleInput });
    expect(runner.submit).toHaveBeenCalledOnce();
    const signal = runner.submit.mock.calls[0][4]!;
    expect(diagnostics.voiceEvidence.get(signal)?.items?.[0]).toBe(item);
    expect(item.singleInput).toBe(singleInput);
    expect(interpret).not.toHaveBeenCalled();
  });

  it("observes streaming tool timing without trusting partial delegate arguments", async () => {
    const log = vi.spyOn(diagnostics, "sideDiveDiagnostic");
    try {
      const { provider, runner, speak } = await microphone();
      const phrase = "Choose the private target";
      const item = speak("one", phrase);
      provider.created("a");
      const identity = { response_id: "a", item_id: "item-a", name: "delegate", call_id: "call-a" };
      const delta = JSON.stringify({ mode: "request", singleInput: "click", question: phrase });
      provider.packet("response.function_call_arguments.delta", { ...identity, call_id: "wrong", delta });
      expect(log.mock.calls.some(([name]) => name === "voice.qwen.arguments_start")).toBe(false);
      provider.packet("response.function_call_arguments.delta", { ...identity, delta });
      provider.packet("response.function_call_arguments.delta", { ...identity, delta });
      expect(runner.submit).not.toHaveBeenCalled();
      expect(item.singleInput).toBeUndefined();
      provider.packet("response.function_call_arguments.done", { ...identity,
        arguments: JSON.stringify({ mode: "ignore", question: phrase }) });
      expect(item.withdrawn).toBe(true);
      expect(runner.submit).not.toHaveBeenCalled();
      const events = log.mock.calls.filter(([name]) => ["voice.qwen.tool_start", "voice.qwen.arguments_start"].includes(name));
      expect(events.map(([name]) => name)).toEqual(["voice.qwen.tool_start", "voice.qwen.arguments_start"]);
      expect(JSON.stringify(events)).not.toContain(phrase);
    } finally { log.mockRestore(); }
  });

  const click = { mode: "request", singleInput: "click" };
  it.each([["。", true], ["？", false], ["，先别点。", false], ["。再点一次。", false]] as const)(
    "retains the complete ASR wording when a pointer tool omits a sentence terminator (%s)", async (tail, adopt) => {
      const { runner, speak, delegate } = await microphone();
      const name = "点击左边的标签";
      const item = speak("one", name + tail);
      delegate({ ...click, question: name });
      expect(item.singleInput).toBe(adopt ? "click" : undefined);
      expect(runner.submit.mock.calls[0][0]).toBe(adopt ? item.transcript : name);
    });

  it.each([
    { reason: "implicit request", args: { singleInput: "click" } },
    { reason: "missing hint", args: { mode: "request" } },
    { reason: "other", args: { mode: "request", singleInput: "other" } },
    { reason: "unknown hint", args: { mode: "request", singleInput: "scroll" } },
    { reason: "malformed hint", args: { mode: "request", singleInput: { type: "click" } } },
    { reason: "shortened question", args: click, transcript: "Tell Alex: " + question },
    { reason: "unfinished speech", args: click, stopped: false },
    { reason: "late transcript", args: click, late: true },
    { reason: "preceding speech", args: click, prior: "Do not act on this example." },
  ])("keeps the ordinary handoff without adopting scope for $reason", async ({
    args, transcript = question, stopped = true, late, prior,
  }) => {
    const { provider, runner, interpret, speak, delegate } = await microphone();
    if (prior) speak("prior", prior);
    const item = speak("one", late ? undefined : transcript, stopped);
    expect(item.offersScope).toBe(prior ? undefined : true);
    delegate(args);
    expect(runner.submit).toHaveBeenCalledOnce();
    expect(runner.submit.mock.calls[0][0]).toBe(question);
    if (late) provider.packet("conversation.item.input_audio_transcription.completed", { item_id: "one", transcript });
    expect(item.singleInput).toBeUndefined();
    expect(interpret).not.toHaveBeenCalled();
  });

  it.each([
    { mode: "stop", singleInput: ["click"], status: "completed" },
    { mode: "stop", singleInput: "drag", status: "cancelled" },
    { mode: "ignore", singleInput: "click", status: "completed" },
    { mode: "status", singleInput: "click", status: "completed" },
  ])("withdraws on $mode immediately and respects the $status disposition", async ({ mode, singleInput, status }) => {
    const { provider, runner, speak, delegate, interpret } = await microphone();
    const item = speak("one", question);
    delegate({ mode, singleInput });
    expect(item.withdrawn).toBe(true);
    expect(item.singleInput).toBeUndefined();
    expect(runner.voiceControl).not.toHaveBeenCalled();
    expect(runner.voiceStatus).not.toHaveBeenCalled();
    provider.packet("response.done", { response: { id: "a", status } });
    expect(item.outcome).toBe(status === "cancelled" ? "cancelled" : mode);
    expect(runner.voiceControl.mock.calls).toEqual(mode === "stop" && status === "completed" ? [["stop"]] : []);
    expect(runner.voiceStatus).toHaveBeenCalledTimes(mode === "status" ? 1 : 0);
    expect(runner.submit).not.toHaveBeenCalled();
    expect(interpret).not.toHaveBeenCalled();
  });

  it("keeps the original tool schema and strict ASR fallback when the desktop does not own the task", async () => {
    const { provider, runner, speak, delegate, interpret } = await microphone(false);
    expect(provider.sent[0].session).not.toHaveProperty("tools.0.function.parameters.properties.singleInput");
    const item = speak("one", question);
    expect(item.offersScope).toBeUndefined();
    delegate({ mode: "request", singleInput: "click" });
    expect(runner.submit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(interpret).toHaveBeenCalledExactlyOnceWith(question, expect.any(AbortSignal));
    expect(item.singleInput).toBeUndefined();
  });
});

describe("managed Qwen live microphone", () => {
  it.each(["new utterance", "mute"] as const)(
    "withdraws a throttled read-only interpretation on %s without dispatching the earlier transcript", async cause => {
      const read = new Provider();
      const connect = vi.fn(() => read as unknown as WebSocket);
      let outcome: Promise<unknown> | undefined;
      const { provider, runner, voice, open } = await start("server_vad", undefined, async () => undefined,
        (transcript, signal, preceding) => {
          const attempt = interpretVoice({ protocol: "qwen-omni-realtime", model, open: connect,
            current: () => !signal.aborted }, transcript, "ready", signal, preceding);
          outcome = attempt.catch(error => error);
          return attempt;
        }, true);
      provider.packet("input_audio_buffer.speech_started", { item_id: "earlier" });
      provider.packet("input_audio_buffer.speech_stopped", { item_id: "earlier" });
      provider.packet("conversation.item.input_audio_transcription.completed", { item_id: "earlier", transcript: "Earlier" });
      provider.packet("response.created", { response: { id: "turn" } });
      provider.packet("response.text.done", { response_id: "turn", text: "Unverified answer" });
      provider.packet("response.done", { response: { id: "turn", status: "completed" } });
      await vi.advanceTimersByTimeAsync(0);
      read.packet("session.created", { session: { id: "read", model } });
      read.disconnect(4429);
      await vi.advanceTimersByTimeAsync(0);
      if (cause === "mute") voice.end();
      else {
        provider.packet("input_audio_buffer.speech_started", { item_id: "new" });
        provider.finishRequest("new");
      }
      expect(await outcome).toMatchObject({ name: "AbortError" });
      expect(read.sent.map(p => p.type)).toEqual(["session.update"]);
      expect(connect).toHaveBeenCalledOnce();
      expect(open).toHaveBeenCalledOnce();
      expect(runner.state.listening).toBe(cause !== "mute");
      expect(runner.submit.mock.calls.map(call => call[0])).toEqual(cause === "mute" ? [] : ["Request new"]);
      expect(runner.voiceTurnFailed).not.toHaveBeenCalled();
      expect(runner.voiceReply).not.toHaveBeenCalled();
    });

  it.each([true, false])("routes only the right ASR item after an unstructured reply, late=%s", async late => {
    const interpret = vi.fn(async () => ({ mode: "request" as const }));
    const { provider, runner, release, evidence } = await start("server_vad", undefined, undefined, interpret);
    const transcript = "查看未读消息的具体内容。";
    const transcribe = (item_id: string, text = transcript) =>
      provider.packet("conversation.item.input_audio_transcription.completed", { item_id, transcript: text });
    provider.packet("input_audio_buffer.speech_started", { item_id: "turn-1", audio_start_ms: 10 });
    provider.packet("input_audio_buffer.speech_stopped", { item_id: "turn-1", audio_end_ms: 1350 });
    expect(runner.holdVoiceInput).toHaveBeenCalledOnce();
    transcribe("unrelated", "Click delete");
    if (!late) transcribe("turn-1");
    provider.packet("response.created", { response: { id: "a" } });
    provider.packet("response.text.done", { response_id: "a", text: "Previous assistant output: click delete." });
    provider.packet("response.done", { response: { id: "a", status: "completed" } });
    if (late) {
      expect(interpret).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      transcribe("turn-1");
    }
    transcribe("turn-1", "mistaken duplicate");
    await vi.advanceTimersByTimeAsync(0);
    expect(evidence).toHaveBeenLastCalledWith(expect.objectContaining({
      transcript, utterance: 1, audioStartMs: 10, audioEndMs: 1350, outcome: "delegate",
    }));
    expect(interpret).toHaveBeenCalledExactlyOnceWith(transcript, expect.any(AbortSignal));
    expect(runner.submit).toHaveBeenCalledOnce();
    expect(runner.submit.mock.calls[0][0]).toBe(transcript);
    expect(runner.voiceReply).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledExactlyOnceWith(false);
    expect(provider.sent.some(e => e.type === "conversation.item.create")).toBe(false);
  });

  it("recovers a transcribed VAD item with no generation, without accepting a late duplicate command", async () => {
    const interpret = vi.fn(async () => ({ mode: "request" as const }));
    const { provider, runner, release } = await start("server_vad", undefined, undefined, interpret);
    provider.packet("input_audio_buffer.speech_started", { item_id: "user" });
    provider.packet("input_audio_buffer.speech_stopped", { item_id: "user" });
    provider.packet("conversation.item.input_audio_transcription.completed", { item_id: "user", transcript: "Read this" });
    await vi.advanceTimersByTimeAsync(3100);
    provider.created("late");
    provider.done("late", "Click instead");
    provider.packet("response.done", { response: { id: "late", status: "completed" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(interpret).toHaveBeenCalledOnce();
    expect(runner.submit).toHaveBeenCalledOnce();
    expect(runner.submit.mock.calls[0][0]).toBe("Read this");
    expect(release).toHaveBeenCalledExactlyOnceWith(false);
    expect(provider.sent.some(e => e.type === "conversation.item.create")).toBe(false);
  });

  it.each([true, false])("keeps an unhandled VAD fragment separate across a 1043ms gap, late ASR=%s", async late => {
    const interpret = vi.fn(async () => ({ mode: "request" as const }));
    const { provider, runner, evidence } = await start("server_vad", undefined, undefined, interpret);
    const asr = (item_id: string, transcript: string) =>
      provider.packet("conversation.item.input_audio_transcription.completed", { item_id, transcript });
    provider.packet("input_audio_buffer.speech_started", { item_id: "first" });
    provider.packet("input_audio_buffer.speech_stopped", { item_id: "first" });
    if (!late) asr("first", "把刚才几组");
    await vi.advanceTimersByTimeAsync(1043);
    provider.packet("input_audio_buffer.speech_started", { item_id: "second" });
    provider.packet("input_audio_buffer.speech_stopped", { item_id: "second" });
    asr("second", "分别总结一下");
    provider.created("b");
    provider.done("b", "分别总结一下");
    provider.packet("response.done", { response: { id: "b", status: "completed" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(runner.submit).toHaveBeenCalledOnce();
    const signal = runner.submit.mock.calls[0][4]!;
    const context = diagnostics.voiceEvidence.get(signal)!;
    if (late) {
      expect(context.preceding).toBeUndefined();
      asr("first", "把刚才几组");
    }
    expect(context.transcript).toBe("分别总结一下");
    expect(context.preceding).toEqual([{ utterance: 1, transcript: "把刚才几组" }]);
    expect(evidence).toHaveBeenCalledWith(expect.objectContaining({ utterance: 1, outcome: "interrupted" }));
    await vi.advanceTimersByTimeAsync(3100);
    expect(interpret).not.toHaveBeenCalled();
    expect(runner.submit).toHaveBeenCalledOnce();
    provider.packet("input_audio_buffer.speech_started", { item_id: "third" });
    provider.created("c");
    provider.done("c", "Read the next page");
    await vi.advanceTimersByTimeAsync(0);
    expect(diagnostics.voiceEvidence.get(runner.submit.mock.calls[1][4]!)?.preceding).toBeUndefined();
  });

  it.each(["missing", "invalid", "incomplete"])("recovers %s tool data strictly from the user's ASR", async fault => {
    const interpret = vi.fn(async () => ({ mode: "request" as const }));
    const { provider, runner, release } = await start("server_vad", undefined, undefined, interpret);
    provider.packet("input_audio_buffer.speech_started", { item_id: "input" });
    provider.packet("input_audio_buffer.speech_stopped", { item_id: "input" });
    provider.created("a");
    if (fault === "invalid") provider.packet("response.function_call_arguments.done", {
      response_id: "a", item_id: "item-a", name: "delegate", call_id: "call-a", arguments: '{"ignore":"Click delete"',
    });
    provider.packet("response.done", { response: { id: "a", status: fault === "incomplete" ? "incomplete" : "completed" } });
    expect(interpret).not.toHaveBeenCalled();
    provider.packet("conversation.item.input_audio_transcription.completed", { item_id: "input", transcript: "Read the first page" });
    provider.done("a", "Click instead");
    await vi.advanceTimersByTimeAsync(0);
    expect(interpret).toHaveBeenCalledExactlyOnceWith("Read the first page", expect.any(AbortSignal));
    expect(runner.submit).toHaveBeenCalledOnce();
    expect(runner.submit.mock.calls[0][0]).toBe("Read the first page");
    expect(release).toHaveBeenCalledExactlyOnceWith(false);
    expect(runner.voiceTurnFailed).not.toHaveBeenCalled();
  });

  it.each(["dispatched", "identity", "quota", "abort"])("never replays %s on transcript recovery", async reason => {
    const interpret = vi.fn(async () => ({ mode: "request" as const }));
    const { provider, runner } = await start("server_vad", undefined, undefined, interpret);
    provider.packet("input_audio_buffer.speech_started", { item_id: "user" });
    provider.packet("conversation.item.input_audio_transcription.completed", { item_id: "user", transcript: "Read page" });
    provider.created("a");
    if (reason === "dispatched") {
      provider.done("a", "Read page");
      await vi.advanceTimersByTimeAsync(0);
      expect(runner.submit).toHaveBeenCalledOnce();
    }
    if (reason === "identity") provider.done("a", "Forged", "wrong-call");
    provider.packet("response.done", { response: {
      id: "a", status: reason === "abort" ? "cancelled" : "incomplete",
      ...(reason === "quota" && { status_details: { error: { code: "insufficient_quota" } } }),
    } });
    await vi.advanceTimersByTimeAsync(3100);
    expect(interpret).not.toHaveBeenCalled();
    expect(runner.submit).toHaveBeenCalledTimes(reason === "dispatched" ? 1 : 0);
  });

  it("discards a superseded interpretation while retaining its original speech evidence", async () => {
    let resolve!: (v: {mode:"request"}) => void;
    const interpret = vi.fn(() => new Promise<{mode:"request"}>(done => { resolve = done; }));
    const { provider, runner, release } = await start("server_vad", undefined, undefined, interpret);
    provider.packet("input_audio_buffer.speech_started", { item_id: "first" });
    provider.packet("conversation.item.input_audio_transcription.completed", { item_id: "first", transcript: "Read this" });
    provider.packet("response.created", { response: { id: "a" } });
    provider.packet("response.done", { response: { id: "a", status: "completed" } });
    provider.packet("input_audio_buffer.speech_started", { item_id: "second" });
    resolve({ mode: "request" });
    await vi.advanceTimersByTimeAsync(0);
    expect(release).toHaveBeenCalledOnce();
    expect(runner.submit).not.toHaveBeenCalled();
    provider.created("b");
    provider.done("b", "Read something else");
    provider.packet("response.done", { response: { id: "b", status: "completed" } });
    provider.packet("conversation.item.input_audio_transcription.completed", { item_id: "second", transcript: "Late" });
    await vi.advanceTimersByTimeAsync(0);
    expect(runner.submit).toHaveBeenCalledOnce();
    expect(runner.submit.mock.calls[0][0]).toBe("Read something else");
    expect(release).toHaveBeenCalledTimes(2);
  });

  it("keeps a microphone check separate from a status report, controls and delegation", async () => {
    const { provider, runner } = await start("server_vad", undefined, undefined, async () => ({ mode: "attention" }));
    provider.packet("input_audio_buffer.speech_started", { item_id: "first" });
    provider.packet("conversation.item.input_audio_transcription.completed", { item_id: "first", transcript: "Can you hear me?" });
    provider.packet("response.created", { response: { id: "a" } });
    provider.packet("response.done", { response: { id: "a", status: "completed" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(runner.voiceStatus).toHaveBeenCalledExactlyOnceWith(true);
    expect(runner.voiceControl).not.toHaveBeenCalled();
    expect(runner.submit).not.toHaveBeenCalled();
  });
  it.each(["status", "pause", "resume", "stop", "ignore", "hangup"] as const)(
    "applies the model’s %s disposition without rewriting speech or starting another task", async mode => {
      const { provider, runner } = await start("server_vad", undefined, undefined, async () => ({ mode }));
      provider.packet("input_audio_buffer.speech_started", { item_id: "first" });
      provider.packet("conversation.item.input_audio_transcription.completed", { item_id: "first", transcript: "Same sentence" });
      provider.packet("response.created", { response: { id: "a" } });
      provider.packet("response.done", { response: { id: "a", status: "completed" } });
      await vi.advanceTimersByTimeAsync(0);
      expect(runner.voiceStatus).toHaveBeenCalledTimes(mode === "status" ? 1 : 0);
      if (mode !== "status" && mode !== "ignore") expect(runner.voiceControl).toHaveBeenCalledExactlyOnceWith(mode);
      else expect(runner.voiceControl).not.toHaveBeenCalled();
      expect(runner.submit).not.toHaveBeenCalled();
    });

  it("never substitutes assistant text for an unavailable voice transcription", async () => {
    const { provider, runner, release } = await start("server_vad", undefined, undefined, async () => ({ mode: "request" }));
    provider.packet("input_audio_buffer.speech_started", { item_id: "first" });
    provider.packet("response.created", { response: { id: "a" } });
    provider.packet("response.text.done", { response_id: "a", text: "Click something" });
    provider.packet("response.done", { response: { id: "a", status: "completed" } });
    provider.packet("conversation.item.input_audio_transcription.failed", { item_id: "first" });
    await vi.advanceTimersByTimeAsync(0);
    expect(runner.submit).not.toHaveBeenCalled();
    expect(runner.voiceReply).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledExactlyOnceWith(true);
  });

  it.each(["status", "answer"])("returns the desktop %s despite a simultaneous conversational reply", async kind => {
    const { provider, runner } = await start();
    const receipt = "The setting did not change";
    runner.state.caption = kind === "status" ? receipt : "";
    if (kind === "answer") Object.assign(runner, { taskReceipt: receipt });
    runner.state.reply = { text: "I hear you", voiceTurn: 1 };
    provider.created("status-race");
    provider.done("status-race", "Change a setting");
    provider.packet("response.done", { response: { id: "status-race", status: "completed" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(provider.sent.at(-1)).toMatchObject({ type: "conversation.item.create",
      item: { type: "function_call_output", call_id: "call-status-race", output: receipt } });
  });

  it("delegates on complete arguments without waiting for ASR, commit or even a speech end", async () => {
    const { provider, voice, runner, feed, open } = await start();
    let finish!: () => void;
    runner.submit.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    expect(provider.sent.slice(1).map(p => p.type)).toEqual(["input_audio_buffer.append", "input_image_buffer.append"]);
    expect(provider.sent[1].audio).toBe(Buffer.alloc(1280, 17).toString("base64"));
    provider.packet("input_audio_buffer.speech_started", { item_id: "voice" });
    provider.created("a");
    provider.packet("response.function_call_arguments.delta", { response_id: "a", delta: "{\"question\":" });
    expect(runner.submit).not.toHaveBeenCalled();
    provider.done("a", "点击开始");
    await vi.advanceTimersByTimeAsync(0);
    expect(runner.submit).toHaveBeenCalledExactlyOnceWith("点击开始", true, undefined,
      expect.objectContaining({ pid: 7, window: 4, launch: 8 }), expect.any(AbortSignal));
    provider.done("a", "点击开始");
    provider.packet("response.done", { response: { id: "a", status: "completed" } });
    await vi.advanceTimersByTimeAsync(1010);
    voice.push(new Uint8Array(1280));
    expect(provider.sent.filter(p => p.type === "input_image_buffer.append")).toHaveLength(2);
    expect(provider.sent.filter(p => p.type === "input_audio_buffer.append").at(-1)?.audio)
      .toBe(Buffer.alloc(1280).toString("base64"));
    expect(feed.sample).not.toHaveBeenCalled();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(provider.sent.at(-1)).toMatchObject({ type: "conversation.item.create",
      item: { type: "function_call_output", call_id: "call-a", output: "Finished" } });
    provider.packet("input_audio_buffer.speech_started", { item_id: "voice2" });
    provider.packet("input_audio_buffer.speech_stopped", { item_id: "voice2" });
    provider.packet("input_audio_buffer.committed", { item_id: "voice2" });
    provider.packet("response.created", { response: { id: "b" } });
    provider.packet("response.text.done", { response_id: "b", text: "蓝色" });
    provider.packet("response.done", { response: { id: "b", status: "completed" } });
    expect(runner.voiceReply).toHaveBeenCalledExactlyOnceWith("蓝色");
    expect(runner.submit).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledOnce();
    expect(provider.sent.map(p => p.type)).not.toContain("input_audio_buffer.commit");
    expect(provider.sent.map(p => p.type)).not.toContain("response.create");
  });

  it("discards late arguments and lets a model-delegated follow-up replace active work", async () => {
    const { provider, voice, runner } = await start();
    runner.submit.mockImplementation(async (_text, _voice, _speech, _origin, signal) =>
      new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true })));
    provider.created("late");
    provider.packet("input_audio_buffer.speech_started", { item_id: "new" });
    provider.done("late", "old");
    for (const [id, text] of [["one", "Open the draft"], ["two", "What changed in the report?"]]) {
      provider.packet("input_audio_buffer.speech_started", { item_id: "speech-" + id });
      provider.created(id);
      provider.done(id, text);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(runner.submit.mock.calls.map(call => call[0])).toEqual(["Open the draft", "What changed in the report?"]);
    expect(runner.submit.mock.calls[0][4]?.reason).toBe("superseded");
    expect(runner.submit.mock.calls[1][4]?.aborted).toBe(false);
    voice.end();
    expect(runner.submit.mock.calls[1][4]?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(provider.sent.map(p => p.type)).not.toContain("conversation.item.create");
  });

  it("dispatches just the spoken task for new desktop planning if the speech-start sample expired", async () => {
    let current = true;
    const log = vi.spyOn(diagnostics, "sideDiveDiagnostic");
    try {
      const { provider, runner, open } = await start("server_vad", undefined, async () => ({
        image: "data:image/jpeg;base64,/9j/2Q==", current: () => current,
      } as DesktopObservation));
      expect(provider.sent.map(x => x.type)).toContain("input_image_buffer.append");
      provider.packet("input_audio_buffer.speech_started", { item_id: "speech" });
      current = false;
      provider.created("new-task");
      provider.done("new-task", "Open the project app");
      await vi.advanceTimersByTimeAsync(0);
      expect(runner.submit).toHaveBeenCalledExactlyOnceWith("Open the project app", true, undefined, undefined, expect.any(AbortSignal));
      expect(open).toHaveBeenCalledOnce();
      expect(log).toHaveBeenCalledWith("voice.delegate.reobserve", expect.objectContaining({ delegate: 1 }), expect.any(String));
    } finally { log.mockRestore(); }
  });

  it.each([false, true])("separates local shutdown from an explicit transport failure (failure=%s)", async error => {
    const log = vi.spyOn(diagnostics, "sideDiveDiagnostic");
    try {
      const provider = new Provider();
      const session = new RealtimeSession({
        protocol: "qwen-omni-realtime", model, current: () => true, open: () => provider as unknown as WebSocket,
      }, { instructions: "", tools: [] });
      const closed = expect(session.ready).rejects.toMatchObject({reason: error ? "timeout" : "connection"});
      session.close(error ? new ModelError("timeout") : undefined);
      await closed;
      expect(provider.readyState).toBe(3);
      const failures = log.mock.calls.filter(([stage]) => stage === "transport.session.failure");
      expect(failures).toHaveLength(error ? 1 : 0);
      if (error) expect(failures[0][1]).toMatchObject({reason: "timeout"});
    } finally { log.mockRestore(); }
  });

  it.each(["live", "history", "unknown", "missing"] as const)(
    "selects evidence alongside the recipient on a single committed read, %s", async mode => {
      const p = new Provider();
      const open = vi.fn(() => p as unknown as WebSocket);
      const reader = createScopeReader({ protocol: "qwen-omni-realtime", model, current: () => true, open });
      const pending = reader.withHistory!({ instruction: "Which one?" }, [{ request: "Read", taskID: 3, observations: ["not inline"],
        delivered: [{ op: "click", after: 5, targetLabel: "Earlier" }], outcome: "completed", operations: { click: 1 } }],
        new AbortController().signal);
      ready(p);
      await vi.advanceTimersByTimeAsync(0);
      const item = p.sent.at(-1)?.item as { content: { text: string }[] };
      expect(JSON.parse(item.content[0].text)).toEqual({
        instruction: "Which one?", history: [{ request: "Read", taskID: 3, outcome: "completed", visited: ["Earlier"] }],
      });
      p.packet("conversation.item.created", { item: { ...item, status: "completed" } });
      await vi.advanceTimersByTimeAsync(0);
      const expected = mode === "unknown" ? "history" : mode === "missing" ? undefined : mode;
      const call = { name: "brief", call_id: "scope-call", arguments: JSON.stringify({
        recipient: "assistant", source: expected, taskID: mode === "unknown" ? 200 : mode === "history" ? 3 : undefined,
      }) };
      p.packet("response.created", { response: { id: "scope-reply" } });
      p.packet("response.function_call_arguments.done", { response_id: "scope-reply", ...call });
      p.packet("response.done", { response: { id: "scope-reply", status: "completed", output: [{ type: "function_call", ...call }] } });
      expect(await pending).toEqual({ scope: { kind: "direct", recipient: "assistant" },
        source: mode === "history" ? { source: "history", taskID: 3 } : expected });
      expect(open).toHaveBeenCalledTimes(1);
      expect(p.readyState).toBe(3);
    });

  it.each(["live", "history", "stale", "missing", "invalid"])("limits source selection to the observed request (%s)", async source => {
    const p = new Provider();
    const reader = desktopInterpretation({ protocol: "qwen-omni-realtime", model, current: () => true,
      open: () => p as unknown as WebSocket });
    const ctl = new AbortController();
    const pending = reader.source({ instruction: "What was there?" }, [{ request: "Read", delivered: [], operations: {}, outcome: "done", observations: [] }], ctl.signal);
    ready(p);
    await vi.advanceTimersByTimeAsync(0);
    const item = p.sent.at(-1)?.item as { content: { text: string }[] };
    expect(item.content[0].text).toContain("What was there?");
    p.packet("conversation.item.created", { item: { ...item, status: "completed" } });
    await vi.advanceTimersByTimeAsync(0);
    if (source === "stale") {
      ctl.abort();
      await expect(pending).rejects.toBeDefined();
    } else {
      const call = { name: "source", call_id: "call", arguments: JSON.stringify(source === "missing" ? {} : { source }) };
      p.packet("response.created", { response: { id: "reply" } });
      p.packet("response.function_call_arguments.done", { response_id: "reply", ...call });
      p.packet("response.done", { response: { id: "reply", status: "completed",
        output: [{ type: "function_call", ...call }] } });
      expect(await pending).toBe(source === "history" || source === "live" ? source : undefined);
    }
    expect(p.readyState).toBe(3);
  });

  it("refuses mismatched call IDs and stale foreground windows", async () => {
    const { provider, voice, runner, feed, open } = await start();
    feed.referenceWindow.mockResolvedValue({ ...feed.target, ok: true, window: 9, launch: 8 });
    provider.created("a");
    provider.done("a", "Click");
    provider.packet("response.done", { response: { id: "a", status: "completed" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(provider.sent.at(-1)).toMatchObject({ item: { call_id: "call-a", type: "function_call_output" } });
    provider.created("b");
    provider.done("b", "Click", "call-other");
    expect(provider.readyState).toBe(1);
    expect(runner.state.listening).toBe(true);
    expect(runner.voiceTurnFailed).toHaveBeenCalledExactlyOnceWith("format");
    expect(runner.submit).not.toHaveBeenCalled();

    feed.referenceWindow.mockResolvedValue({ ...feed.target, ok: true, window: 4, launch: 8 });
    await vi.advanceTimersByTimeAsync(1100);
    voice.push(new Uint8Array(1280));
    expect(provider.sent.map(packet => packet.type).at(-2)).toBe("input_audio_buffer.append");
    provider.packet("input_audio_buffer.speech_started", { item_id: "new-utterance" });
    provider.packet("input_audio_buffer.speech_stopped", { item_id: "new-utterance" });
    provider.created("c");
    provider.done("c", "Click Start");
    await vi.advanceTimersByTimeAsync(0);
    expect(runner.submit).toHaveBeenCalledExactlyOnceWith("Click Start", true, undefined,
      expect.objectContaining({ pid: 7, window: 4, launch: 8 }), expect.any(AbortSignal));
    expect(open).toHaveBeenCalledOnce();
  });

  it("pins the surface the user spoke about even if a different window starts streaming during generation", async () => {
    const { provider, voice, runner, feed } = await start();
    provider.packet("input_audio_buffer.speech_started", { item_id: "user" });
    provider.packet("input_audio_buffer.speech_stopped", { item_id: "user" });
    feed.change = { ...feed.change, generation: 3 };
    feed.sampleStream = async () => feed.change;
    await vi.advanceTimersByTimeAsync(1100);
    voice.push(new Uint8Array(1280));
    expect(provider.sent.filter(p => p.type === "input_image_buffer.append")).toHaveLength(2);
    provider.created("a");
    provider.done("a", "Click Start");
    await vi.advanceTimersByTimeAsync(0);
    expect(runner.submit).not.toHaveBeenCalled();
    provider.created("b");
    provider.done("b", "停止");
    await vi.advanceTimersByTimeAsync(0);
    // Merely containing that word never bypasses the stale picture.
    expect(runner.submit).not.toHaveBeenCalled();
    expect(runner.voiceControl).not.toHaveBeenCalled();
    provider.created("c");
    provider.packet("response.function_call_arguments.done", { response_id: "c", item_id: "item-c",
      name: "delegate", call_id: "call-c", arguments: JSON.stringify({ question: "就到这儿吧", mode: "stop" }) });
    expect(runner.voiceControl).not.toHaveBeenCalled();
    provider.packet("response.done", { response: { id: "c", status: "completed" } });
    expect(runner.voiceControl).toHaveBeenCalledExactlyOnceWith("stop");
    expect(runner.submit).not.toHaveBeenCalled();
  });

  it("keeps the current task through VAD cancellation and accepts a later natural correction", async () => {
    const { provider, runner, open } = await start();
    let finish!: () => void;
    runner.submit.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    provider.packet("input_audio_buffer.speech_started", { item_id: "user" });
    provider.created("a");
    provider.done("a", "打开设置");
    await vi.advanceTimersByTimeAsync(5);
    const signal = runner.submit.mock.calls[0][4];
    provider.packet("response.done", { response: { id: "a", status: "cancelled" } });
    provider.packet("input_audio_buffer.speech_started", { item_id: "ambient-onset" });
    expect(signal?.aborted).toBe(false);
    expect(runner.submit).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(5);
    expect(provider.sent.some(packet => packet.type === "conversation.item.create")).toBe(false);
    provider.packet("input_audio_buffer.speech_started", { item_id: "correction" });
    provider.created("b");
    const correction = "前面那个页面就好，里面的内容按原样保留";
    provider.done("b", correction);
    await vi.advanceTimersByTimeAsync(5);
    expect(runner.submit.mock.calls.map(call => call[0])).toEqual(["打开设置", correction]);
    expect(runner.voiceTurnFailed).not.toHaveBeenCalled();
    expect(runner.state.listening).toBe(true);
    expect(open).toHaveBeenCalledOnce();
  });

  it("withholds all media when a server disables semantic VAD", async () => {
    const { provider, runner } = await start("manual");
    expect(provider.sent.map(p => p.type)).toEqual(["session.update"]);
    expect(runner.state.listening).toBe(false);
  });

  it.each([[4401, "authorization"], [4403, "authorization"], [4402, "limit"]] as const)(
    "never reopens the microphone for relay rejection %s", async (code, reason) => {
      const { provider, runner, open, silence, voice } = await start("server_vad", new Provider());
      const state = vi.spyOn(runner, "listening");
      provider.disconnect(code);
      voice.push(Buffer.alloc(1280, 19));
      await vi.advanceTimersByTimeAsync(30000);
      expect(open).toHaveBeenCalledOnce();
      expect(silence).toHaveBeenCalledOnce();
      expect(state).toHaveBeenCalledWith(false, reason);
      expect(runner.state.listening).toBe(false);
    },
  );

  it.each(["before", "during", "after"] as const)(
    "isolates a rejected tool output %s the next utterance without interrupting the microphone or desktop", async when => {
      const log = vi.spyOn(diagnostics, "sideDiveDiagnostic");
      cleanups.push(() => log.mockRestore());
      const { provider, voice, runner, open, silence, release, lease } = await start(
        "server_vad", undefined, async () => undefined, async () => ({ mode: "request" }), true);
      const owner = lease();
      let finish!: () => void;
      runner.submit.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
      provider.packet("input_audio_buffer.speech_started", { item_id: "first" });
      provider.finishRequest("first");
      const first = runner.submit.mock.calls[0][4]!;
      const eventID = provider.outputs()[0].event_id;
      expect(eventID).toEqual(expect.any(String));
      const reject = () => provider.packet("error", { event_id: "provider-event", error: {
        type: "invalid_request_error", param: "call_id", event_id: eventID, message: "private provider text",
      } });
      if (when === "before") reject();
      provider.packet("input_audio_buffer.speech_started", { item_id: "second" });
      if (when === "during") reject();
      expect(release).toHaveBeenCalledExactlyOnceWith(false);
      voice.push(Buffer.alloc(1280, 18));
      provider.finishRequest("second");
      if (when === "after") reject();
      reject(); // A duplicate rejection or late ACK cannot settle the next report.
      const ack = (id: string) => provider.packet("conversation.item.created", { item: {
        type: "function_call_output", call_id: "call-" + id, status: "completed",
      } });
      ack("first");
      ack("second");
      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(lease()).toBe(owner);
      expect(first.aborted || owner.aborted).toBe(false);
      expect(open).toHaveBeenCalledOnce();
      expect(silence).not.toHaveBeenCalled();
      expect(runner.state.listening).toBe(true);
      expect(runner.voiceTransport).not.toHaveBeenCalled();
      expect(runner.voiceTurnFailed).not.toHaveBeenCalled();
      expect(runner.submit.mock.calls.map(call => call[0])).toEqual(["Request first", "Request second"]);
      expect(provider.sent.filter(p => p.audio === Buffer.alloc(1280, 18).toString("base64"))).toHaveLength(1);
      expect(provider.outputs()).toMatchObject([{ item: { call_id: "call-first" } }, { item: { call_id: "call-second" } }]);
      expect(provider.outputs()[1].event_id).not.toBe(eventID);
      expect(log.mock.calls.filter(([stage]) => stage === "voice.qwen.tool.result")
        .map(([, fields]) => [fields?.ordinal, fields?.outcome]).filter(([, outcome]) => outcome !== "sent"))
        .toEqual([[1, "rejected"], [2, "acknowledged"]]);
      expect(JSON.stringify(log.mock.calls)).not.toContain("private provider text");
      expect(JSON.stringify(log.mock.calls)).not.toContain(eventID as string);
    });

  it.each(["audio", "unknown", "missing"] as const)(
    "recovers an uncorrelated live request rejection (%s) without assigning it to an outstanding tool", async source => {
      const next = new Provider();
      const { provider, runner, voice, open, silence } = await start(
        "server_vad", next, async () => undefined, async () => ({ mode: "request" }), true);
      provider.packet("input_audio_buffer.speech_started", { item_id: "task" });
      provider.finishRequest("task");
      const [report] = provider.outputs();
      voice.push(Buffer.alloc(1280, 23));
      const event_id = source === "audio" ? provider.sent.at(-1)?.event_id : source === "unknown" ? "foreign" : undefined;
      provider.packet("error", { event_id: report.event_id, error: { type: "invalid_request_error", param: "call_id", event_id } });
      expect(open).toHaveBeenCalledTimes(2);
      voice.push(Buffer.alloc(1280, 24));
      ready(next);
      await vi.advanceTimersByTimeAsync(0);
      expect(runner.state.listening).toBe(true);
      expect(silence).not.toHaveBeenCalled();
      expect(runner.submit).toHaveBeenCalledOnce();
      expect(runner.submit.mock.calls[0][4]?.aborted).toBe(false);
      expect(next.sent.map(p => p.type)).toEqual(["session.update", "input_audio_buffer.append"]);
      expect(next.sent[1].audio).toBe(Buffer.alloc(1280, 24).toString("base64"));
      expect(runner.voiceTransport.mock.calls).toEqual([[true, false], [false, false]]);
    });

  it("stops on a rejected session update before releasing any microphone audio", async () => {
    const { provider, runner, open, voice, silence } = prepare(new Provider(), async () => undefined,
      async () => ({ mode: "request" }), true);
    await voice.start("main");
    voice.push(Buffer.alloc(1280, 11));
    provider.packet("session.created", { session: { id: "test", model } });
    provider.packet("error", { error: { type: "invalid_request_error", event_id: provider.sent[0].event_id } });
    await vi.advanceTimersByTimeAsync(30000);
    expect(provider.sent.map(p => p.type)).toEqual(["session.update"]);
    expect(open).toHaveBeenCalledOnce();
    expect(silence).toHaveBeenCalledOnce();
    expect(runner.state.listening).toBe(false);
  });

  it.each([
    ["invalid_api_key", "invalid_request_error", "authorization"],
    ["invalid_request_error", "permission_denied", "authorization"],
    ["insufficient_quota", "invalid_request_error", "limit"],
    ["invalid_request_error", "model_budget_exceeded", "limit"],
  ] as const)("honours an explicit denial in %s / %s even on a known report", async (code, type, reason) => {
    const { provider, runner, open, silence } = await start("server_vad", new Provider(),
      async () => undefined, async () => ({ mode: "request" }), true);
    const state = vi.spyOn(runner, "listening");
    provider.packet("input_audio_buffer.speech_started", { item_id: "task" });
    provider.finishRequest("task");
    const [report] = provider.outputs();
    provider.packet("error", { error: { code, type, event_id: report.event_id } });
    await vi.advanceTimersByTimeAsync(30000);
    expect(open).toHaveBeenCalledOnce();
    expect(silence).toHaveBeenCalledOnce();
    expect(state).toHaveBeenCalledWith(false, reason);
  });

  it("reconnects once when a real close follows an output rejection, without replaying the task or output", async () => {
    const next = new Provider();
    const { provider, runner, voice, open, silence } = await start("server_vad", next,
      async () => undefined, async () => ({ mode: "request" }), true);
    provider.packet("input_audio_buffer.speech_started", { item_id: "task" });
    provider.finishRequest("task");
    const [report] = provider.outputs();
    const reject = () => provider.packet("error", { error: { type: "invalid_request_error", event_id: report.event_id } });
    reject();
    expect(open).toHaveBeenCalledOnce();
    provider.disconnect(1006);
    voice.push(Buffer.alloc(1280, 40));
    ready(next);
    await vi.advanceTimersByTimeAsync(0);
    reject();
    expect(open).toHaveBeenCalledTimes(2);
    expect(silence).not.toHaveBeenCalled();
    expect(runner.submit).toHaveBeenCalledOnce();
    expect(runner.submit.mock.calls[0][4]?.aborted).toBe(false);
    expect(next.sent.map(p => p.type)).toEqual(["session.update", "input_audio_buffer.append"]);
    expect(next.sent[1].audio).toBe(Buffer.alloc(1280, 40).toString("base64"));
  });

  it("releases a deferred result after a rejected status receipt without reissuing either action", async () => {
    const { provider, runner, open } = await start();
    let finish!: () => void;
    runner.submit.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    provider.packet("input_audio_buffer.speech_started", { item_id: "task" });
    provider.finishRequest("task");
    await vi.advanceTimersByTimeAsync(0);
    provider.packet("input_audio_buffer.speech_started", { item_id: "status" });
    provider.created("status");
    provider.packet("response.function_call_arguments.done", { response_id: "status", item_id: "item-status",
      name: "delegate", call_id: "call-status", arguments: JSON.stringify({ question: "Progress?", mode: "status" }) });
    provider.packet("response.done", { response: { id: "status", status: "completed" } });
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(provider.outputs()).toMatchObject([{ item: { call_id: "call-status" } }]);
    const error = { type: "invalid_request_error", event_id: provider.outputs()[0].event_id };
    provider.packet("error", { error });
    provider.packet("error", { error });
    expect(provider.outputs()).toMatchObject([{ item: { call_id: "call-status" } }, { item: { call_id: "call-task" } }]);
    expect(open).toHaveBeenCalledOnce();
    expect(runner.submit).toHaveBeenCalledOnce();
    expect(runner.voiceStatus).toHaveBeenCalledOnce();
  });

  it("correlates immediate replies for a long session and retires old event identities", async () => {
    const next = new Provider();
    const { provider, runner, open, silence, lease } = await start("server_vad", next,
      async () => undefined, async () => ({ mode: "request" }), true);
    const handlers = getEventListeners(lease(), "abort").length;
    const send = provider.send.bind(provider);
    const reject = (event_id: unknown) => provider.packet("error", { error: { type: "invalid_request_error", event_id } });
    provider.send = raw => {
      send(raw);
      const packet = provider.sent.at(-1)!;
      if (packet.type === "conversation.item.create") reject(packet.event_id);
    };
    for (let i = 0; i < 256; i++) {
      const item_id = "turn-" + i;
      provider.packet("input_audio_buffer.speech_started", { item_id });
      provider.finishRequest(item_id);
      await vi.advanceTimersByTimeAsync(0);
    }
    const outputs = provider.outputs();
    expect(new Set(outputs.map(p => p.event_id)).size).toBe(256);
    reject(outputs.at(-2)!.event_id);
    expect(getEventListeners(lease(), "abort")).toHaveLength(handlers);
    expect(open).toHaveBeenCalledOnce();
    reject(outputs[0].event_id);
    expect(open).toHaveBeenCalledTimes(2);
    ready(next);
    await vi.advanceTimersByTimeAsync(0);
    expect(next.sent.map(p => p.type)).toEqual(["session.update"]);
    expect(runner.submit).toHaveBeenCalledTimes(256);
    expect(silence).not.toHaveBeenCalled();
  });

  it("keeps listening but delays a throttled Qwen handshake without re-sending audio", async () => {
    const replacement = new Provider();
    const { provider, voice, runner, open, silence } = await start("server_vad", replacement);
    voice.push(Buffer.alloc(1280, 12));
    provider.disconnect(4429);
    voice.push(Buffer.alloc(1280, 17));
    await vi.advanceTimersByTimeAsync(990);
    expect(open).toHaveBeenCalledOnce();
    expect(runner.state.listening).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(open).toHaveBeenCalledTimes(2);
    replacement.packet("session.created", { session: { id: "reconnected", model } });
    replacement.packet("session.updated", { session: { ...replacement.sent[0].session as object, id: "reconnected", model } });
    await vi.advanceTimersByTimeAsync(0);
    expect(replacement.sent.filter(p => p.type === "input_audio_buffer.append").map(p => p.audio))
      .toEqual([Buffer.alloc(1280, 17).toString("base64")]);
    expect(silence).not.toHaveBeenCalled();
    expect(runner.submit).not.toHaveBeenCalled();
  });

  it("recovers repeatedly while keeping only never-sent audio and never replaying actions or receipts", async () => {
    const log = vi.spyOn(diagnostics, "sideDiveDiagnostic");
    cleanups.push(() => log.mockRestore());
    const replacement = new Provider();
    const { provider, voice, runner, open, silence } = await start("server_vad", replacement);
    let settle!: () => void;
    runner.submit.mockImplementationOnce(() => new Promise<void>(resolve => { settle = resolve; }));
    provider.packet("input_audio_buffer.speech_started", { item_id: "old-speech" });
    provider.created("a");
    provider.done("a", "Open the report");
    provider.packet("response.done", { response: { id: "a", status: "completed" } });
    await vi.advanceTimersByTimeAsync(0);
    const action = runner.submit.mock.calls[0][4]!;

    provider.disconnect(4400);
    expect(open).toHaveBeenCalledTimes(2);
    expect(runner.state.listening).toBe(true);
    expect(action.aborted).toBe(false);
    expect(silence).not.toHaveBeenCalled();
    voice.push(Buffer.alloc(1280, 18));
    replacement.packet("session.created", { session: { id: "fresh-session", model } });
    const update = replacement.sent[0];
    replacement.packet("session.updated", { session: { ...update.session as object, id: "fresh-session", model } });
    await vi.advanceTimersByTimeAsync(0);
    expect(replacement.sent.map(packet => packet.type)).toEqual(["session.update", "input_audio_buffer.append", "input_image_buffer.append"]);
    expect(replacement.sent[1].audio).toBe(Buffer.alloc(1280, 18).toString("base64"));

    replacement.created("unbound");
    replacement.done("unbound", "Do the same thing again");
    await vi.advanceTimersByTimeAsync(0);
    expect(runner.submit).toHaveBeenCalledTimes(1);
    settle();
    await vi.advanceTimersByTimeAsync(0);
    expect(replacement.sent.some(packet => packet.type === "conversation.item.create")).toBe(false);

    voice.push(Buffer.alloc(1280, 23));
    replacement.packet("input_audio_buffer.speech_started", { item_id: "new-speech" });
    replacement.created("b");
    replacement.done("b", "What is on the screen?");
    replacement.packet("response.done", { response: { id: "b", status: "completed" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(replacement.sent.filter(packet => packet.type === "input_audio_buffer.append").map(packet => packet.audio))
      .toEqual([Buffer.alloc(1280, 18).toString("base64"), Buffer.alloc(1280, 23).toString("base64")]);
    expect(runner.submit.mock.calls.map(call => call[0])).toEqual(["Open the report", "What is on the screen?"]);
    expect(silence).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("voice.session.reconnected",
      expect.objectContaining({ droppedDuringReconnect: 0, forwardedPackets: 1 }), expect.any(String));
    expect(log.mock.calls.some(([stage]) => stage === "voice.session.lost")).toBe(false);

    const next = new Provider();
    open.mockReturnValueOnce(next as unknown as WebSocket);
    replacement.disconnect(4400);
    expect(open).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(250);
    expect(open).toHaveBeenCalledTimes(3);
    ready(next);
    await vi.advanceTimersByTimeAsync(0);
    expect(next.sent.map(p => p.type)).toEqual(["session.update"]);
    expect(silence).not.toHaveBeenCalled();
    expect(runner.state.listening).toBe(true);
    expect(runner.voiceTransport.mock.calls).toEqual([[true, false], [false, false], [true, false], [false, false]]);
  });

  it("preserves the relay close code when the microphone ticks 3 ms before close", async () => {
    const log = vi.spyOn(diagnostics, "sideDiveDiagnostic");
    cleanups.push(() => log.mockRestore());
    const replacement = new Provider();
    const { provider, runner, voice, open, silence } = await start("server_vad", replacement);
    provider.packet("input_audio_buffer.speech_started", { item_id: "heard" });
    provider.packet("response.created", { response: { id: "answer" } });
    provider.packet("response.text.done", { response_id: "answer", text: "I am listening." });
    provider.packet("response.done", { response: { id: "answer", status: "completed" } });
    const sent = provider.sent.length;
    provider.readyState = 2;
    voice.push(Buffer.alloc(1280, 19));
    expect(runner.state.listening).toBe(true);
    expect(provider.sent).toHaveLength(sent);
    await vi.advanceTimersByTimeAsync(3);
    provider.disconnect(4400);
    expect(open).toHaveBeenCalledTimes(2);
    replacement.packet("session.created", { session: { id: "fresh", model } });
    replacement.packet("session.updated", { session: { ...replacement.sent[0].session as object, id: "fresh", model } });
    await vi.advanceTimersByTimeAsync(600);
    expect(runner.state.listening).toBe(true);
    expect(silence).not.toHaveBeenCalled();
    expect(replacement.sent.map(p => p.type)).toEqual(["session.update", "input_audio_buffer.append", "input_image_buffer.append"]);
    voice.push(Buffer.alloc(1280, 23));
    expect(replacement.sent.filter(p => p.type === "input_audio_buffer.append").map(p => p.audio))
      .toEqual([Buffer.alloc(1280, 19).toString("base64"), Buffer.alloc(1280, 23).toString("base64")]);
    expect(log).toHaveBeenCalledWith("voice.qwen.waiting_for_close",
      expect.objectContaining({ state: "closing" }), expect.any(String));
    expect(runner.submit).not.toHaveBeenCalled();
    expect(runner.voiceReply).toHaveBeenCalledExactlyOnceWith("I am listening.");
  });

  it.each(["timeout", "local", "other"])("resumes on a transport interruption but honours explicit shutdown (%s)", async ending => {
    const { provider, runner, open, silence, voice } = await start("server_vad", new Provider());
    provider.readyState = 2;
    voice.push(Buffer.alloc(1280, 7));
    await vi.advanceTimersByTimeAsync(40);
    voice.push(Buffer.alloc(1280, 8));
    expect(runner.state.listening).toBe(true);
    if (ending === "local") voice.dispose();
    if (ending === "other") provider.disconnect(1006);
    await vi.advanceTimersByTimeAsync(1500);
    provider.disconnect(4400);
    expect(open).toHaveBeenCalledTimes(ending === "local" ? 1 : 2);
    if (ending !== "local") {
      expect(silence).not.toHaveBeenCalled();
      expect(runner.state.listening).toBe(true);
    }
    expect(runner.submit).not.toHaveBeenCalled();
  });

  it("accepts the first microphone packets before a slow cold handshake, without reordering", async () => {
    const { provider, runner, voice } = prepare(undefined, async () => undefined, async () => ({ mode: "request" }));
    const opening = voice.start("main");
    const before = [17, 22, 5].map(v => Buffer.alloc(1280, v));
    voice.push(before[0]);
    await opening;
    voice.push(before[1]);
    await vi.advanceTimersByTimeAsync(2100);
    voice.push(before[2]);
    expect(runner.state.listening).toBe(true);
    expect(provider.sent).toHaveLength(0);
    ready(provider);
    await vi.advanceTimersByTimeAsync(0);
    expect(provider.sent[0]).toMatchObject({ session: { turn_detection: { type: "server_vad", silence_duration_ms: 620 } } });
    expect(provider.sent.slice(1).map(p => p.audio)).toEqual(before.map(packet => packet.toString("base64")));
  });

  it("retains continuous audio on a slow first routing connection before its deadline", async () => {
    const { provider, runner, voice } = prepare(undefined, async () => undefined, async () => ({ mode: "request" }));
    await voice.start("main");
    const packets = Array.from({ length: 247 }, (_, i) => Buffer.alloc(1280, i));
    for (const packet of packets) {
      voice.push(packet);
      vi.advanceTimersByTime(40);
    }
    expect(provider.sent).toHaveLength(0);
    ready(provider);
    await vi.advanceTimersByTimeAsync(0);
    const sent = provider.sent.slice(1).map(p => Buffer.from(p.audio as string, "base64"));
    expect(sent).toHaveLength(packets.length);
    expect(Buffer.concat(sent).equals(Buffer.concat(packets))).toBe(true);
    expect(runner.voiceTransport).not.toHaveBeenCalledWith(false, true);
  });

  it("keeps listening across a stalled first handshake and never dispatches a partial startup queue", async () => {
    const next = new Provider();
    const { runner, open, voice, silence } = prepare(next, async () => undefined, async () => ({ mode: "request" }));
    await voice.start("main");
    for (let i = 0; i < 301; i++) {
      voice.push(Buffer.alloc(1280, 15));
      await vi.advanceTimersByTimeAsync(40);
    }
    expect(open).toHaveBeenCalledTimes(2);
    ready(next);
    await vi.advanceTimersByTimeAsync(0);
    expect(next.sent).toHaveLength(1);
    expect(runner.state.listening).toBe(true);
    expect(silence).not.toHaveBeenCalled();
    for (let i = 0; i < 14; i++) voice.push(Buffer.alloc(1280));
    expect(runner.voiceTransport).toHaveBeenLastCalledWith(false, true);
    voice.push(Buffer.alloc(1280, 6));
    expect(next.sent.slice(1).map(p => p.audio)).toEqual([Buffer.alloc(1280, 6).toString("base64")]);
    expect(runner.submit).not.toHaveBeenCalled();
  });

  it("recovers after a failed reconnect, expires a long gap as a unit and stops on mute", async () => {
    const { provider, runner, open, silence, voice } = await start();
    open.mockImplementationOnce(() => { throw new ModelError("connection"); });
    const replacement = new Provider();
    open.mockReturnValueOnce(replacement as unknown as WebSocket);
    provider.disconnect(1006);
    for (let i = 0; i < 151; i++) voice.push(Buffer.alloc(1280, 9));
    await vi.advanceTimersByTimeAsync(250);
    expect(open).toHaveBeenCalledTimes(3);
    ready(replacement);
    await vi.advanceTimersByTimeAsync(0);
    expect(replacement.sent.map(packet => packet.type)).toEqual(["session.update"]);
    expect(silence).not.toHaveBeenCalled();
    expect(runner.voiceTransport).toHaveBeenLastCalledWith(true, true);
    for (let i = 0; i < 14; i++) voice.push(Buffer.alloc(1280));
    expect(runner.voiceTransport).toHaveBeenLastCalledWith(false, true);
    voice.push(Buffer.alloc(1280, 17));
    expect(replacement.sent.filter(packet => packet.type === "input_audio_buffer.append").map(packet => packet.audio))
      .toEqual([Buffer.alloc(1280, 17).toString("base64")]);
    replacement.disconnect(1006);
    voice.dispose();
    await vi.advanceTimersByTimeAsync(90000);
    expect(open).toHaveBeenCalledTimes(3);
  });

  it("waits out a clipped phrase but allows a new one above a persistent background hum", async () => {
    const replacement = new Provider();
    const { provider, voice, runner } = await start("server_vad", replacement);
    const hum = Buffer.alloc(1280);
    for (let n = 0; n < 640; n++) hum.writeInt16LE(Math.round(800 * Math.sin(n / 20)), 2 * n);
    for (let i = 0; i < 40; i++) voice.push(hum);
    provider.packet("input_audio_buffer.speech_started", { item_id: "old" });
    for (let i = 0; i < 30; i++) voice.push(Buffer.alloc(1280, 7));
    provider.disconnect(1006);
    ready(replacement);
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 50; i++) voice.push(Buffer.alloc(1280, 9));
    for (let i = 0; i < 13; i++) voice.push(hum);
    expect(replacement.sent).toHaveLength(1);
    expect(runner.voiceTransport).toHaveBeenLastCalledWith(true, true);
    voice.push(hum);
    expect(runner.voiceTransport).toHaveBeenLastCalledWith(false, true);
    const fresh = Buffer.alloc(1280, 14);
    voice.push(fresh);
    expect(replacement.sent.filter(packet => packet.type === "input_audio_buffer.append").map(packet => packet.audio))
      .toEqual([fresh.toString("base64")]);
    expect(runner.submit).not.toHaveBeenCalled();
  });

  it("never submits the tail of live speech on a replacement", async () => {
    const replacement = new Provider();
    const { provider, voice, runner } = await start("server_vad", replacement);
    provider.packet("input_audio_buffer.speech_started", { item_id: "old" });
    provider.disconnect(1006);
    voice.push(Buffer.alloc(1280, 11));
    ready(replacement);
    await vi.advanceTimersByTimeAsync(0);
    voice.push(Buffer.alloc(1280, 11));
    expect(replacement.sent).toHaveLength(1);
    expect(runner.voiceTransport).toHaveBeenLastCalledWith(true, true);
    expect(runner.submit).not.toHaveBeenCalled();
  });

  it.each(["authorization", "limit", "format"] as const)("honours terminal %s on a new handshake", async reason => {
    const { provider, runner, open, silence } = await start();
    open.mockImplementationOnce(() => { throw new ModelError(reason); });
    provider.disconnect(1006);
    await vi.advanceTimersByTimeAsync(30000);
    expect(open).toHaveBeenCalledTimes(2);
    expect(silence).toHaveBeenCalledOnce();
    expect(runner.state.listening).toBe(false);
  });

  it.each(["delegate", "newer", "mute", "already", "incomplete"] as const)(
    "hands off only the unhandled, final ASR when a connection drops (%s)", async outcome => {
      const replacement = new Provider();
      let proceed!: () => void;
      const interpret = vi.fn(async () => {
        await new Promise<void>(resolve => { proceed = resolve; });
        return { mode: "request" as const };
      });
      const { provider, voice, runner, release, evidence } = await start("server_vad", replacement, async () => undefined, interpret);
      provider.packet("input_audio_buffer.speech_started", { item_id: "original" });
      provider.packet("input_audio_buffer.speech_stopped", { item_id: "original" });
      if (outcome !== "incomplete") provider.packet("conversation.item.input_audio_transcription.completed",
        { item_id: "original", transcript: "Inspect the display" });
      provider.created("unfinished");
      if (outcome === "already") provider.done("unfinished", "One delivered request");
      provider.disconnect(4400);
      await vi.advanceTimersByTimeAsync(0);
      ready(replacement);
      await vi.advanceTimersByTimeAsync(0);
      if (outcome === "newer") replacement.packet("input_audio_buffer.speech_started", { item_id: "new" });
      if (outcome === "mute") voice.dispose();
      const transferred = outcome !== "incomplete" && outcome !== "already";
      expect(interpret).toHaveBeenCalledTimes(transferred ? 1 : 0);
      if (transferred) proceed();
      await vi.advanceTimersByTimeAsync(10);
      expect(runner.submit.mock.calls.map(call => call[0])).toEqual(outcome === "delegate" ? ["Inspect the display"] :
        outcome === "already" ? ["One delivered request"] : []);
      if (outcome === "delegate") {
        expect(release).toHaveBeenCalledExactlyOnceWith(false);
        expect(evidence.mock.calls.at(-1)?.[0]).toMatchObject({ outcome: "delegate", transcript: "Inspect the display" });
        expect(runner.submit.mock.calls[0][4]?.aborted).toBe(false);
      }
      expect(replacement.sent.some(v => v.type === "conversation.item.create")).toBe(false);
    });

  it.each([false, true])("recovers a stalled provider generation without duplicating work (delegated=%s)", async delegated => {
    const replacement = new Provider();
    const interpret = vi.fn(async () => ({ mode: "request" as const }));
    const { provider, runner, open, release, silence } =
      await start("server_vad", replacement, async () => undefined, interpret);
    const item_id = "heard";
    provider.packet("input_audio_buffer.speech_started", { item_id });
    provider.packet("input_audio_buffer.speech_stopped", { item_id });
    provider.packet("conversation.item.input_audio_transcription.completed", { item_id, transcript: "My words" });
    provider.created("undelivered");
    if (delegated) provider.done("undelivered", "Already delegated");
    await vi.advanceTimersByTimeAsync(11500);
    // Only progress on this response extends its transport clock.
    provider.packet("response.function_call_arguments.delta", { response_id: "undelivered", delta: "x" });
    await vi.advanceTimersByTimeAsync(11500);
    expect(open).toHaveBeenCalledOnce();
    provider.packet("response.function_call_arguments.delta", { response_id: "unrelated", delta: "x" });
    await vi.advanceTimersByTimeAsync(550);
    expect(open).toHaveBeenCalledTimes(2);
    ready(replacement);
    await vi.advanceTimersByTimeAsync(10);
    provider.done("undelivered", "Late retry");
    expect(runner.submit.mock.calls.map(call => call[0])).toEqual([delegated ? "Already delegated" : "My words"]);
    expect(interpret).toHaveBeenCalledTimes(delegated ? 0 : 1);
    expect(runner.submit.mock.calls[0][4]?.aborted).toBe(false);
    expect(release).toHaveBeenCalledExactlyOnceWith(false);
    expect(silence).not.toHaveBeenCalled();
    expect(replacement.sent).toHaveLength(1);
  });

  it.each(["relay", "idle session"] as const)(
    "rotates the %s for a simulated day without accumulating microphone owners, timers or abort handlers",
    async source => {
      const { provider, runner, open, voice, silence, lease } = await start("server_vad", undefined,
        async () => undefined, async () => ({ mode: "request" }));
      const minutes = source === "relay" ? 30 : 5;
      const rotations = 24 * 60 / minutes;
      const owner = lease();
      await vi.advanceTimersByTimeAsync(0);
      const handlers = () => getEventListeners(owner, "abort").length;
      const initial = { handlers: handlers(), timers: vi.getTimerCount() };
      let current = provider;
      for (let i = 0; i < rotations; i++) {
        await vi.advanceTimersByTimeAsync(minutes * 60_000);
        const next = new Provider();
        open.mockReturnValueOnce(next as unknown as WebSocket);
        if (source === "idle session") {
          // The provider reports an idle expiry before closing with 1007.
          // A second notification must not retire the replacement socket.
          current.packet("error", { error: { type: "invalid_request_error", code: "idle", message: "private" } });
          current.disconnect(1007);
        } else current.disconnect(i % 2 ? 1006 : 1000);
        voice.push(Buffer.alloc(1280, (i % 255) + 1));
        await vi.advanceTimersByTimeAsync(0);
        ready(next);
        await vi.advanceTimersByTimeAsync(0);
        expect(next.sent.map(m => m.type)).toEqual(["session.update", "input_audio_buffer.append"]);
        expect(next.sent[1].audio).toEqual(Buffer.alloc(1280, (i % 255) + 1).toString("base64"));
        expect(runner.state.listening).toBe(true);
        expect(lease()).toBe(owner);
        expect(owner.aborted).toBe(false);
        expect({ handlers: handlers(), timers: vi.getTimerCount() }).toEqual(initial);
        current = next;
      }
      current.packet("input_audio_buffer.speech_started", { item_id: "last" });
      current.packet("input_audio_buffer.speech_stopped", { item_id: "last" });
      current.created("last");
      current.done("last", "Still there");
      current.packet("response.done", { response: { id: "last", status: "completed" } });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(open).toHaveBeenCalledTimes(rotations + 1);
      expect(silence).not.toHaveBeenCalled();
      expect(runner.submit).toHaveBeenCalledOnce();
      expect(runner.submit.mock.calls[0][0]).toBe("Still there");
    },
  );

  it("publishes changed stability even when the combined ASR text stays identical", async () => {
    const { provider, runner } = await start("server_vad", undefined, async () => undefined,
      async () => ({ mode: "request" }));
    provider.packet("input_audio_buffer.speech_started", { item_id: "one" });
    const words = "Move to the line";
    for (const n of [0, 5, 5, words.length, words.length, 5]) {
      provider.packet("conversation.item.input_audio_transcription.delta", {
        item_id: "one", text: words.slice(0, n), stash: words.slice(n),
      });
    }
    const drafts = runner.voiceDraft.mock.calls.map(([value]) => value);
    expect(drafts.map(d => [d.text, d.stable])).toEqual([
      [words, 0], [words, 5], [words, words.length], [words, 5],
    ]);
    expect(drafts.every(d => d.item === drafts[0].item && d.signal === drafts[0].signal)).toBe(true);
    expect(runner.submit).not.toHaveBeenCalled();
    provider.packet("input_audio_buffer.speech_stopped", { item_id: "one" });
    expect(drafts[0].signal.aborted).toBe(true);
  });

  it("keeps rewritable ASR local to a single live VAD item and seals it on the speech edge", async () => {
    const { provider, runner, evidence } = await start("server_vad", undefined, async () => undefined,
      async () => ({ mode: "request" }));
    const draft = (item_id: string, text: string, stash: string, suffix = "delta") =>
      provider.packet("conversation.item.input_audio_transcription." + suffix, { item_id, text, stash });
    draft("one", "", "Unbound");
    provider.packet("input_audio_buffer.speech_started", { item_id: "one" });
    draft("one", "", "Move to the");
    draft("other", "Click", "now");
    draft("one", "", "Move to the");
    draft("one", "Move ", "to the line", "text");
    draft("one", "Move ", "to the square");
    provider.packet("conversation.item.input_audio_transcription.delta", { item_id: "one", text: "Bad", stash: {} });
    expect(runner.voiceDraft.mock.calls.map(([d]) => [d.text, d.stable])).toEqual([
      ["Move to the", 0], ["Move to the line", 5], ["Move to the square", 5],
    ]);
    const first = runner.voiceDraft.mock.calls[0][0];
    expect(first.signal.aborted).toBe(false);
    expect(first.item.transcript).toBeUndefined();
    expect(evidence.mock.calls.flat().some(v => v.transcript)).toBe(false);
    expect(runner.submit).not.toHaveBeenCalled();
    provider.packet("input_audio_buffer.speech_stopped", { item_id: "one" });
    expect(first.signal.aborted).toBe(true);
    draft("one", "", "Too late");
    provider.packet("input_audio_buffer.speech_started", { item_id: "two" });
    draft("one", "", "Cross turn");
    draft("two", "", "Fresh");
    const second = runner.voiceDraft.mock.calls[3][0];
    expect(second.text).toBe("Fresh");
    expect(second.signal).not.toBe(first.signal);
    provider.packet("conversation.item.input_audio_transcription.completed", { item_id: "one", transcript: "Move." });
    expect(second.signal.aborted).toBe(false);
    const amended = runner.voiceDraft.mock.calls.at(-1)![0];
    expect(amended.item).toBe(second.item);
    expect(amended.signal).toBe(second.signal);
    expect(amended.text).toBe("Fresh");
    expect(amended.previous?.[0]).toBe(first.item);
    expect(amended.preceding).toEqual([{ utterance: 1, transcript: "Move." }]);
    provider.disconnect(4400);
    expect(second.signal.aborted).toBe(true);
  });

  it.each(["ignore", "stop", "pause", "status", "hangup"])(
    "withdraws provisional input when %s arguments arrive without issuing an unconfirmed control", async mode => {
      const { provider, runner, evidence } = await start("server_vad", undefined, async () => undefined,
        async () => ({ mode: "request" }));
      provider.packet("input_audio_buffer.speech_started", { item_id: "one" });
      const item = evidence.mock.calls.at(-1)?.[0];
      expect(item.withdrawn).toBeUndefined();
      provider.created("control");
      provider.packet("response.function_call_arguments.done", { response_id: "control", item_id: "item-control",
        name: "delegate", call_id: "call-control", arguments: JSON.stringify({ question: "Wait", mode }) });
      expect(item.withdrawn).toBe(true);
      expect(item.outcome).toBeUndefined();
      expect(runner.voiceControl).not.toHaveBeenCalled();
      expect(runner.voiceStatus).not.toHaveBeenCalled();
      expect(runner.submit).not.toHaveBeenCalled();
      provider.packet("response.done", { response: { id: "control", status: "completed" } });
      expect(item.outcome).toBe(mode);
      expect(runner.voiceControl).toHaveBeenCalledTimes(["ignore", "status"].includes(mode) ? 0 : 1);
    });

  it("acknowledges a handoff on that response, before later status queries and long desktop work", async () => {
    const sample = vi.fn(async () => undefined);
    const { provider, runner, voice } = await start("server_vad", undefined, sample,
      async () => ({ mode: "request" }));
    let finish!: () => void;
    runner.submit.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    provider.packet("input_audio_buffer.speech_started", { item_id: "one" });
    provider.created("a");
    provider.done("a", "Open the project");
    const outputs = () => provider.sent.filter(packet => packet.type === "conversation.item.create");
    expect(outputs()).toHaveLength(0);
    provider.packet("response.done", { response: { id: "a", status: "completed" } });
    expect(outputs()).toMatchObject([{ item: { call_id: "call-a", output: expect.stringContaining("pending") } }]);
    for (const id of ["b", "c"]) {
      provider.packet("input_audio_buffer.speech_started", { item_id: id });
      provider.created(id);
      provider.packet("response.function_call_arguments.done", { response_id: id, item_id: "item-" + id,
        name: "delegate", call_id: "call-" + id, arguments: JSON.stringify({ question: "Progress?", mode: "status" }) });
      provider.packet("response.done", { response: { id, status: "completed" } });
    }
    expect(runner.voiceStatus).toHaveBeenCalledTimes(2);
    finish();
    await vi.advanceTimersByTimeAsync(87000);
    voice.push(Buffer.alloc(1280, 11));
    expect(outputs()).toHaveLength(3);
    expect(runner.submit).toHaveBeenCalledOnce();
    expect(sample).not.toHaveBeenCalled();
    expect(provider.sent.some(packet => packet.type === "input_image_buffer.append")).toBe(false);
  });
});
