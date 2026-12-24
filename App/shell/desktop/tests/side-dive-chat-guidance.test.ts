import { afterEach, describe, expect, it, vi } from "vitest";
import type { ManagedChatConnection } from "../src/main/model-platform/managed-model.js";
import { defaults } from "../src/main/side-dive/contract.js";
import { firstChatMessages } from "../src/main/side-dive/display-planner.js";
import type { DesktopObservation } from "../src/main/side-dive/desktop-vision.js";
import type { Request } from "../src/main/side-dive/model-protocol.js";
import { SideDiveSession } from "../src/main/side-dive/session.js";
import { LiveVoice } from "../src/main/side-dive/voice.js";
import type { SpeechClientEvent } from "../src/main/speech-session.js";
import { chatSteering, type SpeechReading } from "../src/main/side-dive/voice-steering.js";

const sessions: SideDiveSession[] = [];
afterEach(() => { for (const session of sessions.splice(0)) session.close(); });

const answer = (relation: string) => Response.json({
  choices: [{ message: { content: JSON.stringify({ relation }) }, finish_reason: "stop" }],
});
const original = "Select the item and fill in the requested text.";
const correction = "Change the text to the new value, and do not submit.";
function fixture(decide: (signal: AbortSignal) => Promise<Response>, previous: Request["conversation"] = []) {
  const queries: SpeechReading[] = [];
  const inputs: string[] = [], requests: Request[] = [];
  const call = vi.fn<ManagedChatConnection["completions"]>((messages, _fast, signal) => {
    const [, user] = messages as { content: { text: string }[] }[];
    queries.push(JSON.parse(user.content[0].text));
    return decide(signal);
  });
  const connection: ManagedChatConnection = { completions: call };
  const forSubmission = vi.fn(() => connection);
  const chat = { ...connection, forSubmission };
  const submitted = vi.fn();
  const proposal = Promise.withResolvers<void>();
  const cancelled = vi.fn();
  const beforeDispatch = vi.fn<() => void>();
  let revision = 0, inputRevision = 1;
  const session = new SideDiveSession({
    submitted, speechChat: () => chat,
    historyStore: { readHistory: () => previous.slice(), saveHistory() {} },
    async *plan(request, signal) {
      requests.push(request);
      if (requests.length === 1) yield { displayCommand: { op: "click", x: 55, y: 44 } };
      else if (requests.length === 2) {
        await new Promise<void>(resolve => {
          const abort = () => { cancelled(); resolve(); };
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
          proposal.promise.then(() => {
            signal.removeEventListener("abort", abort);
            resolve();
          });
        });
        // The old provider ignored cancellation. Its unsent suffix must die.
        yield { displayCommand: { op: "type", text: "old" } };
      } else if (requests.length === 3 && request.taskGuidance?.length) {
        yield { displayCommand: { op: "type", text: "new" } };
      } else yield { displayCommand: { op: "done", basis: ["view"], text: "Finished." } };
    },
    display: {
      async next() {
        const layout: DesktopObservation["layout"] = {
          generation: 2, activeDisplayID: 7, revision: ++revision, captureTime: 100 * revision,
          size: [400, 300], displays: [{ displayID: 7, role: "main", available: true, captureTime: 100 * revision,
            bounds: [0, 0, 800, 600], imageRect: [0, 0, 400, 300] }],
        };
        return { layout, current: () => true, currentLayout: () => layout, image: "desktop-" + revision,
          boundary: { inputRevision, buttonsDown: false, keysDown: false, motionAt: inputRevision, inputAt: inputRevision } };
      },
      async execute({input}, view, _signal, _id, _review, allow) {
        beforeDispatch();
        if (!allow()) return { dispatch: "not_sent", reason: "target_unavailable" };
        inputs.push(input.text ?? input.action);
        return { dispatch: "sent", targetLabel: input.action === "click" ? "Selected" : undefined,
          afterMs: view.layout.captureTime + 1 };
      },
    },
    feed: { watch: vi.fn(), sample: vi.fn(), active: vi.fn(), clear() {} },
    en: true, changed() {}, draw() {}, current: () => true, preferences: () => ({...defaults, connection: "chat"}),
  });
  sessions.push(session);
  session.listening(true);
  const start = async (voice = false) => {
    const pending = session.submit(original, voice);
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    return { pending };
  };
  const speak = (text = correction) => {
    session.voiceBegan();
    const mic = session.openSpeech();
    session.partial(text);
    return session.submit(text, true, mic?.seal(text));
  };
  const move = () => {
    inputRevision++;
    session.input("motion", { kind: "motion", edge: "move", inputRevision, keysDown: false,
      buttonsDown: false, motionAt: inputRevision, inputAt: inputRevision });
  };
  return { inputs, requests, queries, submitted, session, speak, start, call, forSubmission, move,
    proposal, cancelled, beforeDispatch };
}

async function microphone(session: SideDiveSession) {
  let emit!: (event: SpeechClientEvent) => void;
  const drain = Promise.withResolvers<void>();
  const stop = vi.fn(async () => { await drain.promise; return { ok: true as const, text: "" }; });
  const voice = new LiveVoice({
    onSessionInvalidated: () => () => {},
    onEvent(cb) { emit = cb; return () => {}; },
    start: async () => ({ ok: true, ready: true }), stop, pushAudio() {}, cancel() {},
  }, session, () => {}, () => session.openSpeech(), () => session.openSpeech("transcript"));
  await voice.start("test");
  return { voice, emit, stop, drain, burst() {
    for (let i = 0; i < 2; i++) voice.push(Buffer.alloc(1280, 12));
    for (let i = 0; i < 30; i++) voice.push(Buffer.alloc(1280));
  } };
}

describe("confirmed speech during a stateless desktop task", () => {
  it("releases a ready plan after an isolated ASR hypothesis in quiet and a clean empty endpoint", async () => {
    const t = fixture(async () => answer("change_steps"));
    const mic = await microphone(t.session);
    try {
      const { pending } = await t.start(true);
      for (let i = 0; i < 80; i++) mic.voice.push(Buffer.alloc(1280));
      mic.emit({ type: "partial", text: "unsettled words" });
      t.proposal.resolve();
      for (let i = 0; i < 27; i++) mic.voice.push(Buffer.alloc(1280));
      await new Promise(resolve => setImmediate(resolve));
      expect(t.inputs).toEqual(["click"]);
      expect(mic.stop).not.toHaveBeenCalled();
      mic.voice.push(Buffer.alloc(1280));
      expect(mic.stop).toHaveBeenCalledOnce();
      mic.emit({ type: "finished" });
      mic.drain.resolve();
      await vi.waitFor(() => expect(t.session.state.phase).toBe("done"));
      await pending;
      expect(t.session.state.repeatSpeech).not.toBe(true);
      expect(t.inputs).toEqual(["click", "old"]);
      expect(t.cancelled).not.toHaveBeenCalled();
      expect(t.call).not.toHaveBeenCalled();
    } finally { mic.voice.dispose(); }
  });

  it.each(["onset", "revision", "disconnect"] as const)(
    "keeps a quiet draft blocked after %s without a final", async kind => {
      const t = fixture(async () => answer("change_steps"));
      const mic = await microphone(t.session);
      try {
        const { pending } = await t.start(true);
        for (let i = 0; i < 80; i++) mic.voice.push(Buffer.alloc(1280));
        mic.emit({ type: "partial", text: "Wait" });
        t.proposal.resolve();
        if (kind === "onset") mic.burst();
        if (kind === "revision") mic.emit({ type: "partial", text: "Wait for me" });
        for (let i = 0; i < 28; i++) mic.voice.push(Buffer.alloc(1280));
        expect(mic.stop).toHaveBeenCalledOnce();
        if (kind !== "disconnect") mic.emit({ type: "finished" });
        mic.drain.resolve();
        await vi.waitFor(() => expect(t.session.state.repeatSpeech).toBe(true));
        expect(t.session.state.phase).toBe("paused");
        expect(t.inputs).toEqual(["click"]);
        expect(t.call).not.toHaveBeenCalled();
        t.session.stop();
        await pending;
      } finally { mic.voice.dispose(); }
    });

  it("applies a quiet speaker's actual final even when it arrives during the endpoint", async () => {
    const t = fixture(async () => answer("change_steps"));
    const mic = await microphone(t.session);
    try {
      const { pending } = await t.start(true);
      for (let i = 0; i < 80; i++) mic.voice.push(Buffer.alloc(1280));
      mic.emit({ type: "partial", text: "Change" });
      t.proposal.resolve();
      for (let i = 0; i < 28; i++) mic.voice.push(Buffer.alloc(1280));
      expect(mic.stop).toHaveBeenCalledOnce();
      mic.emit({ type: "final", text: correction });
      mic.emit({ type: "finished" });
      mic.drain.resolve();
      await pending;
      expect(t.queries[0]).toMatchObject({ active: original, spoken: correction });
      expect(t.inputs).toEqual(["click", "new"]);
    } finally { mic.voice.dispose(); }
  });

  it("can finish recognition for a multi-burst amendment during a manual pause without resuming", async () => {
    const choices = ["pause_work", "change_steps", "resume_work"];
    const t = fixture(async () => answer(choices.shift()!));
    const mic = await microphone(t.session);
    try {
      const { pending } = await t.start();
      await t.speak("Hold on");
      for (let k = 0; k < 2; k++) mic.voice.push(Buffer.alloc(1280, 12));
      mic.emit({ type: "partial", text: "Change the text" });
      for (let k = 0; k < 6; k++) mic.voice.push(Buffer.alloc(1280));
      for (let k = 0; k < 2; k++) mic.voice.push(Buffer.alloc(1280, 12));
      mic.emit({ type: "partial", text: correction });
      for (let k = 0; k < 28; k++) mic.voice.push(Buffer.alloc(1280));
      expect(mic.stop).toHaveBeenCalledOnce();
      mic.emit({ type: "final", text: correction });
      mic.emit({ type: "finished" });
      mic.drain.resolve();
      await vi.waitFor(() => expect(t.queries).toHaveLength(2));
      expect(t.queries[1]).toMatchObject({ spoken: correction, paused: true });
      expect(t.inputs).toEqual(["click"]);
      expect(t.session.state.phase).toBe("paused");
      await t.speak("Continue");
      await pending;
      expect(t.inputs).toEqual(["click", "new"]);
    } finally { mic.voice.dispose(); }
  });

  it("holds a ready action through an acoustic onset and resumes the same request only after an empty ASR endpoint", async () => {
    const t = fixture(async () => answer("change_steps"));
    const mic = await microphone(t.session);
    try {
      const { pending } = await t.start(true);
      mic.burst();
      expect(t.cancelled).not.toHaveBeenCalled();
      expect(mic.stop).toHaveBeenCalledOnce();
      t.proposal.resolve();
      await new Promise(resolve => setImmediate(resolve));
      expect(t.inputs).toEqual(["click"]);
      mic.emit({ type: "finished" });
      mic.drain.resolve();
      await pending;
      expect(t.inputs).toEqual(["click", "old"]);
      expect(t.requests).toHaveLength(3);
      expect(t.call).not.toHaveBeenCalled();
      expect(t.session.state.phase).toBe("done");
    } finally { mic.voice.dispose(); }
  });

  it("blocks the old proposal immediately and revokes it on a late correction during recognition shutdown", async () => {
    const t = fixture(async () => answer("change_steps"));
    const mic = await microphone(t.session);
    try {
      const { pending } = await t.start(true);
      mic.burst();
      expect(t.cancelled).not.toHaveBeenCalled();
      mic.emit({ type: "partial", text: correction });
      expect(t.inputs).toEqual(["click"]);
      mic.emit({ type: "final", text: correction });
      mic.emit({ type: "finished" });
      mic.drain.resolve();
      await pending;
      expect(t.cancelled).toHaveBeenCalledOnce();
      expect(t.inputs).toEqual(["click", "new"]);
      expect(t.queries[0]).toMatchObject({ active: original, spoken: correction });
    } finally { mic.voice.dispose(); }
  });

  it("keeps the task paused when the recognizer finishes with words but no final", async () => {
    const t = fixture(async () => answer("change_steps"));
    const mic = await microphone(t.session);
    try {
      const { pending } = await t.start(true);
      mic.burst();
      mic.emit({ type: "partial", text: correction });
      t.proposal.resolve();
      mic.emit({ type: "finished" });
      mic.drain.resolve();
      await vi.waitFor(() => expect(t.session.state.repeatSpeech).toBe(true));
      expect(t.session.state.phase).toBe("paused");
      expect(t.inputs).toEqual(["click"]);
      expect(t.call).not.toHaveBeenCalled();
      t.session.stop();
      await pending;
    } finally { mic.voice.dispose(); }
  });

  it("rechecks the receiver after a burst during target lookup without reissuing a delivered action", async () => {
    const t = fixture(async () => answer("change_steps"));
    const mic = await microphone(t.session);
    try {
      const { pending } = await t.start(true);
      t.beforeDispatch.mockImplementationOnce(mic.burst);
      t.proposal.resolve();
      await vi.waitFor(() => expect(mic.stop).toHaveBeenCalledOnce());
      expect(t.inputs).toEqual(["click"]);
      mic.emit({ type: "finished" });
      mic.drain.resolve();
      await pending;
      expect(t.beforeDispatch).toHaveBeenCalledTimes(3);
      expect(t.inputs).toEqual(["click", "old"]);
      expect(t.requests).toHaveLength(3);
    } finally { mic.voice.dispose(); }
  });

  it("preserves a pending correction while a subsequent sound is still unconfirmed", async () => {
    const remote = Promise.withResolvers<Response>();
    const t = fixture(() => remote.promise);
    const mic = await microphone(t.session);
    try {
      const { pending } = await t.start();
      const routing = t.speak();
      await vi.waitFor(() => expect(t.call).toHaveBeenCalledOnce());
      mic.burst();
      expect(t.call.mock.calls[0][2].aborted).toBe(false);
      remote.resolve(answer("change_steps"));
      await routing;
      expect(t.inputs).toEqual(["click"]);
      mic.emit({ type: "finished" });
      mic.drain.resolve();
      await pending;
      expect(t.inputs).toEqual(["click", "new"]);
      expect(t.call).toHaveBeenCalledOnce();
    } finally { mic.voice.dispose(); }
  });

  it("keeps a confirmed correction across pointer travel and decides on fresh pixels with the original receipt", async () => {
    const remote = Promise.withResolvers<Response>();
    const t = fixture(() => remote.promise);
    const { pending } = await t.start();
    const steering = t.speak();
    await vi.waitFor(() => expect(t.call).toHaveBeenCalledOnce());
    t.move();
    t.move();
    expect(t.inputs).toEqual(["click"]);
    expect(t.call.mock.calls[0][2].aborted).toBe(false);
    remote.resolve(answer("change_steps"));
    await Promise.all([steering, pending]);
    expect(t.requests[2]).toMatchObject({ taskID: t.requests[0].taskID, originalRequest: original,
      taskGuidance: [correction], displayReceipts: { click: 1 } });
    expect(t.requests[2].desktop?.layout.revision).toBeGreaterThan(t.requests[1].desktop!.layout.revision);
    expect(t.requests[2].desktop?.boundary?.inputRevision).toBe(3);
    expect(t.inputs).toEqual(["click", "new"]);
    expect(t.session.state.phase).toBe("done");
  });

  it("keeps a paused question in flight through an empty microphone burst", async () => {
    const remote = Promise.withResolvers<Response>();
    const decisions = [Promise.resolve(answer("pause_work")), remote.promise];
    const t = fixture(() => decisions.shift()!);
    const mic = await microphone(t.session);
    try {
      const { pending } = await t.start();
      await t.speak("Pause");
      const question = t.speak("Which step is done?");
      await vi.waitFor(() => expect(t.call).toHaveBeenCalledTimes(2));
      mic.burst();
      expect(t.call.mock.calls[1][2].aborted).toBe(false);
      const reply = "The item is selected.";
      remote.resolve(Response.json({ choices: [{ message: { content:
        JSON.stringify({ relation: "status_question", answer: reply }) }, finish_reason: "stop" }] }));
      await question;
      mic.emit({ type: "finished" });
      mic.drain.resolve();
      await new Promise(resolve => setImmediate(resolve));
      expect(t.session.state).toMatchObject({ phase: "paused", canResume: true, reply: { text: reply } });
      expect(t.inputs).toEqual(["click"]);
      t.session.stop();
      await pending;
    } finally { mic.voice.dispose(); }
  });

  it.each(["new_goal", "resume_work"])("cannot apply %s through a newer microphone hold", async relation => {
    const remote = Promise.withResolvers<Response>();
    const decisions = [Promise.resolve(answer("pause_work")), remote.promise, Promise.resolve(answer("change_steps"))];
    const t = fixture(() => decisions.shift()!);
    const { pending } = await t.start();
    await t.speak("Pause");
    const previous = t.speak("Continue from the next item.");
    await vi.waitFor(() => expect(t.queries).toHaveLength(2));
    const release = t.session.holdVoiceInput()!;
    remote.resolve(answer(relation));
    await new Promise(resolve => setImmediate(resolve));
    expect(t.session.state.phase).toBe("paused");
    expect(t.submitted).toHaveBeenCalledOnce();
    t.session.voiceBegan();
    await previous;
    release(false);
    t.session.partial(correction);
    await t.session.submit(correction, true);
    expect(t.queries[2].spoken).toBe("Continue from the next item.\n" + correction);
    expect(t.session.state.phase).toBe("paused");
    expect(t.inputs).toEqual(["click"]);
    t.session.stop();
    await pending;
  });

  it.each([true, false])("only applies a held replacement on a clean release (lost=%s)", async lost => {
    const remote = Promise.withResolvers<Response>();
    const t = fixture(() => remote.promise);
    const { pending } = await t.start();
    const reading = t.speak("Read the current page instead.");
    await vi.waitFor(() => expect(t.call).toHaveBeenCalledOnce());
    const release = t.session.holdVoiceInput()!;
    remote.resolve(answer("new_goal"));
    await new Promise(resolve => setImmediate(resolve));
    expect(t.submitted).toHaveBeenCalledOnce();
    release(lost);
    await reading;
    expect(t.submitted).toHaveBeenCalledTimes(lost ? 1 : 2);
    if (lost) {
      expect(t.session.state.phase).toBe("paused");
      t.session.stop();
    }
    await pending;
    expect(t.inputs).toEqual(["click"]);
  });

  it.each([false, "unclear"] as const)("retains sealed guidance after a later draft disappears (%s)", async state => {
    const first = Promise.withResolvers<Response>();
    const recheck = Promise.withResolvers<Response>();
    const choices = [first.promise, recheck.promise, Promise.resolve(answer("resume_work"))];
    const t = fixture(() => choices.shift()!);
    const { pending } = await t.start();
    const steering = t.speak();
    await vi.waitFor(() => expect(t.call).toHaveBeenCalledOnce());
    t.session.voiceBegan();
    t.session.partial("another draft");
    t.session.partial("", state);
    first.resolve(answer("new_goal"));
    await steering;
    await vi.waitFor(() => expect(t.queries).toHaveLength(2));
    t.session.partial("more noise");
    t.session.partial("", "unclear");
    expect(t.call.mock.calls[1][2].aborted).toBe(false);
    expect(t.queries[1]).toMatchObject({ active: original, spoken: correction, paused: true });
    expect(t.inputs).toEqual(["click"]);
    expect(t.session.state).toMatchObject({ phase: "paused", canResume: true });
    const resume = t.speak("Continue");
    recheck.resolve(answer("change_steps"));
    await resume;
    await pending;
    expect(t.queries[2]).toMatchObject({ spoken: "Continue", changes: [correction] });
    expect(t.requests[2].taskGuidance).toEqual([correction]);
    expect(t.inputs).toEqual(["click", "new"]);
  });

  it("replies to a sealed question through later incomplete bursts until a takeover", async () => {
    for (const takeover of [false, true]) {
      const first = Promise.withResolvers<Response>();
      const recheck = Promise.withResolvers<Response>();
      const decisions = [first.promise, recheck.promise];
      const t = fixture(() => decisions.shift()!);
      const { pending } = await t.start();
      const steering = t.speak("What was the first step?");
      await vi.waitFor(() => expect(t.call).toHaveBeenCalledOnce());
      t.session.partial("uncertain");
      t.session.partial("", "unclear");
      first.resolve(answer("new_goal"));
      await steering;
      await vi.waitFor(() => expect(t.call).toHaveBeenCalledTimes(2));
      t.session.partial("uncertain again");
      t.session.partial("", "unclear");
      if (takeover) t.session.draft(true, "edit");
      const reply = "You wanted me to select the item.";
      recheck.resolve(Response.json({ choices: [{ message: { content:
        JSON.stringify({ relation: "status_question", answer: reply }) }, finish_reason: "stop" }] }));
      await new Promise(resolve => setImmediate(resolve));
      expect(t.call.mock.calls[1][2].aborted).toBe(takeover);
      expect(t.session.state.reply?.text).toBe(takeover ? undefined : reply);
      expect(t.session.state.phase).toBe("paused");
      expect(t.inputs).toEqual(["click"]);
      t.session.stop();
      await pending;
    }
  });

  it("cannot use a sealed resume or replacement as permission after a later incomplete utterance", async () => {
    for (const relation of ["resume_work", "new_goal"]) {
      const first = Promise.withResolvers<Response>();
      const decisions = [first.promise, Promise.resolve(answer(relation))];
      const t = fixture(() => decisions.shift()!);
      const { pending } = await t.start();
      const steering = t.speak();
      await vi.waitFor(() => expect(t.call).toHaveBeenCalledOnce());
      t.session.partial("another draft");
      t.session.partial("", "unclear");
      first.resolve(answer("resume_work"));
      await steering;
      await vi.waitFor(() => expect(t.queries).toHaveLength(2));
      await new Promise(resolve => setImmediate(resolve));
      expect(t.session.state).toMatchObject({ phase: "paused", canResume: true, repeatSpeech: true });
      expect(t.inputs).toEqual(["click"]);
      expect(t.submitted).toHaveBeenCalledOnce();
      t.session.stop();
      await pending;
    }
  });

  it.each([
    { kind: "key", edge: "down", keyAt: 2, keysDown: true, buttonsDown: false },
    { kind: "input", edge: "down", pointerInputAt: 2, keysDown: false, buttonsDown: true },
    { kind: "motion", edge: "move", motionAt: 2, pointerInputAt: 1, keysDown: false, buttonsDown: true },
    { kind: "motion", edge: "move", motionAt: 2, keyAt: 1, keysDown: true, buttonsDown: false },
  ] as const)("still revokes a pending interpretation on takeover ($kind, $edge)", async notice => {
    const remote = Promise.withResolvers<Response>();
    const t = fixture(() => remote.promise);
    const { pending } = await t.start();
    const steering = t.speak();
    await vi.waitFor(() => expect(t.call).toHaveBeenCalledOnce());
    t.session.input(notice.kind, { ...notice, inputRevision: 2, inputAt: 2 });
    remote.resolve(answer("change_steps"));
    await steering;
    expect(t.call.mock.calls[0][2].aborted).toBe(true);
    expect(t.inputs).toEqual(["click"]);
    t.session.stop();
    await pending;
  });

  it("resolves spoken references against the preceding exchange without leaking device status or local IDs", async () => {
    const previous = [{ speaker: "user", message: "Give me two options.", submissionID: "private-id" },
      { speaker: "assistant", message: "A or B?" }, { speaker: "device", message: "internal" }] as const;
    const t = fixture(async () => answer("task_content"), [...previous]);
    const { pending } = await t.start(true);
    await t.speak("The second one.");
    await pending;
    expect(t.queries[0]).toMatchObject({ active: original, spoken: "The second one.",
      dialogue: [{ speaker: "user", message: "Give me two options." }, { speaker: "assistant", message: "A or B?" }] });
    expect(JSON.stringify(t.queries[0])).not.toMatch(/private-id|internal|desktop-/);
    const [, wire] = firstChatMessages(t.requests[2]);
    if (!Array.isArray(wire.content) || !("text" in wire.content[0])) throw Error("Missing context");
    const packet = JSON.parse(wire.content[0].text);
    expect(packet).toMatchObject({ inputSource: "microphone_transcript",
      userMessages: [{ message: original }, { message: "The second one." }] });
    expect(t.queries[0]).toMatchObject({ dialogue: packet.dialogue });
    expect(t.inputs).toEqual(["click", "new"]);
  });

  it.each(["change_steps", "task_content"])("keeps the original goal and receipts on %s", async relation => {
    const t = fixture(async () => answer(relation));
    const { pending } = await t.start();
    await t.speak();
    await pending;
    expect(t.queries).toEqual([{ active: original, spoken: correction, paused: false, provisional: false,
      recent: [{ op: "click", result: "sent", label: "Selected" }] }]);
    expect(t.call).toHaveBeenCalledOnce();
    expect(t.call.mock.calls[0][1]).toBe(true);
    expect(t.call.mock.calls[0][3]).toBe("json_object");
    expect(JSON.stringify(t.call.mock.calls[0][0])).not.toContain("desktop-");
    expect(t.submitted).toHaveBeenCalledOnce();
    expect(t.forSubmission).toHaveBeenCalledWith(t.submitted.mock.calls[0][0]);
    expect(t.requests[2]).toMatchObject({ taskID: t.requests[0].taskID, originalRequest: original,
      taskGuidance: [correction], displayReceipts: { click: 1 } });
    expect(t.inputs).toEqual(["click", "new"]);
    expect(t.session.state.phase).toBe("done");
  });

  it("uses a separate task only when the same model chooses a new goal", async () => {
    const t = fixture(async () => answer("new_goal"));
    const { pending } = await t.start();
    await t.speak("Read the title of the page.");
    await pending;
    expect(t.inputs).toEqual(["click"]);
    expect(t.requests[2].taskID).not.toEqual(t.requests[0].taskID);
    expect(t.requests[2].instruction).toBe("Read the title of the page.");
    expect(t.requests[2].displayReceipts).toEqual({});
    expect(t.submitted).toHaveBeenCalledTimes(2);
  });

  it.each(["aside", "acknowledgment", "status_question", "listening_check"])(
    "keeps the in-flight plan after %s and executes it once", async relation => {
      const t = fixture(async () => answer(relation));
      const { pending } = await t.start();
      await t.speak();
      expect(t.cancelled).not.toHaveBeenCalled();
      t.proposal.resolve();
      await pending;
      expect(t.requests[2]).toMatchObject({ taskID: t.requests[0].taskID, instruction: original });
      expect(t.inputs).toEqual(["click", "old"]);
      expect(t.session.state.phase).toBe("done");
    });

  it("answers an in-task question separately while holding a ready proposal until classification", async () => {
    const remote = Promise.withResolvers<Response>();
    const t = fixture(() => remote.promise);
    const { pending } = await t.start(true);
    const question = "Which part of my request are you working on?";
    const reply = "I selected the item and still need to fill in the text.";
    t.session.voiceBegan();
    t.session.partial(question);
    t.proposal.resolve();
    await new Promise(resolve => setImmediate(resolve));
    expect(t.inputs).toEqual(["click"]);
    const steering = t.session.submit(question, true);
    await vi.waitFor(() => expect(t.call).toHaveBeenCalledOnce());
    expect(t.inputs).toEqual(["click"]);
    const update = vi.spyOn(t.session, "voiceReply");
    remote.resolve(Response.json({ choices: [{ message: { content:
      JSON.stringify({ relation: "status_question", answer: reply }) }, finish_reason: "stop" }] }));
    await Promise.all([steering, pending]);
    expect(update).toHaveBeenCalledWith(reply, "task_question");
    expect(t.inputs).toEqual(["click", "old"]);
    expect(t.cancelled).not.toHaveBeenCalled();
    expect(t.submitted).toHaveBeenCalledOnce();
    expect(t.requests[2].instruction).toBe(original);
    expect(t.requests[2].taskGuidance).toBeUndefined();
    expect(JSON.stringify(t.requests[2].conversation)).not.toContain(reply);
  });

  it("discards a ready action if the speaker changes the task before dispatch", async () => {
    const remote = Promise.withResolvers<Response>();
    const t = fixture(() => remote.promise);
    const { pending } = await t.start();
    const steering = t.speak();
    t.proposal.resolve();
    await vi.waitFor(() => expect(t.call).toHaveBeenCalledOnce());
    expect(t.inputs).toEqual(["click"]);
    remote.resolve(answer("change_steps"));
    await Promise.all([steering, pending]);
    expect(t.inputs).toEqual(["click", "new"]);
    expect(t.requests[2].taskGuidance).toEqual([correction]);
  });

  it.each(["pause_work", "unclear", "invalid", "network"])(
    "leaves a paused task in the user's hands after %s", async relation => {
      const t = fixture(async () => { if (relation === "network") throw Error("down"); return answer(relation); });
      const { pending } = await t.start();
      await t.speak();
      expect(t.session.state.phase).toBe("paused");
      expect(t.requests).toHaveLength(2);
      expect(t.inputs).toEqual(["click"]);
      t.session.stop();
      await pending;
    });

  it.each(["stop", "manual", "mute", "keyboard", "menu", "replace"] as const)(
    "cannot revive a stale amendment after %s", async change => {
      const remote = Promise.withResolvers<Response>();
      const t = fixture(async () => remote.promise);
      const { pending } = await t.start();
      const steering = t.speak();
      await vi.waitFor(() => expect(t.call).toHaveBeenCalledOnce());
      const signal = t.call.mock.calls[0][2];
      if (change === "stop") t.session.stop();
      if (change === "manual") t.session.input("motion");
      if (change === "mute") t.session.listening(false);
      if (change === "keyboard") t.session.draft(true, "edit");
      if (change === "menu") t.session.menu(true);
      if (change === "replace") t.session.voiceBegan();
      remote.resolve(answer("change_steps"));
      await steering;
      expect(signal.aborted).toBe(true);
      expect(t.inputs).toEqual(["click"]);
      expect(t.requests).toHaveLength(2);
      t.session.stop();
      await pending;
    });

  it("rejects an interrupted SSE relation even if its JSON is already complete", async () => {
    const packet = JSON.stringify({ choices: [{ delta: { content: '{"relation":"resume_work"}' } }] });
    const chat: ManagedChatConnection = { completions: async () =>
      new Response("data: " + packet + "\n\n", { headers: { "content-type": "text/event-stream" } }) };
    await expect(chatSteering(() => chat, "turn")({
      active: original, spoken: "go", paused: true, provisional: false,
    }, new AbortController().signal)).rejects.toThrow();
  });

  it("preserves both sealed fragments when more speech overtakes a decision", async () => {
    const first = Promise.withResolvers<Response>();
    let calls = 0;
    const t = fixture(async () => ++calls === 1 ? first.promise : answer("change_steps"));
    const { pending } = await t.start();
    const a = t.speak("Replace the text.");
    await vi.waitFor(() => expect(t.call).toHaveBeenCalledOnce());
    const b = t.speak("Use the name from the other window.");
    first.resolve(answer("new_goal"));
    await Promise.all([a, b, pending]);
    const words = "Replace the text.\nUse the name from the other window.";
    expect(t.queries[1]).toMatchObject({ active: original, spoken: words });
    expect(t.requests[2]).toMatchObject({ taskGuidance: [words], taskID: t.requests[0].taskID });
    expect(t.inputs).toEqual(["click", "new"]);
  });

  it("vetoes a stale reply on a final without an acoustic onset or an earlier partial", async () => {
    const first = Promise.withResolvers<Response>();
    let calls = 0;
    const t = fixture(async () => ++calls === 1 ? first.promise : answer("change_steps"));
    const mic = await microphone(t.session);
    try {
      const { pending } = await t.start();
      const reading = t.speak("Keep going.");
      await vi.waitFor(() => expect(t.call).toHaveBeenCalledOnce());
      t.proposal.resolve();
      mic.emit({ type: "final", text: correction });
      first.resolve(answer("acknowledgment"));
      await reading;
      await new Promise(resolve => setImmediate(resolve));
      expect(t.inputs).toEqual(["click"]);
      await pending;
      expect(t.queries[1]).toMatchObject({ active: original, spoken: "Keep going.\n" + correction });
      expect(t.inputs).toEqual(["click", "new"]);
    } finally { mic.voice.dispose(); }
  });

  it("does not mistake an empty continuation for permission to ignore a confirmed amendment", async () => {
    const first = Promise.withResolvers<Response>();
    const t = fixture(async () => first.promise);
    const { pending } = await t.start();
    const a = t.speak();
    await vi.waitFor(() => expect(t.call).toHaveBeenCalledOnce());
    t.session.voiceBegan();
    t.session.partial("");
    first.resolve(answer("resume_work"));
    await a;
    expect(t.session.state.phase).toBe("paused");
    expect(t.inputs).toEqual(["click"]);
    t.session.stop();
    await pending;
  });

  it("discards a delayed decision when the user explicitly continues", async () => {
    const first = Promise.withResolvers<Response>();
    const t = fixture(async () => first.promise);
    const { pending } = await t.start();
    const a = t.speak();
    await vi.waitFor(() => expect(t.call).toHaveBeenCalledOnce());
    const discard = vi.fn();
    t.session.resume(discard);
    expect(discard).toHaveBeenCalledOnce();
    expect(t.call.mock.calls[0][2].aborted).toBe(true);
    await Promise.all([a, pending]);
    first.resolve(answer("change_steps"));
    expect(t.inputs).toEqual(["click"]);
    expect(t.requests[2].instruction).toBe(original);
  });

  it("answers a direct question after a broken utterance without lifting the pause", async () => {
    const reply = "You asked me to select the item and fill in the requested text.";
    const t = fixture(async () => Response.json({ choices: [{ message: { content:
      JSON.stringify({ relation: "status_question", answer: reply }) }, finish_reason: "stop" }] }));
    const { pending } = await t.start();
    t.session.voiceBegan();
    t.session.partial("Wait");
    t.session.partial("", "unclear");
    expect(t.session.state.repeatSpeech).toBe(true);
    expect(t.session.voiceReply("unrelated")).toBe("busy");
    await t.speak("What did I ask you to do?");
    expect(t.session.state).toMatchObject({ phase: "paused", canResume: true, reply: { text: reply } });
    expect(t.inputs).toEqual(["click"]);
    expect(t.requests).toHaveLength(2);
    t.session.stop();
    await pending;
  });

  it("reports a confirmed receipt when the paused question has no model-supplied answer", async () => {
    const t = fixture(async () => answer("status_question"));
    const { pending } = await t.start();
    t.session.voiceBegan();
    t.session.partial("Sorry");
    t.session.partial("", "unclear");
    await t.speak("How far did you get?");
    expect(t.session.state.reply?.text).toContain("click");
    expect(t.session.state.phase).toBe("paused");
    expect(t.inputs).toEqual(["click"]);
    t.session.stop();
    await pending;
  });

  it("only releases an explicit pause on resume and preserves edits made during it", async () => {
    const choices = ["pause_work", "change_steps", "resume_work"];
    const t = fixture(async () => answer(choices.shift()!));
    const { pending } = await t.start();
    await t.speak("Hold on");
    await t.speak(correction);
    expect(t.session.state.phase).toBe("paused");
    expect(t.inputs).toEqual(["click"]);
    await t.speak("Go on");
    await pending;
    expect(t.queries.map(q => q.paused)).toEqual([false, true, true]);
    expect(t.requests[2]).toMatchObject({ taskGuidance: [correction], displayReceipts: { click: 1 } });
    expect(t.inputs).toEqual(["click", "new"]);
  });

  it("cancels the remaining work without creating another task", async () => {
    const t = fixture(async () => answer("cancel_work"));
    const { pending } = await t.start();
    await t.speak("Stop this task.");
    await pending;
    expect(t.inputs).toEqual(["click"]);
    expect(t.requests).toHaveLength(2);
    expect(t.submitted).toHaveBeenCalledOnce();
  });

  it("prevents a late response from another active connection from resuming", async () => {
    const response = Promise.withResolvers<Response>();
    const owner = { completions: vi.fn(() => response.promise) };
    let connection = owner;
    const read = chatSteering(() => connection, "turn");
    const request = { active: original, spoken: "continue", paused: true, provisional: false };
    expect(await read({ ...request, provisional: true }, new AbortController().signal)).toBe("unclear");
    expect(owner.completions).not.toHaveBeenCalled();
    const answerPending = read(request, new AbortController().signal);
    connection = { ...owner };
    response.resolve(answer("resume_work"));
    expect(await answerPending).toBe("unclear");
  });
});
