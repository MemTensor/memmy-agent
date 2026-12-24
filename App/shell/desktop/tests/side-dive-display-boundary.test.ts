import { employeeChat } from "./managed-model-fixture.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaults } from "../src/main/side-dive/contract.js";
import { displayPort, type DesktopInput, type Receiver } from "../src/main/side-dive/display-input.js";
import { displayPlanner } from "../src/main/side-dive/display-planner.js";
import type { Request } from "../src/main/side-dive/model-protocol.js";
import { SideDiveSession } from "../src/main/side-dive/session.js";

const panels: SideDiveSession[] = [];
afterEach(() => { for (const panel of panels.splice(0)) panel.close(); });
const draft = { ok: true, pid: 23, app: "test.editor", executable: "/Editor", launch: 124, name: "Editor" } as const;
const source = { ...draft, pid: 24, app: "test.files", executable: "/Files", name: "Files" };
const click = { op: "click", x: 33, y: 54 };
const ask = { op: "ask", text: "Which window?" };
const done = (op: string) => ({ op: "done", text: "Complete", basis: [op] });
const assess = (op: string) => ({ op: "assess", text: "Confirmed", remaining: [], basis: [op] });
const key = (key: string) => ({ op: "key", key });
const token = "b584aa8d-2c4d-46ed-99dd-4392aed102bc";

// Only the remote model, process policy and native window are synthetic.
// Use the normal planner decoder, panel turn, target reservation and delivery path.
function fixture(review = false, local = true, sourceChoice?: "history" | "live") {
  const replies: object[] = [], inputs: DesktopInput[] = [], requests: Request[] = [], wire: unknown[] = [];
  let revision = 0;
  const state = { owner: draft as Receiver, window: 111, text: "Current draft", caret: 1, selection: 0,
    editor: true, instance: 1, helper: 1 };
  const editor = () => JSON.stringify(state);
  let original: string | undefined;
  const desktopEditor = vi.fn(async (_frame: unknown, _signal: AbortSignal, _trace: string, checked?: Receiver, comparison?: string) => {
    if (!state.editor) return;
    if (!checked) return state.owner;
    if (comparison) {
      if (state.helper !== 1 || comparison !== token) return;
      return { ...state.owner, sameEditorState: original === editor() };
    }
    original = editor();
    return { ...state.owner, editorStamp: token };
  });
  const desktopTarget = vi.fn(async (input: DesktopInput): Promise<Receiver | {ok:false; reason:string} | undefined> => {
    expect(input).not.toHaveProperty("editorStamp");
    return state.owner;
  });
  const projections: string[] = [];
  let afterCopy: (() => void) | undefined;
  const display = displayPort({
    current: () => true, beforeInput() {},
    owner: { serverUrl: "https://example.invalid", employeeId: "example", enterpriseId: "example", sessionId: "example" },
    controls: { async withSideDiveReceiver(_owner, target, current, _signal, invoke) {
      expect(current()).toBe(true);
      projections.push(target.app);
      return invoke();
    } },
    async next() {
      const time = ++revision * 100;
      const layout = { revision, generation: 2, activeDisplayID: 1, captureTime: time, size: [400,300] as const,
        displays: [{ displayID: 1, bounds: [0,0,400,300] as const, imageRect: [0,0,400,300] as const, role: "main" as const,
          available: true, captureTime: time }] };
      return { layout, image: "data:image/jpeg;base64,AAAA", boundary: { keysDown: false, buttonsDown: false, inputRevision: 1 },
        keyboardFocus: state.editor ? { kind: "editor", rect: [10,10,155,90] } : undefined,
        current: () => true, currentLayout: () => layout, unchanged: () => true };
    },
    feed: { desktopTarget, desktopEditor, async desktopInput(input) {
      inputs.push(input);
      if (input.key === "cmd+c") afterCopy?.();
      return { ok: true, dispatch: "sent", afterMs: revision * 100 + 1 };
    } },
  });
  let serial = 0;
  const next = () => {
    const response = replies.shift();
    if (!response) throw Error("Unexpected model call");
    return JSON.stringify(response) + "\n";
  };
  const planner = displayPlanner(local ? async () => ({
    async *stream(messages) {
      wire.push(messages);
      yield { text: next(), responseID: "fixture-" + ++serial };
    },
  }) : employeeChat(async (_url, init) => {
    wire.push(JSON.parse(String(init.body)));
    if (replies[0] instanceof Error) throw replies.shift();
    if (replies[0] instanceof Response) return replies.shift() as Response;
    return Response.json({ choices: [{ message: { content: next() }, finish_reason: "stop" }] });
  }));
  const noWindows = () => { throw Error("Unexpected window-path operation"); };
  const panel = new SideDiveSession({ display, reviewDisplayResult: review,
    interpretDesktop: sourceChoice && { source: async () => sourceChoice, reconcile: vi.fn() },
    feed: { clear() {}, active: noWindows, watch: noWindows, sample: noWindows },
    preferences: () => ({ ...defaults, connection: local ? "realtime" : "chat" }), en: true, draw() {}, changed() {},
    async *plan(request, signal, withdraw) {
      requests.push(request);
      yield* planner(request, signal, withdraw);
    },
  });
  panels.push(panel);
  return { state, inputs, requests, panel, desktopTarget, desktopEditor, wire, projections, replies,
    afterCopy(change: () => void) { afterCopy = change; },
    submit: async (text:string, ...responses: object[]) => {
      replies.push(...responses);
      await panel.submit(text);
    },
  };
}

describe("speech evidence in display decisions", () => {
  it("carries the final microphone source through review without attributing it to a later typed turn", async () => {
    const f = fixture(true, false);
    const question = "Did you receive my voice?";
    f.panel.listening(true);
    f.replies.push(done("view"), assess("view"));
    await f.panel.submit(question, true);
    expect(f.panel.state.phase).toBe("done");
    expect(f.panel.state.reply?.text).toBe("Confirmed");
    await f.submit(question, done("view"), assess("view"));
    expect(f.inputs).toEqual([]);
    expect(f.requests.map(r => r.displayReview?.proposal.op)).toEqual([undefined, "done", undefined, "done"]);
    expect(f.requests.map(r => r.voiceTranscript)).toEqual([question, question, undefined, undefined]);
    expect(f.wire).toHaveLength(4);
    for (const [i, body] of f.wire.entries()) {
      const { messages } = body as { messages: [{ content: string }, { content: [{ text: string }] }] };
      const data = JSON.parse(messages[1].content[0].text);
      expect(data.request).toBe(question);
      expect(data.inputSource).toBe(i < 2 ? "microphone_transcript" : undefined);
      expect(data.voiceTranscript).toBeUndefined();
      expect(messages[0].content.includes("microphone_transcript")).toBe(i < 2);
    }
  });

  it.each(["chat", "realtime"] as const)("still requires a matching receipt and review for a spoken click over %s", async connection => {
    const f = fixture(true, connection === "realtime");
    f.panel.listening(true);
    f.replies.push(done("click"), click, done("click"), assess("click"));
    await f.panel.submit("Click once", true);
    expect(f.requests[1]?.feedback).toContain("missing_receipt");
    expect(f.inputs.map(input => input.action)).toEqual(["click"]);
    expect(f.requests.at(-1)?.displayReview?.proposal.op).toBe("done");
    expect(f.panel.state.reply?.text).toBe("Confirmed");
    expect(f.panel.state.listening).toBe(true);
    expect(f.wire).toHaveLength(4);
    for (const body of f.wire) {
      expect(JSON.stringify(body).includes("microphone_transcript")).toBe(connection === "chat");
    }
  });
});

describe("interrupted HTTP display decisions", () => {
  const reset = () => new TypeError("fetch failed", { cause: Object.assign(Error(), { code: "ECONNRESET" }) });
  const truncated = (reason: string) => new TypeError("terminated", { cause: Object.assign(
    new Error("Response does not match the HTTP/1.1 protocol (" + reason + ")"),
    { name: "HTTPParserError", code: undefined },
  ) });
  it.each(["request", "stream", "chunked EOF"])("takes new pixels after a lost %s and never repeats a committed input", async mode => {
    const f = fixture(false, false);
    const failure = mode === "request" ? reset() : new Response(new ReadableStream({
      start(controller) { controller.error(mode === "chunked EOF" ? truncated("Invalid EOF state") : reset()); },
    }), { headers: { "content-type": "text/event-stream" } });
    await f.submit("Click once", click, failure, done("click"));
    expect(f.panel.state.phase).toBe("done");
    expect(f.inputs).toHaveLength(1);
    expect(f.requests).toHaveLength(3);
    expect(f.requests[2].desktop!.layout.revision).toBeGreaterThan(f.requests[1].desktop!.layout.revision);
    expect(f.requests[2].displayReceipts).toMatchObject({ click: 1 });
    expect(f.requests[2].freshVisual).toBe(true);
  });
  it("keeps a rejected or malformed HTTP response distinct from a truncated stream", async () => {
    const f = fixture(false, false);
    const malformed = new Response(new ReadableStream({
      start(controller) { controller.error(truncated("Invalid chunk size")); },
    }), { headers: { "content-type": "text/event-stream" } });
    await f.submit("Click once", malformed, click);
    expect(f.requests).toHaveLength(1);
    expect(f.inputs).toEqual([]);
    expect(f.panel.state.phase).toBe("error");
  });
  it("does not retry a disconnect after receiving an action proposal", async () => {
    const f = fixture(false, false);
    const data = JSON.stringify({ choices: [{ delta: { content: JSON.stringify(click) + "\n" } }] });
    const broken = new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("data: " + data + "\n\n")); },
      pull(controller) { controller.error(reset()); },
    }), { headers: { "content-type": "text/event-stream" } });
    await f.submit("Click once", broken, click);
    expect(f.panel.state.phase).toBe("error");
    expect(f.requests).toHaveLength(1);
    expect(f.inputs).toHaveLength(0);
  });
});

describe("screen receiver authorization after a user review", () => {
  it("permits a reviewed target when the same receiver is still present", async () => {
    const f = fixture();
    f.desktopTarget.mockResolvedValueOnce({...draft, reviewStamp:token});
    const submit = f.submit("Click Apply", { ...click, confirm:"Apply?" }, done("click"));
    await vi.waitFor(() => expect(f.panel.state.reviewId).toBeDefined());
    f.panel.answerReview(f.panel.state.reviewId!, true);
    await submit;
    expect(f.desktopTarget.mock.calls[1]?.[0].reviewStamp).toBe(token);
    expect(f.inputs).toHaveLength(1);
    expect(f.panel.state.phase).toBe("done");
  });
  it.each([
    ["failed", { ok:false, reason:"desktop_target_unavailable" }],
    ["no observation", undefined],
    ["unverified", { ok:false, reason:"accessibility_path_unavailable" }],
    ["wrong app", { ...draft, app:"test.intruder" }],
    ["wrong pid", { ...draft, pid:25 }],
    ["restarted", { ...draft, launch:draft.launch+1 }],
    ["same process window changed", { ok:false, reason:"desktop_target_changed" }],
  ] as const)("never delivers after %s even without a physical input revision", async (_mode, next) => {
    const f = fixture();
    f.desktopTarget.mockResolvedValueOnce(draft).mockResolvedValueOnce(next);
    const submit = f.submit("Click Apply", { ...click, confirm:"Apply?" }, ask);
    await vi.waitFor(() => expect(f.panel.state.reviewId).toBeDefined());
    f.panel.answerReview(f.panel.state.reviewId!, true);
    await submit;
    expect(f.inputs).toEqual([]);
    expect(f.desktopTarget).toHaveBeenCalledTimes(2);
    expect(f.requests.at(-1)?.displayHistory?.at(-1)?.result).toBe("not_sent");
  });
});

describe("screen editor on return from another application", () => {
  it("does not require a past observation to paste into a newly chosen destination", async () => {
    const f = fixture();
    f.state.owner = source;
    f.afterCopy(() => { f.state.owner = draft; });
    await f.submit("Copy the file here", key("cmd+c"), key("cmd+v"), done("key"));
    expect(f.inputs.map(i => i.key)).toEqual(["cmd+c","cmd+v"]);
    expect(f.desktopEditor).not.toHaveBeenCalled();
    expect(f.panel.state.phase).toBe("done");
  });
  it("drops comparison handles on stop and never carries them into a new task", async () => {
    const f = fixture();
    await f.submit("Read the current draft", done("view"));
    f.panel.stop();
    f.state.owner = source;
    f.afterCopy(() => { f.state.owner = draft; f.state.window++; });
    await f.submit("Copy the file to this new draft", key("cmd+c"), key("cmd+v"), done("key"));
    expect(f.inputs.map(i => i.key)).toEqual(["cmd+c","cmd+v"]);
    expect(f.inputs[1]).not.toHaveProperty("editorStamp");
  });
  for (const local of [false, true]) {
    it.each(["same", "different window", "edited", "missing", "different caret", "new selection", "replaced editor", "restarted helper"])(
      "local=" + local + " / %s", async mode => {
        const f = fixture(true, local);
        await f.submit("Read my current draft without changing it", done("view"), assess("view"));
        expect(f.panel.state.phase).toBe("done");
        f.state.owner = source;
        f.state.editor = false;
        await f.submit("Save changes in Files", key("cmd+s"), done("key"), assess("key"));
        expect(f.inputs.map(i => i.key)).toEqual(["cmd+s"]);
        expect(f.panel.state.phase).toBe("done");
        f.afterCopy(() => {
          f.state.owner = draft;
          f.state.editor = true;
          if (mode === "different window") f.state.window++;
          if (mode === "edited") f.state.text = "Changed draft";
          if (mode === "missing") f.state.text = "";
          if (mode === "different caret") f.state.caret++;
          if (mode === "new selection") f.state.selection++;
          if (mode === "replaced editor") f.state.instance++;
          if (mode === "restarted helper") f.state.helper++;
        });
        await f.submit("Copy and paste into the currently focused field", click, key("cmd+c"), key("command+v"),
          done("key"), assess("key"));
        expect(f.inputs.map(i => i.key ?? i.action)).toEqual(["cmd+s", "click", "cmd+c", "command+v"]);
        expect(f.panel.state.phase).toBe("done");
        const target = f.requests.find(r => r.displayHistory?.at(-1)?.command.op === "key" && r.editorContinuity);
        expect(target?.editorContinuity).toBe(mode === "same" ? "unchanged" :
          mode === "restarted helper" ? "unavailable" : "changed");
        expect(f.projections[0]).toBe(draft.app);
        expect(JSON.stringify(f.wire)).not.toContain(token);
        expect(JSON.stringify(f.wire)).not.toContain("Current draft");
      });
  }
});

describe("screen completion uses task-scoped native evidence", () => {
  const failures = { disabled:"control_disabled", hidden:"desktop_target_unavailable", renamed:"point_title_mismatch",
    role:"desktop_target_changed", duplicate:"ambiguous_target", "moved out":"desktop_picture_changed", covered:"target_unavailable" };
  it.each(Object.entries(failures))("keeps the first delivery separate from a second attempt after %s", async (_change, reason) => {
    const f = fixture(true);
    f.desktopTarget.mockResolvedValueOnce(draft).mockResolvedValueOnce({ ok:false, reason });
    const answer = "Only the first click was delivered.";
    await f.submit("Try both switches and report the deliveries", click, { ...click, x:191 }, done("click"),
      { ...assess("click"), text: answer });
    expect(f.inputs.map(i => i.action)).toEqual(["click"]);
    expect(f.requests[3]?.displayReview).toBeDefined();
    const parts = (f.wire[3] as { content: { text: string }[] }[])[1].content;
    const packet = JSON.parse(parts[0].text);
    expect(packet.taskID).toBe(f.requests[3]?.taskID);
    expect(packet.thisTurn.delivered).toMatchObject([{ attempt: 1, receipt: 1, op: "click" }]);
    expect(packet.notSent).toMatchObject([{ attempt: 2, reason, command: { op: "click" } }]);
    expect(packet.notSent[0]).not.toHaveProperty("receipt");
    expect(f.panel.state.phase).toBe("done");
    expect(f.panel.state).toMatchObject({ caption: "", reply: { text: answer } });
  });
  it("does not turn a prior task's delivery into a new receipt", async () => {
    const f = fixture(true, true, "live");
    await f.submit("Click once", click, done("click"), assess("click"));
    await f.submit("Click again", done("click"), click, done("click"), assess("click"));
    expect(f.requests[4]?.feedback).toContain("missing_receipt");
    expect(f.inputs.map(input => input.action)).toEqual(["click", "click"]);
    expect(f.requests[4].displayTurns?.[0].operations.click).toBe(1);
    expect(f.requests[4].displayReceipts).toEqual({});
    expect(f.panel.state.phase).toBe("done");
  });
  it("allows a newly grounded action to finish after a missed second target", async () => {
    const f = fixture(true);
    f.desktopTarget.mockResolvedValueOnce(draft).mockResolvedValueOnce({ ok:false, reason:"desktop_target_changed" });
    await f.submit("Click both", click, { ...click, x:90 }, done("click"),
      { op: "assess", remaining: ["Second control"] },
      { ...click, x:138 }, done("click"), assess("click"));
    expect(f.inputs.map(i => i.x)).toEqual([33,138]);
    expect(f.panel.state.phase).toBe("done");
  });
});
