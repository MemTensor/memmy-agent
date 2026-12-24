import { afterEach, describe, expect, it, vi } from "vitest";
import { defaults } from "../src/main/side-dive/contract.js";
import { SideDiveSession } from "../src/main/side-dive/session.js";
import { displayPlanner } from "../src/main/side-dive/display-planner.js";
import type { DesktopObservation } from "../src/main/side-dive/desktop-vision.js";
import type { DisplayPort, DisplayResult } from "../src/main/side-dive/display-input.js";
import type { ManagedChatConnection } from "../src/main/model-platform/managed-model.js";

const sessions: SideDiveSession[] = [];
afterEach(() => { for (const s of sessions.splice(0)) s.close(); });

function answer(raw: object) {
  return Response.json({ choices: [{ message: { content: JSON.stringify(raw) }, finish_reason: "stop" }] });
}
const head = "Select the left item";
const text = head + ", then select the middle and right items";
const go = { op: "click", x: 60, y: 50, independent: true };
const finish = { op: "assess", remaining: [], basis: ["view"], text: "Checked" };
const batch = { op: "batch", verify: true, steps: [
  { op: "click", x: 180, y: 50 }, { op: "click", x: 300, y: 50 },
] };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

async function open(early: () => Response | Promise<Response> = () => answer(go)) {
  let revision = 0;
  const env = { current: true, frame: "view", user: 1, before: async () => {}, after: async () => {},
    result: "sent" as DisplayResult["dispatch"], throwAfter: false, owner: true, changed: false, thinking: false };
  const received: number[] = [], sent: string[] = [];
  const next = vi.fn(async (): Promise<DesktopObservation> => {
    const layout: DesktopObservation["layout"] = {
      activeDisplayID: 7, generation: 1, revision: ++revision, captureTime: revision * 100,
      topology: 2, size: [400, 300], displays: [{ displayID: 7, available: true, role: "main",
        bounds: [0, 0, 400, 300], imageRect: [0, 0, 400, 300], captureTime: revision * 100 }],
    };
    const image = env.frame;
    return { image, layout, current: () => env.current, currentLayout: () => layout,
      controlHints: [["button", 60, 50, 34, 20]], unchanged: other => other.image === image,
      boundary: { keysDown: false, buttonsDown: false, inputRevision: env.user } };
  });
  const requests: { inputSource?: string; proposedAction?: string; request: string; speechPrefix?: string;
    previous?: { result: string; speechTarget?: string }[]; receipts?: Record<string, number> }[] = [];
  const signals: AbortSignal[] = [];
  const chat: ManagedChatConnection = {
    async completions(messages, _fast, signal) {
      const [, user] = messages as { content: { text: string }[] }[];
      const request = JSON.parse(user.content[0].text);
      requests.push(request);
      signals.push(signal);
      if (request.inputSource === "live_speech") return early();
      if (request.proposedAction) return answer(finish);
      if (env.changed) return answer({ op: "done", basis: ["view"], text: "No more actions" });
      if (requests.length > 6) throw Error("unexpected extra model call");
      return answer(batch);
    },
  };
  const execute: DisplayPort["execute"] = async (mapped, view, signal, id, _review, authorize) => {
    await env.before();
    if (signal.aborted || !authorize()) return { dispatch: "not_sent", reason: "changed" };
    received.push(mapped.input.x!);
    sent.push(id);
    await env.after();
    if (env.throwAfter) throw Error("receiver disconnected");
    return { dispatch: env.result, afterMs: view.layout.captureTime + 2 };
  };
  const submitted = vi.fn();
  const session = new SideDiveSession({
    submitted, plan: displayPlanner(async () => chat), speechChat: () => env.owner ? chat : undefined,
    reviewDisplayResult: true, display: { next, execute },
    feed: { watch: vi.fn(), sample: vi.fn(), active: vi.fn(), clear() {} },
    current: () => true, preferences: () => ({ ...defaults, connection: "chat", thinkingEnabled: env.thinking }),
    en: true, changed() {}, draw() {},
  });
  sessions.push(session);
  session.listening(true);
  const input = session.openSpeech("microphone")!;
  input.push(Buffer.alloc(1280));
  await tick();
  const update = (s: string) => input.liveTranscript!(s, () => true);
  const submit = async (s = text) => session.submit(s, true, input.seal(s));
  update(head);
  return { input, session, env, next, update, submitted, submit, requests, received, sent, signals };
}

describe("live chat navigation and sealed batch share one desktop ledger", () => {
  it("delivers one independently authorized input before seal, then executes the rest as a batch", async () => {
    const t = await open();
    expect(t.requests).toHaveLength(0);
    t.update(text);
    await tick();
    expect(t.received).toEqual([60]);
    expect(t.submitted).not.toHaveBeenCalled();
    t.update(text);
    t.update(text + " in order");
    await tick();
    expect(t.received).toEqual([60]);
    await t.submit(text + " in order.");
    expect(t.submitted).toHaveBeenCalledExactlyOnceWith(t.sent[0], text + " in order.");
    expect(t.requests[0].speechPrefix).toBe(head);
    expect(t.requests[1].previous?.[0]).toMatchObject({ result: "sent", speechTarget: head });
    expect(t.requests[1].receipts).toEqual({ click: 1 });
    expect(t.received).toEqual([60, 180, 300]);
    expect(t.sent).toEqual([t.sent[0], t.sent[0], t.sent[0]]);
    expect(t.requests.at(-1)?.receipts).toEqual({ click: 3 });
    expect(t.requests).toHaveLength(3);
  });

  it.each([{}, { op: "wait" }, { ...go, independent: false }, { ...go, confirm: "Proceed?" },
    { ...go, grid: [200, 100] }, { ...go, modifiers: ["command"] }, { ...batch, independent: true },
    { ...go, count: 2 }, { ...go, button: "right" },
    { op: "key", key: "Enter", independent: true }, { op: "type", text: "literal", independent: true },
    { op: "open_app", name: "Notes" }, { op: "click", at: "old", independent: true },
  ])("does not spend provisional input for %j", async raw => {
    const t = await open(() => answer(raw));
    t.update(text);
    await tick();
    expect(t.received).toEqual([]);
    expect(t.submitted).not.toHaveBeenCalled();
  });

  it.each(["append", "replace", "withdraw", "cancel", "menu", "account", "rise", "display", "mute",
    "takeover", "preferences"] as const)(
    "revokes the reservation during receiver preflight on %s", async why => {
    const t = await open(), wait = Promise.withResolvers<void>();
    const ready = vi.fn();
    t.env.before = async () => { ready(); await wait.promise; };
    t.update(text);
    await tick();
    expect(ready).toHaveBeenCalledOnce();
    if (why === "append") t.update(text + ", actually stop");
    if (why === "replace") t.update("Choose something else");
    if (why === "withdraw") t.input.discard();
    if (why === "cancel") t.session.stop("task");
    if (why === "menu") t.session.menu(true);
    if (why === "account") t.env.owner = false;
    if (why === "rise") t.input.resume?.();
    if (why === "display") t.env.current = false;
    if (why === "mute") t.session.listening(false);
    if (why === "takeover") t.session.input("key");
    if (why === "preferences") t.env.thinking = true;
    wait.resolve();
    await tick();
    expect(t.received).toEqual([]);
  });

  it("retires a reservation without waiting for an uncooperative receiver to return", async () => {
    const t = await open(), wait = Promise.withResolvers<void>();
    t.env.before = () => wait.promise;
    t.update(text);
    await tick();
    t.env.changed = true;
    const submitting = t.submit("Please stop.");
    try {
      await tick();
      expect(t.requests[1].request).toBe("Please stop.");
      expect(t.requests[1].receipts).toEqual({});
    } finally { wait.resolve(); }
    await submitting;
    expect(t.received).toEqual([]);
  });

  it("spends at most one speculative call as the recognizer revises a clause", async () => {
    const pending = Promise.withResolvers<Response>();
    const t = await open(() => pending.promise);
    t.update(head + ", ");
    t.update(head + ", th");
    await tick();
    expect(t.requests).toEqual([]);
    t.update(text);
    await tick();
    t.update(text + ", first");
    t.update(text + ", first check");
    t.update(text + ", first check whether");
    expect(t.signals[0].aborted).toBe(true);
    pending.resolve(answer(go));
    await tick();
    expect(t.requests).toHaveLength(1);
    expect(t.received).toEqual([]);
  });

  it("never silently starts over if manual input takes over during delivery", async () => {
    const t = await open(), wait = Promise.withResolvers<void>();
    t.env.after = () => wait.promise;
    t.update(text);
    await tick();
    expect(t.input.ownsDelivery).toBe(true);
    const submitting = t.submit();
    t.session.input("motion");
    wait.resolve();
    await submitting;
    expect(t.received).toEqual([60]);
    expect(t.submitted).not.toHaveBeenCalled();
  });

  it("does not borrow the onset screen after a user change", async () => {
    const t = await open();
    t.env.user++;
    t.update(text);
    await tick();
    expect(t.requests).toHaveLength(0);
    expect(t.received).toEqual([]);
  });

  it("does not let an abandoned HTTP read hold up the final or spend a late action", async () => {
    const pending = Promise.withResolvers<Response>();
    const t = await open(() => pending.promise);
    t.update(text);
    await tick();
    t.env.changed = true;
    await t.submit("I was quoting an instruction. Don't do it.");
    expect(t.signals[0].aborted).toBe(true);
    pending.resolve(answer(go));
    await tick();
    expect(t.received).toEqual([]);
    expect(t.session.state.reply?.text).toBe("Checked");
  });

  it("hands over a real admitted receipt before reconciling a cancellation, without retrying it", async () => {
    const pending = Promise.withResolvers<void>();
    const t = await open();
    t.env.after = () => pending.promise;
    t.update(text);
    await tick();
    expect(t.received).toEqual([60]);
    t.env.changed = true;
    const corrected = text + ", stop there.";
    const submitting = t.submit(corrected);
    await tick();
    expect(t.requests).toHaveLength(1);
    pending.resolve();
    await submitting;
    expect(t.requests[1]).toMatchObject({ request: corrected, receipts: { click: 1 } });
    expect(t.received).toEqual([60]);
  });

  it.each(["throw", "uncertain"])("never replays an input whose delivery is unknown (%s)", async failure => {
    const t = await open();
    t.env.throwAfter = failure === "throw";
    t.env.result = "uncertain";
    t.update(text);
    await tick();
    await t.submit();
    expect(t.requests).toHaveLength(1);
    expect(t.received).toEqual([60]);
    expect(t.session.state.reply?.text).not.toBe("Checked");
  });
});
