import { afterEach, describe, expect, it, vi } from "vitest";
import type { ManagedChatConnection } from "../src/main/model-platform/managed-model.js";
import { defaults } from "../src/main/side-dive/contract.js";
import type { DesktopObservation } from "../src/main/side-dive/desktop-vision.js";
import type { DisplayPort } from "../src/main/side-dive/display-input.js";
import { displayPlanner } from "../src/main/side-dive/display-planner.js";
import { SideDiveSession } from "../src/main/side-dive/session.js";
import { ChatSpeech } from "../src/main/side-dive/chat-speech.js";
import { ModelError } from "../src/main/side-dive/model-protocol.js";

const sessions: SideDiveSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
  vi.useRealTimers();
});

const phrase = "Choose the current control";
const done = { op: "done", basis: ["view"], text: "Checked" };
function reply(command: object) {
  return Response.json({ choices: [{ message: { content: JSON.stringify(command) }, finish_reason: "stop" }] });
}

function fixture(script?: readonly object[]) {
  const screen = { image: "first image", user: 4 as number | undefined, pressed: false, generation: 1, topology: 2,
    center: 75, current: true, enabled: true, fast: true, instructions: "", failRead: false, rejectSize: 0 };
  let revision = 0;
  const next = vi.fn(async (): Promise<DesktopObservation> => {
    const layout: DesktopObservation["layout"] = {
      activeDisplayID: 7, generation: screen.generation, revision: ++revision, captureTime: revision * 100,
      topology: screen.topology, size: [400, 300], displays: [{ displayID: 7, available: true, role: "main",
        bounds: [0, 0, 800, 600], imageRect: [0, 0, 400, 300], captureTime: revision * 100 }],
    };
    const image = screen.image;
    return {
      layout, image, current: () => screen.current, currentLayout: () => layout,
      controlHints: [["button", screen.center, 50, 42, 20]],
      boundary: { keysDown: screen.pressed, buttonsDown: false, inputRevision: screen.user },
      unchanged: other => other.image === image,
    };
  });
  const submitted = vi.fn();
  const inputs: string[] = [];
  const execute: DisplayPort["execute"] = async (mapped, view, _signal, id, _review, authorize) => {
    expect(id).toBe(submitted.mock.lastCall?.[0]);
    expect(authorize()).toBe(true);
    inputs.push(mapped.input.action);
    return { dispatch: "sent", afterMs: view.layout.captureTime + 5 };
  };
  const responses: Response[] = [];
  const pictures: string[][] = [];
  const signals: AbortSignal[] = [];
  const packets: { request: string; controlHints: unknown[][]; inputSource?: string; proposedAction?: string;
    decision?: { phase: string; basisOptions: string[] } }[] = [];
  const send: ManagedChatConnection["completions"] = async (messages, _fast, signal) => {
    const [, user] = messages as { content: { text: string; image_url?: { url: string } }[] }[];
    pictures.push(user.content.flatMap(p => p.image_url ? [p.image_url.url] : []));
    const request = JSON.parse(user.content[0].text);
    packets.push(request);
    signals.push(signal);
    // A discarded preview deliberately proposes a real input. No part of
    // its body may reach the decoder when the confirmed request differs.
    if (screen.failRead) throw new Error("no headers yet");
    if (packets.length <= screen.rejectSize) throw new ModelError("size");
    const command = packets.length === 1 + screen.rejectSize
      ? { op: "click", at: request.controlHints[0][5] } : done;
    const response = reply(script?.[packets.length - 1] ?? command);
    responses.push(response);
    return response;
  };
  const chat: ManagedChatConnection = { completions: send };
  let model = chat;
  const plan = displayPlanner(async () => model);
  const session = new SideDiveSession({
    submitted, plan, speechChat: () => screen.enabled ? model : undefined, reviewDisplayResult: !!script,
    display: { next, execute },
    feed: { watch: vi.fn(), sample: vi.fn(), active: vi.fn(), clear() {} },
    en: true, changed() {}, draw() {}, current: () => true,
    preferences: () => ({ ...defaults, connection: "chat", thinkingEnabled: !screen.fast, instructions: screen.instructions }),
  });
  sessions.push(session);
  session.listening(true);
  const input = session.openSpeech("microphone")!;
  const preview = async (text = phrase) => {
    input.prepareTranscript!(text, "quiet");
    await Promise.resolve();
    await Promise.resolve();
  };
  const confirm = async (text = phrase, fromVoice = true, id = input.seal(text)) => {
    await session.submit(text, fromVoice, id);
  };
  return { session, input, next, submitted, preview, confirm, packets, pictures, signals, responses, inputs, screen,
    replace: () => { model = { completions: send }; } };
}

describe("speech and stateless desktop planning", () => {
  const checked = { op: "assess", remaining: [], basis: ["view"], text: "Checked" };
  const point = { op: "move", x: 75, y: 50 };
  const press = { op: "click", x: 75, y: 50 };

  it("retires the unsent part of a batch when speech changes the task between two inputs", async () => {
    const t = fixture([{ op: "batch", steps: [point, press], verify: true },
      { relation: "change_steps" }, { op: "type", text: "new", verify: true }, checked]);
    const next = t.next.getMockImplementation()!;
    const amendment = "Skip the click and enter the new text.";
    let interrupted = false;
    t.next.mockImplementation(async () => {
      if (!interrupted && t.inputs.length === 1) {
        interrupted = true;
        t.session.voiceBegan();
        t.session.partial(amendment);
      }
      return next();
    });
    const pending = t.session.submit(phrase);
    await vi.waitFor(() => expect(interrupted).toBe(true));
    expect(t.inputs).toEqual(["move"]);
    await t.session.submit(amendment, true);
    await pending;
    expect(t.packets[1]).toMatchObject({ active: phrase, spoken: amendment, recent: [{ op: "move", result: "sent" }] });
    expect(t.inputs).toEqual(["move", "type"]);
    expect(t.session.state.reply?.text).toBe("Checked");
  });

  it("ignores an echoed HTTP response format tag without a repair round trip", async () => {
    const t = fixture([{ ...press, type: "json_object", verify: true }, { ...checked, type: "json_object" }]);
    await t.session.submit(phrase);
    expect(t.inputs).toEqual(["click"]);
    expect(t.packets).toHaveLength(2);
    expect(t.session.state.reply?.text).toBe("Checked");
  });

  it("never infers an operation or drops extra command parameters along with an HTTP format tag", async () => {
    const t = fixture([{ ...press, type: "json_object", extra: true },
      { type: "json_object", text: "No op specified" }, done, checked]);
    await t.session.submit(phrase);
    expect(t.inputs).toEqual([]);
    expect(t.packets).toHaveLength(4);
    expect(t.session.state.reply?.text).toBe("Checked");
  });

  it("keeps a review hypothesis separate from observed facts and finished turns", async () => {
    const hypothesis = "Unverified outcome";
    const remaining = [hypothesis, "Check the other outcome"];
    const t = fixture([{ ...point, note: "Visible control", verify: true }, { op: "assess", remaining },
      { ...press, verify: true }, checked, done, checked]);
    await t.session.submit(phrase);
    expect(t.inputs).toEqual(["move", "click"]);
    expect(t.packets[2]).toMatchObject({ openRequirements: remaining, observations: { current: ["Visible control"] } });
    expect(t.packets[3]).toMatchObject({ earlierUnmet: remaining });
    expect(JSON.stringify(t.packets[2]).split(hypothesis)).toHaveLength(2);
    await t.session.submit("What just happened?");
    expect(t.packets[4]).toMatchObject({ history: [{ observations: ["Visible control"] }] });
    expect(JSON.stringify(t.packets[4])).not.toContain(hypothesis);
  });

  it.each([
    { name: "single", first: { ...point, verify: true }, actions: ["move"] },
    { name: "explicit", first: { ...press, verify: true }, actions: ["click"] },
    { name: "batch", first: { op: "batch", steps: [point, press], verify: true }, actions: ["move", "click"] },
  ])("checks the receipt once for a confirmed speech proposal ($name)", async ({ first, actions }) => {
    const t = fixture([first, checked]);
    await t.preview();
    expect(t.inputs).toEqual([]);
    await t.confirm();
    expect(t.inputs).toEqual(actions);
    expect(t.packets.map(p => p.proposedAction)).toEqual([undefined, "verify"]);
    expect(t.packets[1].decision).toEqual({ phase: "review", basisOptions: ["view", ...actions] });
    expect(t.session.state.reply?.text).toBe("Checked");
  });

  it.each([
    { name: "missing flag", first: point },
    { name: "single", first: { ...point, verify: false } },
    { name: "batch", first: { op: "batch", steps: [point], verify: false } },
    { name: "batch member", first: { op: "batch", steps: [{ ...point, verify: false }] } },
  ])("keeps the operator in control until verification is requested ($name)", async ({ first }) => {
    const t = fixture([first, { ...press, verify: true }, checked]);
    await t.session.submit(phrase);
    expect(t.inputs).toEqual(["move", "click"]);
    expect(t.packets.map(p => p.decision?.phase)).toEqual(["before_input", "after_input", "review"]);
    expect(t.packets[2].proposedAction).toBe("verify");
  });

  it("uses a new observation for work returned by the reviewer, without repeating an input", async () => {
    const t = fixture([{ ...point, verify: true }, { op: "assess", remaining: ["Another action is needed"] },
      { ...press, verify: true }, checked]);
    await t.session.submit(phrase);
    expect(t.packets.map(p => p.decision?.phase)).toEqual(["before_input", "review", "after_input", "review"]);
    expect(t.inputs).toEqual(["move", "click"]);
    expect(t.session.state.phase).toBe("done");
  });

  it("preserves questions and observation-only answers without requiring an action", async () => {
    const t = fixture([done, checked]);
    await t.session.submit("Read the display");
    expect(t.inputs).toEqual([]);
    expect(t.packets.map(p => p.proposedAction)).toEqual([undefined, "done"]);
    const u = fixture([{ op: "ask", text: "Which item?" }]);
    await u.session.submit("Choose one");
    expect(u.inputs).toEqual([]);
    expect(u.packets).toHaveLength(1);
    expect(u.session.state.phase).toBe("waiting");
  });

  it.each([1, 2])("drops optional images only once after %d explicit size rejections", async count => {
    const t = fixture();
    t.input.push(Buffer.alloc(1280));
    await new Promise<void>(resolve => setImmediate(resolve));
    t.screen.image = "Current";
    t.screen.rejectSize = count;
    await t.preview();
    await t.confirm();
    expect(t.pictures[0]).toEqual(["first image", "Current"]);
    expect(t.pictures[1]).toEqual(["Current"]);
    expect(t.submitted).toHaveBeenCalledOnce();
    expect(t.inputs).toEqual(count === 1 ? ["click"] : []);
    if (count === 2) expect(t.packets).toHaveLength(2);
  });

  it("does not resubmit an ordinary oversized decision", async () => {
    const t = fixture();
    t.screen.rejectSize = 1;
    await t.session.submit(phrase);
    expect(t.pictures).toEqual([["first image"]]);
    expect(t.inputs).toEqual([]);
  });

  it.each(["steady", "redrawn", "layout", "user", "model", "retired"] as const)(
    "overlaps recognition with speech, publishing labels only for the exact view (%s)", async change => {
      const t = fixture(), before = await t.next();
      const readVisible = vi.fn(async () => [{ text: "Earlier title", box: [0.15, 0.15, 0.075, 0.03] as [number, number, number, number] }]);
      t.next.mockResolvedValueOnce({ ...before, readVisible });
      for (let i = 0; i < 5; i++) t.input.push(Buffer.alloc(1280));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(readVisible).toHaveBeenCalledOnce();
      expect(t.packets).toHaveLength(0);
      expect(t.submitted).not.toHaveBeenCalled();
      if (change === "redrawn") t.screen.image = "Different content";
      if (change === "layout") t.screen.topology++;
      if (change === "user") t.screen.user = 6;
      if (change === "model") t.replace();
      if (change === "retired") t.input.discard();
      await t.preview();
      if (change === "retired") {
        expect(t.packets).toHaveLength(0);
        return;
      }
      if (change === "redrawn") expect(t.packets).toHaveLength(0);
      await t.confirm();
      expect(t.packets[0].controlHints[0][6]).toEqual(change === "steady" ? ["Earlier title"] : undefined);
      expect(t.pictures[0]).toEqual(change === "redrawn" ? ["first image", "Different content"] : [t.screen.image]);
      expect(t.packets).toHaveLength(2);
      expect(t.inputs).toEqual(["click"]);
    });

  it.each(["unrelated binding", "typed", "user interference", "change display", "account", "menu"] as const)(
    "keeps onset imagery out of a new authority scope: %s", async change => {
      const t = fixture();
      t.input.push(Buffer.alloc(1280));
      await Promise.resolve();
      t.screen.image = "current";
      if (change === "user interference") t.screen.user = 8;
      if (change === "change display") t.screen.topology = 8;
      if (change === "account") t.replace();
      if (change === "menu") { t.session.menu(true); t.session.menu(false); }
      const id = t.input.seal(phrase);
      await t.confirm(phrase, change !== "typed", change === "unrelated binding" ? "transcript:other" : id);
      expect(t.pictures[0]).toEqual(["current"]);
      expect(t.pictures.flat()).not.toContain("first image");
    });

  it("never waits for speech-onset OCR or revives a retired reading", async () => {
    const t = fixture(), before = await t.next();
    let complete!: () => void;
    t.next.mockResolvedValueOnce({ ...before, readVisible: () => new Promise(resolve => {
      complete = () => resolve([{ text: "Late title", box: [0.15, 0.15, 0.075, 0.03] }]);
    }) });
    t.input.push(Buffer.alloc(1280));
    await t.preview();
    const id = t.input.seal(phrase);
    complete();
    await t.confirm(phrase, true, id);
    expect(JSON.stringify(t.packets)).not.toContain("Late title");
    expect(t.inputs).toEqual(["click"]);
  });

  it("keeps the response unread until a matching seal and rechecks live controls before one dispatch", async () => {
    const t = fixture();
    expect(t.input).toBeInstanceOf(ChatSpeech);
    await t.preview();
    await t.preview();
    expect(t.responses).toHaveLength(1);
    expect(t.responses[0].bodyUsed).toBe(false);
    expect(t.inputs).toEqual([]);
    expect(t.submitted).not.toHaveBeenCalled();
    expect(t.session.state.busy).toBe(false);
    expect(t.packets[0]).toMatchObject({ request: phrase, inputSource: "microphone_transcript" });
    const id = t.input.seal(phrase)!;
    expect(t.inputs).toEqual([]);
    await t.confirm(phrase, true, id);
    expect(t.submitted).toHaveBeenCalledExactlyOnceWith((t.input as ChatSpeech).id, phrase);
    expect(t.next.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(t.inputs).toEqual(["click"]);
    expect(t.responses).toHaveLength(2);
    expect(t.session.state.phase).toBe("done");
  });

  it.each(["word", "punctuation", "screen", "input", "generation", "topology", "control",
    "instructions", "thinking", "connection", "resumed", "held", "typed", "binding"] as const)(
    "drops an unconfirmed read after %s changes and plans normally", async change => {
      const t = fixture();
      await t.preview();
      const original = t.signals[0];
      expect(original.aborted).toBe(false);
      let request = phrase;
      switch (change) {
        case "word": request += ", actually leave it as it is"; break;
        case "punctuation": request += "?"; break;
        case "screen": t.screen.image = "other image"; break;
        case "input": t.screen.user = 5; break;
        case "generation": t.screen.generation++; break;
        case "topology": t.screen.topology++; break;
        case "control": t.screen.center++; break;
        case "instructions": t.screen.instructions = "Answer in French"; break;
        case "thinking": t.screen.fast = false; break;
        case "connection": t.replace(); break;
        case "resumed": t.input.resume?.(); break;
        case "held": t.input.awaitingTranscript?.(true); break;
      }
      const id = t.input.seal(request);
      await t.confirm(request, change !== "typed", change === "binding" ? "transcript:unrelated" : id);
      expect(original.aborted).toBe(true);
      expect(t.inputs).toEqual([]);
      expect(t.submitted).toHaveBeenCalledTimes(1);
      expect(t.packets.map(row => row.request)).toEqual([phrase, request]);
      expect(t.session.state.phase).toBe("done");
    });

  it.each(["blank", "withdrawn", "keyboard", "motion", "menu", "stop", "mute", "expiry", "correction"] as const)(
    "releases the pending read without registering a task on %s", async action => {
      vi.useFakeTimers();
      const t = fixture();
      await t.preview();
      switch (action) {
        case "blank": t.input.seal(""); break;
        case "withdrawn": t.input.discard(); break;
        case "keyboard": t.session.input("key"); break;
        case "motion": t.session.input("motion"); break;
        case "menu": t.session.menu(true); break;
        case "stop": t.session.stop(); break;
        case "mute": t.session.listening(false); break;
        case "expiry": await vi.advanceTimersByTimeAsync(3100); break;
        case "correction": t.input.prepareTranscript?.("Actually, wait", "update"); break;
      }
      await Promise.resolve();
      expect(t.signals[0].aborted).toBe(true);
      expect(t.responses[0].bodyUsed).toBe(true);
      expect(t.submitted).not.toHaveBeenCalled();
      expect(t.inputs).toEqual([]);
    });

  it("uses only the replacement picture's labels when the layout changes during recognition", async () => {
    const t = fixture();
    await t.preview();
    t.screen.image = "new arrangement";
    const view = await t.next();
    const readVisible = vi.fn<NonNullable<DesktopObservation["readVisible"]>>(async () => {
      await new Promise<void>(resolve => setImmediate(resolve));
      return [{ text: "Current label", box: [0.15, 0.15, 0.075, 0.03] }];
    });
    t.next.mockResolvedValueOnce({ ...view, readVisible });
    await t.confirm();
    expect(t.signals[0].aborted).toBe(true);
    expect(readVisible).toHaveBeenCalledOnce();
    expect(t.packets[1].controlHints[0][6]).toEqual(["Current label"]);
    expect(t.inputs).toEqual([]);
  });

  it("uses the exact recognizer final even when a predicted terminal mark is wrong", async () => {
    const t = fixture();
    await t.preview("撤回");
    await t.confirm("撤回");
    expect(t.packets.map(row => row.request)).toEqual(["撤回。", "撤回"]);
    expect(t.inputs).toEqual([]);
  });

  it("lets an unavailable read fail before submission without losing the confirmed turn", async () => {
    const t = fixture();
    t.screen.failRead = true;
    await t.preview();
    expect(t.submitted).not.toHaveBeenCalled();
    expect(t.signals[0].aborted).toBe(true);
    t.screen.failRead = false;
    await t.confirm();
    expect(t.packets).toHaveLength(2);
    expect(t.session.state.phase).toBe("done");
    expect(t.submitted).toHaveBeenCalledTimes(1);
  });

  it("does not wait for a late screenshot or allow it to start a second inference", async () => {
    const t = fixture();
    const late = await t.next();
    let resolve!: (value: DesktopObservation) => void;
    t.next.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    await t.preview();
    expect(t.packets).toHaveLength(0);
    await t.confirm();
    resolve(late);
    await Promise.resolve();
    expect(t.packets).toHaveLength(2);
    expect(t.inputs).toEqual(["click"]);
    expect(t.session.state.phase).toBe("done");
  });

  it("can prepare a new instruction after a pause and only claims that response", async () => {
    const t = fixture();
    const correction = "Wait for the next screen";
    await t.preview();
    t.input.resume?.();
    t.input.awaitingTranscript?.(true);
    await t.preview(correction);
    expect(t.packets).toHaveLength(1);
    t.input.awaitingTranscript?.(false);
    t.input.prepareTranscript?.(correction, "update");
    await t.preview(correction);
    expect(t.signals.map(s => s.aborted)).toEqual([true, false]);
    expect(t.responses.map(r => r.bodyUsed)).toEqual([true, false]);
    expect(t.submitted).not.toHaveBeenCalled();
    await t.confirm(correction);
    expect(t.packets.map(p => p.request)).toEqual([phrase, correction]);
    expect(t.inputs).toEqual([]);
    expect(t.submitted).toHaveBeenCalledExactlyOnceWith((t.input as ChatSpeech).id, correction);
    expect(t.session.state.phase).toBe("done");
  });

  it("keeps a late superseded frame out of the replacement read", async () => {
    const t = fixture();
    const old = await t.next();
    let release!: (frame: DesktopObservation) => void;
    t.next.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    await t.preview("Previous phrase");
    await t.preview();
    release(old);
    await Promise.resolve();
    expect(t.packets.map(p => p.request)).toEqual([phrase]);
    expect(t.signals[0].aborted).toBe(false);
    await t.confirm();
    expect(t.inputs).toEqual(["click"]);
    expect(t.session.state.phase).toBe("done");
  });

  it.each(["headers", "failure"] as const)("isolates a late provider %s from the claimed read", async ending => {
    const t = fixture();
    const old = Promise.withResolvers<Response>();
    const requests: unknown[][] = [];
    const model: ManagedChatConnection = {
      async completions(messages) {
        requests.push(messages);
        return requests.length === 1 ? old.promise : reply(done);
      },
    };
    const pending = new ChatSpeech({
      connection: () => model, next: t.next,
      context: (instruction, desktop) => ({
        instruction, desktop, preferences: { ...defaults }, en: true, guideOnly: false,
        fromVoice: true, conversation: [], displayHistory: [],
      }),
    });
    pending.prepareTranscript(phrase, "quiet");
    await Promise.resolve();
    pending.prepareTranscript("Changed", "quiet");
    await Promise.resolve();
    pending.seal("Changed");
    const use = pending.offer(await t.next());
    const used = await use!(model, requests[1], !defaults.thinkingEnabled, new AbortController().signal);
    expect(used).toBeDefined();
    const discarded = reply({ op: "click", x: 20, y: 50 });
    if (ending === "headers") old.resolve(discarded);
    else old.reject(new Error("cancelled"));
    await old.promise.catch(() => {});
    await Promise.resolve();
    if (ending === "headers") expect(discarded.bodyUsed).toBe(true);
    expect(used?.bodyUsed).toBe(false);
    expect(use!(model, requests[1], !defaults.thinkingEnabled, new AbortController().signal)).toBeUndefined();
    pending.discard();
  });

  it("caps replacement attempts and cannot reopen a retired speech input", async () => {
    const t = fixture();
    await t.preview();
    await t.preview();
    await t.preview("Second");
    await t.preview("Third");
    await t.preview("Fourth");
    expect(t.packets.map(p => p.request)).toEqual([phrase, "Second"]);
    expect(t.signals.every(s => s.aborted)).toBe(true);
    await t.confirm("Fourth");
    expect(t.packets.map(p => p.request)).toEqual([phrase, "Second", "Fourth"]);
    expect(t.inputs).toEqual([]);
    const stopped = fixture();
    await stopped.preview();
    stopped.session.stop();
    await stopped.preview("Changed");
    expect(stopped.packets).toHaveLength(1);
    expect(stopped.input.seal("Changed")).toBeUndefined();
  });

  it("keeps the first serialized memory snapshot and rejects a different current one", async () => {
    const t = fixture();
    const pending = new ChatSpeech({
      connection: () => model, next: t.next,
      context: (instruction, desktop) => ({
        instruction, desktop, preferences: { ...defaults }, en: true, guideOnly: false,
        fromVoice: true, conversation: [], displayHistory: [], readMemory: () => memory,
      }),
    });
    let memory = "prior";
    let actual: unknown[] = [];
    const model: ManagedChatConnection = {
      async completions(messages) {
        actual = messages;
        return reply(done);
      },
    };
    pending.prepareTranscript(phrase, "quiet");
    await Promise.resolve();
    memory = "current";
    expect(JSON.stringify(actual)).toContain("prior");
    pending.seal(phrase);
    const use = pending.offer(await t.next());
    expect(use).toBeDefined();
    const changed = structuredClone(actual) as { content: { text: string }[] }[];
    const payload = changed[1].content[0];
    payload.text = JSON.stringify({ ...JSON.parse(payload.text), historicalReference: memory });
    expect(use!(model, changed, !defaults.thinkingEnabled, new AbortController().signal)).toBeUndefined();
    pending.discard();
  });

  it.each(["pressed", "missing", "invalid", "revoked", "changing"] as const)(
    "does not start a speculative request when the view is %s", async condition => {
      const t = fixture();
      if (condition === "pressed") t.screen.pressed = true;
      if (condition === "missing") t.screen.user = undefined;
      if (condition === "invalid") t.screen.current = false;
      if (condition === "revoked") t.screen.enabled = false;
      if (condition === "changing") t.input.prepareTranscript!(phrase, "update");
      else await t.preview();
      expect(t.packets).toEqual([]);
      expect(t.inputs).toEqual([]);
      expect(t.submitted).not.toHaveBeenCalled();
    });
});
