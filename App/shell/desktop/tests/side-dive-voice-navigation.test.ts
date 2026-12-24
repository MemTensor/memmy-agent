import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaults } from "../src/main/side-dive/contract.js";
import type { DesktopInput, DisplayPort } from "../src/main/side-dive/display-input.js";
import type { DesktopObservation } from "../src/main/side-dive/desktop-vision.js";
import type { VoiceItem } from "../src/main/model-platform/qwen-live.js";
import { SideDiveSession } from "../src/main/side-dive/session.js";
import type { ChooseNavigation } from "../src/main/side-dive/voice-navigation.js";

const cleanup: (() => void)[] = [];
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
  vi.useRealTimers();
});

// Real speech ownership, observation mapping and dispatch tickets. The
// reader and receiver are local. No device, app or microphone is opened.
function conversation(choose: ChooseNavigation, atReceiver?: () => void) {
  const delivered: DesktopInput[] = [];
  const life = new AbortController();
  let revision = 0;
  const display: DisplayPort = {
    async next() {
      const captureTime = ++revision * 10;
      const layout: DesktopObservation["layout"] = {
        activeDisplayID: 1, generation: 1, revision, captureTime, size: [640, 480],
        displays: [{ displayID: 1, role: "main", available: true, imageRect: [0, 0, 640, 480],
          bounds: [0, 0, 640, 480], captureTime }],
      };
      return { layout, image: "frame", current: () => true, currentLayout: () => layout,
        boundary: { inputRevision: 1, buttonsDown: false, keysDown: false } };
    },
    async execute({ input }, view, _signal, _trace, _review, authorize) {
      atReceiver?.();
      if (!authorize()) return { dispatch: "not_sent" };
      delivered.push(input);
      return { dispatch: "sent", afterMs: view.layout.captureTime + 1 };
    },
  };
  const panel = new SideDiveSession({
    display, chooseNavigation: choose, preferences: () => defaults, en: true, draw() {}, changed() {},
    feed: { clear() {}, async active() { return undefined; }, async watch() { return undefined; },
      async sample() { return undefined; } },
    async *plan() { yield { displayCommand: { op: "move", x: 25, y: 48 } }; },
  });
  panel.listening(true);
  cleanup.push(() => { life.abort(); panel.close(); });
  return { delivered, utterance(utterance: number) {
    const speech = new AbortController();
    const item: VoiceItem = { channel: "test", utterance, observedAtMs: Date.now() };
    const send = (text: string, stable = text.length) =>
      panel.voiceDraft({ item, text, stable, signal: speech.signal }, life.signal);
    return { send, end: () => speech.abort(), item };
  } };
}

describe("speech delivery identity", () => {
  it.each(["Q P R", "一  二!", "N.A.", "À moi", "مستند ٢"])(
    "keeps %s intact and accepts an intentional repeat in another utterance", async target => {
      const text = "Select " + target;
      const choose = vi.fn<ChooseNavigation>(async () => ({ mode: "open_app", target }));
      const ui = conversation(choose);
      const first = ui.utterance(1);
      first.send(text);
      await vi.advanceTimersByTimeAsync(150);
      first.send(text);
      await vi.advanceTimersByTimeAsync(150);
      expect(ui.delivered.map(input => input.name)).toEqual([target]);
      first.end();
      const second = ui.utterance(2);
      second.send(text);
      first.send(text);
      await vi.advanceTimersByTimeAsync(150);
      expect(ui.delivered.map(input => input.name)).toEqual([target, target]);
      expect(choose.mock.calls.map(([draft]) => [draft.item.utterance, draft.text])).toEqual([[1, text], [2, text]]);
    });

  it.each(["A & B!", "N.A.", "Q P  R。"])("keeps the model-reported boundaries of two identical %s clauses", async target => {
    const first = "Point at " + target;
    const full = first + " " + first;
    const choose = vi.fn<ChooseNavigation>()
      .mockResolvedValueOnce({ mode: "point", target, through: first })
      .mockResolvedValueOnce({ mode: "point", target });
    const ui = conversation(choose);
    const speech = ui.utterance(1);
    speech.send(full);
    await vi.advanceTimersByTimeAsync(360);
    expect(choose.mock.calls.map(([draft]) => draft.handled)).toEqual([undefined, first]);
    expect(ui.delivered.map(row => row.action)).toEqual(["move", "move"]);
    speech.send(full);
    await vi.advanceTimersByTimeAsync(180);
    expect(ui.delivered).toHaveLength(2);
  });

  it("keeps the same reader while the provider appends words to a pending decision", async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    let next: ReturnType<NonNullable<Parameters<ChooseNavigation>[0]["latest"]>>;
    const choose = vi.fn<ChooseNavigation>().mockImplementationOnce(async draft => {
      await pending;
      next = draft.latest?.();
      return { mode: "listen" };
    }).mockResolvedValueOnce({ mode: "point", target: "Q R  S" });
    const ui = conversation(choose);
    const speech = ui.utterance(1);
    speech.send("Move to Q");
    await vi.advanceTimersByTimeAsync(120);
    speech.send("Move to Q R  S");
    finish();
    await vi.advanceTimersByTimeAsync(180);
    expect(choose).toHaveBeenCalledTimes(2);
    expect(next?.text).toBe("Move to Q R  S");
    expect(next?.item).toBe(speech.item);
    expect(next?.signal).toBe(choose.mock.calls[0][0].signal);
    expect(ui.delivered.map(input => input.action)).toEqual(["move"]);
  });

  it("lets the reader change the decision for the same words in different events", async () => {
    const choose = vi.fn<ChooseNavigation>().mockResolvedValueOnce({ mode: "listen" })
      .mockResolvedValueOnce({ mode: "point", target: "Delta" });
    const ui = conversation(choose);
    const first = ui.utterance(1);
    first.send("Delta");
    await vi.advanceTimersByTimeAsync(120);
    first.end();
    expect(ui.delivered).toEqual([]);
    ui.utterance(2).send("Delta");
    await vi.advanceTimersByTimeAsync(120);
    expect(ui.delivered.map(row => row.action)).toEqual(["move"]);
  });

  it.each(["withdrawn", "failed", "outcome", "ended"] as const)(
    "checks ownership again at the receiver after %s", async mode => {
      const ui = conversation(async () => ({ mode: "open_app", target: "Field" }), () => {
        if (mode === "ended") return speech.end();
        if (mode === "outcome") speech.item.outcome = "delegate";
        else speech.item[mode] = true;
      });
      const speech = ui.utterance(1);
      speech.send("Open Field");
      await vi.advanceTimersByTimeAsync(200);
      expect(ui.delivered).toEqual([]);
    });
});
