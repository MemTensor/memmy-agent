import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaults, type Frame, type Receipt, type View } from "../src/main/side-dive/contract.js";
import { ExecutionLedger } from "../src/main/side-dive/execution-ledger.js";
import { confirmed, type ConfirmedCommand } from "../src/main/side-dive/feedback.js";
import { type Planner, type Request } from "../src/main/side-dive/model.js";
import { afterDispatch, canAdopt, inFlightRequest } from "../src/main/side-dive/plan-evidence.js";
import { SessionContext } from "../src/main/side-dive/session-context.js";
import { SessionPlanner } from "../src/main/side-dive/session-planner.js";
import { SpeechPlanning } from "../src/main/side-dive/speech-planning.js";

function request(id: string, extra: Partial<Request> = {}): Request {
  return { submissionID: id, instruction: id, conversation: [], preferences: defaults,
    en: true, guideOnly: false, ...extra };
}
const owner = (id: string) => ({ submissionID: id, instruction: id, revision: 0 });
const draft = (text: string) => request("utterance", { instruction: text, partialSpeech: true, fromVoice: true });
const sent: Receipt = { dispatch: "sent" };

function observation(revision: number, receipt?: Receipt, capture = revision): View {
  const frame: Frame = { pid: 8, window: 9, generation: 3, revision, rect: [0, 0, 40, 30],
    pictureSize: [40, 30], time: capture, capturedAt: capture, captureTime: 100 + capture,
    inputRevision: 0, keysDown: false, buttonsDown: false };
  return { app: "local", pid: 8, window: 9, rect: frame.rect, imageSize: [40, 30], frame, receipt,
    text: "", videoPicture: true, elements: {}, observation: "bound-" + capture,
    image: "data:image/jpeg;base64," + Buffer.from([revision]).toString("base64") };
}

describe("presentation timing in the task context", () => {
  it.each([false, true])("distinguishes the capture clock from a content revision (changed=%s)", changed => {
    const first = observation(1), last = observation(changed ? 2 : 1, sent, 3);
    const entry = confirmed(7, { op: "key", key: "right" }, first, 1.5, sent);
    const after = afterDispatch(first.frame, last, entry, "a");
    expect(after).toEqual({ anchor: "preflight", commandID: "7", fromCapture: 101,
      toCapture: 103, revisionChanged: changed });
    expect(Object.isFrozen(after)).toBe(true);
  });
  it.each(["input", "other receipt", "window", "generation", "old picture", "different owner",
    "retired", "inspection", "held", "unknown time", "late input"])("omits unverified change evidence on %s", cause => {
    const first = observation(1), last = observation(2, sent, 3);
    const entry = confirmed(7, { op: "key", key: "right" }, first, 1.5, sent);
    if (cause === "input") last.frame!.inputRevision = 1;
    if (cause === "other receipt") last.receipt = { ...sent };
    if (cause === "window") last.window = last.frame!.window = 11;
    if (cause === "generation") last.frame!.generation = 4;
    if (cause === "old picture") last.frame!.captureTime = first.frame!.captureTime;
    if (cause === "different owner") entry.source = { app: first.app, window: first.window, submissionID: "b" };
    if (cause === "retired") last.frame!.retiredCaptureTime = first.frame!.captureTime;
    if (cause === "inspection") last.frame!.inspection = true;
    if (cause === "held") last.frame!.keysDown = true;
    if (cause === "unknown time") entry.timestamp = NaN;
    if (cause === "late input") entry.timestamp = 4e6;
    expect(afterDispatch(first.frame, last, entry, "a")).toBeUndefined();
  });
});

describe("subsequent writes in one planner reply", () => {
  it.each([2, 3, 10])("can replan at write %i on the latest verified prefix without an extra turn", async n => {
    const c = new SessionContext(), views = [observation(1)], commands: ConfirmedCommand[] = [];
    const conversation: Request["conversation"][number][] = [];
    if (n === 10) for (let i = 0; i < 29; i++) conversation.push({ speaker: "user", message: "before-" + i });
    conversation.push({ speaker: "user", message: "a" });
    const note = (id: number) => {
      conversation.push({ speaker: "device", message: JSON.stringify({ id }) });
      if (conversation.length > 30) conversation.shift();
    };
    const instruction = request("a", { fromVoice: true });
    c.submit(owner("a"));
    const initial = c.bind({ ...instruction, conversation: conversation.slice(), view: views[0],
      liveVisual: { surface: "old", generation: 3 }, speechID: "old-audio", feedback: "old-feedback",
      typing: { unfinished: false } as Request["typing"], allowTextSettlement: true }, 0)!;
    let base = initial;
    const click = { op: "click", x: 10, y: 20 } as const;
    for (let i = 1; i < n; i++) {
      const ticket = Symbol(), receipt: Receipt = { dispatch: "sent" };
      c.authorize(ticket, "a", click.op);
      c.settle(ticket, receipt);
      if (i === 1) c.confirm(ticket);
      const next = observation(i + 1, receipt);
      commands.push(confirmed(i, click, views[i - 1], i + 0.5, receipt));
      views.push(next);
      note(i);
      const old = base;
      base = c.rebase(old, next, commands, conversation, 0)!;
      expect(c.rebase(old, next, commands, conversation, 0)).toBeUndefined();
      expect(base.sessionContext).toMatchObject({ plan: 1, actionCount: i, frame: 101 + i });
      expect(base.sessionContext!.version).toBeGreaterThan(old.sessionContext!.version);
      expect(base.view).toBe(next);
      expect(base.recentCommands).toEqual(commands);
      expect(base.recentCommands).not.toBe(commands);
      expect(base.conversation).not.toBe(conversation);
      expect(base.typing ?? base.liveVisual ?? base.speechID ?? base.feedback ?? base.allowTextSettlement).toBeUndefined();
    }
    expect(c.current(initial)).toBe(false);
    const ticket = Symbol(), receipt: Receipt = { dispatch: "sent" };
    c.authorize(ticket, "a", click.op);
    const view = observation(n + 1);
    const picture = { pid: 8, window: 9, generation: 3, revision: n + 1, capturedAt: n + 1,
      captureTime: 101 + n, pictureSize: view.frame?.pictureSize, image: view.image! };
    // Both the old and the latest baseline describe the same app and op.
    // The old one must never be promotable on the new ticket.
    expect(c.bind(inFlightRequest(initial, picture, click, 0, 1)!, 0)).toBeUndefined();
    const seen: Request[] = [], fallback = vi.fn(), adopted = vi.fn();
    const live = new SessionPlanner(async function* () { fallback(); }, async function* (r) {
      seen.push(r);
      yield { plan: { steps: [{ op: "key", key: "right" }] } };
    }, c);
    live.observe(base, click, 0, picture, () => true, vi.fn());
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(seen).toHaveLength(1);
    expect(seen[0].sessionContext).toMatchObject({ plan: 2, actionCount: n });
    expect(seen[0].recentCommands).toHaveLength(n - 1);
    expect(seen[0].view?.observation).toBe("");
    expect(seen[0].view?.image).toBe(picture.image);
    expect(seen[0].view?.frame).toBeUndefined();
    expect(adopted).not.toHaveBeenCalled();
    c.settle(ticket, receipt);
    live.settled(receipt);
    commands.push(confirmed(n, click, views[n - 1], n + 0.5, receipt));
    note(n);
    const post = c.bind({ ...instruction, conversation, recentCommands: commands,
      view: observation(n + 1, receipt, n + 2) }, 0)!;
    const packets = [];
    for await (const p of live.decisions(post, new AbortController().signal, vi.fn(), vi.fn(), true, adopted)) packets.push(p);
    expect(packets).toEqual([{ plan: { steps: [{ op: "key", key: "right" }] } }]);
    expect(adopted).toHaveBeenCalledOnce();
    expect(fallback).not.toHaveBeenCalled();
  });

  it.each(["copied request", "stale frame", "reused grant", "token only", "other surface", "other input",
    "interrupted", "wrong owner", "copied receipt", "unknown receipt", "late command", "different command",
    "extra delivery", "new instruction", "misplaced note", "replanned"])("rejects an unsafe baseline with %s", reason => {
    const c = new SessionContext(), before = observation(1), ticket = Symbol();
    c.submit(owner("a"));
    const base = c.bind(request("a", { view: before }), 0)!;
    const click = { op: "click", x: 10, y: 20 } as const;
    c.authorize(ticket, "a", click.op);
    c.settle(ticket, reason === "unknown receipt" ? undefined : sent);
    const receipt = reason === "copied receipt" ? { ...sent } : sent;
    const next = observation(2, receipt);
    const commands = [confirmed(1, click, before, 1.5, receipt)];
    if (reason === "stale frame") next.frame!.captureTime = before.frame!.captureTime;
    if (reason === "reused grant") next.observation = before.observation;
    if (reason === "token only") next.videoPicture = undefined;
    if (reason === "other surface") next.frame!.generation = 4;
    if (reason === "other input") Object.assign(next.frame!, { inputRevision: 1, inputAt: 1.8, keyAt: 1.8 });
    if (reason === "interrupted") { c.partial("correction"); c.partial(""); }
    if (reason === "wrong owner") c.submit(owner("b"));
    if (reason === "late command") commands[0].timestamp = 3000000;
    if (reason === "different command") commands[0].command = { op: "key", key: "left" };
    if (reason === "extra delivery") commands.push(confirmed(2, click, before, 1.8, receipt));
    if (reason === "replanned") c.bind(request("a", { view: next }), 0);
    expect(c.rebase(reason === "copied request" ? { ...base } : base, next, commands,
      reason === "new instruction" ? [{ speaker: "user", message: "b" }] :
        reason === "misplaced note" ? [{ speaker: "device", message: JSON.stringify({ id: 2 }) }] : [], 0)).toBeUndefined();
  });
});

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}

// Keep decoder cleanup independent from cancellation so the next version
// cannot rely on a cooperative iterator or transport.
function movingSurface(late: "cancel" | "error" | "empty" = "cancel") {
  const context = new SessionContext(), ticket = Symbol();
  const step = { op: "key", key: "right" } as const;
  const source: Frame = { pid: 8, window: 9, generation: 3, revision: 1, rect: [0, 0, 40, 30],
    pictureSize: [40, 30], time: 1, capturedAt: 1, captureTime: 101, inputRevision: 0,
    keysDown: false, buttonsDown: false };
  const view: View = { app: "local", pid: 8, window: 9, rect: source.rect, imageSize: [40, 30], frame: source,
    text: "", videoPicture: true, elements: {}, observation: "initial", image: "data:image/jpeg;base64,YQ==" };
  context.submit(owner("a"));
  const base = context.bind(request("a", { view }), 0)!;
  context.authorize(ticket, "a", step.op);
  const picture = (revision: number) => ({ pid: 8, window: 9, generation: 3, revision,
    pictureSize: source.pictureSize, capturedAt: revision, captureTime: 100 + revision,
    image: "data:image/jpeg;base64," + Buffer.from([revision]).toString("base64") });
  const started: number[] = [], signals: AbortSignal[] = [], release = gate(), cleanup = gate();
  const normal = vi.fn(), adopted = vi.fn(), stop = vi.fn();
  const fallback: Planner = async function* (request) {
    normal(request);
    yield { plan: { steps: [{ op: "observe" }] } };
  };
  const update: Planner = async function* (r, signal) {
    started.push(r.captureTime! - 100);
    signals.push(signal);
    if (started.length < 3) {
      await release.wait;
      if (late === "error") throw Error("abandoned connection");
      if (late === "empty") return;
      try { yield { cancelled: true }; }
      finally { await cleanup.wait; }
      return;
    }
    yield { plan: { steps: [{ op: "key", key: "left" }] } };
  };
  const live = new SessionPlanner(fallback, update, context);
  let current = true;
  function observe(n: number) { live.observe(base, step, 0, picture(n), () => current, stop); }
  async function settle(n: number) {
    context.settle(ticket, sent);
    live.settled(sent);
    const stamp = Math.max(n, 5) + 1;
    const f = { ...source, captureTime: stamp + 100, capturedAt: stamp, time: stamp, revision: n };
    const post = context.bind(request("a", {
      view: { ...view, frame: f, receipt: sent, image: picture(n).image, observation: "post" },
      recentCommands: [confirmed(1, step, view, 1.5, sent)],
    }), 0)!;
    const ops: string[] = [];
    for await (const packet of live.decisions(post, new AbortController().signal, stop, vi.fn(), true, adopted))
      if (packet.plan) ops.push(...packet.plan.steps.map(s => s.op));
    return ops;
  }
  return { observe, settle, started, signals, release, cleanup, stop, normal, adopted, live,
    revoke: () => { current = false; } };
}

describe("live planning on a continuously changing surface", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each(["cancel", "error", "empty"] as const)("coalesces after one preemption and ignores displaced %s", async late => {
    const s = movingSurface(late);
    for (let n = 2; n <= 13; n++) s.observe(n);
    expect(s.started).toEqual([2, 3]);
    expect(s.signals[0].aborted).toBe(true);
    expect(s.signals[1].aborted).toBe(false);
    s.release.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.started).toEqual([2, 3, 13]);
    expect(s.stop).not.toHaveBeenCalled();
    expect(s.adopted).not.toHaveBeenCalled();
    expect(await s.settle(13)).toEqual(["key"]);
    expect(s.adopted).toHaveBeenCalledOnce();
    expect(s.normal).not.toHaveBeenCalled();
    s.cleanup.open();
  });

  it("starts the newest update at the original deadline despite an unresponsive stream and new arrivals", async () => {
    const s = movingSurface();
    s.observe(2); s.observe(3); s.observe(4);
    for (let n = 5; n <= 13; n++) {
      await vi.advanceTimersByTimeAsync(100);
      s.observe(n);
    }
    expect(s.started).toEqual([2, 3]);
    await vi.advanceTimersByTimeAsync(100);
    expect(s.started).toEqual([2, 3, 13]);
    expect(s.signals[1].aborted).toBe(true);
    // Even a ready update must match the fresh post-receipt revision.
    expect(await s.settle(14)).toEqual(["observe"]);
    expect(s.adopted).not.toHaveBeenCalled();
    expect(s.normal).toHaveBeenCalledOnce();
    s.release.open(); s.cleanup.open();
  });

  it.each([3, 5, 6])("forwards only a verified coalesced frame to the receipt decoder at revision %d", async n => {
    const s = movingSurface();
    for (let i = 2; i <= 5; ++i) s.observe(i);
    expect(s.started).toEqual([2, 3]);
    expect(await s.settle(n)).toEqual(["observe"]);
    const request: Request = s.normal.mock.calls[0][0];
    expect(s.adopted).not.toHaveBeenCalled();
    expect(s.signals[1].aborted).toBe(true);
    if (n === 5) {
      const transfer = request.receiptTransfer;
      expect(transfer?.refresh?.picture.revision).toBe(5);
      expect(transfer?.refresh?.from.frame).toBe(103);
      expect(transfer?.refresh?.latest.frame).toBe(105);
      expect(s.signals[1].reason.receiptTransfer).toBe(transfer);
    } else expect(request.receiptTransfer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1200);
    expect(s.started).toEqual([2, 3]);
    s.release.open(); s.cleanup.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.stop).not.toHaveBeenCalled();
  });

  it.each(["settlement", "retirement", "revocation"] as const)("never promotes a waiting frame after %s", async why => {
    const s = movingSurface();
    s.observe(2); s.observe(3); s.observe(4); s.observe(5);
    if (why === "settlement") expect(await s.settle(5)).toEqual(["observe"]);
    else if (why === "retirement") s.live.retire();
    else s.revoke();
    await vi.advanceTimersByTimeAsync(2000);
    s.release.open(); s.cleanup.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.started).toEqual([2, 3]);
    expect(s.signals.every(signal => signal.aborted)).toBe(true);
    expect(s.stop).not.toHaveBeenCalled();
    expect(s.adopted).not.toHaveBeenCalled();
  });
});

function textHandoff() {
  const c = new SessionContext(), ticket = Symbol();
  c.submit(owner("old"));
  c.authorize(ticket, "old", "key");
  c.retire("old");
  c.partial("same");
  const provisional = c.bind({ ...draft("same"), previousInputPending: true }, 1)!;
  const reviewedSpeech = { version: provisional.sessionContext!.version, textOnly: true as const,
    steps: [{ op: "key" as const, key: "omitted" }, { op: "click" as const, x: 1, y: 2 }] };
  const view: View = { app: "surface", pid: 8, window: 9, rect: [0, 0, 40, 30], imageSize: [40, 30], text: "",
    videoPicture: true, elements: {}, observation: "new-grant", image: "data:image/jpeg;base64,YQ==" };
  const visual = { ...draft("same"), reviewedSpeech, captureTime: 2, view: { ...view, observation: "" } };
  const final = request("same", { fromVoice: true, reviewedSpeech, captureTime: 3, view });
  return { c, ticket, provisional, reviewedSpeech, visual, final };
}

describe("text-only speech during a native write", () => {
  it("carries only operation names from the completed text decision to the first new image", () => {
    const { c, ticket, provisional, visual, final } = textHandoff();
    c.settle(ticket, sent);
    c.confirm(ticket);
    expect(c.current(provisional)).toBe(false);
    expect(c.textCurrent({ ...provisional })).toBe(false);
    expect(c.textCurrent(provisional)).toBe(true);
    expect(c.current(provisional)).toBe(false);
    c.partial("same");
    expect(c.bind({ ...visual, submissionID: "other-utterance" }, 2)).toBeUndefined();
    const next = c.bind(visual, 2)!;
    expect(next.reviewedSpeech).toEqual({ version: provisional.sessionContext!.version, textOnly: true,
      steps: [{ op: "key" }, { op: "click" }] });
    expect(next.sessionContext?.actions.at(-1)?.state).toBe("confirmed");
    expect(c.textCurrent(provisional)).toBe(false);
    expect(c.textCurrent(next)).toBe(false);
    expect(c.bind(visual, 3)?.reviewedSpeech).toBeUndefined();
    c.submit(owner("same"));
    expect(c.bind(final, 0)?.reviewedSpeech).toBeUndefined();
  });

  it.each(["before", "between", "after"])("can hand over once when the receipt settles %s the first final request", when => {
    const { c, ticket, provisional, final } = textHandoff();
    expect(c.textCurrent(provisional)).toBe(true);
    if (when === "before") c.settle(ticket, sent);
    c.submit(owner("same"));
    if (when === "between") c.settle(ticket, sent);
    expect(c.textCurrent(provisional)).toBe(false);
    const next = c.bind({ ...final, ...(when === "after" ? { previousInputPending: true } : {}) }, 0)!;
    expect(next.reviewedSpeech?.steps).toEqual([{ op: "key" }, { op: "click" }]);
    if (when === "after") c.settle(ticket, sent);
    expect(c.bind(final, 0)?.reviewedSpeech).toBeUndefined();
  });

  it.each(["withdrawn", "new utterance", "new intent", "reset", "unfinished", "no picture", "wrong version",
    "false visual", "terminal"])("does not recover a lost or invalid proposal on %s", cause => {
    const { c, ticket, provisional, final, reviewedSpeech } = textHandoff();
    if (cause !== "unfinished") expect(c.textCurrent(provisional)).toBe(true);
    c.settle(ticket, sent);
    if (cause === "withdrawn") c.partial("");
    if (cause === "new utterance") { c.partial("other"); c.partial("same"); }
    if (cause === "new intent") c.submit(owner("other"));
    if (cause === "reset") c.reset();
    c.submit(owner("same"));
    const input = { ...final };
    if (cause === "no picture") input.view = undefined;
    if (cause === "wrong version") input.reviewedSpeech = { ...reviewedSpeech, version: 1 };
    if (cause === "false visual") input.reviewedSpeech = { ...reviewedSpeech, textOnly: undefined };
    if (cause === "terminal") input.reviewedSpeech = { ...reviewedSpeech, steps: [{ op: "done" }] };
    expect(c.bind(input, 0)?.reviewedSpeech).toBeUndefined();
    expect(c.bind(final, 0)?.reviewedSpeech).toBeUndefined();
  });

  it("joins a completed speech stream with the same utterance after release, checking the surface", async () => {
    for (const window of [9, 10]) {
      const c = new SessionContext(), ticket = Symbol(), received: Request[] = [];
      c.submit(owner("a"));
      c.authorize(ticket, "a", "type");
      c.retire("a");
      const planning = new SpeechPlanning(c, async function* (r) {
        received.push(r);
        yield { speechProposal: { steps: [{ op: "key", key: "right" }] } };
      }, () => []);
      const prior = { app: "surface", pid: 8, window: 9, current: () => true, signal: new AbortController().signal,
        instruction: "same", utterance: "u", version: 1 };
      planning.offer(prior, request("same"));
      await new Promise<void>(resolve => setImmediate(resolve));
      c.settle(ticket, sent);
      planning.offer({ ...prior, window, version: 2, previousText: prior, picture: { pid: 8, window, generation: 1,
        revision: 2, pictureSize: [40, 30], capturedAt: 2, captureTime: 102, image: "data:image/jpeg;base64,YQ==" } },
        request("same"));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(received).toHaveLength(2);
      expect(received[1].reviewedSpeech).toEqual(window === 9 ? {
        version: received[0].sessionContext!.version, steps: [{ op: "key" }], textOnly: true,
      } : undefined);
      planning.clear();
      c.close();
    }
  });
  it("keeps a completed proposal advisory and discards it on repaint", async () => {
    const make = async (view: View, draftImage = view.image!) => {
      const c = new SessionContext();
      c.partial("press left");
      const picture = { pid: 8, window: 9, generation: 3, revision: 2, captureTime: 102, capturedAt: 2,
        pictureSize: [40, 30] as const, image: draftImage };
      const draft = { utterance: "u", version: 1, instruction: "press left", app: "local", pid: 8, window: 9,
        signal: new AbortController().signal, current: () => true, inputRevision: 0, picture };
      const planning = new SpeechPlanning(c, async function* () {
        yield { speechProposal: { steps: [{ op: "key", key: "left" }] } };
      }, () => []);
      planning.offer(draft, request("press left"));
      await new Promise<void>(resolve => setImmediate(resolve));
      const review = planning.claim(draft);
      const result = review?.(view, defaults);
      planning.clear();
      c.close();
      return result;
    };
    const matching = await make(observation(2));
    expect(matching?.reviewedSpeech?.steps).toEqual([{ op: "key", key: "left" }]);
    expect(matching).not.toHaveProperty("reviewedPlan");
    const changed = observation(2);
    changed.image = "data:image/jpeg;base64,other";
    expect(await make(changed, observation(2).image)).toBeUndefined();
  });
});

describe("panel-owned planning context", () => {
  it("binds speech before a first submission and while paused, and retires every obsolete interpretation", () => {
    const c = new SessionContext();
    c.partial("first");
    const first = c.bind(draft("first"), 0)!;
    expect(first.sessionContext).toMatchObject({ intent: 0, plan: 1, sessionID: c.contextID });
    expect(c.current(first)).toBe(true);
    c.partial("second");
    expect(c.current(first)).toBe(false);
    expect(c.bind(draft("first"), 0)).toBeUndefined();
    const next = c.bind(draft("second"), 1)!;
    expect(c.bind(draft("second"), 0)).toBeUndefined();
    expect(c.current({ ...next })).toBe(false);
    expect(c.current(next)).toBe(true);
    c.partial("");
    expect(c.current(next)).toBe(false);
    c.submit(owner("a"));
    c.partial("correction");
    expect(c.bind(request("a"), 0)).toBeUndefined();
    expect(c.bind({ ...draft("correction"), submissionID: "a" }, 0)).toBeUndefined();
    const proposal = c.bind(draft("correction"), 2)!;
    c.retire("a");
    c.submit({ ...owner("b"), instruction: "correction" });
    c.retire("a");
    const reviewedSpeech = { version: proposal.sessionContext!.version, steps: [{ op: "observe" as const }] };
    const final = request("b", { instruction: "correction", fromVoice: true, reviewedSpeech });
    const bound = c.bind(final, 0)!;
    expect(c.current(proposal)).toBe(false);
    expect(bound.reviewedSpeech).toEqual(reviewedSpeech);
    expect(bound.sessionContext).toMatchObject({ intent: 2, plan: 4, sessionID: c.contextID });
    expect(c.bind(final, 0)?.reviewedSpeech).toBeUndefined();
  });

  it("drops a proposal if the recognizer changes even the last word before submission", () => {
    const c = new SessionContext();
    c.partial("old");
    const proposal = c.bind(draft("old"), 0)!;
    c.submit(owner("new"));
    const reviewedSpeech = { version: proposal.sessionContext!.version, steps: [{ op: "observe" as const }] };
    const bound = c.bind(request("new", { fromVoice: true, reviewedSpeech }), 0)!;
    expect(bound.instruction).toBe("new");
    expect(bound.reviewedSpeech).toBeUndefined();
  });

  it("keeps the authorized prefix through an interruption, including a late host confirmation", async () => {
    const c = new SessionContext(), ticket = Symbol();
    c.submit(owner("a"));
    const before = c.bind(request("a"), 0)!;
    c.authorize(ticket, "a", "type");
    expect(c.current(before)).toBe(false);
    c.partial("new");
    const preview = c.bind(draft("new"), 1)!;
    c.retire("a");
    c.submit(owner("b"));
    const pending = c.bind(request("b"), 0)!;
    const pendingAction = { id: 1, op: "type", state: "pending" };
    expect(preview.sessionContext!.actions).toEqual([pendingAction]);
    c.settle(Symbol(), sent);
    c.confirm(ticket);
    expect(c.current(pending)).toBe(true);
    await Promise.resolve().then(() => c.settle(ticket, sent));
    expect(c.current(pending)).toBe(false);
    const delivered = c.bind(request("b"), 0)!;
    expect(delivered.sessionContext!.actions[0].state).toBe("sent");
    c.confirm(ticket);
    c.settle(ticket, { dispatch: "not_sent" });
    const latest = c.bind(request("b"), 0)!;
    expect(latest.sessionContext!.actions[0].state).toBe("confirmed");
    expect(pending.sessionContext!.actions).toEqual([{ ...pendingAction, state: "uncertain" }]);
    expect(Object.isFrozen(latest.sessionContext!.actions[0])).toBe(true);
    expect(before.sessionContext!.actions).toEqual([]);
    expect(c.bind(request("a"), 9)).toBeUndefined();
  });

  it("accepts a resumed intent without a picture, but rejects old revisions, frames and foreign versions", () => {
    const c = new SessionContext();
    c.submit({ submissionID: "a", revision: 0 });
    const first = c.bind(request("a", { captureTime: 21 }), 0)!;
    expect(c.bind(request("a", { captureTime: 20 }), 0)).toBeUndefined();
    expect(c.current(first)).toBe(true);
    const resumed = c.bind(request("a"), 2)!;
    expect(c.current(first)).toBe(false);
    expect(c.bind(request("a"), 1)).toBeUndefined();
    const other = new SessionContext();
    other.submit(owner("a"));
    expect(other.current(resumed)).toBe(false);
    expect(other.bind(resumed, 2)).toBeUndefined();
    expect(other.contextID).not.toBe(c.contextID);
    expect(c.current(resumed)).toBe(true);
  });

  it("severs the old scope on stop, including callbacks for inputs that outlive it", () => {
    const c = new SessionContext(), ticket = Symbol();
    c.submit(owner("a"));
    c.authorize(ticket, "a", "key");
    c.partial("old");
    const old = c.bind(draft("old"), 1)!;
    c.reset();
    expect(c.contextID).not.toBe(old.sessionContext?.sessionID);
    c.submit(owner("a"));
    const next = c.bind(request("a", { fromVoice: true,
      reviewedSpeech: { version: old.sessionContext!.version, steps: [] } }), 0)!;
    c.settle(ticket, sent);
    c.confirm(ticket);
    expect(c.current(next)).toBe(true);
    expect(next.reviewedSpeech).toBeUndefined();
    expect(next.sessionContext!.actions).toEqual([]);
    c.close();
    c.submit(owner("x"));
    c.partial("reset");
    expect(c.current(next)).toBe(false);
    expect(c.bind(request("x"), 0)).toBeUndefined();
    expect(c.bind(draft("reset"), 1)).toBeUndefined();
  });

  it("bounds long-lived history without renumbering tickets skipped before authorization", () => {
    const ledger = new ExecutionLedger(), c = new SessionContext(ledger);
    c.submit(owner("a"));
    ledger.begin("a", "type");
    ledger.interrupt("a");
    for (let i = 0; i < 50; i++) {
      const ticket = ledger.begin("a", "key")!;
      ledger.authorize(ticket);
      c.authorize(ticket, "a", "key");
      ledger.settle(ticket, sent);
      c.settle(ticket, sent);
      if (i === 49) { ledger.confirm(ticket); c.confirm(ticket); }
    }
    const version = c.bind(request("a"), 0)!.sessionContext!;
    expect(version.actionCount).toBe(50);
    expect(version.actions).toHaveLength(8);
    expect(version.actions).toEqual(ledger.snapshot());
    expect(version.actions.at(-1)).toEqual({ id: 51, op: "key", state: "confirmed" });
  });

  it("allows exactly the current post-receipt evidence within the same intent", () => {
    const c = new SessionContext(), ticket = Symbol();
    const click = { op: "click", x: 20, y: 30 } as const;
    const source: Frame = { pid: 8, window: 9, generation: 3, revision: 1, rect: [0, 0, 40, 30],
      pictureSize: [40, 30], time: 1, capturedAt: 1, captureTime: 101, inputRevision: 0,
      keysDown: false, buttonsDown: false };
    const view: View = { app: "local", pid: 8, window: 9, rect: source.rect, imageSize: [40, 30], frame: source, text: "",
      videoPicture: true, elements: {}, observation: "grant", image: "data:image/jpeg;base64,YQ==" };
    const picture = { pid: 8, window: 9, generation: 3, revision: 2, pictureSize: source.pictureSize,
      capturedAt: 2, captureTime: 102, image: "data:image/jpeg;base64,Yg==" };
    c.submit(owner("a"));
    const base = c.bind(request("a", { view }), 0)!;
    c.authorize(ticket, "a", "click");
    const provisional = inFlightRequest(base, picture, click, 0, 1)!;
    const other = new SessionContext();
    other.submit(owner("a"));
    other.bind(request("a", { view }), 0);
    other.authorize(Symbol(), "a", "click");
    expect(other.bind(provisional, 0)).toBeUndefined();
    const active = c.bind(provisional, 0)!;
    expect(active.sessionContext).toMatchObject({ plan: 2, frame: 102 });
    expect(active.view?.observation).toBe("");
    expect(c.bind(provisional, 0)).toBeUndefined();
    c.settle(ticket, sent);
    expect(c.current(active)).toBe(false);
    const post = request("a", { view: { ...view, image: picture.image, observation: "post", receipt: sent,
      frame: { ...source, revision: 2, captureTime: 103, time: 3, capturedAt: 3 } },
      recentCommands: [confirmed(1, click, view, 1.5, sent)] });
    const latest = c.bind(post, 0)!;
    expect(canAdopt(base, picture, sent, latest)).toBe(true);
    expect(canAdopt(base, picture, sent, { ...latest, sessionContext: { ...latest.sessionContext! } })).toBe(false);
    expect(canAdopt(base, picture, { ...sent }, latest)).toBe(false);
    expect(canAdopt(base, picture, sent, { ...latest, partialSpeech: true })).toBe(false);
    c.partial("interruption");
    c.partial("");
    expect(canAdopt(base, picture, sent, latest)).toBe(false);
    expect(canAdopt(base, picture, sent, c.bind(post, 0)!)).toBe(false);
  });
});
