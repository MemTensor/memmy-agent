import { describe, expect, it, vi } from "vitest";
import { VoiceLink, type SpeechBreak } from "../src/main/side-dive/voice-link.js";
import { ModelError } from "../src/main/model-platform/error.js";

vi.mock("electron", () => ({ app: { getPath: vi.fn() } }));

const silence = () => Buffer.alloc(1280);
const speech = () => Buffer.alloc(1280, 12);

async function reconnect(protocol: string, interrupted?: SpeechBreak) {
  const state = vi.fn(), failed = vi.fn(), received: Buffer[] = [];
  let end!: (error?: ModelError, interrupted?: SpeechBreak) => boolean;
  let release!: () => void;
  const connecting = new Promise<void>(done => { release = done; });
  let count = 0;
  const link = new VoiceLink({
    trace: "test", protocol, signal: new AbortController().signal, current: () => true,
    failed, state,
    create: closed => {
      const initial = count++ === 0;
      if (initial) end = closed;
      return {
        diagnosticTrace: "test", speechActive: false,
        async open() { if (!initial) await connecting; },
        push(pcm) { if (!initial) received.push(Buffer.from(pcm)); },
        close() {},
      };
    },
  });
  await link.open();
  expect(end(new ModelError("connection"), interrupted)).toBe(true);
  return { link, state, received, async ready() {
    release();
    await vi.waitFor(() => expect(link.drained).toBe(true));
    expect(failed).not.toHaveBeenCalled();
  } };
}

describe.each(["skydive-native", "qwen-omni-realtime"])("%s microphone handoff", protocol => {
  it("does not clip fresh speech or ask for a repeat when only silence expires", async () => {
    const { link, state, received, ready } = await reconnect(protocol);
    try {
      // Exactly 5 seconds of queued silence. The first voiced packet
      // crosses the byte limit and still belongs to the new connection.
      for (let i = 0; i < 125; i++) link.push(silence());
      link.push(speech());
      await ready();
      expect(received).toEqual([speech()]);
      expect(state.mock.calls).toEqual([[true, false], [false, false]]);
    } finally { link.close(); }
  });

  it("preserves an actual lost prefix through multiple quiet buffer rotations", async () => {
    const { link, state, received, ready } = await reconnect(protocol, "speaking");
    try {
      for (let i = 0; i < 275; i++) link.push(silence());
      await ready();
      expect(state).toHaveBeenLastCalledWith(false, true);
      expect(received.every(p => p.equals(silence()))).toBe(true);
      link.push(speech());
      expect(received.at(-1)).toEqual(speech());
    } finally { link.close(); }
  });

  it("discards the tail of an utterance whose beginning expired in the queue", async () => {
    const { link, state, received, ready } = await reconnect(protocol);
    try {
      for (let i = 0; i < 127; i++) link.push(speech());
      for (let i = 0; i < 14; i++) link.push(silence());
      await ready();
      expect(state).toHaveBeenLastCalledWith(false, true);
      expect(received).toEqual([]);
      link.push(speech());
      expect(received).toEqual([speech()]);
    } finally { link.close(); }
  });

  it.each([7, 14])("counts a real speech boundary that straddles expiry (%s quiet packets)", async quiet => {
    const { link, state, received, ready } = await reconnect(protocol);
    try {
      // A full five-second backlog ends in either 280 or 560 ms of quiet.
      // Neither case should clip the next utterance.
      for (let i = 0; i < 125 - quiet; i++) link.push(speech());
      for (let i = 0; i < 14; i++) link.push(silence());
      link.push(speech());
      await ready();
      expect(received).toEqual([speech()]);
      expect(state).toHaveBeenLastCalledWith(false, true);
    } finally { link.close(); }
  });
});
