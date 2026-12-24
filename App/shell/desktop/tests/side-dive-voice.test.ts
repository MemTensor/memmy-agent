import { EventEmitter } from "node:events";
import type { EmployeeWorkstationConfig } from "../src/main/model-platform/profile.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudMicrophone } from "../src/main/side-dive/cloud-microphone.js";
import { LiveVoice } from "../src/main/side-dive/voice.js";
import type { DuplexAudioInput } from "../src/main/side-dive/live-input.js";
import { DesktopSpeechService, type SpeechClientEvent } from "../src/main/speech-session.js";

class MemorySocket extends EventEmitter {
  sent: (string | Buffer)[] = [];
  send(frame: string | Buffer) {
    this.sent.push(frame);
  }
  close() {
    this.emit("close");
  }
  message(type: SpeechClientEvent["type"] | "started", text?: string) {
    this.emit("message", JSON.stringify({ type, text }), false);
  }
  audio() {
    return this.sent.filter(Buffer.isBuffer);
  }
}

function service() {
  const sockets: MemorySocket[] = [];
  const speech = new DesktopSpeechService({
    getTicket: () => "local-fixture",
    refreshTicket: async () => false,
    sockets: {
      connect() {
        const socket = new MemorySocket();
        sockets.push(socket);
        return socket;
      },
    },
  });
  speech.setIdentity("fixture");
  speech.updateConfig({
    configVersion: 9,
    workstationMode: "MODE_2",
    runtimeEngine: "openclaw",
    modelProxy: { baseUrl: "https://example.invalid/model-proxy", chatPathTemplate: "/v1/a/{agentId}/" },
    agents: [{ id: "agt", name: "助手" }],
    systemModels: { asr_model_id: { id: "mdl", name: "asr", speechMode: "live", formats: ["pcm", "wav"] } },
  } as EmployeeWorkstationConfig);
  async function connected() {
    await vi.advanceTimersByTimeAsync(0);
    const socket = sockets.at(-1)!;
    socket.emit("open");
    socket.message("started");
    await vi.advanceTimersByTimeAsync(0);
    return socket;
  }
  return { speech, sockets, connected };
}

function fixture(openInput?: ConstructorParameters<typeof LiveVoice>[3],
                 openDuplex?: ConstructorParameters<typeof LiveVoice>[5], cloudMic?: CloudMicrophone) {
  const transport = service();
  const session = {
    prime: vi.fn(),
    listening: vi.fn(),
    voiceTransport: vi.fn(),
    voiceBegan: vi.fn(),
    partial: vi.fn(),
    stop: vi.fn(),
    submit: vi.fn(async (_text: string, _fromVoice?: boolean) => {}),
  };
  const silence = vi.fn();
  const voice = new LiveVoice(transport.speech, session, silence, openInput, undefined, openDuplex, undefined, cloudMic);
  async function start() {
    const pending = voice.start("agt");
    const socket = await transport.connected();
    await pending;
    return socket;
  }
  return { ...transport, voice, session, silence, start };
}

function quietAfterSpeech(voice: LiveVoice, socket: MemorySocket) {
  const packet = new Uint8Array(1280).fill(10);
  voice.push(packet);
  voice.push(packet);
  socket.message("partial", "click Start");
  for (let index = 0; index < 14; index++) voice.push(new Uint8Array(1280));
  expect(socket.sent.at(-1)).toBe(JSON.stringify({ type: "stop" }));
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("cloud microphone handoff", () => {
  it.each(["live", "startup", "boundary"])("holds a possible correction until an empty final (%s)", async mode => {
    const { voice, session, start, connected } = fixture(undefined, undefined, new CloudMicrophone(() => "standard"));
    const release = vi.fn();
    let held = false;
    Object.assign(session, { canDeferVoiceInterruption: true, holdVoiceInput() {
      if (held) return;
      held = true;
      return (retire: boolean) => { held = false; release(retire); };
    } });
    const socket = await start();
    try {
      if (mode !== "live") voice.bufferedSpeech();
      voice.push(Buffer.alloc(1280, 10), mode === "boundary");
      expect(held).toBe(true);
      voice.push(Buffer.alloc(1280, 10));
      for (let i = 0; i < 14; i++) voice.push(Buffer.alloc(1280), mode === "startup" && i === 0);
      expect(socket.sent.at(-1)).toBe(JSON.stringify({ type: "stop" }));
      expect(release).not.toHaveBeenCalled();
      socket.message("finished");
      await connected();
      expect(release.mock.calls).toEqual([[false]]);
      expect(session.voiceBegan).not.toHaveBeenCalled();
      expect(session.submit).not.toHaveBeenCalled();
    } finally { voice.dispose(); }
  });
});

describe("stateless voice reads", () => {
  const makeInput = () => ({ transcriptOnly: true as const, push: vi.fn(), resume: vi.fn(), discard: vi.fn(),
    seal: vi.fn(() => "transcript:final"), prepareTranscript: vi.fn() });
  const voiced = Buffer.alloc(1280, 12), silence = Buffer.alloc(1280);

  async function listeningTask() {
    const t = fixture();
    const release = vi.fn();
    let held = false;
    Object.assign(t.session, { canDeferVoiceInterruption: true, holdVoiceInput() {
      if (held) return;
      held = true;
      return (retire: boolean) => { held = false; release(retire); };
    } });
    const socket = await t.start();
    return { ...t, socket, release };
  }

  async function heldTask() {
    const t = await listeningTask();
    t.voice.push(voiced);
    t.voice.push(voiced);
    const quiet = () => { for (let i = 0; i < 14; i++) t.voice.push(silence); };
    expect(t.session.voiceBegan).not.toHaveBeenCalled();
    return { ...t, quiet };
  }

  it("holds an isolated early draft on each fresh recognizer, including directly after a real final", async () => {
    const { voice, socket, session, connected, release } = await listeningTask();
    try {
      voice.push(voiced);
      voice.push(voiced);
      socket.message("final", "initial request");
      await vi.advanceTimersByTimeAsync(160);
      expect(session.submit.mock.calls).toEqual([["initial request", true]]);
      session.voiceBegan.mockClear();
      session.partial.mockClear();
      release.mockClear();
      let current = socket;
      for (const [index, gap] of [5, 9, 3].entries()) {
        for (let k = 0; k < gap; k++) voice.push(silence);
        current.message("partial", "tentative");
        current.message("partial", "tentative");
        for (let k = 0; k < 27; k++) voice.push(silence);
        expect(current.sent.at(-1)).toBeInstanceOf(Buffer);
        voice.push(silence);
        expect(current.sent.at(-1)).toBe(JSON.stringify({ type: "stop" }));
        if (index === 0) current.message("final", "");
        if (index === 1) current.message("partial", "");
        expect(release).not.toHaveBeenCalled();
        current.message("finished");
        current = await connected();
        expect(release.mock.calls).toEqual([[false]]);
        release.mockClear();
      }
      expect(session.voiceBegan).not.toHaveBeenCalled();
      expect(session.partial).not.toHaveBeenCalled();
      expect(session.voiceTransport).not.toHaveBeenCalled();
      expect(session.submit).toHaveBeenCalledOnce();
    } finally { voice.dispose(); }
  });

  it("never borrows a previous terminal frame after a new draft loses its connection", async () => {
    const { voice, socket, session, connected, release } = await listeningTask();
    try {
      socket.message("partial", "tentative");
      for (let i = 0; i < 28; i++) voice.push(silence);
      socket.message("finished");
      const next = await connected();
      next.message("partial", "another");
      for (let i = 0; i < 28; i++) voice.push(silence);
      next.close();
      await connected();
      expect(release.mock.calls).toEqual([[false], [true]]);
      expect(session.partial).toHaveBeenLastCalledWith("", "unclear");
      expect(session.submit).not.toHaveBeenCalled();
    } finally { voice.dispose(); }
  });

  it("cannot use a prior final to carry a new unconfirmed onset across an unexpected end", async () => {
    const { voice, socket, session, connected, release } = await listeningTask();
    try {
      socket.message("final", "first request");
      await vi.advanceTimersByTimeAsync(160);
      voice.push(voiced);
      voice.push(voiced);
      socket.message("finished");
      await connected();
      expect(release.mock.calls).toEqual([[true]]);
      expect(session.partial).toHaveBeenLastCalledWith("", "unclear");
      expect(session.submit.mock.calls).toEqual([["first request", true]]);
    } finally { voice.dispose(); }
  });

  it("does not forget earlier speech when local activity expires before the provider's first words", async () => {
    const { voice, socket, session, connected, release } = await listeningTask();
    try {
      Object.assign(session, { canDeferVoiceInterruption: false });
      voice.push(voiced);
      voice.push(voiced);
      for (let i = 0; i < 60; i++) voice.push(silence);
      Object.assign(session, { canDeferVoiceInterruption: true });
      release.mockClear();
      socket.message("partial", "possible change");
      for (let i = 0; i < 28; i++) voice.push(silence);
      socket.message("finished");
      await connected();
      expect(session.partial).toHaveBeenLastCalledWith("", "unclear");
      expect(release).not.toHaveBeenCalledWith(false);
      expect(session.submit).not.toHaveBeenCalled();
    } finally { voice.dispose(); }
  });

  it.each(["final", "revision", "speech", "disconnect"] as const)(
    "does not settle a fresh-stream draft as empty after %s", async kind => {
      const { voice, socket, session, connected, release } = await listeningTask();
      try {
        for (let i = 0; i < 5; i++) voice.push(silence);
        socket.message("partial", "wait");
        expect(session.voiceBegan).not.toHaveBeenCalled();
        if (kind === "revision") socket.message("partial", "wait for me");
        if (kind === "speech") { voice.push(voiced); voice.push(voiced); }
        for (let i = 0; i < 28; i++) voice.push(silence);
        expect(socket.sent.at(-1)).toBe(JSON.stringify({ type: "stop" }));
        if (kind === "final") socket.message("final", "wait for the next message");
        if (kind === "disconnect") socket.close();
        else socket.message("finished");
        await connected();
        await vi.advanceTimersByTimeAsync(160);
        if (kind === "final") {
          expect(session.voiceBegan).toHaveBeenCalledOnce();
          expect(session.submit.mock.calls).toEqual([["wait for the next message", true]]);
        } else {
          expect(session.partial).toHaveBeenLastCalledWith("", "unclear");
          expect(session.submit).not.toHaveBeenCalled();
          if (kind !== "revision") expect(release.mock.calls).toEqual([[true]]);
        }
      } finally { voice.dispose(); }
    });

  it("requests a provider endpoint for a multi-burst correction without submitting a partial", async () => {
    const { voice, socket, quiet, session, connected } = await heldTask();
    try {
      socket.message("partial", "replace the text");
      for (let i = 0; i < 5; i++) voice.push(silence);
      voice.push(voiced);
      voice.push(voiced);
      socket.message("partial", "replace the text with the shorter version");
      await vi.advanceTimersByTimeAsync(8000);
      expect(socket.sent.at(-1)).not.toBe(JSON.stringify({ type: "stop" }));
      quiet();
      quiet();
      expect(socket.sent.at(-1)).toBe(JSON.stringify({ type: "stop" }));
      expect(session.submit).not.toHaveBeenCalled();
      socket.message("final", "replace the text with the shorter version");
      socket.message("finished");
      await connected();
      await vi.advanceTimersByTimeAsync(160);
      expect(session.submit.mock.calls).toEqual([["replace the text with the shorter version", true]]);
    } finally { voice.dispose(); }
  });

  it("measures quiet after a soft-spoken hypothesis, never borrowing silence from before the words", async () => {
    const { session, start, voice, connected } = fixture();
    Object.assign(session, { canDeferVoiceInterruption: true });
    try {
      const socket = await start();
      for (let i = 0; i < 80; i++) voice.push(silence);
      socket.message("partial", "what did");
      for (let i = 0; i < 12; i++) voice.push(silence);
      socket.message("partial", "what did I ask");
      for (let i = 0; i < 12; i++) voice.push(silence);
      expect(socket.sent.at(-1)).not.toBe(JSON.stringify({ type: "stop" }));
      for (let i = 0; i < 16; i++) voice.push(silence);
      expect(socket.sent.at(-1)).toBe(JSON.stringify({ type: "stop" }));
      socket.message("finished");
      await connected();
      expect(session.partial).toHaveBeenLastCalledWith("", "unclear");
      expect(session.submit).not.toHaveBeenCalled();
    } finally { voice.dispose(); }
  });

  it.each(["disconnect", "timeout", "gap", "stop"] as const)(
    "never interprets an unconfirmed recognizer %s as silence", async failure => {
      const { voice, socket, release, quiet, session } = await heldTask();
      try {
        quiet();
        expect(socket.sent.at(-1)).toBe(JSON.stringify({ type: "stop" }));
        socket.message("final", "");
        expect(release).not.toHaveBeenCalled();
        if (failure === "disconnect") socket.close();
        if (failure === "timeout") await vi.advanceTimersByTimeAsync(10_001);
        if (failure === "gap") voice.captureInterrupted();
        if (failure === "stop") voice.cancelTurn();
        await vi.advanceTimersByTimeAsync(0);
        socket.message("finished");
        expect(release.mock.calls).toEqual([[true]]);
        expect(session.submit).not.toHaveBeenCalled();
      } finally { voice.dispose(); }
    });

  it.each([1, 2])("carries the barrier over %i new packet(s) during an empty endpoint", async count => {
    const { voice, socket, release, quiet, session, connected } = await heldTask();
    try {
      quiet();
      for (let i = 0; i < count; i++) voice.push(voiced);
      socket.message("finished");
      const next = await connected();
      expect(next.audio()).toHaveLength(count);
      expect(release).not.toHaveBeenCalled();
      if (count === 1) voice.push(voiced);
      expect(release).not.toHaveBeenCalled();
      next.message("final", "change the selection");
      expect(session.voiceBegan).toHaveBeenCalledOnce();
      expect(release.mock.calls).toEqual([[false]]);
      await vi.advanceTimersByTimeAsync(160);
      expect(session.submit.mock.calls).toEqual([["change the selection", true]]);
    } finally { voice.dispose(); }
  });

  it("holds the original request through successive empty recognition streams without replaying audio", async () => {
    const { voice, socket, release, quiet, session, connected } = await heldTask();
    try {
      quiet();
      voice.push(voiced);
      voice.push(voiced);
      socket.message("finished");
      const next = await connected();
      expect(next.audio()).toHaveLength(2);
      quiet();
      expect(release).not.toHaveBeenCalled();
      next.message("finished");
      await connected();
      expect(release.mock.calls).toEqual([[false]]);
      expect(session.voiceBegan).not.toHaveBeenCalled();
      expect(session.submit).not.toHaveBeenCalled();
    } finally { voice.dispose(); }
  });

  it.each(["extend", "oldFinal", "rewrite", "same", "punctuation", "early", "resume", "otherAdapter"] as const)(
    "requests a sequence endpoint only for a fresh extension in measured quiet (%s)", async scenario => {
      const input = { ...makeInput(), liveTranscript: vi.fn(), preparingSequence: scenario !== "otherAdapter" };
      const { voice, session, start } = fixture(() => input);
      try {
        const socket = await start();
        const before = "show the list", next = before + ", then choose one";
        voice.push(voiced);
        voice.push(voiced);
        socket.message("partial", before);
        for (let i = 0; i < 5; i++) voice.push(silence);
        voice.push(voiced);
        voice.push(voiced);
        if (scenario === "early") socket.message("partial", next);
        for (let i = 0; i < 5; i++) voice.push(silence);
        socket.message("partial", scenario === "same" ? before : scenario === "punctuation" ? before + "." :
          scenario === "rewrite" ? "wait instead" : next);
        if (scenario === "resume") {
          voice.push(voiced);
          voice.push(voiced);
          for (let i = 0; i < 5; i++) voice.push(silence);
        }
        for (let i = 5; i < 21; i++) voice.push(silence);
        expect(socket.sent.at(-1)).toBeInstanceOf(Buffer);
        voice.push(silence);
        expect(session.submit).not.toHaveBeenCalled();
        expect(input.seal).not.toHaveBeenCalled();
        if (scenario !== "extend" && scenario !== "oldFinal") {
          expect(socket.sent.at(-1)).toBeInstanceOf(Buffer);
          return;
        }
        expect(socket.sent.at(-1)).toBe(JSON.stringify({ type: "stop" }));
        socket.message("final", scenario === "extend" ? next + "." : before);
        socket.message("finished");
        await vi.advanceTimersByTimeAsync(170);
        if (scenario === "extend")
          expect(session.submit).toHaveBeenCalledExactlyOnceWith(next + ".", true, "transcript:final");
        else expect(session.submit).not.toHaveBeenCalled();
      } finally { voice.dispose(); }
    });

  it.each(["rise", "rewrite", "withdraw", "silence", "uncovered", "final", "typing", "stop", "gap"] as const)(
    "invalidates the live navigation callback on %s", async reason => {
      const liveTranscript = vi.fn((_text: string, _current: () => boolean) => {});
      const input = { ...makeInput(), liveTranscript };
      const { voice, start, session } = fixture(() => input);
      try {
        const socket = await start();
        voice.push(voiced);
        voice.push(voiced);
        socket.message("partial", "show the list");
        socket.message("partial", "show the list, then look for");
        const [line, current] = liveTranscript.mock.calls.at(-1)!;
        expect(line).toBe("show the list, then look for");
        expect(current()).toBe(true);
        if (reason === "rise") {
          voice.push(silence);
          voice.push(silence);
          voice.push(voiced);
          expect(current()).toBe(false);
          voice.push(voiced);
          expect(input.resume).toHaveBeenCalled();
        }
        if (reason === "rewrite") socket.message("partial", "leave it there");
        if (reason === "withdraw") socket.message("partial", "");
        if (reason === "silence") for (let i = 0; i < 8; i++) voice.push(silence);
        if (reason === "uncovered") for (let i = 0; i < 14; i++) voice.push(voiced);
        if (reason === "final") socket.message("final", line);
        if (reason === "typing") voice.draft("manual");
        if (reason === "stop") voice.cancelTurn();
        if (reason === "gap") voice.captureInterrupted();
        expect(current()).toBe(false);
        expect(session.submit).not.toHaveBeenCalled();
      } finally { voice.dispose(); }
    });

  it.each([true, false])("keeps a delivery through a rewrite and requires its original lease (seal %s)", async valid => {
    const input = { ...makeInput(), ownsDelivery: true, seal: vi.fn(() => valid ? "transcript:final" : undefined) };
    const { voice, session, start } = fixture(() => input);
    try {
      const socket = await start();
      voice.push(voiced);
      voice.push(voiced);
      socket.message("partial", "show the list, then look for");
      socket.message("partial", "");
      expect(input.discard).not.toHaveBeenCalled();
      socket.message("partial", "stop there");
      socket.message("final", "Stop there.");
      await vi.advanceTimersByTimeAsync(165);
      expect(input.seal).toHaveBeenCalledWith("Stop there.");
      if (valid) expect(session.submit).toHaveBeenCalledExactlyOnceWith("Stop there.", true, "transcript:final");
      else expect(session.submit).not.toHaveBeenCalled();
    } finally { voice.dispose(); }
  });

  it("requires actual quiet PCM, then waits for the unchanged final submission boundary", async () => {
    const input = makeInput();
    const { voice, session, start } = fixture(() => input);
    try {
      const socket = await start();
      voice.push(voiced);
      voice.push(voiced);
      socket.message("partial", "write");
      await vi.advanceTimersByTimeAsync(900);
      expect(input.prepareTranscript.mock.calls).toEqual([["write", "update"]]);
      for (let i = 0; i < 8; i++) voice.push(silence);
      socket.message("partial", "write the new text");
      expect(input.prepareTranscript).toHaveBeenLastCalledWith("write the new text", "quiet");
      expect(session.submit).not.toHaveBeenCalled();
      socket.message("final", "Write the new text.");
      expect(input.prepareTranscript).toHaveBeenLastCalledWith("Write the new text.", "final");
      await vi.advanceTimersByTimeAsync(159);
      expect(session.submit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(input.seal).toHaveBeenCalledExactlyOnceWith("Write the new text.");
      expect(session.submit).toHaveBeenCalledExactlyOnceWith("Write the new text.", true, "transcript:final");
    } finally { voice.dispose(); }
  });

  it.each([false, true])("preserves the exact capitalized final after an extended phrase (additional speech: %s)", async stale => {
    const input = makeInput();
    const { voice, session, start } = fixture(() => input);
    try {
      const socket = await start();
      voice.push(voiced);
      voice.push(voiced);
      socket.message("partial", "start");
      if (stale) {
        for (let i = 0; i < 4; i++) voice.push(voiced);
        socket.message("partial", "start.");
      }
      for (let i = 0; i < 6; i++) voice.push(silence);
      expect(input.prepareTranscript.mock.calls.some(([, phase]) => phase === "quiet")).toBe(false);
      expect(input.seal).not.toHaveBeenCalled();
      expect(session.submit).not.toHaveBeenCalled();
      voice.push(voiced);
      voice.push(voiced);
      expect(input.resume).toHaveBeenCalledTimes(1);
      socket.message("partial", "start tomorrow");
      for (let i = 0; i < 6; i++) voice.push(silence);
      expect(input.prepareTranscript).toHaveBeenLastCalledWith("start tomorrow", "update");
      expect(session.submit).not.toHaveBeenCalled();
      socket.message("final", "Start tomorrow.");
      await vi.advanceTimersByTimeAsync(200);
      expect(input.seal).toHaveBeenCalledExactlyOnceWith("Start tomorrow.");
    } finally { voice.dispose(); }
  });

  it("does not mistake a recapitalized prefix for the resumed words", async () => {
    const input = makeInput();
    const { voice, session, start } = fixture(() => input);
    try {
      const socket = await start();
      voice.push(voiced);
      voice.push(voiced);
      socket.message("partial", "start");
      for (let i = 0; i < 7; i++) voice.push(silence);
      voice.push(voiced);
      voice.push(voiced);
      socket.message("partial", "Start");
      socket.message("final", "Start.");
      await vi.advanceTimersByTimeAsync(900);
      expect(session.submit).not.toHaveBeenCalled();
      expect(input.seal).not.toHaveBeenCalled();
    } finally { voice.dispose(); }
  });

  it("retracts a prepared transcript if the speaker resumes and the recognizer withdraws it", async () => {
    const input = makeInput();
    const { voice, session, start } = fixture(() => input);
    try {
      const socket = await start();
      voice.push(voiced);
      voice.push(voiced);
      for (let i = 0; i < 9; i++) voice.push(silence);
      socket.message("partial", "go back");
      expect(input.prepareTranscript).toHaveBeenLastCalledWith("go back", "quiet");
      voice.push(voiced);
      voice.push(voiced);
      expect(input.resume).toHaveBeenCalledTimes(1);
      socket.message("partial", "");
      expect(input.discard).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1600);
      expect(input.seal).not.toHaveBeenCalled();
      expect(session.submit).not.toHaveBeenCalled();
    } finally { voice.dispose(); }
  });
});

describe("native duplex microphone input", () => {
  it("retains a new onset that expires an all-quiet startup buffer", async () => {
    let ready!: (input: DuplexAudioInput) => void;
    const input = { push: vi.fn(), discard: vi.fn() };
    const { voice, session } = fixture(undefined,
      () => new Promise<DuplexAudioInput>(resolve => { ready = resolve; }));
    try {
      const opening = voice.start("agt");
      voice.push(Buffer.alloc(1280));
      await vi.advanceTimersByTimeAsync(5100);
      const fresh = [Buffer.alloc(1280, 11), Buffer.alloc(1280, 12)];
      for (const packet of fresh) voice.push(packet);
      ready(input);
      await opening;
      expect(input.push.mock.calls.map(([p]) => p)).toEqual(fresh);
      expect(session.voiceTransport).not.toHaveBeenCalledWith(false, true);
    } finally { voice.dispose(); }
  });

  it("keeps an uninterrupted first utterance through a slow connection in capture order", async () => {
    let ready!: (input: DuplexAudioInput) => void;
    const input = { push: vi.fn(), discard: vi.fn() };
    const { voice, session } = fixture(undefined,
      () => new Promise<DuplexAudioInput>(resolve => { ready = resolve; }));
    try {
      const opening = voice.start("agt");
      const packets = Array.from({ length: 248 }, (_, i) => Buffer.alloc(1280, i));
      for (const pcm of packets) {
        voice.push(pcm);
        vi.advanceTimersByTime(40);
      }
      expect(input.push).not.toHaveBeenCalled();
      ready(input);
      await opening;
      expect(input.push).toHaveBeenCalledTimes(packets.length);
      expect(Buffer.concat(input.push.mock.calls.map(([p]) => p)).equals(Buffer.concat(packets))).toBe(true);
      expect(session.voiceTransport).not.toHaveBeenCalledWith(false, true);
    } finally { voice.dispose(); }
  });

  it.each([1, 2])("preserves idle voice and never splices audio cut after %i voiced packets", async packets => {
    const old = { push: vi.fn(), discard: vi.fn() };
    const current = { push: vi.fn(), discard: vi.fn() };
    const connect = vi.fn().mockResolvedValueOnce(old).mockResolvedValueOnce(current);
    const { voice, session, silence } = fixture(undefined, connect);
    try {
      await voice.start("agt");
      const speech = new Uint8Array(1280).fill(12), quiet = new Uint8Array(1280);
      voice.push(quiet);
      voice.captureInterrupted();
      expect(connect).toHaveBeenCalledOnce();
      expect(old.discard).not.toHaveBeenCalled();
      for (let i = 0; i < packets; i++) voice.push(speech);
      voice.captureInterrupted();
      await vi.advanceTimersByTimeAsync(0);
      expect(old.discard).toHaveBeenCalledOnce();
      expect(connect).toHaveBeenCalledTimes(2);
      voice.push(speech);
      expect(current.push).not.toHaveBeenCalled();
      for (let i = 0; i < 14; i++) voice.push(quiet);
      voice.push(speech);
      expect(current.push).toHaveBeenCalledExactlyOnceWith(Buffer.from(speech));
      expect(session.submit).not.toHaveBeenCalled();
      expect(silence).not.toHaveBeenCalled();
      voice.end();
      voice.captureInterrupted();
      expect(connect).toHaveBeenCalledTimes(2);
    } finally { voice.dispose(); }
  });
  it("streams speech and quiet packets in order without opening ASR or submitting a transcript", async () => {
    let ready!: (input: DuplexAudioInput) => void;
    const openDuplex = vi.fn(() => new Promise<DuplexAudioInput>(resolve => { ready = resolve; }));
    const input = { push: vi.fn(), discard: vi.fn() };
    const legacyInput = vi.fn();
    const { voice, session, sockets } = fixture(legacyInput, openDuplex);
    try {
      const opening = voice.start("agt");
      expect(session.listening).toHaveBeenCalledExactlyOnceWith(true);
      const packets = [new Uint8Array(1280).fill(12), new Uint8Array(1280), new Uint8Array(1280).fill(13)];
      voice.push(packets[0]);
      voice.push(packets[1]);
      expect(input.push).not.toHaveBeenCalled();
      ready(input);
      await opening;
      voice.push(packets[2]);
      expect(input.push.mock.calls.map(([packet]) => packet)).toEqual(packets.map(packet => Buffer.from(packet)));
      expect(sockets).toHaveLength(0);
      expect(legacyInput).not.toHaveBeenCalled();
      expect(session.submit).not.toHaveBeenCalled();
      expect(session.partial).not.toHaveBeenCalled();
    } finally { voice.dispose(); }
    expect(input.discard).toHaveBeenCalledTimes(1);
  });

  it("stays authorized after a slow duplex handshake without forwarding a cut-off sentence", async () => {
    let ready!: (input: DuplexAudioInput) => void;
    const openDuplex = vi.fn(() => new Promise<DuplexAudioInput>(resolve => { ready = resolve; }));
    const input = { push: vi.fn(), discard: vi.fn() };
    const { voice, session, silence } = fixture(undefined, openDuplex);
    try {
      const opening = voice.start("agt");
      const packet = Buffer.alloc(1280, 12);
      voice.push(packet);
      voice.push(packet);
      await vi.advanceTimersByTimeAsync(5100);
      ready(input);
      await opening;
      voice.push(packet);
      for (let i = 0; i < 14; i++) voice.push(Buffer.alloc(1280));
      expect(input.push).not.toHaveBeenCalled();
      expect(session.voiceTransport).toHaveBeenCalledWith(false, true);
      voice.push(packet);
      expect(input.push).toHaveBeenCalledExactlyOnceWith(packet);
      expect(session.listening.mock.calls).toEqual([[true]]);
      expect(silence).not.toHaveBeenCalled();
    } finally { voice.dispose(); }
  });

  it("retires a pending duplex stream on mute, including a provider that opens late", async () => {
    let ready!: (input: DuplexAudioInput) => void;
    const openDuplex = vi.fn((_signal: AbortSignal) => new Promise<DuplexAudioInput>(resolve => { ready = resolve; }));
    const input = { push: vi.fn(), discard: vi.fn() };
    const { voice, session, sockets } = fixture(undefined, openDuplex);
    try {
      const opening = voice.start("agt");
      voice.push(new Uint8Array(1280).fill(10));
      voice.end("microphone");
      expect(openDuplex.mock.calls[0][0].aborted).toBe(true);
      ready(input);
      await opening;
      expect(session.listening).toHaveBeenLastCalledWith(false, "microphone");
      expect(input.discard).toHaveBeenCalledTimes(1);
      expect(input.push).not.toHaveBeenCalled();
      expect(sockets).toHaveLength(0);
    } finally { voice.dispose(); }
  });

  it("retires input on typing and opens a fresh duplex stream after submission", async () => {
    const channels = [0, 1].map(() => ({ push: vi.fn(), discard: vi.fn() }));
    let opened = 0;
    const openDuplex = vi.fn(async (_signal: AbortSignal, _failed: () => void) => channels[opened++]);
    const { voice, session, sockets } = fixture(undefined, openDuplex);
    try {
      await voice.start("agt");
      voice.draft("typed request");
      voice.push(new Uint8Array(1280).fill(17));
      voice.typed("typed request");
      await vi.advanceTimersByTimeAsync(0);
      openDuplex.mock.calls[0][1]();
      voice.push(new Uint8Array(1280).fill(23));
      expect(channels[0].discard).toHaveBeenCalledTimes(1);
      expect(channels[0].push).not.toHaveBeenCalled();
      expect(channels[1].push).toHaveBeenCalledExactlyOnceWith(Buffer.alloc(1280, 23));
      expect(session.submit).toHaveBeenCalledExactlyOnceWith("typed request");
      expect(sockets).toHaveLength(0);
    } finally { voice.dispose(); }
  });

  it.each([false, true])("keeps a cancelled utterance out of the next stream, repeated stop %s", async repeat => {
    const streams: Array<{ push: ReturnType<typeof vi.fn>; discard: ReturnType<typeof vi.fn> }> = [];
    const { voice, session } = fixture(undefined, async () => {
      const input = { push: vi.fn(), discard: vi.fn() };
      streams.push(input);
      return input;
    });
    try {
      await voice.start("agt");
      const sound = Buffer.alloc(1280, 20), quiet = Buffer.alloc(1280);
      voice.push(sound);
      voice.push(sound);
      voice.cancelTurn();
      voice.push(sound);
      await vi.advanceTimersByTimeAsync(1200);
      voice.push(sound);
      for (let i = 0; i < 13; i++) voice.push(quiet);
      voice.push(sound);
      if (repeat) voice.cancelTurn();
      for (let i = 0; i < 14; i++) voice.push(quiet);
      await vi.advanceTimersByTimeAsync(0);
      expect(streams[0].discard).toHaveBeenCalledOnce();
      for (const input of streams.slice(1)) expect(input.push).not.toHaveBeenCalled();
      voice.push(Buffer.alloc(1280, 22));
      expect(streams.at(-1)!.push).toHaveBeenCalledExactlyOnceWith(Buffer.alloc(1280, 22));
      expect(session.listening.mock.calls.every(([on]) => on)).toBe(true);
    } finally { voice.dispose(); }
  });

  it("accepts the next utterance immediately when stopping an already quiet turn", async () => {
    const next = { push: vi.fn(), discard: vi.fn() };
    const previous = { push: vi.fn(), discard: vi.fn() };
    const { voice } = fixture(undefined, vi.fn().mockResolvedValueOnce(previous).mockResolvedValue(next));
    try {
      await voice.start("agt");
      for (let i = 0; i < 3; i++) voice.push(Buffer.alloc(1280, 20));
      for (let i = 0; i < 14; i++) voice.push(Buffer.alloc(1280));
      voice.cancelTurn();
      voice.push(Buffer.alloc(1280, 22));
      await vi.advanceTimersByTimeAsync(0);
      expect(next.push).toHaveBeenCalledExactlyOnceWith(Buffer.alloc(1280, 22));
    } finally { voice.dispose(); }
  });

  it("keeps the microphone listening when Stop replaces a cold duplex connection", async () => {
    const pending: ((input: DuplexAudioInput) => void)[] = [];
    const openDuplex = vi.fn((_signal: AbortSignal) =>
      new Promise<DuplexAudioInput>(resolve => { pending.push(resolve); }));
    const previous = { push: vi.fn(), discard: vi.fn() };
    const next = { push: vi.fn(), discard: vi.fn() };
    const { voice, session, silence } = fixture(undefined, openDuplex);
    try {
      const opening = voice.start("agt");
      voice.push(new Uint8Array(1280).fill(13));
      voice.cancelTurn();
      expect(openDuplex).toHaveBeenCalledTimes(2);
      expect(openDuplex.mock.calls[0][0].aborted).toBe(true);
      voice.push(new Uint8Array(1280).fill(23));
      pending[0](previous);
      pending[1](next);
      await opening;
      await vi.advanceTimersByTimeAsync(0);
      expect(previous.discard).toHaveBeenCalledTimes(1);
      expect(previous.push).not.toHaveBeenCalled();
      expect(next.push).toHaveBeenCalledExactlyOnceWith(Buffer.alloc(1280, 23));
      expect(silence).not.toHaveBeenCalled();
      expect(session.listening.mock.calls.every(([enabled]) => enabled)).toBe(true);
    } finally { voice.dispose(); }
  });
});

describe("connection-bound transport hangup", () => {
  it("silences only the original open microphone and retires its callbacks", async () => {
    const { voice, session, start, silence } = fixture();
    expect(voice.captureHangup()).toBeUndefined();
    const socket = await start();
    const end = voice.captureHangup()!;
    end();
    end();
    socket.message("final", "retired");
    await vi.advanceTimersByTimeAsync(300);
    expect(silence).toHaveBeenCalledTimes(1);
    expect(session.listening.mock.calls.map(([on]) => on)).toEqual([true, false]);
    expect(session.submit).not.toHaveBeenCalled();
    expect(voice.captureHangup()).toBeUndefined();
    voice.dispose();
  });
  it.each(["draft", "speech", "restart", "packet"])("preserves newer %s", async (kind) => {
    const { voice, start, silence } = fixture();
    const socket = await start();
    const end = voice.captureHangup()!;
    if (kind === "draft") voice.draft("new request");
    if (kind === "speech") socket.message("partial", "hold on");
    if (kind === "packet") voice.push(new Uint8Array(1280).fill(10));
    if (kind === "restart") {
      voice.end();
      await start();
    }
    end();
    expect(silence).toHaveBeenCalledTimes(kind === "restart" ? 1 : 0);
    expect(voice.captureHangup()).toBeTypeOf("function");
    voice.dispose();
  });
});

describe("spoken and typed steering on the employee speech service", () => {
  it("streams a confirmed onset before the transcript and only submits the final utterance", async () => {
    const input = { push: vi.fn(), seal: vi.fn(() => "utterance"), discard: vi.fn() };
    const open = vi.fn(() => input);
    const { voice, start, session } = fixture(open);
    const socket = await start();
    const pcm = new Uint8Array(1280).fill(10);
    voice.push(pcm);
    expect(open).not.toHaveBeenCalled();
    voice.push(pcm);
    expect(input.push).toHaveBeenCalledTimes(2);
    expect(session.submit).not.toHaveBeenCalled();
    socket.message("partial", "describe");
    socket.message("final", "describe this");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.submit).toHaveBeenCalledExactlyOnceWith("describe this", true, "utterance");
    voice.dispose();
  });
  it("drops the speech channel when the composer takes control", async () => {
    const input = { push: vi.fn(), seal: vi.fn(), discard: vi.fn() };
    const { voice, start, session } = fixture(() => input);
    await start();
    const pcm = new Uint8Array(1280).fill(10);
    voice.push(pcm);
    voice.push(pcm);
    voice.draft("new target");
    voice.push(pcm);
    expect(input.push).toHaveBeenCalledTimes(2);
    expect(input.discard).toHaveBeenCalledOnce();
    expect(session.submit).not.toHaveBeenCalled();
    voice.dispose();
  });
  it.each(["mute", "asr failure", "composer"])("retires an unclaimed sealed input on %s", async mode => {
    const input = { push: vi.fn(), seal: vi.fn(() => "pending"), discard: vi.fn() };
    const { voice, start, session } = fixture(() => input);
    let release!: () => void;
    session.submit.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const socket = await start();
    for (let i = 0; i < 2; i++) voice.push(new Uint8Array(1280).fill(10));
    socket.message("final", "describe this");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.submit).toHaveBeenCalledExactlyOnceWith("describe this", true, "pending");
    expect(input.discard).not.toHaveBeenCalled();
    if (mode === "mute") voice.end();
    if (mode === "composer") voice.draft("replacement");
    if (mode === "asr failure") socket.message("error");
    expect(input.discard).toHaveBeenCalledOnce();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(input.discard).toHaveBeenCalledOnce();
    voice.dispose();
  });
  it.each(["finished", "error", "close"] as const)(
    "does not start listening on started immediately followed by %s and disconnect",
    async (kind) => {
      const { voice, sockets, session, silence } = fixture();
      const pending = voice.start("agt");
      await vi.advanceTimersByTimeAsync(0);
      const socket = sockets[0]!;
      socket.emit("open");
      socket.message("started");
      if (kind !== "close") socket.message(kind);
      socket.close();
      await pending;
      expect(session.listening.mock.calls).toEqual([[false, "speech"]]);
      expect(silence).toHaveBeenCalledOnce();
      expect(session.submit).not.toHaveBeenCalled();
      voice.dispose();
    },
  );

  it("does not keep postponing a confirmed sentence for empty recognition updates", async () => {
    const { voice, start, session } = fixture();
    const socket = await start();
    socket.message("final", "explain the arrangement");
    for (let i = 0; i < 5; i++) {
      socket.message("partial", "  ");
      await vi.advanceTimersByTimeAsync(40);
    }
    expect(session.submit.mock.calls).toEqual([["explain the arrangement", true]]);
    voice.dispose();
  });

  it("replaces the stream on PCM queue overflow without replaying an old sentence", async () => {
    const { voice, session, start, sockets, connected } = fixture();
    const old = await start();
    quietAfterSpeech(voice, old);
    for (let index = 0; index < 125; index++) voice.push(new Uint8Array(1280));
    expect(session.listening.mock.calls).toEqual([[true]]);
    voice.push(new Uint8Array(1280));
    old.message("final", "click Start");
    old.message("finished");
    await vi.advanceTimersByTimeAsync(200);
    expect(sockets).toHaveLength(2);
    expect(session.listening.mock.calls).toEqual([[true]]);
    expect(session.submit).not.toHaveBeenCalled();
    const replacement = await connected();
    expect(replacement.audio()).toHaveLength(0);
    replacement.message("final", "next request");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.submit.mock.calls).toEqual([["next request", true]]);
    voice.dispose();
  });

  it("drops the previous sentence and ignores audio while the user edits a replacement", async () => {
    const { voice, session, start, connected, sockets, silence } = fixture();
    const old = await start();
    old.message("final", "click Start");
    voice.draft("point");
    voice.draft("point to Start");
    voice.push(new Uint8Array([1, 2]));
    old.message("partial", "stop");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.partial).toHaveBeenLastCalledWith("", "replaced");
    expect(session.submit).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);
    expect(old.audio()).toEqual([]);
    voice.typed("point to Start");
    voice.push(new Uint8Array([3, 4]));
    const current = await connected();
    old.message("final", "stop");
    old.close();
    expect(current.audio()).toEqual([Buffer.from([3, 4])]);
    current.message("final", "show me where to find it");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.submit.mock.calls).toEqual([["point to Start"], ["show me where to find it", true]]);
    expect(session.stop).not.toHaveBeenCalled();
    expect(silence).not.toHaveBeenCalled();
    expect(session.listening.mock.calls).toEqual([[true]]);
    voice.dispose();
  });

  it("retires an untranscribed request on direct submission and accepts the first new final", async () => {
    const { voice, session, start, connected } = fixture();
    const old = await start();
    voice.push(new Uint8Array([5, 6]));
    voice.typed("show the window");
    const current = await connected();
    old.message("final", "click Start");
    current.message("final", "show the menu");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.submit.mock.calls).toEqual([["show the window"], ["show the menu", true]]);
    voice.dispose();
  });

  it("can resume after a draft is erased, including during startup, without reviving the old stream", async () => {
    const { voice, session, connected, sockets } = fixture();
    const first = voice.start("agt");
    await vi.advanceTimersByTimeAsync(0);
    voice.draft("edit");
    await first;
    expect(session.listening).not.toHaveBeenCalled();
    voice.draft("");
    const current = await connected();
    expect(sockets).toHaveLength(2);
    sockets[0]!.message("started");
    sockets[0]!.message("final", "stale");
    current.message("final", "new");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.submit.mock.calls).toEqual([["new", true]]);
    expect(session.listening.mock.calls).toEqual([[true]]);
    voice.draft("edit");
    voice.end();
    voice.draft("");
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(2);
    voice.dispose();
  });

  it("keeps segment separators and a clean final through the provider endpoint", async () => {
    const { voice, session, start, connected } = fixture();
    const old = await start();
    old.message("final", "show ");
    old.message("partial", "other");
    old.message("final", "the toolbar");
    old.message("finished");
    old.close();
    const current = await connected();
    await vi.advanceTimersByTimeAsync(200);
    expect(session.submit.mock.calls).toEqual([["show the toolbar", true]]);
    current.message("final", "show the toolbar");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.submit.mock.calls).toEqual([
      ["show the toolbar", true],
      ["show the toolbar", true],
    ]);
    expect(session.listening.mock.calls).toEqual([[true]]);
    voice.dispose();
  });

  it("clears a withdrawn hypothesis and submits a long instruction as a single complete transcript", async () => {
    const { voice, session, start } = fixture();
    const current = await start();
    current.message("partial", "click Start");
    current.message("final", "");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.partial).toHaveBeenLastCalledWith("");
    current.message("partial", "a".repeat(4001));
    expect(session.partial).toHaveBeenLastCalledWith("a".repeat(4001));
    current.message("final", "a".repeat(4001));
    current.message("final", "b".repeat(4000));
    await vi.advanceTimersByTimeAsync(200);
    expect(session.submit).toHaveBeenCalledTimes(1);
    expect(session.submit.mock.calls[0][0]).toBe("a".repeat(4001) + "b".repeat(4000));
    expect(session.listening).not.toHaveBeenCalledWith(false, "speech");
    voice.dispose();
  });

  it("flushes the next PCM tail once and only after a quiet command has a real final", async () => {
    const { voice, session, start, connected } = fixture();
    const old = await start();
    quietAfterSpeech(voice, old);
    voice.push(new Uint8Array([1, 2]));
    old.message("final", "click Start");
    old.message("finished");
    const current = await connected();
    await vi.advanceTimersByTimeAsync(200);
    expect(current.audio()).toEqual([Buffer.from([1, 2])]);
    expect(session.submit.mock.calls).toEqual([["click Start", true]]);
    voice.dispose();
  });

  it("discards the pending quiet command and its PCM tail when the user takes over", async () => {
    const { voice, session, start, connected, sockets } = fixture();
    const old = await start();
    quietAfterSpeech(voice, old);
    voice.push(new Uint8Array([1, 2]));
    voice.draft("replace");
    old.message("final", "click Start");
    voice.typed("replace");
    const current = await connected();
    await vi.advanceTimersByTimeAsync(200);
    expect(sockets).toHaveLength(2);
    expect(current.audio()).toEqual([]);
    expect(session.submit.mock.calls).toEqual([["replace"]]);
    voice.dispose();
  });

  it("does not execute an unconfirmed command from the fallback aggregate", async () => {
    const { voice, session, start, sockets, connected, silence } = fixture();
    const old = await start();
    quietAfterSpeech(voice, old);
    old.close();
    await vi.advanceTimersByTimeAsync(200);
    expect(sockets).toHaveLength(2);
    const fresh = await connected();
    expect(session.listening.mock.calls).toEqual([[true]]);
    expect(silence).not.toHaveBeenCalled();
    expect(session.voiceTransport).toHaveBeenLastCalledWith(false, true);
    expect(session.submit).not.toHaveBeenCalled();
    expect(fresh.audio()).toHaveLength(0);
    fresh.message("final", "new command");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.submit.mock.calls).toEqual([["new command", true]]);
    voice.dispose();
  });

  it.each(["typed", "spoken", "split"])("passes %s stop to the model without interpreting the words", async kind => {
    const { voice, session, start } = fixture();
    const socket = await start();
    if (kind === "typed") voice.typed("stop");
    else if (kind === "spoken") {
      socket.message("partial", "stop");
      expect(session.stop).not.toHaveBeenCalled();
      socket.message("final", "stop");
    } else {
      socket.message("final", "st");
      socket.message("final", "op");
    }
    await vi.advanceTimersByTimeAsync(200);
    expect(session.stop).not.toHaveBeenCalled();
    expect(session.submit.mock.calls).toEqual(kind === "typed" ? [["stop"]] : [["stop", true]]);
    voice.dispose();
  });

  it("retires an explicit panel stop and listens on a fresh stream", async () => {
    const { voice, session, start, silence, sockets, connected } = fixture();
    const old = await start();
    voice.cancelTurn();
    session.stop();
    old.message("final", "click Start");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.stop).toHaveBeenCalledOnce();
    expect(session.submit).not.toHaveBeenCalled();
    expect(silence).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(2);
    const current = await connected();
    expect(current).not.toBe(old);
    old.message("final", "click the toolbar");
    current.message("final", "show the menu");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.submit.mock.calls).toEqual([["show the menu", true]]);
    expect(session.stop).toHaveBeenCalledOnce();
    expect(session.listening.mock.calls).toEqual([[true]]);
    voice.dispose();
    expect(silence).toHaveBeenCalledOnce();
  });

  it("reconnects an unexpected loss once, never revives a pending final and allows typing", async () => {
    const { voice, session, start, silence, sockets, connected } = fixture();
    const old = await start();
    old.message("final", "unfinished");
    old.close();
    old.close();
    await vi.advanceTimersByTimeAsync(200);
    expect(session.submit).not.toHaveBeenCalled();
    expect(session.listening.mock.calls).toEqual([[true]]);
    expect(silence).not.toHaveBeenCalled();
    expect(session.voiceTransport).toHaveBeenCalledWith(true, true);
    expect(sockets).toHaveLength(2);
    const abandoned = sockets[1];
    voice.typed("show the toolbar");
    const current = await connected();
    expect(sockets).toHaveLength(3);
    abandoned.message("final", "late instruction");
    current.message("final", "show the menu");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.submit.mock.calls).toEqual([["show the toolbar"], ["show the menu", true]]);
    voice.dispose();
  });

  it.each(["session_timeout", "upstream_error", "finished", "close"])(
    "keeps continuous recognition alive across %s without sending a split phrase", async reason => {
      const { voice, session, start, silence, sockets, connected } = fixture();
      const loud = () => Buffer.alloc(1280, 10);
      const quiet = () => Buffer.alloc(1280);
      const old = await start();
      voice.push(loud());
      old.message("partial", "unfinished");
      if (reason === "close") old.close();
      else if (reason === "finished") old.message("finished");
      else old.emit("message", JSON.stringify({ type: "error", code: reason }), false);
      voice.push(loud());
      old.message("final", "old phrase");
      const current = await connected();
      expect(sockets).toHaveLength(2);
      expect(session.voiceTransport).toHaveBeenLastCalledWith(false, true);
      voice.push(loud());
      for (let i = 0; i < 14; i++) voice.push(quiet());
      expect(current.audio()).toHaveLength(0);
      voice.push(loud());
      expect(current.audio()).toHaveLength(1);
      current.message("final", "current");
      await vi.advanceTimersByTimeAsync(250);
      expect(session.submit.mock.calls).toEqual([["current", true]]);
      expect(session.listening.mock.calls).toEqual([[true]]);
      expect(silence).not.toHaveBeenCalled();
      voice.dispose();
    },
  );

  it("preserves the first voiced packet after a full buffer of quiet during ASR reconnect", async () => {
    const { voice, start, connected, session } = fixture();
    try {
      (await start()).close();
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 125; i++) voice.push(Buffer.alloc(1280));
      const fresh = [Buffer.alloc(1280, 11), Buffer.alloc(1280, 12)];
      for (const packet of fresh) voice.push(packet);
      const current = await connected();
      expect(current.audio()).toEqual(fresh);
      expect(session.voiceTransport).toHaveBeenLastCalledWith(false, false);
    } finally { voice.dispose(); }
  });

  it("keeps only fresh unsent speech through a temporary ASR session cap", async () => {
    const { voice, start, sockets, connected, session } = fixture();
    const first = await start();
    first.close();
    await vi.advanceTimersByTimeAsync(0);
    const fresh = [Buffer.alloc(1280, 9), Buffer.alloc(1280, 11)];
    voice.push(fresh[0]);
    sockets[1].emit("upgrade-failed", 429, JSON.stringify({ error: { code: "session_limit" } }));
    await vi.advanceTimersByTimeAsync(40);
    voice.push(fresh[1]);
    for (let i = 0; i < 14; i++) voice.push(Buffer.alloc(1280));
    await vi.advanceTimersByTimeAsync(960);
    expect(sockets).toHaveLength(2);
    expect(session.voiceBegan).toHaveBeenCalledOnce();
    expect(session.voiceTransport).not.toHaveBeenCalledWith(false, false);
    await vi.advanceTimersByTimeAsync(1000);
    const current = await connected();
    expect(sockets).toHaveLength(3);
    expect(current.audio().slice(0, 2)).toEqual(fresh);
    expect(current.audio()).toHaveLength(16);
    expect(session.voiceTransport).toHaveBeenLastCalledWith(false, false);
    current.message("final", "new request");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.submit.mock.calls).toEqual([["new request", true]]);
    voice.dispose();
  });

  it.each([[403, ""], [429, ""], [429, '{"error":{"code":"model_budget_exceeded"}}']] as const)(
    "does not retry a permanent ASR rejection (%i %s)", async (status, body) => {
      const { voice, start, sockets, session } = fixture();
      (await start()).close();
      await vi.advanceTimersByTimeAsync(0);
      sockets[1].emit("upgrade-failed", status, body);
      await vi.advanceTimersByTimeAsync(60000);
      expect(sockets).toHaveLength(2);
      expect(session.listening).toHaveBeenLastCalledWith(false, "speech");
      expect(session.submit).not.toHaveBeenCalled();
      voice.dispose();
    },
  );

  it("survives a silent ASR restart timeout without replaying expired speech", async () => {
    const { voice, start, sockets, connected, session } = fixture();
    (await start()).close();
    await vi.advanceTimersByTimeAsync(0);
    voice.push(Buffer.alloc(1280, 8));
    voice.push(Buffer.alloc(1280, 8));
    await vi.advanceTimersByTimeAsync(16000);
    const fresh = await connected();
    expect(sockets).toHaveLength(3);
    expect(session.voiceTransport).toHaveBeenLastCalledWith(false, true);
    voice.push(Buffer.alloc(1280, 10));
    for (let i = 0; i < 14; i++) voice.push(Buffer.alloc(1280));
    expect(fresh.audio()).toEqual([]);
    voice.push(Buffer.alloc(1280, 9));
    expect(fresh.audio()).toHaveLength(1);
    expect(session.listening.mock.calls).toEqual([[true]]);
    voice.dispose();
  });

  it.each(["identity", "mute", "edit"] as const)("cancels ASR retry on %s", async kind => {
    const { voice, start, sockets, speech, session } = fixture();
    const old = await start();
    old.close();
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(2);
    sockets[1].close();
    await vi.advanceTimersByTimeAsync(150);
    expect(sockets).toHaveLength(2);
    if (kind === "identity") speech.setIdentity(null);
    if (kind === "mute") voice.end();
    if (kind === "edit") voice.draft("manual input");
    await vi.advanceTimersByTimeAsync(30000);
    expect(sockets).toHaveLength(2);
    expect(session.submit).not.toHaveBeenCalled();
    voice.dispose();
  });

  it("drops account-bound input even while reopening after an edit", async () => {
    const { voice, session, start, speech, sockets } = fixture();
    await start();
    voice.typed("point to Start");
    voice.push(new Uint8Array([1, 2]));
    await vi.advanceTimersByTimeAsync(0);
    speech.setIdentity(null);
    const old = sockets.at(-1)!;
    old.message("started");
    old.message("final", "click Start");
    await vi.advanceTimersByTimeAsync(200);
    expect(old.audio()).toEqual([]);
    expect(session.submit.mock.calls).toEqual([["point to Start"]]);
    expect(session.listening.mock.calls).toEqual([[true], [false, "speech"]]);
    voice.dispose();
  });
});

describe("new speech while a previous phrase is pending", () => {
  function startSpeech(voice: LiveVoice) {
    voice.push(new Uint8Array(1280).fill(10));
    voice.push(new Uint8Array(1280).fill(10));
  }

  it.each(["active", "silent", "rotating"] as const)(
    "retires the unfinished %s recognition before continuing a paused task", async mode => {
      const { voice, session, start, connected, silence, sockets } = fixture();
      const old = await start();
      if (mode === "rotating") quietAfterSpeech(voice, old);
      startSpeech(voice);
      if (mode === "silent") for (let i = 0; i < 30; ++i) voice.push(new Uint8Array(1280));
      voice.discardUnfinishedSpeech();
      // Preserve only new, post-Continue data received during startup.
      voice.push(new Uint8Array([5, 3]));
      old.message("final", "click Start");
      old.message("partial", "stop");
      old.message("finished");
      const current = await connected();
      expect(sockets).toHaveLength(2);
      expect(current.audio()).toEqual([Buffer.from([5, 3])]);
      expect(session.listening.mock.calls).toEqual([[true]]);
      expect(silence).not.toHaveBeenCalled();
      expect(session.stop).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(240);
      expect(session.submit).not.toHaveBeenCalled();
      current.message("final", "point to Start");
      await vi.advanceTimersByTimeAsync(240);
      expect(session.submit.mock.calls).toEqual([["point to Start", true]]);
      voice.dispose();
    },
  );

  it.each(["mute", "editing", "disposed"] as const)(
    "cannot start a microphone by continuing after %s", async mode => {
      const { voice, session, start, sockets } = fixture();
      const old = await start();
      startSpeech(voice);
      if (mode === "mute") voice.end();
      if (mode === "editing") voice.draft("replacement");
      if (mode === "disposed") voice.dispose();
      voice.discardUnfinishedSpeech();
      old.message("final", "click Start");
      await vi.advanceTimersByTimeAsync(240);
      expect(sockets).toHaveLength(1);
      expect(session.submit).not.toHaveBeenCalled();
      voice.dispose();
    },
  );

  it.each(["voice", "noise", "split", "mute", "edit", "missing", "before listen"] as const)(
    "protects the previous command until buffered audio is resolved (%s)", async mode => {
      const { voice, session, connected, sockets } = fixture();
      const release = vi.fn();
      const hold = vi.fn((opening?: boolean) => opening ? release : undefined);
      Object.assign(session, { holdVoiceInput: hold });
      if (mode === "before listen") voice.bufferedSpeech();
      const start = voice.start("agt");
      voice.bufferedSpeech();
      expect(hold).toHaveBeenCalledExactlyOnceWith(true);
      await vi.advanceTimersByTimeAsync(1200);
      expect(release).not.toHaveBeenCalled();
      expect(session.listening).not.toHaveBeenCalled();
      expect(sockets[0].audio()).toEqual([]);
      if (mode === "mute" || mode === "edit") {
        if (mode === "mute") voice.end();
        else voice.draft("replacement");
        await start;
        expect(release).toHaveBeenCalledExactlyOnceWith(true);
        voice.dispose();
        return;
      }
      const live = await connected();
      await start;
      if (mode === "missing") {
        await vi.advanceTimersByTimeAsync(1101);
        expect(release).toHaveBeenCalledExactlyOnceWith(true);
        expect(session.listening).toHaveBeenLastCalledWith(false, "microphone");
        voice.dispose();
        return;
      }
      const loud = new Uint8Array(1280).fill(12), quiet = new Uint8Array(1280);
      voice.push(quiet);
      voice.push(loud, mode === "split");
      expect(release).not.toHaveBeenCalled();
      voice.push(mode === "noise" ? quiet : loud, mode !== "split");
      expect(live.audio()).toHaveLength(3);
      expect(release).toHaveBeenCalledExactlyOnceWith(false);
      if (mode === "noise") expect(session.voiceBegan).not.toHaveBeenCalled();
      else expect(session.voiceBegan.mock.invocationCallOrder[0]).toBeLessThan(release.mock.invocationCallOrder[0]);
      expect(session.submit).not.toHaveBeenCalled();
      voice.dispose();
    },
  );

  it("does not resubmit the previous final on unrecognized audio or blank replies after submission", async () => {
    const { voice, session, start } = fixture();
    const socket = await start();
    socket.message("final", "click Start");
    startSpeech(voice);
    for (let i = 0; i < 30; i++) voice.push(new Uint8Array(1280));
    await vi.advanceTimersByTimeAsync(1200);
    expect(session.submit).not.toHaveBeenCalled();
    socket.message("final", " only after review");
    await vi.advanceTimersByTimeAsync(220);
    expect(session.submit.mock.calls).toEqual([["click Start only after review", true]]);
    session.partial.mockClear();
    for (const text of ["", " ", "\t"]) {
      socket.message("partial", text);
      socket.message("final", text);
    }
    await vi.advanceTimersByTimeAsync(220);
    expect(session.partial).not.toHaveBeenCalled();
    expect(session.submit).toHaveBeenCalledTimes(1);
    voice.dispose();
  });

  it.each(["partial", "final"] as const)("requires an explicit text field for a %s withdrawal", async kind => {
    const { voice, session, start } = fixture();
    const current = await start();
    current.message("partial", "click Start");
    session.partial.mockClear();
    current.message(kind);
    await vi.advanceTimersByTimeAsync(220);
    expect(session.partial).not.toHaveBeenCalled();
    expect(session.submit).not.toHaveBeenCalled();
    current.message("final", "");
    expect(session.partial).toHaveBeenLastCalledWith("");
    voice.dispose();
  });

  it("holds a new utterance when the old recognizer retracts its phrase during rotation", async () => {
    const { voice, session, start, connected } = fixture();
    const old = await start();
    quietAfterSpeech(voice, old);
    startSpeech(voice);
    old.message("final", "");
    old.message("finished");
    const current = await connected();
    expect(session.partial).toHaveBeenLastCalledWith("", true);
    await vi.advanceTimersByTimeAsync(240);
    expect(session.submit).not.toHaveBeenCalled();
    current.message("final", "point to Start");
    await vi.advanceTimersByTimeAsync(240);
    expect(session.submit.mock.calls).toEqual([["point to Start", true]]);
    voice.dispose();
  });
  it.each([1, 2])("does not let a draining recognizer withdraw the next %i PCM packet(s)", async packets => {
    const seen: number[][] = [];
    const input = () => {
      seen.push([]);
      return {
        push: (bytes: Buffer) => seen.at(-1)!.push(bytes[0]),
        resume: (restart?: boolean) => { if (restart) seen.push([]); },
        seal: () => "next-only", discard: () => {},
      };
    };
    const { voice, start, session, connected } = fixture(input);
    const old = await start();
    quietAfterSpeech(voice, old);
    const pcm = new Uint8Array(1280).fill(20);
    voice.push(pcm);
    if (packets === 2) voice.push(pcm);
    old.message("final", "");
    old.message("finished");
    const fresh = await connected();
    if (packets === 1) voice.push(pcm);
    expect(seen.at(-1)).toEqual([20, 20]);
    expect(session.submit).not.toHaveBeenCalled();
    fresh.message("final", "point to Start");
    await vi.advanceTimersByTimeAsync(240);
    expect(session.submit).toHaveBeenCalledExactlyOnceWith("point to Start", true, "next-only");
    voice.dispose();
  });

  it.each(["mute", "stop", "disconnect", "edit"] as const)("retires all callbacks and timers on %s", async mode => {
    const { voice, session, start, connected } = fixture();
    const old = await start();
    old.message("final", "click Start");
    startSpeech(voice);
    old.message("partial", "open");
    old.message("partial", " ");
    if (mode === "mute") voice.end();
    if (mode === "stop") { voice.cancelTurn(); session.stop(); }
    if (mode === "disconnect") old.close();
    if (mode === "edit") voice.typed("replace");
    const current = mode === "edit" ? await connected() : await start();
    old.message("partial", "stop");
    old.message("final", "click Start");
    old.message("finished");
    current.message("final", "show the menu");
    await vi.advanceTimersByTimeAsync(220);
    expect(session.stop).toHaveBeenCalledTimes(mode === "stop" ? 1 : 0);
    expect(session.submit.mock.calls).toEqual([
      ...(mode === "edit" ? [["replace"]] : []),
      ["show the menu", true],
    ]);
    voice.dispose();
  });
});

describe("first microphone packet before a pending voice deadline", () => {
  const loud = () => new Uint8Array(1280).fill(10);
  const quiet = () => new Uint8Array(1280);

  it.each([
    ["click Start", 160],
    ["explain the window", 160],
  ] as const)("keeps the normal deadline for %s with no new speech", async (text, ms) => {
    const { session, voice, start } = fixture();
    const socket = await start();
    socket.message("final", text);
    voice.push(quiet());
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(session.submit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(session.submit.mock.calls).toEqual([[text, true]]);
    voice.dispose();
  });

  it.each([
    ["click Start", 160, 1],
    ["click Start", 160, 40],
    ["click Start", 160, 69],
    ["explain the window", 160, 159],
  ] as const)("a single noise packet keeps the deadline or releases once at the next quiet packet (%s, %i, %i)", async (text, ms, at) => {
    const { session, voice, start } = fixture();
    const socket = await start();
    socket.message("final", text);
    await vi.advanceTimersByTimeAsync(at);
    voice.push(loud());
    await vi.advanceTimersByTimeAsync(40);
    expect(session.submit).not.toHaveBeenCalled();
    voice.push(quiet());
    const left = ms - at - 40;
    if (left > 0) {
      await vi.advanceTimersByTimeAsync(left - 1);
      expect(session.submit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(session.submit.mock.calls).toEqual([[text, true]]);
    expect(session.voiceBegan).not.toHaveBeenCalled();
    voice.push(quiet());
    await vi.advanceTimersByTimeAsync(2500);
    expect(session.submit).toHaveBeenCalledOnce();
    expect(session.listening.mock.calls).toEqual([[true]]);
    voice.dispose();
  });

  it.each([["click Start", 160], ["explain the window", 160]] as const)(
    "blocks %s with a rising first packet before %i ms, then accepts one revised final", async (text, ms) => {
      const { session, voice, start } = fixture();
      const socket = await start();
      socket.message("final", text);
      await vi.advanceTimersByTimeAsync(ms - 1);
      voice.push(loud());
      await vi.advanceTimersByTimeAsync(40);
      expect(session.submit).not.toHaveBeenCalled();
      expect(session.voiceBegan).not.toHaveBeenCalled();
      voice.push(loud());
      expect(session.voiceBegan).toHaveBeenCalledOnce();
      for (let i = 0; i < 31; i++) voice.push(quiet());
      await vi.advanceTimersByTimeAsync(1400);
      expect(session.submit).not.toHaveBeenCalled();
      socket.message("final", " only after review");
      await vi.advanceTimersByTimeAsync(160);
      expect(session.submit.mock.calls).toEqual([[text + " only after review", true]]);
      voice.dispose();
    },
  );

  it("keeps the first packet across a recognizer rotation and merges only after a real second final", async () => {
    const { session, voice, start, connected } = fixture();
    const old = await start();
    quietAfterSpeech(voice, old);
    voice.push(loud());
    old.message("final", "click Start");
    old.message("finished");
    const next = await connected();
    expect(next.audio()).toHaveLength(1);
    voice.push(loud());
    await vi.advanceTimersByTimeAsync(250);
    expect(session.submit).not.toHaveBeenCalled();
    expect(session.voiceBegan).toHaveBeenCalledTimes(2);
    next.message("final", " only if safe");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.submit.mock.calls).toEqual([["click Start only if safe", true]]);
    voice.dispose();
  });

  it.each(["mute", "stop", "disconnect", "account", "edit", "lost packets", "dispose"] as const)(
    "never revives a held deadline after %s", async mode => {
      const { session, voice, start, connected, speech } = fixture();
      const old = await start();
      old.message("final", "click Start");
      await vi.advanceTimersByTimeAsync(40);
      voice.push(loud());
      await vi.advanceTimersByTimeAsync(31);
      if (mode === "mute") voice.end();
      if (mode === "stop") { voice.cancelTurn(); session.stop(); }
      if (mode === "disconnect") old.close();
      if (mode === "account") speech.setIdentity(null);
      if (mode === "edit") voice.typed("replacement");
      if (mode === "dispose") voice.dispose();
      if (mode === "lost packets") {
        await vi.advanceTimersByTimeAsync(1400);
        expect(session.listening).toHaveBeenLastCalledWith(false, "microphone");
      }
      old.message("final", "stale");
      if (mode !== "dispose" && mode !== "account") {
        const next = mode === "edit" ? await connected() : await start();
        voice.push(quiet());
        old.message("partial", "stop");
        next.message("final", "new request");
      }
      await vi.advanceTimersByTimeAsync(2500);
      expect(session.stop).toHaveBeenCalledTimes(mode === "stop" ? 1 : 0);
      expect(session.submit.mock.calls).toEqual([
        ...(mode === "edit" ? [["replacement"]] : []),
        ...(mode === "dispose" || mode === "account" ? [] : [["new request", true]]),
      ]);
      voice.dispose();
    },
  );

  it("retires an overdue callback when a partial arrives between packets", async () => {
    const { session, voice, start } = fixture();
    const socket = await start();
    socket.message("final", "click Start");
    await vi.advanceTimersByTimeAsync(50);
    voice.push(loud());
    await vi.advanceTimersByTimeAsync(25);
    socket.message("partial", " instead");
    voice.push(quiet());
    await vi.advanceTimersByTimeAsync(300);
    expect(session.submit).not.toHaveBeenCalled();
    socket.message("final", " only on request");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.submit.mock.calls).toEqual([["click Start only on request", true]]);
    voice.dispose();
  });
});

describe("recognizer endpoints during tentative speech", () => {
  it("accepts a clean first final even when only one packet was needed", async () => {
    const { session, voice, start } = fixture();
    const socket = await start();
    voice.push(new Uint8Array(1280).fill(10));
    socket.message("partial", "click");
    socket.message("final", "click Start");
    await vi.advanceTimersByTimeAsync(160);
    expect(session.submit.mock.calls).toEqual([["click Start", true]]);
    await vi.advanceTimersByTimeAsync(1500);
    expect(session.listening.mock.calls).toEqual([[true]]);
    voice.dispose();
  });

  it("keeps a preceding partial's final provisional if it falls between packets", async () => {
    const { session, voice, start } = fixture();
    const socket = await start();
    socket.message("partial", "click Start");
    voice.push(new Uint8Array(1280).fill(10));
    socket.message("final", "click Start");
    await vi.advanceTimersByTimeAsync(40);
    voice.push(new Uint8Array(1280).fill(10));
    await vi.advanceTimersByTimeAsync(160);
    expect(session.voiceBegan).toHaveBeenCalledOnce();
    expect(session.submit).not.toHaveBeenCalled();
    socket.message("partial", "stop");
    expect(session.stop).not.toHaveBeenCalled();
    voice.dispose();
  });
});

describe("late callbacks after a terminal frame during rotation", () => {
  it.each(["final", "partial", "stop", "second-final", "error", "started"] as const)(
    "ignores %s in the same receive turn as finished", async kind => {
      const { voice, session, start, connected } = fixture();
      const socket = await start();
      quietAfterSpeech(voice, socket);
      if (kind !== "final") socket.message("final", "click Start");
      socket.message("finished");
      // WebSocket may parse several frames in one delivery before stop() resumes.
      if (kind === "final") socket.message("final", "click Start");
      else if (kind === "partial") socket.message("partial", "wrong stream");
      else if (kind === "second-final") socket.message("final", " and click Again");
      else if (kind === "stop") socket.message("partial", "stop");
      else socket.message(kind);
      const replacement = await connected();
      await vi.advanceTimersByTimeAsync(300);
      expect(session.stop).not.toHaveBeenCalled();
      if (kind === "final") {
        expect(session.submit).not.toHaveBeenCalled();
        expect(session.listening.mock.calls).toEqual([[true]]);
        expect(session.voiceTransport).toHaveBeenLastCalledWith(false, true);
        expect(replacement.audio()).toHaveLength(0);
      } else {
        expect(session.submit.mock.calls).toEqual([["click Start", true]]);
        expect(session.listening.mock.calls).toEqual([[true]]);
      }
      voice.dispose();
    },
  );
});

describe("employee speech disconnect notifications", () => {
  it("leaves regular dictation and its fallback aggregate unchanged", async () => {
    const { speech, connected } = service();
    const listener = vi.fn();
    speech.onEvent(listener);
    const ready = speech.start({ agentId: "agt" });
    const socket = await connected();
    await ready;
    socket.message("partial", "draft");
    socket.close();
    await expect(speech.stop()).resolves.toEqual({ ok: true, text: "draft" });
    expect(listener.mock.calls).toEqual([[{ type: "partial", text: "draft" }]]);
  });

  it.each(["opening", "cancel", "stop", "finished", "error"])(
    "excludes %s from unexpected loss",
    async (kind) => {
      const { speech, connected, sockets } = service();
      const lost = vi.fn();
      const ready = speech.start({ agentId: "agt" }, lost);
      if (kind === "opening") {
        await vi.advanceTimersByTimeAsync(0);
        sockets[0]!.close();
        await expect(ready).resolves.toMatchObject({ ok: false, code: "upstream_error" });
      } else {
        const socket = await connected();
        await ready;
        if (kind === "cancel") speech.cancel();
        else if (kind === "stop") {
          socket.message("partial", "draft");
          const ending = speech.stop();
          socket.close();
          await expect(ending).resolves.toEqual({ ok: true, text: "draft" });
        } else socket.message(kind as "finished" | "error");
        socket.close();
      }
      expect(lost).not.toHaveBeenCalled();
    },
  );
});

describe("speech resumes on one live recognizer before a pending endpoint", () => {
  const loud = () => new Uint8Array(1280).fill(10);
  const silence = () => new Uint8Array(1280);
  async function begin(quietPackets = 3, text = "click Start") {
    const f = fixture();
    const socket = await f.start();
    f.voice.push(loud());
    f.voice.push(loud());
    socket.message("partial", text);
    for (let i = 0; i < quietPackets; i++) f.voice.push(silence());
    expect(f.sockets).toHaveLength(1);
    expect(socket.sent.at(-1)).toBeInstanceOf(Buffer);
    return { ...f, socket };
  }

  it.each([2, 3, 10, 13])("defers the old final after %i quiet packets until the correction arrives", async count => {
    const { voice, session, socket, sockets } = await begin(count);
    voice.push(loud());
    await vi.advanceTimersByTimeAsync(40);
    voice.push(loud());
    await vi.advanceTimersByTimeAsync(40);
    socket.message("final", "click Start");
    for (let i = 0; i < 30; i++) voice.push(silence());
    await vi.advanceTimersByTimeAsync(1250);
    expect(session.submit).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);
    socket.message("partial", "stop");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.stop).not.toHaveBeenCalled();
    expect(session.submit).not.toHaveBeenCalled();
    voice.dispose();
  });

  it.each(["between", "after", "large packet"] as const)("retains the prefix once (%s) and submits only the completed phrase", async when => {
    const { voice, session, socket } = await begin();
    if (when === "large packet") voice.push(new Uint8Array(2560).fill(10));
    else voice.push(loud());
    if (when === "after") voice.push(loud());
    socket.message("final", "click Start");
    if (when === "between") {
      await vi.advanceTimersByTimeAsync(40);
      voice.push(loud());
    }
    await vi.advanceTimersByTimeAsync(400);
    expect(session.submit).not.toHaveBeenCalled();
    socket.message("final", " only after review");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.submit.mock.calls).toEqual([["click Start only after review", true]]);
    voice.dispose();
  });

  it.each(["", "click Start!", "click Start.", "click Start only after review"] as const)(
    "an earlier endpoint cannot confirm a retraction, punctuation or a different hypothesis (%s)", async tentative => {
      const { voice, session, socket } = await begin();
      voice.push(loud());
      voice.push(loud());
      socket.message("partial", tentative);
      socket.message("final", "click Start.");
      await vi.advanceTimersByTimeAsync(250);
      expect(session.submit).not.toHaveBeenCalled();
      socket.message("partial", "cancel");
      expect(session.stop).not.toHaveBeenCalled();
      voice.dispose();
    },
  );

  it.each(["partial", "final"] as const)("a blank %s cannot release a pending correction after quiet", async type => {
    const { voice, session, socket } = await begin();
    voice.push(loud());
    voice.push(loud());
    socket.message("final", "click Start");
    socket.message("partial", " hold on");
    socket.message(type, "");
    for (let i = 0; i < 30; i++) voice.push(silence());
    await vi.advanceTimersByTimeAsync(1250);
    expect(session.submit).not.toHaveBeenCalled();
    socket.message("partial", "stop");
    expect(session.stop).not.toHaveBeenCalled();
    voice.dispose();
  });

  it.each(["mute", "replace", "disconnect", "continue"] as const)("retires overlap evidence on %s", async mode => {
    const { voice, session, socket, start, connected } = await begin();
    voice.push(loud());
    voice.push(loud());
    socket.message("final", "click Start");
    if (mode === "mute") voice.end();
    if (mode === "replace") voice.typed("replacement");
    if (mode === "disconnect") socket.close();
    if (mode === "continue") voice.discardUnfinishedSpeech();
    const next = mode === "replace" || mode === "continue" ? await connected() : await start();
    socket.message("final", "retired");
    next.message("final", "point to Start");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.submit.mock.calls).toEqual([
      ...(mode === "replace" ? [["replacement"]] : []),
      ["point to Start", true],
    ]);
    voice.dispose();
  });

  it.each([
    ["查一下周末的天气", "查一下周末的天气再告诉我最低气温", "查一下周末的天气，再告诉我最高气温。"],
    ["Read the forecast", "Read the forecast for tomorrow mourning", "Read the forecast for tomorrow morning."],
    ["整理一下今天的安排", "整理一下今天的安排并按时间排序", "整理一下，今天的安排，并按时间排序。"],
    ["帮我整理今", "帮我整理今天的周会内容", "帮我整理今天的例会内容。"],
    ["Review the cal", "Review the calendar for Monday", "Review the calendar for Sunday."],
  ])("keeps the real final after a resumed phrase revises its last words (%s)", async (before, partial, final) => {
    const { voice, session, socket } = await begin(3, before);
    voice.push(loud());
    voice.push(loud());
    socket.message("partial", partial);
    for (let i = 0; i < 30; i++) voice.push(silence());
    await vi.advanceTimersByTimeAsync(1500);
    expect(session.submit).not.toHaveBeenCalled();
    socket.message("final", final);
    await vi.advanceTimersByTimeAsync(159);
    expect(session.submit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(session.submit.mock.calls).toEqual([[final, true]]);
    voice.dispose();
  });

  it.each([
    ["click", "click Save only after review", "click Save."],
    ["click", "click Save", "click Send."],
    ["Review the cal", "Review the calendar", "Review the calories."],
    ["open", "open notes only with my approval", "open notes please."],
    ["check the time", "check, the time", "check, the time."],
    ["查看日程", "查看日程之后提醒我", "查看，日程。"],
    ["查看日程", "查看日程之后提醒我", "查看日程，取消提醒。"],
    ["查看日程", "查看日程", "查看日程并提醒我。"],
  ])("keeps an earlier or unconfirmed endpoint pending (%s / %s / %s)", async (before, partial, final) => {
    const { voice, session, socket } = await begin(3, before);
    voice.push(loud());
    voice.push(loud());
    socket.message("partial", partial);
    socket.message("final", final);
    for (let i = 0; i < 30; i++) voice.push(silence());
    await vi.advanceTimersByTimeAsync(1500);
    expect(session.submit).not.toHaveBeenCalled();
    socket.message("partial", "stop");
    expect(session.stop).not.toHaveBeenCalled();
    expect(session.submit).not.toHaveBeenCalled();
    voice.dispose();
  });

  it.each([
    ["click", "click Start", 160],
    ["I would like", "I would like to know more", 160],
  ] as const)("keeps the existing deadline when %s extends in the same phrase", async (initial, changed, ms) => {
    const { voice, session, socket } = await begin(3, initial);
    voice.push(loud());
    voice.push(loud());
    socket.message("partial", changed);
    socket.message("final", changed);
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(session.submit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(session.submit.mock.calls).toEqual([[changed, true]]);
    voice.dispose();
  });

  it.each(["noise before final", "noise across final", "one quiet packet"] as const)("keeps the original endpoint on %s", async mode => {
    const { voice, session, socket } = await begin(mode === "one quiet packet" ? 1 : 3);
    voice.push(loud());
    if (mode === "noise before final") voice.push(silence());
    if (mode === "one quiet packet") voice.push(loud());
    socket.message("final", "click Start");
    await vi.advanceTimersByTimeAsync(40);
    if (mode === "noise across final") voice.push(silence());
    await vi.advanceTimersByTimeAsync(119);
    expect(session.submit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(session.submit.mock.calls).toEqual([["click Start", true]]);
    voice.dispose();
  });
});

describe("a new phrase after an unresolved overlap", () => {
  const loud = () => new Uint8Array(1280).fill(10);
  const silence = () => new Uint8Array(1280);
  async function held() {
    const f = fixture();
    const socket = await f.start();
    f.voice.push(loud());
    f.voice.push(loud());
    socket.message("partial", "click");
    for (let i = 0; i < 4; i++) f.voice.push(silence());
    f.voice.push(loud());
    f.voice.push(loud());
    // No new partial verifies this extended final.
    socket.message("final", "click Start");
    for (let i = 0; i < 28; i++) f.voice.push(silence());
    await vi.advanceTimersByTimeAsync(1500);
    expect(f.session.submit).not.toHaveBeenCalled();
    expect(f.session.partial).toHaveBeenLastCalledWith("click Start");
    return { ...f, socket };
  }

  it.each(["final only", "new partial", "between packets", "one noise", "coalesced"] as const)(
    "isolates a fresh onset from a previous held phrase (%s)", async mode => {
      const { voice, session, socket, sockets } = await held();
      if (mode === "one noise") {
        voice.push(loud());
        voice.push(silence());
        await vi.advanceTimersByTimeAsync(300);
        expect(session.submit).not.toHaveBeenCalled();
        expect(session.partial).toHaveBeenLastCalledWith("click Start");
      }
      if (mode === "coalesced") voice.push(new Uint8Array(2560).fill(10));
      else {
        voice.push(loud());
        if (mode === "between packets") socket.message("final", " retired");
        voice.push(loud());
      }
      expect(session.partial).toHaveBeenLastCalledWith("", true);
      if (mode === "new partial") {
        socket.message("partial", "point to");
        expect(session.partial).toHaveBeenLastCalledWith("point to");
      }
      socket.message("final", "point to Start");
      await vi.advanceTimersByTimeAsync(160);
      expect(session.submit.mock.calls).toEqual([["point to Start", true]]);
      expect(sockets).toHaveLength(1);
      voice.dispose();
    },
  );

  // One live connection reports text and sentence_end, with no phrase
  // identity. Trailing PCM can already be quiet when the old final arrives.
  async function delayedEndpoint(text: string, before: number, after: number) {
    const media = () => ({ push: vi.fn(), discard: vi.fn(), seal: vi.fn(() => "current") });
    const old = media(), fresh = media(), open = vi.fn().mockReturnValueOnce(old).mockReturnValue(fresh);
    const f = fixture(open);
    const socket = await f.start();
    const sound = (count: number, packet = silence) => {
      for (let i = 0; i < count; ++i) f.voice.push(packet());
    };
    sound(2, loud);
    socket.message("partial", text);
    sound(3);
    sound(2, loud);
    sound(before);
    socket.message("final", text);
    sound(after);
    await vi.advanceTimersByTimeAsync(300);
    expect(f.session.submit).not.toHaveBeenCalled();
    return { ...f, socket, sound, old, fresh };
  }

  it.each([
    ["介绍一下今天的日程。", 32, 0],
    ["Describe the current folder", 28, 0],
    ["显示这个月的日历", 27, 1],
    ["show the monthly summary", 22, 7],
    ["show the monthly summary", 28, 0],
  ] as const)("isolates a new utterance after a held sentence (%s, %i + %i quiet packets)", async (text, before, after) => {
    const { voice, session, socket, sound, old, fresh } = await delayedEndpoint(text, before, after);
    sound(2, loud);
    expect(session.partial).toHaveBeenLastCalledWith("", true);
    expect(old.discard).toHaveBeenCalledOnce();
    expect(old.seal).not.toHaveBeenCalled();
    expect(fresh.push).toHaveBeenCalledTimes(2);
    socket.message("partial", "告诉我");
    socket.message("final", "告诉我现在几点。");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.submit.mock.calls).toEqual([["告诉我现在几点。", true, "current"]]);
    voice.dispose();
  });

  it.each([["First sentence.", " Second sentence."], ["列出日程。", "再按时间排序。"]] as const)(
    "keeps both final segments when speech continues after a short pause (%s)", async (text, next) => {
      const { voice, session, socket, sound, old, fresh } = await delayedEndpoint(text, 4, 1);
      sound(2, loud);
      socket.message("partial", next.slice(0, 3));
      socket.message("final", next);
      await vi.advanceTimersByTimeAsync(250);
      expect(session.submit.mock.calls).toEqual([[text + next, true, "current"]]);
      expect(old.seal).toHaveBeenCalledOnce();
      expect(fresh.push).not.toHaveBeenCalled();
      voice.dispose();
    },
  );

  it.each(["noise", "continued", "late", "stop", "mute"] as const)(
    "does not infer a new instruction from silence alone (%s)", async mode => {
      const text = mode === "continued" ? "Choose" : "Choose a folder.";
      const { voice, session, socket, sound, old } = await delayedEndpoint(text, mode === "continued" ? 4 : 28, 0);
      if (mode === "noise") {
        sound(1, loud);
        sound(1);
      } else if (mode === "continued") {
        sound(2, loud);
      } else if (mode === "stop") {
        sound(1, loud);
        voice.cancelTurn(); session.stop();
      } else if (mode === "mute") {
        sound(2, loud);
        voice.end();
      }
      if (mode === "stop") expect(session.stop).toHaveBeenCalledOnce();
      socket.message("final", " only after review");
      await vi.advanceTimersByTimeAsync(250);
      if (mode === "mute" || mode === "stop") {
        expect(session.submit).not.toHaveBeenCalled();
        expect(old.seal).not.toHaveBeenCalled();
      } else {
        expect(session.submit.mock.calls).toEqual([[text + " only after review", true, "current"]]);
      }
      voice.dispose();
    },
  );

  it("lets a delayed endpoint finish during the quiet grace interval", async () => {
    const { voice, session, socket, sockets } = await held();
    for (let i = 0; i < 26; ++i) voice.push(silence());
    socket.message("final", " only after review");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.submit.mock.calls).toEqual([["click Start only after review", true]]);
    expect(sockets).toHaveLength(1);
    voice.dispose();
  });

  it.each(["repeat", "stop", "typing"] as const)(
    "isolates a long-unresolved phrase before offering recovery (%s)", async mode => {
      const { voice, session, socket, connected, sockets } = await held();
      await vi.advanceTimersByTimeAsync(5000);
      expect(session.partial).toHaveBeenLastCalledWith("click Start");
      expect(sockets).toHaveLength(1);
      for (let i = 0; i < 26; ++i) voice.push(silence());
      voice.push(loud());
      voice.push(silence());
      expect(sockets).toHaveLength(1);
      for (let i = 0; i < 28; ++i) voice.push(silence());
      expect(session.partial).toHaveBeenLastCalledWith("", "unclear");
      expect(session.submit).not.toHaveBeenCalled();
      socket.message("final", " old action");
      const next = await connected();
      expect(sockets).toHaveLength(2);
      expect(next).not.toBe(socket);
      expect(next.audio().every(b => b.every(v => !v))).toBe(true);
      if (mode === "typing") voice.typed("point to Help");
      else {
        voice.push(loud());
        voice.push(loud());
        socket.message("final", " old action");
        if (mode === "stop") { voice.cancelTurn(); session.stop(); }
        else next.message("final", "point to Help");
      }
      await vi.advanceTimersByTimeAsync(300);
      expect(session.stop).toHaveBeenCalledTimes(mode === "stop" ? 1 : 0);
      expect(session.submit.mock.calls).toEqual(mode === "stop" ? [] :
        mode === "typing" ? [["point to Help"]] : [["point to Help", true]]);
      voice.dispose();
    },
  );

  it.each(["unchanged", "shortened", "repeated", "extension", "short", "intermittent", "stop", "updated"] as const)(
    "checks sustained voice after the most recent distinct hypothesis (%s)", async mode => {
      const { voice, session, start } = fixture();
      const socket = await start();
      voice.push(loud()); voice.push(loud());
      socket.message("partial", "Open the summary");
      for (let i = 0; i < (mode === "short" ? 5 : 18); i++) {
        voice.push(loud());
        if (mode === "intermittent" && i % 4 === 0) voice.push(silence());
        if (mode === "repeated" && i % 5 === 0) socket.message("partial", "Open the summary.");
      }
      const full = "Open the summary after I approve";
      if (mode === "updated") socket.message("partial", full);
      const final = mode === "shortened" ? "Open" : mode === "stop" ? "stop" :
        mode === "extension" || mode === "updated" ? full : "Open the summary!";
      socket.message("final", final);
      await vi.advanceTimersByTimeAsync(250);
      if (["short", "intermittent", "extension", "updated", "stop"].includes(mode)) {
        expect(session.stop).not.toHaveBeenCalled();
        expect(session.submit.mock.calls).toEqual([[final, true]]);
      } else {
        expect(session.submit).not.toHaveBeenCalled();
        socket.message("final", " after I approve");
        await vi.advanceTimersByTimeAsync(200);
        expect(session.submit.mock.calls).toEqual([[final + " after I approve", true]]);
      }
      voice.dispose();
    },
  );

  it.each(["extension", "backtrack"] as const)("rejects a late endpoint for an older prefix after %s", async mode => {
    const { voice, session, start } = fixture();
    const socket = await start();
    voice.push(loud()); voice.push(loud());
    socket.message("partial", "Open this file");
    for (let i = 0; i < 20; i++) voice.push(loud());
    socket.message("partial", "Open this file as read-only");
    if (mode === "backtrack") socket.message("partial", "Open this file");
    socket.message("final", "Open this file");
    await vi.advanceTimersByTimeAsync(500);
    expect(session.submit).not.toHaveBeenCalled();
    socket.message("partial", "stop");
    expect(session.stop).not.toHaveBeenCalled();
    voice.dispose();
  });

  it.each(["retracted", "punctuation", "case"] as const)(
    "does not let a non-lexical change release stale speech (%s)", async mode => {
      const { voice, session, start } = fixture();
      const socket = await start();
      voice.push(loud()); voice.push(loud());
      socket.message("partial", "Select all");
      for (let i = 0; i < 18; ++i) voice.push(loud());
      if (mode === "retracted") socket.message("partial", "");
      socket.message("final", mode === "case" ? "select all." : "Select all");
      if (mode === "punctuation") socket.message("final", "。");
      await vi.advanceTimersByTimeAsync(300);
      expect(session.submit).not.toHaveBeenCalled();
      socket.message("final", " after I finish");
      await vi.advanceTimersByTimeAsync(300);
      expect(session.submit.mock.calls).toEqual([[mode === "case" ?
        "select all. after I finish" : "Select all after I finish", true]]);
      voice.dispose();
    },
  );

  it("still accepts a delayed recognizer continuation when no new speech began", async () => {
    const { voice, session, socket } = await held();
    socket.message("final", " only after review");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.submit.mock.calls).toEqual([["click Start only after review", true]]);
    voice.dispose();
  });

  it("does not turn a tentative first packet into a stop command", async () => {
    const { voice, session, socket } = await held();
    voice.push(loud());
    socket.message("partial", "stop");
    await vi.advanceTimersByTimeAsync(1500);
    expect(session.stop).not.toHaveBeenCalled();
    expect(session.submit).not.toHaveBeenCalled();
    voice.dispose();
  });

  it("a keyboard submission takes over and old callbacks cannot prefix the next request", async () => {
    const { voice, session, socket, connected } = await held();
    voice.draft("point to Start");
    voice.typed("point to Start");
    const next = await connected();
    socket.message("final", " retired");
    next.message("final", "click Send");
    await vi.advanceTimersByTimeAsync(200);
    expect(session.submit.mock.calls).toEqual([["point to Start"], ["click Send", true]]);
    voice.dispose();
  });
});

describe("late hypotheses separated by corroborated quiet and new speech", () => {
  const pcm = (n: number, voice: LiveVoice, active = false) => {
    for (let i = 0; i < n; i++) voice.push(new Uint8Array(1280).fill(active ? 9 : 0));
  };
  it.each([27, 28, 33, 48, 76])("retains a late partial through %i quiet packets", async (quiet) => {
    const { session, start, voice, sockets } = fixture();
    const socket = await start();
    pcm(6, voice, true);
    pcm(quiet, voice);
    socket.message("partial", "click Start");
    pcm(3, voice, true);
    socket.message("final", "click Start");
    await vi.advanceTimersByTimeAsync(250);
    socket.message("partial", "stop");
    expect(sockets).toHaveLength(1);
    expect(session.stop).not.toHaveBeenCalled();
    expect(session.submit).not.toHaveBeenCalled();
    voice.dispose();
  });
});

describe("voice activity waiting for a late first hypothesis", () => {
  async function delayed(quiet = 40) {
    const f = fixture();
    const socket = await f.start();
    const packet = (active = true) => f.voice.push(new Uint8Array(1280).fill(active ? 9 : 0));
    packet();
    packet();
    for (let i = 0; i < quiet; i++) {
      packet(false);
      await vi.advanceTimersByTimeAsync(40);
    }
    socket.message("partial", "click Start");
    return { ...f, socket, packet };
  }

  it.each(["single", "pause", "coalesced", "extension", "stop"] as const)(
    "keeps a pending late hypothesis through a second onset (%s)", async mode => {
      const { voice, socket, session, sockets, packet } = await delayed();
      if (mode === "single") {
        packet();
        packet(false);
      }
      if (mode === "pause") {
        for (let i = 0; i < 30; i++) packet(false);
        expect(socket.sent.at(-1)).toBeInstanceOf(Buffer);
      }
      if (mode === "coalesced") voice.push(new Uint8Array(2560).fill(9));
      else {
        packet();
        packet();
      }
      socket.message("final", "click Start");
      await vi.advanceTimersByTimeAsync(2100);
      expect(session.submit).not.toHaveBeenCalled();
      expect(sockets).toHaveLength(1);
      if (mode === "stop") {
        voice.cancelTurn();
        session.stop();
        expect(session.stop).toHaveBeenCalledOnce();
        expect(session.submit).not.toHaveBeenCalled();
      } else {
        if (mode === "extension") socket.message("partial", " when");
        socket.message("final", " when ready");
        await vi.advanceTimersByTimeAsync(180);
        expect(session.submit.mock.calls).toEqual([["click Start when ready", true]]);
      }
      voice.dispose();
    },
  );

  it.each(["no new speech", "noise", "updated", "withdrawn", "final only", "empty startup"] as const)(
    "does not suppress a real endpoint (%s)", async mode => {
      const { voice, socket, session, sockets, packet } = await delayed();
      let text = "click Start";
      if (mode === "noise") {
        packet();
        packet(false);
      } else if (mode === "updated") {
        packet();
        packet();
        text = "click Later";
        socket.message("partial", text);
      } else if (mode === "withdrawn") {
        socket.message("partial", " ");
        socket.message("partial", "click");
        packet();
        packet();
      } else if (mode === "final only" || mode === "empty startup") {
        socket.message("final", "click First");
        await vi.advanceTimersByTimeAsync(200);
        expect(session.submit.mock.calls).toEqual([["click First", true]]);
        session.submit.mockClear();
        if (mode === "empty startup") for (let i = 0; i < 32; ++i) packet(false);
        else socket.message("partial", text);
        packet();
        packet();
      }
      socket.message("final", text);
      await vi.advanceTimersByTimeAsync(159);
      expect(session.submit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(session.submit.mock.calls).toEqual([[text, true]]);
      expect(sockets).toHaveLength(1);
      voice.dispose();
    },
  );

  it.each(["editing", "resume", "mute", "disconnect", "replace account"] as const)(
    "discards a late boundary on %s", async mode => {
      const { socket, voice, session, speech, connected, start } = await delayed();
      if (mode === "editing") {
        voice.draft("draft");
        voice.draft("");
      } else if (mode === "resume") voice.discardUnfinishedSpeech();
      else if (mode === "mute") voice.end();
      else if (mode === "replace account") speech.cancel();
      else socket.close();
      const stream = mode === "editing" || mode === "resume" ? await connected() : await start();
      socket.message("final", "click Start");
      stream.message("partial", "point");
      voice.push(new Uint8Array(2560).fill(9));
      stream.message("final", "point to Start");
      await vi.advanceTimersByTimeAsync(200);
      expect(session.submit.mock.calls).toEqual([["point to Start", true]]);
      voice.dispose();
    },
  );
});
