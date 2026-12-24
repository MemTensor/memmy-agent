import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpeechClientEvent } from "../src/main/speech-session.js";
import type { Frame } from "../src/main/side-dive/contract.js";
import { isTranscriptID, transcriptInput, type SpeechInput } from "../src/main/side-dive/live-input.js";
import { SpeechFrames, type SpeechDraft, type SpeechHypothesis } from "../src/main/side-dive/speech-frames.js";
import { LiveVoice } from "../src/main/side-dive/voice.js";

const target = { app: "example.app", pid: 71, name: "Surface" };
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

function fixture(input: SpeechInput = transcriptInput(), textPlan?: (draft: SpeechHypothesis) => void,
                 onPicture?: (draft: SpeechDraft) => void) {
  const state = { listening: true, idle: true, allowed: true, launch: 14, window: 42 };
  let frame: Frame = {
    pid: target.pid, window: state.window, rect: [0, 0, 600, 400],
    time: 10, capturedAt: 9.98, captureTime: 1200, revision: 2, generation: 1, pictureSize: [600, 400],
    inputRevision: 4, keyAt: 9, inputAt: 9, keysDown: false, buttonsDown: false, jpeg: "YQ==",
  };
  const sample = vi.fn(async (image?: boolean) => ({ ...frame, jpeg: image ? frame.jpeg : undefined }));
  const screenAccess = vi.fn(async () => state.allowed);
  const feed = {
    target, streaming: true, sample, clear() {}, get change() { return frame; },
    async watch() { return frame; }, async active() { return target; },
    async referenceWindow() {
      return { ...target, ok: true as const, window: state.window, launch: state.launch };
    },
    async probe() { return { pid: target.pid, launch: state.launch, capture: await screenAccess(), accessibility: true }; },
  };
  const drafts: SpeechDraft[] = [];
  const locate = vi.fn(async () => ({ x: 0, y: 0 }));
  const camera = new SpeechFrames(feed, { ...target }, input, () => state.listening,
    () => state.idle, locate, undefined, draft => { drafts.push(draft); onPicture?.(draft); }, textPlan);
  const change = (delta: Partial<Frame>) => {
    frame = { ...frame, ...delta };
    camera.notice(frame);
  };
  return { camera, state, sample, drafts, locate, screenAccess, change };
}

describe("authorized speculative speech", () => {
  it("starts with words alone and immediately yields to the verified screen after a receipt", async () => {
    const texts: SpeechHypothesis[] = [];
    const valid: boolean[] = [];
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const { camera, state, sample, screenAccess, drafts, locate } = fixture(undefined, async draft => {
      texts.push(draft);
      await waiting;
    }, draft => { valid.push(!!draft.previousText?.current()); });
    state.idle = false;
    camera.partial("α");
    camera.partial("α");
    expect(texts).toHaveLength(1);
    expect(Object.keys(texts[0]).sort()).toEqual(["app", "current", "instruction", "pid", "signal", "utterance", "version", "window"]);
    expect(texts[0].current()).toBe(true);
    expect(screenAccess).not.toHaveBeenCalled();
    expect(sample).not.toHaveBeenCalled();
    expect(locate).not.toHaveBeenCalled();
    camera.partial("β");
    expect(texts[0].current()).toBe(false);
    expect(texts[0].signal.aborted).toBe(false);
    await tick(100);
    expect(texts[0].signal.aborted).toBe(true);
    expect(texts[1].instruction).toBe("β");
    expect(drafts).toHaveLength(0);
    state.idle = true;
    camera.refresh();
    await tick();
    expect(valid).toEqual([true]);
    expect(texts[1].signal.aborted).toBe(true);
    expect(drafts).toHaveLength(1);
    expect(drafts[0].previousText).toBe(texts[1]);
    expect(drafts[0].utterance).toBe(texts[1].utterance);
    expect(drafts[0].version).toBeGreaterThan(texts[1].version);
    expect(drafts[0].instruction).toBe("β");
    release();
    await tick();
    expect(texts[1].current()).toBe(false);
    expect(camera.claimDraft(camera.seal("β"), "β")).toBe(drafts[0]);
    camera.discard();
  });

  it.each(["unbound seal", "new onset", "withdraw", "mute"] as const)(
    "cannot claim a text-only proposal after %s", async reason => {
      const texts: SpeechHypothesis[] = [];
      const { camera, state, drafts } = fixture(undefined, draft => { texts.push(draft); });
      state.idle = false;
      camera.partial("α");
      let id: string | undefined;
      switch (reason) {
        case "unbound seal": id = camera.seal("α"); break;
        case "new onset": camera.resume(true); break;
        case "withdraw": camera.partial(""); break;
        case "mute": camera.discard(); break;
      }
      expect(texts[0].signal.aborted).toBe(true);
      expect(camera.claimDraft(id, "α")).toBeUndefined();
      state.idle = true;
      camera.refresh();
      await tick(200);
      expect(drafts).toHaveLength(0);
      camera.discard();
    },
  );

  it("offers a text predecessor to the first picture exactly once", async () => {
    const texts: SpeechHypothesis[] = [];
    const { camera, state, drafts, change } = fixture(undefined, draft => { texts.push(draft); });
    state.idle = false;
    camera.refresh();
    await tick();
    camera.partial("α");
    state.idle = true;
    camera.refresh();
    await tick();
    expect(drafts[0].previousText).toBe(texts[0]);
    expect(texts[0].signal.aborted).toBe(true);
    change({ revision: 3, captureTime: 1201, capturedAt: 10.09, time: 10.1, jpeg: "Yg==" });
    await tick(120);
    expect(drafts[1].previousText).toBeUndefined();
    const id = camera.seal("α");
    expect(camera.claimDraft(id, "α")).toBe(drafts[1]);
    expect(camera.claimDraft(id, "α")).toBeUndefined();
    camera.discard();
  });

  it("claims only the exact issued text identity when the final precedes the picture", async () => {
    const texts: SpeechHypothesis[] = [];
    const { camera, state, drafts, sample } = fixture(undefined, draft => { texts.push(draft); });
    state.idle = false;
    camera.refresh();
    await tick();
    camera.partial("α");
    const id = camera.seal("α");
    expect(camera.claimDraft("another", "α")).toBeUndefined();
    const claim = camera.claimDraft(id, "α");
    expect(claim).toBe(texts[0]);
    expect(claim).toMatchObject({ app: target.app, pid: target.pid, window: state.window });
    expect(claim).not.toHaveProperty("picture");
    expect(claim?.current()).toBe(true);
    expect(camera.claimDraft(id, "α")).toBeUndefined();
    state.idle = true;
    camera.refresh();
    await tick();
    expect(drafts).toHaveLength(0);
    expect(sample).not.toHaveBeenCalled();
    camera.discard();
    expect(claim?.signal.aborted).toBe(true);
  });

  it.each(["window", "changed final", "unissued correction", "permission"] as const)(
    "rejects a stale text handoff after %s", async cause => {
      const texts: SpeechHypothesis[] = [];
      const { camera, state, change } = fixture(undefined, draft => { texts.push(draft); });
      state.idle = false;
      camera.refresh();
      await tick();
      camera.partial("α");
      switch (cause) {
        case "window": change({ window: ++state.window }); break;
        case "permission": state.allowed = false; camera.checkSurface(); break;
        case "unissued correction": camera.partial("β"); break;
      }
      await tick();
      const final = cause === "changed final" || cause === "unissued correction" ? "β" : "α";
      expect(camera.claimDraft(camera.seal(final), final)).toBeUndefined();
      expect(texts[0].signal.aborted).toBe(true);
      camera.discard();
    },
  );

  it("does not downgrade a missing or unauthorized picture to a text-only request", async () => {
    const textPlan = vi.fn();
    const { camera, state, drafts } = fixture(undefined, textPlan);
    camera.partial("α");
    state.allowed = false;
    camera.refresh();
    await tick(200);
    expect(drafts).toHaveLength(0);
    expect(textPlan).not.toHaveBeenCalled();
  });

  it("plans before a final and hands the exact draft to the final utterance only once", async () => {
    const input = transcriptInput();
    const pcm = vi.spyOn(input, "push");
    const { camera, drafts, state, locate } = fixture(input);
    camera.refresh();
    camera.push(Buffer.alloc(1280, 10));
    camera.partial("α");
    await tick();
    const [draft] = drafts;
    expect(draft).toMatchObject({ app: target.app, instruction: "α", inputRevision: 4,
      picture: { pid: target.pid, window: 42, generation: 1, revision: 2 } });
    expect(draft.current()).toBe(true);
    expect(camera.claimDraft(undefined, "α")).toBeUndefined();
    expect(pcm).not.toHaveBeenCalled();
    expect(locate).not.toHaveBeenCalled();
    const id = camera.seal(" α ");
    expect(isTranscriptID(id)).toBe(true);
    expect(camera.claimDraft("unrelated", "α")).toBeUndefined();
    state.idle = false;
    expect(camera.claimDraft(id, "α")).toBe(draft);
    expect(camera.claimDraft(id, "α")).toBeUndefined();
    expect(draft.current()).toBe(true);
    camera.discard();
    expect(draft.signal.aborted).toBe(true);
    expect(input.seal("α")).toBeUndefined();
  });

  it("retains the latest partial until the previous dispatch releases the screen", async () => {
    const input = { push: vi.fn(), frame: vi.fn(), seal: () => "native", discard: vi.fn() };
    const { camera, state, drafts, sample } = fixture(input);
    state.idle = false;
    camera.refresh();
    camera.push(Buffer.alloc(1280, 7));
    camera.partial("α");
    camera.partial("β");
    await tick();
    expect(input.push).toHaveBeenCalledOnce();
    expect(sample).not.toHaveBeenCalled();
    expect(drafts).toHaveLength(0);
    state.idle = true;
    camera.refresh();
    await tick();
    expect(drafts.map(d => d.instruction)).toEqual(["β"]);
    expect(input.frame).toHaveBeenCalledOnce();
    expect(camera.seal("β")).toBe("native");
    expect(camera.claimDraft("native", "β")).toBe(drafts[0]);
    camera.discard();
  });

  it("retains a draft across warm refreshes while the original picture remains authorized", async () => {
    const { camera, drafts, change } = fixture();
    camera.refresh();
    camera.partial("α");
    await tick();
    const [first] = drafts;
    for (const clock of [1201, 1202]) {
      change({ captureTime: clock, time: 10.2, capturedAt: 10.18 });
      camera.refresh();
      await tick(120);
      expect(drafts).toHaveLength(1);
      expect(first.current()).toBe(true);
      expect(first.signal.aborted).toBe(false);
    }
    change({ retiredCaptureTime: first.picture.captureTime, captureTime: 1203, time: 10.3, capturedAt: 10.29 });
    expect(first.signal.aborted).toBe(true);
    await tick(120);
    expect(drafts).toHaveLength(2);
    expect(drafts[1].picture.captureTime).toBe(1203);
    expect(camera.claimDraft(camera.seal("α"), "α")).toBe(drafts[1]);
    camera.discard();
  });

  it("does not reuse identical pixels across physical input or a capture generation", async () => {
    const { camera, drafts, change } = fixture();
    camera.refresh();
    camera.partial("α");
    await tick();
    change({ inputRevision: 5, motionAt: 10, inputAt: 10, captureTime: 1201, capturedAt: 10.09, time: 10.1 });
    camera.refresh();
    await tick(120);
    expect(drafts[0].signal.aborted).toBe(true);
    expect(drafts[1].inputRevision).toBe(5);
    change({ generation: 2, captureTime: 1202, capturedAt: 10.19, time: 10.2 });
    await tick(120);
    expect(drafts[1].signal.aborted).toBe(true);
    expect(drafts[2].picture.generation).toBe(2);
    camera.discard();
  });

  it("revokes on each correction and new image, never reviving a prior version", async () => {
    const { camera, drafts, change } = fixture();
    camera.refresh();
    camera.partial("α");
    await tick();
    camera.partial("β");
    expect(drafts[0].current()).toBe(false);
    expect(drafts[0].signal.aborted).toBe(false);
    camera.partial("γ");
    camera.partial("α");
    await tick(100);
    expect(drafts[0].signal.aborted).toBe(true);
    expect(drafts).toHaveLength(2);
    expect(drafts[1].version).toBeGreaterThan(drafts[0].version);
    expect(drafts[1].utterance).toBe(drafts[0].utterance);
    change({ revision: 3, captureTime: 1201, capturedAt: 10.09, time: 10.1, jpeg: "Yg==" });
    expect(drafts[1].current()).toBe(false);
    expect(drafts[1].signal.aborted).toBe(false);
    await tick(130);
    expect(drafts[1].signal.aborted).toBe(true);
    expect(drafts[2].picture.image).toBe("data:image/jpeg;base64,Yg==");
    camera.resume(true);
    expect(drafts[2].signal.aborted).toBe(true);
    await tick(300);
    expect(drafts).toHaveLength(3);
    camera.discard();
  });

  it("keeps a superseded transport only up to the synchronous handoff after reauthorization", async () => {
    const events: string[] = [];
    const { camera, drafts, screenAccess } = fixture(undefined, undefined, draft => {
      events.push("offer " + draft.instruction);
      draft.signal.addEventListener("abort", () => {
        events.push("abort " + draft.instruction);
        queueMicrotask(() => events.push("next microtask"));
      });
    });
    camera.refresh();
    camera.partial("α");
    await tick();
    let release!: () => void;
    screenAccess.mockImplementationOnce(() => new Promise<boolean>(resolve => { release = () => resolve(true); }));
    camera.partial("β");
    await tick(180);
    expect(drafts[0].current()).toBe(false);
    expect(events).toEqual(["offer α"]);
    release();
    await tick();
    expect(events).toEqual(["offer α", "abort α", "offer β", "next microtask"]);
    expect(drafts[1].current()).toBe(true);
    camera.discard();
  });

  it("coalesces sustained transcript revisions without waiting for silence", async () => {
    const { camera, drafts } = fixture();
    camera.refresh();
    camera.partial("0");
    await tick();
    for (let i = 1; i <= 30; i++) {
      camera.partial(String(i));
      await tick(10);
    }
    expect(drafts.map(d => d.instruction)).toEqual(["0", "10", "20", "30"]);
    expect(drafts.slice(0, -1).every(d => !d.current() && d.signal.aborted)).toBe(true);
    expect(camera.claimDraft(camera.seal("30"), "30")).toBe(drafts.at(-1));
    camera.discard();
  });

  it("keeps offering the newest authorized picture while notices arrive faster than capture", async () => {
    const { camera, drafts, change } = fixture();
    camera.refresh();
    camera.partial("α");
    await tick();
    for (let n = 1; n <= 30; n++) {
      change({ revision: n + 2, captureTime: n + 1200, time: 10 + n / 100, capturedAt: 9.99 + n / 100,
        jpeg: Buffer.from(String(n)).toString("base64") });
      expect(drafts.at(-1)?.current()).toBe(false);
      await tick(10);
    }
    expect(drafts.map(d => d.picture.revision)).toEqual([2, 12, 22, 32]);
    expect(drafts.slice(0, -1).every(d => !d.current() && d.signal.aborted)).toBe(true);
    expect(camera.claimDraft(camera.seal("α"), "α")).toBe(drafts.at(-1));
    camera.discard();
  });

  it.each(["seal", "window", "blank", "input", "revocation", "stop"] as const)(
    "hard cancels a superseded transport on %s before its successor starts", async cause => {
      const { camera, state, drafts, change } = fixture();
      camera.refresh();
      camera.partial("α");
      await tick();
      camera.partial("β");
      expect(drafts[0].current()).toBe(false);
      expect(drafts[0].signal.aborted).toBe(false);
      switch (cause) {
        case "seal": expect(camera.claimDraft(camera.seal("β"), "β")).toBeUndefined(); break;
        case "window": change({ window: ++state.window }); break;
        case "blank": camera.partial(""); break;
        case "input": change({ inputRevision: 5, inputAt: 10, keyAt: 10, keysDown: true }); break;
        case "revocation": state.allowed = false; camera.checkSurface(); await tick(); break;
        case "stop": camera.discard(); break;
      }
      expect(drafts[0].signal.aborted).toBe(true);
      await tick(200);
      expect(drafts).toHaveLength(1);
      camera.discard();
    },
  );

  it.each(["mute", "permission", "launch", "window", "input", "withdraw", "final", "discard"] as const)(
    "cannot reuse an utterance after %s", async cause => {
      const { camera, drafts, state, change } = fixture();
      camera.partial("α");
      camera.refresh();
      await tick();
      const [draft] = drafts;
      let id: string | undefined;
      switch (cause) {
        case "mute": state.listening = false; camera.checkSurface(); break;
        case "permission": state.allowed = false; camera.checkSurface(); break;
        case "launch": state.launch++; camera.checkSurface(); break;
        case "window": change({ window: ++state.window }); break;
        case "input": change({ inputRevision: 5, keyAt: 10, inputAt: 10, keysDown: true }); break;
        case "withdraw": camera.partial(""); break;
        case "final": id = camera.seal("β"); break;
        case "discard": camera.discard(); break;
      }
      await tick();
      expect(draft.signal.aborted).toBe(true);
      state.listening = state.allowed = true;
      expect(draft.current()).toBe(false);
      expect(camera.claimDraft(id ?? camera.seal("α"), "α")).toBeUndefined();
      camera.discard();
    },
  );

  it("ignores a late screenAccess after withdrawal and silence never promotes a partial", async () => {
    const { camera, drafts, screenAccess } = fixture();
    camera.refresh();
    await tick();
    let resolve!: (ok: boolean) => void;
    screenAccess.mockImplementationOnce(() => new Promise<boolean>(done => { resolve = done; }));
    camera.partial("α");
    camera.partial("");
    resolve(true);
    await tick(500);
    expect(drafts).toHaveLength(0);
    camera.discard();
    camera.refresh();
    camera.partial("β");
    await tick();
    expect(camera.seal("β")).toBeUndefined();
    expect(drafts).toHaveLength(0);
  });

  it("binds only the recognizer final through LiveVoice and retires callbacks at mute", async () => {
    const { camera, drafts } = fixture();
    let receive!: (event: SpeechClientEvent) => void;
    let adopted: SpeechHypothesis | undefined;
    const submit = vi.fn(async (text: string, _voice?: boolean, id?: string) => {
      adopted = camera.claimDraft(id, text);
    });
    const voice = new LiveVoice({
      onEvent(fn) { receive = fn; return () => {}; },
      onSessionInvalidated: () => () => {}, start: async () => ({ ok: true, ready: true }),
      cancel() {}, pushAudio() {}, stop: async () => ({ ok: true, text: "" }),
    }, { prime() {}, voiceBegan() {}, stop() {}, listening() {}, submit,
      partial(text) { camera.partial(text); } }, () => {}, () => { camera.refresh(); return camera; });
    await voice.start("local");
    voice.push(new Uint8Array(1280).fill(10));
    voice.push(new Uint8Array(1280).fill(10));
    receive({ type: "partial", text: "α" });
    await tick(500);
    expect(drafts).toHaveLength(1);
    expect(submit).not.toHaveBeenCalled();
    receive({ type: "partial", text: "β" });
    await tick();
    expect(drafts[0].signal.aborted).toBe(true);
    receive({ type: "final", text: "β" });
    await tick(200);
    expect(adopted).toBe(drafts[1]);
    expect(submit).toHaveBeenCalledOnce();
    voice.end();
    receive({ type: "final", text: "α" });
    await tick(500);
    expect(submit).toHaveBeenCalledOnce();
    voice.dispose();
  });

  it("does not reactivate a delayed prefix after a second confirmed onset", async () => {
    const { camera, drafts } = fixture();
    let receive!: (event: SpeechClientEvent) => void;
    const submit = vi.fn(async () => {});
    const voice = new LiveVoice({
      onEvent(fn) { receive = fn; return () => {}; },
      onSessionInvalidated: () => () => {}, start: async () => ({ ok: true, ready: true }),
      cancel() {}, pushAudio() {}, stop: async () => ({ ok: true, text: "" }),
    }, { prime() {}, voiceBegan() {}, stop() {}, listening() {}, submit,
      partial(text) { camera.partial(text); } }, () => {}, () => { camera.refresh(); return camera; });
    await voice.start("local");
    const pair = (energy: number) => {
      voice.push(new Uint8Array(1280).fill(energy));
      voice.push(new Uint8Array(1280).fill(energy));
    };
    pair(10);
    receive({ type: "partial", text: "α" });
    await tick();
    pair(0);
    pair(10);
    expect(drafts[0].signal.aborted).toBe(true);
    receive({ type: "partial", text: "α" });
    await tick(300);
    receive({ type: "final", text: "α " });
    await tick(300);
    expect(drafts).toHaveLength(1);
    expect(submit).not.toHaveBeenCalled();
    receive({ type: "partial", text: "β" });
    await tick();
    expect(drafts.map(d => d.instruction)).toEqual(["α", "α β"]);
    voice.end();
    expect(drafts[1].signal.aborted).toBe(true);
    voice.dispose();
  });
});
